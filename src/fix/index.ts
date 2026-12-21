import fs from 'node:fs';
import path from 'node:path';
import { toPosixRelPath, type Finding } from '../protocol/index.js';
import { auditRepoDocs } from '../engines/docs/index.js';

export interface FixActionRecord {
  ruleId: string;
  sourceFile: string;
  targetFile: string;
  description: string;
  applied: boolean;
  previewPatchPath: string;
  backupPath?: string;
}

export interface RunFixResult {
  mode: 'dry-run' | 'apply';
  outputDir: string;
  actions: FixActionRecord[];
  unfixableCount: number;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolveFindingRename(
  f: Finding,
  renamedFiles: Record<string, string>
): { oldRel: string; newRel: string } | null {
  if (!f.fixable) return null;
  if (f.ruleId !== 'D-01' && f.ruleId !== 'D-07a') return null;

  let rawTarget = '';
  if (f.entity.startsWith('path:')) {
    rawTarget = toPosixRelPath(f.entity.slice('path:'.length));
  } else if (f.entity.startsWith('link:')) {
    rawTarget = toPosixRelPath(f.entity.slice('link:'.length));
  } else {
    return null;
  }

  if (renamedFiles[rawTarget]) {
    return { oldRel: rawTarget, newRel: renamedFiles[rawTarget] };
  }

  // Try ancestor-resolved paths relative to f.file
  const docDir = path.posix.dirname(f.file);
  let anc = docDir === '.' ? '' : docDir;
  while (true) {
    const candidate = toPosixRelPath(path.posix.normalize(anc ? path.posix.join(anc, rawTarget) : rawTarget));
    if (renamedFiles[candidate]) {
      return { oldRel: candidate, newRel: renamedFiles[candidate] };
    }
    if (!anc || anc === '.') break;
    const parent = path.posix.dirname(anc);
    anc = parent === '.' ? '' : parent;
  }
  return null;
}

function applyPathReplacementInMarkdown(
  content: string,
  docRelPath: string,
  oldRel: string,
  newRel: string
): string {
  let updated = content;

  const applyPair = (fromStr: string, toStr: string) => {
    if (!fromStr || fromStr === toStr) return;
    const escaped = escapeRegExp(fromStr);
    const reDotSlash = new RegExp(`(?<![A-Za-z0-9_\\-/.])\\./${escaped}(?![A-Za-z0-9_\\-/.])`, 'g');
    const reDirect = new RegExp(`(?<![A-Za-z0-9_\\-/.])${escaped}(?![A-Za-z0-9_\\-/.])`, 'g');
    updated = updated.replace(reDotSlash, `./${toStr}`);
    updated = updated.replace(reDirect, toStr);
  };

  // 1. Direct repo-relative path replacement (e.g. `src/old-name.ts`, `src/old-name.ts:12`, `./src/old-name.ts`)
  applyPair(oldRel, newRel);

  // 2. Document-relative path replacement (e.g. docs/guide.md referencing old.md -> new.md)
  const docDir = path.posix.dirname(docRelPath);
  if (docDir && docDir !== '.') {
    const relOld = path.posix.relative(docDir, oldRel);
    const relNew = path.posix.relative(docDir, newRel);
    if (relOld && relNew && relOld !== oldRel) {
      applyPair(relOld, relNew);
    }
    // Also check sub-service ancestor-relative paths (e.g. services/svc-a/docs/design.md -> internal/old.go)
    let anc = docDir;
    while (anc && anc !== '.') {
      const prefix = `${anc}/`;
      if (oldRel.startsWith(prefix) && newRel.startsWith(prefix)) {
        applyPair(oldRel.slice(prefix.length), newRel.slice(prefix.length));
      }
      const parent = path.posix.dirname(anc);
      anc = parent === '.' ? '' : parent;
    }
  }

  return updated;
}

function buildUnifiedPatchPreview(docRel: string, original: string, updated: string): string {
  const oldLines = original.split(/\r?\n/);
  const newLines = updated.split(/\r?\n/);
  const hunks: string[] = [
    `--- a/${docRel}`,
    `+++ b/${docRel}`,
  ];
  const maxLen = Math.max(oldLines.length, newLines.length);
  for (let i = 0; i < maxLen; i++) {
    if (oldLines[i] !== newLines[i]) {
      hunks.push(`@@ -${i + 1},1 +${i + 1},1 @@`);
      if (oldLines[i] !== undefined) hunks.push(`-${oldLines[i]}`);
      if (newLines[i] !== undefined) hunks.push(`+${newLines[i]}`);
    }
  }
  return hunks.join('\n') + '\n';
}

/**
 * Safe remediation generator (`npx reporot fix [path] --dry-run | --apply`):
 * - Default `--dry-run`: writes non-destructive patch previews into `./reporot-fixes/` without modifying working tree.
 * - `--apply`: creates backup copies under `./reporot-fixes/backups/` before applying safe deterministic fixes:
 *   1. `D-10`: migrating `.cursor/rules/*.md` -> `.mdc` with YAML frontmatter.
 *   2. `D-01` / `D-07a`: updating stale paths & links whose target was deterministically renamed via `git mv`.
 */
export async function runSafeFixes(params: {
  repoPath: string;
  apply?: boolean;
}): Promise<RunFixResult> {
  const report = await auditRepoDocs({ repoPath: params.repoPath, respectBaseline: true });
  const repoRoot = report.repoRoot;
  const renamedFiles = report.renamedFiles ?? {};
  const mode = params.apply ? 'apply' : 'dry-run';
  const outputDir = path.join(repoRoot, 'reporot-fixes');
  const backupsDir = path.join(outputDir, 'backups');

  fs.mkdirSync(outputDir, { recursive: true });
  if (params.apply) {
    fs.mkdirSync(backupsDir, { recursive: true });
  }

  const actions: FixActionRecord[] = [];
  const handledFingerprints = new Set<string>();

  // Group git-mv path/link replacements by target document file so multiple fixes in one doc apply cleanly in 1 pass
  const renameFixesByDoc = new Map<
    string,
    Array<{ finding: Finding; oldRel: string; newRel: string }>
  >();

  for (const f of report.findings) {
    if (f.ruleId === 'D-10' && f.file.startsWith('.cursor/rules/') && f.file.endsWith('.md')) {
      const srcAbs = path.join(repoRoot, f.file);
      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(srcAbs);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink() || !lst.isFile()) continue;

      const originalContent = fs.readFileSync(srcAbs, 'utf8');
      const hasFrontmatter = originalContent.startsWith('---\n') || originalContent.startsWith('---\r\n');
      const newContent = hasFrontmatter
        ? originalContent
        : `---\ndescription: Migrated Cursor Rule (${path.posix.basename(f.file, '.md')})\nalwaysApply: false\n---\n\n${originalContent}`;

      const targetRel = `${f.file.slice(0, -3)}.mdc`;
      const previewFileName = `${f.file.replace(/\//g, '__')}.patch`;
      const previewPatchPath = path.join(outputDir, previewFileName);
      const patchBody = [
        `--- a/${f.file}`,
        `+++ b/${targetRel}`,
        `@@ -1 +1 @@`,
        `# Deterministic D-10 Remediation: rename .md -> .mdc and ensure valid YAML frontmatter`,
        newContent,
      ].join('\n');
      fs.writeFileSync(previewPatchPath, patchBody, 'utf8');

      let backupPath: string | undefined;
      let didApply = false;
      if (params.apply) {
        const destAbs = path.join(repoRoot, targetRel);
        if (!fs.existsSync(destAbs)) {
          backupPath = path.join(backupsDir, `${f.file.replace(/\//g, '__')}.bak`);
          fs.copyFileSync(srcAbs, backupPath);
          fs.writeFileSync(destAbs, newContent, 'utf8');
          fs.unlinkSync(srcAbs);
          didApply = true;
        }
      }

      handledFingerprints.add(f.fingerprint);
      actions.push({
        ruleId: f.ruleId,
        sourceFile: f.file,
        targetFile: targetRel,
        description: `Migrate silent dead Cursor rule '${f.file}' -> '${targetRel}'`,
        applied: didApply,
        previewPatchPath,
        backupPath,
      });
      continue;
    }

    const renamed = resolveFindingRename(f, renamedFiles);
    if (renamed) {
      const list = renameFixesByDoc.get(f.file) ?? [];
      list.push({ finding: f, oldRel: renamed.oldRel, newRel: renamed.newRel });
      renameFixesByDoc.set(f.file, list);
    }
  }

