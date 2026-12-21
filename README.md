# RepoRot

**Stop AI Harness Rot & Stale Repo Contracts.**

Zero-token, zero-dependency local CLI (`Node.js >= 20.11`) for AI coding quota waste forensics and deterministic `AGENTS.md` / `CLAUDE.md` / `.cursor/rules` rot audits — with one-command CI upgrade to `@reporot/pro` PR contract gating.

Website: [https://reporot.com](https://reporot.com) · License Portal: [https://reporot.com/portal](https://reporot.com/portal) · Docs: [ARCHITECTURE.md](./ARCHITECTURE.md)

## Quickstart

```bash
# Full local forensics (Engine 1 Session Waste + Engine 2 Docs Rot + Causal Waste Join)
npx reporot

# $0-token AI Harness & Documentation Rot Audit only (D-01..D-11)
npx reporot docs .

# Session quota forensics (supports Claude Ultra weekly mode & Codex native used_percent)
npx reporot scan --since 30d --plan auto

# Freeze legacy findings into .reporot-baseline.json & scaffold GitHub Actions PR gate
npx reporot init-ci

# Generate a shareable forensics SVG card (with optional strict path redaction)
npx reporot card --redact strict
```

## What RepoRot Detects

### Engine 1 — 2026 Quota & Preventable Waste Forensics (`S-01`..`S-06`)
- **`S-01`**: 5-minute ephemeral cache cliffs (Subagent 5m Cliff, Overage/API 5m Cliff, and Codex Cache Blackhole) with net counterfactual `1h` TTL savings analysis.
- **`S-02`**: Mid-session prefix/tool sequence cache busts (including `CLAUDE.md` mid-session edits).
- **`S-03`**: Unused MCP server schema token tax (with `ENABLE_TOOL_SEARCH` 15% discount awareness and zero credential reads).
- **`S-04`**: Resident context tax separating `alwaysApply: true` full-body `.mdc` rules from `.claude/skills` frontmatter-only metadata.
- **`S-05`**: Giant tool output replay waste (`> 12,000` chars, automatically reset across `/compact` boundaries).
- **`S-06`**: Error spin loops and deep uncompacted session degradation.

### Engine 2 — High-Precision Harness & Docs Rot (`D-01`..`D-11`, Default-ON `Precision >= 92%`)
- **`D-01`**: Dead package scripts and dead file paths (with monorepo ancestor resolution and generated-output path exemptions).
- **`D-02`**: Dual-evidence 200-commit tombstone symbols (`--min-parents=1`, verified 0 surviving codebase occurrences).
- **`D-05`**: Unresolved placeholder markers in active docs.
- **`D-07a` / `D-08a`**: Broken local relative Markdown links and active-to-archive context leaks.
- **`D-09` / `D-10`**: Oversized resident harness files and silent dead `.cursor/rules/*.md` files.
- **`D-11`**: Cross-agent rule contradictions across `CLAUDE.md`, `AGENTS.md`, `.cursor/rules/*.mdc`, and `.github/copilot-instructions.md`.

### Upgrade to `@reporot/pro` PR Gate (`C-01`..`C-04`)
While L1 catches surface existence rot locally, `@reporot/pro` (`uses: reporot/reporot-action@v1`) runs 100% offline on your GitHub Actions runner to block deep incremental contract drift across TypeScript/JS, Python, Go, and Rust:
- **`C-01`**: Breaking public export signature & required-parameter arity changes.
- **`C-02`**: Extinct or renamed environment variables still documented in Markdown.
- **`C-03`**: Removed CLI `--long-flags` and static HTTP routes.
- **`C-04`**: Dropped or renamed Prisma, OpenAPI, Zod, and SQL (`CREATE TABLE` / `ALTER TABLE`) schema fields.

## Development

```bash
npm run typecheck
npm run build
npm run test
```

## License

MIT — see [LICENSE](./LICENSE) and [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).

`npx reporot · reporot.com`
