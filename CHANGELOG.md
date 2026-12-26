# Changelog

All notable changes to `harness-mesh` are documented in this file.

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
  `inbox`, `spawn` (`claude -p`/`--bg`, `codex exec`, `agy stream-json`),
  `queue` (`codex queue --thread --resume`), and `ide` (Antigravity
  `ConversationService/CreateConversation`).
- Zero-token OS event wait (`mesh_wait` via `fs.watch`) so orchestrators never
  poll an LLM to check worker completion.
- Maker != Checker self-approval warning on `reviewer` tasks.
- Fail-closed privacy redaction (`<private>` depth counting + 13 secret token
  classes) and stripped worker environments (`cleanWorkerEnv`).
- `harness-mesh init` (dry-run by default; atomic Antigravity merge and
  official `claude mcp add` / `codex mcp add` commands with `--apply`) and
  `harness-mesh doctor`.
- Deterministic `scripts/lint.mjs` and `scripts/secret-scan.mjs` gates with
  `--self-test` positive and negative controls, comprehensive `node --test`
  suite, and cross-platform GitHub Actions CI matrix.
