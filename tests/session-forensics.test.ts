import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  auditRepoDocs,
  computeCausalWasteJoin,
  resolveGitCommonDirFs,
  scanRepoSessions,
} from '../dist/index.js';

interface TestSandbox {
  rootDir: string;
  repoDir: string;
  claudeDir: string;
  codexDir: string;
  cleanup: () => void;
}

function createSandbox(label: string): TestSandbox {
  const rootDir = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), `reporot-sess-${label}-`))
  );
  const repoDir = path.join(rootDir, 'repo');
  const claudeDir = path.join(rootDir, 'claude-home');
  const codexDir = path.join(rootDir, 'codex-home');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(path.join(claudeDir, 'projects', 'repo-slug'), { recursive: true });
  fs.mkdirSync(path.join(codexDir, 'sessions'), { recursive: true });
  return {
    rootDir,
    repoDir,
    claudeDir,
    codexDir,
    cleanup: () => fs.rmSync(rootDir, { recursive: true, force: true }),
  };
}

function writeJsonl(filePath: string, events: unknown[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const body = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
  fs.writeFileSync(filePath, body, 'utf8');
}

function claudeTurn(opts: {
  cwd: string;
  sessionId: string;
  tsMs: number;
  model?: string;
  isSidechain?: boolean;
  inputTokens?: number;
  outputTokens?: number;
  cacheCreate?: number;
  cacheRead?: number;
  ephemeral5m?: number;
  ephemeral1h?: number;
  content?: unknown;
}): Record<string, unknown> {
  const usage: Record<string, unknown> = {
    input_tokens: opts.inputTokens ?? 200,
    output_tokens: opts.outputTokens ?? 300,
    cache_creation_input_tokens: opts.cacheCreate ?? 0,
    cache_read_input_tokens: opts.cacheRead ?? 0,
  };
  if (opts.ephemeral5m !== undefined) {
    usage.ephemeral_5m_input_tokens = opts.ephemeral5m;
  }
  if (opts.ephemeral1h !== undefined) {
    usage.ephemeral_1h_input_tokens = opts.ephemeral1h;
  }
  const ev: Record<string, unknown> = {
    type: 'assistant',
    sessionId: opts.sessionId,
    cwd: opts.cwd,
    timestamp: new Date(opts.tsMs).toISOString(),
    message: {
      model: opts.model ?? 'claude-sonnet-4',
      usage,
      content: opts.content ?? [{ type: 'text', text: 'ok' }],
    },
  };
  if (opts.isSidechain) {
    ev.isSidechain = true;
  }
  return ev;
}

const BASE_NOW = Date.now();
const T0 = BASE_NOW - 3_600_000; // 1 hour ago

// Fixture 01: Clean cached Claude session (0% waste)
test('Fixture 01: Clean cached Claude session produces 0% waste', async () => {
  const sb = createSandbox('f01');
  try {
    const logPath = path.join(sb.claudeDir, 'projects', 'repo-slug', 'clean.jsonl');
    writeJsonl(logPath, [
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-clean-01',
        tsMs: T0,
        cacheCreate: 12_000,
        ephemeral5m: 12_000,
        inputTokens: 200,
        outputTokens: 300,
      }),
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-clean-01',
        tsMs: T0 + 60_000,
        cacheRead: 12_000,
        cacheCreate: 250,
        inputTokens: 120,
        outputTokens: 250,
      }),
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-clean-01',
        tsMs: T0 + 120_000,
        cacheRead: 12_250,
        cacheCreate: 150,
        inputTokens: 100,
        outputTokens: 200,
      }),
    ]);

    const report = await scanRepoSessions({
      repoPath: sb.repoDir,
      claudeConfigDir: sb.claudeDir,
      codexHomeDir: sb.codexDir,
      nowMs: BASE_NOW,
      sinceDays: 30,
    });

    assert.equal(report.matchedSessionsCount, 1);
    assert.equal(report.claudeSessionsCount, 1);
    assert.equal(report.totalTurnsCount, 3);
    assert.ok(report.totalComputeApiEqUsd > 0);
    assert.equal(report.preventableWasteApiEqUsd, 0);
    assert.equal(report.wastePercent, 0);
    for (const rule of Object.values(report.rules)) {
      assert.equal(rule.wastedApiEqUsd, 0);
      assert.equal(rule.occurrences, 0);
    }
  } finally {
    sb.cleanup();
  }
});

// Fixture 02: S-01 Subagent 5m Ephemeral Cache Cliff + positive 1h counterfactual savings
test('Fixture 02: S-01 Subagent 5m Ephemeral Cache Cliff recommends 1h TTL when counterfactual net savings > 0', async () => {
  const sb = createSandbox('f02');
  try {
    const logPath = path.join(sb.claudeDir, 'projects', 'repo-slug', 'subagent-cliff.jsonl');
    writeJsonl(logPath, [
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-sub-cliff',
        tsMs: T0,
        isSidechain: true,
        cacheCreate: 24_000,
        ephemeral5m: 24_000,
        inputTokens: 200,
        outputTokens: 300,
      }),
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-sub-cliff',
        tsMs: T0 + 8 * 60_000, // 8-minute gap (>5m, <=1h)
        isSidechain: true,
        cacheRead: 0,
        cacheCreate: 24_000,
        ephemeral5m: 24_000,
        inputTokens: 200,
        outputTokens: 300,
      }),
    ]);

    const report = await scanRepoSessions({
      repoPath: sb.repoDir,
      claudeConfigDir: sb.claudeDir,
      codexHomeDir: sb.codexDir,
      nowMs: BASE_NOW,
    });

    assert.equal(report.s01Detail.subagent5mCliffCount, 1);
    assert.equal(report.s01Detail.overageApi5mCliffCount, 0);
    assert.ok(report.s01Detail.subagent5mCliffUsd > 0);
    assert.ok(report.s01Detail.netSubagent1hCounterfactualSavingsUsd > 0);
    assert.equal(report.s01Detail.recommendSubagent1hTtl, true);
    assert.ok(report.rules['S-01'].recommendation?.includes('subagentPromptCacheTtl'));
    assert.ok(report.wastePercent > 0);
  } finally {
    sb.cleanup();
  }
});

