"use strict";

const crypto = require("node:crypto");
const { normalizeEmail } = require("./invitations");
const { isSyntheticPhoneEmail } = require("./phone");
const {
  DEFAULT_REPLY_TO,
  DEFAULT_ORIGIN,
  normalizeMailLang,
  parseSingleMailbox,
  extractRecipientAddress,
  resolveAllowedOrigin
} = require("./mail");
const {
  runImmediateTx,
  isDefiniteNonDelivery,
  sanitizeErrorCode
} = require("./invite-requests");

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const UTC_MINUS_12_MS = 12 * 3600 * 1000;
const DEFAULT_TRIAL_START = "2026-11-18";
const MIN_INACTIVE_DAYS = 3;
const DEFAULT_INACTIVE_DAYS = 3;
const MAX_INACTIVE_DAYS = 365;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;
const CARDIO_MAX_MIN = 600;

const DAY_DOC_RE = /^data\/users\/([^/]+)\/app\/days\/(\d{4}-\d{2}-\d{2})$/;
const PROFILE_DOC_RE = /^data\/users\/([^/]+)\/app\/(?:app\/)?profile$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SQLITE_UTC_DATETIME_RE = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/;

const CHECKIN_FIELDS = ["weight", "steps", "sleep", "bf", "waist"];
const MACRO_FIELDS = ["kcal", "protein", "carbs", "fat"];
const CARDIO_TYPE_SET = new Set([
  "incline_walk", "run", "bike", "stairmaster", "elliptical",
  "row", "swim", "jump_rope", "hiit", "other"
]);
const SAFE_BLOB_ID_RE = /^[A-Za-z0-9_-]{4,128}$/;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
const RESERVED_TEST_DOMAINS = new Set([
  "example.com",
  "example.org",
  "example.net",
  "localhost"
]);
const AUTOMATED_TEST_LOCAL_PREFIX_RE = /^(?:smoke|e2e|qa|ci|canary|healthcheck)[._+-]/;
const AUTOMATED_TEST_LOCAL_EXACT_RE = /^(?:smoke|e2e|test|tester|testing|demo)$/;
const AUTOMATED_TEST_PLUS_TAG_RE = /\+(?:smoke|test|e2e|qa|dev|canary)$/;

function isTruthyVerifiedFlag(val) {
  if (val === true) return true;
  if (typeof val === "number") return Number.isFinite(val) && val > 0;
  if (typeof val === "string") {
    const s = val.trim().toLowerCase();
    if (!s || s === "0" || s === "false" || s === "null" || s === "no") return false;
    return true;
  }
  return false;
}

function hasTable(db, tableName) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName);
}

function sha256Email(normalizedEmail) {
  return crypto.createHash("sha256").update(String(normalizedEmail || "")).digest("hex");
}

function parseStrictIsoDateMs(dateStr) {
  if (typeof dateStr !== "string") return null;
  const m = dateStr.match(ISO_DATE_RE);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const ms = Date.UTC(y, mo - 1, d);
  const dt = new Date(ms);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    return null;
  }
  return ms;
}

function calendarDaysBetween(isoDateA, isoDateB) {
  const msA = parseStrictIsoDateMs(isoDateA);
  const msB = parseStrictIsoDateMs(isoDateB);
  if (msA === null || msB === null) return null;
  return Math.round((msB - msA) / MS_PER_DAY);
}

function conservativeRefDate(nowMs = Date.now()) {
  // UTC-12 is the trailing calendar date across all inhabited timezones, so today >= refDate everywhere.
  return new Date(nowMs - UTC_MINUS_12_MS).toISOString().slice(0, 10);
}

function conservativeEndOfDayMs(isoDate) {
  // Latest instant isoDate existed anywhere on Earth (23:59:59.999 UTC-12 = next day 11:59:59.999 UTC).
  const startUtcMs = parseStrictIsoDateMs(isoDate);
  if (startUtcMs === null) return null;
  return startUtcMs + MS_PER_DAY - 1 + UTC_MINUS_12_MS;
}

