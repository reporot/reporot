import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { readSafeTextFile, type RepoInventory } from './scanner.js';

const execFileAsync = promisify(execFile);

export interface TombstoneIndex {
  /** Deleted symbols (len >= 6) from recent 200 non-merge commits that have 0 matches in current codebase */
  extinctDeletedSymbols: Set<string>;
  /** Whether D-02 was skipped due to shallow clone (<5 parented commits with .git/shallow) */
  skippedDueToShallowClone: boolean;
  shallowNote?: string;
}

const SOURCE_CODE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|cs|swift|c|cc|cpp|h|hpp|prisma|sql|graphql|gql)$/i;

const DELETED_DECL_PATTERNS: RegExp[] = [
  // TS/JS exported declarations
  /^-\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]{5,})\b/,
  // Python top-level or method def/class
  /^-\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]{5,})\b/,
  // Go exported func / method / type
  /^-\s*func\s+(?:\([^)]+\)\s*)?([A-Z][A-Za-z0-9_]{5,})\b/,
  /^-\s*type\s+([A-Z][A-Za-z0-9_]{5,})\b/,
  // Rust public items
  /^-\s*pub\s+(?:async\s+|const\s+|unsafe\s+)*(?:fn|struct|enum|trait|type|mod)\s+([A-Za-z_][A-Za-z0-9_]{5,})\b/,
];

/**
 * Build the Dual-Evidence 200-Commit Tombstone Index (v3.2 Spec 2.1.5 & v3.1 Blueprint 2.2.B):
 * 1. Mandatory `--min-parents=1` prevents shallow-clone root commit from dumping the entire repo into RAM!
 * 2. Detects shallow clone (`.git/shallow` present and `< 5` parented commits) and gracefully skips `D-02`.
 * 3. Verifies 0 whole-word occurrences across ALL current non-doc source files before marking a symbol extinct.
 */
export async function buildTombstoneIndex(
  inventory: RepoInventory,
  docReferencedFilter?: ReadonlySet<string>
): Promise<TombstoneIndex> {
  const repoRoot = inventory.realRepoRoot;

  if (docReferencedFilter && docReferencedFilter.size === 0) {
    return {
      extinctDeletedSymbols: new Set(),
      skippedDueToShallowClone: false,
    };
  }

  // Check if .git exists and whether it is a shallow clone
  let isShallow = false;
  try {
    const dotGit = path.join(repoRoot, '.git');
    if (fs.existsSync(dotGit)) {
      const st = fs.lstatSync(dotGit);
      let gitDir = dotGit;
      if (st.isFile()) {
        const txt = fs.readFileSync(dotGit, 'utf8');
        const m = /^gitdir:\s*(.+)$/m.exec(txt);
        if (m) gitDir = path.resolve(repoRoot, m[1].trim());
      }
      let commonDir = gitDir;
      const commonDirFile = path.join(gitDir, 'commondir');
      if (fs.existsSync(commonDirFile)) {
        const rel = fs.readFileSync(commonDirFile, 'utf8').trim();
        if (rel) commonDir = path.resolve(gitDir, rel);
      }
      if (fs.existsSync(path.join(gitDir, 'shallow')) || fs.existsSync(path.join(commonDir, 'shallow'))) {
        isShallow = true;
      }
    }
  } catch {
    // ignore
  }

  if (isShallow) {
    try {
      const { stdout: countOut } = await execFileAsync(
        'git',
        ['rev-list', '--count', '--min-parents=1', '-n', '10', 'HEAD'],
        { cwd: repoRoot, timeout: 8000 }
      );
      const parentedCount = Number(countOut.trim()) || 0;
      if (parentedCount < 5) {
        return {
          extinctDeletedSymbols: new Set(),
          skippedDueToShallowClone: true,
          shallowNote: `Shallow clone detected (${parentedCount} parented commits < 5); skipped D-02 tombstone scan safely.`,
        };
      }
    } catch {
      return {
        extinctDeletedSymbols: new Set(),
        skippedDueToShallowClone: true,
        shallowNote: 'Shallow clone detected; skipped D-02 tombstone scan safely.',
      };
    }
  }

  let logPatch = '';
  try {
    const { stdout } = await execFileAsync(
      'git',
      [
        'log',
        '-n',
        '200',
        '--min-parents=1',
        '-p',
        '-U0',
        '--no-merges',
        '--',
        '*.ts',
        '*.tsx',
        '*.js',
        '*.mjs',
        '*.py',
        '*.go',
        '*.rs',
      ],
      {
        cwd: repoRoot,
        timeout: 8000,
        maxBuffer: 32 * 1024 * 1024,
      }
    );
    logPatch = stdout;
  } catch {
    return {
      extinctDeletedSymbols: new Set(),
      skippedDueToShallowClone: false,
    };
  }

  if (!logPatch) {
    return {
      extinctDeletedSymbols: new Set(),
      skippedDueToShallowClone: false,
    };
  }

  const deletedCandidates = new Set<string>();
  const lines = logPatch.split('\n');
  for (const line of lines) {
    if (!line.startsWith('-') || line.startsWith('---')) continue;
    if (line.length > 1000) continue;
    for (const re of DELETED_DECL_PATTERNS) {
      const m = re.exec(line);
      if (m && m[1] && m[1].length >= 6) {
        if (!docReferencedFilter || docReferencedFilter.has(m[1])) {
          deletedCandidates.add(m[1]);
        }
        break;
      }
    }
  }

  if (deletedCandidates.size === 0) {
    return {
      extinctDeletedSymbols: new Set(),
      skippedDueToShallowClone: false,
    };
  }

  // Second evidence: build a Set of all identifier tokens (>=6 chars) present in current working-tree code/config
  const survivingCodeIdentifiers = new Set<string>();
  const identRe = /[A-Za-z_$][A-Za-z0-9_$]{5,}/g;

  for (const file of inventory.safeFiles) {
    if (/^(?:benchmark|tests?\/fixtures)\//i.test(file.relPath)) continue;
    if (file.relPath.endsWith('.md') || file.relPath.endsWith('.mdc')) continue;
    if (
      !SOURCE_CODE_EXT_RE.test(file.relPath) &&
      !file.relPath.endsWith('.json') &&
      !file.relPath.endsWith('.yaml') &&
      !file.relPath.endsWith('.yml') &&
      !file.relPath.endsWith('.toml')
    ) {
      continue;
    }
    const content = readSafeTextFile(file, inventory);
    if (!content) continue;
    let m: RegExpExecArray | null;
    identRe.lastIndex = 0;
    while ((m = identRe.exec(content)) !== null) {
      if (deletedCandidates.has(m[0])) {
        survivingCodeIdentifiers.add(m[0]);
      }
    }
  }

  const extinctDeletedSymbols = new Set<string>();
  for (const cand of deletedCandidates) {
    if (!survivingCodeIdentifiers.has(cand)) {
      extinctDeletedSymbols.add(cand);
    }
  }

  return {
    extinctDeletedSymbols,
    skippedDueToShallowClone: false,
  };
}