// Fixture 03: S-01 Counterfactual negative check (10 one-shot subagents, zero cliffs)
test('Fixture 03: S-01 Counterfactual negative check suppresses 1h TTL recommendation for one-shot subagents', async () => {
  const sb = createSandbox('f03');
  try {
    for (let i = 0; i < 10; i++) {
      const logPath = path.join(
        sb.claudeDir,
        'projects',
        'repo-slug',
        `oneshot-sub-${i}.jsonl`
      );
      writeJsonl(logPath, [
        claudeTurn({
          cwd: sb.repoDir,
          sessionId: `sess-oneshot-${i}`,
          tsMs: T0 + i * 30_000,
          isSidechain: true,
          cacheCreate: 15_000,
          ephemeral5m: 15_000,
          inputTokens: 150,
          outputTokens: 250,
        }),
      ]);
    }

    const report = await scanRepoSessions({
      repoPath: sb.repoDir,
      claudeConfigDir: sb.claudeDir,
      codexHomeDir: sb.codexDir,
      nowMs: BASE_NOW,
    });

    assert.equal(report.matchedSessionsCount, 10);
    assert.equal(report.s01Detail.subagent5mCliffCount, 0);
    assert.ok(report.s01Detail.netSubagent1hCounterfactualSavingsUsd < 0);
    assert.equal(report.s01Detail.recommendSubagent1hTtl, false);
    assert.equal(report.rules['S-01'].recommendation, undefined);
    assert.equal(report.rules['S-01'].wastedApiEqUsd, 0);
  } finally {
    sb.cleanup();
  }
});

// Fixture 04: S-01 Main session Overage/API 5m Cliff (>5m gap)
test('Fixture 04: S-01 Main session Overage/API 5m Cliff (>5m gap)', async () => {
  const sb = createSandbox('f04');
  try {
    const logPath = path.join(sb.claudeDir, 'projects', 'repo-slug', 'main-overage.jsonl');
    writeJsonl(logPath, [
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-main-cliff',
        tsMs: T0,
        cacheCreate: 18_000,
        ephemeral5m: 18_000,
        inputTokens: 150,
        outputTokens: 300,
      }),
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-main-cliff',
        tsMs: T0 + 7 * 60_000, // 7-minute gap
        cacheRead: 0,
        cacheCreate: 18_000,
        ephemeral5m: 18_000,
        inputTokens: 150,
        outputTokens: 250,
      }),
    ]);

    const report = await scanRepoSessions({
      repoPath: sb.repoDir,
      claudeConfigDir: sb.claudeDir,
      codexHomeDir: sb.codexDir,
      nowMs: BASE_NOW,
    });

    assert.equal(report.s01Detail.overageApi5mCliffCount, 1);
    assert.ok(report.s01Detail.overageApi5mCliffUsd > 0);
    assert.equal(report.s01Detail.subagent5mCliffCount, 0);
    assert.equal(report.rules['S-01'].occurrences, 1);
    assert.equal(report.rules['S-01'].wastedTokens, 18_000);
  } finally {
    sb.cleanup();
  }
});

// Fixture 05: S-01 Codex CLI Cache Blackhole (cached_input_tokens: 0 on turn 2+ with >4k input)
test('Fixture 05: S-01 Codex CLI Cache Blackhole triggers when cached_input_tokens is 0 on turn 2+', async () => {
  const sb = createSandbox('f05');
  try {
    const logPath = path.join(sb.codexDir, 'sessions', 'codex-blackhole.jsonl');
    writeJsonl(logPath, [
      {
        type: 'session_meta',
        timestamp: new Date(T0).toISOString(),
        payload: { id: 'codex-bh-01', cwd: sb.repoDir },
      },
      {
        type: 'event_msg',
        timestamp: new Date(T0 + 5_000).toISOString(),
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: 6_000,
              cached_input_tokens: 0,
              output_tokens: 350,
            },
          },
        },
      },
      {
        type: 'event_msg',
        timestamp: new Date(T0 + 40_000).toISOString(),
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: 6_500,
              cached_input_tokens: 0,
              output_tokens: 400,
            },
          },
        },
      },
    ]);

    const report = await scanRepoSessions({
      repoPath: sb.repoDir,
      claudeConfigDir: sb.claudeDir,
      codexHomeDir: sb.codexDir,
      nowMs: BASE_NOW,
    });

    assert.equal(report.codexSessionsCount, 1);
    assert.equal(report.s01Detail.codexCacheBlackholeCount, 1);
    assert.ok(report.s01Detail.codexCacheBlackholeUsd > 0);
    assert.equal(report.rules['S-01'].occurrences, 1);
    assert.equal(report.rules['S-01'].wastedTokens, 6_000);
  } finally {
    sb.cleanup();
  }
});

// Fixture 06: Codex native rate_limits.primary.used_percent delta accumulation + window reset
test('Fixture 06: Codex native rate_limits.primary.used_percent delta accumulation and window reset', async () => {
  const sb = createSandbox('f06');
  try {
    const logPath = path.join(sb.codexDir, 'sessions', 'codex-ratelimits.jsonl');
    writeJsonl(logPath, [
      {
        type: 'session_meta',
        timestamp: new Date(T0).toISOString(),
        payload: { id: 'codex-rl-01', cwd: sb.repoDir },
      },
      {
        type: 'event_msg',
        timestamp: new Date(T0 + 10_000).toISOString(),
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 2_000, cached_input_tokens: 1_800, output_tokens: 100 },
          },
          rate_limits: { primary: { used_percent: 12.5, resets_at: 1000 } },
        },
      },
      {
        type: 'event_msg',
        timestamp: new Date(T0 + 20_000).toISOString(),
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 2_200, cached_input_tokens: 2_000, output_tokens: 120 },
          },
          rate_limits: { primary: { used_percent: 27.0, resets_at: 1000 } }, // +14.5
        },
      },
      {
        type: 'event_msg',
        timestamp: new Date(T0 + 30_000).toISOString(),
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 2_400, cached_input_tokens: 2_200, output_tokens: 120 },
          },
          rate_limits: { primary: { used_percent: 8.5, resets_at: 2000 } }, // window reset -> +8.5
        },
      },
      {
        type: 'event_msg',
        timestamp: new Date(T0 + 40_000).toISOString(),
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 2_600, cached_input_tokens: 2_400, output_tokens: 130 },
          },
          rate_limits: { primary: { used_percent: 15.0, resets_at: 2000 } }, // +6.5 -> total 29.5
        },
      },
    ]);

    const report = await scanRepoSessions({
      repoPath: sb.repoDir,
      claudeConfigDir: sb.claudeDir,
      codexHomeDir: sb.codexDir,
      nowMs: BASE_NOW,
    });

    assert.equal(report.codexSessionsCount, 1);
    assert.equal(report.codexNativePrimaryUsedPercent, 29.5);
  } finally {
    sb.cleanup();
  }
});

