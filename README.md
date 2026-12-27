# harness-mesh

[![CI](https://github.com/OnourImpram/harness-mesh/actions/workflows/check.yml/badge.svg)](https://github.com/OnourImpram/harness-mesh/actions/workflows/check.yml)
[![npm](https://img.shields.io/npm/v/harness-mesh.svg)](https://www.npmjs.com/package/harness-mesh)
[![Glama MCP](https://glama.ai/mcp/servers/OnourImpram/harness-mesh/badge)](https://glama.ai/mcp/servers/OnourImpram/harness-mesh)
[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.0.0-339933.svg)](package.json)
[![Dependencies](https://img.shields.io/badge/runtime%20deps-0-brightgreen.svg)](package.json)
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-onourimpram-harness-mesh-3357a955/badge.svg)](https://www.tensorblock.co/mcp/servers/github-onourimpram-harness-mesh-3357a955)


Local-first, zero-dependency MCP mesh that lets **Claude Code**, **Codex**, and **Antigravity** discover live peer sessions, dispatch plain-Markdown task contracts, wait at zero token cost via OS file watches, and enforce Maker != Checker review hygiene.

Talk to **one** executive harness; let all three coding tools execute, cross-check, and report back on the same local machine.

![harness-mesh architecture](assets/social-preview.svg)

## Why This Exists

Running Claude Code, Codex, and Antigravity side-by-side usually degrades into manual copy-pasting between terminals or fragile LLM polling loops that burn quota doing nothing.

| Approach | Token Cost While Waiting | Cross-Tool (Claude + Codex + Antigravity) | Independent Review Audit | Dependencies / Cloud |
| :--- | :--- | :--- | :--- | :--- |
| Manual copy-paste between terminals | Zero | Manual | Ad-hoc | None |
| Cron / LLM polling loop | High (burns quota on idle checks) | Fragile | None | Custom scripts |
| Cloud multi-agent orchestrators | Medium-High | Vendor-locked | Varies | Heavy SDKs + remote state |
| **`harness-mesh`** | **Zero (`fs.watch` OS signal)** | **Native (`inbox` / `spawn` / `queue` / `ide`)** | **Built-in Maker != Checker + `receipts.jsonl`** | **0 runtime deps · 100% local** |

`harness-mesh` gives all three tools one tiny, zero-dependency MCP stdio bus (`2025-06-18`) backed by two clean local layers:

1. **Human-readable Task Contracts (Markdown + YAML frontmatter)** — stored in `HARNESS_MESH_TASKS_DIR` (defaults to `<cwd>/.harness-mesh/tasks`, or point it at your Obsidian / [mneme](https://github.com/OnourImpram/mneme) vault).
2. **Volatile Runtime State (OS app-data/state dir)** — inbox queues, append-only `receipts.jsonl`, redacted worker logs, and OS `fs.watch` event signals live cleanly outside your repo or knowledge vault.

```text
  Operator talks to ONE executive session (Claude Code, Codex, or Antigravity)
                              |
                              v
                 +-------------------------+
                 |   harness-mesh (MCP)    |  JSON-RPC 2.0 over stdio
                 |  Zero runtime deps      |  Node.js >= 22 ESM
                 +------------+------------+
                              |
       +----------------------+----------------------+
       |                      |                      |
       v                      v                      v
  Markdown Task        OS Runtime State       Native Transports
  Contracts (.md)      (AppData / XDG)        - inbox  (zero-token mailbox)
  - YAML frontmatter   - sessions.json        - spawn  (claude / codex / agy)
  - Binding boundaries - inbox/<client>/      - queue  (codex queue --thread)
  - Appended reports   - receipts.jsonl       - ide    (Antigravity LS API)
  - Vault / Mneme OK   - fs.watch signal      (stripped env, shell:false)
```

## Core Design Guarantees

- **Zero external runtime dependencies:** Uses Node.js `>=22.0.0` built-in ESM modules only.
- **Zero-token waits (`mesh_wait`):** Blocks on OS `fs.watch` signals until a task reaches a terminal state (`completed`, `blocked`, `failed`, `needs_approval`) or an unread inbox message arrives. Never polls an LLM.
- **Maker != Checker guard:** Reporting completion on a `reviewer` task from the same client that dispatched it automatically flags `selfApprovalWarning: true` in both the Markdown contract and `receipts.jsonl`.
- **Fail-closed, chunk-safe redaction (`O(n)`):** Strict linear-time `<private>...</private>` removal (zero ReDoS; unclosed tags redact to EOF), 13 token/secret patterns (including prefixed env secrets, `github_pat_`, and PKCS#8 encrypted PEM keys), and a stateful streaming redactor for worker stdout/stderr pipes.
- **Hardened process & state boundaries:** `shell: false`, strict non-leading-dash allowlists + `--` separators against CLI flag injection, stripped worker environments (`cleanWorkerEnv`), loopback-only Antigravity LS calls with `redirect: "error"`, null-prototype state maps, `O_EXCL` file locks, POSIX `0o700`/`0o600` runtime permissions, and bounded `4 MiB` MCP stdio framing. See [SECURITY.md](SECURITY.md).
- **Every gate proves it can fail:** Both `scripts/lint.mjs` and `scripts/secret-scan.mjs` include `--self-test` positive and negative controls.

## Quickstart

Requires **Node.js `>=22.0.0`**.

```bash
# 1. Verify environment, storage paths, and installed peer CLIs (no clone required)
npx -y harness-mesh doctor

# 2. Preview exact registration commands for Claude Code, Codex, and Antigravity (dry-run)
npx -y harness-mesh init --client=all

# Optional: point Markdown task contracts at a shared Obsidian / Mneme folder
npx -y harness-mesh init --client=all --tasks-dir /path/to/your/tasks
```

### Registering the 3 Harnesses

Register directly via `npx` (recommended) or install globally (`npm install -g harness-mesh`):

- **Claude Code:**
  ```bash
  claude mcp add --scope user harness-mesh -- npx -y harness-mesh serve
  ```
- **Codex:**
  ```bash
  codex mcp add harness-mesh -- npx -y harness-mesh serve
  ```
- **Antigravity** (`~/.gemini/config/mcp_config.json` under `mcpServers`):
  ```json
  {
    "mcpServers": {
      "harness-mesh": {
        "command": "npx",
        "args": ["-y", "harness-mesh", "serve"]
      }
    }
  }
  ```

Or run from a local checkout (`git clone https://github.com/OnourImpram/harness-mesh.git`) with `node bin/harness-mesh.mjs init --client=all --apply` (invokes official `claude mcp add` / `codex mcp add` and merges Antigravity JSON atomically).

Optional environment variables in the MCP server entry:

| Variable | Purpose | Default |
| :--- | :--- | :--- |
| `HARNESS_MESH_TASKS_DIR` | Directory for plain-Markdown Task Contracts | `<cwd>/.harness-mesh/tasks` |
| `HARNESS_MESH_RUNTIME_DIR` | Directory for sessions, inbox, receipts, logs, signals | OS app-data / state dir (`%LOCALAPPDATA%/harness-mesh`, `~/Library/Application Support/harness-mesh`, `~/.local/state/harness-mesh`) |
| `HARNESS_MESH_CLAUDE_BIN` | Override `claude` binary path | Auto-discovered (`~/.local/bin`, `PATH`) |
| `HARNESS_MESH_CODEX_BIN` / `HARNESS_MESH_CODEX_JS` | Override `codex` binary or npm `codex.js` entrypoint | Auto-discovered (`%APPDATA%/npm/...`, `PATH`) |
| `HARNESS_MESH_AGY_BIN` | Override Antigravity `agy` CLI binary path | Auto-discovered (`PATH`, standard vendor dirs) |

## MCP Tools (7)

Every MCP tool also has a matching subcommand on `harness-mesh <name>` for scripting and debugging.

| Tool | Role |
| :--- | :--- |
| `mesh_register` | Register a session (`claude-code`, `codex`, `antigravity`, or `operator`) with role (`executive`, `worker`, `reviewer`), model, cwd, and capabilities. |
| `mesh_roster` | Discover registered sessions + live peer metadata (`claude agents --json`, `~/.codex/sessions`, Antigravity `ConversationService` or `~/.gemini/antigravity/brain` metadata) + recent tasks. |
| `mesh_dispatch` | Create a plain-Markdown Task Contract and deliver it via `inbox`, `spawn`, `queue`, or `ide`. |
| `mesh_inbox` | Read unread (or all) task assignments and completion reports for a client (`unread_only`, `mark_read`). |
| `mesh_report` | Append a structured report (`completed`, `blocked`, `failed`, `needs_approval`, verification, artifacts, residual risk) to the contract and wake the dispatcher's inbox. |
| `mesh_status` | Inspect one task (including worker PID liveness and redacted log tail) or filter recent tasks by client/status. |
| `mesh_wait` | Zero-token OS `fs.watch` wait until a task reaches a terminal state or a new inbox message arrives. |

## Dispatch Modes

| Mode | Target(s) | Mechanism | Best For |
| :--- | :--- | :--- | :--- |
| `inbox` | All | Writes a redacted JSON message to the target client's mailbox + triggers `events.signal` | Coordinating already-open interactive sessions across terminals/IDEs |
| `spawn` | `claude-code`, `codex`, `antigravity` | Launches native CLI worker (`claude -p`/`--bg`, `codex exec`, or `agy stream-json`) with `shell: false`, stripped env, chunk-safe redacted log capture, and automatic exit report | Autonomous headless worker runs & parallel fan-outs |
| `queue` | `codex` | Runs `codex queue --thread <uuid> --message <brief> --resume` | Injecting follow-up work into an existing Codex thread |
| `ide` | `antigravity` | Calls loopback `ConversationService/CreateConversation` when `ANTIGRAVITY_LS_ADDRESS` & `ANTIGRAVITY_CSRF_TOKEN` are present | Spawning a visible Antigravity IDE conversation from inside an Antigravity process |

## Workflow Pattern (One Executive, Three Harnesses)

1. Tell your primary session (for example, Claude Code):
   > Register as `executive` on `harness-mesh`, inspect `mesh_roster`, delegate UI/browser inspection to Antigravity and independent review to Codex via `mesh_dispatch`, then wait with `mesh_wait` until reports arrive.
2. Tell peer sessions (or let `mode="spawn"` / `mode="queue"` drive them):
   > Register on `harness-mesh`, check `mesh_inbox` with `mark_read: true`, execute the Markdown task contract within its binding boundaries, and report verification evidence with `mesh_report`.

## Mneme / Obsidian Vault Compatibility

`harness-mesh` follows a two-layer persistence boundary designed to work cleanly alongside [mneme](https://github.com/OnourImpram/mneme) or any Obsidian vault:

- Point `HARNESS_MESH_TASKS_DIR` at a dedicated vault folder (for example `<vault>/inbox/mesh-tasks`) so every handoff is a searchable, linkable `type: task-handoff` Markdown note with `scope` frontmatter.
- Keep `HARNESS_MESH_RUNTIME_DIR` in your OS state directory (default) so transient inbox JSONs, `events.signal`, and raw logs never pollute your Git history or vault graph.

## Verification & Gates

```bash
# Lint (syntax, shell:false, guarded spawn, LF) + unit/security/MCP integration tests + secret/path scan
npm run check

# Verify both gates' positive and negative self-tests (proves every gate can fail on planted defects)
npm run self-check

# Local environment & binary discovery check
npm run doctor
```

## Known Limits & Measured Scope

| Area | Current Status | Notes |
| :--- | :--- | :--- |
| Linux, macOS, Windows × Node 22 & 24 | **Measured in CI (6/6 pass)** | Automated GitHub Actions matrix (`ubuntu-latest`, `macos-latest`, `windows-latest`) runs `npm run check`, `npm run self-check`, and `init` dry-run on every push and PR. |
| Antigravity `mode="ide"` from external MCP clients | **Environment-gated** | Antigravity MCP host processes typically omit `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN`. From Claude Code or Codex, use `mode="spawn"` (`agy` CLI) or `mode="inbox"`. |
| Windows npm `codex.cmd` in custom paths | **Env-override supported** | Standard `%APPDATA%/npm/.../codex.js` and `codex.exe` on `PATH` are auto-discovered; non-standard nvm/volta layouts can set `HARNESS_MESH_CODEX_JS` or `HARNESS_MESH_CODEX_BIN`. |
| Multi-machine / cloud sync | **Out of scope** | Strictly local-first by design. Sync `HARNESS_MESH_TASKS_DIR` via Git or your vault if needed; keep runtime state local. |

## Glama MCP Directory

`harness-mesh` is listed on the [Glama MCP Server Directory](https://glama.ai/mcp/servers/OnourImpram/harness-mesh), where you can browse its 7 tools, check its quality score, or test the server online with [MCP Inspector](https://glama.ai/mcp/inspector).

<a href="https://glama.ai/mcp/servers/OnourImpram/harness-mesh">
  <img width="380" height="200" src="https://glama.ai/mcp/servers/OnourImpram/harness-mesh/badge" alt="harness-mesh MCP server on Glama" />
</a>

## Related Projects

- [mneme](https://github.com/OnourImpram/mneme) — Plain-Markdown memory for Claude Code and MCP.
- [claude-oauth](https://github.com/OnourImpram/claude-oauth) — Multi-provider OAuth CLI router for Claude Code.
- [autofusion](https://github.com/OnourImpram/autofusion) — Cross-model review with executed checks and metadata-only receipts.
- [routeledger](https://github.com/OnourImpram/routeledger) — Read-only, offline model routing ledger for Claude Code.
- [mergen](https://github.com/OnourImpram/mergen) — Evidence-based completion verification gate.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
