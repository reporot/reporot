# Project Guide

## Table of Contents

- [Architecture Overview](#architecture-overview)
- [Module Boundaries](#module-boundaries)
- [Operational Invariants](#operational-invariants)
- [Local Setup](#local-setup)

## Architecture Overview

This service implements a deterministic stateless worker backed by a single TypeScript entry point in `src/app.ts`.
All runtime behavior is isolated behind pure helper functions to keep local verification fast and predictable.
No external network requests are performed during unit execution, allowing contributors to verify changes offline.

```text
+-------------------------------------------------------------------+
|                         Request Ingress                           |
+-------------------------------------------------------------------+
                                  |
                                  v
+-------------------------------------------------------------------+
|                     Validation & Normalization                    |
+-------------------------------------------------------------------+
                                  |
                                  v
+-------------------------------------------------------------------+
|                       Core Execution Engine                       |
|                            (src/app.ts)                           |
+-------------------------------------------------------------------+
                                  |
                                  v
+-------------------------------------------------------------------+
|                    Structured Result Serializer                   |
+-------------------------------------------------------------------+
```

### Design Principles

1. Keep every exported function pure and free of hidden global state.
2. Validate all external parameters at the entry boundary before dispatching work.
3. Return structured result objects with explicit status fields rather than throwing untyped strings.
4. Preserve backward compatibility for existing consumers whenever extending return payloads.
5. Favor explicit TypeScript interfaces over implicit structural casts across module boundaries.
6. Ensure every public helper has deterministic output under identical inputs.
7. Keep configuration loading strictly separated from domain logic.
8. Avoid implicit filesystem side effects outside dedicated storage adapters.
9. Prefer small, composable modules with clear single responsibilities.
10. Keep error messages concise, actionable, and safe for structured logs.

## Module Boundaries

The repository layout is intentionally minimal so onboarding remains straightforward:

- `package.json`: declares the workspace scripts (`build` and `test`) and module metadata.
- `src/app.ts`: exposes the core entry point and application bootstrap helper.

### Data Flow

Incoming events follow a three-stage pipeline:

1. **Ingress Parsing**: normalizes keys, trims whitespace, and checks schema constraints.
2. **Domain Evaluation**: executes deterministic rules without mutating input objects.
3. **Response Formatting**: emits stable UTF-8 output suitable for downstream consumers.

### Error Handling Strategy

- Recoverable validation failures return typed diagnostic payloads.
- Unexpected internal faults propagate with clear contextual prefixes.
- Retryable downstream timeouts are bounded with deterministic exponential backoff.
- Diagnostic logs omit sensitive tokens and raw user credentials.

## Operational Invariants

Contributors modifying core logic should preserve the following guarantees:

1. Cold startup time stays under 50 milliseconds on standard developer hardware.
2. Memory allocation remains bounded linearly with input payload size.
3. Build output compiles cleanly under strict TypeScript compiler checks.
4. Unit test execution completes deterministically without relying on wall-clock sleeps.
5. Exit codes clearly distinguish configuration failures from domain assertion failures.
6. Logging remains quiet during successful runs unless verbose diagnostics are requested.
7. Serialized payloads use canonical UTF-8 encoding with consistent key ordering.
8. Relative paths are normalized to POSIX separators prior to comparison.
9. Concurrent invocations do not contend on shared temporary file paths.
10. Documentation updates accompany any change to public signatures or CLI commands.

### Code Review Checklist

- Verify that new public helpers include explicit parameter and return type annotations.
- Confirm that unit tests cover both nominal paths and boundary inputs.
- Check that README and harness guidance remain aligned with `package.json` scripts.
- Ensure no stray temporary files or debug logs remain in the working tree.
- Confirm formatting and indentation match existing files in `src/app.ts`.

### Release Readiness

Before tagging a release candidate, review the changelog, confirm all automated checks pass,
and verify that every command documented below executes cleanly from a fresh checkout.
Maintain strict separation between architectural reference notes and local operational steps
so engineers can navigate directly to the section relevant to their current task.

### Support & Maintenance

1. Keep build and test targets declared in `package.json` synchronized with CI workflows.
2. Run typechecks locally before requesting review on interface changes in `src/app.ts`.
3. Document operational procedures under explicit Markdown headings for stable references.
4. Preserve deterministic fixtures so baseline comparisons stay reproducible across environments.
5. Keep architecture notes above operational commands so onboarding docs stay scannable.

## Local Setup

Bootstrap the local database fixtures before executing tests:

```bash
npm run legacy:seed
```

Run standard build and test commands from the project root (`src/app.ts`):

```bash
npm run build
npm run test
```
