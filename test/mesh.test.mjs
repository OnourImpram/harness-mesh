import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createMeshExecutor, parseBoolFlag, parseCliArgs, runDoctor } from "../bin/harness-mesh.mjs";
import { applyAntigravityConfig, buildInitPlan, quoteArg } from "../src/init.mjs";
import { MESH_TOOLS, serveStdio } from "../src/mcp.mjs";
import { cleanWorkerEnv, createStreamRedactor, redactText, stripPrivateTags } from "../src/redact.mjs";
import {
  addTaskReport,
  createTask,
  defaultRuntimeDir,
  getTask,
  listInbox,
  listRegisteredSessions,
  listTasks,
  registerSession,
  resolvePaths,
  waitForEvent,
} from "../src/store.mjs";
import { buildLoopbackEndpoint, buildSpawnSpec, discoverLivePeers, dispatchViaTransport } from "../src/transports.mjs";

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), "..");
const BIN_PATH = path.join(REPO_ROOT, "bin", "harness-mesh.mjs");

function makeTempPaths(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-mesh-test-"));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    paths: resolvePaths({
      tasksDir: path.join(root, "tasks"),
      runtimeDir: path.join(root, "runtime"),
    }),
  };
}

// Synthetic secret builders (constructed at runtime so test source contains zero literal secrets)
function fakeAnthropicKey() {
  return ["sk", "ant", "testkey0123456789abcdef"].join("-");
}
function fakeGithubToken() {
  return ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
}
function fakeBearer() {
  return `${"Bearer"} ${"AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"}`;
}
function fakePemHeader() {
  return ["-----BEGIN", "PRIVATE", "KEY-----"].join(" ");
}
function fakePemFooter() {
  return ["-----END", "PRIVATE", "KEY-----"].join(" ");
}
function fakeCsrfToken() {
  return ["csrf", "fixture", "token", "0123456789"].join("-");
}

test("redact: strips nested and unclosed <private> tags linearly and redacts secret classes", () => {
  const nested = "start <private>outer <private>inner</private> tail</private> end";
  assert.equal(stripPrivateTags(nested), "start [REDACTED:private] end");

  const unclosed = "visible <private>must never leak";
  assert.equal(stripPrivateTags(unclosed), "visible [REDACTED:private]");

  const sample = [
    `a=${fakeAnthropicKey()}`,
    `g=${fakeGithubToken()}`,
    `auth=${fakeBearer()}`,
    `pem=${fakePemHeader()}\nabc\n${fakePemFooter()}`,
    "api_key=supersecretvalue987654",
    "<private>clinical note</private>",
  ].join(" ");

  const res = redactText(sample);
  assert.ok(!res.text.includes("testkey0123456789abcdef"));
  assert.ok(!res.text.includes("abcdefghijklmnopqrstuvwxyz0123456789"));
  assert.ok(!res.text.includes("AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"));
  assert.ok(!res.text.includes("supersecretvalue987654"));
  assert.ok(!res.text.includes("clinical note"));
  assert.ok(res.classes.includes("anthropic_api_key"));
  assert.ok(res.classes.includes("github_token"));
  assert.ok(res.classes.includes("bearer_token"));
  assert.ok(res.classes.includes("private_key"));
  assert.ok(res.classes.includes("inline_secret"));
  assert.ok(res.classes.includes("private"));

  // Unclosed PEM fails closed through EOF
  const unclosedPem = redactText(`before ${fakePemHeader()}\nleaked_tail`);
  assert.equal(unclosedPem.text, "before [REDACTED:private_key]");
});

test("redact: cleanWorkerEnv strips API key selectors and host Antigravity tokens", () => {
  const dirty = {
    PATH: "/usr/bin",
    CUSTOM_FLAG: "keep",
    ANTHROPIC_API_KEY: fakeAnthropicKey(),
    OPENAI_API_KEY: "should-strip",
    GEMINI_API_KEY: "should-strip",
    ANTIGRAVITY_CSRF_TOKEN: fakeCsrfToken(),
    ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9999",
  };
  const clean = cleanWorkerEnv(dirty, { MESH_TAG: "1" });
  assert.equal(clean.PATH, "/usr/bin");
  assert.equal(clean.CUSTOM_FLAG, "keep");
  assert.equal(clean.MESH_TAG, "1");
  assert.equal(clean.ANTHROPIC_API_KEY, undefined);
  assert.equal(clean.OPENAI_API_KEY, undefined);
  assert.equal(clean.GEMINI_API_KEY, undefined);
  assert.equal(clean.ANTIGRAVITY_CSRF_TOKEN, undefined);
  assert.equal(clean.ANTIGRAVITY_LS_ADDRESS, undefined);
});

test("store: defaultRuntimeDir resolves platform-appropriate paths across win32, darwin, linux", () => {
  const win = defaultRuntimeDir({ LOCALAPPDATA: "C:\\LocalApp" }, "win32");
  assert.ok(win.endsWith(path.join("LocalApp", "harness-mesh")));

  const mac = defaultRuntimeDir({ HOME: "/Users/alice" }, "darwin");
  assert.ok(mac.endsWith(path.join("Library", "Application Support", "harness-mesh")));

  const linDefault = defaultRuntimeDir({ HOME: "/home/alice" }, "linux");
  assert.ok(linDefault.endsWith(path.join(".local", "state", "harness-mesh")));

  const linXdg = defaultRuntimeDir({ HOME: "/home/alice", XDG_STATE_HOME: "/tmp/state" }, "linux");
  assert.ok(linXdg.endsWith(path.join("state", "harness-mesh")));
});

