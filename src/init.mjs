import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { atomicWriteText } from "./store.mjs";

export const VALID_INIT_CLIENTS = ["claude-code", "codex", "antigravity", "all"];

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
}) {
  if (!VALID_INIT_CLIENTS.includes(client)) {
    throw new Error(`Invalid --client '${client}'. Expected one of: ${VALID_INIT_CLIENTS.join(", ")}`);
  }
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
      printable: `claude ${args.map(quoteArg).join(" ")}`,
    };
  }

  if (targets.includes("codex")) {
    const args = ["mcp", "add", ...envFlags, serverName, "--", nodeBin, entryScript, "serve"];
    plan.codex = {
      method: "official-cli",
      command: "codex",
      args,
      printable: `codex ${args.map(quoteArg).join(" ")}`,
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
  let existing = { mcpServers: {} };
  if (fs.existsSync(configPath)) {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Invalid JSON object in ${configPath}`);
    }
    existing = parsed;
    if (typeof existing.mcpServers !== "object" || existing.mcpServers === null || Array.isArray(existing.mcpServers)) {
      existing.mcpServers = {};
    }
  }
  existing.mcpServers[serverName] = entry;
  atomicWriteText(configPath, `${JSON.stringify(existing, null, 2)}\n`);
  return { updated: true, configPath, serverName };
}

function quoteArg(arg) {
  return /\s/.test(arg) ? `"${arg}"` : arg;
}
