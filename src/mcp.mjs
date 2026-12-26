import { StringDecoder } from "node:string_decoder";
import { redactText } from "./redact.mjs";

export const MCP_SUPPORTED_PROTOCOL = "2025-06-18";
export const MAX_STDIO_LINE_BYTES = 4 * 1024 * 1024; // 4 MiB per JSON-RPC frame
export const MAX_CONCURRENT_REQUESTS = 16;

export const MESH_TOOLS = [
  {
    name: "mesh_register",
    description:
      "Register the current Claude Code, Codex, or Antigravity session on the shared harness-mesh bus so peer sessions know who is executive and who is online.",
    inputSchema: {
      type: "object",
      required: ["client"],
      properties: {
        client: { type: "string", enum: ["claude-code", "codex", "antigravity", "operator"] },
        role: { type: "string", enum: ["executive", "worker", "reviewer"], default: "worker" },
        name: { type: "string", description: "Short human-readable label for this session." },
        session_id: { type: "string", description: "Optional explicit session or thread ID." },
        cwd: { type: "string", description: "Working directory of this session." },
        model: { type: "string", description: "Active model identifier." },
        capabilities: { type: "array", items: { type: "string" }, description: "Special capabilities (e.g. browser, rust, review)." },
      },
    },
  },
  {
    name: "mesh_roster",
    description:
      "List live and registered sessions across Claude Code, Codex, and Antigravity, plus recent mesh tasks.",
    inputSchema: {
      type: "object",
      properties: {
        include_tasks: { type: "boolean", default: true },
        task_limit: { type: "integer", minimum: 1, maximum: 50, default: 15 },
      },
    },
  },
  {
    name: "mesh_dispatch",
    description:
      "Create a plain-Markdown Task Contract and dispatch it to Claude Code, Codex, or Antigravity via inbox, background CLI spawn, Codex thread queue, or Antigravity IDE ConversationService.",
    inputSchema: {
      type: "object",
      required: ["from", "to", "title", "prompt"],
      properties: {
        from: { type: "string", enum: ["claude-code", "codex", "antigravity", "operator"] },
        to: { type: "string", enum: ["claude-code", "codex", "antigravity", "operator"] },
        title: { type: "string", description: "Short imperative task title." },
        prompt: { type: "string", description: "Clear task instructions, inputs, acceptance checks, and output path." },
        role: { type: "string", enum: ["executive", "worker", "reviewer"], default: "worker" },
        mode: {
          type: "string",
          enum: ["inbox", "spawn", "queue", "ide"],
          default: "inbox",
          description:
            "inbox: zero-token mailbox wakeup; spawn: native background CLI worker (claude/codex/agy); queue: native `codex queue --thread --resume`; ide: Antigravity ConversationService/CreateConversation.",
        },
        model: { type: "string", description: "Optional target model identifier." },
        target_session_id: { type: "string", description: "Optional target thread/session/conversation ID (required for mode='queue')." },
        from_session_id: { type: "string", description: "Optional caller session ID." },
        cwd: { type: "string", description: "Working directory for the task (defaults to current directory)." },
        scope: { type: "string", default: "default", description: "Optional memory/vault scope label for frontmatter (e.g. mneme scope)." },
        context_refs: { type: "array", items: { type: "string" }, description: "Relevant file paths or memory doc IDs." },
        background_session: { type: "boolean", default: false, description: "For claude-code spawn: launch with `claude --bg` instead of `claude -p --output-format json`." },
      },
    },
  },
  {
    name: "mesh_inbox",
    description: "Read incoming tasks or completion reports addressed to a client ('claude-code', 'codex', 'antigravity', or 'operator').",
    inputSchema: {
      type: "object",
      required: ["client"],
      properties: {
        client: { type: "string", enum: ["claude-code", "codex", "antigravity", "operator"] },
        unread_only: { type: "boolean", default: true },
        mark_read: { type: "boolean", default: false },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      },
    },
  },
  {
    name: "mesh_report",
    description:
      "Record a task completion, blocker, or review verdict onto the Markdown task contract and push a zero-token notification back to the dispatching client's inbox.",
    inputSchema: {
      type: "object",
      required: ["task_id", "status", "summary"],
      properties: {
        task_id: { type: "string" },
        reported_by: { type: "string", enum: ["claude-code", "codex", "antigravity", "operator"] },
        status: { type: "string", enum: ["completed", "blocked", "failed", "needs_approval"] },
        summary: { type: "string", description: "Concise result, findings, or blocker description." },
        verification: { type: "string", description: "Measured checks run (or NOT_RUN with reason)." },
        artifacts: { type: "array", items: { type: "string" }, description: "Paths of created or edited files." },
        residual_risk: { type: "string", description: "Remaining risks or operator decisions needed." },
      },
    },
  },
  {
    name: "mesh_status",
    description: "Inspect a specific task (including worker PID liveness, reports, and redacted log tail) or list recent mesh tasks.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "Optional task ID. Omit to list recent tasks." },
        client: { type: "string", enum: ["claude-code", "codex", "antigravity", "operator"] },
        status: { type: "string", enum: ["pending", "queued", "running", "completed", "blocked", "failed", "needs_approval"] },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      },
    },
  },
  {
    name: "mesh_wait",
    description:
      "Zero-token OS event wait (fs.watch) until a specific task reaches a terminal state or a new inbox message arrives for a client. Never polls an LLM.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "Wait until this task reaches completed/failed/blocked/needs_approval." },
        client: { type: "string", enum: ["claude-code", "codex", "antigravity", "operator"], description: "Wait until an unread inbox message arrives for this client." },
        timeout_sec: { type: "integer", minimum: 1, maximum: 1800, default: 300 },
      },
    },
  },
];