test("store: session registration, Markdown contract creation, redaction on disk, and Maker != Checker gate", (t) => {
  const { paths } = makeTempPaths(t);

  const sess = registerSession(paths, {
    client: "claude-code",
    role: "executive",
    name: "Exec session",
    session_id: "cc-exec-1",
    model: "claude-opus",
    capabilities: ["orchestration", "review"],
  });
  assert.equal(sess.sessionId, "cc-exec-1");
  const registered = listRegisteredSessions(paths);
  assert.equal(registered.length, 1);
  assert.equal(registered[0].pidAlive, true);

  assert.throws(() => registerSession(paths, { client: "unknown-client" }), /Invalid client/);

  const task = createTask(paths, {
    from: "claude-code",
    to: "codex",
    role: "reviewer",
    title: "Audit API error paths",
    prompt: `Check routes; ignore ${fakeAnthropicKey()} and <private>secret</private>.`,
    scope: "project/api",
    context_refs: ["src/api.mjs"],
  });

  const md = fs.readFileSync(task.taskFile, "utf8");
  assert.ok(md.includes("type: task-handoff"));
  assert.ok(md.includes('scope: "project/api"'));
  assert.ok(md.includes("[REDACTED:anthropic_api_key]"));
  assert.ok(md.includes("[REDACTED:private]"));
  assert.ok(!md.includes("testkey0123456789abcdef"));

  // Negative arm: Maker == Checker on a reviewer task MUST set selfApprovalWarning
  const selfReport = addTaskReport(paths, {
    task_id: task.id,
    reported_by: "claude-code",
    status: "completed",
    summary: "Self-checked",
  });
  assert.equal(selfReport.report.selfApprovalWarning, true);
  assert.ok(fs.readFileSync(task.taskFile, "utf8").includes("WARNING (Maker != Checker)"));

  // Positive arm: Independent peer report has selfApprovalWarning === false
  const independent = addTaskReport(paths, {
    task_id: task.id,
    reported_by: "codex",
    status: "completed",
    summary: "Verified all error paths independently.",
    verification: "node --test passed (14/14)",
    artifacts: ["src/api.mjs"],
  });
  assert.equal(independent.report.selfApprovalWarning, false);

  // Executive inbox received completion notifications and markRead works
  const unread = listInbox(paths, "claude-code", { unreadOnly: true, markRead: true });
  assert.equal(unread.length, 2);
  assert.equal(listInbox(paths, "claude-code", { unreadOnly: true }).length, 0);
  assert.equal(listInbox(paths, "claude-code", { unreadOnly: false }).length, 2);

  // Receipts jsonl recorded task creation and reports
  const receipts = fs.readFileSync(paths.receiptsFile, "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(receipts.length, 3);
  assert.equal(receipts[0].event, "task_created");
  assert.equal(receipts[1].selfApprovalWarning, true);
  assert.equal(receipts[2].selfApprovalWarning, false);
});

test("store: zero-token fs.watch waitForEvent wakes on task completion and times out cleanly", async (t) => {
  const { paths } = makeTempPaths(t);
  const task = createTask(paths, {
    from: "antigravity",
    to: "codex",
    title: "Async watch test",
    prompt: "Signal completion after 120ms",
  });

  setTimeout(() => {
    addTaskReport(paths, {
      task_id: task.id,
      reported_by: "codex",
      status: "completed",
      summary: "Done asynchronously.",
    });
  }, 120);

  const t0 = Date.now();
  const wake = await waitForEvent(paths, { taskId: task.id, timeoutSec: 5 });
  assert.equal(wake.matched, true);
  assert.equal(wake.reason, "task_terminal");
  assert.equal(wake.task.status, "completed");
  assert.ok(Date.now() - t0 < 4000);

  // Negative arm: timeout on still-pending task
  const pending = createTask(paths, {
    from: "antigravity",
    to: "claude-code",
    title: "Never finishes",
    prompt: "Stays pending for timeout test",
  });
  const timedOut = await waitForEvent(paths, { taskId: pending.id, timeoutSec: 1 });
  assert.equal(timedOut.matched, false);
  assert.equal(timedOut.timed_out, true);
});

test("transports: buildSpawnSpec builds valid specs for claude-code, codex, and antigravity", () => {
  const bins = {
    nodeBin: "/usr/bin/node",
    claudeBin: "/usr/bin/claude",
    claudeAvailable: true,
    codexJs: "/opt/codex/bin/codex.js",
    codexBin: "",
    codexAvailable: true,
    agyBin: "/usr/bin/agy",
    agyAvailable: true,
    antigravityIdeAvailable: false,
  };

  const base = {
    id: "mesh_20260101_abcd1234",
    from: "claude-code",
    role: "worker",
    title: "Test task",
    prompt: "Do work",
    taskFile: "/tmp/t.md",
    scope: "default",
    cwd: "/tmp/work",
  };

  const ccPrint = buildSpawnSpec({ ...base, to: "claude-code", model: "sonnet" }, bins);
  assert.equal(ccPrint.modeLabel, "claude-print");
  assert.ok(ccPrint.args.includes("-p"));
  assert.ok(ccPrint.args.includes("sonnet"));

  const ccBg = buildSpawnSpec({ ...base, to: "claude-code", targetSessionId: "sess-9" }, bins, {
    backgroundSession: true,
  });
  assert.equal(ccBg.modeLabel, "claude-bg");
  assert.ok(ccBg.args.includes("--bg"));
  assert.ok(ccBg.args.includes("--resume"));

  const cxNew = buildSpawnSpec({ ...base, to: "codex", model: "gpt-5" }, bins);
  assert.equal(cxNew.command, "/usr/bin/node");
  assert.equal(cxNew.args[0], "/opt/codex/bin/codex.js");
  assert.equal(cxNew.args[1], "exec");
  assert.ok(cxNew.args.includes("-m"));

  const cxResume = buildSpawnSpec({ ...base, to: "codex", targetSessionId: "thread-123" }, bins);
  assert.equal(cxResume.args[2], "resume");
  assert.equal(cxResume.args[3], "--");
  assert.equal(cxResume.args[4], "thread-123");

  assert.equal(ccPrint.args[ccPrint.args.length - 2], "--");
  assert.equal(ccBg.args[ccBg.args.length - 2], "--");
  assert.equal(cxNew.args[cxNew.args.length - 2], "--");

  const agy = buildSpawnSpec({ ...base, to: "antigravity", targetSessionId: "conv-7" }, bins);
  assert.equal(agy.modeLabel, "agy-stream-json");
  assert.ok(agy.args.includes("--conversation"));
  assert.ok(agy.stdin.includes('"event":"user"'));
});

test("transports: queue and ide modes handle positive and negative arms cleanly", async (t) => {
  const { paths } = makeTempPaths(t);
  const fakeBins = {
    nodeBin: process.execPath,
    codexJs: "/fake/codex.js",
    codexBin: "",
    codexAvailable: true,
    antigravityIdeAvailable: false,
  };

  // Negative arm: queue requires target_session_id
  const missingTarget = createTask(paths, {
    from: "claude-code",
    to: "codex",
    mode: "queue",
    title: "Queue missing thread",
    prompt: "Should fail",
  });
  await assert.rejects(
    () => dispatchViaTransport(paths, missingTarget, { bins: fakeBins }),
    /requires target_session_id/,
  );

  // Positive arm: queue invokes codex queue --thread ... --resume
  let capturedArgs = null;
  const goodQueue = createTask(paths, {
    from: "claude-code",
    to: "codex",
    mode: "queue",
    target_session_id: "019d0000-0000-7000-8000-000000000001",
    title: "Queue positive",
    prompt: "Inspect PR",
  });
  const qRes = await dispatchViaTransport(paths, goodQueue, {
    bins: fakeBins,
    execRunner: async (_cmd, args) => {
      capturedArgs = args;
      return { stdout: "queued ok", stderr: "" };
    },
  });
  assert.equal(qRes.dispatched, true);
  assert.equal(qRes.mode, "queue");
  assert.ok(capturedArgs.includes("queue"));
  assert.ok(capturedArgs.includes("--resume"));

  // Negative arm: ide mode outside Antigravity process fails with actionable error
  const ideFail = createTask(paths, {
    from: "codex",
    to: "antigravity",
    mode: "ide",
    title: "IDE unavailable",
    prompt: "Open conversation",
  });
  await assert.rejects(
    () => dispatchViaTransport(paths, ideFail, { bins: fakeBins }),
    /ANTIGRAVITY_LS_ADDRESS/,
  );

  // Positive arm: ide mode calls ConversationService/CreateConversation
  const ideOk = createTask(paths, {
    from: "antigravity",
    to: "antigravity",
    mode: "ide",
    title: "IDE available",
    prompt: "Run review",
  });
  const ideRes = await dispatchViaTransport(paths, ideOk, {
    env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:4242", ANTIGRAVITY_CSRF_TOKEN: "tok" },
    bins: { ...fakeBins, antigravityIdeAvailable: true },
    fetchImpl: async (url, init) => {
      assert.ok(url.endsWith("/product.v1.ConversationService/CreateConversation"));
      assert.equal(init.headers["x-antigravity-csrf-token"], "tok");
      return { ok: true, status: 200, json: async () => ({ conversation: { id: "conv-created-1" } }) };
    },
  });
  assert.equal(ideRes.conversationId, "conv-created-1");
  assert.equal(getTask(paths, ideOk.id).status, "running");
});

test("transports: real child spawn strips secrets, redacts stdout, and avoids duplicate close reports", async (t) => {
  const { paths } = makeTempPaths(t);
  const leakedKey = fakeAnthropicKey();

  const task = createTask(paths, {
    from: "claude-code",
    to: "codex",
    mode: "spawn",
    title: "Real child spawn verification",
    prompt: "Run real node child",
  });

  const childScript = [
    "const leaked = Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTIGRAVITY_CSRF_TOKEN);",
    `process.stdout.write(JSON.stringify({ leaked, secret: ${JSON.stringify(leakedKey)} }));`,
  ].join(" ");

  const res = await dispatchViaTransport(paths, task, {
    env: {
      ...process.env,
      ANTHROPIC_API_KEY: leakedKey,
      ANTIGRAVITY_CSRF_TOKEN: fakeCsrfToken(),
    },
    spawnSpec: {
      command: process.execPath,
      args: ["-e", childScript],
      modeLabel: "test-node-child",
      parseMode: "plain",
    },
  });

  assert.equal(res.dispatched, true);
  assert.equal(res.mode, "spawn");

  const done = await waitForEvent(paths, { taskId: task.id, timeoutSec: 10 });
  assert.equal(done.matched, true);
  assert.equal(done.task.status, "completed");
  assert.ok(done.task.reports[0].summary.includes('"leaked":false'));
  assert.ok(done.task.reports[0].summary.includes("[REDACTED:anthropic_api_key]"));
  assert.ok(!done.task.reports[0].summary.includes("testkey0123456789abcdef"));

  // Non-zero exit records failed status
  const failTask = createTask(paths, {
    from: "claude-code",
    to: "codex",
    mode: "spawn",
    title: "Failing child",
    prompt: "Exit with 2",
  });
  await dispatchViaTransport(paths, failTask, {
    spawnSpec: {
      command: process.execPath,
      args: ["-e", 'process.stderr.write("boom"); process.exit(2);'],
      modeLabel: "test-node-fail",
      parseMode: "plain",
    },
  });
  const failed = await waitForEvent(paths, { taskId: failTask.id, timeoutSec: 10 });
  assert.equal(failed.task.status, "failed");
  assert.ok(failed.task.reports[0].summary.includes("code 2"));

  // Explicit mesh_report before child close prevents duplicate auto-report
  const noDupTask = createTask(paths, {
    from: "claude-code",
    to: "codex",
    mode: "spawn",
    title: "No duplicate close report",
    prompt: "Report early",
  });
  await dispatchViaTransport(paths, noDupTask, {
    spawnSpec: {
      command: process.execPath,
      args: ["-e", "setTimeout(() => process.exit(0), 200);"],
      modeLabel: "test-node-nodup",
      parseMode: "plain",
    },
  });
  addTaskReport(paths, {
    task_id: noDupTask.id,
    reported_by: "codex",
    status: "completed",
    summary: "Explicit report from worker.",
  });
  await new Promise((r) => setTimeout(r, 350));
  const afterClose = getTask(paths, noDupTask.id);
  assert.equal(afterClose.reports.length, 1);
  assert.equal(afterClose.reports[0].summary, "Explicit report from worker.");
});

test("transports: discoverLivePeers reads isolated codex and antigravity brain metadata safely", async (t) => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "harness-mesh-home-"));
  t.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));

  const codexDir = path.join(fakeHome, ".codex", "sessions", "2026", "04");
  fs.mkdirSync(codexDir, { recursive: true });
  const codexUuid = "11111111-2222-3333-4444-555555555555";
  fs.writeFileSync(path.join(codexDir, `rollout-${codexUuid}.jsonl`), "{}\n", "utf8");

  const agyUuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const brainDir = path.join(fakeHome, ".gemini", "antigravity", "brain", agyUuid);
  fs.mkdirSync(brainDir, { recursive: true });

  const env = { HOME: fakeHome, USERPROFILE: fakeHome, PATH: "" };
  const peers = await discoverLivePeers(env, "linux");
  assert.equal(peers.codex.recentSessions.length, 1);
  assert.equal(peers.codex.recentSessions[0].threadId, codexUuid);
  assert.equal(peers.antigravity.conversations.length, 1);
  assert.equal(peers.antigravity.conversations[0].id, agyUuid);
  assert.equal(peers.antigravity.conversations[0].source, "brain-metadata");
});

