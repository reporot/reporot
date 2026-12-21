import fs from 'node:fs';
import path from 'node:path';
import type { Finding } from '../protocol/index.js';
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

/**
 * Safe remediation generator (`npx reporot fix [path] --dry-run | --apply`):
 * - Default `--dry-run`: writes non-destructive patch previews into `./reporot-fixes/` without modifying working tree.
 * - `--apply`: creates backup copies under `./reporot-fixes/backups/` before applying safe deterministic fixes
 *   (e.g. migrating `.cursor/rules/*.md` -> `.mdc` with YAML frontmatter).
 */
export async function runSafeFixes(params: {
  repoPath: string;
  apply?: boolean;
}): Promise<RunFixResult> {
  const report = await auditRepoDocs({ repoPath: params.repoPath, respectBaseline: true });
  const repoRoot = report.repoRoot;
  const mode = params.apply ? 'apply' : 'dry-run';
  const outputDir = path.join(repoRoot, 'reporot-fixes');
  const backupsDir = path.join(outputDir, 'backups');

  fs.mkdirSync(outputDir, { recursive: true });
  if (params.apply) {
    fs.mkdirSync(backupsDir, { recursive: true });
  }

  const actions: FixActionRecord[] = [];
  let unfixableCount = 0;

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

      actions.push({
        ruleId: f.ruleId,
        sourceFile: f.file,
        targetFile: targetRel,
        description: `Migrate silent dead Cursor rule '${f.file}' -> '${targetRel}'`,
        applied: didApply,
        previewPatchPath,
        backupPath,
      });
    } else {
      unfixableCount++;
    }
  }

  // Write human-readable remediation manifest into ./reporot-fixes/SUMMARY.json
  const summaryPayload = {
    generatedAt: new Date().toISOString(),
    mode,
    actions,
    manualReviewFindings: report.findings
      .filter((f: Finding) => !(f.ruleId === 'D-10' && f.file.endsWith('.md')))
      .map((f: Finding) => ({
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
