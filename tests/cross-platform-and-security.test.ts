import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BRAND_WATERMARK,
  auditRepoDocs,
  canonicalizePath,
  isPathEqualOrInside,
  measureResidentHarnessContext,
  parseMarkdownDocument,
  pathComparisonKey,
  renderForensicsSvgCard,
  resolveGitCommonDirFs,
  runInitCi,
  runSafeFixes,
  type Finding,
} from '../dist/index.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPOROT_PKG_JSON = path.resolve(THIS_DIR, '..', 'package.json');

/**
 * Create a lightweight pure-fs Git repo directory (no `git init`/`add`/`commit` needed)
 * so `git ls-files -z --cached --others --exclude-standard` treats it as a valid Git repository.
 */
function makeMinimalGitDir(repoDir: string): void {
  const dotGit = path.join(repoDir, '.git');
  fs.mkdirSync(path.join(dotGit, 'objects'), { recursive: true });
  fs.mkdirSync(path.join(dotGit, 'refs', 'heads'), { recursive: true });
  fs.writeFileSync(path.join(dotGit, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
}

test('DoD #3 Hard Assertion: reporot/package.json dependencies strictly deep-equals {}', () => {
  const pkg = JSON.parse(fs.readFileSync(REPOROT_PKG_JSON, 'utf8')) as {
    name?: string;
    dependencies?: Record<string, string>;
  };
  assert.equal(pkg.name, 'reporot');
  assert.deepStrictEqual(pkg.dependencies, {});
});

test('Cross-platform canonicalizePath & isPathEqualOrInside bidirectional equivalence across Win/PS/GitBash/WSL2', () => {
  const variants = [
    '\\\\?\\C:\\Users\\dev\\app\\',
    'C:\\Users\\dev\\app',
    '/c/Users/dev/app',
    '/mnt/c/Users/dev/app',
  ];

  const canonicals = variants.map((v) => canonicalizePath(v));
  for (const c of canonicals) {
    assert.equal(c, 'c:/Users/dev/app');
  }

  const keys = variants.map((v) => pathComparisonKey(v));
  for (const k of keys) {
    assert.equal(k, 'c:/users/dev/app');
  }

  // Bidirectional equivalence across all 4x4 combinations
  for (const a of variants) {
    for (const b of variants) {
      assert.equal(isPathEqualOrInside(a, b), true, `Expected ${a} === ${b}`);
    }
  }

  // Nested subdirectory containment across mixed shells
  assert.equal(
    isPathEqualOrInside('\\\\?\\C:\\Users\\dev\\app\\packages\\api', '/mnt/c/Users/dev/app'),
    true
  );
  assert.equal(
    isPathEqualOrInside('/mnt/c/Users/dev/app/src/index.ts', 'C:\\Users\\dev\\app'),
    true
  );
  assert.equal(
    isPathEqualOrInside('/c/Users/dev/app/src/index.ts', '\\\\?\\C:\\Users\\dev\\app\\'),
    true
  );

  // Prefix boundary rejection (app2 is NOT inside app)
  assert.equal(isPathEqualOrInside('/mnt/c/Users/dev/app2', 'C:\\Users\\dev\\app'), false);
  assert.equal(isPathEqualOrInside('/c/Users/dev/other', '/mnt/c/Users/dev/app'), false);
});

test('Anti-symlink escape: auditRepoDocs skips symlink pointing to outside secret file and never reads it', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reporot-sec-symlink-'));
  try {
    const repoDir = path.join(root, 'repo');
    const outsideDir = path.join(root, 'outside-secret');
    fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    makeMinimalGitDir(repoDir);

    const outsideSecretFile = path.join(outsideDir, 'secret-doc.md');
    fs.writeFileSync(
      outsideSecretFile,
      '# Secret Outside\n\nTODO: SECRET_SHOULD_NEVER_BE_READ\nSee `src/secret-escape.ts`.\n',
      'utf8'
    );

    // Safe doc inside repo
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Safe Repo\n\nAll good.\n', 'utf8');

    // Symlink inside repo pointing outside repoRoot
    fs.symlinkSync(outsideSecretFile, path.join(repoDir, 'docs', 'escaped-link.md'));

    const report = await auditRepoDocs({ repoPath: repoDir, respectBaseline: false });

    assert.ok(report.skippedSymlinks >= 1, `Expected skippedSymlinks >= 1, got ${report.skippedSymlinks}`);
    assert.ok(!report.auditedDocFiles.includes('docs/escaped-link.md'));
    const serialized = JSON.stringify(report);
    assert.ok(!serialized.includes('secret-escape.ts'));
    assert.ok(!serialized.includes('SECRET_SHOULD_NEVER_BE_READ'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Oversized (>1MB), binary (NUL byte), and >10,000-char single-line Markdown safety defenses', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reporot-sec-dos-'));
  try {
    const repoDir = path.join(root, 'repo');
    fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true });
    makeMinimalGitDir(repoDir);

    // 1. Oversized (> 1MB)
    fs.writeFileSync(
      path.join(repoDir, 'docs', 'oversized.md'),
      '# Huge\n' + 'A'.repeat(1_100_000),
      'utf8'
    );

    // 2. Binary with NUL byte (\0)
    fs.writeFileSync(
      path.join(repoDir, 'docs', 'binary.md'),
      Buffer.concat([Buffer.from('# Binary\n'), Buffer.from([0x00, 0x01, 0x02]), Buffer.from('\nTODO: hidden\n')])
    );

    // 3. >10,000-char single line (anti-ReDoS)
    const longLineText = `${'x'.repeat(12_000)} \`src/never-parse-long-line.ts\` TODO: skip\n# Clean Section\nSafe line.\n`;
    fs.writeFileSync(path.join(repoDir, 'docs', 'longline.md'), longLineText, 'utf8');

    const parsedLong = parseMarkdownDocument('docs/longline.md', longLineText);
    assert.equal(parsedLong.lines[0]?.skippedLongLine, true);
    assert.equal(parsedLong.lines[1]?.skippedLongLine, false);

    const startMs = performance.now();
    const report = await auditRepoDocs({ repoPath: repoDir, respectBaseline: false });
    const elapsedMs = performance.now() - startMs;

    assert.ok(
      report.skippedOversizedOrBinary >= 2,
      `Expected >= 2 skipped oversized/binary files, got ${report.skippedOversizedOrBinary}`
    );
    assert.ok(elapsedMs < 2_000, `Expected fast non-blocking scan, took ${elapsedMs}ms`);
    assert.ok(!report.auditedDocFiles.includes('docs/oversized.md'));
    assert.ok(!report.auditedDocFiles.includes('docs/binary.md'));
    assert.ok(report.auditedDocFiles.includes('docs/longline.md'));
    // Long line must not emit findings
    assert.equal(
      report.findings.some((f) => f.entity.includes('never-parse-long-line')),
      false
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Shallow clone (fetch-depth: 1 with .git/shallow and 0 parented commits) gracefully skips D-02', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reporot-shallow-'));
  try {
    const repoDir = path.join(root, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    makeMinimalGitDir(repoDir);
    // Simulate fetch-depth: 1 shallow marker with 0 parented commits
    fs.writeFileSync(
      path.join(repoDir, '.git', 'shallow'),
      '1111111111111111111111111111111111111111\n',
      'utf8'
    );
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Shallow Repo\n\nAll good.\n', 'utf8');

    const report = await auditRepoDocs({ repoPath: repoDir, respectBaseline: false });

    assert.equal(report.tombstoneSkippedShallow, true);
    assert.ok(report.tombstoneNote && report.tombstoneNote.toLowerCase().includes('shallow'));
    assert.equal(report.findings.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('SVG anti-XSS escapes payloads in repoName & findings, stamps watermark, and supports --redact strict', () => {
  const xssPayload = '<script>alert(1)</script>" onload="evil()';
  const maliciousFinding: Finding = {
    ruleId: 'D-01',
    severity: 'high',
    file: `docs/${xssPayload}.md`,
    line: 42,
    headingSlug: 'root',
    entity: `path:${xssPayload}`,
    ordinalWithinHeading: 0,
    fingerprint: 'abcdef0123456789',
    title: `Dead ref ${xssPayload}`,
    message: 'Dead ref',
    defaultOn: true,
  };

  const svg = renderForensicsSvgCard({
    repoName: xssPayload,
    repoRoot: '/tmp/fake',
    docsFindings: [maliciousFinding],
    redact: 'none',
  });

  assert.ok(!svg.includes('<script>'));
  assert.ok(!svg.includes('onload="evil()'));
  assert.ok(svg.includes('&lt;script&gt;alert(1)&lt;/script&gt;&quot; onload=&quot;evil()'));
  assert.ok(svg.includes(BRAND_WATERMARK));
  assert.ok(svg.includes('npx reporot · reporot.com'));

  const strictSvg = renderForensicsSvgCard({
    repoName: 'my-secret-company-repo',
    repoRoot: '/tmp/my-secret-company-repo',
    docsFindings: [
      {
        ...maliciousFinding,
        file: 'docs/internal-billing-secrets.md',
        title: 'Dead Path',
      },
    ],
    redact: 'strict',
  });

  assert.ok(!strictSvg.includes('my-secret-company-repo'));
  assert.ok(!strictSvg.includes('internal-billing-secrets.md'));
  assert.match(strictSvg, /repo-[0-9a-f]{8}/);
  assert.match(strictSvg, /doc-abcdef\.md/);
  assert.ok(strictSvg.includes('npx reporot · reporot.com'));
});

test('runSafeFixes (--dry-run vs --apply on .cursor/rules/legacy.md -> .mdc with .bak) & runInitCi', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reporot-fix-ci-'));
  try {
    const repoDir = path.join(root, 'repo');
    fs.mkdirSync(path.join(repoDir, '.cursor', 'rules'), { recursive: true });
    makeMinimalGitDir(repoDir);

    const legacyMdPath = path.join(repoDir, '.cursor', 'rules', 'legacy.md');
    const legacyContent = '# Legacy Cursor Rule\nAlways run unit tests.\n';
    fs.writeFileSync(legacyMdPath, legacyContent, 'utf8');
    fs.writeFileSync(
      path.join(repoDir, 'CLAUDE.md'),
      '# Harness\n\nCheck `src/missing-file.ts` before edits.\n',
      'utf8'
    );

    // 1. --dry-run creates patch previews without modifying repo files
    const dryRes = await runSafeFixes({ repoPath: repoDir, apply: false });
    assert.equal(dryRes.mode, 'dry-run');
    assert.equal(dryRes.actions.length, 1);
    assert.equal(dryRes.actions[0].applied, false);
    assert.equal(dryRes.actions[0].sourceFile, '.cursor/rules/legacy.md');
    assert.equal(dryRes.actions[0].targetFile, '.cursor/rules/legacy.mdc');
    assert.ok(fs.existsSync(dryRes.actions[0].previewPatchPath));
    assert.ok(fs.existsSync(path.join(dryRes.outputDir, 'SUMMARY.json')));
    assert.equal(fs.existsSync(legacyMdPath), true);
    assert.equal(fs.existsSync(path.join(repoDir, '.cursor', 'rules', 'legacy.mdc')), false);

    // 2. --apply migrates .md -> .mdc with YAML frontmatter and creates .bak backup
    const applyRes = await runSafeFixes({ repoPath: repoDir, apply: true });
    assert.equal(applyRes.mode, 'apply');
    assert.equal(applyRes.actions.length, 1);
    assert.equal(applyRes.actions[0].applied, true);
    assert.ok(applyRes.actions[0].backupPath && applyRes.actions[0].backupPath.endsWith('.bak'));
    assert.equal(fs.existsSync(applyRes.actions[0].backupPath), true);
    assert.equal(fs.readFileSync(applyRes.actions[0].backupPath, 'utf8'), legacyContent);
    assert.equal(fs.existsSync(legacyMdPath), false);

    const migratedMdcPath = path.join(repoDir, '.cursor', 'rules', 'legacy.mdc');
    assert.equal(fs.existsSync(migratedMdcPath), true);
    const mdcText = fs.readFileSync(migratedMdcPath, 'utf8');
    assert.ok(mdcText.startsWith('---\n'));
    assert.ok(mdcText.includes('alwaysApply: false'));
    assert.ok(mdcText.includes(legacyContent));

    // 3. runInitCi freezes remaining static findings into .reporot-baseline.json + creates workflow
    const ciRes = await runInitCi(repoDir);
    assert.ok(ciRes.frozenFindingsCount >= 1);
    assert.equal(fs.existsSync(ciRes.baselinePath), true);
    assert.equal(fs.existsSync(ciRes.workflowPath), true);

    const baselineJson = JSON.parse(fs.readFileSync(ciRes.baselinePath, 'utf8')) as {
      schemaVersion: number;
      entries: Array<{ fingerprint: string }>;
    };
    assert.equal(baselineJson.schemaVersion, 1);
    assert.equal(baselineJson.entries.length, ciRes.frozenFindingsCount);

    const wfYaml = fs.readFileSync(ciRes.workflowPath, 'utf8');
    assert.ok(wfYaml.includes('reporot/reporot-action@v1'));
    assert.ok(wfYaml.includes('REPOROT_LICENSE_TOKEN'));

    // Subsequent audit with respectBaseline: true should suppress the frozen findings
    const postCiAudit = await auditRepoDocs({ repoPath: repoDir, respectBaseline: true });
    assert.equal(postCiAudit.findings.length, 0);
    assert.equal(postCiAudit.baselineSuppressedCount, ciRes.frozenFindingsCount);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Red-Team Regressions: intermediate directory symlink escape blocked in Engine 1, D-11 negation, D-01 bun test & --prefix=', async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'reporot-rt-l1-')));
  try {
    // 1. Intermediate directory symlink (.github -> outside) MUST NOT be read by measureResidentHarnessContext!
    const outsideDir = path.join(root, 'outside-secret');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(
      path.join(outsideDir, 'copilot-instructions.md'),
      'A'.repeat(20_000),
      'utf8'
    );

    const repoDir = path.join(root, 'repo');
    fs.mkdirSync(path.join(repoDir, 'packages', 'web'), { recursive: true });
    makeMinimalGitDir(repoDir);
    fs.symlinkSync(outsideDir, path.join(repoDir, '.github'));

    const resident = measureResidentHarnessContext(repoDir);
    assert.equal(
      resident.alwaysResidentTokens,
      0,
      'Engine 1 must block intermediate directory symlinks (.github -> outside)!'
    );

    // 2. D-11 negation ("Never use npm; always use pnpm.") & D-01 bun test / pnpm deploy / yarn node / --prefix=
    fs.writeFileSync(
      path.join(repoDir, 'package.json'),
      JSON.stringify({ name: 'root', workspaces: ['packages/*'], scripts: { build: 'tsc' } }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, 'packages', 'web', 'package.json'),
      JSON.stringify({ name: 'web', scripts: { 'dev:ui': 'vite' } }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, 'CLAUDE.md'),
      '# Claude\nAlways use pnpm. Never use npm.\n```bash\nbun test\npnpm deploy\nyarn node -v\npnpm --prefix=packages/web run dev:ui\n```\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, 'AGENTS.md'),
      '# Agents\nNever use npm; always use pnpm.\n',
      'utf8'
    );

    const audit = await auditRepoDocs({ repoPath: repoDir });
    assert.equal(
      audit.findings.length,
      0,
      `Expected 0 false positives, got: ${JSON.stringify(audit.findings)}`
    );

    // 3. POSIX /mnt/c/... style mounted path still walks real fs via resolveGitCommonDirFs
    assert.equal(resolveGitCommonDirFs('C:\\nonexistent\\win\\path'), null);
    assert.ok(resolveGitCommonDirFs(repoDir)?.endsWith('/.git'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