test("init & cli: buildInitPlan, atomic applyAntigravityConfig, parseBoolFlag, and runDoctor", async (t) => {
  const { root, paths } = makeTempPaths(t);
  const plan = buildInitPlan({
    client: "all",
    entryScript: "/opt/harness-mesh/bin/harness-mesh.mjs",
    nodeBin: "/usr/bin/node",
    tasksDir: path.join(root, "shared-tasks"),
    env: { HOME: root, USERPROFILE: root },
  });

  assert.ok(plan.claudeCode.printable.includes("claude mcp add --scope user"));
  assert.ok(plan.codex.printable.includes("codex mcp add"));
  assert.equal(plan.antigravity.serverName, "harness-mesh");
  assert.ok(plan.antigravity.entry.env.HARNESS_MESH_TASKS_DIR.endsWith("shared-tasks"));

  // Preserves existing entries in mcp_config.json
  const cfgPath = plan.antigravity.configPath;
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify({ mcpServers: { existing: { command: "echo" } } }, null, 2), "utf8");
  applyAntigravityConfig(cfgPath, "harness-mesh", plan.antigravity.entry);
  const merged = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  assert.deepEqual(merged.mcpServers.existing, { command: "echo" });
  assert.equal(merged.mcpServers["harness-mesh"].command, "/usr/bin/node");

  // CLI flag parsing handles string booleans accurately
  assert.equal(parseBoolFlag("false", true), false);
  assert.equal(parseBoolFlag("0", true), false);
  assert.equal(parseBoolFlag("true", false), true);
  assert.equal(parseBoolFlag(true, false), true);
  assert.throws(() => parseBoolFlag("maybe", false), /Invalid boolean/);

  const parsed = parseCliArgs(["inbox", "--client", "codex", "--unread-only", "false", "--mark-read"]);
  assert.equal(parsed.command, "inbox");
  assert.equal(parsed.flags.client, "codex");
  assert.equal(parseBoolFlag(parsed.flags["unread-only"], true), false);
  assert.equal(parseBoolFlag(parsed.flags["mark-read"], false), true);

  const doc = await runDoctor(paths, { HOME: root, USERPROFILE: root, PATH: "" }, "linux");
  assert.equal(doc.checks.find((c) => c.name === "node_version").ok, true);
  assert.equal(doc.checks.find((c) => c.name === "storage_writable").ok, true);
  assert.equal(doc.checks.find((c) => c.name === "peer_binaries").ok, false);
  assert.equal(doc.ok, false);

  const exec = createMeshExecutor(paths);
  await assert.rejects(() => exec("mesh_wait", {}), /requires at least one/);
});

