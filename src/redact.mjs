/**
 * Fail-closed privacy & secret scrubber for harness-mesh.
 * - Strips <private>...</private> blocks in strict O(n) linear time (indexOf scanner
 *   with cached nextGt; zero regex backtracking / ReDoS; unclosed tags redact through EOF).
 * - Redacts 13 secret/token classes (including prefixed env secrets with O(n) lookbehind,
 *   github_pat_, and PKCS#8 ENCRYPTED PRIVATE KEY blocks) before anything reaches disk,
 *   logs, or receipts.
 * - Provides a stateful, chunk-boundary-safe StreamRedactor for spawned worker pipes
 *   (handles multi-byte UTF-8, multiline <private\n...> tags, PEM blocks, and >64 KiB
 *   single-line JSON without splitting secrets across flush boundaries).
 * - Strips provider API-key selectors, git/npm/cloud tokens, AWS_*, and ANTIGRAVITY_*
 *   variables from spawned worker environments.
 */
import { StringDecoder } from "node:string_decoder";

const PEM_OPEN_RE = /-----BEGIN (?:RSA |EC |OPENSSH |PGP |DSA |ENCRYPTED )?PRIVATE KEY-----/gu;
const PEM_CLOSE_RE = /-----END (?:RSA |EC |OPENSSH |PGP |DSA |ENCRYPTED )?PRIVATE KEY-----/gu;

const SECRET_RULES = [
  [
    "private_key",
    /-----BEGIN (?:RSA |EC |OPENSSH |PGP |DSA |ENCRYPTED )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:RSA |EC |OPENSSH |PGP |DSA |ENCRYPTED )?PRIVATE KEY-----|$)/gu,
  ],
  ["anthropic_api_key", /\bsk-ant-[A-Za-z0-9_-]{20,}/gu],
  ["openai_api_key", /\bsk-(?!ant-)[A-Za-z0-9_-]{20,}/gu],
  ["xai_api_key", /\bxai-[A-Za-z0-9]{20,}/gu],
  ["google_api_key", /\bAIza[A-Za-z0-9_-]{30,}/gu],
  ["google_oauth_token", /\bya29\.[A-Za-z0-9._-]{20,}/gu],
  ["github_token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,})/gu],
  ["slack_token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/gu],
  ["sentry_token", /\bsntryu_[A-Za-z0-9]{20,}/gu],
  ["aws_access_key", /\bAKIA[0-9A-Z]{16}\b/gu],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/gu],
  ["bearer_token", /\bBearer\s+[A-Za-z0-9._~+/-]{24,}={0,2}/gu],
  [
    "inline_secret",
    /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]*(?:password|passwd|secret|client_secret|api_key|apikey|access_token|refresh_token|csrf_token|auth_token))"?\s*[:=]\s*["']?(?!\[REDACTED:)([^\s"',;]{12,})["']?/giu,
  ],
];

function isTagNameBoundary(ch) {
  return ch === ">" || ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "/";
}

/**
 * Strips <private>...</private> blocks in strict O(n) time without regex backtracking.
 * Caches nextGt so repeated unclosed '<private ' before a trailing '>' never rescans.
 * Nested blocks collapse cleanly; an unclosed <private> tag redacts through EOF.
 */
