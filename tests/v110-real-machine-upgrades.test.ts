import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import {
  auditRepoDocs,
  extractCwdFromHeaderChunk,
  scanRepoSessions,
} from '../dist/index.js';

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_DIST_PATH = path.resolve(THIS_DIR, '..', 'dist', 'cli.js');

const zstdCompressSyncFn = (
  zlib as unknown as { zstdCompressSync?: (input: Buffer) => Buffer }
).zstdCompressSync;

function createTempDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('v1.1.0 #1: .jsonl.zst Codex archived_sessions fast 64KB cwd skip + full streaming waste + duplicate token_count guard', async (t) => {
  if (typeof zstdCompressSyncFn !== 'function') {
    t.skip('Node runtime does not support zstdCompressSync');
    return;
  }

  const root = createTempDir('reporot-v110-zst-');
  const targetRepo = path.join(root, 'acme-app');
  const unrelatedRepo = path.join(root, 'other-acme-repo');
  const claudeDir = path.join(root, 'claude-home');
  const codexDir = path.join(root, 'codex-home');
  const archivedDir = path.join(codexDir, 'archived_sessions', '2026', '12');

  fs.mkdirSync(targetRepo, { recursive: true });
  fs.mkdirSync(unrelatedRepo, { recursive: true });
  fs.mkdirSync(path.join(claudeDir, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(codexDir, 'sessions'), { recursive: true });
  fs.mkdirSync(archivedDir, { recursive: true });

  const nowMs = Date.now();
  const t0 = nowMs - 1_800_000;

  try {
    // 1. Unrelated .jsonl.zst archive with >150KB uncompressed payload -> must be fast-skipped by 64KB header cwd probe
    const unrelatedLines = [
      JSON.stringify({
        type: 'session_meta',
        timestamp: new Date(t0).toISOString(),
        payload: { id: 'codex-unrelated-zst', cwd: unrelatedRepo },
      }),
      ...Array.from({ length: 200 }, (_, i) =>
        JSON.stringify({
          type: 'event_msg',
          timestamp: new Date(t0 + (i + 1) * 1000).toISOString(),
          payload: { type: 'agent_note', text: 'X'.repeat(1024) },
        })
      ),
    ];
    fs.writeFileSync(
      path.join(archivedDir, 'rollout-unrelated.jsonl.zst'),
      zstdCompressSyncFn(Buffer.from(unrelatedLines.join('\n') + '\n', 'utf8'))
    );

    // 2. Matching .jsonl.zst archive in archived_sessions/ with Codex cache blackhole + duplicate token_count snapshot
    const matchingEvents = [
      {
        type: 'session_meta',
        timestamp: new Date(t0).toISOString(),
        payload: { id: 'codex-acme-zst-01', cwd: targetRepo },
      },
      {
        type: 'event_msg',
        timestamp: new Date(t0 + 5_000).toISOString(),
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { total_tokens: 6_350 },
            last_token_usage: {
              input_tokens: 6_000,
              cached_input_tokens: 0,
              output_tokens: 350,
            },
          },
          rate_limits: { primary: { used_percent: 10.0, resets_at: 5000 } },
        },
      },
      // Duplicate snapshot: identical total_tokens (6_350), updated rate_limits -> must NOT double-count turn/USD!
      {
        type: 'event_msg',
        timestamp: new Date(t0 + 6_000).toISOString(),
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { total_tokens: 6_350 },
            last_token_usage: {
              input_tokens: 6_000,
              cached_input_tokens: 0,
              output_tokens: 350,
            },
          },
          rate_limits: { primary: { used_percent: 14.5, resets_at: 5000 } },
        },
      },
      // Second real turn: total_tokens advances to 13_250 with 0 cached input -> triggers Codex Cache Blackhole (S-01)
      {
        type: 'event_msg',
        timestamp: new Date(t0 + 40_000).toISOString(),
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { total_tokens: 13_250 },
            last_token_usage: {
              input_tokens: 6_500,
              cached_input_tokens: 0,
              output_tokens: 400,
            },
          },
          rate_limits: { primary: { used_percent: 22.0, resets_at: 5000 } },
        },
      },
    ];
    const rawMatchingText = matchingEvents.map((e) => JSON.stringify(e)).join('\n') + '\n';
    fs.writeFileSync(
      path.join(archivedDir, 'rollout-acme-app.jsonl.zst'),
      zstdCompressSyncFn(Buffer.from(rawMatchingText, 'utf8'))
    );

    const report = await scanRepoSessions({
      repoPath: targetRepo,
      agents: ['codex'],
      claudeConfigDir: claudeDir,
      codexHomeDir: codexDir,
      nowMs,
      sinceDays: 30,
    });

    assert.equal(report.readerStats.totalFilesDiscovered, 2);
    assert.equal(report.readerStats.skippedByHeaderCwd, 1);
    assert.equal(report.readerStats.matchedRepoSessions, 1);
    assert.equal(report.codexSessionsCount, 1);
    // Exactly 2 turns (duplicate total_tokens snapshot suppressed!)
    assert.equal(report.totalTurnsCount, 2);
    // Rate limits still tracked across the duplicate snapshot (22.0 - 10.0 = 12.0%)
    assert.equal(report.codexNativePrimaryUsedPercent, 12);
    // Codex Cache Blackhole detected via streaming decompression
    assert.equal(report.s01Detail.codexCacheBlackholeCount, 1);
    assert.ok(report.rules['S-01'].wastedApiEqUsd > 0);
    // Decompressed bytes streamed counted accurately (not the unrelated >200KB archive)
    assert.equal(report.readerStats.totalBytesStreamed, Buffer.byteLength(rawMatchingText, 'utf8'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v1.1.0 #2: 64KB header cwd probe recalls cwd after line 1 queue-operation + 12KB UTF-8 Chinese text', async () => {
  const root = createTempDir('reporot-v110-header64k-');
  const targetRepo = path.join(root, 'acme-app');
  const claudeDir = path.join(root, 'claude-home');
  const codexDir = path.join(root, 'codex-home');
  const logDir = path.join(claudeDir, 'projects', 'acme-slug');

  fs.mkdirSync(targetRepo, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(path.join(codexDir, 'sessions'), { recursive: true });

  const nowMs = Date.now();
  const t0 = nowMs - 900_000;

  try {
    // 12KB+ of UTF-8 Chinese text on line 1 (queue-operation with NO cwd!)
    const chineseUnit = '请帮我分析这个合成仓库的缓存命中率和文档漂移问题。'; // ~72 UTF-8 bytes
    const longChinesePrompt = chineseUnit.repeat(200); // > 14KB UTF-8
    assert.ok(Buffer.byteLength(longChinesePrompt, 'utf8') > 12_000);

    const lines = [
      JSON.stringify({
        type: 'queue-operation',
        operation: 'enqueue',
        timestamp: new Date(t0).toISOString(),
        content: longChinesePrompt,
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-acme-cn-64k',
        cwd: targetRepo,
        timestamp: new Date(t0 + 2_000).toISOString(),
        message: {
          id: 'msg_cn_01',
          model: 'claude-sonnet-4',
          usage: {
            input_tokens: 500,
            output_tokens: 250,
            cache_creation_input_tokens: 10_000,
            cache_read_input_tokens: 0,
            ephemeral_5m_input_tokens: 10_000,
          },
          content: [{ type: 'text', text: 'Done.' }],
        },
      }),
    ];

    const rawBuf = Buffer.from(lines.join('\n') + '\n', 'utf8');
    // Verify extractCwdFromHeaderChunk directly
    assert.equal(extractCwdFromHeaderChunk(rawBuf, rawBuf.length), targetRepo);

    fs.writeFileSync(path.join(logDir, 'cn-queue-op.jsonl'), rawBuf);

    const report = await scanRepoSessions({
      repoPath: targetRepo,
      agents: ['claude'],
      claudeConfigDir: claudeDir,
      codexHomeDir: codexDir,
      nowMs,
      sinceDays: 30,
    });

    assert.equal(report.matchedSessionsCount, 1);
    assert.equal(report.claudeSessionsCount, 1);
    assert.equal(report.totalTurnsCount, 1);
    assert.equal(report.readerStats.skippedByHeaderCwd, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v1.1.0 #3: Claude multi-chunk assistant response with shared message.id counts usage 1x, avoids false S-02, and captures all tool_use blocks', async () => {
  const root = createTempDir('reporot-v110-msgid-');
  const targetRepo = path.join(root, 'acme-app');
  const claudeDir = path.join(root, 'claude-home');
  const codexDir = path.join(root, 'codex-home');
  const logDir = path.join(claudeDir, 'projects', 'acme-slug');

  fs.mkdirSync(targetRepo, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(path.join(codexDir, 'sessions'), { recursive: true });

  // Add .mcp.json with one server used in chunk 3 so we verify tool_use capture across merged chunks!
  fs.writeFileSync(
    path.join(targetRepo, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        acme_docs: { command: 'npx', args: ['-y', 'acme-docs-mcp'] },
      },
    }),
    'utf8'
  );

  const nowMs = Date.now();
  const t0 = nowMs - 600_000;

  try {
    const sharedUsage = {
      input_tokens: 1_000,
      output_tokens: 400,
      cache_creation_input_tokens: 20_000,
      cache_read_input_tokens: 0,
      ephemeral_5m_input_tokens: 20_000,
    };

    const events = [
      // Chunk 1: thinking block with msg_synth_01
      {
        type: 'assistant',
        sessionId: 'sess-acme-multichunk',
        cwd: targetRepo,
        timestamp: new Date(t0).toISOString(),
        message: {
          id: 'msg_synth_01',
          model: 'claude-sonnet-4',
          usage: sharedUsage,
          content: [{ type: 'thinking', thinking: 'Planning steps...' }],
        },
      },
      // Chunk 2: text + first tool_use with SAME msg_synth_01 and SAME usage
      {
        type: 'assistant',
        sessionId: 'sess-acme-multichunk',
        cwd: targetRepo,
        timestamp: new Date(t0 + 200).toISOString(),
        message: {
          id: 'msg_synth_01',
          model: 'claude-sonnet-4',
          usage: sharedUsage,
          content: [
            { type: 'text', text: 'Inspecting files and docs.' },
            {
              type: 'tool_use',
              id: 'toolu_bash_1',
              name: 'Bash',
              input: { command: 'npm run build' },
            },
          ],
        },
      },
      // Chunk 3: second tool_use (MCP server call) with SAME msg_synth_01 and SAME usage
      {
        type: 'assistant',
        sessionId: 'sess-acme-multichunk',
        cwd: targetRepo,
        timestamp: new Date(t0 + 400).toISOString(),
        message: {
          id: 'msg_synth_01',
          model: 'claude-sonnet-4',
          usage: sharedUsage,
          content: [
            {
              type: 'tool_use',
              id: 'toolu_mcp_2',
              name: 'mcp__acme_docs__lookup',
              input: { topic: 'routing' },
            },
          ],
        },
      },
    ];

    fs.writeFileSync(
      path.join(logDir, 'multi-chunk.jsonl'),
      events.map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf8'
    );

    const report = await scanRepoSessions({
      repoPath: targetRepo,
      agents: ['claude'],
      claudeConfigDir: claudeDir,
      codexHomeDir: codexDir,
      nowMs,
      sinceDays: 30,
    });

    // Sonnet pricing: (1000 * 3.0 + 20000 * 3.75 + 400 * 15.0) / 1_000_000 = (3000 + 75000 + 6000) / 1e6 = 0.084
    const expectedExact1xUsd = 0.084;

    assert.equal(report.matchedSessionsCount, 1);
    assert.equal(report.totalTurnsCount, 1);
    assert.equal(report.totalComputeApiEqUsd, expectedExact1xUsd);
    // Must NOT falsely trigger S-02 from identical intra-turn cache_creation chunks!
    assert.equal(report.rules['S-02'].occurrences, 0);
    assert.equal(report.rules['S-02'].wastedApiEqUsd, 0);
    // MCP tool_use in chunk 3 was captured -> 0 dead MCP servers (S-03 = 0)!
    assert.equal(report.rules['S-03'].occurrences, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v1.1.0 #4: Hybrid Go+Web repo (no root package.json), trailing-slash dir links, same-line dedupe, scratchpad & gitignore denoising', async () => {
  const root = createTempDir('reporot-v110-hybrid-');
  const repoDir = path.join(root, 'acme-app');

  fs.mkdirSync(path.join(repoDir, 'cmd', 'acme'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'web', 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'specs'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.cursor', 'rules'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.scratch'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.opencode'), { recursive: true });

  try {
    // Hybrid Go + Web repo: NO root package.json, only web/package.json!
    fs.writeFileSync(path.join(repoDir, 'go.mod'), 'module example.com/acme-app\n\ngo 1.23\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'cmd', 'acme', 'main.go'), 'package main\nfunc main() {}\n', 'utf8');
    fs.writeFileSync(
      path.join(repoDir, 'web', 'package.json'),
      JSON.stringify({ name: 'acme-web', scripts: { dev: 'vite', build: 'vite build' } }),
      'utf8'
    );
    fs.writeFileSync(path.join(repoDir, 'web', 'src', 'index.ts'), 'export const app = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'specs', 'overview.md'), '# Specs Overview\n', 'utf8');

    // Scratchpad & .opencode docs with intentionally broken refs -> must be excluded from active audit
    fs.writeFileSync(
      path.join(repoDir, '.scratch', 'notes.md'),
      '# Scratch\nSee `src/nonexistent/scratch.ts` and [broken](missing.md).\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, '.opencode', 'draft.md'),
      '# Draft\nRun `bun run ghost-script`.\n',
      'utf8'
    );

    // Primary Cursor rule referencing `bun run dev`, trailing-slash `[specs/](specs/)`, and gitignore/conditional prose
    fs.writeFileSync(
      path.join(repoDir, '.cursor', 'rules', 'project.mdc'),
      [
        '---',
        'description: Acme hybrid repo rules',
        'alwaysApply: true',
        '---',
        '',
        '# Acme App Rules',
        '',
        'Run the frontend dev server with `bun run dev`:',
        '',
        '```bash',
        'bun run dev',
        'bun run build',
        '```',
        '',
        'See [specs/](specs/) and [web/](./web/) for details.',
        'Ignore `web/local-secret.ts` in `.gitignore` since it is gitignored.',
        'When already in `web/`, open `src/index.ts`.',
        '',
      ].join('\n'),
      'utf8'
    );

    // Root README with trailing-slash directory link & valid script
    fs.writeFileSync(
      path.join(repoDir, 'README.md'),
      [
        '# Acme App',
        '',
        'Browse [specs/](specs/) or start with `bun run dev`.',
        '',
      ].join('\n'),
      'utf8'
    );

    const cleanReport = await auditRepoDocs({ repoPath: repoDir, respectBaseline: false });
    assert.equal(
      cleanReport.findings.length,
      0,
      `Expected 0 false positives on hybrid Go+Web repo, got: ${JSON.stringify(cleanReport.findings)}`
    );
    assert.ok(!cleanReport.auditedDocFiles.some((f) => f.startsWith('.scratch/')));
    assert.ok(!cleanReport.auditedDocFiles.some((f) => f.startsWith('.opencode/')));

    // Now verify same-line duplicate broken link emits ONLY 1 finding instead of 2
    fs.writeFileSync(
      path.join(repoDir, 'README.md'),
      [
        '# Acme App',
        '',
        'See [broken A](docs/missing.md) and [broken B](docs/missing.md) on the same line.',
        '',
      ].join('\n'),
      'utf8'
    );

    const dupReport = await auditRepoDocs({ repoPath: repoDir, respectBaseline: false });
    const d07a = dupReport.findings.filter((f) => f.ruleId === 'D-07a');
    assert.equal(d07a.length, 1, `Expected 1 deduplicated D-07a finding, got ${d07a.length}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v1.1.0 #5: CLI tiered output folding folds secondary docs when findings > 30 while preserving full --json', async () => {
  const root = createTempDir('reporot-v110-cli-fold-');
  const repoDir = path.join(root, 'acme-app');
  fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true });

  try {
    // 1 primary harness finding
    fs.writeFileSync(
      path.join(repoDir, 'CLAUDE.md'),
      '# Acme Harness\nSee [missing primary](docs/missing-primary.md).\n',
      'utf8'
    );
    // 32 secondary doc findings in docs/legacy.md (total = 33 > 30)
    const secondaryLines = ['# Legacy Notes', ''];
    for (let i = 1; i <= 32; i++) {
      secondaryLines.push(`- Ref ${i}: [missing ${i}](missing-${i}.md)`);
    }
    fs.writeFileSync(path.join(repoDir, 'docs', 'legacy.md'), secondaryLines.join('\n') + '\n', 'utf8');

    const { stdout: textOut } = await execFileAsync(process.execPath, [CLI_DIST_PATH, 'docs', repoDir]);
    assert.match(textOut, /CLAUDE\.md:2/);
    assert.match(
      textOut,
      /\.\.\. \+17 more finding\(s\) in secondary docs \(by rule: D-07a: 17\) — pass --json for full list or run 'npx reporot init-ci' to freeze legacy baseline\./
    );

    const { stdout: jsonOut } = await execFileAsync(process.execPath, [
      CLI_DIST_PATH,
      'docs',
      repoDir,
      '--json',
    ]);
    const parsed = JSON.parse(jsonOut) as { findings: unknown[] };
    assert.equal(parsed.findings.length, 33);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
