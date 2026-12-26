import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactText, sanitizeSingleLine } from "./redact.mjs";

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

export const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const TASK_ID_RE = /^mesh_\d{8}_[0-9a-f]{8}$/u;
export const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

const LOCK_RETRY_MS = 25;
const LOCK_MAX_WAIT_MS = 4000;
const LOCK_STALE_MS = 15_000;

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function assertSafeKey(value, label) {
  if (typeof value !== "string" || value.length === 0 || FORBIDDEN_KEYS.has(value)) {
    throw new Error(`Invalid ${label}: forbidden or empty identifier.`);
  }
}

export function assertValidTaskId(taskId) {
  assertSafeKey(taskId, "task_id");
  if (!TASK_ID_RE.test(taskId)) {
    throw new Error(`Invalid task_id format: expected mesh_YYYYMMDD_<8-hex>.`);
  }
}

export function assertValidSessionId(sessionId, label = "session_id") {
  assertSafeKey(sessionId, label);
  if (!SESSION_ID_RE.test(sessionId)) {
    throw new Error(`Invalid ${label}: must match ${SESSION_ID_RE.source} and must not start with '-'.`);
  }
}

function toNullProtoMap(obj) {
  const map = Object.create(null);
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return map;
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    map[k] = v;
  }
  return map;
}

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

  const resolvedRuntime = path.resolve(runtimeDir);
  return {
    tasksDir: path.resolve(tasksDir),
    runtimeDir: resolvedRuntime,
    sessionsFile: path.join(resolvedRuntime, "sessions.json"),
    tasksFile: path.join(resolvedRuntime, "tasks.json"),
    receiptsFile: path.join(resolvedRuntime, "receipts.jsonl"),
    inboxDir: path.join(resolvedRuntime, "inbox"),
    logsDir: path.join(resolvedRuntime, "logs"),
    signalFile: path.join(resolvedRuntime, "events.signal"),
  };
}

function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(dirPath, 0o700);
    } catch {
      // best-effort chmod on non-owned parent
    }
  }
}

export function ensureDirs(paths) {
  fs.mkdirSync(paths.tasksDir, { recursive: true });
  ensurePrivateDir(paths.runtimeDir);
  ensurePrivateDir(paths.inboxDir);
  ensurePrivateDir(paths.logsDir);
  for (const client of VALID_CLIENTS) {
    ensurePrivateDir(path.join(paths.inboxDir, client));
  }
}

/**
 * Atomic file write with O_EXCL temp creation (prevents symlink clobber) and
 * restrictive POSIX file mode (0o600 by default).
 */
export function atomicWriteText(targetPath, content, { mode = 0o600 } = {}) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  let finalMode = mode;
  if (process.platform !== "win32") {
    try {
      const st = fs.lstatSync(targetPath);
      if (st.isFile()) {
        // Never loosen existing permissions; intersect with requested mode.
        finalMode = st.mode & 0o777 & mode;
        if (finalMode === 0) finalMode = 0o600;
      }
    } catch {
      // target does not exist yet
    }
  }

  const tmp = `${targetPath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  fs.writeFileSync(tmp, content, { encoding: "utf8", flag: "wx", mode: finalMode });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(tmp, finalMode);
    } catch {
      // ignore chmod errors on unsupported fs
    }
  }

  let lastErr;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.renameSync(tmp, targetPath);
      return;
    } catch (err) {
      lastErr = err;
      sleepMs(20 * (attempt + 1));
    }
  }
  try {
    fs.unlinkSync(tmp);
  } catch {
    // ignore cleanup error
  }
  throw lastErr;
}

/**
 * Short-lived O_EXCL file lock protecting concurrent read-modify-write cycles
 * across parallel MCP servers and spawned workers.
 */
export function withFileLock(targetFile, fn) {
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  const lockPath = `${targetFile}.lock`;
  const deadline = Date.now() + LOCK_MAX_WAIT_MS;
  let acquired = false;

  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for lock on ${path.basename(targetFile)}`);
      }
      sleepMs(LOCK_RETRY_MS);
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore unlock cleanup error
    }
  }
}

/**
 * Fail-closed JSON state loader:
 * - Returns fallback ONLY on ENOENT.
 * - Retries transient Windows EPERM/EBUSY/EACCES rename contention.
 * - Throws on corrupt JSON instead of silently wiping stored tasks or sessions.
 */