// Fixture 07: Claude --plan ultra / max20x vs max / max5x quota perspective
test('Fixture 07: Claude --plan ultra and max20x hide 5h block metric while max and max5x show it', async () => {
  const sb = createSandbox('f07');
  try {
    const logPath = path.join(sb.claudeDir, 'projects', 'repo-slug', 'plan-check.jsonl');
    writeJsonl(logPath, [
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-plan',
        tsMs: T0,
        cacheCreate: 10_000,
        ephemeral5m: 10_000,
      }),
    ]);

    const ultra = await scanRepoSessions({
      repoPath: sb.repoDir,
      claudeConfigDir: sb.claudeDir,
      codexHomeDir: sb.codexDir,
      plan: 'ultra',
      nowMs: BASE_NOW,
    });
    const max20x = await scanRepoSessions({
      repoPath: sb.repoDir,
      claudeConfigDir: sb.claudeDir,
      codexHomeDir: sb.codexDir,
      plan: 'max20x',
      nowMs: BASE_NOW,
    });
    const max = await scanRepoSessions({
      repoPath: sb.repoDir,
      claudeConfigDir: sb.claudeDir,
      codexHomeDir: sb.codexDir,
      plan: 'max',
      nowMs: BASE_NOW,
    });
    const max5x = await scanRepoSessions({
      repoPath: sb.repoDir,
      claudeConfigDir: sb.claudeDir,
      codexHomeDir: sb.codexDir,
      plan: 'max5x',
      nowMs: BASE_NOW,
    });

    assert.equal(ultra.plan, 'ultra');
    assert.equal(ultra.hide5hBlockMetric, true);
    assert.equal(ultra.quotaPerspective, 'weekly');
    assert.match(ultra.claudeQuotaReferenceText, /Weekly Quota/i);

    assert.equal(max20x.plan, 'ultra');
    assert.equal(max20x.hide5hBlockMetric, true);
    assert.equal(max20x.quotaPerspective, 'weekly');

    assert.equal(max.plan, 'max');
    assert.equal(max.hide5hBlockMetric, false);
    assert.equal(max.quotaPerspective, '5h_block');
    assert.match(max.claudeQuotaReferenceText, /5h block/i);

    assert.equal(max5x.plan, 'max');
    assert.equal(max5x.hide5hBlockMetric, false);
    assert.equal(max5x.quotaPerspective, '5h_block');
  } finally {
    sb.cleanup();
  }
});

// Fixture 08: S-02 Mid-session prefix mutation bust (<5m, same model) + CLAUDE.md Edit tagging
test('Fixture 08: S-02 Mid-session prefix mutation bust with CLAUDE.md Edit tags s02MidSessionClaudeMdBusts', async () => {
  const sb = createSandbox('f08');
  try {
    const logPath = path.join(sb.claudeDir, 'projects', 'repo-slug', 's02-bust.jsonl');
    writeJsonl(logPath, [
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-s02-bust',
        tsMs: T0,
        model: 'claude-sonnet-4',
        cacheCreate: 16_000,
        ephemeral5m: 16_000,
      }),
      {
        type: 'assistant',
        sessionId: 'sess-s02-bust',
        cwd: sb.repoDir,
        timestamp: new Date(T0 + 30_000).toISOString(),
        message: {
          model: 'claude-sonnet-4',
          content: [
            {
              type: 'tool_use',
              id: 'tu_edit_claude',
              name: 'Edit',
              input: { file_path: path.join(sb.repoDir, 'CLAUDE.md') },
            },
          ],
        },
      },
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-s02-bust',
        tsMs: T0 + 90_000, // 1.5 min < 5m, same model, no compact
        model: 'claude-sonnet-4',
        cacheRead: 1_000,
        cacheCreate: 15_000,
        ephemeral5m: 15_000,
      }),
    ]);

    const report = await scanRepoSessions({
      repoPath: sb.repoDir,
      claudeConfigDir: sb.claudeDir,
      codexHomeDir: sb.codexDir,
      nowMs: BASE_NOW,
    });

    assert.equal(report.rules['S-01'].occurrences, 0);
    assert.equal(report.rules['S-02'].occurrences, 1);
    assert.ok(report.rules['S-02'].wastedApiEqUsd > 0);
    assert.ok(report.s02MidSessionClaudeMdBusts >= 1);
    assert.ok(
      report.rules['S-02'].details.some((d) => d.includes('CLAUDE.md Mid-Session Edit Cache Bust'))
    );
  } finally {
    sb.cleanup();
  }
});

// Fixture 09: S-02 Negative control: model switch within 5m does NOT falsely trigger S-02
test('Fixture 09: S-02 Negative control — model switch within 5m does not trigger S-02', async () => {
  const sb = createSandbox('f09');
  try {
    const logPath = path.join(sb.claudeDir, 'projects', 'repo-slug', 's02-modelswitch.jsonl');
    writeJsonl(logPath, [
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-modelswitch',
        tsMs: T0,
        model: 'claude-sonnet-4',
        cacheCreate: 16_000,
        ephemeral5m: 16_000,
      }),
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-modelswitch',
        tsMs: T0 + 60_000,
        model: 'claude-opus-4',
        cacheRead: 0,
        cacheCreate: 16_000,
        ephemeral5m: 16_000,
      }),
    ]);

    const report = await scanRepoSessions({
      repoPath: sb.repoDir,
      claudeConfigDir: sb.claudeDir,
      codexHomeDir: sb.codexDir,
      nowMs: BASE_NOW,
    });

    assert.equal(report.rules['S-02'].occurrences, 0);
    assert.equal(report.rules['S-02'].wastedApiEqUsd, 0);
    assert.equal(report.rules['S-01'].occurrences, 0);
  } finally {
    sb.cleanup();
  }
});

