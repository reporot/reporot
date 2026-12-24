import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { SAFE_GIT_DIFF_FLAGS, SAFE_GIT_FLAGS } from './protocol/index.js';
import {
  discoverSafeRepoInventory,
  isActiveDocOrHarnessFile,
  readSafeTextFile,
} from './engines/docs/scanner.js';

const execFileAsync = promisify(execFile);

export interface LexicalDiffTouchReport {
  baseRef: string;
  changedFilesCount: number;
  touchedDocReferencedSymbols: string[];
  docsUpdatedInBranchCount: number;
}

/**
 * `npx reporot diff [base=origin/main]` lexical touch hook:
 * Counts how many doc-referenced identifiers were touched in `base...HEAD` while docs remained untouched.
 */
export async function runLexicalDiffHook(
  repoPath: string,
  baseRef = 'origin/main'
): Promise<LexicalDiffTouchReport> {
  const inventory = await discoverSafeRepoInventory(repoPath);
  const docTexts: string[] = [];
  for (const f of inventory.safeFiles) {
    if (!isActiveDocOrHarnessFile(f.relPath)) continue;
    const t = readSafeTextFile(f, inventory);
    if (t) docTexts.push(t);
  }
  const combinedDocs = docTexts.join('\n');

  let effectiveBase = baseRef;
  let diffOut = '';
  let namesOut = '';

  for (const candidate of [baseRef, 'HEAD~1']) {
    if (!candidate || candidate.startsWith('-')) continue;
    try {
      const { stdout: nOut } = await execFileAsync(
        'git',
        [...SAFE_GIT_FLAGS, 'diff', ...SAFE_GIT_DIFF_FLAGS, '--name-only', `${candidate}...HEAD`, '--'],
        { cwd: inventory.realRepoRoot, timeout: 8000 }
      );
      const { stdout: pOut } = await execFileAsync(
        'git',
        [...SAFE_GIT_FLAGS, 'diff', ...SAFE_GIT_DIFF_FLAGS, '-U0', `${candidate}...HEAD`, '--'],
        { cwd: inventory.realRepoRoot, timeout: 8000, maxBuffer: 16 * 1024 * 1024 }
      );
      effectiveBase = candidate;
      namesOut = nOut;
      diffOut = pOut;
      break;
    } catch {
      continue;
    }
  }

  const changedFiles = namesOut.split('\n').map((s) => s.trim()).filter(Boolean);
  const docsUpdatedInBranchCount = changedFiles.filter((f) => isActiveDocOrHarnessFile(f)).length;

  const touchedSymbols = new Set<string>();
  const declRe = /^[+-]\s*(?:export\s+|pub\s+)?(?:async\s+)?(?:function|def|func|fn|class|interface|type|const|model)\s+([A-Za-z_$][A-Za-z0-9_$]{3,})\b/gm;
  let m: RegExpExecArray | null;
  while ((m = declRe.exec(diffOut)) !== null) {
    const sym = m[1];
    if (combinedDocs.includes(sym)) {
      touchedSymbols.add(sym);
    }
  }

  return {
    baseRef: effectiveBase,
    changedFilesCount: changedFiles.length,
    touchedDocReferencedSymbols: Array.from(touchedSymbols).sort(),
    docsUpdatedInBranchCount,
  };
}