export function readJsonState(filePath, fallback) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error(`State file ${path.basename(filePath)} is not a JSON object.`);
      }
      return parsed;
    } catch (err) {
      if (err?.code === "ENOENT") return fallback;
      if (err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES") {
        sleepMs(20 * (attempt + 1));
        continue;
      }
      throw new Error(`Corrupt state file ${path.basename(filePath)}: ${err?.message || "parse error"}`);
    }
  }
  throw new Error(`Unable to read state file ${path.basename(filePath)} after retries.`);
}

function loadSessionsDb(filePath) {
  const raw = readJsonState(filePath, { schemaVersion: 1, sessions: {} });
  return { schemaVersion: 1, sessions: toNullProtoMap(raw.sessions) };
}

function loadTasksDb(filePath) {
  const raw = readJsonState(filePath, { schemaVersion: 1, tasks: {} });
  return { schemaVersion: 1, tasks: toNullProtoMap(raw.tasks) };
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
  return JSON.stringify(sanitizeSingleLine(val, 240));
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
  fs.appendFileSync(paths.receiptsFile, line, { encoding: "utf8", mode: 0o600 });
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
  const sessionId =
    input.session_id !== undefined
      ? String(input.session_id).trim()
      : `${client}-${randomBytes(4).toString("hex")}`;
  assertValidSessionId(sessionId, "session_id");

  return withFileLock(paths.sessionsFile, () => {
    const now = new Date().toISOString();
    const data = loadSessionsDb(paths.sessionsFile);
    const existing = Object.hasOwn(data.sessions, sessionId) ? data.sessions[sessionId] : undefined;
    const record = {
      sessionId,
      client,
      role,
      name: sanitizeSingleLine(input.name || `${client} ${role}`, 120),
      cwd: sanitizeSingleLine(input.cwd || process.cwd(), 300),
      model: input.model ? sanitizeSingleLine(input.model, 80) : undefined,
      pid: Number.isInteger(input.pid) ? input.pid : process.pid,
      capabilities: Array.isArray(input.capabilities)
        ? input.capabilities.map((c) => sanitizeSingleLine(c, 48)).filter(Boolean).slice(0, 20)
        : [],
      registeredAt: existing?.registeredAt || now,
      lastSeenAt: now,
    };
    data.sessions[sessionId] = record;
    atomicWriteText(paths.sessionsFile, `${JSON.stringify(data, null, 2)}\n`);
    touchSignal(paths, { event: "session_registered", client, sessionId });
    return record;
  });
}

export function listRegisteredSessions(paths) {
  const data = loadSessionsDb(paths.sessionsFile);
  const list = Object.values(data.sessions).map((s) => ({
    ...s,
    pidAlive: isPidAlive(s.pid),
  }));
  list.sort((a, b) => (a.lastSeenAt < b.lastSeenAt ? 1 : -1));
  return list;
}

