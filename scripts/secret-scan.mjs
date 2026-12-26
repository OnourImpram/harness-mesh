#!/usr/bin/env node
/**
 * Deterministic zero-dependency secret & hardcoded personal-path scanner
 * with --self-test positive and negative controls.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), "..");

const SKIP_DIRS = new Set([".git", "node_modules"]);
const ALLOWED_PLACEHOLDER_USERS = new Set(["you", "user", "username", "alice", "bob", "runner", "example", "dev"]);

const RULES = [
  ["private_key", /-----BEGIN (?:RSA |EC |OPENSSH |PGP |DSA |ENCRYPTED )?PRIVATE KEY-----/u],
  ["anthropic_api_key", /\bsk-ant-[A-Za-z0-9_-]{20,}/u],
  ["openai_api_key", /\bsk-(?!ant-)[A-Za-z0-9_-]{20,}/u],
  ["xai_api_key", /\bxai-[A-Za-z0-9]{20,}/u],
  ["google_api_key", /\bAIza[A-Za-z0-9_-]{30,}/u],
  ["google_oauth_token", /\bya29\.[A-Za-z0-9._-]{20,}/u],
  ["github_token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,})/u],
  ["slack_token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/u],
  ["sentry_token", /\bsntryu_[A-Za-z0-9]{20,}/u],
  ["aws_access_key", /\bAKIA[0-9A-Z]{16}\b/u],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/u],
  ["bearer_token", /\bBearer\s+[A-Za-z0-9._~+/-]{24,}={0,2}/u],
  ["csrf_token_value", /\bANTIGRAVITY_CSRF_TOKEN\s*[:=]\s*["']?[A-Za-z0-9._-]{16,}["']?/u],
];

const HOME_PATH_RE = /(?:[A-Za-z]:[\\/]Users[\\/]|\/Users\/|\/home\/)([A-Za-z0-9._-]+)/gu;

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

export function scanFile(filePath, rootDir) {
  const rel = path.relative(rootDir, filePath).replaceAll("\\", "/");
  const findings = [];
  const buf = fs.readFileSync(filePath);
  if (buf.includes(0)) return findings; // skip binary files
  const text = buf.toString("utf8");
  const lines = text.split(/\r?\n/u);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const [ruleName, re] of RULES) {
      re.lastIndex = 0;
      if (re.test(line)) {
        // Report by location and type only; never echo secret values.
        findings.push({ file: rel, line: i + 1, type: ruleName });
      }
    }

    HOME_PATH_RE.lastIndex = 0;
    let match;
    while ((match = HOME_PATH_RE.exec(line)) !== null) {
      const userSegment = match[1].toLowerCase();
      if (!ALLOWED_PLACEHOLDER_USERS.has(userSegment)) {
        findings.push({ file: rel, line: i + 1, type: "hardcoded_user_home_path" });
      }
    }
  }

  return findings;
}

export function scanDirectory(rootDir) {
  const files = collectFiles(rootDir);
  const findings = [];
  for (const f of files) {
    findings.push(...scanFile(f, rootDir));
  }
  return { filesScanned: files.length, findings };
}

function runSelfTest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-mesh-secret-selftest-"));
  try {
    // Positive arm: clean file with placeholder paths and docs must pass with 0 findings.
    const cleanFile = path.join(tmp, "clean.md");
    fs.writeFileSync(
      cleanFile,
      "# Example\nDefault path: /Users/you/Library/Application Support/harness-mesh\nLinux: /home/user/.local/state/harness-mesh\n",
      "utf8",
    );
    const cleanHits = scanFile(cleanFile, tmp);
    if (cleanHits.length !== 0) {
      throw new Error(`Positive arm failed: expected 0 findings, got ${JSON.stringify(cleanHits)}`);
    }

    // Negative arms: synthetic canaries assembled at runtime so this source file holds zero literal secrets.
    const cases = [
      {
        name: "canary-anthropic.txt",
        text: `key=${["sk", "ant", "a".repeat(28)].join("-")}\n`,
        expectedType: "anthropic_api_key",
      },
      {
        name: "canary-github.txt",
        text: `token=${["ghp", "1".repeat(36)].join("_")}\n`,
        expectedType: "github_token",
      },
      {
        name: "canary-github-pat.txt",
        text: `token=${["github", "pat", "11AAAAAA0123456789abcdefghijk"].join("_")}\n`,
        expectedType: "github_token",
      },
      {
        name: "canary-pem.txt",
        text: `${["-----BEGIN", "ENCRYPTED", "PRIVATE", "KEY-----"].join(" ")}\n`,
        expectedType: "private_key",
      },
      {
        name: "canary-bearer.txt",
        text: `Authorization: ${"Bearer"} ${"AbCdEfGhIjKlMnOpQrStUvWxYz012345"}\n`,
        expectedType: "bearer_token",
      },
      {
        name: "canary-path.txt",
        text: `path=${["C:", "Users", "personalmachine42", "repo"].join("\\")}\n`,
        expectedType: "hardcoded_user_home_path",
      },
    ];

    for (const tc of cases) {
      const p = path.join(tmp, tc.name);
      fs.writeFileSync(p, tc.text, "utf8");
      const hits = scanFile(p, tmp);
      if (!hits.some((h) => h.type === tc.expectedType)) {
        throw new Error(`Negative arm '${tc.name}' missed '${tc.expectedType}'; got ${JSON.stringify(hits)}`);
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
  const result = scanDirectory(REPO_ROOT);
  if (result.findings.length > 0) {
    process.stderr.write(`${JSON.stringify({ ok: false, ...result }, null, 2)}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`${JSON.stringify({ ok: true, filesScanned: result.filesScanned, findings: 0 })}\n`);
  }
}
