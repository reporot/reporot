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

## Point-in-Time Static Doc-to-Code Drift Snapshot Attribution (`README.md`)

The *Point-in-Time Static Doc-to-Code Drift Snapshot (10 MIT Repos)* summary table and `assets/oss-rot-benchmark.svg` card in `README.md` report factual static-analysis metrics (commit SHA, file path, line number, and rule ID) measured locally against ten publicly available **MIT-licensed** open-source repositories:

- `promptfoo/promptfoo` (`f0e8db3c`) — Copyright (c) Promptfoo (MIT License)
- `sst/opencode` (`0ba8cb07`) — Copyright (c) opencode (MIT License)
- `yamadashy/repomix` (`f1ce6d62`) — Copyright (c) Kazuki Yamada (MIT License)
- `langchain-ai/langgraphjs` (`bb9e12c7`) — Copyright (c) LangChain (MIT License)
- `openai/openai-agents-python` (`14970b20`) — Copyright (c) OpenAI (MIT License)
- `openai/openai-agents-js` (`583cc16e`) — Copyright (c) OpenAI (MIT License)
- `browserbase/stagehand` (`1674d6c6`) — Copyright (c) Browserbase Inc. (MIT License)
- `browser-use/browser-use` (`68dd14f0`) — Copyright (c) Gregor Zunic (MIT License)
- `ryoppippi/ccusage` (`60466515`) — Copyright (c) ryoppippi (MIT License)
- `TanStack/router` (`284823d6`) — Copyright (c) Tanner Linsley (MIT License)

Zero source code or documentation files from these third-party repositories are bundled in or redistributed with `reporot`.
