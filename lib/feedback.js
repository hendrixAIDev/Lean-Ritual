"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { MAX_UPLOAD_BYTES } = require("./uploads");
const { normalizeUA, parseUA } = require("../public/client-errors");
const { ALERT_TIMEOUT_MS, parseAlertUrl, sendAlert } = require("./alerts");

const MAX_MESSAGE_LEN = 2000;
const MAX_BODY_BYTES = 21 * 1024 * 1024;
const DEFAULT_DAILY_LIMIT = 10;
const DEFAULT_GLOBAL_DAILY_LIMIT = 100;
const DEFAULT_MAX_CONCURRENT = 2;
const MAX_DIM = 20000;
const MIN_DPR = 0.25;
const MAX_DPR = 10;

const ALLOWED_TYPES = new Set(["bug", "idea", "other"]);
const ALLOWED_CONNECTOR_KINDS = new Set(["bug", "ux", "feature", "praise", "error_report"]);
const ALLOWED_LANES = new Set(["user_feedback", "hendrix_bug"]);
const CONNECTOR_KIND_TO_TYPE = {
  bug: "bug",
  error_report: "bug",
  ux: "idea",
  feature: "idea",
  praise: "other"
};
const ALLOWED_SURFACES = new Set(["pwa", "mcp", "connector", "cli"]);
const ALLOWED_PAGES = new Set([
  "today", "food", "log", "fb", "me", "setup", "boot", "consent",
  "login", "app", "privacy", "terms", "guide", "unknown"
]);
const ALLOWED_LANGS = new Set(["zh", "en", "unknown"]);
const ALLOWED_IMAGE_TYPES = /^image\/(jpeg|png|webp|gif|heic|heif)$/i;
const REV_HEX_RE = /^[0-9a-f]{7,40}$/i;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const SCREEN_STR_RE = /^(\d{1,5})x(\d{1,5})(?: \((\d{1,5})x(\d{1,5}), dpr (\d{1,2}(?:\.\d{1,2})?)\))?$/;
const INLINE_CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u2028-\u202F\u2060-\u206F\uFEFF\uFFF9-\uFFFB]+/g;
const MESSAGE_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u2028-\u202F\u2060-\u206F\uFEFF\uFFF9-\uFFFB]/g;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

// Shared deterministic anti-fuzz rules (mirrored in bin/leanritual.js and sync-lean-ritual-feedback.py,
// aligned 1:1 with solo-desk receiver validation).
const RAW_MESSAGE_MAX_UNITS = 4096;
const META_FIELD_LIMITS = {
  type: 32,
  kind: 32,
  category: 32,
  surface: 32,
  version: 64,
  author_alias: 128,
  page: 256,
  context: 512,
  error_code: 128,
  devicePage: 256,
  deviceRevision: 64,
  deviceLang: 64,
  deviceScreen: 256,
  deviceUserAgent: 1024,
  deviceClientTime: 64,
  clientTime: 64
};
const DISALLOWED_ASCII_CONTROL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;
const CJK_CHAR_RE = /[\u4e00-\u9fff]/g;
const ALPHA_CJK_CHAR_RE = /[A-Za-z\u4e00-\u9fff]/g;
const REPEATED_CHAR_10_RE = /(.)\1{9,}/su;
const BARE_PROBE_LITERALS = new Set([
  "0", "1", "-1", "true", "false", "null", "undefined", "nan",
  "[]", "{}", "[object object]",
  "test", "testing", "ping", "pong", "probe", "fuzz", "fuzzer", "health", "healthcheck",
  "hello", "asdf"
]);
const PROBE_AND_SMOKE_MARKERS = [
  "/tmp/pp-fuzz",
  "pp-fuzz",
  "__proto__",
  "constructor.prototype",
  "${jndi:",
  "<script",
  "javascript:",
  "../../etc/",
  "/etc/passwd",
  "wp-admin",
  "sqlmap",
  "[smoke-test]",
  "stage7-smoke",
  "solodesk-smoke",
  "[e2e-smoke]",
  "e2e-smoke-probe"
];