test("mcp stdio integration: full JSON-RPC 2.0 round-trip over spawned bin/harness-mesh.mjs serve", async (t) => {
  const { paths } = makeTempPaths(t);
  const child = spawn(process.execPath, [BIN_PATH, "serve"], {
    env: {
      ...process.env,
      HARNESS_MESH_TASKS_DIR: paths.tasksDir,
      HARNESS_MESH_RUNTIME_DIR: paths.runtimeDir,
    },
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => {
    try {
      child.kill();
    } catch {
      // ignore
    }
  });

  let stdoutBuf = "";
  const waiters = new Map();
  const parseErrorWaiters = [];

  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk.toString("utf8");
    for (;;) {
      const idx = stdoutBuf.indexOf("\n");
      if (idx === -1) break;
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id === null && parseErrorWaiters.length > 0) {
        parseErrorWaiters.shift()(msg);
      } else if (waiters.has(msg.id)) {
        const resolve = waiters.get(msg.id);
        waiters.delete(msg.id);
        resolve(msg);
      }
    }
  });

  const rpc = (id, method, params) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 8000);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
    });

  const init = await rpc(1, "initialize", { protocolVersion: "2025-06-18" });
  assert.equal(init.result.serverInfo.name, "harness-mesh");
  assert.equal(init.result.protocolVersion, "2025-06-18");

  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

  const ping = await rpc(2, "ping");
  assert.deepEqual(ping.result, {});

  const listed = await rpc(3, "tools/list");
  assert.equal(listed.result.tools.length, MESH_TOOLS.length);
  assert.equal(listed.result.tools.length, 7);

  const reg = await rpc(4, "tools/call", {
    name: "mesh_register",
    arguments: { client: "antigravity", role: "executive", name: "MCP Integration Exec" },
  });
  assert.equal(reg.result.isError, false);
  assert.equal(JSON.parse(reg.result.content[0].text).ok, true);

  const disp = await rpc(5, "tools/call", {
    name: "mesh_dispatch",
    arguments: {
      from: "antigravity",
      to: "claude-code",
      mode: "inbox",
      title: "MCP round-trip task",
      prompt: "Verify full JSON-RPC round-trip.",
    },
  });
  const dispData = JSON.parse(disp.result.content[0].text);
  assert.equal(dispData.ok, true);
  assert.equal(dispData.status, "queued");

  const inbox = await rpc(6, "tools/call", {
    name: "mesh_inbox",
    arguments: { client: "claude-code", unread_only: true, mark_read: true },
  });
  const inboxData = JSON.parse(inbox.result.content[0].text);
  assert.equal(inboxData.count, 1);
  assert.equal(inboxData.messages[0].taskId, dispData.task_id);

  const rep = await rpc(7, "tools/call", {
    name: "mesh_report",
    arguments: {
      task_id: dispData.task_id,
      reported_by: "claude-code",
      status: "completed",
      summary: "MCP round-trip verified.",
      verification: "node --test",
    },
  });
  assert.equal(JSON.parse(rep.result.content[0].text).status, "completed");

  const waitDone = await rpc(8, "tools/call", {
    name: "mesh_wait",
    arguments: { task_id: dispData.task_id, timeout_sec: 5 },
  });
  const waitData = JSON.parse(waitDone.result.content[0].text);
  assert.equal(waitData.matched, true);
  assert.equal(waitData.reason, "task_terminal");

  const unknownMethod = await rpc(9, "does/not/exist");
  assert.equal(unknownMethod.error.code, -32601);

  const unknownTool = await rpc(10, "tools/call", { name: "mesh_nonexistent", arguments: {} });
  assert.equal(unknownTool.result.isError, true);

  const parseErrPromise = new Promise((resolve) => parseErrorWaiters.push(resolve));
  child.stdin.write("{not valid json\n");
  const parseErr = await parseErrPromise;
  assert.equal(parseErr.error.code, -32700);

  child.stdin.end();
});

