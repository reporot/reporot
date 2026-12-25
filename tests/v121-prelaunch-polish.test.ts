import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  auditRepoDocs,
  BRAND_WATERMARK,
  renderForensicsSvgCard,
  runInitCi,
  runSafeFixes,
  scanRepoSessions,
} from '../dist/index.js';

const execFileAsync = promisify(execFile);
const CLI_DIST_PATH = path.resolve(import.meta.dirname, '..', 'dist', 'cli.js');

function initTempGitRepo(repoDir: string): (args: string[]) => string {
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@reporot.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@reporot.com',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (args: string[]) =>
    execFileSync('git', args, { cwd: repoDir, env: gitEnv, stdio: 'pipe', timeout: 10_000 })
      .toString('utf8')
      .trim();
  git(['init', '-b', 'main']);
  git(['config', '--local', 'commit.gpgsign', 'false']);
  return git;
}

test('v1.2.1 A-6: reporot-fixes/SUMMARY.json and .reporot-baseline.json never self-poison D-02 tombstone findings', async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'reporot-v121-d02-')));
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.cursor', 'rules'), { recursive: true });

  try {
    const git = initTempGitRepo(repoDir);
    fs.writeFileSync(
      path.join(repoDir, 'src', 'payments.ts'),
      'export function chargeLegacyInvoice(id: string) { return id; }\nexport function chargeModernInvoice(id: string) { return id; }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, 'CLAUDE.md'),
      '# Payments\n\nCall `chargeLegacyInvoice` when reconciling orders.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, '.cursor', 'rules', 'legacy.md'),
      '# Cursor rule\nMention chargeLegacyInvoice here too.\n',
      'utf8'
    );
    git(['add', '-A']);
    git(['commit', '-m', 'chore: initial']);

    // Delete chargeLegacyInvoice in next commit so D-02 triggers
    fs.writeFileSync(
      path.join(repoDir, 'src', 'payments.ts'),
      'export function chargeModernInvoice(id: string) { return id; }\n',
      'utf8'
    );
    git(['add', '-A']);
    git(['commit', '-m', 'refactor: remove chargeLegacyInvoice']);

    const before = await auditRepoDocs({ repoPath: repoDir, respectBaseline: false });
    assert.ok(
      before.findings.some((f) => f.ruleId === 'D-02' && f.entity.includes('chargeLegacyInvoice')),
      'Expected D-02 finding for chargeLegacyInvoice before fix --dry-run'
    );

    // Run fix --dry-run (writes reporot-fixes/SUMMARY.json) AND init-ci (writes .reporot-baseline.json)
    await runSafeFixes({ repoPath: repoDir, apply: false });
    // Also inject chargeLegacyInvoice directly into reporot-fixes/SUMMARY.json & .reporot-baseline.json
    fs.writeFileSync(
      path.join(repoDir, 'reporot-fixes', 'SUMMARY.json'),
      JSON.stringify({ note: 'chargeLegacyInvoice' }),
      'utf8'
    );
    await runInitCi(repoDir);

    // Re-running auditRepoDocs with respectBaseline: false MUST STILL catch D-02 (idempotent, zero self-poisoning!)
    const after = await auditRepoDocs({ repoPath: repoDir, respectBaseline: false });
    assert.ok(
      after.findings.some((f) => f.ruleId === 'D-02' && f.entity.includes('chargeLegacyInvoice')),
      `Expected D-02 finding to survive reporot-fixes/ & .reporot-baseline.json, got: ${JSON.stringify(after.findings)}`
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v1.2.1 A-6: D-11 suggestion never recommends symlinks, >=200% Codex quota formats as Nx 5h windows, and 4-line teaser stays <100 cols', async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'reporot-v121-ui-')));
  const repoDir = path.join(root, 'repo');
  const codexDir = path.join(root, 'codex-home');
  const claudeDir = path.join(root, 'claude-home');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.mkdirSync(path.join(codexDir, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(claudeDir, 'projects'), { recursive: true });

  try {
    // 1. D-11 conflict suggestion must NOT tell users to symlink (since scanner blocks symlinks)
    fs.writeFileSync(path.join(repoDir, 'CLAUDE.md'), '# Claude\nAlways use pnpm.\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'AGENTS.md'), '# Agents\nAlways use yarn.\n', 'utf8');
    const docsRes = await auditRepoDocs({ repoPath: repoDir, respectBaseline: false });
    const d11 = docsRes.findings.find((f) => f.ruleId === 'D-11');
    assert.ok(d11, 'Expected D-11 finding');
    assert.ok(!/symlink/i.test(d11.suggestion ?? ''), `D-11 must not suggest symlink: ${d11.suggestion}`);

    // 2. >=200% cumulative Codex primary window burn formats as `52.4x 5h windows` instead of raw `5243%`
    const nowMs = Date.now();
    const events: unknown[] = [
      {
        type: 'session_meta',
        timestamp: new Date(nowMs - 60_000).toISOString(),
        payload: { id: 'codex-heavy', cwd: repoDir },
      },
    ];
    for (let w = 0; w < 53; w++) {
      events.push(
        {
          type: 'event_msg',
          timestamp: new Date(nowMs - 55_000 + w * 200).toISOString(),
          payload: {
            type: 'token_count',
            info: { last_token_usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 100 } },
            rate_limits: { primary: { used_percent: 1.0, resets_at: 10_000 + w } },
          },
        },
        {
          type: 'event_msg',
          timestamp: new Date(nowMs - 54_900 + w * 200).toISOString(),
          payload: {
            type: 'token_count',
            info: { last_token_usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 100 } },
            rate_limits: { primary: { used_percent: w === 52 ? 44.0 : 100.0, resets_at: 10_000 + w } },
          },
        }
      );
    }
    fs.writeFileSync(
      path.join(codexDir, 'sessions', 'rollout-heavy.jsonl'),
      events.map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf8'
    );

    const sessionRes = await scanRepoSessions({
      repoPath: repoDir,
      claudeConfigDir: claudeDir,
      codexHomeDir: codexDir,
      nowMs,
      sinceDays: 30,
    });
    assert.equal(sessionRes.codexNativePrimaryUsedPercent, 5243);
    assert.match(sessionRes.claudeQuotaReferenceText, /52\.4x 5h windows/);

    const svg = renderForensicsSvgCard({
      repoRoot: repoDir,
      sessionReport: sessionRes,
      docsFindings: docsRes.findings,
      redact: 'strict',
    });
    assert.match(svg, /Codex: 52\.4x 5h win/);
    assert.ok(!svg.includes('5243%'));

    // 3. CLI --version prints 1.2.1, 0-session cold start avoids awkward "~0% peak 5h block", and 4-line contract teaser stays <100 cols without duplicate "(reporot.com)"
    const { stdout: verOut } = await execFileAsync(process.execPath, [CLI_DIST_PATH, '--version']);
    assert.equal(verOut.trim(), '1.3.1');

    fs.writeFileSync(path.join(repoDir, 'src.ts'), 'export const SINGLE_VAR = process.env.ONLY_ONE_VAR;\n', 'utf8');
    const { stdout: zeroSessOut } = await execFileAsync(process.execPath, [CLI_DIST_PATH, repoDir], {
      env: { ...process.env, CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: path.join(root, 'empty-codex') },
    });
    assert.match(zeroSessOut, /No matching Claude Code or Codex sessions found for this repo/);
    assert.ok(!zeroSessOut.includes('~0% of your observed peak 5h block'));

    const boxStart = zeroSessOut.indexOf('Pro Contract Preview');
    assert.ok(boxStart >= 0, 'Expected 3-line Pro Contract Preview teaser in CLI output');
    const teaserLines = zeroSessOut
      .slice(boxStart)
      .trimEnd()
      .split('\n')
      .slice(0, 3);
    assert.equal(teaserLines.length, 3);
    assert.ok(teaserLines[1].includes('1 env var ·'));
    assert.ok(teaserLines[2].includes('https://reporot.com/?utm_source=cli_report#pricing'));
    assert.ok(!teaserLines[2].includes(`(${BRAND_WATERMARK})`));
    for (const line of teaserLines) {
      assert.ok(line.length < 100, `Expected teaser line <100 cols, got ${line.length}: ${line}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