// Fixture 10: S-02 & S-05 /compact boundary (subtype: "compact_boundary")
test('Fixture 10: /compact boundary prevents false S-02 bust and resets S-05 giant replay accumulator to 0', async () => {
  const sb = createSandbox('f10');
  try {
    const logPath = path.join(sb.claudeDir, 'projects', 'repo-slug', 'compact-boundary.jsonl');
    const giantPayload = 'X'.repeat(24_000);
    writeJsonl(logPath, [
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-compact',
        tsMs: T0,
        model: 'claude-sonnet-4',
        cacheCreate: 16_000,
        ephemeral5m: 16_000,
      }),
      {
        type: 'user',
        sessionId: 'sess-compact',
        cwd: sb.repoDir,
        timestamp: new Date(T0 + 20_000).toISOString(),
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'tu_big', content: giantPayload }],
        },
      },
      // Turn 2: replays giant payload BEFORE compact -> 1 S-05 hit
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-compact',
        tsMs: T0 + 40_000,
        model: 'claude-sonnet-4',
        cacheRead: 16_000,
        cacheCreate: 6_000,
      }),
      // /compact boundary
      {
        type: 'system',
        subtype: 'compact_boundary',
        sessionId: 'sess-compact',
        cwd: sb.repoDir,
        timestamp: new Date(T0 + 50_000).toISOString(),
      },
      // Turn 3: fresh compacted cache write -> must NOT trigger S-02 or S-05
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-compact',
        tsMs: T0 + 60_000,
        model: 'claude-sonnet-4',
        cacheRead: 0,
        cacheCreate: 6_000,
        ephemeral5m: 6_000,
      }),
      // Turn 4: normal turn after compact -> S-05 accumulator remains 0
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-compact',
        tsMs: T0 + 90_000,
        model: 'claude-sonnet-4',
        cacheRead: 6_000,
        cacheCreate: 100,
      }),
    ]);

    const report = await scanRepoSessions({
      repoPath: sb.repoDir,
      claudeConfigDir: sb.claudeDir,
      codexHomeDir: sb.codexDir,
      nowMs: BASE_NOW,
    });

    assert.equal(report.rules['S-02'].occurrences, 0);
    assert.equal(report.rules['S-02'].wastedApiEqUsd, 0);
    // Only Turn 2 (before compact_boundary) should incur S-05 replay waste
    assert.equal(report.rules['S-05'].occurrences, 1);
    assert.equal(report.rules['S-05'].wastedTokens, Math.ceil((24_000 - 2_000) / 4));
  } finally {
    sb.cleanup();
  }
});

// Fixture 11: S-03 Dead MCP Schema Tax (github dead, postgres used, credentials never leaked, capped at first-turn input)
test('Fixture 11: S-03 Dead MCP Schema Tax flags unused github server, never leaks env secrets, and caps at first-turn input', async () => {
  const sb = createSandbox('f11');
  try {
    const secretVal = 'DUMMY_ENV_SECRET_DO_NOT_LEAK_998877';
    fs.writeFileSync(
      path.join(sb.repoDir, '.mcp.json'),
      JSON.stringify(
        {
          mcpServers: {
            github: {
              command: 'npx',
              args: ['@modelcontextprotocol/server-github'],
              env: { SECRET_KEY: secretVal },
            },
            postgres: {
              command: 'npx',
              args: ['@modelcontextprotocol/server-postgres'],
              env: { DATABASE_URL: 'postgres://local/test' },
            },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const logPath = path.join(sb.claudeDir, 'projects', 'repo-slug', 'mcp-dead.jsonl');
    // First-turn total input = 10_000 (< github's 14_500) -> cap at floor(10_000 * 0.85) = 8_500
    writeJsonl(logPath, [
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-mcp-01',
        tsMs: T0,
        cacheCreate: 9_800,
        ephemeral5m: 9_800,
        inputTokens: 200,
        outputTokens: 300,
        content: [
          {
            type: 'tool_use',
            id: 'tu_pg',
            name: 'mcp__postgres__query',
            input: { sql: 'SELECT 1' },
          },
        ],
      }),
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-mcp-01',
        tsMs: T0 + 30_000,
        cacheRead: 9_800,
        cacheCreate: 200,
        inputTokens: 150,
        outputTokens: 200,
      }),
    ]);

    const report = await scanRepoSessions({
      repoPath: sb.repoDir,
      claudeConfigDir: sb.claudeDir,
      codexHomeDir: sb.codexDir,
      nowMs: BASE_NOW,
      enableToolSearchEnv: false,
    });

    assert.equal(report.rules['S-03'].occurrences, 1);
    assert.equal(report.rules['S-03'].wastedTokens, 8_500 * 2);
    assert.ok(report.rules['S-03'].wastedApiEqUsd > 0);
    const detailsText = report.rules['S-03'].details.join(' ');
    assert.ok(detailsText.includes('github'));
    assert.ok(!detailsText.includes('postgres'));
    const serialized = JSON.stringify(report);
    assert.ok(!serialized.includes(secretVal));
    assert.ok(!serialized.includes('SECRET_KEY'));
  } finally {
    sb.cleanup();
  }
});

