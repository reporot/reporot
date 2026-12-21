# Third-Party Notices & Synthetic Benchmark Attribution

This document provides open-source attribution notices and clean-room fixture declarations for **`reporot`** (`https://reporot.com`).

## Project License

- **Package**: `reporot`
- **License**: MIT License
- **Copyright**: Copyright (c) 2026 Peter (`reporot`)

## Runtime Dependencies

`reporot` has **zero (0) third-party runtime npm dependencies** (`"dependencies": {}` in `package.json`). All CLI execution, session forensics, documentation auditing, SVG rendering, and baseline fingerprinting rely exclusively on the built-in Node.js (`>= 20.11.0`) standard library.

## Build-Time Development Dependencies

The following open-source packages are used strictly during local development, typechecking, and bundling (`devDependencies` in `package.json`) and are not required at runtime:

| Package | License | Purpose |
| :--- | :--- | :--- |
| `typescript` | Apache-2.0 | Static typechecking (`tsc --noEmit`) |
| `tsup` | MIT | ESM bundle generation for the CLI and library entry points |
| `@types/node` | MIT | TypeScript type definitions for Node.js built-in APIs |

Each development dependency retains its original copyright and license terms as distributed on the public npm registry (`https://registry.npmjs.org/`).

## Clean-Room Synthetic Benchmark Fixtures (`benchmark/`)

All benchmark suites, repositories, source files, schema definitions, migration scripts, and Markdown documentation located under `benchmark/cases/` and indexed by `benchmark/manifest.json` are **100% original clean-room synthetic fixtures** authored specifically for `reporot`.

- They are modeled after common polyglot software engineering patterns across TypeScript, Python, Go, Rust, Prisma, OpenAPI, Zod, and SQL.
- They contain no third-party proprietary code, no copied repository artifacts, no personal data, and no real credentials or secrets.
- Every fixture pair (`base/` -> `head/`) is distributed under the repository's MIT License for reproducible verification of recall, precision, zero-false-positive negative controls, and line-number-free baseline ratchet stability.
