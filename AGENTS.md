# RepoRot Architecture & Agent Harness (`ARCHITECTURE.md` / `CLAUDE.md` / `AGENTS.md`)

> Source code takes precedence over prose documentation. Keep `ARCHITECTURE.md`, `CLAUDE.md`, and `AGENTS.md` synchronized as identical regular files (never symlinks) so `npx reporot docs .` self-audits at `0` findings.

## Package Manager & Build Commands

Always use `npm` for local development and builds (`"dependencies"` in `package.json` must remain strictly `{}`).

```bash
npm run typecheck
npm run build
npm run test
npm run benchmark
```

## Module Map

- `src/protocol/index.ts` — Shared `Finding` schema, rule IDs (`S-01..S-06`, `D-01..D-11`, `C-01..C-04`), `.reporot-baseline.json` format, line-number-free quadruple ratchet fingerprint, `SAFE_GIT_FLAGS`, and `sanitizeForOutput()` (Unicode Tag `U+E0000` stripping + `$HOME` & secret redaction).
- `src/protocol/safe-fs.ts` — Atomic `O_NOFOLLOW | O_NONBLOCK` file readers/writers (`readFileNoFollowSync`, `openReadNoFollowAsync`, `writeFileNoFollowSync`, `writeContainedFileNoFollowSync`, `ensureContainedDirNoSymlinkSync`) eliminating symlink TOCTOU races and FIFO hangs.
- `src/engines/session/worktree.ts` — Cross-platform path canonicalizer (Windows `\\?\`, PowerShell, Git Bash, WSL `/mnt/<drive>/`) and zero-subprocess `resolveGitCommonDirFs` worktree resolver.
- `src/engines/session/reader.ts` — 3-stage streaming JSONL reader (`mtime` filter -> 64KB header `cwd` check -> 64KB chunked scanner bypassing full `JSON.parse` on lines `> 262,144` bytes for `O(1)` bounded memory on multi-GB logs).
- `src/engines/session/cline-roo.ts` — Pure-JSON zero-SQLite local task ledger reader for Cline (`saoudrizwan.claude-dev`) and Roo Code (`rooveterinaryinc.roo-cline`) across VS Code / Cursor / Windsurf / VSCodium `globalStorage`.
- `src/engines/session/forensics.ts` — Engine 1 quota and preventable waste rules (`S-01`..`S-06`), multi-agent resident context tax (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, Cursor, Windsurf, Cline, Roo Code, Copilot, Junie), Claude Ultra weekly quota switch, and Codex native `rate_limits.primary.used_percent` tracking.
- `src/engines/docs/scanner.ts` — Safe file discovery (`git ls-files -z` with `SAFE_GIT_FLAGS`), `fs.lstat` + `O_NOFOLLOW` anti-symlink enforcement, `< 1MB` / NUL-byte binary guards, multi-agent rule file classification, and `O(N)` Markdown parser.
- `src/engines/docs/tombstone.ts` — 200-commit `--min-parents=1` tombstone symbol index with shallow-clone safeguard.
- `src/engines/docs/rules.ts` — High-precision Default-ON rules (`D-01`, `D-02`, `D-05`, `D-07a`, `D-08a`, `D-09`, `D-10`, `D-11`), including Windsurf 12k-char truncation, Roo Code shadowing, Cline empty-path, and Copilot `.instructions.md` traps.
- `src/engines/join.ts` — `Causal Waste Join` intersecting failed session tool calls (`is_error === true`) with active doc rot findings across Claude Code, Codex, Cline, and Roo Code.
- `src/engines/prescriptions.ts` — Ranked `Actionable Quota Recovery Playbook` generator and 3-line read-only Pro Contract Bleeding Preview.
- `src/card/svg.ts` — `escapeXml()` + `sanitizeForOutput()` anti-XSS shareable forensics SVG card generator (`npx reporot · reporot.com`).
- `src/fix/index.ts` — Non-destructive patch preview (`--dry-run`), backed-up remediation (`--apply`), and random-nonce prompt-injection-hardened `reporot-fixes/REPAIR_PROMPT.md` generator.
- `src/init-ci.ts` — Generates `.github/workflows/reporot.yml` and freezes `.reporot-baseline.json` with strict `O_NOFOLLOW` containment.
- `src/cli.ts` — Zero-dependency ESM CLI entry point.

## Security Invariants

1. Zero runtime third-party npm dependencies (`dependencies: {}`) and zero network imports (`http`/`https`/`net`/`dns`/`fetch`).
2. All `git` invocations must use `execFile("git", [...SAFE_GIT_FLAGS, ...], { timeout: 8000 })` — never shell interpolation, always disabling `core.fsmonitor`, `core.hooksPath`, `diff.external`, and external protocols.
3. File scanners and output writers must reject every symbolic link via `fs.lstat` + `O_NOFOLLOW | O_NONBLOCK` and verify `realpath` containment inside the repository root.
4. `.mcp.json` inspection whitelists server keys and package identifiers only, never reading `env` or `headers`; all human/LLM-facing outputs strip `U+E0000` Unicode Tags and redact `$HOME` paths & API secrets.