// Fixture 12: S-03 ENABLE_TOOL_SEARCH (env flag OR ToolSearch call) applies 15% discount
test('Fixture 12: S-03 ENABLE_TOOL_SEARCH applies 15% discount via env flag or ToolSearch tool call', async () => {
  const sb = createSandbox('f12');
  try {
    fs.writeFileSync(
      path.join(sb.repoDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          github: { command: 'npx', args: ['server-github'] },
        },
      }),
      'utf8'
    );

    const logPath = path.join(sb.claudeDir, 'projects', 'repo-slug', 'mcp-search.jsonl');
    writeJsonl(logPath, [
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-ts-base',
        tsMs: T0,
        cacheCreate: 25_000,
        ephemeral5m: 25_000,
        inputTokens: 500,
        outputTokens: 300,
      }),
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-ts-base',
        tsMs: T0 + 30_000,
        cacheRead: 25_000,
        cacheCreate: 200,
        inputTokens: 200,
        outputTokens: 250,
      }),
    ]);

    const baseline = await scanRepoSessions({
      repoPath: sb.repoDir,
      claudeConfigDir: sb.claudeDir,
      codexHomeDir: sb.codexDir,
      nowMs: BASE_NOW,
      enableToolSearchEnv: false,
    });
    const envDiscounted = await scanRepoSessions({
      repoPath: sb.repoDir,
      claudeConfigDir: sb.claudeDir,
      codexHomeDir: sb.codexDir,
      nowMs: BASE_NOW,
      enableToolSearchEnv: true,
    });

    assert.equal(baseline.s03ToolSearchDiscountApplied, false);
    assert.equal(envDiscounted.s03ToolSearchDiscountApplied, true);
    assert.equal(baseline.rules['S-03'].wastedTokens, 14_500 * 2);
    assert.equal(envDiscounted.rules['S-03'].wastedTokens, Math.round(14_500 * 0.15) * 2);
    const ratio = envDiscounted.rules['S-03'].wastedApiEqUsd / baseline.rules['S-03'].wastedApiEqUsd;
    assert.ok(ratio > 0.14 && ratio < 0.16, `Expected ~15% ratio, got ${ratio}`);

    // Now test ToolSearch tool call in session with enableToolSearchEnv: false
    writeJsonl(logPath, [
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-ts-tool',
        tsMs: T0,
        cacheCreate: 25_000,
        ephemeral5m: 25_000,
        inputTokens: 500,
        outputTokens: 300,
        content: [{ type: 'tool_use', id: 'tu_ts', name: 'ToolSearch', input: { query: 'select:x' } }],
      }),
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-ts-tool',
        tsMs: T0 + 30_000,
        cacheRead: 25_000,
        cacheCreate: 200,
        inputTokens: 200,
        outputTokens: 250,
      }),
    ]);

    const toolDiscounted = await scanRepoSessions({
      repoPath: sb.repoDir,
      claudeConfigDir: sb.claudeDir,
      codexHomeDir: sb.codexDir,
      nowMs: BASE_NOW,
      enableToolSearchEnv: false,
    });

    assert.equal(toolDiscounted.s03ToolSearchDiscountApplied, true);
    assert.equal(toolDiscounted.rules['S-03'].wastedTokens, envDiscounted.rules['S-03'].wastedTokens);
  } finally {
    sb.cleanup();
  }
});

// Fixture 13: S-04 Resident Context Tax (alwaysApply: true full-body vs SKILL.md / alwaysApply: false frontmatter-only)
test('Fixture 13: S-04 distinguishes alwaysApply:true full-body tokens from SKILL.md and alwaysApply:false metadata tokens', async () => {
  const sb = createSandbox('f13');
  try {
    fs.mkdirSync(path.join(sb.repoDir, '.cursor', 'rules'), { recursive: true });
    fs.mkdirSync(path.join(sb.repoDir, '.claude', 'skills', 'deploy'), { recursive: true });

    const bigBody = 'Rule line with detailed instructions for agents.\n'.repeat(400); // ~19.6KB (~4900 tokens)
    fs.writeFileSync(
      path.join(sb.repoDir, '.cursor', 'rules', 'global.mdc'),
      `---\ndescription: Global always-on rule\nalwaysApply: true\n---\n\n${bigBody}`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(sb.repoDir, '.cursor', 'rules', 'optional.mdc'),
      `---\ndescription: Optional on-demand rule\nalwaysApply: false\n---\n\n${bigBody}`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(sb.repoDir, '.claude', 'skills', 'deploy', 'SKILL.md'),
      `---\nname: deploy\ndescription: On-demand deploy skill\n---\n\n${bigBody}`,
      'utf8'
    );

    const logPath = path.join(sb.claudeDir, 'projects', 'repo-slug', 's04.jsonl');
    writeJsonl(logPath, [
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-s04',
        tsMs: T0,
        cacheCreate: 12_000,
        ephemeral5m: 12_000,
      }),
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-s04',
        tsMs: T0 + 30_000,
        cacheRead: 12_000,
        cacheCreate: 150,
      }),
    ]);

    const report = await scanRepoSessions({
      repoPath: sb.repoDir,
      claudeConfigDir: sb.claudeDir,
      codexHomeDir: sb.codexDir,
      nowMs: BASE_NOW,
    });

    const globalEntry = report.s04Detail.files.find((f) => f.file === '.cursor/rules/global.mdc');
    const optEntry = report.s04Detail.files.find((f) => f.file === '.cursor/rules/optional.mdc');
    const skillEntry = report.s04Detail.files.find(
      (f) => f.file === '.claude/skills/deploy/SKILL.md'
    );

    assert.ok(globalEntry && globalEntry.mode === 'full-always-apply' && globalEntry.tokens > 4_000);
    assert.ok(optEntry && optEntry.mode === 'frontmatter-metadata-only' && optEntry.tokens < 100);
    assert.ok(
      skillEntry && skillEntry.mode === 'frontmatter-metadata-only' && skillEntry.tokens < 100
    );
    assert.ok(report.s04Detail.alwaysResidentTokens > 4_000);
    assert.ok(report.s04Detail.skillsMetadataOnlyTokens < 200);
    assert.ok(report.rules['S-04'].wastedTokens > 0);
    assert.ok(report.rules['S-04'].wastedApiEqUsd > 0);
  } finally {
    sb.cleanup();
  }
});