  // Apply grouped git-mv renamed path/link patches per document
  for (const [docRel, items] of renameFixesByDoc.entries()) {
    const docAbs = path.join(repoRoot, docRel);
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(docAbs);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink() || !lst.isFile()) continue;

    const originalContent = fs.readFileSync(docAbs, 'utf8');
    let updatedContent = originalContent;
    const appliedPairs: string[] = [];
    const seenPairs = new Set<string>();

    for (const item of items) {
      const pairKey = `${item.oldRel}->${item.newRel}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
      const next = applyPathReplacementInMarkdown(updatedContent, docRel, item.oldRel, item.newRel);
      if (next !== updatedContent) {
        updatedContent = next;
        appliedPairs.push(`'${item.oldRel}' -> '${item.newRel}'`);
      }
    }

    if (updatedContent === originalContent) continue;

    const previewFileName = `${docRel.replace(/\//g, '__')}.patch`;
    const previewPatchPath = path.join(outputDir, previewFileName);
    const patchBody = buildUnifiedPatchPreview(docRel, originalContent, updatedContent);
    fs.writeFileSync(previewPatchPath, patchBody, 'utf8');

    let backupPath: string | undefined;
    let didApply = false;
    if (params.apply) {
      backupPath = path.join(backupsDir, `${docRel.replace(/\//g, '__')}.bak`);
      fs.copyFileSync(docAbs, backupPath);
      fs.writeFileSync(docAbs, updatedContent, 'utf8');
      didApply = true;
    }

    for (const item of items) {
      handledFingerprints.add(item.finding.fingerprint);
    }

    const ruleIds = Array.from(new Set(items.map((it) => it.finding.ruleId))).join('/');
    actions.push({
      ruleId: ruleIds,
      sourceFile: docRel,
      targetFile: docRel,
      description: `Update git-renamed path(s) in '${docRel}': ${appliedPairs.join(', ')}`,
      applied: didApply,
      previewPatchPath,
      backupPath,
    });
  }

  const manualFindings = report.findings.filter((f: Finding) => !handledFingerprints.has(f.fingerprint));
  const unfixableCount = manualFindings.length;

  // Write human-readable remediation manifest into ./reporot-fixes/SUMMARY.json
  const summaryPayload = {
    generatedAt: new Date().toISOString(),
    mode,
    actions,
    manualReviewFindings: manualFindings.map((f: Finding) => ({
      ruleId: f.ruleId,
      file: f.file,
      line: f.line,
      entity: f.entity,
      suggestion: f.suggestion ?? f.message,
    })),
  };
  fs.writeFileSync(
    path.join(outputDir, 'SUMMARY.json'),
    JSON.stringify(summaryPayload, null, 2) + '\n',
    'utf8'
  );

  return {
    mode,
    outputDir,
    actions,
    unfixableCount,
  };
}
