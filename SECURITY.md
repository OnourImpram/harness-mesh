# Security Policy

## Reporting a Vulnerability

If you discover a security issue in `harness-mesh` (for example, command or
argument injection, path traversal, redaction bypass, SSRF, or accidental
credential exposure), please report it privately instead of opening a public
issue:

- **Contact:** `onour@onourimpram.com`
- **What to include:** affected file/line, minimal reproduction steps, and
  expected vs. observed behavior (never include real secrets or tokens).

## Built-In Security Guarantees

`harness-mesh` is local-first and zero-dependency by design:

1. **No shell interpolation or CLI flag injection:** Child processes are
   launched exclusively via `child_process.spawn` / `execFile` with explicit
   argv arrays and `shell: false` (enforced by `npm run lint`). Identifiers
   passed to CLIs (`model`, `target_session_id`, `serverName`) are validated
   against strict non-leading-dash regex allowlists, working directories are
   verified as real directories, and positional arguments are separated with
   `--` where supported.
2. **Fail-closed, chunk-safe redaction (`O(n)`):** `<private>...</private>`
   blocks are stripped in strict linear time (`indexOf` scanner; zero regex
   backtracking; unclosed tags redact to EOF). Thirteen secret/token classes
   (including prefixed `*_API_KEY`/`*_PASSWORD` env assignments, `github_pat_`,
   and PKCS#8 `ENCRYPTED PRIVATE KEY` blocks) are scrubbed before writing task
   contracts, inbox messages, reports, or errors. Spawned worker stdout/stderr
   pipes pass through a stateful `StringDecoder` + line-buffered stream
   redactor so secrets or `<private>` blocks split across OS chunks cannot
   bypass redaction.
3. **Worker environment isolation:** Spawned workers inherit a stripped
   environment (`cleanWorkerEnv`) with provider API-key selectors
   (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`,
   `CODEX_API_KEY`, `GEMINI_API_KEY`, etc.), git/npm/cloud tokens (`GH_TOKEN`,
   `GITHUB_TOKEN`, `NPM_TOKEN`, `AWS_*`, `GOOGLE_APPLICATION_CREDENTIALS`),
   and all `ANTIGRAVITY_*` host variables removed.
4. **Loopback-only local IDE calls, no redirects:** The only optional HTTP
   calls are loopback requests against the user's local Antigravity Language
   Server when `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` are set
   in the host environment: `discoverLivePeers` (`mesh_roster` / `doctor` ->
   `ListConversations`) and `dispatchViaTransport` (`mode="ide"` ->
   `CreateConversation`). `ANTIGRAVITY_LS_ADDRESS` is strictly validated as
   `127.0.0.1`, `localhost`, or `[::1]` with an explicit numeric port, and
   `fetch` is invoked with `redirect: "error"` to prevent cross-origin CSRF
   header forwarding.
5. **Prototype safety, file locking, and restrictive permissions:** State maps
   (`tasks`, `sessions`, `mcpServers`, CLI flags) use null-prototype objects
   and `Object.hasOwn` lookups with `__proto__`/`constructor`/`prototype`
   rejected. Concurrent state updates use `O_EXCL` file locks and fail closed
   on corrupt JSON rather than wiping stored state. Runtime directories and
   files use `0o700` / `0o600` on POSIX, and atomic writes use `flag: "wx"`
   without loosening existing permissions on `mcp_config.json`.
6. **Bounded framing and logs:** The MCP stdio server caps JSON-RPC lines at
   `4 MiB`, bounds concurrent in-flight requests with `stdin` backpressure,
   catches all per-line errors safely, caps concurrent spawned workers, and
   reads log tails from disk via fixed-size tail seeks.
7. **Supply-chain & secret hygiene:** Zero runtime dependencies, SHA-pinned
   GitHub Actions with `persist-credentials: false`, and `npm run secret-scan`
   + `npm run self-check` negative controls run on every CI matrix job.