// Technical bug vs human product feedback routing rules (aligned with solo-desk lanes).
const HARD_TECHNICAL_TYPES = new Set(["error_report", "error", "telemetry", "exception"]);
const BUG_TAG_TYPES = new Set(["bug", "crash", "defect", "issue"]);
const FEATURE_TAG_TYPES = new Set(["feature", "idea", "request", "suggestion"]);
const PRAISE_TAG_TYPES = new Set(["praise", "love", "positive", "compliment"]);
const STRONG_TECH_EVIDENCE_RE = new RegExp(
  [
    "(?<![A-Za-z])crash(?:e[sd]|ing)?(?![A-Za-z])",
    "(?<![A-Za-z])(?:TypeError|ReferenceError|SyntaxError|RangeError|UnhandledPromiseRejection|SQLITE_[A-Z_]+|D1_ERROR|ECONNREFUSED|ETIMEDOUT|ERR_[A-Z0-9_]+|CORS|CSP|segfault|traceback|exception)(?![A-Za-z])",
    "(?<![A-Za-z])panic:",
    "(?<![A-Za-z])stack\\s*trace(?![A-Za-z])",
    "(?<![A-Za-z])at\\s+(?:async\\s+)?[^\\s()]+\\s*\\([^()\\n]+:\\d+:\\d+\\)",
    "(?<![A-Za-z])at\\s+(?:async\\s+)?(?:file://|https?://|/|\\.{1,2}/|[A-Za-z]:\\\\)\\S+:\\d+:\\d+",
    "[^\\s@]+@(?:https?://|file://|/)\\S+:\\d+:\\d+",
    "(?<![A-Za-z])at\\s+Object\\.<anonymous>",
    "(?<![A-Za-z])at\\s+async\\s+",
    "https?://\\S+:\\d+:\\d+",
    "(?<![A-Za-z0-9])HTTP\\s*(?:/\\d(?:\\.\\d)?)?\\s*[45]\\d{2}(?![0-9])",
    "(?<![A-Za-z0-9])(?:status(?:\\s+code)?|error|code)\\s*[:#]?\\s*[45]\\d{2}(?![0-9])",
    "(?:报错|错误)\\s*[:#：]?\\s*[45]\\d{2}(?![0-9])",
    "闪退|崩溃|白屏|黑屏|卡死|报错|异常退出|死循环"
  ].join("|"),
  "i"
);
const INTERROGATIVE_WISH_MASK_RE = /能不能|可不可以|会不会|能否/g;
const MALFUNCTION_RE = /(?<![A-Za-z])(?:doesn['’]?t\s+work|does\s+not\s+work|not\s+working|won['’]?t\s+(?:load|open|save|work|sync|submit)|can['’]?t\s+(?:login|log\s+in|sign\s+in|save|open|load|sync|submit|upload)|cannot\s+(?:login|log\s+in|sign\s+in|save|open|load|sync|submit|upload)|failed\s+to|fails\s+to|broken|stuck|hangs?|freez(?:e[sd]?|ing)|froze|blank(?:\s+screen)?|white\s+screen|data\s+loss|lost\s+(?:my\s+)?data|unresponsive|infinite\s+loop|logout\s+loop|overlap(?:s|ped|ping)?|misalign(?:ed)?)(?![A-Za-z])|打不开|点不动|点不了|没反应|保存失败|登录失败|同步失败|加载失败|上传失败|无法|不能|失败|丢失|卡住|错位|遮挡|登不上|进不去|加载不出来|保存不了/i;
const FEATURE_WISH_RE = /(?<![A-Za-z])(?:feature\s+request|would\s+love|please\s+add|could\s+you\s+add|wish\s+there\s+was|support\s+for|apple\s+health|export\s+csv|dark\s+mode)(?![A-Za-z])|能不能|可不可以|能否|希望|想要|如果能|求加|增加|新增|导出|夜间模式|暗黑模式|支持\s*apple\s*health|同步/i;
const UX_FEEDBACK_RE = /(?<![A-Za-z])(?:too\s+small|too\s+big|hard\s+to\s+read|confusing|font|color|contrast|pricing|price|expensive|spacing|ui\s+feels|ux|clear\s+and\s+fair|love\s+the)(?![A-Za-z])|建议|太小|太大|看不清|配色|字体|价格|太贵|季卡|年卡|月卡|定价|收费|体验|很好|好用|喜欢|清晰/i;

function isWellFormedUnicode(str) {
  if (typeof str !== "string") return false;
  if (typeof str.isWellFormed === "function") return str.isWellFormed();
  return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(str);
}

function clipUtf16Safe(raw, maxUnits) {
  let s = typeof raw === "string" ? raw : "";
  if (!isWellFormedUnicode(s)) {
    s = typeof s.toWellFormed === "function" ? s.toWellFormed() : s.replace(/[\uD800-\uDFFF]/g, "\uFFFD");
  }
  if (s.length <= maxUnits) return s;
  let end = maxUnits;
  if (end > 0) {
    const last = s.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  }
  return s.slice(0, end);
}

function stripMatchingQuotes(raw) {
  let s = String(raw || "").trim();
  while (
    s.length >= 2 &&
    ((s.startsWith("\"") && s.endsWith("\"")) || (s.startsWith("'") && s.endsWith("'")))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

// Strictly O(n) linear-time format-string probe detector with 100% solo-desk receiver parity
// (covers solo-desk /(%[0-9.*$-]*[sdnxXpu]){2,}|%[0-9$]*n\b/ plus full C printf specifiers).
function hasPrintfProbe(str) {
  if (typeof str !== "string" || !str.includes("%")) return false;
  const len = str.length;

  // Pass 1: exact deterministic O(n) DFA equivalent to solo-desk PRINTF_FUZZ_RE:
  // /(%[0-9.*$-]*[sdnxXpu]){2,}|%[0-9$]*n\b/
  let i = 0;
  let consec = 0;
  while (i < len) {
    if (str.charCodeAt(i) !== 37 /* % */) {
      consec = 0;
      i++;
      continue;
    }
    let j = i + 1;
    let onlyDigitsDollar = true;
    while (j < len) {
      const ch = str.charCodeAt(j);
      if ((ch >= 48 && ch <= 57) || ch === 36 /* $ */) {
        j++;
      } else if (ch === 46 /* . */ || ch === 42 /* * */ || ch === 45 /* - */) {
        onlyDigitsDollar = false;
        j++;
      } else {
        break;
      }
    }
    if (j < len) {
      const spec = str[j];
      if (spec === "n" && onlyDigitsDollar) {
        const next = j + 1 < len ? str.charCodeAt(j + 1) : 0;
        const isWord =
          (next >= 48 && next <= 57) ||
          (next >= 65 && next <= 90) ||
          (next >= 97 && next <= 122) ||
          next === 95;
        if (!isWord) return true;
      }
      if ("sdnxXpu".includes(spec)) {
        consec++;
        if (consec >= 2) return true;
        i = j + 1;
        continue;
      }
    }
    consec = 0;
    i = j;
  }

  // Pass 2: linear O(n) C printf specifier scanner (positional $, flags [-+0#'], wildcard/numeric width &
  // precision, length modifiers hh|ll|[hlLqjzt], conversion [diouxXeEfFgGaAcspCSn]) for separated probes.
  i = 0;
  let specCount = 0;
  while (i < len) {
    if (str.charCodeAt(i) !== 37 /* % */) {
      i++;
      continue;
    }
    const prevIsDigit = i > 0 && str.charCodeAt(i - 1) >= 48 && str.charCodeAt(i - 1) <= 57;
    let j = i + 1;
    const posStart = j;
    if (j < len && str.charCodeAt(j) >= 49 && str.charCodeAt(j) <= 57) {
      let p = j + 1;
      while (p < len && str.charCodeAt(p) >= 48 && str.charCodeAt(p) <= 57) p++;
      if (p < len && str.charCodeAt(p) === 36 /* $ */) j = p + 1;
    }
    while (j < len && "-+0#'".includes(str[j])) j++;
    if (j < len && str.charCodeAt(j) === 42 /* * */) {
      j++;
      if (j < len && str.charCodeAt(j) >= 49 && str.charCodeAt(j) <= 57) {
        let p = j + 1;
        while (p < len && str.charCodeAt(p) >= 48 && str.charCodeAt(p) <= 57) p++;
        if (p < len && str.charCodeAt(p) === 36 /* $ */) j = p + 1;
      }
    } else {
      while (j < len && str.charCodeAt(j) >= 48 && str.charCodeAt(j) <= 57) j++;
    }
    if (j < len && str.charCodeAt(j) === 46 /* . */) {
      j++;
      if (j < len && str.charCodeAt(j) === 42 /* * */) {
        j++;
        if (j < len && str.charCodeAt(j) >= 49 && str.charCodeAt(j) <= 57) {
          let p = j + 1;
          while (p < len && str.charCodeAt(p) >= 48 && str.charCodeAt(p) <= 57) p++;
          if (p < len && str.charCodeAt(p) === 36 /* $ */) j = p + 1;
        }
      } else {
        while (j < len && str.charCodeAt(j) >= 48 && str.charCodeAt(j) <= 57) j++;
      }
    }
    if (j + 1 < len && ((str[j] === "h" && str[j + 1] === "h") || (str[j] === "l" && str[j + 1] === "l"))) {
      j += 2;
    } else if (j < len && "hlLqjzt".includes(str[j])) {
      j += 1;
    }
    if (j < len) {
      const conv = str[j];
      const nextCh = j + 1 < len ? str.charCodeAt(j + 1) : 0;
      const nextIsAlpha = (nextCh >= 65 && nextCh <= 90) || (nextCh >= 97 && nextCh <= 122);
      if (conv === "n" && !prevIsDigit && !nextIsAlpha) return true;
      if ("diouxXeEfFgGaAcspCS".includes(conv)) {
        const nextIsPct = j + 1 < len && str.charCodeAt(j + 1) === 37;
        if ((!prevIsDigit || nextIsPct) && (!nextIsAlpha || nextIsPct)) {
          specCount++;
          if (specCount >= 2) return true;
        }
        i = j + 1;
        continue;
      }
    }
    i = j > posStart ? j : i + 1;
  }
  return false;
}

function containsProbeOrSmokeMarker(raw) {
  if (typeof raw !== "string" || !raw) return false;
  const lower = raw.toLowerCase();
  return PROBE_AND_SMOKE_MARKERS.some(marker => lower.includes(marker));
}

function canonicalizeFeedbackMessage(raw) {
  return raw.replace(/\r\n?/g, "\n").replace(MESSAGE_CONTROL_RE, "").trim();
}

const NORMALIZED_META_FIELD_LIMITS = {
  type: 32,
  kind: 32,
  category: 32,
  surface: 32,
  version: 64,
  appversion: 64,
  authoralias: 128,
  page: 256,
  route: 256,
  context: 512,
  errorcode: 128,
  devicepage: 256,
  devicerevision: 64,
  devicelang: 64,
  devicescreen: 256,
  deviceuseragent: 1024,
  deviceclienttime: 64,
  clienttime: 64,
  revision: 64,
  lang: 64,
  locale: 64,
  screen: 256,
  useragent: 1024,
  ua: 1024
};
const MAX_META_KEY_LEN = 128;

function lookupMetaFieldLimit(key) {
  if (typeof key !== "string") return 256;
  if (Object.prototype.hasOwnProperty.call(META_FIELD_LIMITS, key)) {
    return META_FIELD_LIMITS[key];
  }
  const norm = key.replace(INLINE_CONTROL_RE, " ").trim().toLowerCase().replace(/[_-]/g, "");
  if (Object.prototype.hasOwnProperty.call(NORMALIZED_META_FIELD_LIMITS, norm)) {
    return NORMALIZED_META_FIELD_LIMITS[norm];
  }
  return 256;
}

function checkMetadataAntiFuzz(fields, depth = 0) {
  if (!fields || typeof fields !== "object" || depth > 6) return null;
  for (const [key, val] of Object.entries(fields)) {
    if (key.length > MAX_META_KEY_LEN) return "metadata_too_long";
    if (!isWellFormedUnicode(key)) return "malformed_unicode";
    if (DISALLOWED_ASCII_CONTROL_RE.test(key)) return "control_char";
    const canonicalKey = key.replace(INLINE_CONTROL_RE, " ").trim();
    if (containsProbeOrSmokeMarker(key) || containsProbeOrSmokeMarker(canonicalKey)) return "probe_marker";
    if (hasPrintfProbe(key) || hasPrintfProbe(canonicalKey)) return "printf_probe";
    if (val === undefined || val === null) continue;
    if (typeof val === "object") {
      const nested = checkMetadataAntiFuzz(val, depth + 1);
      if (nested) return nested;
      continue;
    }
    if (typeof val !== "string") continue;
    const limit = lookupMetaFieldLimit(key);
    if (val.length > limit) return "metadata_too_long";
    if (!isWellFormedUnicode(val)) return "malformed_unicode";
    if (DISALLOWED_ASCII_CONTROL_RE.test(val)) return "control_char";
    const canonicalVal = val.replace(INLINE_CONTROL_RE, " ").trim();
    if (containsProbeOrSmokeMarker(val) || containsProbeOrSmokeMarker(canonicalVal)) return "probe_marker";
    if (hasPrintfProbe(val) || hasPrintfProbe(canonicalVal)) return "printf_probe";
  }
  return null;
}

function detectFeedbackFuzzReason(rawMessage, metadata = null) {
  const metaReason = checkMetadataAntiFuzz(metadata);
  if (metaReason) return metaReason;
  if (typeof rawMessage !== "string") return "invalid_type";
  if (rawMessage.length > RAW_MESSAGE_MAX_UNITS) return "message_too_long";
  if (!isWellFormedUnicode(rawMessage)) return "malformed_unicode";
  if (DISALLOWED_ASCII_CONTROL_RE.test(rawMessage)) return "control_char";
  const cleaned = canonicalizeFeedbackMessage(rawMessage);
  if (!cleaned) return "empty";
  if (cleaned.length > MAX_MESSAGE_LEN) return "message_too_long";
  if (containsProbeOrSmokeMarker(rawMessage) || containsProbeOrSmokeMarker(cleaned)) return "probe_marker";
  const unquotedLower = stripMatchingQuotes(cleaned).toLowerCase();
  if (BARE_PROBE_LITERALS.has(unquotedLower)) return "bare_literal";
  const cjkCount = (cleaned.match(CJK_CHAR_RE) || []).length;
  const codePointLen = Array.from(cleaned).length;
  if (codePointLen < 8 && cjkCount < 4) return "too_short";
  const alphaCjkCount = (cleaned.match(ALPHA_CJK_CHAR_RE) || []).length;
  if (alphaCjkCount < 2) return "insufficient_letters";
  if (REPEATED_CHAR_10_RE.test(cleaned)) return "repeated_chars";
  if (hasPrintfProbe(cleaned)) return "printf_probe";
  return null;
}

function classifyFeedbackRouting({ type = "", kind = "", category = "", message = "", context = "", errorCode = "" } = {}) {
  const rawTag = String(kind || category || type || "").trim().toLowerCase();
  const msg = String(message || "");
  const ctxText = typeof context === "string" ? context : "";
  const techText = ctxText ? `${msg}\n${ctxText}` : msg;
  const hasErrCode = typeof errorCode === "string" && errorCode.trim().length > 0;

  // Step A: Strong technical evidence across ALL kinds and connector context -> hendrix_bug.
  if (HARD_TECHNICAL_TYPES.has(rawTag)) {
    return { category: "bug", kind: "error_report", lane: "hendrix_bug" };
  }
  if (hasErrCode || STRONG_TECH_EVIDENCE_RE.test(techText)) {
    return {
      category: "bug",
      kind: rawTag === "error_report" ? "error_report" : "bug",
      lane: "hendrix_bug"
    };
  }

  // Step B: Mask polite interrogatives ("能不能", "可不可以", "能否") before checking malfunction terms,
  // and disambiguate pure feature wishes and subjective UX/sizing/pricing feedback before any generic bug fallback.
  const maskedMsg = msg.replace(INTERROGATIVE_WISH_MASK_RE, " ");
  const hasMalfunction = MALFUNCTION_RE.test(maskedMsg);
  if (!hasMalfunction) {
    const isFeatureWish = FEATURE_WISH_RE.test(msg);
    const isUxFeedback = UX_FEEDBACK_RE.test(msg);
    if (isFeatureWish && !isUxFeedback) {
      return { category: "feature", kind: "feature", lane: "user_feedback" };
    }
    if (isUxFeedback && !isFeatureWish) {
      return { category: "ux", kind: PRAISE_TAG_TYPES.has(rawTag) ? "praise" : "ux", lane: "user_feedback" };
    }
    if (isFeatureWish && isUxFeedback) {
      if (/(?:定价|价格|季卡|年卡|月卡|收费|pricing|price|expensive|太小|太大|配色|字体)/i.test(msg)) {
        return { category: "ux", kind: "ux", lane: "user_feedback" };
      }
      return { category: "feature", kind: "feature", lane: "user_feedback" };
    }
  }

  // Step C: Functional malfunction symptoms -> hendrix_bug.
  if (hasMalfunction) {
    return { category: "bug", kind: "bug", lane: "hendrix_bug" };
  }

  // Step D: Remaining tag-based routing.
  if (BUG_TAG_TYPES.has(rawTag)) {
    return { category: "bug", kind: "bug", lane: "hendrix_bug" };
  }
  if (FEATURE_TAG_TYPES.has(rawTag)) {
    return { category: "feature", kind: "feature", lane: "user_feedback" };
  }
  if (PRAISE_TAG_TYPES.has(rawTag)) {
    return { category: "ux", kind: "praise", lane: "user_feedback" };
  }
  return { category: "ux", kind: "ux", lane: "user_feedback" };
}

function fail(status, code, message) {
  return Object.assign(new Error(message || code), { status, code });
}

function positiveInt(raw, fallback, name) {
  const n = raw == null || String(raw).trim() === "" ? fallback : Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`${name} must be a positive integer`);
  return n;
}

function feedbackOptions(env = process.env) {
  return {
    daily: positiveInt(env.FEEDBACK_DAILY_LIMIT, DEFAULT_DAILY_LIMIT, "FEEDBACK_DAILY_LIMIT"),
    globalDaily: positiveInt(env.FEEDBACK_GLOBAL_DAILY_LIMIT, DEFAULT_GLOBAL_DAILY_LIMIT, "FEEDBACK_GLOBAL_DAILY_LIMIT"),
    alertUrl: typeof env.ALERT_URL === "string" ? env.ALERT_URL.trim() : ""
  };
}

function sanitizeType(raw) {
  if (typeof raw !== "string") throw fail(400, "bad_request", "请选择反馈类型");
  if (raw.length > META_FIELD_LIMITS.type) throw fail(400, "bad_request", "反馈类型无效");
  const v = raw.trim().toLowerCase();
  if (!ALLOWED_TYPES.has(v)) throw fail(400, "bad_request", "反馈类型无效");
  return v;
}

function sanitizeConnectorKind(raw) {
  if (typeof raw !== "string") throw fail(400, "bad_request", "Invalid feedback kind");
  if (raw.length > META_FIELD_LIMITS.kind) {
    throw fail(400, "bad_request", "kind must be one of: bug, ux, feature, praise, error_report");
  }
  const v = raw.trim().toLowerCase();
  if (!ALLOWED_CONNECTOR_KINDS.has(v)) {
    throw fail(400, "bad_request", "kind must be one of: bug, ux, feature, praise, error_report");
  }
  return v;
}

function sanitizeSurface(raw) {
  if (typeof raw !== "string" || raw.length > META_FIELD_LIMITS.surface) return "pwa";
  const v = raw.trim().toLowerCase();
  return ALLOWED_SURFACES.has(v) ? v : "pwa";
}

function sanitizeMessage(raw, metadata = null) {
  if (typeof raw !== "string") throw fail(400, "bad_request", "请填写意见反馈内容");
  if (raw.length > RAW_MESSAGE_MAX_UNITS) {
    throw fail(400, "message_too_long", `意见反馈内容最多 ${MAX_MESSAGE_LEN} 字`);
  }
  if (!isWellFormedUnicode(raw)) {
    throw fail(400, "invalid_feedback_message", "Invalid feedback message");
  }
  if (DISALLOWED_ASCII_CONTROL_RE.test(raw)) {
    throw fail(400, "invalid_feedback_message", "Invalid feedback message");
  }
  const cleaned = canonicalizeFeedbackMessage(raw);
  if (!cleaned) throw fail(400, "bad_request", "请填写意见反馈内容");
  // Enforce UTF-16 code-unit length <= 2000 to match solo-desk receiver validation 1:1.
  if (cleaned.length > MAX_MESSAGE_LEN) {
    throw fail(400, "message_too_long", `意见反馈内容最多 ${MAX_MESSAGE_LEN} 字`);
  }
  const fuzzReason = detectFeedbackFuzzReason(raw, metadata);
  if (fuzzReason) {
    throw fail(400, "invalid_feedback_message", "Please enter a meaningful feedback message.");
  }
  return cleaned;
}

function sanitizeRevision(raw, serverRevision) {
  const fallback = serverRevision && REV_HEX_RE.test(serverRevision)
    ? serverRevision.slice(0, 12).toLowerCase()
    : "dev";
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw !== "string") throw fail(400, "bad_request", "设备信息格式无效");
  const trimmed = raw.replace(INLINE_CONTROL_RE, "").trim();
  if (REV_HEX_RE.test(trimmed)) return trimmed.slice(0, 12).toLowerCase();
  if (trimmed === "dev") return "dev";
  return fallback;
}

function sanitizeUserAgent(raw) {
  if (raw === undefined || raw === null || raw === "") return "Other/Other";
  if (typeof raw !== "string") throw fail(400, "bad_request", "设备信息格式无效");
  const trimmed = clipUtf16Safe(raw.replace(INLINE_CONTROL_RE, " ").trim(), 300);
  if (!trimmed) return "Other/Other";
  const direct = normalizeUA(trimmed);
  if (direct !== "Other/Other" || trimmed === "Other/Other") return direct;
  return parseUA(trimmed);
}

function validDim(n) {
  return typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= MAX_DIM;
}

function validDpr(n) {
  return typeof n === "number" && Number.isFinite(n) && n >= MIN_DPR && n <= MAX_DPR;
}

function sanitizeScreen(raw) {
  if (raw === undefined || raw === null || raw === "") return "unknown";
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const w = raw.width, h = raw.height;
    if (!validDim(w) || !validDim(h)) throw fail(400, "bad_request", "屏幕尺寸格式无效");
    const vw = raw.viewportWidth === undefined ? w : raw.viewportWidth;
    const vh = raw.viewportHeight === undefined ? h : raw.viewportHeight;
    if (!validDim(vw) || !validDim(vh)) throw fail(400, "bad_request", "屏幕尺寸格式无效");
    const dpr = raw.dpr === undefined ? 1 : raw.dpr;
    if (!validDpr(dpr)) throw fail(400, "bad_request", "屏幕尺寸格式无效");
    return `${w}x${h} (${vw}x${vh}, dpr ${dpr.toFixed(2)})`;
  }
  if (typeof raw !== "string") throw fail(400, "bad_request", "屏幕尺寸格式无效");
  const trimmed = raw.replace(INLINE_CONTROL_RE, "").trim();
  if (trimmed.length > 64) return "unknown";
  const m = trimmed.match(SCREEN_STR_RE);
  if (!m) return "unknown";
  const w = Number(m[1]), h = Number(m[2]);
  if (!validDim(w) || !validDim(h)) return "unknown";
  if (m[3] !== undefined) {
    const vw = Number(m[3]), vh = Number(m[4]), dpr = Number(m[5]);
    if (!validDim(vw) || !validDim(vh) || !validDpr(dpr)) return "unknown";
    return `${w}x${h} (${vw}x${vh}, dpr ${dpr.toFixed(2)})`;
  }
  return `${w}x${h}`;
}

function sanitizeDeviceInfo(raw, { includeDeviceInfo, releaseRevision, now = Date.now }) {
  if (includeDeviceInfo !== true) return null;
  if (raw !== undefined && raw !== null && (typeof raw !== "object" || Array.isArray(raw))) {
    throw fail(400, "bad_request", "设备信息格式无效");
  }
  const src = raw || {};
  if (src.page !== undefined && src.page !== null && typeof src.page !== "string") {
    throw fail(400, "bad_request", "设备信息格式无效");
  }
  if (src.lang !== undefined && src.lang !== null && typeof src.lang !== "string") {
    throw fail(400, "bad_request", "设备信息格式无效");
  }
  if (src.online !== undefined && src.online !== null && typeof src.online !== "boolean") {
    throw fail(400, "bad_request", "设备信息格式无效");
  }
  if (src.clientTime !== undefined && src.clientTime !== null && typeof src.clientTime !== "string") {
    throw fail(400, "bad_request", "设备信息格式无效");
  }
  // Enforce raw per-field length bounds before any string normalization.
  if (typeof src.page === "string" && src.page.length > META_FIELD_LIMITS.devicePage) {
    throw fail(400, "invalid_feedback_message", "Invalid feedback metadata");
  }
  if (typeof src.lang === "string" && src.lang.length > META_FIELD_LIMITS.deviceLang) {
    throw fail(400, "invalid_feedback_message", "Invalid feedback metadata");
  }
  if (typeof src.clientTime === "string" && src.clientTime.length > META_FIELD_LIMITS.deviceClientTime) {
    throw fail(400, "invalid_feedback_message", "Invalid feedback metadata");
  }
  if (typeof src.revision === "string" && src.revision.length > META_FIELD_LIMITS.deviceRevision) {
    throw fail(400, "invalid_feedback_message", "Invalid feedback metadata");
  }
  if (typeof src.userAgent === "string" && src.userAgent.length > META_FIELD_LIMITS.deviceUserAgent) {
    throw fail(400, "invalid_feedback_message", "Invalid feedback metadata");
  }
  if (typeof src.screen === "string" && src.screen.length > META_FIELD_LIMITS.deviceScreen) {
    throw fail(400, "invalid_feedback_message", "Invalid feedback metadata");
  }
  const rawPage = typeof src.page === "string" ? src.page.replace(INLINE_CONTROL_RE, "").trim().toLowerCase() : "";
  const rawLang = typeof src.lang === "string" ? src.lang.replace(INLINE_CONTROL_RE, "").trim().toLowerCase() : "";
  const rawTime = typeof src.clientTime === "string" ? clipUtf16Safe(src.clientTime.replace(INLINE_CONTROL_RE, "").trim(), 40) : "";
  const clientTime = ISO_UTC_RE.test(rawTime) && Number.isFinite(Date.parse(rawTime))
    ? rawTime
    : new Date(now()).toISOString();
  return {
    revision: sanitizeRevision(src.revision, releaseRevision),
    page: ALLOWED_PAGES.has(rawPage) ? rawPage : "unknown",
    userAgent: sanitizeUserAgent(src.userAgent),
    screen: sanitizeScreen(src.screen),
    lang: ALLOWED_LANGS.has(rawLang) ? rawLang : "unknown",
    online: typeof src.online === "boolean" ? src.online : null,
    clientTime
  };
}

function decodeScreenshot(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw fail(400, "bad_request", "截图格式无效");
  const contentType = String(raw.contentType || "").split(";")[0].trim();
  if (!ALLOWED_IMAGE_TYPES.test(contentType)) {
    throw fail(415, "bad_type", "照片格式无效，请使用 JPG、PNG、WebP 或已转换的 HEIC 照片");
  }
  if (typeof raw.dataBase64 !== "string") throw fail(400, "bad_request", "截图内容无效");
  const cleaned = raw.dataBase64.replace(/\s+/g, "");
  if (!cleaned || cleaned.length % 4 !== 0 || !BASE64_RE.test(cleaned)) {
    throw fail(400, "bad_request", "截图编码无效");
  }
  const approxBytes = Math.floor((cleaned.length * 3) / 4);
  if (approxBytes > MAX_UPLOAD_BYTES + 2) {
    throw fail(413, "too_large", "截图太大，不能超过 15 MB");
  }
  const buf = Buffer.from(cleaned, "base64");
  if (!buf.length) throw fail(415, "bad_type", "照片格式无效，请使用 JPG、PNG、WebP 或已转换的 HEIC 照片");
  if (buf.length > MAX_UPLOAD_BYTES) throw fail(413, "too_large", "截图太大，不能超过 15 MB");
  return buf;
}

// Never relay free-text message content, account identifiers, or device info to third-party alert channels.
function formatAlertBody(record) {
  const type = ALLOWED_TYPES.has(record.type) ? record.type : "other";
  const id = String(record.id || "").replace(INLINE_CONTROL_RE, "");
  const created = String(record.created || "").replace(INLINE_CONTROL_RE, "");
  const shot = record.screenshotBlobId ? "yes" : "no";
  return `[${type}] #${id} at ${created} screenshot=${shot}`;
}

async function sendFeedbackAlert({
  alertUrl,
  record,
  fetcher = fetch,
  timeoutMs = ALERT_TIMEOUT_MS,
  log = console.warn
}) {
  const tags = record.type === "bug" ? "bug" : record.type === "idea" ? "bulb" : "speech_balloon";
  return sendAlert({
    alertUrl,
    title: `Lean Ritual Feedback (${record.type})`,
    tags,
    body: formatAlertBody(record),
    fetcher,
    timeoutMs,
    log,
    label: "feedback alert"
  });
}

function createFeedback(db, dataDir, {
  uploads,
  accountData = null,
  releaseRevision = undefined,
  daily = DEFAULT_DAILY_LIMIT,
  globalDaily = DEFAULT_GLOBAL_DAILY_LIMIT,
  maxConcurrent = DEFAULT_MAX_CONCURRENT,
  alertUrl = "",
  fetcher = fetch,
  now = Date.now,
  log = console.warn
} = {}) {
  positiveInt(daily, DEFAULT_DAILY_LIMIT, "FEEDBACK_DAILY_LIMIT");
  positiveInt(globalDaily, DEFAULT_GLOBAL_DAILY_LIMIT, "FEEDBACK_GLOBAL_DAILY_LIMIT");
  positiveInt(maxConcurrent, DEFAULT_MAX_CONCURRENT, "FEEDBACK_MAX_CONCURRENT");

  db.exec(`
    CREATE TABLE IF NOT EXISTS feedback (
      id TEXT PRIMARY KEY,
      uid TEXT NOT NULL,
      type TEXT NOT NULL,
      message TEXT NOT NULL,
      screenshot_blob_id TEXT,
      device_info TEXT,
      created TEXT NOT NULL,
      surface TEXT NOT NULL DEFAULT 'pwa',
      category TEXT NOT NULL DEFAULT '',
      lane TEXT NOT NULL DEFAULT 'user_feedback'
    );
    CREATE INDEX IF NOT EXISTS feedback_created ON feedback(created DESC);
    CREATE INDEX IF NOT EXISTS feedback_uid ON feedback(uid, created DESC);
    CREATE TABLE IF NOT EXISTS feedback_usage (
      uid TEXT NOT NULL,
      day TEXT NOT NULL,
      n INTEGER NOT NULL,
      PRIMARY KEY(uid, day)
    );
  `);
  const fbCols = db.prepare("PRAGMA table_info(feedback)").all();
  if (!fbCols.some(c => c.name === "surface")) {
    db.exec("ALTER TABLE feedback ADD COLUMN surface TEXT NOT NULL DEFAULT 'pwa'");
  }
  if (!fbCols.some(c => c.name === "category")) {
    db.exec("ALTER TABLE feedback ADD COLUMN category TEXT NOT NULL DEFAULT ''");
  }
  if (!fbCols.some(c => c.name === "lane")) {
    db.exec("ALTER TABLE feedback ADD COLUMN lane TEXT NOT NULL DEFAULT 'user_feedback'");
  }

  let active = 0;
  const activeUsers = new Set();
  const staleBlobs = new Map();

  function removeBlobSafely(blobId, uid) {
    let cleanedDb = false;
    let cleanedFile = false;
    try {
      db.prepare("DELETE FROM blobs WHERE id = ? AND uid = ?").run(blobId, uid);
      cleanedDb = true;
    } catch (cleanErr) {
      log(`feedback screenshot cleanup db failed (${cleanErr?.code || cleanErr?.name || "error"})`);
    }
    // Only unlink the disk file after the DB row is removed so a committed blobs row
    // never points to a missing file (which would break NDJSON exports and snapshots).
    if (cleanedDb) {
      try {
        fs.rmSync(path.join(dataDir, "blobs", blobId), { force: true });
        cleanedFile = true;
      } catch (cleanErr) {
        log(`feedback screenshot cleanup file failed (${cleanErr?.code || cleanErr?.name || "error"})`);
      }
    }
    if (!cleanedDb || !cleanedFile) {
      log(`feedback screenshot cleanup incomplete (db=${cleanedDb} file=${cleanedFile})`);
    }
    return { cleanedDb, cleanedFile };
  }

  function sweep() {
    for (const [blobId, uid] of staleBlobs) {
      if (accountData?.isExporting?.(uid)) continue;
      try {
        if (db.prepare("SELECT 1 FROM feedback WHERE screenshot_blob_id = ?").get(blobId)) {
          staleBlobs.delete(blobId);
          continue;
        }
      } catch {
        continue;
      }
      const { cleanedDb } = removeBlobSafely(blobId, uid);
      if (cleanedDb) staleBlobs.delete(blobId);
    }
  }

  function checkRateLimit(uid, day) {
    const used = db.prepare("SELECT n FROM feedback_usage WHERE uid = ? AND day = ?").get(uid, day)?.n || 0;
    const total = db.prepare("SELECT COALESCE(SUM(n), 0) AS n FROM feedback_usage WHERE day = ?").get(day).n;
    if (used >= daily || total >= globalDaily) {
      throw fail(429, "feedback_rate_limited", "今天提交的意见反馈已达上限，请明天再试");
    }
  }

  function begin(uid) {
    if (typeof uid !== "string" || !uid) throw fail(401, "session_expired", "请先登录");
    accountData?.ensureActive?.(uid);
    if (active >= maxConcurrent || activeUsers.has(uid)) {
      throw fail(429, "feedback_busy", "意见反馈提交处理中，请稍后重试");
    }
    const day = new Date(now()).toISOString().slice(0, 10);
    checkRateLimit(uid, day);
    active++;
    activeUsers.add(uid);
    let released = false;
    return () => {
      if (!released) {
        released = true;
        active--;
        activeUsers.delete(uid);
      }
    };
  }

  async function submit(user, body, { prechecked = false } = {}) {
    if (!user || typeof user.id !== "string" || !user.id) throw fail(401, "session_expired", "请先登录");
    const release = prechecked ? null : begin(user.id);
    try {
      if (staleBlobs.size) sweep();
      if (!body || typeof body !== "object" || Array.isArray(body)) throw fail(400, "bad_request", "请求格式不正确");
      accountData?.ensureActive?.(user.id);

      const metaForFuzz = {
        type: body.type,
        category: body.category,
        page: body.page,
        surface: body.surface,
        version: body.version,
        author_alias: body.author_alias,
        error_code: body.error_code,
        ...(body.deviceInfo && typeof body.deviceInfo === "object" && !Array.isArray(body.deviceInfo)
          ? {
              devicePage: body.deviceInfo.page,
              deviceRevision: body.deviceInfo.revision,
              deviceUserAgent: body.deviceInfo.userAgent,
              deviceLang: body.deviceInfo.lang,
              deviceClientTime: body.deviceInfo.clientTime,
              deviceScreen: typeof body.deviceInfo.screen === "string" ? body.deviceInfo.screen : ""
            }
          : {})
      };
      if (checkMetadataAntiFuzz(metaForFuzz)) {
        throw fail(400, "invalid_feedback_message", "Please enter a meaningful feedback message.");
      }
      const type = sanitizeType(body.type);
      const message = sanitizeMessage(body.message, metaForFuzz);
      const includeDeviceInfo = body.includeDeviceInfo === true;
      const deviceInfo = sanitizeDeviceInfo(body.deviceInfo, { includeDeviceInfo, releaseRevision, now });
      const routing = classifyFeedbackRouting({
        type,
        category: typeof body.category === "string" ? body.category : "",
        message,
        errorCode: typeof body.error_code === "string" ? body.error_code : ""
      });

      // Check daily quota before decoding any screenshot payload.
      const day = new Date(now()).toISOString().slice(0, 10);
      checkRateLimit(user.id, day);

      const screenshotBuf = decodeScreenshot(body.screenshot);
      let savedBlob = null;
      if (screenshotBuf) {
        if (!uploads) throw fail(503, "server_error", "暂不支持上传截图");
        const releaseUpload = uploads.begin(user.id);
        try {
          const normalized = await uploads.normalize(screenshotBuf);
          accountData?.ensureActive?.(user.id);
          savedBlob = uploads.save(user.id, normalized, null);
        } finally {
          releaseUpload();
        }
      }

      const id = "fb_" + crypto.randomBytes(6).toString("hex");
      const created = new Date(now()).toISOString();
      const deviceInfoJson = deviceInfo ? JSON.stringify(deviceInfo) : null;
      const screenshotBlobId = savedBlob ? savedBlob.id : null;
      // In-app /api/feedback always records 'pwa'; never trust client-supplied body.surface.
      const surface = "pwa";

      let inTx = false;
      try {
        db.exec("BEGIN IMMEDIATE");
        inTx = true;
        accountData?.ensureActive?.(user.id);
        const txDay = new Date(now()).toISOString().slice(0, 10);
        checkRateLimit(user.id, txDay);
        db.prepare("INSERT INTO feedback_usage (uid, day, n) VALUES (?, ?, 1) ON CONFLICT(uid, day) DO UPDATE SET n = n + 1")
          .run(user.id, txDay);
        db.prepare("INSERT INTO feedback (id, uid, type, message, screenshot_blob_id, device_info, created, surface, category, lane) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(id, user.id, type, message, screenshotBlobId, deviceInfoJson, created, surface, routing.category, routing.lane);
        db.exec("COMMIT");
        inTx = false;
      } catch (err) {
        if (inTx) {
          try { db.exec("ROLLBACK"); } catch {}
        }
        if (savedBlob) {
          const { cleanedDb } = removeBlobSafely(savedBlob.id, user.id);
          if (!cleanedDb && staleBlobs.size < 100) {
            staleBlobs.set(savedBlob.id, user.id);
          }
        }
        throw err;
      }

      const record = {
        id,
        uid: user.id,
        type,
        category: routing.category,
        lane: routing.lane,
        message,
        screenshotBlobId,
        deviceInfo,
        created,
        surface
      };
      await sendFeedbackAlert({ alertUrl, record, fetcher, log });
      return { ok: true, id, created, hasScreenshot: !!screenshotBlobId, surface, category: routing.category, lane: routing.lane };
    } finally {
      if (release) release();
    }
  }

  async function submitConnector(user, body, { surface = "connector" } = {}) {
    if (!user || typeof user.id !== "string" || !user.id) throw fail(401, "session_expired", "Please sign in first");
    if (!body || typeof body !== "object" || Array.isArray(body)) throw fail(400, "bad_request", "Invalid request body");
    const metaForFuzz = {
      kind: body.kind,
      type: body.type,
      category: body.category,
      page: body.page,
      surface: body.surface,
      version: body.version,
      author_alias: body.author_alias,
      context: body.context,
      error_code: body.error_code
    };
    if (checkMetadataAntiFuzz(metaForFuzz)) {
      throw fail(400, "invalid_feedback_message", "Please enter a meaningful feedback message.");
    }
    const kind = sanitizeConnectorKind(body.kind);
    const type = CONNECTOR_KIND_TO_TYPE[kind] || "other";
    const message = sanitizeMessage(body.message, metaForFuzz);
    const normSurface = sanitizeSurface(surface);
    const pageRaw = typeof body.page === "string"
      ? clipUtf16Safe(body.page.replace(INLINE_CONTROL_RE, " ").trim(), 64)
      : "";
    const ctxRaw = typeof body.context === "string"
      ? clipUtf16Safe(body.context.replace(INLINE_CONTROL_RE, " ").trim(), 240)
      : "";
    const routing = classifyFeedbackRouting({
      type,
      kind,
      category: typeof body.category === "string" ? body.category : "",
      message,
      context: ctxRaw,
      errorCode: typeof body.error_code === "string" ? body.error_code : ""
    });
    const meta = {
      revision: sanitizeRevision(null, releaseRevision),
      kind: routing.kind,
      category: routing.category,
      lane: routing.lane,
      surface: normSurface,
      ...(pageRaw ? { page: pageRaw } : {}),
      ...(ctxRaw ? { context: ctxRaw } : {}),
      clientTime: new Date(now()).toISOString()
    };

    const release = begin(user.id);
    try {
      accountData?.ensureActive?.(user.id);
      const id = "fb_" + crypto.randomBytes(6).toString("hex");
      const created = new Date(now()).toISOString();
      const deviceInfoJson = JSON.stringify(meta);

      db.exec("BEGIN IMMEDIATE");
      try {
        accountData?.ensureActive?.(user.id);
        const txDay = new Date(now()).toISOString().slice(0, 10);
        checkRateLimit(user.id, txDay);
        db.prepare("INSERT INTO feedback_usage (uid, day, n) VALUES (?, ?, 1) ON CONFLICT(uid, day) DO UPDATE SET n = n + 1")
          .run(user.id, txDay);
        db.prepare("INSERT INTO feedback (id, uid, type, message, screenshot_blob_id, device_info, created, surface, category, lane) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)")
          .run(id, user.id, type, message, deviceInfoJson, created, normSurface, routing.category, routing.lane);
        db.exec("COMMIT");
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch {}
        throw err;
      }

      const record = {
        id,
        uid: user.id,
        type,
        category: routing.category,
        lane: routing.lane,
        message,
        screenshotBlobId: null,
        deviceInfo: meta,
        created,
        surface: normSurface
      };
      await sendFeedbackAlert({ alertUrl, record, fetcher, log });
      return { ok: true, id, kind: routing.kind, type, category: routing.category, lane: routing.lane, surface: normSurface, created };
    } finally {
      release();
    }
  }

  return { begin, submit, submitConnector, sweep };
}

module.exports = {
  MAX_MESSAGE_LEN,
  MAX_BODY_BYTES,
  DEFAULT_DAILY_LIMIT,
  DEFAULT_GLOBAL_DAILY_LIMIT,
  DEFAULT_MAX_CONCURRENT,
  ALLOWED_TYPES,
  ALLOWED_CONNECTOR_KINDS,
  ALLOWED_LANES,
  ALLOWED_SURFACES,
  feedbackOptions,
  isWellFormedUnicode,
  clipUtf16Safe,
  hasPrintfProbe,
  detectFeedbackFuzzReason,
  classifyFeedbackRouting,
  sanitizeType,
  sanitizeConnectorKind,
  sanitizeSurface,
  sanitizeMessage,
  sanitizeScreen,
  sanitizeUserAgent,
  sanitizeDeviceInfo,
  decodeScreenshot,
  parseAlertUrl,
  formatAlertBody,
  sendFeedbackAlert,
  createFeedback
};
