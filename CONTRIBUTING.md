# Contributing to harness-mesh

Thank you for your interest in `harness-mesh`.

## Design Principles

- **Zero runtime dependencies.** Everything runs on Node.js `>=22.0.0` built-in
  ESM modules. Do not add npm dependencies without strong measured necessity.
- **Plain-Markdown contracts, ephemeral runtime.** Keep human-readable task
  contracts separate from volatile inbox/receipt/log state.
- **Every gate proves it can fail.** Any new lint, security, or invariant check
  must ship with both a positive control (clean input passes) and a negative
  control (planted defect is caught).
- **Evidence over speculation.** Report what was actually executed and mark
  untested platforms or paths honestly as `NOT_RUN`.

## Local Development

```bash
git clone https://github.com/OnourImpram/harness-mesh.git
cd harness-mesh

# Run all gates (lint + unit/integration tests + secret scan)
npm run check

# Verify every gate's positive and negative controls
npm run self-check

# Inspect local binary discovery and writable paths
npm run doctor
```

## Pull Request Checklist

1. Keep line endings strictly LF (`\n`).
2. Never introduce `shell: true`, `exec()`, `execSync()`, unguarded `spawn()`,
   or hardcoded user paths.
3. Add or update unit/integration tests in `test/mesh.test.mjs` covering both
   success and failure paths.
4. Confirm `npm run check` and `npm run self-check` exit `0` after your final
   edit.
5. Use Conventional Commits (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).
