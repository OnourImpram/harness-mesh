# Changelog

All notable changes to `harness-mesh` are documented in this file.

## [0.1.1]

### Security

- **CLI flag injection prevention:** Added strict non-leading-dash validation
  for `model`, `target_session_id`, `from_session_id`, and `serverName`,
  explicit `--` separators before positional arguments in `claude` and `codex`
  invocations, and real-directory validation for `cwd`.
- **Prototype pollution & state integrity:** Switched `tasks`, `sessions`,
  `mcpServers`, and CLI flag maps to null-prototype objects with `Object.hasOwn`
  checks, strict `task_id` / `session_id` format validation, `O_EXCL` file
  locking for concurrent updates, and fail-closed `readJsonState` (only falls
  back on `ENOENT`; retries transient `EPERM`/`EBUSY`; refuses to wipe state on
  corrupt JSON).
- **Stateful streaming redaction & `O(n)` `<private>` scanner:** Replaced
  per-chunk stdout/stderr regex scrubbing with a `StringDecoder`-backed
  stateful `createStreamRedactor` that catches secrets, PEM blocks, and
  `<private>` spans split across OS pipe chunks; rewrote `stripPrivateTags` as
  an `indexOf` linear scanner eliminating quadratic backtracking.
- **Expanded redaction & worker env isolation:** Added prefixed secret env
  matching (`DB_PASSWORD=`, `MY_API_KEY=`), `github_pat_` tokens, PKCS#8
  `ENCRYPTED PRIVATE KEY`, `reported_by` allowlist validation, single-line
  Markdown escaping, and broader `cleanWorkerEnv` stripping (`CODEX_API_KEY`,
  `CLAUDE_CODE_OAUTH_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`, `NPM_TOKEN`,
  `AWS_*`, `GOOGLE_APPLICATION_CREDENTIALS`, and all `ANTIGRAVITY_*` vars).
- **Loopback SSRF & redirect protection:** Restricted `ANTIGRAVITY_LS_ADDRESS`
  strictly to `127.0.0.1`, `localhost`, or `[::1]` with numeric port and added
  `redirect: "error"` to both Antigravity `fetch` calls.
- **POSIX permissions & bounded framing:** Enforced `0o700`/`0o600` runtime
  permissions, `O_EXCL` atomic temp files without loosening `mcp_config.json`
  mode, random `wx` doctor probe, `4 MiB` MCP stdio frame limit with
  backpressure, bounded worker output tails, active spawn cap, and fixed-size
  log tail reads.
- **CI & quoting hardening:** Pinned GitHub Actions (`checkout`, `setup-node`)
  to commit SHAs with `persist-credentials: false` and `timeout-minutes: 15`,
  and hardened shell quoting in `init` printable commands.

### Added

- Official MCP Registry manifest (`server.json`, schema `2025-12-11`),
  `package.json` `mcpName`, Glama manifest (`glama.json`), GitHub issue/PR
  templates, and `assets/social-preview.svg`.

## [0.1.0]

### Added

- Zero-dependency Node.js (`>=22`) MCP JSON-RPC 2.0 stdio server (`2025-06-18`)
  and matching CLI (`bin/harness-mesh.mjs`) with 7 orchestration tools:
  `mesh_register`, `mesh_roster`, `mesh_dispatch`, `mesh_inbox`, `mesh_report`,
  `mesh_status`, and `mesh_wait`.
- Plain-Markdown Task Contracts (`type: task-handoff`, YAML frontmatter,
  Binding Boundaries, appended reports) separated from OS-native runtime state
  (inbox, receipts JSONL, redacted worker logs, and event signals).
- Four dispatch transports across Claude Code, Codex, and Antigravity:
  `inbox`, `spawn`, `queue`, and `ide`.
- Zero-token OS event wait (`mesh_wait` via `fs.watch`), Maker != Checker
  self-approval guard, `harness-mesh init`, `harness-mesh doctor`, and
  deterministic `lint` / `secret-scan` gates with `--self-test` controls.