function renderTaskMarkdown(task) {
  const safeTitle = sanitizeSingleLine(task.title, 160);
  const safeCwd = sanitizeSingleLine(task.cwd, 300);
  const safeModel = task.model ? sanitizeSingleLine(task.model, 80) : "";
  const safeTargetSession = task.targetSessionId ? sanitizeSingleLine(task.targetSessionId, 128) : "";
  const lines = [
    "---",
    `id: ${yamlString(task.id)}`,
    `title: ${yamlString(safeTitle)}`,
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
    `# ${safeTitle}`,
    "",
    `- **Task ID:** \`${task.id}\``,
    `- **Route:** \`${task.from}\` -> \`${task.to}\` (role: \`${task.role}\`, mode: \`${task.mode}\`)`,
    `- **Status:** \`${task.status}\``,
    `- **Working directory:** \`${safeCwd}\``,
    ...(safeModel ? [`- **Target model:** \`${safeModel}\``] : []),
    ...(safeTargetSession ? [`- **Target session:** \`${safeTargetSession}\``] : []),
    ...(task.contextRefs?.length
      ? [`- **Context references:** ${task.contextRefs.map((r) => `\`${sanitizeSingleLine(r, 200)}\``).join(", ")}`]
      : []),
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
      lines.push(`### ${r.at} - \`${sanitizeSingleLine(r.reportedBy, 32)}\` (\`${r.status}\`)`, "");
      if (r.selfApprovalWarning) {
        lines.push(
          "> **WARNING (Maker != Checker):** A review task was reported by the same client that originated it; independent verification is required.",
          "",
        );
      }
      lines.push(r.summary, "");
      if (r.verification) lines.push(`- **Verification:** ${sanitizeSingleLine(r.verification, 400)}`);
      if (r.artifacts?.length) {
        lines.push(`- **Artifacts:** ${r.artifacts.map((a) => `\`${sanitizeSingleLine(a, 240)}\``).join(", ")}`);
      }
      if (r.residualRisk) lines.push(`- **Residual risk:** ${sanitizeSingleLine(r.residualRisk, 400)}`);
      lines.push("");
    }
  }
  return `${lines.join("\n")}\n`;
}

export function writeInboxMessage(paths, targetClient, msg) {
  ensureDirs(paths);
  const safeClient = VALID_CLIENTS.includes(targetClient) ? targetClient : "operator";
  const dir = path.join(paths.inboxDir, safeClient);
  ensurePrivateDir(dir);
  const msgId = `msg_${Date.now()}_${randomBytes(3).toString("hex")}`;
  const full = {
    msgId,
    read: false,
    createdAt: new Date().toISOString(),
    ...msg,
  };
  atomicWriteText(path.join(dir, `${msgId}.json`), `${JSON.stringify(full, null, 2)}\n`);
  touchSignal(paths, { event: "inbox_message", targetClient: safeClient, msgId, taskId: msg.taskId });
  return full;
}

export function listInbox(paths, client, { unreadOnly = true, markRead = false, limit = 20 } = {}) {
  ensureDirs(paths);
  if (!VALID_CLIENTS.includes(client)) {
    throw new Error(`Invalid client '${client}'. Expected one of: ${VALID_CLIENTS.join(", ")}`);
  }
  const dir = path.join(paths.inboxDir, client);
  const readFn = () => {
    if (!fs.existsSync(dir)) return [];
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .reverse();

    const items = [];
    for (const f of files) {
      const fullPath = path.join(dir, f);
      let parsed;
      try {
        parsed = readJsonState(fullPath, null);
      } catch {
        continue;
      }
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
  };
  return markRead ? withFileLock(path.join(dir, ".inbox"), readFn) : readFn();
}

export function createTask(paths, input) {
  ensureDirs(paths);
  const from = input.from;
  const to = input.to;
  if (!VALID_CLIENTS.includes(from)) throw new Error(`Invalid 'from' client: ${from}`);
  if (!VALID_CLIENTS.includes(to)) throw new Error(`Invalid 'to' client: ${to}`);
  const role = input.role || "worker";
  if (!VALID_ROLES.includes(role)) throw new Error(`Invalid role: ${role}`);

  if (input.from_session_id !== undefined) {
    assertValidSessionId(String(input.from_session_id), "from_session_id");
  }
  if (input.target_session_id !== undefined) {
    assertValidSessionId(String(input.target_session_id), "target_session_id");
  }

  const now = new Date().toISOString();
  const id = `mesh_${now.slice(0, 10).replaceAll("-", "")}_${randomBytes(4).toString("hex")}`;
  const cleanTitle = sanitizeSingleLine(input.title || "Untitled task", 160);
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
    model: input.model ? sanitizeSingleLine(input.model, 80) : undefined,
    scope: input.scope ? sanitizeSingleLine(input.scope, 80) : "default",
    cwd: sanitizeSingleLine(input.cwd || process.cwd(), 300),
    contextRefs: Array.isArray(refs) ? refs.map((x) => sanitizeSingleLine(x, 200)).filter(Boolean).slice(0, 40) : [],
    status: input.initialStatus || "pending",
    taskFile,
    logFile,
    workerPid: undefined,
    transportMeta: {},
    createdAt: now,
    updatedAt: now,
    reports: [],
  };

  return withFileLock(paths.tasksFile, () => {
    atomicWriteText(taskFile, renderTaskMarkdown(task), { mode: 0o644 });
    const db = loadTasksDb(paths.tasksFile);
    db.tasks[id] = task;
    atomicWriteText(paths.tasksFile, `${JSON.stringify(db, null, 2)}\n`);
    appendReceipt(paths, { event: "task_created", taskId: id, from, to, role, mode: task.mode, status: task.status });
    touchSignal(paths, { event: "task_created", taskId: id, to });
    return task;
  });
}

export function updateTask(paths, taskId, patch) {
  assertValidTaskId(taskId);
  return withFileLock(paths.tasksFile, () => {
    const db = loadTasksDb(paths.tasksFile);
    if (!Object.hasOwn(db.tasks, taskId)) throw new Error(`Unknown task_id: ${taskId}`);
    const task = db.tasks[taskId];
    Object.assign(task, patch, { updatedAt: new Date().toISOString() });
    db.tasks[taskId] = task;
    atomicWriteText(paths.tasksFile, `${JSON.stringify(db, null, 2)}\n`);
    atomicWriteText(task.taskFile, renderTaskMarkdown(task), { mode: 0o644 });
    touchSignal(paths, { event: "task_updated", taskId, status: task.status });
    return task;
  });
}

export function addTaskReport(paths, input) {
  assertValidTaskId(input.task_id);
  const status = input.status || "completed";
  if (!VALID_TASK_STATUSES.includes(status)) {
    throw new Error(`Invalid status '${status}'. Expected one of: ${VALID_TASK_STATUSES.join(", ")}`);
  }
  if (input.reported_by !== undefined && !VALID_CLIENTS.includes(input.reported_by)) {
    throw new Error(`Invalid reported_by '${input.reported_by}'. Expected one of: ${VALID_CLIENTS.join(", ")}`);
  }

  return withFileLock(paths.tasksFile, () => {
    const db = loadTasksDb(paths.tasksFile);
    if (!Object.hasOwn(db.tasks, input.task_id)) throw new Error(`Unknown task_id: ${input.task_id}`);
    const task = db.tasks[input.task_id];
    const reportedBy = input.reported_by || task.to;
    const selfApprovalWarning = task.role === "reviewer" && reportedBy === task.from;

    const report = {
      at: new Date().toISOString(),
      reportedBy,
      status,
      summary: redactText(String(input.summary || "")).text,
      verification: input.verification ? sanitizeSingleLine(input.verification, 400) : undefined,
      artifacts: Array.isArray(input.artifacts)
        ? input.artifacts.map((a) => sanitizeSingleLine(a, 240)).filter(Boolean).slice(0, 40)
        : [],
      residualRisk: input.residual_risk ? sanitizeSingleLine(input.residual_risk, 400) : undefined,
      selfApprovalWarning,
    };

    task.reports = [...(task.reports || []), report];
    task.status = status;
    task.updatedAt = report.at;
    db.tasks[task.id] = task;
    atomicWriteText(paths.tasksFile, `${JSON.stringify(db, null, 2)}\n`);
    atomicWriteText(task.taskFile, renderTaskMarkdown(task), { mode: 0o644 });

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
  });
}

function readFileTail(filePath, maxBytes = 8192) {
  let fd;
  try {
    const st = fs.statSync(filePath);
    if (st.size <= 0) return "";
    const bytesToRead = Math.min(st.size, maxBytes);
    const start = st.size - bytesToRead;
    const buf = Buffer.alloc(bytesToRead);
    fd = fs.openSync(filePath, "r");
    const n = fs.readSync(fd, buf, 0, bytesToRead, start);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export function getTask(paths, taskId) {
  if (typeof taskId !== "string" || !TASK_ID_RE.test(taskId)) return null;
  const db = loadTasksDb(paths.tasksFile);
  if (!Object.hasOwn(db.tasks, taskId)) return null;
  const task = db.tasks[taskId];
  const logTail = task.logFile ? redactText(readFileTail(task.logFile, 8192)).text.slice(-2500) : "";
  return {
    ...task,
    workerAlive: task.workerPid ? isPidAlive(task.workerPid) : false,
    logTail,
  };
}

export function listTasks(paths, { client, status, limit = 20 } = {}) {
  const db = loadTasksDb(paths.tasksFile);
  let items = Object.values(db.tasks);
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
  if (taskId !== undefined) assertValidTaskId(taskId);
  if (client !== undefined && !VALID_CLIENTS.includes(client)) {
    throw new Error(`Invalid client '${client}'. Expected one of: ${VALID_CLIENTS.join(", ")}`);
  }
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
      try {
        const hit = checkNow();
        if (hit) finish(hit);
      } catch {
        // transient lock or write; wait for next signal
      }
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
