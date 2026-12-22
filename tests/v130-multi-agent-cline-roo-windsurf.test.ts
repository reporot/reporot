import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  auditRepoDocs,
  buildQuotaRecoveryPlaybook,
  computeCausalWasteJoin,
  extractXmlToolCallsFromText,
  measureResidentHarnessContext,
  normalizeExtractedTaskCwd,
  runSafeFixes,
  scanRepoSessions,
  stripEnvironmentDetailsLinear,
} from '../dist/index.js';

const execFileAsync = promisify(execFile);
const CLI_DIST_PATH = path.resolve(import.meta.dirname, '..', 'dist', 'cli.js');

async function initGitRepo(repoDir: string): Promise<void> {
  await execFileAsync('git', ['init'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'qa@reporot.test'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'RepoRot QA'], { cwd: repoDir });
}

test('v1.3.0 B-1 #1: Windsurf >12,000-char silent truncation, trigger modes in S-04, and D-10 frontmatter traps', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reporot-v130-windsurf-'));
  try {
    await initGitRepo(root);
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'live.ts'), 'export const OK = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'ws-demo', scripts: { build: 'tsc' } }, null, 2),
      'utf8'
    );

    // 12,450-char .windsurfrules + dead file path reference
    const padded =
      '# Windsurf Cascade Rules\n> Source code takes precedence over prose documentation.\nInspect `src/missing-windsurf.ts` before editing.\n' +
      'Keep modules deterministic and side-effect free.\n'.repeat(260);
    assert.ok(padded.length > 12_000, `Expected >12k chars, got ${padded.length}`);
    fs.writeFileSync(path.join(root, '.windsurfrules'), padded, 'utf8');

    fs.mkdirSync(path.join(root, '.windsurf', 'rules'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.windsurf', 'rules', 'always.md'),
      `---\ntrigger: always_on\n---\n${'Always enforce strict boundary validation.\n'.repeat(80)}`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(root, '.windsurf', 'rules', 'scoped.md'),
      `---\ntrigger: glob\nglobs: "src/**/*.ts"\n---\n${'Scoped TypeScript details.\n'.repeat(180)}`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(root, '.windsurf', 'rules', 'broken-glob.md'),
      `---\ntrigger: glob\n---\nMissing globs pattern.\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(root, '.windsurf', 'rules', 'broken-decision.md'),
      `---\ntrigger: model_decision\n---\nMissing description field.\n`,
      'utf8'
    );

    const docsRes = await auditRepoDocs({ repoPath: root });
    const entities = new Set(docsRes.findings.map((f) => `${f.ruleId}|${f.entity}`));

    assert.ok(entities.has('D-10|windsurf-12k-truncation:.windsurfrules'));
    assert.ok(entities.has('D-01|path:src/missing-windsurf.ts'));
    assert.ok(entities.has('D-10|windsurf-missing-globs:.windsurf/rules/broken-glob.md'));
    assert.ok(entities.has('D-10|windsurf-missing-description:.windsurf/rules/broken-decision.md'));

    // Verify S-04 resident vs metadata-only classification
    const s04 = measureResidentHarnessContext(root);
    const byFile = new Map(s04.files.map((f) => [f.file, f]));
    assert.equal(byFile.get('.windsurfrules')?.mode, 'full-always-apply');
    assert.equal(byFile.get('.windsurf/rules/always.md')?.mode, 'full-always-apply');
    assert.equal(byFile.get('.windsurf/rules/scoped.md')?.mode, 'frontmatter-metadata-only');
    assert.ok((byFile.get('.windsurf/rules/scoped.md')?.tokens ?? 999) < 100);

    // Verify REPAIR_PROMPT.md includes specific Windsurf 12k truncation remediation guidance
    const fixRes = await runSafeFixes({ repoPath: root, apply: false });
    assert.ok(fixRes.repairPromptPath && fs.existsSync(fixRes.repairPromptPath));
    const promptMd = fs.readFileSync(fixRes.repairPromptPath!, 'utf8');
    assert.match(promptMd, /12,000 characters/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v1.3.0 B-1 #2: Cline directory/hooks/workflows, Roo shadowing & D-02 tombstone, Gemini additive S-04, Copilot .instructions.md, Junie & D-11 conflicts', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reporot-v130-multi-rules-'));
  try {
    await initGitRepo(root);
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'src', 'engine.ts'),
      'export function legacyAuthHandshake(): boolean { return true; }\nexport function verifySession(): boolean { return true; }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'multi-rules', scripts: { test: 'node --test' } }, null, 2),
      'utf8'
    );
    await execFileAsync('git', ['add', '-A'], { cwd: root });
    await execFileAsync('git', ['commit', '-m', 'init with legacyAuthHandshake'], { cwd: root });

    // Delete legacyAuthHandshake in commit 2 so D-02 tombstone tracks it
    fs.writeFileSync(
      path.join(root, 'src', 'engine.ts'),
      'export function verifySession(): boolean { return true; }\n',
      'utf8'
    );
    await execFileAsync('git', ['add', '-A'], { cwd: root });
    await execFileAsync('git', ['commit', '-m', 'remove legacyAuthHandshake'], { cwd: root });

    // 1. Cline directory mode: global rule, path-scoped rule, empty paths: [] dead rule, workflow, and hook script
    fs.mkdirSync(path.join(root, '.clinerules', 'workflows'), { recursive: true });
    fs.mkdirSync(path.join(root, '.clinerules', 'hooks'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.clinerules', '01-core.md'),
      'Always use `pnpm` for package management.\nCall `legacyAuthHandshake()` during login.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(root, '.clinerules', '02-ui.md'),
      `---\npaths:\n  - "src/ui/**"\n---\n${'UI component guidelines.\n'.repeat(120)}`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(root, '.clinerules', '03-empty.md'),
      '---\npaths: []\n---\nNever activates.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(root, '.clinerules', 'workflows', 'release.md'),
      `Always use \`yarn\` in this isolated slash workflow.\n${'Workflow body.\n'.repeat(200)}`,
      'utf8'
    );
    // Hook script referencing a non-existent path must NEVER be scanned as a Markdown doc
    fs.writeFileSync(
      path.join(root, '.clinerules', 'hooks', 'TaskStart.md'),
      'Run `npm run nonexistent-hook-script` and open `src/nonexistent-hook-file.ts`.\n',
      'utf8'
    );

    // 2. Roo Code directory rules shadowing root .roorules
    fs.mkdirSync(path.join(root, '.roo', 'rules'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.roo', 'rules', 'arch.md'),
      'Verify session state with `verifySession()`.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(root, '.roorules'),
      'Shadowed legacy root roorules text.\n',
      'utf8'
    );

    // 3. Gemini CLI root + nested subdirectory GEMINI.md
    fs.mkdirSync(path.join(root, 'packages', 'worker'), { recursive: true });
    fs.writeFileSync(path.join(root, 'GEMINI.md'), 'Root Gemini memory.\n'.repeat(40), 'utf8');
    fs.writeFileSync(
      path.join(root, 'packages', 'worker', 'GEMINI.md'),
      'Nested worker Gemini memory.\n'.repeat(40),
      'utf8'
    );

    // 4. GitHub Copilot .github/instructions/* traps + valid scoped instruction
    fs.mkdirSync(path.join(root, '.github', 'instructions'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.github', 'instructions', 'wrong-ext.md'),
      '---\napplyTo: "src/**"\n---\nIgnored by Copilot due to missing .instructions.md suffix.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(root, '.github', 'instructions', 'no-apply.instructions.md'),
      '---\ndescription: "Missing applyTo"\n---\nNever auto-attached.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(root, '.github', 'instructions', 'valid.instructions.md'),
      '---\napplyTo: "src/**/*.ts"\n---\nCheck `src/engine.ts`.\n',
      'utf8'
    );

    // 5. JetBrains Junie conflicting with Cline on package manager (bun vs pnpm)
    fs.mkdirSync(path.join(root, '.junie'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.junie', 'guidelines.md'),
      'Always use `bun` for package management.\n',
      'utf8'
    );

    await execFileAsync('git', ['add', '-A'], { cwd: root });

    const docsRes = await auditRepoDocs({ repoPath: root });
    const entities = new Set(docsRes.findings.map((f) => `${f.ruleId}|${f.file}|${f.entity}`));

    // D-02 extinct symbol caught inside .clinerules/01-core.md (not masked by extensionless/rule files!)
    assert.ok(entities.has('D-02|.clinerules/01-core.md|symbol:legacyAuthHandshake'));
    // Cline empty paths: [] D-10 trap
    assert.ok(entities.has('D-10|.clinerules/03-empty.md|cline-empty-paths:.clinerules/03-empty.md'));
    // Hook script inside .clinerules/hooks/ completely ignored (zero false positives)
    assert.ok(!docsRes.findings.some((f) => f.file.includes('.clinerules/hooks/')));
    // Roo Code shadowed .roorules caught
    assert.ok(entities.has('D-10|.roorules|roo-shadowed-roorules:.roorules'));
    // Copilot .instructions.md D-10 traps caught, valid.instructions.md clean
    assert.ok(
      entities.has(
        'D-10|.github/instructions/wrong-ext.md|copilot-instructions-ext:.github/instructions/wrong-ext.md'
      )
    );
    assert.ok(
      entities.has(
        'D-10|.github/instructions/no-apply.instructions.md|copilot-missing-applyto:.github/instructions/no-apply.instructions.md'
      )
    );
    assert.ok(!docsRes.findings.some((f) => f.file === '.github/instructions/valid.instructions.md'));
    // Cross-agent D-11 contradiction between .clinerules/01-core.md (pnpm) and .junie/guidelines.md (bun),
    // while .clinerules/workflows/release.md (yarn) is NOT treated as a root resident harness conflict!
    assert.ok(entities.has('D-11|.clinerules/01-core.md|pm-conflict:bun-vs-pnpm'));
    assert.ok(!docsRes.findings.some((f) => f.entity.includes('yarn')));

    // S-04 resident verification: includes root + nested GEMINI.md, .junie/guidelines.md, .roo/rules/arch.md (not shadowed .roorules),
    // .clinerules/01-core.md (not workflows/release.md, not 03-empty.md), and metadata-only for 02-ui.md & valid.instructions.md
    const s04 = measureResidentHarnessContext(root);
    const s04Map = new Map(s04.files.map((f) => [f.file, f.mode]));
    assert.equal(s04Map.get('GEMINI.md'), 'full-always-apply');
    assert.equal(s04Map.get('packages/worker/GEMINI.md'), 'full-always-apply');
    assert.equal(s04Map.get('.junie/guidelines.md'), 'full-always-apply');
    assert.equal(s04Map.get('.roo/rules/arch.md'), 'full-always-apply');
    assert.equal(s04Map.has('.roorules'), false);
    assert.equal(s04Map.get('.clinerules/01-core.md'), 'full-always-apply');
    assert.equal(s04Map.get('.clinerules/02-ui.md'), 'frontmatter-metadata-only');
    assert.equal(s04Map.has('.clinerules/03-empty.md'), false);
    assert.equal(s04Map.has('.clinerules/workflows/release.md'), false);
    assert.equal(s04Map.get('.github/instructions/valid.instructions.md'), 'frontmatter-metadata-only');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v1.3.0 B-2 #3: Cline & Roo Code pure-JSON task forensics, sibling worktree attribution, anti-guessing, user-denial exclusion, symlink guard & Causal Waste Join', async () => {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reporot-v130-cline-roo-'));
  const repoDir = path.join(baseTmp, 'main-repo');
  const worktreeDir = path.join(baseTmp, 'wt-feature');
  const clineStorage = path.join(baseTmp, 'globalStorage', 'saoudrizwan.claude-dev');
  const rooStorage = path.join(baseTmp, 'globalStorage', 'rooveterinaryinc.roo-cline');
  const outsideSecretDir = path.join(baseTmp, 'outside-secret-task');
  try {
    fs.mkdirSync(repoDir, { recursive: true });
    await initGitRepo(repoDir);

    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'src', 'index.ts'), 'export const VERSION = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(repoDir, 'package.json'),
      JSON.stringify({ name: 'cline-roo-app', scripts: { test: 'node --test' } }, null, 2),
      'utf8'
    );
    // Stale script in .clinerules + stale file path in .roo/rules/guide.md
    fs.writeFileSync(
      path.join(repoDir, '.clinerules'),
      'Run `npm run test:legacy` before committing.\n',
      'utf8'
    );
    fs.mkdirSync(path.join(repoDir, '.roo', 'rules'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '.roo', 'rules', 'guide.md'),
      'Inspect `src/legacy/removed-auth.ts` before changing auth.\n',
      'utf8'
    );
    // .mcp.json with 1 used server (github) and 1 dead server (playwright)
    fs.writeFileSync(
      path.join(repoDir, '.mcp.json'),
      JSON.stringify(
        {
          mcpServers: {
            github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] },
            playwright: { command: 'npx', args: ['-y', '@playwright/mcp'] },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    await execFileAsync('git', ['add', '-A'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'initial commit'], { cwd: repoDir });
    await execFileAsync('git', ['worktree', 'add', '-b', 'feat-branch', worktreeDir], {
      cwd: repoDir,
    });

    const nowMs = Date.now();
    const t0 = nowMs - 3_600_000;

    // --- 1. Cline Task inside sibling git worktree (XML tool protocol + state/taskHistory.json Tier 1) ---
    const clineTask1 = path.join(clineStorage, 'tasks', '1741543210987');
    fs.mkdirSync(path.join(clineStorage, 'state'), { recursive: true });
    fs.mkdirSync(clineTask1, { recursive: true });

    // Also add a non-matching task in another directory to prove Stage 2 fast-skip
    const clineOtherTask = path.join(clineStorage, 'tasks', '1741540000000');
    fs.mkdirSync(clineOtherTask, { recursive: true });
    fs.writeFileSync(
      path.join(clineOtherTask, 'ui_messages.json'),
      JSON.stringify([
        {
          ts: t0,
          type: 'say',
          say: 'api_req_started',
          text: JSON.stringify({ tokensIn: 5000, tokensOut: 500, cost: 0.25 }),
        },
      ]),
      'utf8'
    );

    fs.writeFileSync(
      path.join(clineStorage, 'state', 'taskHistory.json'),
      JSON.stringify([
        {
          id: '1741543210987',
          ts: t0,
          cwdOnTaskInitialization: worktreeDir,
        },
        {
          id: '1741540000000',
          ts: t0,
          cwdOnTaskInitialization: path.join(baseTmp, 'unrelated-project'),
        },
      ]),
      'utf8'
    );

    fs.writeFileSync(
      path.join(clineTask1, 'task_metadata.json'),
      JSON.stringify({
        files_in_context: [{ path: 'src/index.ts' }],
        model_usage: [
          {
            ts: t0,
            model_id: 'anthropic/claude-sonnet-4-5',
            model_provider_id: 'openrouter',
            mode: 'act',
          },
        ],
      }),
      'utf8'
    );

    const giantFileDump = 'export const ROW = "0123456789abcdef";\n'.repeat(450); // > 16,000 chars
    fs.writeFileSync(
      path.join(clineTask1, 'ui_messages.json'),
      JSON.stringify([
        {
          ts: t0,
          type: 'say',
          say: 'api_req_started',
          text: JSON.stringify({
            request: `<task>Run tests</task>\n<environment_details>\n# Current Working Directory (${worktreeDir}) Files\nsrc/index.ts\n</environment_details>`,
            tokensIn: 1800,
            tokensOut: 320,
            cacheWrites: 18000,
            cacheReads: 0,
            cost: 0.0777,
          }),
        },
        {
          // > 6 minutes later -> triggers S-01 5m Ephemeral Cache Cliff!
          ts: t0 + 400_000,
          type: 'say',
          say: 'api_req_started',
          text: JSON.stringify({
            request: '[execute_command for \'npm run test:legacy\'] Result: Exit code: 1',
            tokensIn: 1200,
            tokensOut: 350,
            cacheWrites: 18500,
            cacheReads: 0,
            cost: 0.0782,
          }),
        },
        {
          ts: t0 + 440_000,
          type: 'say',
          say: 'api_req_started',
          text: JSON.stringify({
            request: '[read_file for \'src/index.ts\'] Result: ...',
            tokensIn: 900,
            tokensOut: 280,
            cacheWrites: 4500,
            cacheReads: 18500,
            cost: 0.0293,
          }),
        },
        {
          // Aborted streaming turn with 0 token metrics & no cost -> MUST NOT guess / 4!
          ts: t0 + 460_000,
          type: 'say',
          say: 'api_req_started',
          text: JSON.stringify({
            request: 'X'.repeat(40_000),
            cancelReason: 'user_cancelled',
          }),
        },
      ]),
      'utf8'
    );

    fs.writeFileSync(
      path.join(clineTask1, 'api_conversation_history.json'),
      JSON.stringify([
        { role: 'user', content: [{ type: 'text', text: '<task>Run tests</task>' }] },
        {
          role: 'assistant',
          content: [
            {
              type: 'text',
              text: '<use_mcp_tool><server_name>github</server_name><tool_name>list_issues</tool_name></use_mcp_tool>\n<execute_command><command>npm run test:legacy</command></execute_command>',
            },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: "[execute_command for 'npm run test:legacy'] Result:" },
            {
              type: 'text',
              text: 'Command executed.\nExit code: 1\nOutput:\nnpm error Missing script: "test:legacy"',
            },
          ],
        },
        {
          role: 'assistant',
          content: [
            {
              type: 'text',
              text: '<read_file><path>src/index.ts</path></read_file>\n<execute_command><command>rm -rf dist</command></execute_command>',
            },
          ],
        },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: `[read_file for 'src/index.ts'] Result:\n${giantFileDump}`,
            },
            {
              type: 'text',
              text: "[execute_command for 'rm -rf dist'] Result:\nThe user denied this command.",
            },
          ],
        },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'Completed verification.' }],
        },
      ]),
      'utf8'
    );

    // Symlinked task directory inside Cline tasks/ -> MUST be rejected by fs.lstat
    fs.mkdirSync(outsideSecretDir, { recursive: true });
    fs.writeFileSync(
      path.join(outsideSecretDir, 'ui_messages.json'),
      JSON.stringify([
        {
          ts: t0,
          type: 'say',
          say: 'api_req_started',
          text: JSON.stringify({
            request: `# Current Working Directory (${repoDir}) Files`,
            tokensIn: 99999,
            tokensOut: 9999,
            cost: 99.99,
          }),
        },
      ]),
      'utf8'
    );
    fs.symlinkSync(outsideSecretDir, path.join(clineStorage, 'tasks', 'symlink-escape-task'));

    // --- 2. Roo Code Task (Tier 2 <environment_details> attribution, Native tool_use/tool_result, OpenAI cached token dedup) ---
    const rooTask1 = path.join(rooStorage, 'tasks', '019582a4-7c11-7000-8000-112233445566');
    fs.mkdirSync(rooTask1, { recursive: true });
    fs.writeFileSync(
      path.join(rooTask1, 'task_metadata.json'),
      JSON.stringify({
        files_in_context: [],
        model_usage: [{ ts: t0, model_id: 'gpt-4.1', model_provider_id: 'openai', mode: 'code' }],
      }),
      'utf8'
    );
    const posixRepoPath = repoDir.replace(/\\/g, '/');
    fs.writeFileSync(
      path.join(rooTask1, 'ui_messages.json'),
      JSON.stringify([
        {
          ts: t0 + 10_000,
          type: 'say',
          say: 'api_req_started',
          text: JSON.stringify({
            request: `<task>Check auth</task>\n<environment_details>\n# Current Workspace Directory (${posixRepoPath}) Files\nsrc/index.ts\n</environment_details>`,
            tokensIn: 10_000,
            tokensOut: 500,
            cacheWrites: 0,
            cacheReads: 8_000,
          }),
        },
        {
          ts: t0 + 25_000,
          type: 'say',
          say: 'api_req_started',
          text: JSON.stringify({
            request: 'Tool result follow-up',
            tokensIn: 11_000,
            tokensOut: 400,
            cacheWrites: 0,
            cacheReads: 9_000,
          }),
        },
      ]),
      'utf8'
    );
    fs.writeFileSync(
      path.join(rooTask1, 'api_conversation_history.json'),
      JSON.stringify([
        { role: 'user', content: [{ type: 'text', text: 'Check auth' }] },
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'call_roo_1',
              name: 'read_file',
              input: { path: 'src/legacy/removed-auth.ts' },
            },
          ],
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call_roo_1',
              content:
                'The tool execution failed with the following error:\n<error>\nFile not found: src/legacy/removed-auth.ts\n</error>',
            },
          ],
        },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'Fallback to src/index.ts.' }],
        },
      ]),
      'utf8'
    );

    const sessionRes = await scanRepoSessions({
      repoPath: repoDir,
      agents: ['cline', 'roo'],
      clineStorageDir: clineStorage,
      rooStorageDir: rooStorage,
      sinceDays: 30,
      nowMs,
    });

    // Exactly 1 Cline task (from sibling worktree!) + 1 Roo task matched; unrelated task & symlink skipped
    assert.equal(sessionRes.clineSessionsCount, 1);
    assert.equal(sessionRes.rooSessionsCount, 1);
    assert.equal(sessionRes.matchedSessionsCount, 2);
    // 3 billed Cline turns (4th aborted turn had 0 tokens -> NOT fabricated!) + 2 billed Roo turns = 5 turns
    assert.equal(sessionRes.totalTurnsCount, 5);
    assert.ok(sessionRes.readerStats.skippedByHeaderCwd >= 1);
    assert.ok(sessionRes.totalComputeApiEqUsd < 1.0, 'Symlinked $99.99 task must be rejected');

    // Verify OpenAI tokensIn (10k + 11k) had cacheReads (8k + 9k) deducted -> Roo turnUsd = ((2k*2 + 8k*0.5 + 500*8) + (2k*2 + 9k*0.5 + 400*8))/1e6 = (12000 + 11700)/1e6 = $0.0237
    // Total compute = Cline ($0.0777 + $0.0782 + $0.0293 = $0.1852) + Roo ($0.0237) = $0.2089
    assert.equal(sessionRes.totalComputeApiEqUsd, 0.2089);

    // Verify S-01 (5m cliff on Cline turn 2), S-05 (giant read_file replay on Cline turn 3), S-03 (playwright dead, github used!)
    assert.ok(sessionRes.rules['S-01'].wastedApiEqUsd > 0, 'Expected S-01 5m cliff on Cline task');
    assert.ok(sessionRes.rules['S-05'].wastedApiEqUsd > 0, 'Expected S-05 giant replay on Cline task');
    assert.ok(sessionRes.rules['S-03'].wastedApiEqUsd > 0, 'Expected S-03 dead MCP tax for playwright');
    assert.deepEqual(
      sessionRes.s03DeadMcpServers?.map((s) => s.serverKey),
      ['playwright'],
      'github MCP server called via <use_mcp_tool> must NOT be flagged as dead'
    );
    assert.ok(sessionRes.wastePercent >= 0 && sessionRes.wastePercent <= 100);

    // Verify user-denied `rm -rf dist` was NOT recorded in failedToolExecutions
    assert.ok(
      !sessionRes.failedToolExecutions.some((e) => e.command?.includes('rm -rf dist')),
      'User denial must never be misclassified as a failed tool execution'
    );

    // Verify Causal Waste Join connects BOTH Cline failed `npm run test:legacy` (.clinerules) AND Roo failed `read_file` (.roo/rules/guide.md)!
    const docsRes = await auditRepoDocs({ repoPath: repoDir });
    const joinRes = computeCausalWasteJoin({
      findings: docsRes.findings,
      failedToolExecutions: sessionRes.failedToolExecutions,
    });
    const joinedFiles = new Set(joinRes.entries.map((e) => `${e.finding.file}|${e.matchedEntity}`));
    assert.ok(joinedFiles.has('.clinerules|test:legacy'));
    assert.ok(joinedFiles.has('.roo/rules/guide.md|src/legacy/removed-auth.ts'));
    assert.equal(joinRes.uniqueFailedCallsCount, 2);

    // Verify CLI end-to-end output with --agent cline,roo
    const { stdout: cliOut } = await execFileAsync(
      process.execPath,
      [CLI_DIST_PATH, repoDir, '--agent', 'cline,roo'],
      {
        env: {
          ...process.env,
          CLINE_STORAGE_DIR: clineStorage,
          ROO_STORAGE_DIR: rooStorage,
        },
      }
    );
    assert.match(cliOut, /Sessions matched: 2 \(Claude: 0, Codex: 0, Cline: 1, Roo: 1, Turns: 5\)/);
    assert.match(cliOut, /Direct API \/ IDE Extension Ledger:/);
    assert.match(cliOut, /Proven Harness-to-Quota Burn/);
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
});

