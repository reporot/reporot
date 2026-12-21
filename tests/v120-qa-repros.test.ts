import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  auditRepoDocs,
  computeCausalWasteJoin,
  discoverSafeRepoInventory,
  measureExposedContractSurface,
  parseMarkdownDocument,
  renderForensicsSvgCard,
  runSafeFixes,
  scanRepoSessions,
} from '../dist/index.js';

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_DIST_PATH = path.resolve(THIS_DIR, '..', 'dist', 'cli.js');

function createTempDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function initSyntheticGitRepo(repoDir: string): (args: string[]) => void {
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Synthetic QA',
    GIT_AUTHOR_EMAIL: 'qa@example.com',
    GIT_COMMITTER_NAME: 'Synthetic QA',
    GIT_COMMITTER_EMAIL: 'qa@example.com',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (args: string[]) => {
    execFileSync('git', args, {
      cwd: repoDir,
      env: gitEnv,
      stdio: 'pipe',
      timeout: 8000,
    });
  };
  git(['init', '-b', 'main']);
  git(['config', '--local', 'commit.gpgsign', 'false']);
  return git;
}

test('v1.2.0 Bug #1: Monorepo sub-service nested relative path resolves via ancestor walk (0 FP)', async () => {
  const root = createTempDir('reporot-v120-bug1-');
  const repoDir = path.join(root, 'acme-monorepo');
  fs.mkdirSync(path.join(repoDir, 'services', 'svc-a', 'docs'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'services', 'svc-a', 'internal', 'service'), { recursive: true });

  try {
    fs.writeFileSync(
      path.join(repoDir, 'services', 'svc-a', 'internal', 'service', 'turn_engine.go'),
      'package service\n\nfunc RunTurnEngine() {}\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, 'services', 'svc-a', 'docs', 'design.md'),
      [
        '# Service A Design',
        '',
        'The core state machine lives in `internal/service/turn_engine.go` and `internal/service/turn_engine.go:1-3`.',
        '',
      ].join('\n'),
      'utf8'
    );

    const report = await auditRepoDocs({ repoPath: repoDir, respectBaseline: false });
    assert.equal(
      report.findings.length,
      0,
      `Expected 0 false positives for monorepo sub-service path, got: ${JSON.stringify(report.findings)}`
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v1.2.0 Bug #2: Strip :line / :start-end / #L anchors, skip date masks, and deduplicate dead-path spam', async () => {
  const root = createTempDir('reporot-v120-bug2-');
  const repoDir = path.join(root, 'acme-anchors');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });

  try {
    fs.writeFileSync(
      path.join(repoDir, 'src', 'index.ts'),
      'export const version = 1;\nexport function boot() { return true; }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, 'CLAUDE.md'),
      [
        '# Acme Anchors',
        '',
        'Valid anchors: `src/index.ts:12`, `src/index.ts:45-60`, `src/index.ts:45-60:12`, `src/index.ts#L12-L30`.',
        'Template mask: `src/export_YYYYMMDD_HHMM.json` and `src/report_XXXX.md`.',
        '',
        '## Missing File Repeated Across Lines',
        'First ref: `src/missing.ts:12`',
        'Second ref: `src/missing.ts:45-60`',
        'Third ref: `src/missing.ts:99:4`',
        'Fourth ref: `src/missing.ts#L10-L20`',
        '',
      ].join('\n'),
      'utf8'
    );

    const report = await auditRepoDocs({ repoPath: repoDir, respectBaseline: false });
    const d01 = report.findings.filter((f) => f.ruleId === 'D-01');
    assert.equal(
      d01.length,
      1,
      `Expected exactly 1 deduplicated D-01 finding for src/missing.ts, got ${d01.length}: ${JSON.stringify(d01)}`
    );
    assert.equal(d01[0].entity, 'path:src/missing.ts');
    assert.equal(d01[0].docTier, 'harness');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v1.2.0 Bug #3: Go multi-service D-02 survivor check avoids false positive when symbol survives in sibling service', async () => {
  const root = createTempDir('reporot-v120-bug3-');
  const repoDir = path.join(root, 'acme-go-mono');
  fs.mkdirSync(path.join(repoDir, 'services', 'svc-a'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'services', 'svc-b'), { recursive: true });

  try {
    const git = initSyntheticGitRepo(repoDir);

    // Commit 1: both svc-a and svc-b define NewQuotaService; svc-a also defines ExtinctLegacyHelper
    fs.writeFileSync(
      path.join(repoDir, 'services', 'svc-a', 'service.go'),
      [
        'package svca',
        '',
        'func NewQuotaService() string { return "a" }',
        'func ExtinctLegacyHelper() string { return "old" }',
        '',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, 'services', 'svc-b', 'service.go'),
      [
        'package svcb',
        '',
        'func NewQuotaService() string { return "b" }',
        '',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, 'CLAUDE.md'),
      [
        '# Go Monorepo',
        '',
        'Call `NewQuotaService()` for quota checks.',
        '',
      ].join('\n'),
      'utf8'
    );
    git(['add', '-A']);
    git(['commit', '-m', 'chore: initial services']);

    // Commit 2: delete NewQuotaService and ExtinctLegacyHelper from svc-a; svc-b STILL defines NewQuotaService!
    fs.writeFileSync(
      path.join(repoDir, 'services', 'svc-a', 'service.go'),
      'package svca\n\nfunc HealthyHandler() string { return "ok" }\n',
      'utf8'
    );
    git(['add', '-A']);
    git(['commit', '-m', 'refactor: remove duplicate NewQuotaService from svc-a']);

    const report = await auditRepoDocs({ repoPath: repoDir, respectBaseline: false });
    const d02 = report.findings.filter((f) => f.ruleId === 'D-02');
    assert.equal(
      d02.length,
      0,
      `Expected 0 D-02 false positives when NewQuotaService survives in svc-b, got: ${JSON.stringify(d02)}`
    );

    // Verify genuinely extinct symbol still triggers D-02
    fs.writeFileSync(
      path.join(repoDir, 'CLAUDE.md'),
      '# Go Monorepo\n\nCall `NewQuotaService()` and `ExtinctLegacyHelper()`.\n',
      'utf8'
    );
    const report2 = await auditRepoDocs({ repoPath: repoDir, respectBaseline: false });
    const d02Extinct = report2.findings.filter((f) => f.ruleId === 'D-02');
    assert.equal(d02Extinct.length, 1);
    assert.equal(d02Extinct[0].entity, 'symbol:ExtinctLegacyHelper');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v1.2.0 Bug #4: yarn global add & yarn <dep-bin> (remotion) produce 0 D-01 false positives', async () => {
  const root = createTempDir('reporot-v120-bug4-');
  const repoDir = path.join(root, 'acme-yarn');
  fs.mkdirSync(repoDir, { recursive: true });

  try {
    fs.writeFileSync(
      path.join(repoDir, 'package.json'),
      JSON.stringify(
        {
          name: 'acme-video-app',
          scripts: { build: 'tsc' },
          devDependencies: {
            remotion: '^4.0.0',
            typescript: '^5.8.0',
          },
        },
        null,
        2
      ),
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, 'CLAUDE.md'),
      [
        '# Video Pipeline',
        '',
        'Install globally with `yarn global add some-cli` and render with `yarn remotion render`.',
        '',
        '```bash',
        'yarn global add some-cli',
        'yarn remotion render src/Root.tsx out/video.mp4',
        'yarn tsc --noEmit',
        '```',
        '',
      ].join('\n'),
      'utf8'
    );

    const report = await auditRepoDocs({ repoPath: repoDir, respectBaseline: false });
    assert.equal(
      report.findings.length,
      0,
      `Expected 0 D-01 false positives for yarn global & yarn dep-bin, got: ${JSON.stringify(report.findings)}`
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v1.2.0 Bug #5: computeCausalWasteJoin deduplicates unique failed tool executions across multiple docs', () => {
  const sharedFailure = {
    sessionId: 'sess-acme-1',
    agent: 'claude' as const,
    toolName: 'Bash',
    command: 'npm run test:legacy',
    errorSnippet: 'Missing script: "test:legacy"',
    wastedTokens: 12_000,
    wastedUsd: 0.42,
  };

  const findingA = {
    ruleId: 'D-01' as const,
    severity: 'high' as const,
    file: 'CLAUDE.md',
    line: 5,
    headingSlug: 'commands',
    entity: 'script:test:legacy',
    ordinalWithinHeading: 0,
    fingerprint: 'aaaa1111bbbb2222',
    title: 'Dead Package Script',
    message: 'Dead script test:legacy',
    defaultOn: true,
  };

  const findingB = {
    ruleId: 'D-01' as const,
    severity: 'high' as const,
    file: 'AGENTS.md',
    line: 8,
    headingSlug: 'testing',
    entity: 'script:test:legacy',
    ordinalWithinHeading: 0,
    fingerprint: 'cccc3333dddd4444',
    title: 'Dead Package Script',
    message: 'Dead script test:legacy',
    defaultOn: true,
  };

  const join = computeCausalWasteJoin({
    findings: [findingA, findingB],
    failedToolExecutions: [sharedFailure],
  });

  assert.equal(join.entries.length, 2);
  assert.equal(join.uniqueFailedCallsCount, 1);
  assert.equal(join.totalProvenBurnTokens, 12_000);
  assert.equal(join.totalProvenBurnUsd, 0.42);
});

test('v1.2.0 Bug #6: Non-Git parent skips .worktrees & nested git repos (< 200ms) and measureExposedContractSurface (< 50ms)', async () => {
  const root = createTempDir('reporot-v120-bug6-');
  const workspaceDir = path.join(root, 'non-git-workspace');
  fs.mkdirSync(path.join(workspaceDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, '.worktrees', 'wt-1', 'src'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, 'nested-child-repo', '.git'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, 'nested-child-repo', 'docs'), { recursive: true });

  try {
    fs.writeFileSync(path.join(workspaceDir, 'src', 'app.ts'), 'export function mainApp() { return 1; }\n', 'utf8');
    fs.writeFileSync(path.join(workspaceDir, 'README.md'), '# Workspace\nSee `src/app.ts`.\n', 'utf8');

    // Heavy noise inside .worktrees and nested-child-repo (must be skipped!)
    for (let i = 0; i < 60; i++) {
      fs.writeFileSync(
        path.join(workspaceDir, '.worktrees', 'wt-1', 'src', `wt_${i}.md`),
        '# Worktree\nSee `src/does-not-exist.ts`.\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(workspaceDir, 'nested-child-repo', 'docs', `child_${i}.md`),
        '# Child Repo\nSee `src/does-not-exist-child.ts`.\n',
        'utf8'
      );
    }

    const t0 = performance.now();
    const inv = await discoverSafeRepoInventory(workspaceDir);
    const invMs = performance.now() - t0;

    assert.ok(invMs < 200, `Expected non-git discovery < 200ms, took ${invMs.toFixed(1)}ms`);
    assert.ok(!inv.safeFiles.some((f) => f.relPath.startsWith('.worktrees/')));
    assert.ok(!inv.safeFiles.some((f) => f.relPath.startsWith('nested-child-repo/')));

    // Large doc corpus + many exported symbols -> O(1) Set lookup must run in < 50ms
    const manyExports: string[] = [];
    for (let i = 0; i < 1500; i++) {
      manyExports.push(`export function syntheticExportSymbol_${i}() { return ${i}; }`);
    }
    fs.writeFileSync(path.join(workspaceDir, 'src', 'exports.ts'), manyExports.join('\n') + '\n', 'utf8');
    const inv2 = await discoverSafeRepoInventory(workspaceDir);

    const bigDocLines: string[] = ['# Huge Synthetic Corpus'];
    for (let i = 0; i < 4000; i++) {
      bigDocLines.push(`Paragraph ${i}: references syntheticExportSymbol_${i % 200} and routine prose content.`);
    }
    const bigParsedDoc = parseMarkdownDocument('docs/huge.md', bigDocLines.join('\n'));
    const parsedDocs = Array.from({ length: 12 }, (_, idx) => ({
      ...bigParsedDoc,
      relPath: `docs/huge-${idx}.md`,
    }));

    const ts0 = performance.now();
    const surface = measureExposedContractSurface(inv2, parsedDocs);
    const surfMs = performance.now() - ts0;

    assert.ok(surfMs < 50, `Expected measureExposedContractSurface < 50ms, took ${surfMs.toFixed(1)}ms`);
    assert.ok(surface.exportedSymbolsCount >= 1500);
    assert.equal(surface.docReferencedSymbolsCount, 200);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v1.2.0 Bug #7: git mv src/old-name.ts src/new-name.ts -> fix --dry-run patch & fix --apply yields 0 findings', async () => {
  const root = createTempDir('reporot-v120-bug7-');
  const repoDir = path.join(root, 'acme-fix');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });

  try {
    const git = initSyntheticGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, 'src', 'old-name.ts'), 'export const value = 42;\n', 'utf8');
    fs.writeFileSync(
      path.join(repoDir, 'CLAUDE.md'),
      '# Acme Fix\n\nRead `src/old-name.ts` before modifying state.\n',
      'utf8'
    );
    git(['add', '-A']);
    git(['commit', '-m', 'chore: initial']);

    git(['mv', 'src/old-name.ts', 'src/new-name.ts']);
    git(['commit', '-m', 'refactor: rename old-name to new-name']);

    // 1. Dry-run generates 1 deterministic patch without mutating CLAUDE.md
    const dryRes = await runSafeFixes({ repoPath: repoDir, apply: false });
    assert.equal(dryRes.mode, 'dry-run');
    assert.equal(dryRes.actions.length, 1);
    assert.equal(dryRes.actions[0].applied, false);
    assert.equal(dryRes.unfixableCount, 0);
    assert.ok(fs.existsSync(dryRes.actions[0].previewPatchPath));
    assert.match(fs.readFileSync(path.join(repoDir, 'CLAUDE.md'), 'utf8'), /src\/old-name\.ts/);

    // 2. Apply updates CLAUDE.md, creates backup, and leaves 0 findings on subsequent docs audit
    const applyRes = await runSafeFixes({ repoPath: repoDir, apply: true });
    assert.equal(applyRes.mode, 'apply');
    assert.equal(applyRes.actions.length, 1);
    assert.equal(applyRes.actions[0].applied, true);
    assert.ok(applyRes.actions[0].backupPath && fs.existsSync(applyRes.actions[0].backupPath));
    assert.match(fs.readFileSync(path.join(repoDir, 'CLAUDE.md'), 'utf8'), /src\/new-name\.ts/);

    const afterAudit = await auditRepoDocs({ repoPath: repoDir, respectBaseline: false });
    assert.equal(
      afterAudit.findings.length,
      0,
      `Expected 0 findings after fix --apply, got: ${JSON.stringify(afterAudit.findings)}`
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v1.2.0 UI #8 & S-05 Drivers: Pure Codex repo quota subtitle in CLI + SVG card and S-05 top replay sources', async () => {
  const root = createTempDir('reporot-v120-ui8-');
  const targetRepo = path.join(root, 'acme-codex-only');
  const claudeDir = path.join(root, 'claude-home');
  const codexDir = path.join(root, 'codex-home');
  const sessionsDir = path.join(codexDir, 'sessions', '2026', '12');

  fs.mkdirSync(targetRepo, { recursive: true });
  fs.mkdirSync(path.join(claudeDir, 'projects'), { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });

  const nowMs = Date.now();
  const t0 = nowMs - 600_000;

  try {
    // Pure Codex session with native primary window burn + giant Bash (git diff) output triggering S-05
    const codexEvents = [
      {
        type: 'session_meta',
        timestamp: new Date(t0).toISOString(),
        payload: { id: 'codex-pure-01', cwd: targetRepo },
      },
      {
        type: 'response_item',
        timestamp: new Date(t0 + 1_000).toISOString(),
        payload: {
          type: 'function_call',
          call_id: 'call_diff_1',
          name: 'shell_command',
          arguments: JSON.stringify({ command: 'git diff /secret/private/path.ts' }),
        },
      },
      {
        type: 'response_item',
        timestamp: new Date(t0 + 2_000).toISOString(),
        payload: {
          type: 'function_call_output',
          call_id: 'call_diff_1',
          output: 'D'.repeat(24_000),
        },
      },
      {
        type: 'event_msg',
        timestamp: new Date(t0 + 5_000).toISOString(),
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { total_tokens: 12_500 },
            last_token_usage: { input_tokens: 12_000, cached_input_tokens: 0, output_tokens: 500 },
          },
          rate_limits: { primary: { used_percent: 12.0, resets_at: 9000 } },
        },
      },
      {
        type: 'event_msg',
        timestamp: new Date(t0 + 15_000).toISOString(),
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { total_tokens: 25_000 },
            last_token_usage: { input_tokens: 12_000, cached_input_tokens: 10_000, output_tokens: 500 },
          },
          rate_limits: { primary: { used_percent: 30.5, resets_at: 9000 } },
        },
      },
    ];

    fs.writeFileSync(
      path.join(sessionsDir, 'rollout-pure-codex.jsonl'),
      codexEvents.map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf8'
    );

    const report = await scanRepoSessions({
      repoPath: targetRepo,
      agents: ['claude', 'codex'],
      claudeConfigDir: claudeDir,
      codexHomeDir: codexDir,
      nowMs,
      sinceDays: 30,
    });

    assert.equal(report.claudeSessionsCount, 0);
    assert.equal(report.codexSessionsCount, 1);
    assert.equal(report.codexNativePrimaryUsedPercent, 18.5);
    assert.equal(
      report.claudeQuotaReferenceText,
      'Codex Primary Window Quota Burn: 18.5% across 1 session(s)'
    );
    assert.ok(!/peak 5h block/i.test(report.claudeQuotaReferenceText));

    // Verify S-05 top replay sources attributes `shell_command (git diff)` without leaking `/secret/private/path.ts`!
    const s05Details = report.rules['S-05'].details.join('\n');
    assert.match(s05Details, /Top replay sources:.*shell_command \(git diff\) \(1x, avg 24\.0k chars\)/);
    assert.ok(!s05Details.includes('/secret/private/path.ts'));

    // Verify SVG card embeds the Codex subtitle instead of ~0% 5h block
    const svg = renderForensicsSvgCard({
      repoRoot: targetRepo,
      sessionReport: report,
      docsFindings: [],
    });
    assert.match(svg, /Codex Primary Window Quota Burn: 18\.5% across 1 session\(s\)/);
    assert.ok(!/peak 5h block/i.test(svg));

    // Verify CLI `scan` prints the Codex subtitle cleanly
    const { stdout: cliOut } = await execFileAsync(
      process.execPath,
      [CLI_DIST_PATH, 'scan', targetRepo, '--since', '30d'],
      {
        env: {
          ...process.env,
          CLAUDE_CONFIG_DIR: claudeDir,
          CODEX_HOME: codexDir,
        },
      }
    );
    assert.match(cliOut, /Quota Reference: Codex Primary Window Quota Burn: 18\.5% across 1 session\(s\)/);
    assert.ok(!/peak 5h block/i.test(cliOut));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