export function stripPrivateTags(text) {
  if (typeof text !== "string" || !text.includes("<")) {
    return typeof text === "string" ? text : "";
  }
  const lower = text.toLowerCase();
  const len = text.length;
  let out = "";
  let depth = 0;
  let emitFrom = 0;
  let pos = 0;
  let nextGt = -2;

  while (pos < len) {
    const lt = lower.indexOf("<", pos);
    if (lt === -1) break;

    let isClose = false;
    let nameEnd = -1;
    if (lower.startsWith("<private", lt)) {
      nameEnd = lt + 8;
    } else if (lower.startsWith("</private", lt)) {
      isClose = true;
      nameEnd = lt + 9;
    } else {
      pos = lt + 1;
      continue;
    }

    if (nameEnd >= len || !isTagNameBoundary(lower[nameEnd])) {
      pos = lt + 1;
      continue;
    }

    if (nextGt < nameEnd) {
      nextGt = lower.indexOf(">", nameEnd);
    }
    if (nextGt === -1) {
      break;
    }

    // Do not span across another '<' inside a malformed tag opener.
    const innerLt = lower.indexOf("<", nameEnd);
    if (innerLt !== -1 && innerLt < nextGt) {
      pos = innerLt;
      continue;
    }

    if (!isClose) {
      if (depth === 0) out += text.slice(emitFrom, lt);
      depth += 1;
      emitFrom = nextGt + 1;
    } else if (depth > 0) {
      depth -= 1;
      emitFrom = nextGt + 1;
      if (depth === 0) out += "[REDACTED:private]";
    }
    pos = nextGt + 1;
  }

  if (depth === 0) {
    out += text.slice(emitFrom);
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

/**
 * Redacts secrets and collapses control characters / newlines / backticks for safe
 * single-line Markdown and metadata fields.
 */
export function sanitizeSingleLine(input, maxLen = 200) {
  const clean = redactText(String(input ?? "")).text;
  return clean
    .replace(/[\r\n\t\0]+/gu, " ")
    .replace(/`/gu, "'")
    .trim()
    .slice(0, maxLen);
}

/**
 * Finds a safe split index in `buf` near `targetCut` that will not slice through
 * a secret token (including 8 KiB OIDC JWTs / Bearer tokens), inline `key=value`,
 * PEM header, or `<private` tag.
 */
function findSafeFlushCut(buf, targetCut, lookback = 8192) {
  let cut = Math.max(1, Math.min(targetCut, buf.length - 1));
  const winStart = Math.max(0, cut - lookback);
  const windowStr = buf.slice(winStart);
  const relCut = cut - winStart;

  // 1. Never cut inside any active secret rule match spanning relCut.
  for (const [, pattern] of SECRET_RULES) {
    pattern.lastIndex = 0;
    let m;
    while ((m = pattern.exec(windowStr)) !== null) {
      const mStart = m.index;
      const mEnd = m.index + m[0].length;
      if (mStart < relCut && mEnd >= relCut) {
        const candidate = winStart + mStart;
        if (candidate > 0 && candidate < cut) cut = candidate;
      }
      if (mStart >= relCut) break;
    }
  }

  // 2. Snap backward to a structural token boundary first (up to 8 KiB for long OIDC JWTs / Bearer tokens).
  const minSnap = Math.max(1, cut - lookback);
  const isWordOrSecretChar = (c) => /[A-Za-z0-9._:=+/-]/u.test(c);
  if (cut < buf.length && isWordOrSecretChar(buf[cut - 1]) && isWordOrSecretChar(buf[cut])) {
    let snap = cut;
    while (snap > minSnap && isWordOrSecretChar(buf[snap - 1])) {
      snap -= 1;
    }
    if (snap > minSnap) cut = snap;
  }

  // 3. Never leave a dangling 'Bearer ', unclosed '<private'/'</private', or partial PEM header before cut.
  const baseIdx = Math.max(0, cut - 256);
  const lowerWin = buf.slice(baseIdx, Math.min(buf.length, cut + 64)).toLowerCase();
  for (const marker of ["<private", "</private", "-----begin", "-----end", "bearer "]) {
    let idx = lowerWin.lastIndexOf(marker);
    while (idx !== -1) {
      const absIdx = baseIdx + idx;
      if (absIdx < cut) {
        const afterMarker = buf.slice(absIdx, cut);
        if (marker === "bearer ") {
          if (/^\s*$/u.test(buf.slice(absIdx + marker.length, cut)) && absIdx > 0) {
            cut = absIdx;
          }
        } else {
          const closedTag = marker.startsWith("<") && afterMarker.includes(">");
          const closedPem = marker.startsWith("-----") && afterMarker.endsWith("-----");
          if (!closedTag && !closedPem && absIdx > 0) {
            cut = absIdx;
          }
        }
        break;
      }
      idx = lowerWin.lastIndexOf(marker, idx - 1);
    }
  }

  return Math.max(1, cut);
}

/**
 * Stateful, chunk-boundary-safe streaming redactor for worker stdout/stderr pipes.
 * - Uses StringDecoder("utf8") so multi-byte characters never split across chunks.
 * - Buffers until newline (bounded to maxLineBytes with boundary-aware cut selection)
 *   so tokens, PEM headers, and tags split across OS pipe chunks or >64 KiB JSON lines
 *   cannot evade redaction.
 * - Preserves <private> nesting depth (including multiline <private\n...> openers)
 *   and open PEM private-key blocks across chunks in strict O(n) time.
 */
export function createStreamRedactor({ maxLineBytes = 65_536, overlapTail = 512 } = {}) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let privateDepth = 0;
  let pendingTagKind = null; // null | "open" | "close"
  let pendingTagBuf = "";
  let inPem = false;

  const stripStatefulPrivate = (segment, isFinal) => {
    const src = pendingTagBuf ? pendingTagBuf + segment : segment;
    pendingTagBuf = "";
    const lower = src.toLowerCase();
    const len = src.length;
    let out = "";
    let emitFrom = 0;
    let pos = 0;
    let nextGt = -2;

    if (pendingTagKind !== null) {
      const tagStart = 0;
      const nameEnd = pendingTagKind === "open" ? 8 : 9;
      nextGt = lower.indexOf(">", nameEnd);
      const innerLt = lower.indexOf("<", nameEnd);
      if (nextGt === -1 && innerLt === -1) {
        if (isFinal) {
          const kind = pendingTagKind;
          pendingTagKind = null;
          if (privateDepth > 0) {
            privateDepth = 0;
            return "[REDACTED:private]";
          }
          return kind ? src : "";
        }
        // Still waiting for closing '>' across newlines; cap held tag buffer to prevent OOM.
        if (src.length <= 512) {
          pendingTagBuf = src;
          return "";
        }
        // Oversized malformed opener without '>' — fail closed if inside private, else drop pending tag state.
        pendingTagKind = null;
        pos = nameEnd;
      } else if (innerLt !== -1 && (nextGt === -1 || innerLt < nextGt)) {
        pendingTagKind = null;
        pos = innerLt;
      } else {
        const wasOpen = pendingTagKind === "open";
        pendingTagKind = null;
        if (wasOpen) {
          privateDepth += 1;
          emitFrom = nextGt + 1;
        } else if (privateDepth > 0) {
          privateDepth -= 1;
          emitFrom = nextGt + 1;
          if (privateDepth === 0) out += "[REDACTED:private]";
        } else {
          emitFrom = tagStart;
        }
        pos = nextGt + 1;
      }
    }

    while (pos < len) {
      const lt = lower.indexOf("<", pos);
      if (lt === -1) break;

      let isClose = false;
      let nameEnd = -1;
      if (lower.startsWith("<private", lt)) {
        nameEnd = lt + 8;
      } else if (lower.startsWith("</private", lt)) {
        isClose = true;
        nameEnd = lt + 9;
      } else {
        pos = lt + 1;
        continue;
      }

      if (nameEnd < len && !isTagNameBoundary(lower[nameEnd])) {
        pos = lt + 1;
        continue;
      }

      if (nextGt < nameEnd) {
        nextGt = lower.indexOf(">", nameEnd);
      }
      if (nextGt === -1) {
        const innerLt = lower.indexOf("<", nameEnd);
        if (innerLt !== -1) {
          pos = innerLt;
          continue;
        }
        if (!isFinal && len - lt <= 512) {
          if (privateDepth === 0) out += src.slice(emitFrom, lt);
          pendingTagKind = isClose ? "close" : "open";
          pendingTagBuf = src.slice(lt);
          return out;
        }
        break;
      }

      const innerLt = lower.indexOf("<", nameEnd);
      if (innerLt !== -1 && innerLt < nextGt) {
        pos = innerLt;
        continue;
      }

      if (!isClose) {
        if (privateDepth === 0) out += src.slice(emitFrom, lt);
        privateDepth += 1;
        emitFrom = nextGt + 1;
      } else if (privateDepth > 0) {
        privateDepth -= 1;
        emitFrom = nextGt + 1;
        if (privateDepth === 0) out += "[REDACTED:private]";
      }
      pos = nextGt + 1;
    }

    if (privateDepth === 0) {
      out += src.slice(emitFrom);
    } else if (isFinal) {
      out += "[REDACTED:private]";
      privateDepth = 0;
    }
    return out;
  };

  const stripStatefulPem = (segment, isFinal) => {
    let cur = segment;
    let out = "";
    while (cur.length > 0) {
      if (!inPem) {
        PEM_OPEN_RE.lastIndex = 0;
        const m = PEM_OPEN_RE.exec(cur);
        if (!m) {
          out += cur;
          break;
        }
        out += cur.slice(0, m.index);
        cur = cur.slice(m.index + m[0].length);
        inPem = true;
      } else {
        PEM_CLOSE_RE.lastIndex = 0;
        const m = PEM_CLOSE_RE.exec(cur);
        if (!m) {
          if (isFinal) {
            out += "[REDACTED:private_key]";
            inPem = false;
          }
          break;
        }
        out += "[REDACTED:private_key]";
        cur = cur.slice(m.index + m[0].length);
        inPem = false;
      }
    }
    return out;
  };

  const processSegment = (segment, isFinal) => {
    if (!segment && !pendingTagBuf && !isFinal) return "";
    let text = stripStatefulPrivate(segment, isFinal);
    text = stripStatefulPem(text, isFinal);
    if (!text) return "";
    return redactText(text).text;
  };

  return {
    push(chunk) {
      pending += typeof chunk === "string" ? chunk : decoder.write(chunk);
      let emitted = "";

      for (;;) {
        const nl = pending.indexOf("\n");
        if (nl === -1) break;
        const line = pending.slice(0, nl + 1);
        pending = pending.slice(nl + 1);
        emitted += processSegment(line, false);
      }

      while (pending.length > maxLineBytes) {
        const targetCut = Math.max(1, pending.length - overlapTail);
        const cutAt = findSafeFlushCut(pending, targetCut);
        const head = pending.slice(0, cutAt);
        pending = pending.slice(cutAt);
        emitted += processSegment(head, false);
        if (pending.length > maxLineBytes && cutAt === 1) {
          // Extreme degenerate case: flush half to guarantee progress.
          const half = Math.floor(pending.length / 2);
          emitted += processSegment(pending.slice(0, half), false);
          pending = pending.slice(half);
        }
      }

      return emitted;
    },

    flush() {
      pending += decoder.end();
      const tail = pending;
      pending = "";
      return processSegment(tail, true);
    },
  };
}

const STRIPPED_WORKER_ENV_VARS = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "CODEX_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENAI_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "XAI_API_KEY",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
]);

/**
 * Builds a clean environment for spawned OAuth worker CLIs:
 * strips provider API-key selectors, git/npm/cloud tokens, parent gateway
 * overrides, all AWS_* variables, and all ANTIGRAVITY_* host variables.
 */
export function cleanWorkerEnv(source = process.env, extra = {}) {
  const out = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (
      STRIPPED_WORKER_ENV_VARS.has(upper) ||
      upper.startsWith("ANTIGRAVITY_") ||
      upper.startsWith("AWS_")
    ) {
      continue;
    }
    out[k] = v;
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined) out[k] = String(v);
  }
  return out;
}