// Fixture 14: S-05 Giant Tool Output Replay (> 12,000 chars uncompacted across 4 subsequent turns)
test('Fixture 14: S-05 Giant Tool Output Replay accumulates waste across 4 subsequent uncompacted turns', async () => {
  const sb = createSandbox('f14');
  try {
    const logPath = path.join(sb.claudeDir, 'projects', 'repo-slug', 's05-replay.jsonl');
    const giantOutput = 'L'.repeat(22_000); // > 12_000 -> (22000-2000)/4 = 5000 replay tokens/turn
    writeJsonl(logPath, [
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-s05',
        tsMs: T0,
        cacheCreate: 15_000,
        ephemeral5m: 15_000,
      }),
      {
        type: 'user',
        sessionId: 'sess-s05',
        cwd: sb.repoDir,
        timestamp: new Date(T0 + 15_000).toISOString(),
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'tu_log', content: giantOutput }],
        },
      },
      claudeTurn({ cwd: sb.repoDir, sessionId: 'sess-s05', tsMs: T0 + 30_000, cacheRead: 20_000 }),
      claudeTurn({ cwd: sb.repoDir, sessionId: 'sess-s05', tsMs: T0 + 60_000, cacheRead: 20_500 }),
      claudeTurn({ cwd: sb.repoDir, sessionId: 'sess-s05', tsMs: T0 + 90_000, cacheRead: 21_000 }),
      claudeTurn({ cwd: sb.repoDir, sessionId: 'sess-s05', tsMs: T0 + 120_000, cacheRead: 21_500 }),
    ]);

    const report = await scanRepoSessions({
      repoPath: sb.repoDir,
      claudeConfigDir: sb.claudeDir,
      codexHomeDir: sb.codexDir,
      nowMs: BASE_NOW,
    });

    assert.equal(report.rules['S-05'].occurrences, 4);
    assert.equal(report.rules['S-05'].wastedTokens, 5_000 * 4);
    assert.ok(report.rules['S-05'].wastedApiEqUsd > 0);
  } finally {
    sb.cleanup();
  }
});

// Fixture 15: S-06 Consecutive is_error spin loop + Causal Waste Join with D-01 findings
test('Fixture 15: S-06 consecutive is_error spin loop + Causal Waste Join proves Harness-to-Quota Burn', async () => {
  const sb = createSandbox('f15');
  try {
    fs.writeFileSync(
      path.join(sb.repoDir, 'package.json'),
      JSON.stringify({ name: 'causal-test-app', scripts: { test: 'echo ok' } }, null, 2),
      'utf8'
    );
    fs.writeFileSync(
      path.join(sb.repoDir, 'CLAUDE.md'),
      [
        '# Project Harness',
        '',
        'Run legacy tests with `npm run test:old` before submitting.',
        'Check `src/dead.ts` for auth helpers.',
        '',
      ].join('\n'),
      'utf8'
    );

    const logPath = path.join(sb.claudeDir, 'projects', 'repo-slug', 's06-causal.jsonl');
    writeJsonl(logPath, [
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-s06',
        tsMs: T0,
        cacheCreate: 10_000,
        ephemeral5m: 10_000,
        content: [
          { type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'npm run test:old' } },
        ],
      }),
      {
        type: 'user',
        sessionId: 'sess-s06',
        cwd: sb.repoDir,
        timestamp: new Date(T0 + 10_000).toISOString(),
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu_1',
              is_error: true,
              content: 'npm error Missing script: "test:old"',
            },
          ],
        },
      },
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-s06',
        tsMs: T0 + 25_000,
        cacheRead: 10_000,
        cacheCreate: 500,
        content: [
          { type: 'tool_use', id: 'tu_2', name: 'Read', input: { file_path: 'src/dead.ts' } },
        ],
      }),
      {
        type: 'user',
        sessionId: 'sess-s06',
        cwd: sb.repoDir,
        timestamp: new Date(T0 + 35_000).toISOString(),
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu_2',
              is_error: true,
              content: 'ENOENT: no such file or directory, open src/dead.ts',
            },
          ],
        },
      },
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-s06',
        tsMs: T0 + 50_000,
        cacheRead: 10_500,
        cacheCreate: 500,
        content: [
          { type: 'tool_use', id: 'tu_3', name: 'Bash', input: { command: 'npm run test:old' } },
        ],
      }),
      {
        type: 'user',
        sessionId: 'sess-s06',
        cwd: sb.repoDir,
        timestamp: new Date(T0 + 60_000).toISOString(),
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu_3',
              is_error: true,
              content: 'npm error Missing script: "test:old"',
            },
          ],
        },
      },
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-s06',
        tsMs: T0 + 75_000,
        cacheRead: 11_000,
        cacheCreate: 300,
      }),
    ]);

    const [docsReport, sessionReport] = await Promise.all([
      auditRepoDocs({ repoPath: sb.repoDir, respectBaseline: false }),
      scanRepoSessions({
        repoPath: sb.repoDir,
        claudeConfigDir: sb.claudeDir,
        codexHomeDir: sb.codexDir,
        nowMs: BASE_NOW,
      }),
    ]);

    assert.ok(sessionReport.rules['S-06'].occurrences >= 2);
    assert.ok(sessionReport.rules['S-06'].wastedApiEqUsd > 0);
    assert.equal(sessionReport.failedToolExecutions.length, 3);

    const d01Entities = docsReport.findings
      .filter((f) => f.ruleId === 'D-01')
      .map((f) => f.entity);
    assert.ok(d01Entities.includes('script:test:old'));
    assert.ok(d01Entities.includes('path:src/dead.ts'));

    const joinReport = computeCausalWasteJoin({
      findings: docsReport.findings,
      failedToolExecutions: sessionReport.failedToolExecutions,
    });

    assert.equal(joinReport.entries.length, 2);
    const matchedNames = joinReport.entries.map((e) => e.matchedEntity).sort();
    assert.deepStrictEqual(matchedNames, ['src/dead.ts', 'test:old']);
    const scriptEntry = joinReport.entries.find((e) => e.matchedEntity === 'test:old');
    assert.equal(scriptEntry?.failedCallsCount, 2);
    assert.ok(joinReport.totalProvenBurnTokens > 0);
    assert.ok(joinReport.totalProvenBurnUsd > 0);
  } finally {
    sb.cleanup();
  }
});

