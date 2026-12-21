import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DIST_INDEX_URL = pathToFileURL(path.resolve(THIS_DIR, '..', 'dist', 'index.js')).href;

interface PerfChildOutput {
  oversizedLinesStreamed: number;
  matchedSessionsCount: number;
  totalBytesStreamed: number;
  s05WastedTokens: number;
  peakRssMb: number;
  elapsedMs: number;
}

test('DoD #3 Streaming RSS Perf Gate: ~6MB JSONL with multiple >1.5MB Base64 lines stays < 64MB Peak RSS & < 2.5s', async () => {
  const childScript = `
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { scanRepoSessions } from ${JSON.stringify(DIST_INDEX_URL)};

const root = fs.realpathSync.native(
  fs.mkdtempSync(path.join(os.tmpdir(), 'reporot-rss-perf-'))
);
const repoDir = path.join(root, 'repo');
const claudeDir = path.join(root, 'claude');
const codexDir = path.join(root, 'codex');
const logDir = path.join(claudeDir, 'projects', 'perf-slug');
fs.mkdirSync(repoDir, { recursive: true });
fs.mkdirSync(logDir, { recursive: true });
fs.mkdirSync(path.join(codexDir, 'sessions'), { recursive: true });

const logFile = path.join(logDir, 'giant-screenshots.jsonl');
const nowMs = Date.now();
const t0 = nowMs - 600_000;

try {
  // Stream-write 4 x ~1.55MB single-line simulated Base64 screenshot payloads (~6.2MB total)
  // using a tiny 64KB reusable buffer so fixture generation itself uses negligible RAM.
  const fd = fs.openSync(logFile, 'w');
  try {
    const turn1 = JSON.stringify({
      type: 'assistant',
      sessionId: 'sess-rss-perf',
      cwd: repoDir,
      timestamp: new Date(t0).toISOString(),
      message: {
        model: 'claude-sonnet-4',
        usage: {
          input_tokens: 200,
          output_tokens: 300,
          cache_creation_input_tokens: 15000,
          cache_read_input_tokens: 0,
          ephemeral_5m_input_tokens: 15000,
        },
        content: [{ type: 'text', text: 'Opening browser view' }],
      },
    }) + '\\n';
    fs.writeSync(fd, turn1);

    const b64Chunk = Buffer.from('A'.repeat(65_536), 'ascii');
    for (let i = 0; i < 4; i++) {
      const prefix = '{"type":"user","sessionId":"sess-rss-perf","cwd":' + JSON.stringify(repoDir) +
        ',"timestamp":' + JSON.stringify(new Date(t0 + (i + 1) * 15_000).toISOString()) +
        ',"message":{"content":[{"type":"tool_result","tool_use_id":"shot_' + i + '","content":[{"type":"image","data":"';
      const suffix = '"}]}]}}\\n';
      fs.writeSync(fd, prefix);
      // 25 x 64KB = 1.60MB per single JSONL line (> 1.5MB)
      for (let c = 0; c < 25; c++) {
        fs.writeSync(fd, b64Chunk);
      }
      fs.writeSync(fd, suffix);
    }

    const turn2 = JSON.stringify({
      type: 'assistant',
      sessionId: 'sess-rss-perf',
      cwd: repoDir,
      timestamp: new Date(t0 + 90_000).toISOString(),
      message: {
        model: 'claude-sonnet-4',
        usage: {
          input_tokens: 400,
          output_tokens: 300,
          cache_creation_input_tokens: 500,
          cache_read_input_tokens: 20000,
        },
        content: [{ type: 'text', text: 'Reviewed screenshots' }],
      },
    }) + '\\n';
    fs.writeSync(fd, turn2);
  } finally {
    fs.closeSync(fd);
  }

  let peakRssBytes = process.memoryUsage().rss;
  const sampler = setInterval(() => {
    const r = process.memoryUsage().rss;
    if (r > peakRssBytes) peakRssBytes = r;
  }, 5);

  const startMs = performance.now();
  const report = await scanRepoSessions({
    repoPath: repoDir,
    claudeConfigDir: claudeDir,
    codexHomeDir: codexDir,
    nowMs,
    sinceDays: 30,
  });
  const elapsedMs = performance.now() - startMs;

  clearInterval(sampler);
  const endRss = process.memoryUsage().rss;
  if (endRss > peakRssBytes) peakRssBytes = endRss;

  const out = {
    oversizedLinesStreamed: report.readerStats.oversizedLinesStreamed,
    matchedSessionsCount: report.matchedSessionsCount,
    totalBytesStreamed: report.readerStats.totalBytesStreamed,
    s05WastedTokens: report.rules['S-05'].wastedTokens,
    peakRssMb: Number((peakRssBytes / (1024 * 1024)).toFixed(2)),
    elapsedMs: Number(elapsedMs.toFixed(2)),
  };
  process.stdout.write(JSON.stringify(out) + '\\n');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
`;

  const { stdout } = await execFileAsync(
    process.execPath,
    ['--input-type=module', '-e', childScript],
    { timeout: 15_000 }
  );

  const result = JSON.parse(stdout.trim()) as PerfChildOutput;

  assert.equal(result.matchedSessionsCount, 1);
  assert.ok(
    result.oversizedLinesStreamed >= 3,
    `Expected oversizedLinesStreamed >= 3, got ${result.oversizedLinesStreamed}`
  );
  assert.equal(result.oversizedLinesStreamed, 4);
  assert.ok(
    result.totalBytesStreamed > 6 * 1024 * 1024,
    `Expected >6MB streamed, got ${result.totalBytesStreamed} bytes`
  );
  assert.ok(result.s05WastedTokens > 0, 'Expected oversized Base64 lines to register S-05 replay waste');
  assert.ok(
    result.peakRssMb < 64,
    `Peak RSS exceeded 64MB redline: ${result.peakRssMb} MB`
  );
  assert.ok(
    result.elapsedMs < 2_500,
    `Elapsed time exceeded 2500ms redline: ${result.elapsedMs} ms`
  );
});
