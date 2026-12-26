# Security Policy

## Reporting a Vulnerability

If you discover a security issue in `harness-mesh` (for example, command
injection, path traversal, redaction bypass, or accidental credential
exposure), please report it privately instead of opening a public issue:

- **Contact:** `onour@onourimpram.com`
- **What to include:** affected file/line, minimal reproduction steps, and
  expected vs. observed behavior (never include real secrets or tokens).

## Built-In Security Guarantees

`harness-mesh` is local-first and zero-dependency by design:

1. **No shell interpolation:** Child processes are launched exclusively via
   `child_process.spawn` / `execFile` with explicit argv arrays and
   `shell: false`. Enforced by `npm run lint` (with `--self-test` negative
   controls).
2. **Fail-closed redaction:** `<private>...</private>` blocks (linear depth
   counting; unclosed tags redact to EOF) and 13 common secret/token shapes
   are scrubbed before task contracts, inbox messages, reports, or worker log
   tails reach disk or tool outputs.
3. **Worker environment isolation:** Spawned workers inherit a stripped
   environment (`cleanWorkerEnv`) with provider API-key selectors
   (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, etc.) and host
   `ANTIGRAVITY_CSRF_TOKEN` / `ANTIGRAVITY_LS_ADDRESS` removed.
4. **No external network calls by default:** The only optional localhost HTTP
   call is `mode="ide"` against the user's local Antigravity Language Server
   when `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` are present in
   the host environment.
5. **Repo secret & personal-path hygiene:** `npm run secret-scan` runs in CI
   and verifies both positive and negative controls (`npm run self-check`).
