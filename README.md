# RepoRot

**Find where Claude Code & Codex burn your quota — and where `CLAUDE.md`, `AGENTS.md`, and `.cursor/rules` lie to your agents.**

[![npm version](https://img.shields.io/npm/v/reporot.svg)](https://www.npmjs.com/package/reporot)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)
[![Runtime Dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](./package.json)
[![Execution: 100% Offline](https://img.shields.io/badge/network_egress-0_bytes-blue.svg)](./ARCHITECTURE.md)

Recent empirical audits show bloated `AGENTS.md` / `CLAUDE.md` files increase agent token costs by **>20%** ([arXiv:2602.11988](https://arxiv.org/abs/2602.11988)) and **10–84%** of symbol references in repo AI configs are stale. Unlike pure token odometers (`ccusage`, `tokscale`, `codeburn`), **RepoRot** joins your local session waste ledgers directly against `git` history and repo docs — with zero runtime dependencies (`"dependencies": {}`), zero LLM calls, and zero network egress.

<p align="center">
  <img src="./assets/reporot-card.svg" alt="RepoRot Local Forensics Card Preview" width="760">
</p>

## 30-Second Workflow

```bash
# 1. Full local audit: Engine 1 Session Waste + Engine 2 Docs Rot + Causal Waste Join
npx reporot

# 2. Preview & apply safe deterministic fixes (git-mv renamed paths + .cursor/rules/*.md -> .mdc)
npx reporot fix . --dry-run
npx reporot fix . --apply

# 3. Export a SHA-256 redacted SVG forensics card to share
npx reporot card --redact strict

# 4. Freeze remaining legacy findings into .reporot-baseline.json & scaffold GitHub Actions
npx reporot init-ci
```

### Subcommands & Runtime Notes

```bash
npx reporot [path]                                  # Full Pass 1 + Pass 2 + Causal Join
npx reporot scan [--agent claude,codex] [--since 30d] [--plan auto|pro|max|max5x|max20x|ultra|api]
npx reporot docs [path] [--strict] [--ci] [--json]  # $0-token static doc & rule audit (exit 1 on high+)
npx reporot diff [base=origin/main]                 # Count doc-referenced symbols touched in branch
npx reporot all  [path] [--ci] [--fail-on high|critical] [--json]
```

- **Requirements**: `Node.js >= 20.11` (`Node.js >= 22.15` unlocks built-in `node:zlib` streaming for `.jsonl.zst` archives in `~/.codex/archived_sessions`). Custom log paths: `CLAUDE_CONFIG_DIR` / `CODEX_HOME`.

## What RepoRot Catches Locally (MIT · Free)

### Engine 1 — Local Session Quota & Preventable Waste Forensics (`S-01`..`S-06`)
Streams `~/.claude/projects/**/*.jsonl` and `~/.codex/{sessions,archived_sessions}`, merging sibling `git worktree` checkouts via pure-`fs` `.git/commondir` resolution:
- **`S-01` 5-Minute Ephemeral Cache Cliffs & Codex Cache Blackholes**: Pinpoints >5m idle gaps forcing `1.25x` prefix rewrites and computes net counterfactual `1h` TTL savings (accounting for `2.0x` 1h write cost).
- **`S-02` Mid-Session Prefix Busts**: Detects mid-session `CLAUDE.md` / `AGENTS.md` edits and tool-list mutations that invalidate active prompt caches.
- **`S-03` Upfront MCP Schema Tax**: Flags configured `.mcp.json` servers with 0 calls across sessions (physically skips `env`/`headers` secrets; accounts for `ENABLE_TOOL_SEARCH`).
- **`S-04` Always-On Context Tax**: Separates resident root rules & `alwaysApply: true` `.mdc` full bodies from on-demand `.claude/skills` frontmatter.
- **`S-05` Giant Tool Output Replays**: Measures `>12,000`-char `git diff` / test outputs re-billed across turns until `/compact`.
- **`S-06` Error Spin Loops**: Consecutive failed tool retries and deep uncompacted session drag.

### Engine 2 — Deterministic Rules & Docs Rot (`D-01`..`D-11`) + Causal Waste Join
- **`D-01` / `D-02`**: Dead `package.json` scripts, moved/deleted file paths (monorepo-aware), and symbols deleted in the last 200 non-merge commits (`--min-parents=1`) with 0 surviving code references.
- **`D-05` / `D-07a` / `D-08a`**: Unresolved `TODO`/`TBD` markers, broken relative links, and active-to-archive context leaks.
- **`D-09` / `D-10`**: Oversized resident rulebooks and `.cursor/rules/*.md` files silently ignored by Cursor (which requires `.mdc`).
- **`D-11`**: Cross-agent contradictions (`CLAUDE.md` mandating `pnpm` while `.cursor/rules/*.mdc` mandates `yarn`).
- **Causal Waste Join**: Intersects Engine 2 stale doc items with `is_error: true` tool calls in Engine 1 logs to prove exact quota burned by specific rotting instructions.

## Free Local L1 vs. `@reporot/pro` PR Contract Gate

Local L1 checks whether files and scripts **exist**. In team repos, instructions rot even while files still exist — a PR adds a required parameter, renames an env var, or runs `ALTER TABLE DROP COLUMN` while `CLAUDE.md` / `AGENTS.md` still teaches the old contract.

| Capability | L1 `npx reporot` (MIT · `$0`) | L2 `@reporot/pro` (`reporot/reporot-action@v1`) |
|---|---|---|
| Local Claude/Codex waste forensics (`S-01..S-06`) & SVG card | Included | Included |
| Dead paths/scripts, 200-commit deleted symbols, `.mdc` & rule conflicts (`D-01..D-11`) | Included (`--ci` CLI exit code) | Included + line-independent baseline ratchet |
| **`C-01`** Breaking public export parameter/arity drift (TS/JS, Python, Go, Rust) | — | **Blocks on PR (`<80ms`, 0 LLM tokens)** |
| **`C-02`** Removed/renamed `SCREAMING_SNAKE_CASE` env vars still in docs | — | **Blocks on PR** |
| **`C-03`** Removed CLI `--long-flags` & static HTTP routes | — | **Blocks on PR** |
| **`C-04`** Dropped Prisma, OpenAPI, Zod & SQL (`CREATE`/`ALTER TABLE`) fields | — | **Blocks on PR** |
| PR experience & data privacy | Raw terminal log · 100% local | **0 comments when clean; 1 Sticky PR Comment on drift · 0 code egress (offline Ed25519)** |
| Pricing | **Free & Open Source (MIT)** | **One-time perpetual license: $79 Indie / $149 Team** (**$49 / $92** first 50 w/ `EARLYBIRD` at [reporot.com](https://reporot.com)) |

## Development & License

```bash
npm run typecheck && npm run build && npm run test
```

MIT — see [LICENSE](./LICENSE), [ARCHITECTURE.md](./ARCHITECTURE.md), and [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
