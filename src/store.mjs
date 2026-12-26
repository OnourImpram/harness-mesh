import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactText } from "./redact.mjs";

export const VALID_CLIENTS = ["claude-code", "codex", "antigravity", "operator"];
export const VALID_ROLES = ["executive", "worker", "reviewer"];
export const VALID_TASK_STATUSES = [
  "pending",
  "queued",
  "running",
  "completed",
  "blocked",
  "failed",
  "needs_approval",
];
export const TERMINAL_STATUSES = new Set(["completed", "blocked", "failed", "needs_approval"]);

export function defaultRuntimeDir(env = process.env, platform = process.platform) {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return path.join(base, "harness-mesh");
  }
  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support", "harness-mesh");
  }
  const xdgState = env.XDG_STATE_HOME || path.join(home, ".local", "state");
  return path.join(xdgState, "harness-mesh");
}

export function resolvePaths(overrides = {}, env = process.env) {
  const cwd = overrides.cwd || process.cwd();
  const tasksDir =
    overrides.tasksDir ||
    env.HARNESS_MESH_TASKS_DIR ||
    path.join(cwd, ".harness-mesh", "tasks");
  const runtimeDir =
    overrides.runtimeDir ||
    env.HARNESS_MESH_RUNTIME_DIR ||
    defaultRuntimeDir(env);

  return {
    tasksDir: path.resolve(tasksDir),
    runtimeDir: path.resolve(runtimeDir),
    sessionsFile: path.join(path.resolve(runtimeDir), "sessions.json"),
    tasksFile: path.join(path.resolve(runtimeDir), "tasks.json"),
    receiptsFile: path.join(path.resolve(runtimeDir), "receipts.jsonl"),
    inboxDir: path.join(path.resolve(runtimeDir), "inbox"),
    logsDir: path.join(path.resolve(runtimeDir), "logs"),
    signalFile: path.join(path.resolve(runtimeDir), "events.signal"),
  };
}

export function ensureDirs(paths) {
  fs.mkdirSync(paths.tasksDir, { recursive: true });
  fs.mkdirSync(paths.runtimeDir, { recursive: true });
  fs.mkdirSync(paths.inboxDir, { recursive: true });
  fs.mkdirSync(paths.logsDir, { recursive: true });
  for (const client of VALID_CLIENTS) {
    fs.mkdirSync(path.join(paths.inboxDir, client), { recursive: true });
  }
}

export function atomicWriteText(targetPath, content) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, content, "utf8");
  let lastErr;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.renameSync(tmp, targetPath);
      return;
    } catch (err) {
      lastErr = err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
    }
  }
  try {
    fs.unlinkSync(tmp);
  } catch {
    // ignore cleanup error
  }
  throw lastErr;
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function slugify(text) {
  return (
    String(text || "task")
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/gu, "")
      .replace(/ı/gu, "i")
      .replace(/İ/gu, "i")
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-+|-+$/gu, "")
      .slice(0, 42) || "task"
  );
}

function yamlString(val) {
  return JSON.stringify(String(val ?? "").replace(/[\r\n]+/gu, " ").trim());
}

export function touchSignal(paths, payload = {}) {
  try {
    atomicWriteText(paths.signalFile, `${JSON.stringify({ at: new Date().toISOString(), ...payload })}\n`);
  } catch {
    // best-effort signal
  }
}

export function appendReceipt(paths, entry) {
  ensureDirs(paths);
  const line = `${JSON.stringify({ schemaVersion: 1, timestamp: new Date().toISOString(), ...entry })}\n`;
  fs.appendFileSync(paths.receiptsFile, line, "utf8");
}

export function registerSession(paths, input) {
  ensureDirs(paths);
  const client = input.client;
  if (!VALID_CLIENTS.includes(client)) {
    throw new Error(`Invalid client '${client}'. Expected one of: ${VALID_CLIENTS.join(", ")}`);
  }
  const role = input.role || "worker";
  if (!VALID_ROLES.includes(role)) {
    throw new Error(`Invalid role '${role}'. Expected one of: ${VALID_ROLES.join(", ")}`);
  }
  const now = new Date().toISOString();
  const sessionId = String(input.session_id || `${client}-${randomBytes(4).toString("hex")}`).trim();
  const data = readJsonSafe(paths.sessionsFile, { schemaVersion: 1, sessions: {} });
  const record = {
    sessionId,
    client,
    role,
    name: redactText(String(input.name || `${client} ${role}`)).text.slice(0, 120),
    cwd: String(input.cwd || process.cwd()),
    model: input.model ? String(input.model).slice(0, 80) : undefined,
    pid: Number.isInteger(input.pid) ? input.pid : process.pid,
    capabilities: Array.isArray(input.capabilities) ? input.capabilities.map(String).slice(0, 20) : [],
    registeredAt: data.sessions[sessionId]?.registeredAt || now,
    lastSeenAt: now,
  };
  data.sessions[sessionId] = record;
  atomicWriteText(paths.sessionsFile, `${JSON.stringify(data, null, 2)}\n`);
  touchSignal(paths, { event: "session_registered", client, sessionId });
  return record;
}