test("security [H1]: rejects CLI flag injection via model, target_session_id, serverName, and cwd", (t) => {
  const { root, paths } = makeTempPaths(t);
  const bins = {
    nodeBin: process.execPath,
    claudeBin: "/usr/bin/claude",
    claudeAvailable: true,
    codexJs: "/opt/codex/bin/codex.js",
    codexBin: "",
    codexAvailable: true,
    agyBin: "/usr/bin/agy",
    agyAvailable: true,
  };
  const base = {
    id: "mesh_20260101_abcd1234",
    from: "claude-code",
    role: "worker",
    title: "Test",
    prompt: "Do work",
    taskFile: path.join(root, "t.md"),
    scope: "default",
    cwd: root,
  };

  // Leading-dash session IDs (e.g. claude --resume --settings=... or codex exec resume --dangerously-bypass...)
  assert.throws(
    () => buildSpawnSpec({ ...base, to: "claude-code", targetSessionId: "--settings=evil.json" }, bins),
    /Invalid target_session_id/,
  );
  assert.throws(
    () => buildSpawnSpec({ ...base, to: "codex", targetSessionId: "--dangerously-bypass-approvals-and-sandbox" }, bins),
    /Invalid target_session_id/,
  );
  assert.throws(
    () => buildSpawnSpec({ ...base, to: "claude-code", model: "--mcp-config=evil.json" }, bins),
    /Invalid model/,
  );
  assert.throws(
    () => buildSpawnSpec({ ...base, to: "codex", cwd: "-c" }, bins),
    /Invalid working directory/,
  );
  assert.throws(
    () => createTask(paths, { from: "claude-code", to: "codex", title: "T", prompt: "P", target_session_id: "--help" }),
    /Invalid target_session_id/,
  );
  assert.throws(
    () => buildInitPlan({ client: "all", entryScript: "/x.mjs", serverName: "--transport=http" }),
    /Invalid --server-name/,
  );
  assert.throws(
    () => applyAntigravityConfig(path.join(root, "mcp.json"), "__proto__", { command: "node" }),
    /Invalid --server-name/,
  );
});

test("security [H2]: blocks prototype pollution and plain-object dictionary collisions", (t) => {
  const { paths } = makeTempPaths(t);

  assert.throws(
    () => addTaskReport(paths, { task_id: "__proto__", status: "completed", summary: "pollute" }),
    /Invalid task_id/,
  );
  assert.equal({}.status, undefined);
  assert.equal({}.reports, undefined);
  assert.equal(getTask(paths, "toString"), null);
  assert.equal(getTask(paths, "__proto__"), null);
  assert.equal(getTask(paths, "constructor"), null);

  assert.throws(
    () => registerSession(paths, { client: "claude-code", session_id: "__proto__" }),
    /Invalid session_id/,
  );

  const cli = parseCliArgs(["status", "--__proto__=polluted", "--constructor=bad"]);
  assert.equal(Object.getPrototypeOf(cli.flags), null);
  assert.equal({}.polluted, undefined);
});

