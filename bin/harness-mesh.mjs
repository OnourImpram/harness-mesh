#!/usr/bin/env node
/**
 * harness-mesh CLI & MCP stdio server entrypoint.
 * Zero external runtime dependencies; Node >= 22 ESM.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { applyAntigravityConfig, buildInitPlan } from "../src/init.mjs";
import { createJsonRpcHandler, serveStdio } from "../src/mcp.mjs";
import { redactText } from "../src/redact.mjs";
import {
  addTaskReport,
  createTask,
  ensureDirs,
  FORBIDDEN_KEYS,
  getTask,
  listInbox,
  listRegisteredSessions,
  listTasks,
  registerSession,
  resolvePaths,
  waitForEvent,
} from "../src/store.mjs";
import { discoverLivePeers, dispatchViaTransport, resolveBinaries } from "../src/transports.mjs";

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);

export const VERSION = "0.1.1";

export function createMeshExecutor(paths, options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;

  return async function executeTool(name, args = {}) {
    switch (name) {
      case "mesh_register": {
        const record = registerSession(paths, args);
        return { ok: true, session: record, paths: { tasksDir: paths.tasksDir, runtimeDir: paths.runtimeDir } };
      }
      case "mesh_roster": {
        const includeTasks = args.include_tasks !== false;
        const limit = Number.isInteger(args.task_limit) ? args.task_limit : 15;
        const registered = listRegisteredSessions(paths);
        const live = await discoverLivePeers(env, platform, { fetchImpl: options.fetchImpl });
        return {
          ok: true,
          paths: { tasksDir: paths.tasksDir, runtimeDir: paths.runtimeDir },
          registeredSessions: registered,
          livePeers: live,
          ...(includeTasks ? { recentTasks: listTasks(paths, { limit }) } : {}),
        };
      }
      case "mesh_dispatch": {
        const task = createTask(paths, args);
        const transport = await dispatchViaTransport(paths, task, {
          env,
          bins: options.bins,
          backgroundSession: args.background_session === true,
          execRunner: options.execRunner,
          fetchImpl: options.fetchImpl,
          spawnImpl: options.spawnImpl,
          spawnSpec: options.spawnSpec,
          maxActiveSpawns: options.maxActiveSpawns,
        });
        return {
          ok: true,
          task_id: task.id,
          task_file: task.taskFile,
          status: getTask(paths, task.id)?.status || task.status,
          transport,
        };
      }
      case "mesh_inbox": {
        const messages = listInbox(paths, args.client, {
          unreadOnly: args.unread_only !== false,
          markRead: args.mark_read === true,
          limit: Number.isInteger(args.limit) ? args.limit : 20,
        });
        return { ok: true, client: args.client, count: messages.length, messages };
      }
      case "mesh_report": {
        const { task, report } = addTaskReport(paths, args);
        return {
          ok: true,
          task_id: task.id,
          status: task.status,
          task_file: task.taskFile,
          notified_client: task.from,
          self_approval_warning: report.selfApprovalWarning,
        };
      }
      case "mesh_status": {
        if (args.task_id) {
          const task = getTask(paths, args.task_id);
          if (!task) throw new Error(`Unknown task_id: ${args.task_id}`);
          return { ok: true, task };
        }
        return {
          ok: true,
          tasks: listTasks(paths, {
            client: args.client,
            status: args.status,
            limit: Number.isInteger(args.limit) ? args.limit : 20,
          }),
        };
      }
      case "mesh_wait": {
        if (!args.task_id && !args.client) {
          throw new Error("mesh_wait requires at least one of task_id or client.");
        }
        const res = await waitForEvent(paths, {
          taskId: args.task_id,
          client: args.client,
          timeoutSec: args.timeout_sec ?? 300,
        });
        return { ok: true, ...res };
      }
      default:
        throw new Error(`Unknown mesh tool: ${name}`);
    }
  };
}

export async function runDoctor(paths, env = process.env, platform = process.platform) {
  const checks = [];
  const nodeMajor = Number.parseInt(process.versions.node.split(".")[0], 10);
  checks.push({
    name: "node_version",
    ok: nodeMajor >= 22,
    detail: `v${process.versions.node} (requires >=22.0.0)`,
  });

  let dirsWritable = false;
  let dirsError = "";
  try {
    ensureDirs(paths);
    const probeFile = path.join(paths.runtimeDir, `.doctor-probe-${process.pid}-${randomBytes(6).toString("hex")}`);
    fs.writeFileSync(probeFile, "ok\n", { encoding: "utf8", flag: "wx", mode: 0o600 });
    fs.unlinkSync(probeFile);
    dirsWritable = true;
  } catch (err) {
    dirsError = redactText(err?.message || String(err)).text;
  }
  checks.push({
    name: "storage_writable",
    ok: dirsWritable,
    detail: dirsWritable ? `tasks=${paths.tasksDir}; runtime=${paths.runtimeDir}` : dirsError,
  });

  const bins = resolveBinaries(env, platform);
  const livePeers = await discoverLivePeers(env, platform);
  const anyPeerBinary = bins.claudeAvailable || bins.codexAvailable || bins.agyAvailable || bins.antigravityIdeAvailable;
  checks.push({
    name: "peer_binaries",
    ok: anyPeerBinary,
    detail: `claude=${bins.claudeAvailable}, codex=${bins.codexAvailable}, agy=${bins.agyAvailable}, antigravityIdeApi=${bins.antigravityIdeAvailable}`,
  });

  return {
    ok: checks.every((c) => c.ok),
    version: VERSION,
    platform,
    node: process.versions.node,
    paths: {
      tasksDir: paths.tasksDir,
      runtimeDir: paths.runtimeDir,
    },
    binaries: {
      claude: bins.claudeAvailable,
      codex: bins.codexAvailable,
      agy: bins.agyAvailable,
      antigravityIdeApi: bins.antigravityIdeAvailable,
    },
    registeredSessions: listRegisteredSessions(paths).length,
    livePeers,
    checks,
  };
}

export function parseBoolFlag(value, defaultValue = true) {
  if (value === undefined) return defaultValue;
  if (typeof value === "boolean") return value;
  const s = String(value).trim().toLowerCase();
  if (s === "false" || s === "0" || s === "no") return false;
  if (s === "true" || s === "1" || s === "yes" || s === "") return true;
  throw new Error(`Invalid boolean value '${value}'. Expected true or false.`);
}

export function parseIntFlag(value, fallback) {
  if (value === undefined) return fallback;
  const n = Number.parseInt(String(value), 10);
  if (!Number.isFinite(n)) throw new Error(`Invalid integer value '${value}'.`);
  return n;
}

export function parseListFlag(value) {
  if (value === undefined || value === true || value === "") return undefined;
  return String(value)
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
}

export function parseCliArgs(argv) {
  const positionals = [];
  const flags = Object.create(null);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        const key = token.slice(2, eq);
        if (key && !FORBIDDEN_KEYS.has(key)) flags[key] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        if (!key || FORBIDDEN_KEYS.has(key)) continue;
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (token === "-h") {
      flags.help = true;
    } else if (token === "-v") {
      flags.version = true;
    } else {
      positionals.push(token);
    }
  }
  return { command: positionals[0] || "serve", positionals: positionals.slice(1), flags };
}

function usageText() {
  return [
    `harness-mesh v${VERSION}`,
    "Local-first, zero-dependency MCP mesh for Claude Code, Codex, and Antigravity.",
    "",
    "Usage:",
    "  harness-mesh [serve]                       Start MCP JSON-RPC 2.0 server over stdio",
    "  harness-mesh init [options]                Show or apply client MCP registrations",
    "  harness-mesh doctor                        Check Node, storage paths, binaries, and live peers",
    "  harness-mesh roster [--include-tasks false] [--task-limit N]",
    "  harness-mesh register --client C [--role R] [--name N] [--session-id ID] [--model M] [--cwd DIR] [--capabilities a,b]",
    "  harness-mesh dispatch --from A --to B --title T --prompt P [--mode inbox|spawn|queue|ide] [--role R] [--model M] [--target-session-id ID] [--scope S] [--context-refs a,b] [--background-session]",
    "  harness-mesh inbox --client C [--unread-only false] [--mark-read] [--limit N]",
    "  harness-mesh report --task-id ID --status S --summary TXT [--reported-by C] [--verification V] [--artifacts a,b] [--residual-risk R]",
    "  harness-mesh status [--task-id ID] [--client C] [--status S] [--limit N]",
    "  harness-mesh wait [--task-id ID] [--client C] [--timeout-sec N]",
    "",
    "Global options:",
    "  --tasks-dir DIR     Override Markdown task contract directory (env: HARNESS_MESH_TASKS_DIR)",
    "  --runtime-dir DIR   Override runtime state/inbox/logs directory (env: HARNESS_MESH_RUNTIME_DIR)",
    "  -h, --help          Show this help text",
    "  -v, --version       Print version",
    "",
    "Init options:",
    "  --client all|claude-code|codex|antigravity  Target client(s) (default: all)",
    "  --server-name NAME                          MCP server name (default: harness-mesh)",
    "  --apply                                     Apply Antigravity JSON merge and run official claude/codex mcp add CLIs",
  ].join("\n");
}

async function runInitCommand(flags, env = process.env, platform = process.platform) {
  const client = typeof flags.client === "string" ? flags.client : "all";
  const serverName = typeof flags["server-name"] === "string" ? flags["server-name"] : "harness-mesh";
  const apply = parseBoolFlag(flags.apply, false);
  const plan = buildInitPlan({
    client,
    entryScript: __filename,
    nodeBin: process.execPath,
    tasksDir: typeof flags["tasks-dir"] === "string" ? flags["tasks-dir"] : env.HARNESS_MESH_TASKS_DIR,
    runtimeDir: typeof flags["runtime-dir"] === "string" ? flags["runtime-dir"] : env.HARNESS_MESH_RUNTIME_DIR,
    serverName,
    env,
    platform,
  });

  if (!apply) {
    return { ok: true, applied: false, plan };
  }

  const bins = resolveBinaries(env, platform);
  const results = {};

  if (plan.antigravity) {
    results.antigravity = applyAntigravityConfig(
      plan.antigravity.configPath,
      plan.antigravity.serverName,
      plan.antigravity.entry,
    );
  }

  if (plan.claudeCode) {
    if (!bins.claudeAvailable) {
      results.claudeCode = {
        applied: false,
        skipped: true,
        reason: "claude binary not found",
        command: plan.claudeCode.printable,
      };
    } else {
      const { stdout, stderr } = await execFileAsync(bins.claudeBin, plan.claudeCode.args, {
        timeout: 15_000,
        windowsHide: true,
        env,
      });
      results.claudeCode = { applied: true, output: redactText(`${stdout || ""}${stderr || ""}`).text.trim() };
    }
  }

  if (plan.codex) {
    if (!bins.codexAvailable) {
      results.codex = {
        applied: false,
        skipped: true,
        reason: "codex binary not found",
        command: plan.codex.printable,
      };
    } else {
      const cmd = bins.codexJs ? bins.nodeBin : bins.codexBin;
      const args = bins.codexJs ? [bins.codexJs, ...plan.codex.args] : plan.codex.args;
      const { stdout, stderr } = await execFileAsync(cmd, args, {
        timeout: 15_000,
        windowsHide: true,
        env,
      });
      results.codex = { applied: true, output: redactText(`${stdout || ""}${stderr || ""}`).text.trim() };
    }
  }

  return { ok: true, applied: true, plan, results };
}

export async function main(argv = process.argv.slice(2), env = process.env, platform = process.platform) {
  const { command, flags } = parseCliArgs(argv);

  if (flags.help || command === "help") {
    process.stdout.write(`${usageText()}\n`);
    return 0;
  }
  if (flags.version || command === "version") {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }

  const paths = resolvePaths(
    {
      tasksDir: typeof flags["tasks-dir"] === "string" ? flags["tasks-dir"] : undefined,
      runtimeDir: typeof flags["runtime-dir"] === "string" ? flags["runtime-dir"] : undefined,
    },
    env,
  );

  if (command === "serve") {
    ensureDirs(paths);
    const executor = createMeshExecutor(paths, { env, platform });
    serveStdio(createJsonRpcHandler(executor));
    return 0;
  }

  if (command === "doctor") {
    const report = await runDoctor(paths, env, platform);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
  }

  if (command === "init") {
    const out = await runInitCommand(flags, env, platform);
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    return 0;
  }

  const executor = createMeshExecutor(paths, { env, platform });
  let result;

  switch (command) {
    case "roster":
      result = await executor("mesh_roster", {
        include_tasks: parseBoolFlag(flags["include-tasks"], true),
        task_limit: parseIntFlag(flags["task-limit"], 15),
      });
      break;
    case "register":
      result = await executor("mesh_register", {
        client: flags.client,
        role: flags.role,
        name: flags.name,
        session_id: flags["session-id"],
        cwd: flags.cwd,
        model: flags.model,
        capabilities: parseListFlag(flags.capabilities),
      });
      break;
    case "dispatch":
      result = await executor("mesh_dispatch", {
        from: flags.from,
        to: flags.to,
        title: flags.title,
        prompt: flags.prompt,
        role: flags.role,
        mode: flags.mode,
        model: flags.model,
        target_session_id: flags["target-session-id"],
        from_session_id: flags["from-session-id"],
        cwd: flags.cwd,
        scope: flags.scope,
        context_refs: parseListFlag(flags["context-refs"]),
        background_session: parseBoolFlag(flags["background-session"], false),
      });
      break;
    case "inbox":
      result = await executor("mesh_inbox", {
        client: flags.client,
        unread_only: parseBoolFlag(flags["unread-only"], true),
        mark_read: parseBoolFlag(flags["mark-read"], false),
        limit: parseIntFlag(flags.limit, 20),
      });
      break;
    case "report":
      result = await executor("mesh_report", {
        task_id: flags["task-id"],
        reported_by: flags["reported-by"],
        status: flags.status,
        summary: flags.summary,
        verification: flags.verification,
        artifacts: parseListFlag(flags.artifacts),
        residual_risk: flags["residual-risk"],
      });
      break;
    case "status":
      result = await executor("mesh_status", {
        task_id: flags["task-id"],
        client: flags.client,
        status: flags.status,
        limit: parseIntFlag(flags.limit, 20),
      });
      break;
    case "wait":
      result = await executor("mesh_wait", {
        task_id: flags["task-id"],
        client: flags.client,
        timeout_sec: parseIntFlag(flags["timeout-sec"], 300),
      });
      break;
    default:
      throw new Error(`Unknown command '${command}'. Run 'harness-mesh --help' for usage.`);
  }

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return 0;
}

const isEntrypoint = Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isEntrypoint) {
  main().then(
    (code) => {
      if (code !== 0) process.exitCode = code;
    },
    (err) => {
      const safeError = redactText(err?.message || String(err)).text;
      process.stderr.write(`${JSON.stringify({ ok: false, error: safeError })}\n`);
      process.exitCode = 1;
    },
  );
}