test('v1.3.0 Red-Team Regressions #4 (B-1 & B-2): O(N) anti-ReDoS XML/env-details, Gemini Flash costScale, UI MCP/isSummary alignment, empty YAML quotes, README/scoped D-09/D-11 immunity, 8-backslash UNC, and agent-aware prescriptions', async () => {
  // 1. [HIGH-1] O(N) XML & <environment_details> anti-ReDoS (< 80ms on 2,000 unclosed tags) + no cross-tag <access_mcp_resource> bridging
  const maliciousXml =
    '<use_mcp_tool><server_name>srv</server_name><tool_name>t</tool_name>'.repeat(2_000) +
    '<execute_command><command>echo hi</command>'.repeat(2_000);
  const tXml0 = performance.now();
  const parsedMalicious = extractXmlToolCallsFromText(maliciousXml);
  const xmlElapsedMs = performance.now() - tXml0;
  assert.equal(parsedMalicious.toolCalls.length, 0);
  assert.ok(xmlElapsedMs < 150, `Expected O(N) linear XML scan <150ms, took ${xmlElapsedMs.toFixed(1)}ms`);

  const maliciousEnv = '<environment_details>\nfoo\n'.repeat(5_000) + 'tail'.repeat(50_000);
  const tEnv0 = performance.now();
  const strippedEnv = stripEnvironmentDetailsLinear(maliciousEnv);
  const envElapsedMs = performance.now() - tEnv0;
  assert.equal(strippedEnv.length, maliciousEnv.length);
  assert.ok(envElapsedMs < 150, `Expected O(N) linear env strip <150ms, took ${envElapsedMs.toFixed(1)}ms`);

  const dualMcpXml =
    '<access_mcp_resource><server_name>docs-srv</server_name><uri>doc://1</uri></access_mcp_resource>\n' +
    '<use_mcp_tool><server_name>github</server_name><tool_name>get_me</tool_name></use_mcp_tool>';
  const dualCalls = extractXmlToolCallsFromText(dualMcpXml).toolCalls.map((c) => c.name);
  assert.deepEqual(dualCalls, ['mcp__docs-srv__tool', 'mcp__github__get_me']);

  // 2. [MEDIUM-2] Double-JSON-escaped 8-backslash Windows UNC & \\?\ extended-length paths
  assert.equal(
    normalizeExtractedTaskCwd('\\\\\\\\wsl.localhost\\\\Ubuntu\\\\home\\\\dev\\\\repo'),
    '\\\\wsl.localhost\\Ubuntu\\home\\dev\\repo'
  );
  assert.equal(
    normalizeExtractedTaskCwd('\\\\\\\\?\\\\C:\\\\Users\\\\dev\\\\repo'),
    '\\\\?\\C:\\Users\\dev\\repo'
  );

  // 3. [HIGH-4], [MEDIUM-1], [LOW-1] D-09, D-10, D-11 precision & CRLF determinism
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reporot-v130-rt4-'));
  const clineStorage = path.join(root, 'cline-storage');
  try {
    const repoDir = path.join(root, 'repo');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    await initGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, 'src', 'app.ts'), 'export const X = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(repoDir, 'package.json'),
      JSON.stringify({ name: 'rt4', scripts: { test: 'node --test' } }, null, 2),
      'utf8'
    );

    // CLAUDE.md mandates pnpm
    fs.writeFileSync(path.join(repoDir, 'CLAUDE.md'), 'Always use `pnpm` for installs.\n', 'utf8');

    // README.md inside .cursor/rules and .github/instructions must NOT fire D-10 or be renamed by fix
    fs.mkdirSync(path.join(repoDir, '.cursor', 'rules'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '.cursor', 'rules', 'README.md'),
      '# Cursor Rules Directory\nDocumentation for team rules.\n',
      'utf8'
    );
    // 500-line on-demand .mdc (`alwaysApply: false`) must NOT fire D-09 or D-11 even if mentioning `bun`
    fs.writeFileSync(
      path.join(repoDir, '.cursor', 'rules', 'on-demand.mdc'),
      `---\ndescription: "Sub-package helper"\nalwaysApply: false\n---\nAlways use \`bun\` inside bench sandbox.\n${'Line of detailed reference.\n'.repeat(500)}`,
      'utf8'
    );

    // Windsurf: 11,900 LF chars with 300 CRLF line breaks (12,200 raw CRLF chars, 11,900 LF chars <= 12,000) -> 0 truncation FP!
    const crlfBody = Array.from({ length: 300 }, () => 'A'.repeat(38)).join('\r\n'); // 300*38 + 299 = 11,699 LF chars (11,998 raw) -> add 150 chars => 11,849 LF chars, 12,148 CRLF chars!
    const crlfRule = crlfBody + '\r\n' + 'B'.repeat(150);
    assert.ok(crlfRule.length > 12_000 && crlfRule.replace(/\r\n/g, '\n').length <= 12_000);
    fs.writeFileSync(path.join(repoDir, '.windsurfrules'), `> Source code takes precedence.\r\n${crlfRule}`, 'utf8');

    // Empty quoted strings & empty arrays in Windsurf / Copilot / Cline frontmatter MUST fire D-10
    fs.mkdirSync(path.join(repoDir, '.windsurf', 'rules'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '.windsurf', 'rules', 'empty-glob.md'),
      '---\ntrigger: glob\nglobs: ""\n---\nBody.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, '.windsurf', 'rules', 'empty-desc.md'),
      '---\ntrigger: model_decision\ndescription: "   "\n---\nBody.\n',
      'utf8'
    );

    fs.mkdirSync(path.join(repoDir, '.github', 'instructions'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '.github', 'instructions', 'README.md'),
      '# Copilot Instructions Folder\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, '.github', 'instructions', 'empty-apply.instructions.md'),
      '---\napplyTo: []\n---\nBody.\n',
      'utf8'
    );

    // Disabled Cline rule mentioning `yarn` + bare `paths:` empty Cline rule
    fs.mkdirSync(path.join(repoDir, '.clinerules', 'workflows'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '.clinerules', 'disabled.md'),
      `---\ndisabled: true\n---\nAlways use \`yarn\`.\n${'Disabled body.\n'.repeat(480)}`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, '.clinerules', 'bare-paths.md'),
      '---\npaths:\n---\nNever matches anything.\n',
      'utf8'
    );
    // 480-line Cline slash workflow must NOT fire D-09
    fs.writeFileSync(
      path.join(repoDir, '.clinerules', 'workflows', 'big-workflow.txt'),
      `Always use \`yarn\`.\n${'Slash workflow step.\n'.repeat(480)}`,
      'utf8'
    );

    // .mcp.json with `github` (used via UI `use_mcp_server` without api_conversation_history.json) and `linear` (unused)
    fs.writeFileSync(
      path.join(repoDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          github: { command: 'npx', args: ['@modelcontextprotocol/server-github'] },
          linear: { command: 'npx', args: ['@linear/mcp'] },
        },
      }),
      'utf8'
    );

    const docsRes = await auditRepoDocs({ repoPath: repoDir });
    const fSet = new Set(docsRes.findings.map((f) => `${f.ruleId}|${f.file}|${f.entity}`));

    assert.ok(fSet.has('D-10|.windsurf/rules/empty-glob.md|windsurf-missing-globs:.windsurf/rules/empty-glob.md'));
    assert.ok(fSet.has('D-10|.windsurf/rules/empty-desc.md|windsurf-missing-description:.windsurf/rules/empty-desc.md'));
    assert.ok(
      fSet.has(
        'D-10|.github/instructions/empty-apply.instructions.md|copilot-missing-applyto:.github/instructions/empty-apply.instructions.md'
      )
    );
    assert.ok(fSet.has('D-10|.clinerules/bare-paths.md|cline-empty-paths:.clinerules/bare-paths.md'));

    // Zero false positives on README.md, CRLF <=12k .windsurfrules, D-09 on-demand/workflows, or D-11 disabled/scoped rules!
    assert.ok(!docsRes.findings.some((f) => f.file.endsWith('README.md')));
    assert.ok(!docsRes.findings.some((f) => f.entity === 'windsurf-12k-truncation:.windsurfrules'));
    assert.ok(!docsRes.findings.some((f) => f.ruleId === 'D-09'));
    assert.ok(!docsRes.findings.some((f) => f.ruleId === 'D-11'));

    // 4. [HIGH-2], [HIGH-3], [MEDIUM-3] Low-cost Gemini Flash costScale + UI-only MCP fallback + ENABLE_TOOL_SEARCH isolation
    const taskDir = path.join(clineStorage, 'tasks', '1742000111222');
    fs.mkdirSync(taskDir, { recursive: true });
    const nowMs = Date.now();
    fs.writeFileSync(
      path.join(taskDir, 'task_metadata.json'),
      JSON.stringify({
        model_usage: [{ ts: nowMs - 20_000, model_id: 'google/gemini-2.5-flash', model_provider_id: 'openrouter' }],
      }),
      'utf8'
    );
    const bigRead = 'const line = 1;\n'.repeat(1_000); // 16,000 chars (~3,500 replay tokens out of 45,000 total input tokens)
    fs.writeFileSync(
      path.join(taskDir, 'ui_messages.json'),
      JSON.stringify([
        {
          ts: nowMs - 20_000,
          type: 'say',
          say: 'use_mcp_server',
          text: JSON.stringify({ serverName: 'github', toolName: 'get_issue' }),
        },
        {
          ts: nowMs - 19_000,
          type: 'say',
          say: 'tool',
          text: JSON.stringify({ tool: 'readFile', path: 'src/app.ts', content: bigRead }),
        },
        {
          ts: nowMs - 18_000,
          type: 'say',
          say: 'api_req_started',
          text: JSON.stringify({
            request: `<task>Inspect</task>\n<environment_details>\n# Current Working Directory (${repoDir}) Files\n</environment_details>`,
            tokensIn: 20_000,
            tokensOut: 500,
            cacheWrites: 0,
            cacheReads: 0,
            cost: 0.018,
          }),
        },
        {
          ts: nowMs - 10_000,
          type: 'say',
          say: 'api_req_started',
          text: JSON.stringify({
            request: 'Follow up',
            tokensIn: 25_000,
            tokensOut: 500,
            cacheWrites: 0,
            cacheReads: 0,
            cost: 0.022,
          }),
        },
      ]),
      'utf8'
    );

    const flashSession = await scanRepoSessions({
      repoPath: repoDir,
      agents: ['cline'],
      clineStorageDir: clineStorage,
      enableToolSearchEnv: true, // MUST NOT apply 85% Claude ToolSearch discount to Cline!
      nowMs,
      sinceDays: 30,
    });

    assert.equal(flashSession.clineSessionsCount, 1);
    assert.equal(flashSession.totalComputeApiEqUsd, 0.04);
    // UI `use_mcp_server` marked `github` used even without api_conversation_history.json -> only `linear` is dead!
    assert.deepEqual(
      flashSession.s03DeadMcpServers?.map((s) => s.serverKey),
      ['linear']
    );
    assert.equal(flashSession.s03ToolSearchDiscountApplied, false);
    // Cost-scaled waste on Gemini Flash stays realistic (< 65%, NOT 100.0%!)
    assert.ok(
      flashSession.wastePercent > 10 && flashSession.wastePercent < 65,
      `Expected proportional Gemini Flash wastePercent (10..65%), got ${flashSession.wastePercent}%`
    );

    // Agent-aware prescriptions for pure Cline scan must NOT recommend Claude-only ENABLE_TOOL_SEARCH=1 or `/compact`
    const playbook = buildQuotaRecoveryPlaybook({ session: flashSession });
    for (const rx of playbook.prescriptions) {
      assert.ok(!rx.action.includes('ENABLE_TOOL_SEARCH'), `Unexpected Claude env var in Cline rx: ${rx.action}`);
      assert.ok(!rx.action.includes('`/compact`'), `Unexpected Claude /compact in Cline rx: ${rx.action}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