export function listRegisteredSessions(paths) {
  const data = readJsonSafe(paths.sessionsFile, { schemaVersion: 1, sessions: {} });
  const list = Object.values(data.sessions || {}).map((s) => ({
    ...s,
    pidAlive: isPidAlive(s.pid),
  }));
  list.sort((a, b) => (a.lastSeenAt < b.lastSeenAt ? 1 : -1));
  return list;
}

function renderTaskMarkdown(task) {
  const lines = [
    "---",
    `id: ${yamlString(task.id)}`,
    `title: ${yamlString(task.title)}`,
    `type: task-handoff`,
    `scope: ${yamlString(task.scope || "default")}`,
    `status: ${yamlString(task.status)}`,
    `from: ${yamlString(task.from)}`,
    `to: ${yamlString(task.to)}`,
    `role: ${yamlString(task.role)}`,
    `mode: ${yamlString(task.mode)}`,
    `created: ${task.createdAt.slice(0, 10)}`,
    `updated: ${yamlString(task.updatedAt)}`,
    "---",
    "",
    `# ${task.title}`,
    "",
    `- **Task ID:** \`${task.id}\``,
    `- **Route:** \`${task.from}\` -> \`${task.to}\` (role: \`${task.role}\`, mode: \`${task.mode}\`)`,
    `- **Status:** \`${task.status}\``,
    `- **Working directory:** \`${task.cwd}\``,
    ...(task.model ? [`- **Target model:** \`${task.model}\``] : []),
    ...(task.targetSessionId ? [`- **Target session:** \`${task.targetSessionId}\``] : []),
    ...(task.contextRefs?.length ? [`- **Context references:** ${task.contextRefs.map((r) => `\`${r}\``).join(", ")}`] : []),
    "",
    "## Task Contract",
    "",
    task.prompt,
    "",
    "## Binding Boundaries",
    "",
    "- Do not run `git push`, publish, deploy, delete user data, spend money, or rotate credentials without explicit operator approval.",
    "- Never write secrets, tokens, keys, or private credentials into files, logs, or reports.",
    "- Separate verified evidence from inference; record any check that could not run as `NOT_RUN` with its reason.",
    "- Submit the final outcome, touched files, verification evidence, and residual risk via `mesh_report`.",
    "",
  ];
  if (task.reports && task.reports.length > 0) {
    lines.push("## Reports", "");
    for (const r of task.reports) {
      lines.push(`### ${r.at} - \`${r.reportedBy}\` (\`${r.status}\`)`, "");
      if (r.selfApprovalWarning) {
        lines.push("> **WARNING (Maker != Checker):** A review task was reported by the same client that originated it; independent verification is required.", "");
      }
      lines.push(r.summary, "");
      if (r.verification) lines.push(`- **Verification:** ${r.verification}`);
      if (r.artifacts?.length) lines.push(`- **Artifacts:** ${r.artifacts.map((a) => `\`${a}\``).join(", ")}`);
      if (r.residualRisk) lines.push(`- **Residual risk:** ${r.residualRisk}`);
      lines.push("");
    }
  }
  return `${lines.join("\n")}\n`;
}

export function writeInboxMessage(paths, targetClient, msg) {
  ensureDirs(paths);
  const dir = path.join(paths.inboxDir, VALID_CLIENTS.includes(targetClient) ? targetClient : "operator");
  fs.mkdirSync(dir, { recursive: true });
  const msgId = `msg_${Date.now()}_${randomBytes(3).toString("hex")}`;
  const full = {
    msgId,
    read: false,
    createdAt: new Date().toISOString(),
    ...msg,
  };
  atomicWriteText(path.join(dir, `${msgId}.json`), `${JSON.stringify(full, null, 2)}\n`);
  touchSignal(paths, { event: "inbox_message", targetClient, msgId, taskId: msg.taskId });
  return full;
}

export function listInbox(paths, client, { unreadOnly = true, markRead = false, limit = 20 } = {}) {
  ensureDirs(paths);
  if (!VALID_CLIENTS.includes(client)) {
    throw new Error(`Invalid client '${client}'. Expected one of: ${VALID_CLIENTS.join(", ")}`);
  }
  const dir = path.join(paths.inboxDir, client);
  if (!fs.existsSync(dir)) return [];
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .reverse();

  const items = [];
  for (const f of files) {
    const fullPath = path.join(dir, f);
    const parsed = readJsonSafe(fullPath, null);
    if (!parsed) continue;
    if (unreadOnly && parsed.read) continue;
    items.push(parsed);
    if (markRead && !parsed.read) {
      parsed.read = true;
      parsed.readAt = new Date().toISOString();
      atomicWriteText(fullPath, `${JSON.stringify(parsed, null, 2)}\n`);
    }
    if (items.length >= limit) break;
  }
  return items;
}

export function createTask(paths, input) {
  ensureDirs(paths);
  const from = input.from;
  const to = input.to;
  if (!VALID_CLIENTS.includes(from)) throw new Error(`Invalid 'from' client: ${from}`);
  if (!VALID_CLIENTS.includes(to)) throw new Error(`Invalid 'to' client: ${to}`);
  const role = input.role || "worker";
  if (!VALID_ROLES.includes(role)) throw new Error(`Invalid role: ${role}`);

  const now = new Date().toISOString();
  const id = `mesh_${now.slice(0, 10).replaceAll("-", "")}_${randomBytes(4).toString("hex")}`;
  const cleanTitle = redactText(String(input.title || "Untitled task")).text.slice(0, 160);
  const cleanPrompt = redactText(String(input.prompt || "")).text;
  if (cleanPrompt.trim() === "") throw new Error("Task prompt must not be empty.");

  const fileName = `${now.slice(0, 10)}-${id}-${slugify(cleanTitle)}.md`;
  const taskFile = path.join(paths.tasksDir, fileName);
  const logFile = path.join(paths.logsDir, `${id}.log`);
  const refs = input.context_refs || input.mneme_refs;

  const task = {
    id,
    title: cleanTitle,
    prompt: cleanPrompt,
    from,
    to,
    fromSessionId: input.from_session_id ? String(input.from_session_id) : undefined,
    targetSessionId: input.target_session_id ? String(input.target_session_id) : undefined,
    role,
    mode: input.mode || "inbox",
    model: input.model ? String(input.model) : undefined,
    scope: input.scope ? String(input.scope) : "default",
    cwd: String(input.cwd || process.cwd()),
    contextRefs: Array.isArray(refs) ? refs.map((x) => redactText(String(x)).text) : [],
    status: input.initialStatus || "pending",
    taskFile,
    logFile,
    workerPid: undefined,
    transportMeta: {},
    createdAt: now,
    updatedAt: now,
    reports: [],
  };

  atomicWriteText(taskFile, renderTaskMarkdown(task));
  const db = readJsonSafe(paths.tasksFile, { schemaVersion: 1, tasks: {} });
  db.tasks[id] = task;
  atomicWriteText(paths.tasksFile, `${JSON.stringify(db, null, 2)}\n`);
  appendReceipt(paths, { event: "task_created", taskId: id, from, to, role, mode: task.mode, status: task.status });
  touchSignal(paths, { event: "task_created", taskId: id, to });
  return task;
}

export function updateTask(paths, taskId, patch) {
  const db = readJsonSafe(paths.tasksFile, { schemaVersion: 1, tasks: {} });
  const task = db.tasks[taskId];
  if (!task) throw new Error(`Unknown task_id: ${taskId}`);
  Object.assign(task, patch, { updatedAt: new Date().toISOString() });
  db.tasks[taskId] = task;
  atomicWriteText(paths.tasksFile, `${JSON.stringify(db, null, 2)}\n`);
  atomicWriteText(task.taskFile, renderTaskMarkdown(task));
  touchSignal(paths, { event: "task_updated", taskId, status: task.status });
  return task;
}

export function addTaskReport(paths, input) {
  const db = readJsonSafe(paths.tasksFile, { schemaVersion: 1, tasks: {} });
  const task = db.tasks[input.task_id];
  if (!task) throw new Error(`Unknown task_id: ${input.task_id}`);

  const status = input.status || "completed";
  if (!VALID_TASK_STATUSES.includes(status)) {
    throw new Error(`Invalid status '${status}'. Expected one of: ${VALID_TASK_STATUSES.join(", ")}`);
  }
  const reportedBy = input.reported_by || task.to;
  const selfApprovalWarning = task.role === "reviewer" && reportedBy === task.from;

  const report = {
    at: new Date().toISOString(),
    reportedBy,
    status,
    summary: redactText(String(input.summary || "")).text,
    verification: input.verification ? redactText(String(input.verification)).text : undefined,
    artifacts: Array.isArray(input.artifacts) ? input.artifacts.map((a) => redactText(String(a)).text) : [],
    residualRisk: input.residual_risk ? redactText(String(input.residual_risk)).text : undefined,
    selfApprovalWarning,
  };

  task.reports = [...(task.reports || []), report];
  task.status = status;
  task.updatedAt = report.at;
  db.tasks[task.id] = task;
  atomicWriteText(paths.tasksFile, `${JSON.stringify(db, null, 2)}\n`);
  atomicWriteText(task.taskFile, renderTaskMarkdown(task));

  appendReceipt(paths, {
    event: "task_reported",
    taskId: task.id,
    from: task.from,
    to: task.to,
    reportedBy,
    status,
    selfApprovalWarning,
  });

  writeInboxMessage(paths, task.from, {
    kind: "task_report",
    taskId: task.id,
    from: reportedBy,
    to: task.from,
    title: task.title,
    status,
    summary: report.summary.slice(0, 600),
    taskFile: task.taskFile,
    selfApprovalWarning,
  });

  touchSignal(paths, { event: "task_reported", taskId: task.id, status });
  return { task, report };
}

export function getTask(paths, taskId) {
  const db = readJsonSafe(paths.tasksFile, { schemaVersion: 1, tasks: {} });
  const task = db.tasks[taskId];
  if (!task) return null;
  let logTail = "";
  try {
    if (task.logFile && fs.existsSync(task.logFile)) {
      logTail = redactText(fs.readFileSync(task.logFile, "utf8").slice(-2500)).text;
    }
  } catch {
    // ignore log read error
  }
  return {
    ...task,
    workerAlive: task.workerPid ? isPidAlive(task.workerPid) : false,
    logTail,
  };
}

export function listTasks(paths, { client, status, limit = 20 } = {}) {
  const db = readJsonSafe(paths.tasksFile, { schemaVersion: 1, tasks: {} });
  let items = Object.values(db.tasks || {});
  if (client) items = items.filter((t) => t.to === client || t.from === client);
  if (status) items = items.filter((t) => t.status === status);
  items.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  return items.slice(0, limit).map((t) => ({
    id: t.id,
    title: t.title,
    from: t.from,
    to: t.to,
    role: t.role,
    mode: t.mode,
    status: t.status,
    workerPid: t.workerPid,
    workerAlive: t.workerPid ? isPidAlive(t.workerPid) : false,
    taskFile: t.taskFile,
    updatedAt: t.updatedAt,
    reportCount: (t.reports || []).length,
  }));
}

/**
 * Zero-token OS event wait using fs.watch (never polls an LLM).
 * Resolves immediately when target task reaches a terminal state or when an unread
 * inbox message arrives for `client`.
 */
export function waitForEvent(paths, { taskId, client, timeoutSec = 300 } = {}) {
  ensureDirs(paths);
  const boundedSec = Math.max(1, Math.min(1800, Number(timeoutSec) || 300));

  const checkNow = () => {
    if (taskId) {
      const t = getTask(paths, taskId);
      if (t && TERMINAL_STATUSES.has(t.status)) {
        return { matched: true, reason: "task_terminal", task: t };
      }
    }
    if (client) {
      const msgs = listInbox(paths, client, { unreadOnly: true, markRead: false, limit: 10 });
      if (msgs.length > 0) {
        return { matched: true, reason: "inbox_message", messages: msgs };
      }
    }
    return null;
  };

  const immediate = checkNow();
  if (immediate) return Promise.resolve(immediate);

  return new Promise((resolve) => {
    let settled = false;
    const watchers = [];
    const cleanup = () => {
      for (const w of watchers) {
        try {
          w.close();
        } catch {
          // ignore
        }
      }
      clearTimeout(timer);
    };
    const finish = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const onChange = () => {
      const hit = checkNow();
      if (hit) finish(hit);
    };

    try {
      watchers.push(fs.watch(paths.runtimeDir, onChange));
      if (client && VALID_CLIENTS.includes(client)) {
        watchers.push(fs.watch(path.join(paths.inboxDir, client), onChange));
      }
    } catch {
      const fallback = setInterval(onChange, 1000);
      watchers.push({ close: () => clearInterval(fallback) });
    }

    const timer = setTimeout(() => {
      finish({
        matched: false,
        timed_out: true,
        timeout_sec: boundedSec,
        ...(taskId ? { task: getTask(paths, taskId) } : {}),
      });
    }, boundedSec * 1000);
  });
}
