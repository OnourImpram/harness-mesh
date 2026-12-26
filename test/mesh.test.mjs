import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createMeshExecutor, parseBoolFlag, parseCliArgs, runDoctor } from "../bin/harness-mesh.mjs";
import { applyAntigravityConfig, buildInitPlan } from "../src/init.mjs";
import { MESH_TOOLS } from "../src/mcp.mjs";
import { cleanWorkerEnv, redactText, stripPrivateTags } from "../src/redact.mjs";
import {
  addTaskReport,
  createTask,
  defaultRuntimeDir,
  getTask,
  listInbox,
  listRegisteredSessions,
  registerSession,
  resolvePaths,
  waitForEvent,
} from "../src/store.mjs";
import { buildSpawnSpec, discoverLivePeers, dispatchViaTransport } from "../src/transports.mjs";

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
  assert.equal(cxResume.args[3], "thread-123");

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
