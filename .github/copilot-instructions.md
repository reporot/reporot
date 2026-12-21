# GitHub Copilot Instructions for RepoRot

Always use `npm` for builds and tests (`"dependencies"` in `package.json` must remain `{}`).

- Typecheck: `npm run typecheck`
- Build: `npm run build`
- Unit tests: `npm run test`
- Golden benchmark: `npm run benchmark`

See [ARCHITECTURE.md](../ARCHITECTURE.md) for the authoritative module map and security invariants.
