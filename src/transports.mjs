import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { cleanWorkerEnv, createStreamRedactor, redactText } from "./redact.mjs";
import {
  addTaskReport,
  assertValidSessionId,
  getTask,
  TERMINAL_STATUSES,
  updateTask,
  writeInboxMessage,
} from "./store.mjs";

const execFileAsync = promisify(execFile);

export const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,79}$/u;
const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const MAX_CAPTURE_CHARS = 65_536;
const DEFAULT_MAX_ACTIVE_SPAWNS = 16;

let activeSpawns = 0;

export function assertValidModel(model) {
  if (typeof model !== "string" || !MODEL_RE.test(model)) {
    throw new Error(`Invalid model identifier: must match ${MODEL_RE.source} and must not start with '-'.`);
  }
}

export function assertSafeCwd(cwd, { mustExist = false } = {}) {
  if (typeof cwd !== "string" || cwd.trim().length === 0 || /[\0\r\n]/u.test(cwd) || cwd.startsWith("-")) {
    throw new Error("Invalid working directory (cwd).");
  }
  if (mustExist) {
    const resolved = path.resolve(cwd);
    let st;
    try {
      st = fs.statSync(resolved);
    } catch {
      throw new Error("Working directory (cwd) does not exist.");
    }
    if (!st.isDirectory()) {
      throw new Error("Working directory (cwd) is not a directory.");
    }
    return resolved;
  }
  return cwd;
}

/**
 * Validates ANTIGRAVITY_LS_ADDRESS strictly as a loopback host:port (127.0.0.1, localhost, or [::1])
 * with no credentials, path, query, or fragment to prevent SSRF and CSRF header exfiltration.
 */
export function buildLoopbackEndpoint(rawAddress, endpointPath) {
  if (typeof rawAddress !== "string") {
    throw new Error("Invalid ANTIGRAVITY_LS_ADDRESS: expected host:port.");
  }
  const trimmed = rawAddress.trim();
  if (!trimmed || /[\s/@?#\0]/u.test(trimmed)) {
    throw new Error("Invalid ANTIGRAVITY_LS_ADDRESS: unexpected URL characters.");
  }
  let parsed;
  try {
    parsed = new URL(`http://${trimmed}`);
  } catch {
    throw new Error("Invalid ANTIGRAVITY_LS_ADDRESS: malformed address.");
  }
  if (!ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error("Refused non-loopback ANTIGRAVITY_LS_ADDRESS: only 127.0.0.1, localhost, or [::1] is permitted.");
  }
  const portNum = Number.parseInt(parsed.port, 10);
  if (!/^\d+$/u.test(parsed.port) || portNum < 1 || portNum > 65535) {
    throw new Error("Invalid ANTIGRAVITY_LS_ADDRESS: explicit numeric port (1..65535) required.");
  }
  if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new Error("Invalid ANTIGRAVITY_LS_ADDRESS: authority-only host:port required.");
  }
  return `http://${parsed.host}${endpointPath}`;
}

function appendBounded(current, chunk, maxChars = MAX_CAPTURE_CHARS) {
  const combined = current + chunk;
  return combined.length > maxChars ? combined.slice(-maxChars) : combined;
}

function findOnPath(names, env = process.env, platform = process.platform) {
  const pathEnv = env.PATH || env.Path || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  // On Windows, shell:false cannot execute .cmd/.bat shims (Node >=22 throws EINVAL);
  // only discover native .exe binaries on PATH.
  const exts = platform === "win32" ? [".EXE"] : [""];
  for (const dir of dirs) {
    for (const name of names) {
      if (path.extname(name)) {
        const direct = path.join(dir, name);
        if (fs.existsSync(direct)) return direct;
      } else {
        for (const ext of exts) {
          const candidate = path.join(dir, platform === "win32" ? `${name}${ext.toLowerCase()}` : name);
          if (fs.existsSync(candidate)) return candidate;
          if (platform === "win32") {
            const upper = path.join(dir, `${name}${ext.toUpperCase()}`);
            if (fs.existsSync(upper)) return upper;
          }
        }
      }
    }
  }
  return "";
}

