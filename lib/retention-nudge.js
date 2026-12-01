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
const DEFAULT_TRIAL_START = "2026-11-18";
const DEFAULT_INACTIVE_DAYS = 3;
const MAX_INACTIVE_DAYS = 365;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;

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
  return new Date(nowMs - 12 * 3600 * 1000).toISOString().slice(0, 10);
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

function parsePositiveIntOption(raw, fallback, flagName, max) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) {
    throw new Error(`${flagName} must be an integer between 1 and ${max}`);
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

function hasSavedMeal(day) {
  if (!Array.isArray(day?.meals)) return false;
  return day.meals.some(m => {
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
  });
}

function hasSavedWorkout(day) {
  const w = day?.workout;
  return Boolean(w && typeof w === "object" && !Array.isArray(w) && w.done === true);
}

function hasSavedCardio(day) {
  if (!Array.isArray(day?.cardio)) return false;
  return day.cardio.some(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    if (typeof item.type !== "string" || !CARDIO_TYPE_SET.has(item.type)) return false;
    const mins = Number(item.minutes);
    if (!Number.isFinite(mins) || mins < 1 || mins > 360) return false;
    if (item.type === "other" && (typeof item.customName !== "string" || !item.customName.trim())) return false;
    return true;
  });
}

function hasAnyDayActivity(day) {
  return hasSavedCheckin(day) || hasSavedMeal(day) || hasSavedWorkout(day) || hasSavedCardio(day);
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
  const maxLoggedDateByUid = new Map();
  const deletedUids = new Set();

  if (bojinDb && hasTable(bojinDb, "deletion_jobs")) {
    for (const row of bojinDb.prepare("SELECT uid FROM deletion_jobs").all()) {
      if (row.uid) deletedUids.add(row.uid);
    }
  }

  if (bojinDb && hasTable(bojinDb, "docs")) {
    for (const row of bojinDb.prepare("SELECT path, uid, data FROM docs").iterate()) {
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

      const prev = maxLoggedDateByUid.get(uid);
      if (!prev || dayDate > prev) {
        maxLoggedDateByUid.set(uid, dayDate);
      }
    }
  }

  return { profileLangByUid, profileExistsUids, maxLoggedDateByUid, deletedUids };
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

function readAuthUsers(authDb) {
  if (!authDb || !hasTable(authDb, "user")) return [];
  const cols = new Set(authDb.prepare("PRAGMA table_info(user)").all().map(c => c.name));
  const select = ["id", "email", "createdAt"];
  for (const opt of ["name", "emailVerified", "email_verified_at", "emailVerifiedAt", "phoneNumber", "role", "banned", "disabled"]) {
    if (cols.has(opt)) select.push(opt);
  }
  return authDb.prepare(`SELECT ${select.join(", ")} FROM user ORDER BY createdAt ASC, id ASC`).all();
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
  const days = parsePositiveIntOption(inactiveDays, DEFAULT_INACTIVE_DAYS, "--inactive-days", MAX_INACTIVE_DAYS);
  const { trialStart: resolvedTrialStart, trialStartMs } = parseTrialStart(trialStart);
  const refDate = conservativeRefDate(nowMs);
  const exclusionCtx = buildExclusionContext({ env, excludeEmails });
  const { profileLangByUid, profileExistsUids, maxLoggedDateByUid, deletedUids } = loadUserActivityAndProfiles(bojinDb);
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
    if (Number(u.banned || 0) !== 0 || Number(u.disabled || 0) !== 0) {
      summary.excludedDisabledCount++;
      continue;
    }

    const createdMs = parseTimestampMs(u.createdAt);
    if (createdMs === null || createdMs < trialStartMs) {
      summary.excludedPreTrialCount++;
      continue;
    }

    const rawEmail = typeof u.email === "string" ? u.email.trim() : "";
    const syntheticPhone = isSyntheticPhoneEmail(rawEmail);
    const role = typeof u.role === "string" ? u.role.trim().toLowerCase() : "";

    if (role === "owner" || role === "admin") {
      summary.excludedOwnerOrTestCount++;
      continue;
    }

    // Classify phone-only accounts as skippedNoVerifiedEmail before RFC 2606 .invalid domain checks.
    if (syntheticPhone) {
      summary.skippedNoVerifiedEmailCount++;
      continue;
    }

    const parsedRecipient = extractRecipientAddress(rawEmail);
    const normEmail = parsedRecipient ? normalizeEmail(parsedRecipient) : "";

    if (isExcludedOwnerOrTestAccount(u, normEmail, exclusionCtx)) {
      summary.excludedOwnerOrTestCount++;
      continue;
    }

    const hasEmailVerified = isTruthyVerifiedFlag(u.emailVerified)
      || isTruthyVerifiedFlag(u.email_verified_at)
      || isTruthyVerifiedFlag(u.emailVerifiedAt);
    if (!normEmail || !hasEmailVerified) {
      summary.skippedNoVerifiedEmailCount++;
      continue;
    }

    const emailSha256 = sha256Email(normEmail);
    const existingByUid = ledger.byUserId.get(u.id) || null;
    const existingByHash = ledger.byEmailHash.get(emailSha256) || null;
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
        // Different user_id holds this email_sha256 row; avoid collision.
        summary.alreadyNudgedCount++;
        continue;
      }
    }

    if (seenEmailHashes.has(emailSha256)) {
      summary.alreadyNudgedCount++;
      continue;
    }

    if (nowMs - createdMs < days * MS_PER_DAY) {
      summary.skippedTooNewCount++;
      continue;
    }

    const maxLoggedDate = maxLoggedDateByUid.get(u.id) || null;
    let segment;
    if (!maxLoggedDate) {
      segment = "never_logged";
    } else {
      const gapDays = calendarDaysBetween(maxLoggedDate, refDate);
      if (gapDays === null || gapDays < days) {
        summary.skippedRecentlyActiveCount++;
        continue;
      }
      segment = "lapsed";
    }

    seenEmailHashes.add(emailSha256);
    eligible.push({
      userId: u.id,
      email: normEmail,
      emailSha256,
      name: typeof u.name === "string" ? u.name : "",
      lang: profileLangByUid.get(u.id) || "zh",
      hasProfile: profileExistsUids.has(u.id),
      segment,
      maxLoggedDate
    });
  }

  summary.eligibleCount = eligible.length;
  return { summary, eligible };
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
  const resolvedLimit = parsePositiveIntOption(limit, DEFAULT_LIMIT, "--limit", MAX_LIMIT);
  const nowMs = now();
  const { summary, eligible } = evaluateRetentionCandidates({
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
      const claimIso = new Date(now()).toISOString();
      const claimResult = runImmediateTx(bojinDb, () => {
        const rows = selectConflict.all(candidate.userId, candidate.emailSha256);
        if (rows.length > 0) {
          if (rows.some(r => r.status === "sending" || r.status === "uncertain")) {
            return "uncertain";
          }
          if (rows.some(r => r.status === "sent")) {
            return "sent";
          }
          if (rows.length === 1 && rows[0].status === "failed" && rows[0].user_id === candidate.userId && rows[0].email_sha256 === candidate.emailSha256) {
            const res = retryFailedToSending.run(candidate.lang, candidate.segment, claimIso, candidate.userId, candidate.emailSha256);
            return Number(res.changes || 0) === 1 ? "claimed" : "conflict";
          }
          return "conflict";
        }
        insertSending.run(
          candidate.userId,
          candidate.emailSha256,
          candidate.lang,
          candidate.segment,
          claimIso,
          claimIso
        );
        return "claimed";
      });

      if (claimResult === "sent" || claimResult === "conflict") {
        alreadyNudgedExtra++;
        continue;
      }
      if (claimResult !== "claimed") {
        continue;
      }

      try {
        await activeMailer.sendRetentionNudgeEmail({
          to: candidate.email,
          url: appUrl,
          lang: candidate.lang,
          name: candidate.name,
          segment: candidate.segment
        });
      } catch (sendErr) {
        const code = sanitizeErrorCode(sendErr, "MAIL_SEND_FAILED");
        const definiteNonDelivery = isDefiniteNonDelivery(sendErr);
        const nextStatus = definiteNonDelivery ? "failed" : "uncertain";
        const errIso = new Date(now()).toISOString();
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

      const sentIso = new Date(now()).toISOString();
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
  DEFAULT_INACTIVE_DAYS,
  MAX_INACTIVE_DAYS,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  sha256Email,
  parseStrictIsoDateMs,
  calendarDaysBetween,
  conservativeRefDate,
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
