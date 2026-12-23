import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { auditRepoDocs } from '../dist/index.js';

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

test('v1.3.0 OSS Benchmark Precision: eliminates monorepo, VitePress/Starlight, bun-file, and safe in-repo skill symlink FPs while catching real rot and rejecting outside/dangling symlinks', async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'reporot-oss-prec-')));
  const repoDir = path.join(root, 'my-sdk');
  const outsideSecret = path.join(root, 'outside-secret.md');
  fs.writeFileSync(outsideSecret, 'TOP SECRET OUTSIDE REPO\n', 'utf8');

  fs.mkdirSync(path.join(repoDir, 'packages', 'core', 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'site'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'docs', 'src', 'content', 'docs', 'guides'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.agents', 'skills', 'commit'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'packages', 'desktop', 'vendor', 'mimalloc'), { recursive: true });

  try {
    const git = initTempGitRepo(repoDir);

    // Root + workspace package.json files
    fs.writeFileSync(
      path.join(repoDir, 'package.json'),
      JSON.stringify({ name: 'my-sdk-root', private: true, workspaces: ['packages/*', 'site'], scripts: { build: 'tsc' } }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, 'packages', 'core', 'package.json'),
      JSON.stringify({ name: '@my-sdk/core', scripts: { 'build-check': 'tsc --noEmit' } }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, 'site', 'package.json'),
      JSON.stringify({ name: '@my-sdk/site', scripts: { 'ensure-stats': 'node stats.js' } }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, 'packages', 'core', 'src', 'index.ts'),
      'export function activeHelper() { return 1; }\nexport function retiredHookName() { return 2; }\n',
      'utf8'
    );

    // Real skill inside .agents/skills/commit/SKILL.md + in-repo directory symlink .claude/skills -> ../.agents/skills
    fs.writeFileSync(
      path.join(repoDir, '.agents', 'skills', 'commit', 'SKILL.md'),
      '# Commit Skill\nRun `pnpm -r build-check` and `pnpm self-update`.\n',
      'utf8'
    );
    fs.symlinkSync('../.agents/skills', path.join(repoDir, '.claude', 'skills'));
    // Outside symlink and dangling symlink MUST still fail existence checks and never be read
    fs.symlinkSync(outsideSecret, path.join(repoDir, '.claude', 'escaped.md'));
    fs.symlinkSync('../nonexistent-target.md', path.join(repoDir, '.claude', 'dangling.md'));

    // Starlight doc file resolved via /my-sdk/guides/quickstart
    fs.writeFileSync(
      path.join(repoDir, 'docs', 'src', 'content', 'docs', 'guides', 'quickstart.mdx'),
      '# Quickstart\nWelcome.\n',
      'utf8'
    );

    // Vendored C library readme with broken link & v2-migration.md mentioning retired symbol (both excluded)
    fs.writeFileSync(
      path.join(repoDir, 'packages', 'desktop', 'vendor', 'mimalloc', 'readme.md'),
      'See [missing](../../test/CMakeLists.txt).\n',
      'utf8'
    );

    // Active AGENTS.md mixing 0-FP real-world patterns + 2 genuine rot items
    fs.writeFileSync(
      path.join(repoDir, 'AGENTS.md'),
      [
        '# Harness',
        '- Verify workspaces with `pnpm -r build-check` and `npm run ensure-stats --workspace site`.',
        '- Start Bun entrypoint directly via `bun run server.ts`.',
        '- Follow `.claude/skills/commit/SKILL.md` (in-repo symlink).',
        '- Cross-branch file link: [`packages/sdk-go/package.json`](https://github.com/example/my-sdk/blob/v4-go/packages/sdk-go/package.json).',
        '- Illustrative range such as `src/client.ts#L10-L40` or placeholder `./your_package/your_file.js`.',
        '- `packages/core` contains its own `src/index.ts`.',
        '- Read [Quickstart](/my-sdk/guides/quickstart).',
        '- Escaped symlink `.claude/escaped.md` and dangling `.claude/dangling.md` MUST be flagged!',
        '- Dead path `src/deleted-evaluator.ts` and dead script `npm run dead:script` MUST be flagged!',
      ].join('\n'),
      'utf8'
    );

    git(['add', '-A']);
    git(['commit', '-m', 'chore: initial']);

    // Delete retiredHookName in commit 2 and document its removal in v2-migration.md + tutorial self-definition
    fs.writeFileSync(
      path.join(repoDir, 'packages', 'core', 'src', 'index.ts'),
      'export function activeHelper() { return 1; }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, 'docs', 'v2-migration.md'),
      '# v2 Migration\n`retiredHookName` is gone in v2.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, 'docs', 'tutorial.md'),
      '# Tutorial\nCreate `src/routes/__root.tsx`:\n```ts\nexport const retiredHookName = () => 42;\n```\n',
      'utf8'
    );
    git(['add', '-A']);
    git(['commit', '-m', 'refactor: retire hook']);

    const report = await auditRepoDocs({ repoPath: repoDir, respectBaseline: false });
    const entities = report.findings.map((f) => `${f.ruleId}:${f.entity}`).sort();

    assert.deepEqual(entities, [
      'D-01:path:.claude/dangling.md',
      'D-01:path:.claude/escaped.md',
      'D-01:path:src/deleted-evaluator.ts',
      'D-01:script:dead:script',
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
