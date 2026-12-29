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
const INLINE_CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u061C\u200E\u200F\u2028-\u202E\u2066-\u2069]+/g;
const MESSAGE_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061C\u200E\u200F\u2028-\u202E\u2066-\u2069]/g;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

// Shared deterministic anti-fuzz rules (mirrored in bin/leanritual.js and sync-lean-ritual-feedback.py)
const DISALLOWED_ASCII_CONTROL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;
const CJK_CHAR_RE = /[\u4e00-\u9fff]/g;
const ALPHA_CJK_CHAR_RE = /[A-Za-z\u4e00-\u9fff]/g;
const REPEATED_CHAR_10_RE = /(.)\1{9,}/su;
const PRINTF_N_RE = /(?<!\d)%(?:\d+\$)?(?:hh|ll|[hlLzjt])?n(?![A-Za-z])/;
const PRINTF_MULTI_RE = /(?:%(?:\d+\$)?[-+0#]*\d*(?:\.\d+)?(?:hh|ll|[hlLzjt])?[sdxXupf]){2,}/;
const BARE_PROBE_LITERALS = new Set([
  "0", "1", "true", "false", "null", "undefined", "nan",
  "[]", "{}", "[object object]",
  "test", "testing", "ping", "pong", "probe", "fuzz", "fuzzer", "health", "healthcheck"
]);
const PROBE_AND_SMOKE_MARKERS = [
  "/tmp/pp-fuzz",
  "__proto__",
  "constructor.prototype",
  "${jndi:",
  "<script",
  "../../etc/",
  "/etc/passwd",
  "[smoke-test]",
  "stage7-smoke",
  "solodesk-smoke",
  "[e2e-smoke]"
];

// Technical bug vs human product feedback routing rules (aligned with solo-desk lanes)
const HARD_TECHNICAL_TYPES = new Set(["error_report", "error", "telemetry", "exception"]);
const BUG_TAG_TYPES = new Set(["bug", "crash", "defect", "issue"]);
const FEATURE_TAG_TYPES = new Set(["feature", "idea", "request", "suggestion"]);
const PRAISE_TAG_TYPES = new Set(["praise", "love", "positive", "compliment"]);
const HARD_TECH_ERROR_RE = /TypeError|ReferenceError|SyntaxError|SQLITE_|D1_ERROR|UnhandledPromiseRejection|ECONNREFUSED|ETIMEDOUT|\bERR_[A-Z0-9_]+|\bHTTP\s*50[0-4]\b|\bHTTP\s+5\d\d\b|\bstatus\s+code\s+50\d\b|\bCORS\b|\bCSP\b|stack\s*trace|traceback\s*\(most recent call last\)|\bsegfault\b|\bpanic:|at\s+Object\.<anonymous>|at\s+async\s+/i;
const HARD_CRASH_ZH_RE = /闪退|白屏|黑屏|崩溃|卡死|死循环/;
const BUG_SYMPTOM_RE = /\b(?:crash(?:es|ed|ing)?|error(?:s)?|fail(?:s|ed|ing|ure)?|broken|stuck|freez(?:e|es|ing)|froze|hang(?:s|ing)?|blank(?:\s+screen)?|white\s+screen|401|402|403|404|429|500|502|503|doesn['’]?t\s+work|does\s+not\s+work|not\s+working|can['’]?t\s+(?:login|log\s+in|sign\s+in|save|open|load|sync|submit|upload)|cannot\s+(?:login|log\s+in|sign\s+in|save|open|load|sync|submit|upload)|data\s+loss|lost\s+(?:my\s+)?data|bug(?:s)?|overlap(?:s|ped|ping)?|misalign(?:ed)?|unresponsive|infinite\s+loop|logout\s+loop|won['’]?t\s+(?:load|open|save|work))\b|闪退|报错|白屏|黑屏|卡死|卡住|打不开|失败|无法|不能|没反应|点不动|点不了|丢失|异常|崩溃|错位|遮挡|死循环|登不上|进不去|加载不出来|保存不了/i;
const PURE_WISH_RE = /\b(?:wish|would\s+love|hope|suggest(?:ion)?|feature|please\s+add|could\s+you\s+add|support\s+for|pricing|price|plan|tier|export|integration|dark\s+mode|apple\s+health)\b|希望|建议|想要|能不能加|可以加|支持|增加|新增|导出|季卡|年卡|月卡|价格|定价|收费|功能|体验|很好|好用|喜欢/i;
const FEATURE_WISH_RE = /\b(?:feature|please\s+add|could\s+you\s+add|support\s+for|export|integration|apple\s+health|sync|csv)\b|希望.*(?:支持|增加|新增|导出|同步|加入)|增加|新增|导出|同步|功能/i;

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

function containsProbeOrSmokeMarker(raw) {
  if (typeof raw !== "string" || !raw) return false;
  const lower = raw.toLowerCase();
  return PROBE_AND_SMOKE_MARKERS.some(marker => lower.includes(marker));
}

function checkMetadataAntiFuzz(fields) {
  if (!fields || typeof fields !== "object") return null;
  for (const val of Object.values(fields)) {
    if (typeof val !== "string" || !val) continue;
    if (DISALLOWED_ASCII_CONTROL_RE.test(val)) return "control_char";
    if (containsProbeOrSmokeMarker(val)) return "probe_marker";
    if (PRINTF_N_RE.test(val) || PRINTF_MULTI_RE.test(val)) return "printf_probe";
  }
  return null;
}

function detectFeedbackFuzzReason(rawMessage, metadata = null) {
  const metaReason = checkMetadataAntiFuzz(metadata);
  if (metaReason) return metaReason;
  if (typeof rawMessage !== "string") return "invalid_type";
  if (DISALLOWED_ASCII_CONTROL_RE.test(rawMessage)) return "control_char";
  if (containsProbeOrSmokeMarker(rawMessage)) return "probe_marker";
  const trimmed = rawMessage.trim();
  if (!trimmed) return "empty";
  const unquotedLower = stripMatchingQuotes(trimmed).toLowerCase();
  if (BARE_PROBE_LITERALS.has(unquotedLower)) return "bare_literal";
  const cjkCount = (trimmed.match(CJK_CHAR_RE) || []).length;
  const codePointLen = Array.from(trimmed).length;
  if (codePointLen < 8 && cjkCount < 4) return "too_short";
  const alphaCjkCount = (trimmed.match(ALPHA_CJK_CHAR_RE) || []).length;
  if (alphaCjkCount < 2) return "insufficient_letters";
  if (REPEATED_CHAR_10_RE.test(trimmed)) return "repeated_chars";
  if (PRINTF_N_RE.test(trimmed) || PRINTF_MULTI_RE.test(trimmed)) return "printf_probe";
  return null;
}

function classifyFeedbackRouting({ type = "", kind = "", category = "", message = "", errorCode = "" } = {}) {
  const rawTag = String(kind || category || type || "").trim().toLowerCase();
  const msg = String(message || "");
  const hasErrCode = typeof errorCode === "string" && errorCode.trim().length > 0;

  if (HARD_TECHNICAL_TYPES.has(rawTag)) {
    return { category: "bug", kind: "error_report", lane: "hendrix_bug" };
  }
  if (hasErrCode || HARD_TECH_ERROR_RE.test(msg)) {
    return {
      category: "bug",
      kind: rawTag === "error_report" ? "error_report" : "bug",
      lane: "hendrix_bug"
    };
  }

  if (BUG_TAG_TYPES.has(rawTag)) {
    if (BUG_SYMPTOM_RE.test(msg)) {
      return { category: "bug", kind: "bug", lane: "hendrix_bug" };
    }
    if (PURE_WISH_RE.test(msg)) {
      if (FEATURE_WISH_RE.test(msg)) {
        return { category: "feature", kind: "feature", lane: "user_feedback" };
      }
      return { category: "ux", kind: "ux", lane: "user_feedback" };
    }
    return { category: "bug", kind: "bug", lane: "hendrix_bug" };
  }

  if (HARD_CRASH_ZH_RE.test(msg)) {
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
  const v = raw.trim().toLowerCase();
  if (!ALLOWED_TYPES.has(v)) throw fail(400, "bad_request", "反馈类型无效");
  return v;
}

function sanitizeConnectorKind(raw) {
  if (typeof raw !== "string") throw fail(400, "bad_request", "Invalid feedback kind");
  const v = raw.trim().toLowerCase();
  if (!ALLOWED_CONNECTOR_KINDS.has(v)) {
    throw fail(400, "bad_request", "kind must be one of: bug, ux, feature, praise, error_report");
  }
  return v;
}

function sanitizeSurface(raw) {
  if (typeof raw !== "string") return "pwa";
  const v = raw.trim().toLowerCase();
  return ALLOWED_SURFACES.has(v) ? v : "pwa";
}

function sanitizeMessage(raw, metadata = null) {
  if (typeof raw !== "string") throw fail(400, "bad_request", "请填写意见反馈内容");
  if (DISALLOWED_ASCII_CONTROL_RE.test(raw)) {
    throw fail(400, "invalid_feedback_message", "Invalid feedback message");
  }
  const cleaned = raw.replace(/\r\n?/g, "\n").replace(MESSAGE_CONTROL_RE, "").trim();
  if (!cleaned) throw fail(400, "bad_request", "请填写意见反馈内容");
  if (Array.from(cleaned).length > MAX_MESSAGE_LEN) {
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
  const trimmed = raw.replace(INLINE_CONTROL_RE, " ").trim().slice(0, 300);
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
  const rawPage = typeof src.page === "string" ? src.page.replace(INLINE_CONTROL_RE, "").trim().toLowerCase() : "";
  const rawLang = typeof src.lang === "string" ? src.lang.replace(INLINE_CONTROL_RE, "").trim().toLowerCase() : "";
  const rawTime = typeof src.clientTime === "string" ? src.clientTime.replace(INLINE_CONTROL_RE, "").trim().slice(0, 40) : "";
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
        ...(body.deviceInfo && typeof body.deviceInfo === "object" && !Array.isArray(body.deviceInfo)
          ? {
              devicePage: body.deviceInfo.page,
              deviceRevision: body.deviceInfo.revision,
              deviceUserAgent: body.deviceInfo.userAgent,
              deviceLang: body.deviceInfo.lang,
              deviceScreen: typeof body.deviceInfo.screen === "string" ? body.deviceInfo.screen : ""
            }
          : {})
      };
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
      context: body.context
    };
    const kind = sanitizeConnectorKind(body.kind);
    const type = CONNECTOR_KIND_TO_TYPE[kind] || "other";
    const message = sanitizeMessage(body.message, metaForFuzz);
    const normSurface = sanitizeSurface(surface);
    const routing = classifyFeedbackRouting({
      type,
      kind,
      category: typeof body.category === "string" ? body.category : "",
      message,
      errorCode: typeof body.error_code === "string" ? body.error_code : ""
    });
    const pageRaw = typeof body.page === "string"
      ? body.page.replace(INLINE_CONTROL_RE, " ").trim().slice(0, 64)
      : "";
    const ctxRaw = typeof body.context === "string"
      ? body.context.replace(INLINE_CONTROL_RE, " ").trim().slice(0, 240)
      : "";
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