function firstExisting(candidates) {
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return "";
}

/**
 * Cross-platform (Windows / macOS / Linux) binary discovery using env overrides,
 * PATH lookup, and standard vendor installation locations. Zero machine-specific literals.
 */
export function resolveBinaries(env = process.env, platform = process.platform) {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const appData = env.APPDATA || path.join(home, "AppData", "Roaming");

  const claudeBin = firstExisting([
    env.HARNESS_MESH_CLAUDE_BIN,
    platform === "win32" ? path.join(home, ".local", "bin", "claude.exe") : path.join(home, ".local", "bin", "claude"),
    findOnPath(platform === "win32" ? ["claude.exe", "claude"] : ["claude"], env, platform),
  ]);

  // Prefer Node entrypoint for npm-installed Codex on Windows to avoid .cmd quoting bugs.
  const codexJs = firstExisting([
    env.HARNESS_MESH_CODEX_JS,
    platform === "win32" ? path.join(appData, "npm", "node_modules", "@openai", "codex", "bin", "codex.js") : "",
  ]);
  const codexBin = firstExisting([
    env.HARNESS_MESH_CODEX_BIN,
    codexJs ? "" : findOnPath(platform === "win32" ? ["codex.exe"] : ["codex"], env, platform),
  ]);

  const agyCandidates = [
    env.HARNESS_MESH_AGY_BIN,
    findOnPath(platform === "win32" ? ["agy.exe", "agy"] : ["agy"], env, platform),
    platform === "win32" ? path.join(localAppData, "Google", "AntigravityCLI", "bin", "agy.exe") : "",
    platform !== "win32" ? path.join(home, ".local", "bin", "agy") : "",
  ];
  const agyBin = firstExisting(agyCandidates);

  return {
    nodeBin: process.execPath,
    claudeBin,
    claudeAvailable: Boolean(claudeBin),
    codexJs,
    codexBin,
    codexAvailable: Boolean(codexJs || codexBin),
    agyBin,
    agyAvailable: Boolean(agyBin),
    antigravityIdeAvailable: Boolean(env.ANTIGRAVITY_LS_ADDRESS && env.ANTIGRAVITY_CSRF_TOKEN),
  };
}

function codexInvocation(bins, subArgs) {
  if (bins.codexJs) {
    return { command: bins.nodeBin, args: [bins.codexJs, ...subArgs] };
  }
  if (bins.codexBin) {
    return { command: bins.codexBin, args: subArgs };
  }
  throw new Error("Codex CLI not found. Install @openai/codex or set HARNESS_MESH_CODEX_BIN / HARNESS_MESH_CODEX_JS.");
}

export function buildWorkerBrief(task) {
  return [
    `[HARNESS-MESH TASK ${task.id}]`,
    `Route: ${task.from} -> ${task.to} (role: ${task.role})`,
    `Title: ${task.title}`,
    `Contract file: ${task.taskFile}`,
    `Scope: ${task.scope}`,
    ...(task.contextRefs?.length ? [`Context refs: ${task.contextRefs.join(", ")}`] : []),
    "",
    "INSTRUCTIONS:",
    task.prompt,
    "",
    "MANDATORY BOUNDARIES:",
    "- Do not run git push, publish, deploy, delete user data, spend money, or print secrets without explicit operator approval.",
    `- Report completion with verification evidence via harness-mesh mesh_report (task_id: ${task.id}) or concise final answer.`,
  ].join("\n");
}

/**
 * Discovers live/recent sessions across Claude Code, Codex, and Antigravity (fail-soft, metadata only).
 */
