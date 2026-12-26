import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { atomicWriteText, FORBIDDEN_KEYS } from "./store.mjs";

export const VALID_INIT_CLIENTS = ["claude-code", "codex", "antigravity", "all"];
export const SERVER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

export function assertValidServerName(serverName) {
  if (
    typeof serverName !== "string" ||
    FORBIDDEN_KEYS.has(serverName) ||
    !SERVER_NAME_RE.test(serverName)
  ) {
    throw new Error(
      `Invalid --server-name '${String(serverName)}': must match ${SERVER_NAME_RE.source} and must not start with '-'.`,
    );
  }
}

/**
 * Generates exact client registration commands and config snippets for
 * Claude Code, Codex, and Antigravity. Never mutates client config files unless
 * explicitly invoked with `apply: true` (and only touches Antigravity JSON atomically;
 * Claude Code and Codex use their official `mcp add` CLI commands).
 */
export function buildInitPlan({
  client = "all",
  entryScript,
  nodeBin = process.execPath,
  tasksDir,
  runtimeDir,
  serverName = "harness-mesh",
  env = process.env,
  platform = process.platform,
}) {
  if (!VALID_INIT_CLIENTS.includes(client)) {
    throw new Error(`Invalid --client '${client}'. Expected one of: ${VALID_INIT_CLIENTS.join(", ")}`);
  }
  assertValidServerName(serverName);

  const targets = client === "all" ? ["claude-code", "codex", "antigravity"] : [client];
  const envMap = {};
  if (tasksDir) envMap.HARNESS_MESH_TASKS_DIR = path.resolve(tasksDir);
  if (runtimeDir) envMap.HARNESS_MESH_RUNTIME_DIR = path.resolve(runtimeDir);
  const envFlags = Object.entries(envMap).flatMap(([k, v]) => ["--env", `${k}=${v}`]);

  const home = env.HOME || env.USERPROFILE || os.homedir();
  const plan = {};

  if (targets.includes("claude-code")) {
    const args = ["mcp", "add", "--scope", "user", ...envFlags, serverName, "--", nodeBin, entryScript, "serve"];
    plan.claudeCode = {
      method: "official-cli",
      command: "claude",
      args,
      printable: `claude ${args.map((a) => quoteArg(a, platform)).join(" ")}`,
    };
  }

  if (targets.includes("codex")) {
    const args = ["mcp", "add", ...envFlags, serverName, "--", nodeBin, entryScript, "serve"];
    plan.codex = {
      method: "official-cli",
      command: "codex",
      args,
      printable: `codex ${args.map((a) => quoteArg(a, platform)).join(" ")}`,
    };
  }

  if (targets.includes("antigravity")) {
    const configPath = path.join(home, ".gemini", "config", "mcp_config.json");
    const entry = {
      command: nodeBin,
      args: [entryScript, "serve"],
      ...(Object.keys(envMap).length > 0 ? { env: envMap } : {}),
    };
    plan.antigravity = {
      method: "json-merge",
      configPath,
      serverName,
      entry,
    };
  }

  return plan;
}

export function applyAntigravityConfig(configPath, serverName, entry) {
  assertValidServerName(serverName);
  let existing = { mcpServers: Object.create(null) };
  if (fs.existsSync(configPath)) {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Invalid JSON object in ${configPath}`);
    }
    const safeServers = Object.create(null);
    if (typeof parsed.mcpServers === "object" && parsed.mcpServers !== null && !Array.isArray(parsed.mcpServers)) {
      for (const [k, v] of Object.entries(parsed.mcpServers)) {
        if (!FORBIDDEN_KEYS.has(k)) safeServers[k] = v;
      }
    }
    existing = { ...parsed, mcpServers: safeServers };
  }
  existing.mcpServers[serverName] = entry;
  atomicWriteText(configPath, `${JSON.stringify(existing, null, 2)}\n`, { mode: 0o600 });
  return { updated: true, configPath, serverName };
}

/**
 * Shell-safe quoting for printable copy-paste commands.
 * Never affects `--apply` execution (which uses execFile with argv arrays and shell: false).
 */
export function quoteArg(arg, platform = process.platform) {
  const s = String(arg);
  if (/^[A-Za-z0-9_./:=+-]+$/u.test(s)) return s;
  if (platform === "win32") {
    // PowerShell single-quoted strings treat everything literally except ''
    return `'${s.replaceAll("'", "''")}'`;
  }
  return `'${s.replaceAll("'", "'\\''")}'`;
}