// Fixture 16: Step 1 mtime cutoff filtering (skippedByMtime >= 1 for logs older than --since 30d)
test('Fixture 16: Step 1 mtime cutoff filters out session logs older than --since 30d', async () => {
  const sb = createSandbox('f16');
  try {
    const recentPath = path.join(sb.claudeDir, 'projects', 'repo-slug', 'recent.jsonl');
    const oldPath = path.join(sb.claudeDir, 'projects', 'repo-slug', 'expired-45d.jsonl');

    writeJsonl(recentPath, [
      claudeTurn({ cwd: sb.repoDir, sessionId: 'sess-recent', tsMs: T0, cacheCreate: 5_000 }),
    ]);
    writeJsonl(oldPath, [
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-old',
        tsMs: BASE_NOW - 45 * 86_400_000,
        cacheCreate: 5_000,
      }),
    ]);

    const oldSec = Math.floor((BASE_NOW - 45 * 86_400_000) / 1000);
    const recentSec = Math.floor((BASE_NOW - 86_400_000) / 1000);
    fs.utimesSync(oldPath, oldSec, oldSec);
    fs.utimesSync(recentPath, recentSec, recentSec);

    const report = await scanRepoSessions({
      repoPath: sb.repoDir,
      claudeConfigDir: sb.claudeDir,
      codexHomeDir: sb.codexDir,
      sinceDays: 30,
      nowMs: BASE_NOW,
    });

    assert.equal(report.readerStats.skippedByMtime, 1);
    assert.equal(report.readerStats.matchedRepoSessions, 1);
    assert.equal(report.matchedSessionsCount, 1);
  } finally {
    sb.cleanup();
  }
});

// Fixture 17: Step 2 4096-byte header cwd fast skip without streaming unrelated session body
test('Fixture 17: Step 2 4096-byte header cwd fast skip skips unrelated repo without parsing body', async () => {
  const sb = createSandbox('f17');
  try {
    const unrelatedDir = path.join(sb.rootDir, 'other-unrelated-repo');
    fs.mkdirSync(unrelatedDir, { recursive: true });

    const minePath = path.join(sb.claudeDir, 'projects', 'repo-slug', 'mine.jsonl');
    const otherPath = path.join(sb.claudeDir, 'projects', 'other-slug', 'other.jsonl');

    writeJsonl(minePath, [
      claudeTurn({ cwd: sb.repoDir, sessionId: 'sess-mine', tsMs: T0, cacheCreate: 4_000 }),
    ]);

    // Write 100KB body after header line on unrelated repo session
    fs.mkdirSync(path.dirname(otherPath), { recursive: true });
    const otherHeader = JSON.stringify({
      type: 'user',
      cwd: unrelatedDir,
      timestamp: new Date(T0).toISOString(),
    });
    fs.writeFileSync(otherPath, `${otherHeader}\n${'{INVALID_BODY}\n'.repeat(8_000)}`, 'utf8');

    const report = await scanRepoSessions({
      repoPath: sb.repoDir,
      claudeConfigDir: sb.claudeDir,
      codexHomeDir: sb.codexDir,
      nowMs: BASE_NOW,
    });

    assert.equal(report.readerStats.skippedByHeaderCwd, 1);
    assert.equal(report.readerStats.matchedRepoSessions, 1);
    assert.equal(report.matchedSessionsCount, 1);
    // Only mine.jsonl (~300B) should have been streamed, NOT the >100KB unrelated file
    assert.ok(report.readerStats.totalBytesStreamed < 10_000);
  } finally {
    sb.cleanup();
  }
});

// Fixture 18: Pure fs Git Worktree attribution merges main-repo + sibling wt-feature while excluding other-repo
test('Fixture 18: Pure fs Git Worktree attribution merges main-repo and wt-feature sessions while excluding other-repo', async () => {
  const sb = createSandbox('f18');
  try {
    const mainRepo = path.join(sb.rootDir, 'main-repo');
    const wtFeature = path.join(sb.rootDir, 'wt-feature');
    const otherRepo = path.join(sb.rootDir, 'other-repo');

    // Pure fs Git main repo + linked worktree metadata (0 git subprocesses needed)
    const wtGitMetaDir = path.join(mainRepo, '.git', 'worktrees', 'wt-feature');
    fs.mkdirSync(wtGitMetaDir, { recursive: true });
    fs.writeFileSync(path.join(wtGitMetaDir, 'commondir'), '../..\n', 'utf8');

    fs.mkdirSync(wtFeature, { recursive: true });
    fs.writeFileSync(
      path.join(wtFeature, '.git'),
      `gitdir: ${wtGitMetaDir}\n`,
      'utf8'
    );

    fs.mkdirSync(path.join(otherRepo, '.git'), { recursive: true });

    // Direct pure-fs verification
    const mainCommon = resolveGitCommonDirFs(mainRepo);
    const wtCommon = resolveGitCommonDirFs(wtFeature);
    const otherCommon = resolveGitCommonDirFs(otherRepo);
    assert.ok(mainCommon !== null);
    assert.equal(wtCommon, mainCommon);
    assert.notEqual(otherCommon, mainCommon);

    writeJsonl(path.join(sb.claudeDir, 'projects', 'p1', 'main.jsonl'), [
      claudeTurn({ cwd: mainRepo, sessionId: 'sess-main', tsMs: T0, cacheCreate: 6_000 }),
    ]);
    writeJsonl(path.join(sb.claudeDir, 'projects', 'p2', 'wt.jsonl'), [
      claudeTurn({ cwd: wtFeature, sessionId: 'sess-wt', tsMs: T0 + 10_000, cacheCreate: 6_000 }),
    ]);
    writeJsonl(path.join(sb.claudeDir, 'projects', 'p3', 'other.jsonl'), [
      claudeTurn({ cwd: otherRepo, sessionId: 'sess-other', tsMs: T0 + 20_000, cacheCreate: 6_000 }),
    ]);

    const fromMain = await scanRepoSessions({
      repoPath: mainRepo,
      claudeConfigDir: sb.claudeDir,
      codexHomeDir: sb.codexDir,
      nowMs: BASE_NOW,
    });
    const fromWt = await scanRepoSessions({
      repoPath: wtFeature,
      claudeConfigDir: sb.claudeDir,
      codexHomeDir: sb.codexDir,
      nowMs: BASE_NOW,
    });

    assert.equal(fromMain.matchedSessionsCount, 2);
    assert.equal(fromMain.readerStats.skippedByHeaderCwd, 1);
    assert.equal(fromWt.matchedSessionsCount, 2);
    assert.equal(fromWt.readerStats.skippedByHeaderCwd, 1);
  } finally {
    sb.cleanup();
  }
});