export async function discoverLivePeers(env = process.env, platform = process.platform, options = {}) {
  const bins = resolveBinaries(env, platform);
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const fetchImpl = options.fetchImpl || fetch;
  const result = {
    binaries: {
      claude: bins.claudeAvailable,
      codex: bins.codexAvailable,
      agy: bins.agyAvailable,
      antigravityIdeApi: bins.antigravityIdeAvailable,
    },
    claudeCode: { available: bins.claudeAvailable, sessions: [] },
    codex: { available: bins.codexAvailable, recentSessions: [] },
    antigravity: { available: bins.antigravityIdeAvailable || bins.agyAvailable, conversations: [] },
  };

  if (bins.claudeAvailable) {
    try {
      const { stdout } = await execFileAsync(bins.claudeBin, ["agents", "--json"], {
        timeout: 5000,
        windowsHide: true,
        env: cleanWorkerEnv(env),
      });
      const parsed = JSON.parse(stdout || "[]");
      if (Array.isArray(parsed)) {
        result.claudeCode.sessions = parsed.map((s) => ({
          id: s.id,
          sessionId: s.sessionId,
          pid: s.pid,
          kind: s.kind,
          name: s.name,
          status: s.status || s.state,
          cwd: s.cwd,
        }));
      }
    } catch (err) {
      result.claudeCode.note = `claude agents probe skipped: ${err?.code || "error"}`;
    }
  }

  try {
    const codexSessRoot = path.join(home, ".codex", "sessions");
    if (fs.existsSync(codexSessRoot)) {
      const found = [];
      const walk = (dir, depth) => {
        if (depth > 4) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full, depth + 1);
          else if (entry.name.endsWith(".jsonl")) {
            const st = fs.statSync(full);
            const idMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/iu.exec(entry.name);
            found.push({
              threadId: idMatch ? idMatch[1] : entry.name.replace(/\.jsonl$/u, ""),
              updatedAt: st.mtime.toISOString(),
            });
          }
        }
      };
      walk(codexSessRoot, 0);
      found.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
      result.codex.recentSessions = found.slice(0, 8);
    }
  } catch {
    // fail-soft
  }

  if (bins.antigravityIdeAvailable) {
    try {
      const url = buildLoopbackEndpoint(env.ANTIGRAVITY_LS_ADDRESS, "/product.v1.ConversationService/ListConversations");
      const resp = await fetchImpl(url, {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": env.ANTIGRAVITY_CSRF_TOKEN,
        },
        body: JSON.stringify({ pageSize: 10, includeArchived: false }),
        signal: AbortSignal.timeout(4000),
      });
      if (resp.ok) {
        const data = await resp.json();
        result.antigravity.conversations = (data.conversations || []).map((c) => ({
          id: c.id,
          title: c.annotations?.title || c.state?.summary || "",
          runState: c.state?.runState || "UNKNOWN",
          updateTime: c.state?.updateTime,
          tags: c.metadata?.tags || [],
        }));
      }
    } catch (err) {
      result.antigravity.note = `ConversationService unreachable: ${redactText(err?.message || "error").text.slice(0, 160)}`;
    }
  } else {
    try {
      const brainRoot = path.join(home, ".gemini", "antigravity", "brain");
      if (fs.existsSync(brainRoot)) {
        const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
        const recent = [];
        for (const entry of fs.readdirSync(brainRoot, { withFileTypes: true })) {
          if (!entry.isDirectory() || !uuidRe.test(entry.name)) continue;
          const logFile = path.join(brainRoot, entry.name, ".system_generated", "logs", "transcript.jsonl");
          let mtime;
          try {
            mtime = fs.statSync(fs.existsSync(logFile) ? logFile : path.join(brainRoot, entry.name)).mtime;
          } catch {
            continue;
          }
          recent.push({ id: entry.name, updatedAt: mtime.toISOString(), source: "brain-metadata" });
        }
        recent.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
        result.antigravity.conversations = recent.slice(0, 8);
      }
    } catch {
      // fail-soft
    }
    result.antigravity.note = "ANTIGRAVITY_LS_ADDRESS not set in MCP host env; showing brain UUID metadata + registered sessions.";
  }

  return result;
}

