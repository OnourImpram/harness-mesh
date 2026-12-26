/**
 * Fail-closed privacy & secret scrubber for harness-mesh.
 * - Strips <private>...</private> blocks linearly using depth counting (no ReDoS;
 *   unclosed tags redact through the end of the string).
 * - Redacts common secret/token shapes before anything reaches disk, logs, or receipts.
 * - Strips provider API-key selectors and host CSRF tokens from spawned OAuth worker envs.
 */

const SECRET_RULES = [
  ["private_key", /-----BEGIN (?:RSA |EC |OPENSSH |PGP |DSA )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:RSA |EC |OPENSSH |PGP |DSA )?PRIVATE KEY-----|$)/gu],
  ["anthropic_api_key", /\bsk-ant-[A-Za-z0-9_-]{20,}/gu],
  ["openai_api_key", /\bsk-[A-Za-z0-9_-]{20,}/gu],
  ["xai_api_key", /\bxai-[A-Za-z0-9]{20,}/gu],
  ["google_api_key", /\bAIza[A-Za-z0-9_-]{30,}/gu],
  ["google_oauth_token", /\bya29\.[A-Za-z0-9._-]{20,}/gu],
  ["github_token", /\bgh[pousr]_[A-Za-z0-9]{30,}/gu],
  ["slack_token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/gu],
  ["sentry_token", /\bsntryu_[A-Za-z0-9]{20,}/gu],
  ["aws_access_key", /\bAKIA[0-9A-Z]{16}\b/gu],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/gu],
  ["bearer_token", /\bBearer\s+[A-Za-z0-9._~+/-]{24,}={0,2}/gu],
  ["inline_secret", /\b(password|passwd|secret|client_secret|api_key|apikey|access_token|refresh_token|csrf_token)"?\s*[:=]\s*["']?(?!\[REDACTED:)([^\s"',;]{12,})["']?/giu],
];

/**
 * Strips <private>...</private> blocks linearly.
 * Nested blocks collapse cleanly; an unclosed <private> tag redacts to end-of-string.
 */
export function stripPrivateTags(text) {
  if (typeof text !== "string" || !text.includes("<")) {
    return typeof text === "string" ? text : "";
  }
  const tokenRe = /<(\/?)private\b[^>]*>/giu;
  let out = "";
  let depth = 0;
  let cursor = 0;
  let match;
  while ((match = tokenRe.exec(text)) !== null) {
    const isClose = match[1] === "/";
    if (!isClose) {
      if (depth === 0) out += text.slice(cursor, match.index);
      depth += 1;
      cursor = tokenRe.lastIndex;
    } else if (depth > 0) {
      depth -= 1;
      cursor = tokenRe.lastIndex;
      if (depth === 0) out += "[REDACTED:private]";
    }
  }
  if (depth === 0) {
    out += text.slice(cursor);
  } else {
    out += "[REDACTED:private]";
  }
  return out;
}

/**
 * Redacts private spans and secret-shaped strings.
 * Returns { text, redactedCount, classes }.
 */
export function redactText(input) {
  if (typeof input !== "string") return { text: "", redactedCount: 0, classes: [] };
  const classes = new Set();
  let redactedCount = 0;

  let text = stripPrivateTags(input);
  if (text !== input) {
    classes.add("private");
    redactedCount += 1;
  }

  for (const [label, pattern] of SECRET_RULES) {
    pattern.lastIndex = 0;
    if (label === "inline_secret") {
      text = text.replace(pattern, (_full, keyName) => {
        classes.add(label);
        redactedCount += 1;
        return `${keyName}=[REDACTED:${label}]`;
      });
    } else {
      text = text.replace(pattern, () => {
        classes.add(label);
        redactedCount += 1;
        return `[REDACTED:${label}]`;
      });
    }
  }

  return { text, redactedCount, classes: [...classes] };
}

const STRIPPED_WORKER_ENV_VARS = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENAI_API_KEY",
  "XAI_API_KEY",
  "AWS_BEARER_TOKEN_BEDROCK",
  "ANTIGRAVITY_CSRF_TOKEN",
  "ANTIGRAVITY_LS_ADDRESS",
  "ANTIGRAVITY_CONVERSATION_ID",
  "ANTIGRAVITY_PROJECT_ID",
]);

/**
 * Builds a clean environment for spawned OAuth worker CLIs:
 * strips API-key selectors, host Antigravity CSRF tokens, and parent gateway overrides.
 */
export function cleanWorkerEnv(source = process.env, extra = {}) {
  const out = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    if (STRIPPED_WORKER_ENV_VARS.has(k.toUpperCase())) continue;
    out[k] = v;
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined) out[k] = String(v);
  }
  return out;
}