export function createJsonRpcHandler(toolExecutor) {
  return async function handleMessage(msg) {
    if (typeof msg !== "object" || msg === null || Array.isArray(msg)) {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
    }
    const id = msg.id ?? null;
    const isNotification = msg.id === undefined;
    const method = msg.method;
    if (typeof method !== "string") {
      return isNotification ? undefined : { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request" } };
    }

    switch (method) {
      case "initialize": {
        const requested = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : MCP_SUPPORTED_PROTOCOL;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: requested,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "harness-mesh", version: "0.1.1" },
          },
        };
      }
      case "notifications/initialized":
      case "notifications/cancelled":
        return undefined;
      case "ping":
        return isNotification ? undefined : { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: MESH_TOOLS } };
      case "tools/call": {
        const name = msg.params?.name;
        const args = msg.params?.arguments ?? {};
        if (typeof name !== "string") {
          return { jsonrpc: "2.0", id, error: { code: -32602, message: "Missing tool name" } };
        }
        try {
          const data = await toolExecutor(name, args);
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
              isError: false,
            },
          };
        } catch (err) {
          const safeError = redactText(err?.message || String(err)).text;
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ ok: false, error: safeError }, null, 2) }],
              isError: true,
            },
          };
        }
      }
      default:
        return isNotification
          ? undefined
          : { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
    }
  };
}

export function serveStdio(
  handler,
  stdin = process.stdin,
  stdout = process.stdout,
  { maxLineBytes = MAX_STDIO_LINE_BYTES, maxConcurrent = MAX_CONCURRENT_REQUESTS } = {},
) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let droppingOversized = false;
  let inFlight = 0;

  const safeWrite = (obj) => {
    try {
      stdout.write(`${JSON.stringify(obj)}\n`);
    } catch {
      // ignore broken pipe on closed peer
    }
  };

  const processLine = async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      safeWrite({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }

    inFlight += 1;
    if (inFlight >= maxConcurrent && typeof stdin.pause === "function") {
      stdin.pause();
    }
    try {
      const reply = await handler(parsed);
      if (reply !== undefined) safeWrite(reply);
    } catch (err) {
      const id = parsed && typeof parsed === "object" && "id" in parsed ? parsed.id : null;
      safeWrite({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: redactText(err?.message || "Internal error").text },
      });
    } finally {
      inFlight = Math.max(0, inFlight - 1);
      if (inFlight < maxConcurrent && typeof stdin.resume === "function") {
        stdin.resume();
      }
    }
  };

  const enqueue = (line) => {
    processLine(line).catch(() => {});
  };

  stdin.on("data", (chunk) => {
    const piece = typeof chunk === "string" ? chunk : decoder.write(chunk);
    let offset = 0;

    while (offset < piece.length) {
      const nl = piece.indexOf("\n", offset);
      if (droppingOversized) {
        if (nl === -1) return;
        droppingOversized = false;
        safeWrite({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request exceeds maximum size limit" } });
        offset = nl + 1;
        continue;
      }

      if (nl === -1) {
        const tail = piece.slice(offset);
        if (buffer.length + tail.length > maxLineBytes) {
          buffer = "";
          droppingOversized = true;
          return;
        }
        buffer += tail;
        return;
      }

      const segment = piece.slice(offset, nl);
      if (buffer.length + segment.length > maxLineBytes) {
        buffer = "";
        safeWrite({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request exceeds maximum size limit" } });
      } else {
        const fullLine = buffer + segment;
        buffer = "";
        enqueue(fullLine);
      }
      offset = nl + 1;
    }
  });

  stdin.on("end", () => {
    const rest = decoder.end();
    if (droppingOversized) {
      safeWrite({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request exceeds maximum size limit" } });
      return;
    }
    const finalLine = buffer + rest;
    buffer = "";
    if (finalLine.length > maxLineBytes) {
      safeWrite({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request exceeds maximum size limit" } });
    } else if (finalLine.trim()) {
      enqueue(finalLine);
    }
  });
}