export function buildSpawnSpec(task, bins, { backgroundSession = false } = {}) {
  const brief = buildWorkerBrief(task);
  assertSafeCwd(task.cwd, { mustExist: false });
  if (task.model) assertValidModel(task.model);
  if (task.targetSessionId) assertValidSessionId(task.targetSessionId, "target_session_id");

  if (task.to === "claude-code") {
    if (!bins.claudeAvailable) {
      throw new Error("Claude Code binary not found. Install claude or set HARNESS_MESH_CLAUDE_BIN.");
    }
    const args = [];
    if (backgroundSession) {
      args.push("--bg");
      if (task.targetSessionId) args.push("--resume", task.targetSessionId);
      if (task.model) args.push("--model", task.model);
      args.push("--name", `mesh-${task.id.slice(-8)}`);
      args.push("--", brief);
      return { command: bins.claudeBin, args, stdin: undefined, modeLabel: "claude-bg", parseMode: "plain" };
    }
    args.push("-p", "--output-format", "json");
    if (task.targetSessionId) args.push("--resume", task.targetSessionId);
    if (task.model) args.push("--model", task.model);
    args.push("--", brief);
    return { command: bins.claudeBin, args, stdin: undefined, modeLabel: "claude-print", parseMode: "claude-json" };
  }

  if (task.to === "codex") {
    const subArgs = ["exec"];
    if (task.targetSessionId) {
      subArgs.push("resume", "--", task.targetSessionId, brief);
    } else {
      subArgs.push("-C", task.cwd);
      if (task.model) subArgs.push("-m", task.model);
      subArgs.push("--", brief);
    }
    const inv = codexInvocation(bins, subArgs);
    return { command: inv.command, args: inv.args, stdin: undefined, modeLabel: "codex-exec", parseMode: "plain" };
  }

  if (task.to === "antigravity") {
    if (!bins.agyAvailable) {
      throw new Error("Antigravity CLI (agy) not found. Install agy or set HARNESS_MESH_AGY_BIN.");
    }
    const model = task.model || "gemini-4-neon-high";
    assertValidModel(model);
    const args = [
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--model",
      model,
      "--mode",
      "auto",
      "--print-timeout",
      "1800s",
    ];
    if (task.targetSessionId) args.push("--conversation", task.targetSessionId);
    const stdin = `${JSON.stringify({ event: "user", message: { content: brief } })}\n`;
    return {
      command: bins.agyBin,
      args,
      stdin,
      extraEnv: { AGY_CLI_DISABLE_AUTO_UPDATE: "true", AGY_CLI_HIDE_ACCOUNT_INFO: "1" },
      modeLabel: "agy-stream-json",
      parseMode: "agy-ndjson",
    };
  }

  throw new Error(`Spawn mode is not supported for target '${task.to}'. Use mode='inbox'.`);
}

function extractSummaryFromLog(rawOutput, parseMode) {
  const clean = redactText(rawOutput).text.trim();
  if (!clean) return "(empty worker output)";
  if (parseMode === "agy-ndjson") {
    for (const line of clean.split(/\r?\n/u).reverse()) {
      try {
        const obj = JSON.parse(line);
        if (obj.event === "result" && typeof obj.result?.response === "string") {
          return obj.result.response.slice(0, 1500);
        }
      } catch {
        // continue
      }
    }
  }
  if (parseMode === "claude-json") {
    try {
      const obj = JSON.parse(clean);
      if (typeof obj.result === "string") return obj.result.slice(0, 1500);
    } catch {
      // fall through
    }
  }
  return clean.slice(-1500);
}