function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value >= 1e11 ? value : value * 1000;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d{10,16}$/.test(trimmed)) {
    const n = Number(trimmed);
    if (!Number.isFinite(n)) return null;
    return n >= 1e11 ? n : n * 1000;
  }
  const dateOnly = parseStrictIsoDateMs(trimmed);
  if (dateOnly !== null) return dateOnly;
  const sqliteDt = trimmed.match(SQLITE_UTC_DATETIME_RE);
  if (sqliteDt) {
    const ms = Date.parse(`${sqliteDt[1]}T${sqliteDt[2]}Z`);
    return Number.isFinite(ms) ? ms : null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseTrialStart(raw) {
  const src = typeof raw === "string" && raw.trim() ? raw.trim() : DEFAULT_TRIAL_START;
  const dateOnly = parseStrictIsoDateMs(src);
  if (dateOnly !== null) {
    return { trialStart: src, trialStartMs: dateOnly };
  }
  const ms = parseTimestampMs(src);
  if (ms === null) {
    throw new Error(`Invalid --trial-start value: ${src} (expected YYYY-MM-DD or ISO-8601 timestamp)`);
  }
  return { trialStart: new Date(ms).toISOString(), trialStartMs: ms };
}

function parseIntRangeOption(raw, fallback, flagName, min, max) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${flagName} must be an integer between ${min} and ${max}`);
  }
  return n;
}

function isFiniteNumVal(v) {
  if (typeof v === "number") return Number.isFinite(v);
  if (typeof v === "string") {
    const s = v.trim();
    return s !== "" && Number.isFinite(Number(s));
  }
  return false;
}

function hasSavedCheckin(day) {
  const c = day?.checkin;
  if (!c || typeof c !== "object" || Array.isArray(c)) return false;
  return CHECKIN_FIELDS.some(k => isFiniteNumVal(c[k]));
}

function isSafeBlobId(v) {
  return typeof v === "string" && SAFE_BLOB_ID_RE.test(v.trim());
}

function isSafeThumb(v) {
  return typeof v === "string" && SAFE_DATA_IMAGE_RE.test(v.trim());
}

function isSavedMealEntry(m) {
  if (!m || typeof m !== "object" || Array.isArray(m)) return false;
  if (typeof m.text === "string" && m.text.trim() !== "") return true;
  if (typeof m.name === "string" && m.name.trim() !== "") return true;
  const est = m.est && typeof m.est === "object" && !Array.isArray(m.est) ? m.est : null;
  if (est && MACRO_FIELDS.some(k => isFiniteNumVal(est[k]))) return true;
  if (MACRO_FIELDS.some(k => isFiniteNumVal(m[k]))) return true;
  if (est && Array.isArray(est.items) && est.items.some(x => x && typeof x.name === "string" && x.name.trim() !== "")) return true;
  if (isSafeBlobId(m.photo) || isSafeThumb(m.thumb)) return true;
  if (Array.isArray(m.more) && m.more.some(p => p && (isSafeBlobId(p.id) || isSafeThumb(p.thumb)))) return true;
  return false;
}

function hasSavedMeal(day) {
  return Array.isArray(day?.meals) && day.meals.some(isSavedMealEntry);
}

function hasSavedWorkout(day) {
  const w = day?.workout;
  return Boolean(w && typeof w === "object" && !Array.isArray(w) && w.done === true);
}

function parseCardioMinutes(raw) {
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw >= 1 && raw <= CARDIO_MAX_MIN ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isInteger(n) && n >= 1 && n <= CARDIO_MAX_MIN ? n : null;
  }
  return null;
}

function isSavedCardioEntry(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  if (typeof item.type !== "string" || !CARDIO_TYPE_SET.has(item.type)) return false;
  if (parseCardioMinutes(item.minutes) === null) return false;
  if (item.type === "other" && (typeof item.customName !== "string" || !item.customName.trim())) return false;
  return true;
}

function hasSavedCardio(day) {
  return Array.isArray(day?.cardio) && day.cardio.some(isSavedCardioEntry);
}

function hasAnyDayActivity(day) {
  return hasSavedCheckin(day) || hasSavedMeal(day) || hasSavedWorkout(day) || hasSavedCardio(day);
}

function extractDocActivityMs(doc, rowUpdated, dayDate) {
  const candidates = [];
  const updatedMs = parseTimestampMs(rowUpdated);
  if (updatedMs !== null) {
    candidates.push(updatedMs);
  } else {
    const fallbackMs = conservativeEndOfDayMs(dayDate);
    if (fallbackMs !== null) candidates.push(fallbackMs);
  }

  if (hasSavedCheckin(doc)) {
    const ckMs = parseTimestampMs(doc.checkin?.savedAt ?? doc.checkin?.at);
    if (ckMs !== null) candidates.push(ckMs);
  }
  if (hasSavedWorkout(doc)) {
    const woMs = parseTimestampMs(doc.workout?.savedAt ?? doc.workout?.at);
    if (woMs !== null) candidates.push(woMs);
  }
  if (Array.isArray(doc?.meals)) {
    for (const m of doc.meals) {
      if (!isSavedMealEntry(m)) continue;
      for (const raw of [m.createdAt, m.at, m.est?.at]) {
        const ms = parseTimestampMs(raw);
        if (ms !== null) candidates.push(ms);
      }
    }
  }
  if (Array.isArray(doc?.cardio)) {
    for (const item of doc.cardio) {
      if (!isSavedCardioEntry(item)) continue;
      for (const raw of [item.savedAt, item.createdAt, item.at]) {
        const ms = parseTimestampMs(raw);
        if (ms !== null) candidates.push(ms);
      }
    }
  }

  return candidates.length > 0 ? Math.max(...candidates) : conservativeEndOfDayMs(dayDate);
}

function recordDayActivity(activityByUid, uid, dayDate, docActivityMs) {
  const prev = activityByUid.get(uid);
  if (!prev) {
    activityByUid.set(uid, { maxLoggedDate: dayDate, latestActivityMs: docActivityMs });
    return;
  }
  if (dayDate > prev.maxLoggedDate) prev.maxLoggedDate = dayDate;
  if (docActivityMs !== null && (prev.latestActivityMs === null || docActivityMs > prev.latestActivityMs)) {
    prev.latestActivityMs = docActivityMs;
  }
}

function isActivityInactive(activity, { evalNowMs, refDate, inactiveDays }) {
  if (!activity) return true;
  const minElapsedMs = inactiveDays * MS_PER_DAY;
  if (activity.latestActivityMs !== null && (evalNowMs - activity.latestActivityMs) < minElapsedMs) {
    return false;
  }
  const gapDays = calendarDaysBetween(activity.maxLoggedDate, refDate);
  if (gapDays === null || gapDays < inactiveDays) {
    return false;
  }
  return true;
}

function parseEmailList(raw) {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : String(raw).split(/[\s,;]+/);
  const out = [];
  for (const item of list) {
    const trimmed = String(item || "").trim();
    if (!trimmed) continue;
    const parsed = parseSingleMailbox(trimmed);
    const addr = parsed ? parsed.address : extractRecipientAddress(trimmed);
    if (addr) out.push(normalizeEmail(addr));
  }
  return out;
}

function buildExclusionContext({ env = {}, excludeEmails = [] } = {}) {
  const exactEmails = new Set();
  const ownerBaseKeys = new Set();

  const addOwnerEmail = raw => {
    for (const addr of parseEmailList(raw)) {
      exactEmails.add(addr);
      const at = addr.lastIndexOf("@");
      if (at > 0) {
        const localBase = addr.slice(0, at).split("+")[0];
        const domain = addr.slice(at + 1);
        if (localBase && domain) ownerBaseKeys.add(`${localBase}@${domain}`);
      }
    }
  };

  addOwnerEmail(DEFAULT_REPLY_TO);
  addOwnerEmail(env.MAIL_REPLY_TO);
  addOwnerEmail(env.MAIL_FROM);
  addOwnerEmail(env.OWNER_EMAIL);

  for (const addr of parseEmailList(env.SUMMARY_EXCLUDE_EMAILS)) {
    exactEmails.add(addr);
  }
  for (const addr of parseEmailList(excludeEmails)) {
    exactEmails.add(addr);
  }

  return { exactEmails, ownerBaseKeys };
}

function isExcludedOwnerOrTestAccount(user, normEmail, exclusionCtx) {
  const role = typeof user?.role === "string" ? user.role.trim().toLowerCase() : "";
  if (role === "owner" || role === "admin") return true;
  if (!normEmail) return false;

  if (exclusionCtx.exactEmails.has(normEmail)) return true;

  const at = normEmail.lastIndexOf("@");
  if (at <= 0 || at === normEmail.length - 1) return false;
  const local = normEmail.slice(0, at);
  const domain = normEmail.slice(at + 1);

  const localBase = local.split("+")[0];
  if (exclusionCtx.ownerBaseKeys.has(`${localBase}@${domain}`)) return true;

  if (
    RESERVED_TEST_DOMAINS.has(domain) ||
    domain.endsWith(".example") ||
    domain.endsWith(".test") ||
    domain.endsWith(".invalid") ||
    domain.endsWith(".localhost")
  ) {
    return true;
  }

  if (
    AUTOMATED_TEST_LOCAL_PREFIX_RE.test(local) ||
    AUTOMATED_TEST_LOCAL_EXACT_RE.test(local) ||
    AUTOMATED_TEST_PLUS_TAG_RE.test(local)
  ) {
    return true;
  }

  return false;
}

function ensureRetentionNudgesTable(bojinDb) {
  bojinDb.exec(`
    CREATE TABLE IF NOT EXISTS retention_nudges (
      user_id TEXT PRIMARY KEY,
      email_sha256 TEXT NOT NULL UNIQUE,
      lang TEXT NOT NULL,
      segment TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      sent_at TEXT,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS retention_nudges_status_idx ON retention_nudges(status);
  `);
}

function loadUserActivityAndProfiles(bojinDb) {
  const profileLangByUid = new Map();
  const profileExistsUids = new Set();
  const activityByUid = new Map();
  const deletedUids = new Set();

  if (bojinDb && hasTable(bojinDb, "deletion_jobs")) {
    for (const row of bojinDb.prepare("SELECT uid FROM deletion_jobs").all()) {
      if (row.uid) deletedUids.add(row.uid);
    }
  }

  if (bojinDb && hasTable(bojinDb, "docs")) {
    for (const row of bojinDb.prepare("SELECT path, uid, data, updated FROM docs").iterate()) {
      if (typeof row.path !== "string") continue;

      const profileMatch = row.path.match(PROFILE_DOC_RE);
      if (profileMatch) {
        const uid = row.uid || profileMatch[1];
        if (!uid) continue;
        profileExistsUids.add(uid);
        try {
          const doc = JSON.parse(row.data);
          if (doc && typeof doc === "object" && typeof doc.lang === "string") {
            profileLangByUid.set(uid, normalizeMailLang(doc.lang));
          }
        } catch {}
        continue;
      }

      const dayMatch = row.path.match(DAY_DOC_RE);
      if (!dayMatch) continue;
      const uid = row.uid || dayMatch[1];
      const dayDate = dayMatch[2];
      if (!uid || parseStrictIsoDateMs(dayDate) === null) continue;

      let doc;
      try {
        doc = JSON.parse(row.data);
      } catch {
        continue;
      }
      if (!doc || typeof doc !== "object" || !hasAnyDayActivity(doc)) continue;

      const docActivityMs = extractDocActivityMs(doc, row.updated, dayDate);
      recordDayActivity(activityByUid, uid, dayDate, docActivityMs);
    }
  }

  return { profileLangByUid, profileExistsUids, activityByUid, deletedUids };
}

function loadSingleUserStateFromBojin(bojinDb, userId) {
  let deleted = false;
  if (bojinDb && hasTable(bojinDb, "deletion_jobs")) {
    deleted = !!bojinDb.prepare("SELECT 1 FROM deletion_jobs WHERE uid = ?").get(userId);
  }
  let lang = "zh";
  let hasProfile = false;
  const activityByUid = new Map();

  if (bojinDb && hasTable(bojinDb, "docs")) {
    const escapedUid = userId.replace(/[\\%_]/g, "\\$&");
    const prefix = `data/users/${escapedUid}/app/%`;
    const rows = bojinDb
      .prepare("SELECT path, uid, data, updated FROM docs WHERE uid = ? OR path LIKE ? ESCAPE '\\'")
      .all(userId, prefix);
    for (const row of rows) {
      if (typeof row.path !== "string") continue;

      const profileMatch = row.path.match(PROFILE_DOC_RE);
      if (profileMatch) {
        const uid = row.uid || profileMatch[1];
        if (uid !== userId) continue;
        hasProfile = true;
        try {
          const doc = JSON.parse(row.data);
          if (doc && typeof doc === "object" && typeof doc.lang === "string") {
            lang = normalizeMailLang(doc.lang);
          }
        } catch {}
        continue;
      }

      const dayMatch = row.path.match(DAY_DOC_RE);
      if (!dayMatch) continue;
      const uid = row.uid || dayMatch[1];
      if (uid !== userId) continue;
      const dayDate = dayMatch[2];
      if (parseStrictIsoDateMs(dayDate) === null) continue;

      let doc;
      try {
        doc = JSON.parse(row.data);
      } catch {
        continue;
      }
      if (!doc || typeof doc !== "object" || !hasAnyDayActivity(doc)) continue;

      const docActivityMs = extractDocActivityMs(doc, row.updated, dayDate);
      recordDayActivity(activityByUid, userId, dayDate, docActivityMs);
    }
  }

  return { deleted, lang, hasProfile, activity: activityByUid.get(userId) || null };
}

function loadLedgerState(bojinDb) {
  const byUserId = new Map();
  const byEmailHash = new Map();
  const counts = { total: 0, sent: 0, sending: 0, failed: 0, uncertain: 0 };
  const sentBySegment = { never_logged: 0, lapsed: 0 };
  const uncertainUserIds = [];

  if (!bojinDb || !hasTable(bojinDb, "retention_nudges")) {
    return { tablePresent: false, byUserId, byEmailHash, counts, sentBySegment, uncertainUserIds };
  }

  const rows = bojinDb
    .prepare("SELECT user_id, email_sha256, lang, segment, status, created_at, updated_at, sent_at, error FROM retention_nudges ORDER BY created_at ASC, user_id ASC")
    .all();

  for (const row of rows) {
    byUserId.set(row.user_id, row);
    byEmailHash.set(row.email_sha256, row);
    counts.total++;
    if (row.status === "sent") {
      counts.sent++;
      if (row.segment === "lapsed") sentBySegment.lapsed++;
      else sentBySegment.never_logged++;
    } else if (row.status === "sending") {
      counts.sending++;
      uncertainUserIds.push(row.user_id);
    } else if (row.status === "uncertain") {
      counts.uncertain++;
      uncertainUserIds.push(row.user_id);
    } else if (row.status === "failed") {
      counts.failed++;
    }
  }

  return { tablePresent: true, byUserId, byEmailHash, counts, sentBySegment, uncertainUserIds };
}

function getAuthUserSelectCols(authDb) {
  if (!authDb || !hasTable(authDb, "user")) return null;
  const cols = new Set(authDb.prepare("PRAGMA table_info(user)").all().map(c => c.name));
  const select = ["id", "email", "createdAt"];
  for (const opt of ["name", "emailVerified", "email_verified_at", "emailVerifiedAt", "phoneNumber", "role", "banned", "disabled"]) {
    if (cols.has(opt)) select.push(opt);
  }
  return select;
}

function readAuthUsers(authDb) {
  const select = getAuthUserSelectCols(authDb);
  if (!select) return [];
  return authDb.prepare(`SELECT ${select.join(", ")} FROM user ORDER BY createdAt ASC, id ASC`).all();
}

function readAuthUserById(authDb, userId) {
  const select = getAuthUserSelectCols(authDb);
  if (!select) return null;
  return authDb.prepare(`SELECT ${select.join(", ")} FROM user WHERE id = ?`).get(userId) || null;
}

function validateAuthUserForNudge(u, { trialStartMs, exclusionCtx, evalNowMs, inactiveDays }) {
  if (!u || typeof u.id !== "string" || !u.id.trim()) {
    return { ok: false, reason: "missing" };
  }
  if (Number(u.banned || 0) !== 0 || Number(u.disabled || 0) !== 0) {
    return { ok: false, reason: "disabled" };
  }
  const createdMs = parseTimestampMs(u.createdAt);
  if (createdMs === null || createdMs < trialStartMs) {
    return { ok: false, reason: "pre_trial" };
  }
  const rawEmail = typeof u.email === "string" ? u.email.trim() : "";
  const syntheticPhone = isSyntheticPhoneEmail(rawEmail);
  const role = typeof u.role === "string" ? u.role.trim().toLowerCase() : "";

  if (role === "owner" || role === "admin") {
    return { ok: false, reason: "owner_or_test" };
  }
  if (syntheticPhone) {
    return { ok: false, reason: "no_verified_email" };
  }

  const parsedRecipient = extractRecipientAddress(rawEmail);
  const normEmail = parsedRecipient ? normalizeEmail(parsedRecipient) : "";

  if (isExcludedOwnerOrTestAccount(u, normEmail, exclusionCtx)) {
    return { ok: false, reason: "owner_or_test" };
  }

  const hasEmailVerified = isTruthyVerifiedFlag(u.emailVerified)
    || isTruthyVerifiedFlag(u.email_verified_at)
    || isTruthyVerifiedFlag(u.emailVerifiedAt);
  if (!normEmail || !hasEmailVerified) {
    return { ok: false, reason: "no_verified_email" };
  }

  return {
    ok: true,
    createdMs,
    tooNew: evalNowMs - createdMs < inactiveDays * MS_PER_DAY,
    email: normEmail,
    emailSha256: sha256Email(normEmail),
    name: typeof u.name === "string" ? u.name : ""
  };
}

function evaluateRetentionCandidates({
  bojinDb = null,
  authDb = null,
  env = {},
  excludeEmails = [],
  inactiveDays = DEFAULT_INACTIVE_DAYS,
  trialStart = DEFAULT_TRIAL_START,
  nowMs = Date.now()
} = {}) {
  const days = parseIntRangeOption(inactiveDays, DEFAULT_INACTIVE_DAYS, "--inactive-days", MIN_INACTIVE_DAYS, MAX_INACTIVE_DAYS);
  const { trialStart: resolvedTrialStart, trialStartMs } = parseTrialStart(trialStart);
  const refDate = conservativeRefDate(nowMs);
  const exclusionCtx = buildExclusionContext({ env, excludeEmails });
  const { profileLangByUid, profileExistsUids, activityByUid, deletedUids } = loadUserActivityAndProfiles(bojinDb);
  const ledger = loadLedgerState(bojinDb);
  const users = readAuthUsers(authDb);

  const summary = {
    inactiveDays: days,
    trialStart: resolvedTrialStart,
    refDate,
    totalUsersScanned: users.length,
    eligibleCount: 0,
    alreadyNudgedCount: 0,
    skippedNoVerifiedEmailCount: 0,
    skippedTooNewCount: 0,
    skippedRecentlyActiveCount: 0,
    excludedPreTrialCount: 0,
    excludedOwnerOrTestCount: 0,
    excludedDeletedCount: 0,
    excludedDisabledCount: 0,
    uncertainCount: ledger.uncertainUserIds.length,
    uncertainUserIds: [...ledger.uncertainUserIds],
    ledgerTablePresent: ledger.tablePresent,
    ledgerCounts: ledger.counts,
    sentBySegment: ledger.sentBySegment
  };

  const eligible = [];
  const seenEmailHashes = new Set();

  for (const u of users) {
    if (!u || typeof u.id !== "string" || !u.id.trim()) continue;
    if (deletedUids.has(u.id)) {
      summary.excludedDeletedCount++;
      continue;
    }

    const check = validateAuthUserForNudge(u, {
      trialStartMs,
      exclusionCtx,
      evalNowMs: nowMs,
      inactiveDays: days
    });
    if (!check.ok) {
      if (check.reason === "disabled") summary.excludedDisabledCount++;
      else if (check.reason === "pre_trial") summary.excludedPreTrialCount++;
      else if (check.reason === "owner_or_test") summary.excludedOwnerOrTestCount++;
      else if (check.reason === "no_verified_email") summary.skippedNoVerifiedEmailCount++;
      continue;
    }

    const existingByUid = ledger.byUserId.get(u.id) || null;
    const existingByHash = ledger.byEmailHash.get(check.emailSha256) || null;
    const existing = existingByUid || existingByHash;

    if (existing) {
      if (existing.status === "sent") {
        summary.alreadyNudgedCount++;
        continue;
      }
      if (existing.status === "sending" || existing.status === "uncertain") {
        // Already counted in summary.uncertainCount / summary.uncertainUserIds from ledger scan.
        continue;
      }
      if (existing.status === "failed" && existing.user_id !== u.id) {
        summary.alreadyNudgedCount++;
        continue;
      }
    }

    if (seenEmailHashes.has(check.emailSha256)) {
      summary.alreadyNudgedCount++;
      continue;
    }

    if (check.tooNew) {
      summary.skippedTooNewCount++;
      continue;
    }

    const activity = activityByUid.get(u.id) || null;
    if (!isActivityInactive(activity, { evalNowMs: nowMs, refDate, inactiveDays: days })) {
      summary.skippedRecentlyActiveCount++;
      continue;
    }

    const segment = activity ? "lapsed" : "never_logged";
    seenEmailHashes.add(check.emailSha256);
    eligible.push({
      userId: u.id,
      email: check.email,
      emailSha256: check.emailSha256,
      name: check.name,
      lang: profileLangByUid.get(u.id) || "zh",
      hasProfile: profileExistsUids.has(u.id),
      segment,
      maxLoggedDate: activity ? activity.maxLoggedDate : null,
      latestActivityMs: activity ? activity.latestActivityMs : null
    });
  }

  summary.eligibleCount = eligible.length;
  return { summary, eligible, trialStartMs, exclusionCtx, days };
}

function buildAppUrl(baseURL, mailMode = "smtp") {
  const origin = resolveAllowedOrigin(baseURL, mailMode === "file" ? "file" : "smtp");
  return `${origin}/app/`;
}

function getRetentionNudgeStatus(options = {}) {
  const { summary, eligible } = evaluateRetentionCandidates(options);
  return {
    ok: true,
    ...summary,
    eligibleUserIds: eligible.map(c => c.userId),
    eligibleBySegment: {
      never_logged: eligible.filter(c => c.segment === "never_logged").length,
      lapsed: eligible.filter(c => c.segment === "lapsed").length
    }
  };
}

async function sendPendingRetentionNudges({
  bojinDb = null,
  authDb = null,
  env = {},
  baseURL = "",
  mailer = null,
  createMailerFn = null,
  excludeEmails = [],
  inactiveDays = DEFAULT_INACTIVE_DAYS,
  trialStart = DEFAULT_TRIAL_START,
  limit = DEFAULT_LIMIT,
  dryRun = false,
  now = Date.now
} = {}) {
  const resolvedLimit = parseIntRangeOption(limit, DEFAULT_LIMIT, "--limit", 1, MAX_LIMIT);
  const nowMs = now();
  const { summary, eligible, trialStartMs, exclusionCtx, days } = evaluateRetentionCandidates({
    bojinDb,
    authDb,
    env,
    excludeEmails,
    inactiveDays,
    trialStart,
    nowMs
  });

  const batch = eligible.slice(0, resolvedLimit);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      limit: resolvedLimit,
      ...summary,
      wouldSendCount: batch.length,
      wouldSendUserIds: batch.map(c => c.userId),
      sentCount: 0,
      sentUserIds: [],
      skippedBecameIneligibleCount: 0,
      skippedBecameIneligibleUserIds: [],
      failedCount: 0,
      failedUserIds: []
    };
  }

  if (!bojinDb) {
    throw new Error("bojin.db is required for live send-pending");
  }

  ensureRetentionNudgesTable(bojinDb);

  const sentUserIds = [];
  const failedUserIds = [];
  const skippedBecameIneligibleUserIds = [];
  let alreadyNudgedExtra = 0;

  if (batch.length > 0) {
    const resolvedBaseURL = typeof baseURL === "string" && baseURL.trim()
      ? baseURL.trim()
      : (typeof env.AUTH_BASE_URL === "string" && env.AUTH_BASE_URL.trim() ? env.AUTH_BASE_URL.trim() : DEFAULT_ORIGIN);
    const appUrl = buildAppUrl(resolvedBaseURL, env.MAIL_MODE || "smtp");
    const activeMailer = mailer || (typeof createMailerFn === "function" ? createMailerFn() : null);
    if (!activeMailer || typeof activeMailer.sendRetentionNudgeEmail !== "function") {
      throw new Error("A mailer with sendRetentionNudgeEmail is required");
    }

    const selectConflict = bojinDb.prepare(
      "SELECT user_id, email_sha256, status FROM retention_nudges WHERE user_id = ? OR email_sha256 = ?"
    );
    const insertSending = bojinDb.prepare(`
      INSERT INTO retention_nudges (user_id, email_sha256, lang, segment, status, created_at, updated_at, sent_at, error)
      VALUES (?, ?, ?, ?, 'sending', ?, ?, NULL, NULL)
    `);
    const retryFailedToSending = bojinDb.prepare(`
      UPDATE retention_nudges
      SET lang = ?, segment = ?, status = 'sending', updated_at = ?, error = NULL
      WHERE user_id = ? AND email_sha256 = ? AND status = 'failed'
    `);
    const markSent = bojinDb.prepare(`
      UPDATE retention_nudges
      SET status = 'sent', sent_at = ?, updated_at = ?, error = NULL
      WHERE user_id = ? AND status = 'sending'
    `);
    const markTerminalError = bojinDb.prepare(`
      UPDATE retention_nudges
      SET status = ?, updated_at = ?, error = ?
      WHERE user_id = ? AND status = 'sending'
    `);

    for (const candidate of batch) {
      const claimNowMs = Math.max(nowMs, now());
      const claimRefDate = conservativeRefDate(claimNowMs);
      const claimIso = new Date(claimNowMs).toISOString();

      const claim = runImmediateTx(bojinDb, () => {
        // 1. Re-verify fresh account state in auth.sqlite immediately before claiming.
        const freshUser = readAuthUserById(authDb, candidate.userId);
        const freshCheck = validateAuthUserForNudge(freshUser, {
          trialStartMs,
          exclusionCtx,
          evalNowMs: claimNowMs,
          inactiveDays: days
        });
        if (!freshCheck.ok || freshCheck.tooNew || freshCheck.emailSha256 !== candidate.emailSha256) {
          return { outcome: "became_ineligible" };
        }

        // 2. Re-verify deletion_jobs and fresh activity in bojin.db inside the atomic claim tx.
        const freshBojin = loadSingleUserStateFromBojin(bojinDb, candidate.userId);
        if (
          freshBojin.deleted ||
          !isActivityInactive(freshBojin.activity, {
            evalNowMs: claimNowMs,
            refDate: claimRefDate,
            inactiveDays: days
          })
        ) {
          return { outcome: "became_ineligible" };
        }

        const freshSegment = freshBojin.activity ? "lapsed" : "never_logged";
        const freshLang = freshBojin.lang || candidate.lang;

        // 3. Re-check durable ledger for user_id or email_sha256 conflicts.
        const rows = selectConflict.all(candidate.userId, freshCheck.emailSha256);
        if (rows.length > 0) {
          if (rows.some(r => r.status === "sending" || r.status === "uncertain")) {
            return { outcome: "uncertain" };
          }
          if (rows.some(r => r.status === "sent")) {
            return { outcome: "sent" };
          }
          if (rows.length === 1 && rows[0].status === "failed" && rows[0].user_id === candidate.userId && rows[0].email_sha256 === freshCheck.emailSha256) {
            const res = retryFailedToSending.run(freshLang, freshSegment, claimIso, candidate.userId, freshCheck.emailSha256);
            return Number(res.changes || 0) === 1
              ? { outcome: "claimed", email: freshCheck.email, name: freshCheck.name, lang: freshLang, segment: freshSegment }
              : { outcome: "conflict" };
          }
          return { outcome: "conflict" };
        }

        insertSending.run(
          candidate.userId,
          freshCheck.emailSha256,
          freshLang,
          freshSegment,
          claimIso,
          claimIso
        );
        return { outcome: "claimed", email: freshCheck.email, name: freshCheck.name, lang: freshLang, segment: freshSegment };
      });

      if (claim.outcome === "became_ineligible") {
        skippedBecameIneligibleUserIds.push(candidate.userId);
        continue;
      }
      if (claim.outcome === "sent" || claim.outcome === "conflict") {
        alreadyNudgedExtra++;
        continue;
      }
      if (claim.outcome !== "claimed") {
        continue;
      }

      try {
        await activeMailer.sendRetentionNudgeEmail({
          to: claim.email,
          url: appUrl,
          lang: claim.lang,
          name: claim.name,
          segment: claim.segment
        });
      } catch (sendErr) {
        const code = sanitizeErrorCode(sendErr, "MAIL_SEND_FAILED");
        const definiteNonDelivery = isDefiniteNonDelivery(sendErr);
        const nextStatus = definiteNonDelivery ? "failed" : "uncertain";
        const errIso = new Date(Math.max(claimNowMs, now())).toISOString();
        try {
          runImmediateTx(bojinDb, () => {
            markTerminalError.run(nextStatus, errIso, code, candidate.userId);
          });
        } catch {}
        failedUserIds.push(
          definiteNonDelivery
            ? { userId: candidate.userId, code }
            : { userId: candidate.userId, code, uncertain: true }
        );
        continue;
      }

      const sentIso = new Date(Math.max(claimNowMs, now())).toISOString();
      let finalized = false;
      try {
        finalized = runImmediateTx(bojinDb, () => {
          const res = markSent.run(sentIso, sentIso, candidate.userId);
          return Number(res.changes || 0) === 1;
        });
      } catch {
        finalized = false;
      }

      if (!finalized) {
        try {
          runImmediateTx(bojinDb, () => {
            markTerminalError.run("uncertain", sentIso, "STATUS_UPDATE_FAILED", candidate.userId);
          });
        } catch {}
        failedUserIds.push({ userId: candidate.userId, code: "STATUS_UPDATE_FAILED", uncertain: true, deliveryAccepted: true });
        continue;
      }

      sentUserIds.push(candidate.userId);
    }
  }

  const postLedger = loadLedgerState(bojinDb);

  return {
    ok: failedUserIds.length === 0,
    dryRun: false,
    limit: resolvedLimit,
    ...summary,
    alreadyNudgedCount: summary.alreadyNudgedCount + alreadyNudgedExtra,
    wouldSendCount: batch.length,
    wouldSendUserIds: batch.map(c => c.userId),
    sentCount: sentUserIds.length,
    sentUserIds,
    skippedBecameIneligibleCount: skippedBecameIneligibleUserIds.length,
    skippedBecameIneligibleUserIds,
    failedCount: failedUserIds.length,
    failedUserIds,
    uncertainCount: postLedger.uncertainUserIds.length,
    uncertainUserIds: postLedger.uncertainUserIds,
    ledgerTablePresent: postLedger.tablePresent,
    ledgerCounts: postLedger.counts,
    sentBySegment: postLedger.sentBySegment
  };
}

module.exports = {
  DEFAULT_TRIAL_START,
  MIN_INACTIVE_DAYS,
  DEFAULT_INACTIVE_DAYS,
  MAX_INACTIVE_DAYS,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  CARDIO_MAX_MIN,
  sha256Email,
  parseStrictIsoDateMs,
  calendarDaysBetween,
  conservativeRefDate,
  conservativeEndOfDayMs,
  parseTimestampMs,
  parseTrialStart,
  parseEmailList,
  hasSavedCheckin,
  hasSavedMeal,
  hasSavedWorkout,
  hasSavedCardio,
  hasAnyDayActivity,
  ensureRetentionNudgesTable,
  evaluateRetentionCandidates,
  getRetentionNudgeStatus,
  sendPendingRetentionNudges
};