// Fixture 19: Mathematical invariant stress test — simultaneous S-01..S-06 NEVER produces wastePercent > 100
test('Fixture 19: Simultaneous S-01 through S-06 on the same session NEVER produces wastePercent > 100', async () => {
  const sb = createSandbox('f19');
  try {
    // S-03 heavy dead MCP servers
    fs.writeFileSync(
      path.join(sb.repoDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          github: { command: 'npx', args: ['github'] },
          aws: { command: 'npx', args: ['aws'] },
          stripe: { command: 'npx', args: ['stripe'] },
          gcp: { command: 'npx', args: ['gcp'] },
        },
      }),
      'utf8'
    );
    // S-04 bloated CLAUDE.md (> 3,000 tokens -> ~7,500 tokens)
    fs.writeFileSync(
      path.join(sb.repoDir, 'CLAUDE.md'),
      '# Bloated Harness\n' + 'Very verbose rule instruction line.\n'.repeat(850),
      'utf8'
    );

    const giantErrPayload = 'E'.repeat(28_000);
    const logPath = path.join(sb.claudeDir, 'projects', 'repo-slug', 'stress-all-rules.jsonl');
    writeJsonl(logPath, [
      // Turn 1: initial 5m cache creation (S-04 applies here too)
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-stress',
        tsMs: T0,
        model: 'claude-sonnet-4',
        isSidechain: true,
        cacheCreate: 40_000,
        ephemeral5m: 40_000,
        inputTokens: 500,
        outputTokens: 300,
      }),
      // Giant error #1 -> primes S-05 + error counter = 1
      {
        type: 'user',
        sessionId: 'sess-stress',
        cwd: sb.repoDir,
        timestamp: new Date(T0 + 20_000).toISOString(),
        message: {
          content: [{ type: 'tool_result', is_error: true, content: giantErrPayload }],
        },
      },
      // Turn 2: >5m gap -> S-01 cliff + S-05 replay + S-04 excess
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-stress',
        tsMs: T0 + 8 * 60_000,
        model: 'claude-sonnet-4',
        isSidechain: true,
        cacheRead: 0,
        cacheCreate: 40_000,
        ephemeral5m: 40_000,
        inputTokens: 1_000,
        outputTokens: 500,
      }),
      // Edit CLAUDE.md + Giant error #2 -> primes S-02 tag + S-06 spin loop (consecutive >= 2)
      {
        type: 'assistant',
        sessionId: 'sess-stress',
        cwd: sb.repoDir,
        timestamp: new Date(T0 + 8 * 60_000 + 20_000).toISOString(),
        message: {
          model: 'claude-sonnet-4',
          content: [
            { type: 'tool_use', id: 'tu_e', name: 'Edit', input: { file_path: 'CLAUDE.md' } },
          ],
        },
      },
      {
        type: 'user',
        sessionId: 'sess-stress',
        cwd: sb.repoDir,
        timestamp: new Date(T0 + 8 * 60_000 + 30_000).toISOString(),
        message: {
          content: [{ type: 'tool_result', is_error: true, content: giantErrPayload }],
        },
      },
      // Turn 3: <5m gap, same model -> S-02 bust + S-05 + S-04 + S-06!
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-stress',
        tsMs: T0 + 9 * 60_000,
        model: 'claude-sonnet-4',
        isSidechain: true,
        cacheRead: 0,
        cacheCreate: 45_000,
        ephemeral5m: 45_000,
        inputTokens: 2_000,
        outputTokens: 1_000,
      }),
      // Turn 4: generous clean compute turn to ensure remaining budget allows S-03 to credit too
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-stress',
        tsMs: T0 + 9 * 60_000 + 30_000,
        model: 'claude-sonnet-4',
        isSidechain: true,
        cacheRead: 45_000,
        cacheCreate: 500,
        inputTokens: 500,
        outputTokens: 2_000,
      }),
    ]);

    const report = await scanRepoSessions({
      repoPath: sb.repoDir,
      claudeConfigDir: sb.claudeDir,
      codexHomeDir: sb.codexDir,
      nowMs: BASE_NOW,
      enableToolSearchEnv: false,
    });

    // Hard mathematical invariants
    assert.ok(report.wastePercent >= 0 && report.wastePercent <= 100);
    assert.ok(report.preventableWasteApiEqUsd <= report.totalComputeApiEqUsd);
    const sumRulesUsd = Object.values(report.rules).reduce((acc, r) => acc + r.wastedApiEqUsd, 0);
    assert.ok(sumRulesUsd <= report.totalComputeApiEqUsd + 0.001);

    // Every single rule S-01..S-06 fired on the same session
    for (const id of ['S-01', 'S-02', 'S-03', 'S-04', 'S-05', 'S-06'] as const) {
      assert.ok(report.rules[id].wastedApiEqUsd > 0, `Expected ${id} to record >0 waste`);
    }
  } finally {
    sb.cleanup();
  }
});

// Fixture 20: Subagent directory discovery (projects/slug/sess/subagents/agent-1.jsonl)
test('Fixture 20: Subagent directory discovery automatically classifies projects/slug/sess/subagents/agent-1.jsonl as subagent', async () => {
  const sb = createSandbox('f20');
  try {
    const subagentPath = path.join(
      sb.claudeDir,
      'projects',
      'my-slug',
      'sess-parent',
      'subagents',
      'agent-1.jsonl'
    );
    // Intentionally omit `isSidechain: true` to prove path-based subagent classification
    writeJsonl(subagentPath, [
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-sub-dir',
        tsMs: T0,
        cacheCreate: 16_000,
        ephemeral5m: 16_000,
      }),
      claudeTurn({
        cwd: sb.repoDir,
        sessionId: 'sess-sub-dir',
        tsMs: T0 + 8 * 60_000,
        cacheRead: 0,
        cacheCreate: 16_000,
        ephemeral5m: 16_000,
      }),
    ]);

    const report = await scanRepoSessions({
      repoPath: sb.repoDir,
      claudeConfigDir: sb.claudeDir,
      codexHomeDir: sb.codexDir,
      nowMs: BASE_NOW,
    });

    assert.equal(report.matchedSessionsCount, 1);
    assert.equal(report.s01Detail.subagent5mCliffCount, 1);
    assert.equal(report.s01Detail.overageApi5mCliffCount, 0);
    assert.equal(report.s01Detail.recommendSubagent1hTtl, true);
  } finally {
    sb.cleanup();
  }
});