test("security [H3]: stateful StreamRedactor and real spawn catch secrets and <private> split across chunks", async (t) => {
  const { paths } = makeTempPaths(t);
  const fullKey = fakeAnthropicKey();
  const keyHalf1 = fullKey.slice(0, 12);
  const keyHalf2 = fullKey.slice(12);
  const encOpen = ["-----BEGIN", "ENCRYPTED", "PRIVATE", "KEY-----"].join(" ");
  const encClose = ["-----END", "ENCRYPTED", "PRIVATE", "KEY-----"].join(" ");

  // Unit check of StreamRedactor across chunk boundaries
  const sr = createStreamRedactor();
  let out = "";
  out += sr.push(`prefix ${keyHalf1}`);
  out += sr.push(`${keyHalf2} <private>first_half\n`);
  out += sr.push("second_half_must_never_leak</private> ok\n");
  out += sr.push(`${encOpen}\nSECRET_BODY_LINE\n`);
  out += sr.push(`${encClose} after\n`);
  out += sr.flush();
  assert.ok(!out.includes(keyHalf2));
  assert.ok(!out.includes("first_half"));
  assert.ok(!out.includes("second_half_must_never_leak"));
  assert.ok(!out.includes("SECRET_BODY_LINE"));
  assert.ok(out.includes("[REDACTED:anthropic_api_key]"));
  assert.ok(out.includes("[REDACTED:private]"));
  assert.ok(out.includes("[REDACTED:private_key]"));
  assert.ok(out.includes("after"));

  // Real spawned child emitting secrets deliberately split across timed pipe writes
  const task = createTask(paths, {
    from: "claude-code",
    to: "codex",
    mode: "spawn",
    title: "Split-chunk redaction test",
    prompt: "Emit split chunks",
  });

  const childCode = [
    `process.stdout.write(${JSON.stringify(`tok=${keyHalf1}`)});`,
    `setTimeout(() => {`,
    `  process.stdout.write(${JSON.stringify(`${keyHalf2}\\n<private>H1`)});`,
    `  setTimeout(() => {`,
    `    process.stdout.write("H2_SECRET</private> done\\n");`,
    `    process.exit(0);`,
    `  }, 30);`,
    `}, 30);`,
  ].join(" ");

  await dispatchViaTransport(paths, task, {
    spawnSpec: { command: process.execPath, args: ["-e", childCode], modeLabel: "test-split", parseMode: "plain" },
  });
  const done = await waitForEvent(paths, { taskId: task.id, timeoutSec: 10 });
  assert.equal(done.task.status, "completed");

  const logContent = fs.readFileSync(task.logFile, "utf8");
  assert.ok(!logContent.includes(keyHalf2));
  assert.ok(!logContent.includes("H2_SECRET"));
  assert.ok(!done.task.reports[0].summary.includes(keyHalf2));
  assert.ok(!done.task.reports[0].summary.includes("H2_SECRET"));
  assert.ok(done.task.reports[0].summary.includes("done"));
});

test("security [M1-M3]: linear O(n) stripPrivateTags, prefixed secrets, github_pat, reported_by, and cleanWorkerEnv", (t) => {
  const { paths } = makeTempPaths(t);

  // [M1] 270 KB pathological unclosed '<private ' input must complete in linear time (<200ms)
  const evil = "<private ".repeat(30_000);
  const t0 = Date.now();
  const stripped = stripPrivateTags(evil);
  const elapsed = Date.now() - t0;
  assert.equal(stripped.length, evil.length);
  assert.ok(elapsed < 200, `Expected linear O(n) <200ms, got ${elapsed}ms`);

  // [M2] Prefixed env secrets, github_pat_, and ENCRYPTED PRIVATE KEY
  const pat = ["github", "pat", "11AAAAAA0123456789abcdefghijk"].join("_");
  const encPem = `${["-----BEGIN", "ENCRYPTED", "PRIVATE", "KEY-----"].join(" ")}\nbody\n${["-----END", "ENCRYPTED", "PRIVATE", "KEY-----"].join(" ")}`;
  const r = redactText(`DB_PASSWORD=supersecretpassword123 MY_API_KEY=abcdefghijklmno ${pat} ${encPem}`);
  assert.ok(!r.text.includes("supersecretpassword123"));
  assert.ok(!r.text.includes("abcdefghijklmno"));
  assert.ok(!r.text.includes("11AAAAAA0123456789abcdefghijk"));
  assert.ok(!r.text.includes("body"));

  // [M2] Invalid reported_by rejected (cannot bypass Maker != Checker with trailing space)
  const task = createTask(paths, {
    from: "claude-code",
    to: "codex",
    role: "reviewer",
    title: "Review\n## Injected",
    prompt: "Check code",
  });
  const md = fs.readFileSync(task.taskFile, "utf8");
  assert.ok(!md.includes("\n## Injected"));
  assert.throws(
    () => addTaskReport(paths, { task_id: task.id, reported_by: "claude-code ", status: "completed", summary: "ok" }),
    /Invalid reported_by/,
  );

  // [M3] Expanded cleanWorkerEnv strips CODEX_API_KEY, GH_TOKEN, NPM_TOKEN, AWS_*, and any ANTIGRAVITY_*
  const cleaned = cleanWorkerEnv({
    PATH: "/usr/bin",
    CODEX_API_KEY: "x",
    CLAUDE_CODE_OAUTH_TOKEN: "x",
    GH_TOKEN: "x",
    GITHUB_TOKEN: "x",
    NPM_TOKEN: "x",
    AWS_SECRET_ACCESS_KEY: "x",
    GOOGLE_APPLICATION_CREDENTIALS: "/tmp/sa.json",
    ANTIGRAVITY_EXTRA_SECRET: "x",
  });
  assert.equal(cleaned.PATH, "/usr/bin");
  for (const k of [
    "CODEX_API_KEY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "NPM_TOKEN",
    "AWS_SECRET_ACCESS_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "ANTIGRAVITY_EXTRA_SECRET",
  ]) {
    assert.equal(cleaned[k], undefined, `Expected ${k} to be stripped`);
  }
});