export async function dispatchViaTransport(paths, task, options = {}) {
  const env = options.env || process.env;
  const bins = options.bins || resolveBinaries(env);
  const mode = task.mode || "inbox";

  if (mode === "inbox") {
    const msg = writeInboxMessage(paths, task.to, {
      kind: "task_assigned",
      taskId: task.id,
      from: task.from,
      to: task.to,
      role: task.role,
      title: task.title,
      taskFile: task.taskFile,
      scope: task.scope,
      promptPreview: task.prompt.slice(0, 400),
    });
    updateTask(paths, task.id, { status: "queued", transportMeta: { mode: "inbox", msgId: msg.msgId } });
    return { dispatched: true, mode: "inbox", msgId: msg.msgId };
  }

  if (mode === "queue") {
    if (task.to !== "codex") {
      throw new Error("mode='queue' is specific to target 'codex'. Use 'inbox', 'spawn', or 'ide' for other targets.");
    }
    if (!task.targetSessionId) {
      throw new Error("mode='queue' requires target_session_id (Codex thread UUID or exact session name).");
    }
    assertValidSessionId(task.targetSessionId, "target_session_id");
    const safeCwd = assertSafeCwd(task.cwd, { mustExist: true });
    const brief = buildWorkerBrief(task);
    const inv = codexInvocation(bins, ["queue", "--thread", task.targetSessionId, "--message", brief, "--resume"]);
    const runner = options.execRunner || execFileAsync;
    const { stdout, stderr } = await runner(inv.command, inv.args, {
      cwd: safeCwd,
      env: cleanWorkerEnv(env),
      timeout: 30_000,
      windowsHide: true,
    });
    updateTask(paths, task.id, {
      status: "queued",
      transportMeta: {
        mode: "codex-queue",
        threadId: task.targetSessionId,
        note: redactText(`${stdout || ""} ${stderr || ""}`).text.trim().slice(0, 400),
      },
    });
    return { dispatched: true, mode: "queue", threadId: task.targetSessionId };
  }

  if (mode === "ide") {
    if (task.to !== "antigravity") {
      throw new Error("mode='ide' is specific to target 'antigravity'.");
    }
    if (!bins.antigravityIdeAvailable) {
      throw new Error(
        "Antigravity IDE ConversationService is only reachable from inside an Antigravity process with ANTIGRAVITY_LS_ADDRESS. From Claude Code or Codex, use mode='spawn' (agy CLI) or mode='inbox'.",
      );
    }
    if (task.model) assertValidModel(task.model);
    const url = buildLoopbackEndpoint(env.ANTIGRAVITY_LS_ADDRESS, "/product.v1.ConversationService/CreateConversation");
    const fetchImpl = options.fetchImpl || fetch;
    const payload = {
      title: `[Mesh] ${task.title}`.slice(0, 100),
      model: task.model || "pro",
      tags: ["harness-mesh", task.id],
      prompt: [{ text: buildWorkerBrief(task) }],
      ...(env.ANTIGRAVITY_PROJECT_ID ? { projectId: env.ANTIGRAVITY_PROJECT_ID } : {}),
    };
    const resp = await fetchImpl(url, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": env.ANTIGRAVITY_CSRF_TOKEN,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    if (!resp.ok) {
      throw new Error(`ConversationService/CreateConversation returned HTTP ${resp.status}`);
    }
    const created = await resp.json();
    const conversationId = created?.conversation?.id || "";
    updateTask(paths, task.id, {
      status: "running",
      targetSessionId: conversationId || task.targetSessionId,
      transportMeta: { mode: "antigravity-ide", conversationId },
    });
    return { dispatched: true, mode: "ide", conversationId };
  }

  if (mode === "spawn") {
    const maxActive = Number.isInteger(options.maxActiveSpawns) ? options.maxActiveSpawns : DEFAULT_MAX_ACTIVE_SPAWNS;
    if (activeSpawns >= maxActive) {
      throw new Error(`Concurrent spawn limit reached (${maxActive}). Wait for active workers to finish.`);
    }
    const safeCwd = assertSafeCwd(task.cwd, { mustExist: true });
    const spec =
      options.spawnSpec ||
      buildSpawnSpec({ ...task, cwd: safeCwd }, bins, { backgroundSession: options.backgroundSession === true });
    const spawnImpl = options.spawnImpl || spawn;
    const childEnv = cleanWorkerEnv(env, spec.extraEnv || {});
    const logStream = fs.createWriteStream(task.logFile, { flags: "a", mode: 0o600 });
    logStream.on("error", () => {});

    activeSpawns += 1;
    let released = false;
    const releaseSpawn = () => {
      if (!released) {
        released = true;
        activeSpawns = Math.max(0, activeSpawns - 1);
      }
    };

    let child;
    try {
      child = spawnImpl(spec.command, spec.args, {
        cwd: safeCwd,
        env: childEnv,
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      releaseSpawn();
      const safeErr = redactText(err?.message || String(err)).text;
      logStream.end(`\n[spawn error] ${safeErr}\n`);
      throw new Error(`Worker spawn failed (${spec.modeLabel}): ${safeErr}`);
    }
    child.stdin?.on("error", () => {});

    const stdoutRedactor = createStreamRedactor();
    const stderrRedactor = createStreamRedactor();
    let stdoutTail = "";
    let stderrTail = "";
    let spawnErrored = false;

    child.once("error", (err) => {
      spawnErrored = true;
      releaseSpawn();
      const safeErr = redactText(err?.message || String(err)).text;
      logStream.end(`\n[spawn error] ${safeErr}\n`);
      addTaskReport(paths, {
        task_id: task.id,
        reported_by: task.to,
        status: "failed",
        summary: `Worker spawn failed (${spec.modeLabel}): ${safeErr}`,
      });
    });

    child.stdout?.on("data", (chunk) => {
      const safe = stdoutRedactor.push(chunk);
      if (safe) {
        stdoutTail = appendBounded(stdoutTail, safe);
        logStream.write(safe);
      }
    });
    child.stderr?.on("data", (chunk) => {
      const safe = stderrRedactor.push(chunk);
      if (safe) {
        stderrTail = appendBounded(stderrTail, safe);
        logStream.write(`[stderr] ${safe}`);
      }
    });

    if (spec.stdin !== undefined) {
      child.stdin?.end(spec.stdin, "utf8");
    } else {
      child.stdin?.end();
    }

    child.once("close", (code) => {
      releaseSpawn();
      if (spawnErrored) return;
      const outRest = stdoutRedactor.flush();
      if (outRest) {
        stdoutTail = appendBounded(stdoutTail, outRest);
        logStream.write(outRest);
      }
      const errRest = stderrRedactor.flush();
      if (errRest) {
        stderrTail = appendBounded(stderrTail, errRest);
        logStream.write(`[stderr] ${errRest}`);
      }
      logStream.end(`\n[exit code: ${code}]\n`);
      const latest = getTask(paths, task.id);
      if (latest && TERMINAL_STATUSES.has(latest.status)) return;
      const summary =
        code === 0
          ? extractSummaryFromLog(stdoutTail, spec.parseMode)
          : `Worker exited with code ${code}. Tail: ${redactText(stderrTail || stdoutTail).text.slice(-800)}`;
      try {
        addTaskReport(paths, {
          task_id: task.id,
          reported_by: task.to,
          status: code === 0 ? "completed" : "failed",
          summary,
          verification: `Worker process (${spec.modeLabel}) exited with code ${code}; log: ${task.logFile}`,
        });
      } catch {
        // task already finalized
      }
    });

    updateTask(paths, task.id, {
      status: "running",
      workerPid: child.pid,
      transportMeta: { mode: spec.modeLabel, pid: child.pid },
    });

    return {
      dispatched: true,
      mode: "spawn",
      transport: spec.modeLabel,
      workerPid: child.pid,
      logFile: task.logFile,
    };
  }

  throw new Error(`Unknown dispatch mode '${mode}'. Expected: inbox, spawn, queue, ide.`);
}
