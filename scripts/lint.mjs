#!/usr/bin/env node
/**
 * Deterministic zero-dependency repository lint gate with --self-test negative controls.
 * Verifies:
 *  1. Syntax check (`node --check`) on every .mjs file.
 *  2. Zero `shell: true` options in process spawning (command-injection guard).
 *  3. Zero `exec(` / `execSync(` shell invocations (must use execFile / spawn with argv arrays).
 *  4. Zero unguarded `spawn(` calls lacking an `'error'` listener in the same module.
 *  5. Zero commented-out `throw` statements (`// throw `).
 *  6. Consistent LF line endings across repository text files.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), "..");

const SKIP_DIRS = new Set([".git", "node_modules"]);
const TEXT_EXTS = new Set([".mjs", ".js", ".json", ".md", ".yml", ".yaml"]);

function collectFiles(rootDir) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        out.push(full);
      }
    }
  };
  walk(rootDir);
  return out;
}

export function lintFile(filePath, rootDir) {
  const rel = path.relative(rootDir, filePath).replaceAll("\\", "/");
  const ext = path.extname(filePath).toLowerCase();
  const findings = [];
  const content = fs.readFileSync(filePath, "utf8");

  if (TEXT_EXTS.has(ext) && content.includes("\r\n")) {
    findings.push({ file: rel, rule: "lf-line-endings", message: "CRLF detected; use LF line endings." });
  }

  if (ext !== ".mjs") return findings;

  try {
    execFileSync(process.execPath, ["--check", filePath], { stdio: "pipe", windowsHide: true });
  } catch (err) {
    findings.push({
      file: rel,
      rule: "syntax-check",
      message: (err?.stderr?.toString("utf8") || err?.message || "Syntax error").trim().slice(0, 300),
    });
  }

  // Skip self-referential rule checks on this lint script itself.
  if (rel === "scripts/lint.mjs") return findings;

  const isTestFile = rel.startsWith("test/");

  const shellTrueRe = /\bshell\s*:\s*true\b/u;
  if (shellTrueRe.test(content)) {
    findings.push({ file: rel, rule: "no-shell-true", message: "Disallowed `shell: true` found." });
  }

  const rawExecRe = /(?<![.\w$])(?:child_process\.)?(?:exec|execSync)\s*\(/u;
  if (!isTestFile && rawExecRe.test(content)) {
    findings.push({ file: rel, rule: "no-raw-shell-exec", message: "Use execFile/spawn with argv array instead of exec/execSync." });
  }

  const commentedThrowRe = /\/\/\s*throw\b/u;
  if (commentedThrowRe.test(content)) {
    findings.push({ file: rel, rule: "no-commented-throw", message: "Commented-out throw statement found." });
  }

  const callsSpawn = /\bspawn\s*\(/u.test(content) || /\bspawnImpl\s*\(/u.test(content);
  const handlesError = /\.(?:on|once)\s*\(\s*["']error["']/u.test(content);
  if (!isTestFile && callsSpawn && !handlesError) {
    findings.push({
      file: rel,
      rule: "guarded-spawn",
      message: "Module calls spawn() without attaching an 'error' event handler.",
    });
  }

  return findings;
}

export function lintDirectory(rootDir) {
  const files = collectFiles(rootDir);
  const findings = [];
  for (const f of files) {
    findings.push(...lintFile(f, rootDir));
  }
  return { filesScanned: files.length, findings };
}

function runSelfTest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-mesh-lint-selftest-"));
  try {
    // Positive arm: clean file (including RegExp.prototype.exec) must pass with 0 findings.
    const cleanFile = path.join(tmp, "clean.mjs");
    fs.writeFileSync(
      cleanFile,
      'import { spawn } from "node:child_process";\nexport function run() {\n  const m = /ok/.exec("ok");\n  const c = spawn("node", ["-v"], { shell: false });\n  c.once("error", () => {});\n  return { m, c };\n}\n',
      "utf8",
    );
    const cleanFindings = lintFile(cleanFile, tmp);
    if (cleanFindings.length !== 0) {
      throw new Error(`Positive arm failed: expected 0 findings, got ${JSON.stringify(cleanFindings)}`);
    }

    // Negative arms: planted defects must each be caught by their expected rule.
    const cases = [
      {
        name: "bad-shell.mjs",
        code: 'export const opts = { shell: true };\n',
        expectedRule: "no-shell-true",
      },
      {
        name: "bad-exec.mjs",
        code: 'import { execSync } from "node:child_process";\nexport const x = () => execSync("echo hi");\n',
        expectedRule: "no-raw-shell-exec",
      },
      {
        name: "bad-throw.mjs",
        code: 'export function f() {\n  // throw new Error("disabled");\n  return 1;\n}\n',
        expectedRule: "no-commented-throw",
      },
      {
        name: "bad-spawn.mjs",
        code: 'import { spawn } from "node:child_process";\nexport const f = () => spawn("node", ["-v"], { shell: false });\n',
        expectedRule: "guarded-spawn",
      },
      {
        name: "bad-crlf.mjs",
        code: "export const a = 1;\r\n",
        expectedRule: "lf-line-endings",
      },
    ];

    for (const tc of cases) {
      const p = path.join(tmp, tc.name);
      fs.writeFileSync(p, tc.code, "utf8");
      const hits = lintFile(p, tmp);
      if (!hits.some((h) => h.rule === tc.expectedRule)) {
        throw new Error(`Negative arm '${tc.name}' missed expected rule '${tc.expectedRule}'; got ${JSON.stringify(hits)}`);
      }
    }

    process.stdout.write(
      `${JSON.stringify({ ok: true, mode: "self-test", positiveArm: "pass", negativeArmsCaught: cases.length })}\n`,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv.includes("--self-test")) {
  runSelfTest();
} else {
  const result = lintDirectory(REPO_ROOT);
  if (result.findings.length > 0) {
    process.stderr.write(`${JSON.stringify({ ok: false, ...result }, null, 2)}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`${JSON.stringify({ ok: true, filesScanned: result.filesScanned, findings: 0 })}\n`);
  }
}