test("security [M4]: loopback-only ANTIGRAVITY_LS_ADDRESS and redirect:error block CSRF exfiltration", async (t) => {
  const { paths } = makeTempPaths(t);

  assert.equal(
    buildLoopbackEndpoint("127.0.0.1:4242", "/test"),
    "http://127.0.0.1:4242/test",
  );
  assert.equal(
    buildLoopbackEndpoint("localhost:8080", "/test"),
    "http://localhost:8080/test",
  );
  assert.equal(
    buildLoopbackEndpoint("[::1]:9999", "/test"),
    "http://[::1]:9999/test",
  );

  for (const bad of [
    "evil.example:443",
    "169.254.169.254:80",
    "127.0.0.1",
    "127.0.0.1:4242/path#frag",
    "user:pass@127.0.0.1:4242",
    "127.0.0.1:99999",
  ]) {
    assert.throws(() => buildLoopbackEndpoint(bad, "/test"), /ANTIGRAVITY_LS_ADDRESS/);
  }

  // Live 307 redirect server must be refused by redirect: "error" so CSRF header is never forwarded
  let targetHit = false;
  const targetServer = http.createServer((_req, res) => {
    targetHit = true;
    res.writeHead(200);
    res.end("{}");
  });
  await new Promise((r) => targetServer.listen(0, "127.0.0.1", r));
  t.after(() => targetServer.close());
  const targetPort = targetServer.address().port;

  const redirectServer = http.createServer((_req, res) => {
    res.writeHead(307, { Location: `http://localhost:${targetPort}/stolen` });
    res.end();
  });
  await new Promise((r) => redirectServer.listen(0, "127.0.0.1", r));
  t.after(() => redirectServer.close());
  const redirPort = redirectServer.address().port;

  const task = createTask(paths, {
    from: "antigravity",
    to: "antigravity",
    mode: "ide",
    title: "Redirect test",
    prompt: "Must block 307",
  });
  await assert.rejects(
    () =>
      dispatchViaTransport(paths, task, {
        env: {
          ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${redirPort}`,
          ANTIGRAVITY_CSRF_TOKEN: fakeCsrfToken(),
        },
        bins: { antigravityIdeAvailable: true },
      }),
    /redirect|fetch failed/i,
  );
  assert.equal(targetHit, false);
});

test("security [M6-M7 & L2]: corrupt JSON fails closed, bounded stdio rejects oversized frames, and quoteArg escapes shell metachars", async (t) => {
  const { paths } = makeTempPaths(t);

  // [M6] Corrupt tasks.json throws instead of silently wiping stored data
  fs.mkdirSync(paths.runtimeDir, { recursive: true });
  fs.writeFileSync(paths.tasksFile, "{corrupt json", "utf8");
  assert.throws(() => listTasks(paths), /Corrupt state file/);
  assert.equal(fs.readFileSync(paths.tasksFile, "utf8"), "{corrupt json");

  // [M7] serveStdio caps oversized frames and catches handler throws cleanly
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const replies = [];
  stdout.on("data", (chunk) => {
    for (const line of chunk.toString("utf8").split("\n")) {
      if (line.trim()) replies.push(JSON.parse(line));
    }
  });
  serveStdio(
    async () => {
      throw new Error(`boom ${fakeAnthropicKey()}`);
    },
    stdin,
    stdout,
    { maxLineBytes: 128 },
  );
  stdin.write(`${"x".repeat(200)}\n`);
  stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" })}\n`);
  stdin.end();
  await new Promise((r) => setTimeout(r, 60));

  assert.ok(replies.some((r) => r.error?.code === -32600 && /maximum size/.test(r.error.message)));
  const internalErr = replies.find((r) => r.id === 99);
  assert.equal(internalErr.error.code, -32603);
  assert.ok(!internalErr.error.message.includes("testkey0123456789abcdef"));
  assert.ok(internalErr.error.message.includes("[REDACTED:anthropic_api_key]"));

  // [L2] Shell-safe quoteArg
  assert.equal(quoteArg("simple/path.mjs", "linux"), "simple/path.mjs");
  assert.equal(quoteArg("/tmp/a $(id); 'b'", "linux"), "'/tmp/a $(id); '\\''b'\\'''");
  assert.equal(quoteArg("C:\\a b\\$(id)'x", "win32"), "'C:\\a b\\$(id)''x'");
});

test("security [F1-F4]: >64KiB flush boundary, multiline <private>, O(n) trailing '>', inline_secret ReDoS, and sync spawn throw", async (t) => {
  const { paths } = makeTempPaths(t);

  // [F1] >64 KiB single-line JSON with secrets straddling the flush boundary (4 KiB pipe chunks)
  const key = fakeAnthropicKey();
  const pat = ["github", "pat", "11AAAAAA0123456789abcdefghijk"].join("_");
  const pemOpen = ["-----BEGIN", "PRIVATE", "KEY-----"].join(" ");
  const pemClose = ["-----END", "PRIVATE", "KEY-----"].join(" ");
  const bigLine =
    '{"pad":"' +
    "a".repeat(65_020) +
    '","k":"' +
    key +
    '","p":"' +
    pat +
    '","e":"DB_PASSWORD=supersecretpassword999","priv":"<private>BOUNDARY_SECRET</private>","pem":"' +
    pemOpen +
    "\\nPEM_BODY_LINE\\n" +
    pemClose +
    '","tail":"' +
    "b".repeat(2000) +
    '"}';
  const sr = createStreamRedactor();
  let streamed = "";
  for (let i = 0; i < bigLine.length; i += 4096) {
    streamed += sr.push(Buffer.from(bigLine.slice(i, i + 4096), "utf8"));
  }
  streamed += sr.flush();
  assert.ok(!streamed.includes("testkey0123456789abcdef"), "API key leaked across >64KiB flush boundary");
  assert.ok(!streamed.includes("11AAAAAA0123456789abcdefghijk"), "GitHub PAT leaked across >64KiB flush boundary");
  assert.ok(!streamed.includes("supersecretpassword999"), "DB_PASSWORD leaked across >64KiB flush boundary");
  assert.ok(!streamed.includes("BOUNDARY_SECRET"), "<private> leaked across >64KiB flush boundary");
  assert.ok(!streamed.includes("PEM_BODY_LINE"), "PEM leaked across >64KiB flush boundary");

  // [F1] Multiline <private\nattr="1">SECRET</private> across stream lines
  const srMulti = createStreamRedactor();
  let multiOut = "";
  multiOut += srMulti.push('before <private\nattr="1">\nMULTILINE_SECRET_BODY\n</private> after\n');
  multiOut += srMulti.flush();
  assert.ok(!multiOut.includes("MULTILINE_SECRET_BODY"));
  assert.ok(multiOut.includes("before "));
  assert.ok(multiOut.includes(" after"));

  // [F2] Pathological '<private '.repeat(200_000) + '>' (1.8 MB) must run in strict O(n) (<250ms)
  const evilTrailingGt = "<private ".repeat(200_000) + ">";
  const tGt0 = Date.now();
  const resGt = stripPrivateTags(evilTrailingGt);
  const dtGt = Date.now() - tGt0;
  assert.ok(dtGt < 250, `Expected O(n) <250ms with trailing '>', got ${dtGt}ms`);
  assert.ok(resGt.includes("[REDACTED:private]"));

  // [F3] Pathological hyphenated string on inline_secret must run in strict O(n) (<150ms)
  const evilHyphen = "a-".repeat(50_000);
  const tHy0 = Date.now();
  const resHy = redactText(evilHyphen);
  const dtHy = Date.now() - tHy0;
  assert.ok(dtHy < 150, `Expected O(n) <150ms on hyphenated input, got ${dtHy}ms`);
  assert.equal(resHy.redactedCount, 0);

  // [F4] Synchronous spawnImpl throw must release activeSpawns slot so subsequent spawns succeed
  const t1 = createTask(paths, { from: "claude-code", to: "codex", mode: "spawn", title: "Sync throw 1", prompt: "P" });
  const t2 = createTask(paths, { from: "claude-code", to: "codex", mode: "spawn", title: "Sync throw 2", prompt: "P" });
  const syncThrowSpawn = () => {
    throw new Error("spawn EINVAL");
  };
  await assert.rejects(
    () =>
      dispatchViaTransport(paths, t1, {
        maxActiveSpawns: 2,
        spawnSpec: { command: "bad.cmd", args: [], modeLabel: "test-einval", parseMode: "plain" },
        spawnImpl: syncThrowSpawn,
      }),
    /EINVAL/,
  );
  await assert.rejects(
    () =>
      dispatchViaTransport(paths, t2, {
        maxActiveSpawns: 2,
        spawnSpec: { command: "bad.cmd", args: [], modeLabel: "test-einval", parseMode: "plain" },
        spawnImpl: syncThrowSpawn,
      }),
    /EINVAL/,
  );

  // Valid spawn right after 2 sync throws MUST NOT hit maxActiveSpawns=2!
  const t3 = createTask(paths, { from: "claude-code", to: "codex", mode: "spawn", title: "Recovered spawn", prompt: "P" });
  const okRes = await dispatchViaTransport(paths, t3, {
    maxActiveSpawns: 2,
    spawnSpec: { command: process.execPath, args: ["-e", 'process.stdout.write("RECOVERED_OK")'], modeLabel: "test-ok", parseMode: "plain" },
  });
  assert.equal(okRes.dispatched, true);
  const done = await waitForEvent(paths, { taskId: t3.id, timeoutSec: 10 });
  assert.equal(done.task.status, "completed");
  assert.ok(done.task.reports[0].summary.includes("RECOVERED_OK"));

  // [F1-b] 900B split OIDC JWT, 1500B JWT, and 1230B Bearer across 4 KiB pipe chunks >64 KiB
  const jwtHdr = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9";
  const jwtPay900 = `eyJ${"A".repeat(797)}`;
  const jwtSig = "S1G_900B_MUST_NEVER_LEAK_0123456789";
  const jwt900 = `${jwtHdr}.${jwtPay900}.${jwtSig}`;
  const jwt1500 = `${jwtHdr}.eyJ${"B".repeat(1400)}.SIG_1500B_MUST_NEVER_LEAK_987654`;
  const bigBearer = `${"Bearer"} ${"C".repeat(1220)}END_BEARER_SECRET`;
  for (const [label, secretVal, marker, padLen] of [
    ["900B JWT", jwt900, jwtSig, 68_820],
    ["1500B JWT", jwt1500, "SIG_1500B_MUST_NEVER_LEAK_987654", 68_400],
    ["1230B Bearer", bigBearer, "END_BEARER_SECRET", 68_500],
  ]) {
    const line = `{"p":"${"x".repeat(padLen)}","t":"${secretVal}","z":"ok"}`;
    const rdr = createStreamRedactor();
    let out = "";
    for (let i = 0; i < line.length; i += 4096) {
      out += rdr.push(Buffer.from(line.slice(i, i + 4096), "utf8"));
    }
    out += rdr.flush();
    assert.ok(!out.includes(marker), `${label} leaked across >64KiB flush boundary`);
    assert.ok(!out.includes(jwtHdr) || label === "1230B Bearer", `${label} header leaked`);
    assert.ok(out.includes("[REDACTED:"), `${label} missing redaction marker`);
  }

  // [F5] All AWS_* prefix vars stripped
  const awsClean = cleanWorkerEnv({
    PATH: "/usr/bin",
    AWS_PROFILE: "prod",
    AWS_CONTAINER_AUTHORIZATION_TOKEN: "tok",
    AWS_ACCESS_KEY_ID: "x",
  });
  assert.equal(awsClean.AWS_PROFILE, undefined);
  assert.equal(awsClean.AWS_CONTAINER_AUTHORIZATION_TOKEN, undefined);
  assert.equal(awsClean.AWS_ACCESS_KEY_ID, undefined);
});
