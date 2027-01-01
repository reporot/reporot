# RepoRot

**Find where Claude Code, Codex, Cline & Roo Code burn your quota — and where `CLAUDE.md`, `AGENTS.md`, and `.cursor/rules` lie to your agents.**

[![npm version](https://img.shields.io/npm/v/reporot.svg)](https://www.npmjs.com/package/reporot)
[![GitHub Marketplace](https://img.shields.io/badge/Marketplace-reporot--action-orange.svg?logo=github)](https://github.com/marketplace/actions/reporot-contract-harness-gate)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)
[![Runtime Dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](./package.json)
[![Execution: 100% Offline](https://img.shields.io/badge/network_egress-0_bytes-blue.svg)](./ARCHITECTURE.md)

Recent empirical audits show bloated `AGENTS.md` / `CLAUDE.md` files increase agent token costs by **>20%** ([arXiv:2602.11988](https://arxiv.org/abs/2602.11988)) and **10–84%** of symbol references in repo AI configs are stale. Unlike pure token odometers (`ccusage`, `tokscale`, `codeburn`), **RepoRot** joins your local session waste ledgers directly against `git` history and repo docs — with zero runtime dependencies (`"dependencies": {}`), zero LLM calls, and zero network egress.

<p align="center">
  <img src="./assets/reporot-card.svg" alt="RepoRot Local Forensics Card Preview" width="760">
</p>

## 30-Second Workflow

```bash
# 1. Full local audit: Engine 1 Session Waste + Engine 2 Docs Rot + Recovery Playbook
npx reporot

# 2. Auto-fix safe renames (.cursor/rules/*.md -> .mdc, git mv) & emit reporot-fixes/REPAIR_PROMPT.md
npx reporot fix . --dry-run
npx reporot fix . --apply

# 3. Export a SHA-256 redacted SVG forensics card to share
npx reporot card --redact strict

# 4. Freeze remaining legacy findings into .reporot-baseline.json & scaffold GitHub Actions
npx reporot init-ci
```

### Subcommands & Runtime Notes

```bash
npx reporot [path]                                            # Engine 1 + Engine 2 + Causal Join + Playbook
npx reporot scan [--agent claude,codex,cline,roo] [--since 30d] [--plan auto|pro|max|max5x|max20x|ultra|api]
npx reporot docs [path] [--strict] [--ci] [--json]            # $0-token static doc & rule audit (exit 1 on high+)
npx reporot diff [base=origin/main]                           # Count doc-referenced symbols touched in branch
npx reporot all  [path] [--ci] [--fail-on high|critical] [--json]
```

- **Requirements**: `Node.js >= 20.11` (`Node.js >= 22.15` unlocks built-in `node:zlib` streaming for `.jsonl.zst` archives in `~/.codex/archived_sessions`). Custom log paths: `CLAUDE_CONFIG_DIR` / `CODEX_HOME`.

## Zero-Egress CI Template (`step-security/harden-runner@v2`)

Both the MIT CLI and `@reporot/pro` (**Source-Available unminified JS**, zero obfuscation, zero `eval`, zero WASM, `<120KB` `.tgz`, offline Ed25519 verification) run 100% offline inside egress-blocked CI runners:

```yaml
jobs:
  reporot:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: step-security/harden-runner@v2
        with:
          egress-policy: block
          # Zero api.reporot.com or LLM egress; api.github.com:443 posts Sticky PR comment
          # (for cloud download without ./vendor, also allow api.reporot.com:443)
          allowed-endpoints: >
            github.com:443
            api.github.com:443
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: reporot/reporot-action@v1
        with:
          license-token: ${{ secrets.REPOROT_LICENSE_TOKEN }}
          tarball-path: ./vendor/reporot-pro-1.0.2.tgz # private repos only
```

## Point-in-Time Static Doc-to-Code Drift Snapshot (10 MIT Repos)

Beyond our 28-case synthetic golden suite (`Precision = 100%`, `Negative_FP = 0`), we ran a **point-in-time static doc-to-code drift snapshot** (captured `2026-12-23 UTC`) across **10 high-velocity MIT-licensed AI Agent & DevTools repositories** (`3,003` Markdown & AI harness files total) 100% offline in **13.6 seconds** (`0` LLM tokens, `0` network bytes). **10 out of 10** snapshots carried active documentation or AI harness drift verified against on-disk files and `git` history at the pinned commit SHAs below *(independent factual measurement — RepoRot is not affiliated with, endorsed by, or sponsored by any listed project; see [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md))*:

<p align="center">
  <img src="./assets/oss-rot-benchmark.svg" alt="Point-in-Time Static Doc-to-Code Drift Snapshot Across 10 High-Velocity MIT AI Repos" width="760">
</p>

| MIT Repository & Verified Commit | File & Line Flagged | Rule | Verified Ground-Truth Drift (Disk & `git` History) |
|---|---|---|---|
| [**`promptfoo/promptfoo`** @ `f0e8db3c`](https://github.com/promptfoo/promptfoo/blob/f0e8db3c64ac136f1aef3ac3c6d70a8d0d240eb8/src/matchers/AGENTS.md#L3) | [`src/matchers/AGENTS.md:3`](https://github.com/promptfoo/promptfoo/blob/f0e8db3c64ac136f1aef3ac3c6d70a8d0d240eb8/src/matchers/AGENTS.md#L3) | `D-01` · `D-09` | Directs coding agents to `src/evaluator.ts`, which was split into `src/evaluator/index.ts` (`ENOENT` on turn 1); `src/redteam/AGENTS.md:70` also points to lowercase `skill.md` instead of `SKILL.md` (breaking Linux CI; both fixed upstream in [`#13653`](https://github.com/promptfoo/promptfoo/pull/13653)), alongside a `21.9 KB` (`416`-line) resident root `AGENTS.md`. <!-- reporot-ignore --> |
| [**`sst/opencode`** @ `0ba8cb07`](https://github.com/sst/opencode/blob/0ba8cb07adf79ac1efe4325ba65aa33279d6b28e/packages/desktop/ARCHITECTURE.md#L166) | [`packages/desktop/ARCHITECTURE.md:166`](https://github.com/sst/opencode/blob/0ba8cb07adf79ac1efe4325ba65aa33279d6b28e/packages/desktop/ARCHITECTURE.md#L166) | `D-01` · `D-09` | Referenced by `20.9 KB` `packages/desktop/AGENTS.md` and `20.7 KB` root `AGENTS.md`; instructs agents building dialogs to edit `apps/desktop/src/dialogs/connect.rs`, which Rust refactored into `dialogs/connect/mod.rs` (+ 13 submodules). <!-- reporot-ignore --> |
| [**`yamadashy/repomix`** @ `f1ce6d62`](https://github.com/yamadashy/repomix/blob/f1ce6d620a39a2ebb32da9f0e325afeb96e05e2f/scripts/memory/README.md#L16-L26) | [`scripts/memory/README.md:16`](https://github.com/yamadashy/repomix/blob/f1ce6d620a39a2ebb32da9f0e325afeb96e05e2f/scripts/memory/README.md#L16-L26) · [`website/README.md:30`](https://github.com/yamadashy/repomix/blob/f1ce6d620a39a2ebb32da9f0e325afeb96e05e2f/website/README.md#L30) | `D-01` | Teaches `npm run leak:quick` / `leak:watch` / `leak:analyze` (renamed in `scripts/memory/package.json` to `test` / `test:continuous` / `test:full`) and `npm run website:build` (absent from every `package.json`), plus dead `.agents/skills` reference `src/core/file/encoding.ts`. <!-- reporot-ignore --> |
| [**`langchain-ai/langgraphjs`** @ `bb9e12c7`](https://github.com/langchain-ai/langgraphjs/blob/bb9e12c706d215198d4d77c400da400bc737f8e7/CONTRIBUTING.md#L368) | [`CONTRIBUTING.md:368`](https://github.com/langchain-ai/langgraphjs/blob/bb9e12c706d215198d4d77c400da400bc737f8e7/CONTRIBUTING.md#L368) · [`internal/build/README.md:54`](https://github.com/langchain-ai/langgraphjs/blob/bb9e12c706d215198d4d77c400da400bc737f8e7/internal/build/README.md#L54) | `D-01` · `D-07a` | Architecture guide still points to root `src/pregel/index.ts` after monorepo extraction to `libs/langgraph-core/src/pregel/index.ts`; `internal/build/README.md` runs removed `pnpm build:new` 11 times, and `docs/` retains 200+ links to deleted `.ipynb` notebooks. <!-- reporot-ignore --> |
| [**`openai/openai-agents-python`** @ `14970b20`](https://github.com/openai/openai-agents-python/blob/14970b205abd4c1871aa3cee77fc1fe2c87293a9/AGENTS.md) | [`AGENTS.md:1`](https://github.com/openai/openai-agents-python/blob/14970b205abd4c1871aa3cee77fc1fe2c87293a9/AGENTS.md) · [`docs/ja/sandbox/guide.md:13`](https://github.com/openai/openai-agents-python/blob/14970b205abd4c1871aa3cee77fc1fe2c87293a9/docs/ja/sandbox/guide.md#L13) | `D-09` · `D-07a` | `18.5 KB` always-resident `AGENTS.md` without a code-first precedence guardrail, plus 15 broken relative links across `docs/{ja,ko,zh}/{a2a,sandbox}/` (`../assets/images/harness_with_compute.png` and `../ref/extensions/a2a/*.md` off by one directory level). <!-- reporot-ignore --> |

<details>
<summary><strong>View remaining 5 MIT repositories in the 10-repo corpus &amp; 1-command reproduction</strong></summary>

- [**`browserbase/stagehand`** @ `1674d6c6`](https://github.com/browserbase/stagehand/blob/1674d6c61a8fff789d112a503814150012a1437f/packages/examples/cookbooks/ai-sdk-research-agent/README.md#L14) (`93` docs, `0.83s`): `D-01` in `packages/examples/cookbooks/ai-sdk-research-agent/README.md:14` — instructs editing `src/index.ts`, which moved into `typescript/src/index.ts`. <!-- reporot-ignore -->
- [**`openai/openai-agents-js`** @ `583cc16e`](https://github.com/openai/openai-agents-js/blob/583cc16ef18a8e13f05d0d8e1528c7193f0bbada/AGENTS.md) (`127` docs, `0.77s`): `D-09` `25.6 KB` always-resident root `AGENTS.md` + `D-01` monorepo path references in `CONTRIBUTING.md:105`. <!-- reporot-ignore -->
- [**`browser-use/browser-use`** @ `68dd14f0`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/.github/CONTRIBUTING.md#L8) (`30` docs, `0.42s`): `D-07a` in `.github/CONTRIBUTING.md:8` — broken contributor link to deleted `../examples/integrations/README.md`. <!-- reporot-ignore -->
- [**`ryoppippi/ccusage`** @ `60466515`](https://github.com/ryoppippi/ccusage/blob/604665151c24143c16f0905899d3428fd97ddd6a/rust/adapters/README.md#L32) (`121` docs, `0.42s`): `D-01` in `rust/adapters/README.md:32` (`src/README.md` only exists inside child `<agent>/src/README.md` crates). <!-- reporot-ignore -->
- [**`TanStack/router`** @ `284823d6`](https://github.com/TanStack/router/blob/284823d65a419a86b49c8ed8b380c7e91be07c9b/packages/router-plugin/ARCHITECTURE-CODE-SPLITTING.md#L989-L991) (`552` docs, `4.00s`): `D-01` in `packages/router-plugin/ARCHITECTURE-CODE-SPLITTING.md:989,991` (dead `path-ids.ts` & `route-hmr-statement.ts`) and 8 `examples/*/README.md` files referencing dead `docs/config.json` (split into `docs/{router,start}/config.json`). <!-- reporot-ignore -->

Reproduce any row locally in `<1.5s` with 0 network calls after cloning:

```bash
git clone --depth=250 https://github.com/promptfoo/promptfoo.git /tmp/promptfoo
git -C /tmp/promptfoo checkout f0e8db3c
npx reporot docs /tmp/promptfoo
```

</details>

## What RepoRot Catches Locally (MIT · Free)

### Engine 1 — Local Session Quota & Preventable Waste Forensics (`S-01`..`S-06`)
Streams `~/.claude/projects/**/*.jsonl`, `~/.codex/{sessions,archived_sessions}`, and local **Cline** / **Roo Code** JSON task ledgers across VS Code, Cursor, Windsurf, and VSCodium `globalStorage`, merging sibling `git worktree` checkouts via pure-`fs` `.git/commondir` resolution:
- **`S-01` 5-Minute Ephemeral Cache Cliffs & Codex Cache Blackholes**: Pinpoints >5m idle gaps forcing `1.25x` prefix rewrites and computes net counterfactual `1h` TTL savings (deducting `2.0x` 1h write cost).
- **`S-02` Mid-Session Prefix Busts**: Detects mid-session `CLAUDE.md` / `AGENTS.md` edits and tool-list mutations that invalidate active prompt caches.
- **`S-03` Upfront MCP Schema Tax**: Flags configured `.mcp.json` servers with 0 calls across sessions (physically skips `env`/`headers` secrets; accounts for `ENABLE_TOOL_SEARCH`).
- **`S-04` Always-On Context Tax**: Measures resident token tax across `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, Cursor (`alwaysApply: true` `.mdc`), Windsurf (`always_on`), Cline, Roo Code, Copilot, and Junie rules while separating on-demand skills.
- **`S-05` Giant Tool Output Replays**: Measures `>12,000`-char `git diff` / test outputs re-billed across turns until `/compact`.
- **`S-06` Error Spin Loops**: Consecutive failed tool retries and deep uncompacted session drag.

### Engine 2 — Deterministic Rules & Docs Rot (`D-01`..`D-11`), Causal Join & Recovery Playbook
- **`D-01` / `D-02`**: Dead `package.json` scripts, moved/deleted file paths (monorepo-aware), and symbols deleted in the last 200 non-merge commits (`--min-parents=1`) with 0 surviving code references.
- **`D-05` / `D-07a` / `D-08a`**: Unresolved `TODO`/`TBD` markers, broken relative links, and active-to-archive context leaks.
- **`D-09` / `D-10`**: Oversized resident rulebooks, `.cursor/rules/*.md` silent ignores (Cursor requires `.mdc`), Windsurf `>12,000`-char per-file silent truncation & broken `trigger` frontmatter, Cline empty `paths: []`, Roo Code `.roorules` directory shadowing, and Copilot missing `.instructions.md` / `applyTo`.
- **`D-11`**: Cross-agent contradictions (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursor/rules`, `.windsurf`, `.clinerules`, `.roo`, `.github/copilot-instructions.md`, `.junie`) fighting over package managers, test runners, or API directories.
- **Causal Waste Join & Recovery Playbook**: Intersects Engine 2 stale doc items with failed tool calls in Engine 1 logs, prints a dollar-ranked **Actionable Quota Recovery Playbook**, and generates a prompt-injection-hardened `reporot-fixes/REPAIR_PROMPT.md` via `npx reporot fix`.

## Free Local L1 (MIT) vs. `@reporot/pro` (Source-Available Auditable JS)

Local L1 checks whether files and scripts **exist**. In team repos, instructions drift even while files still exist — a PR adds a required parameter, renames an env var, or runs `ALTER TABLE DROP COLUMN` while `CLAUDE.md` / `AGENTS.md` still teaches the old contract.

`@reporot/pro` is delivered as **Source-Available unminified JavaScript** (zero obfuscation, zero `eval`, zero WASM, `<120KB` `.tgz`) so enterprise AppSec teams can inspect every line directly and enforce the [`step-security/harden-runner@v2`](#zero-egress-ci-template-step-securityharden-runnerv2) (`egress-policy: block`) template above.

| Capability | L1 `npx reporot` (MIT · `$0`) | L2 `@reporot/pro` (Source-Available · [`reporot/reporot-action@v1`](https://github.com/marketplace/actions/reporot-contract-harness-gate)) |
|---|---|---|
| Local Claude/Codex/Cline/Roo waste forensics (`S-01..S-06`) & SVG card | Included | Included |
| Dead paths/scripts, 200-commit deleted symbols, `.mdc` & rule conflicts (`D-01..D-11`) | Included (`--ci` CLI exit code) | Included + line-independent baseline ratchet |
| **`C-01`** Breaking public export parameter/arity drift (TS/JS, Python, Go, Rust) | Read-only surface count only | **Blocks on PR (`<80ms`, 0 LLM tokens)** |
| **`C-02`** Removed/renamed `SCREAMING_SNAKE_CASE` env vars still in docs | Read-only surface count only | **Blocks on PR** |
| **`C-03`** Removed CLI `--long-flags` & static HTTP routes | Read-only surface count only | **Blocks on PR** |
| **`C-04`** Dropped Prisma, OpenAPI, Zod & SQL (`CREATE`/`ALTER TABLE`) fields | Read-only surface count only | **Blocks on PR** |
| Delivery, auditability & data privacy | Raw terminal log · 100% local | **Source-Available unminified JS · 0 comments when clean; 1 Sticky PR Comment on drift · `harden-runner` air-gap ready (Ed25519 offline)** |
| Pricing | **Free & Open Source (MIT)** | **One-time perpetual license (`$0/seat`, tax included): `$92` Team Org** (~~`$149`~~, unlimited seats & repos) / **`$49` Indie** (~~`$79`~~) — 38% OFF Early Bird applied directly, no code needed at [reporot.com](https://reporot.com/#pricing) or [Creem Store](https://www.creem.io/stores/reporot) (vs. `$2,880–$8,640/yr` per-seat PR bots) |

## Development & License

```bash
npm run typecheck && npm run build && npm run test
```

MIT — see [LICENSE](./LICENSE), [ARCHITECTURE.md](./ARCHITECTURE.md), and [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
