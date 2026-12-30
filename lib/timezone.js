"use strict";

const TIMEZONE_MAX_LEN = 64;
const TIMEZONE_RE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function timezoneErr(message, status = 400) {
  const err = new Error(message || "Invalid IANA timezone (e.g. America/Los_Angeles, Europe/Brussels, UTC)");
  err.status = status;
  err.code = "invalid_timezone";
  return err;
}

/**
 * Strictly validate an IANA timezone string and return its canonical Intl form.
 * Rejects non-strings, empty/oversize values, control characters, numeric offsets
 * like "+08:00" or "+0800", prototype-pollution keys, and unknown zones.
 */
function validateTimezone(raw) {
  if (typeof raw !== "string") {
    throw timezoneErr("timezone must be an IANA timezone string (e.g. America/Los_Angeles)");
  }
  if (raw.length === 0 || raw.length > TIMEZONE_MAX_LEN || CONTROL_CHAR_RE.test(raw)) {
    throw timezoneErr("Invalid IANA timezone (must be 1..64 printable characters, e.g. America/Los_Angeles)");
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > TIMEZONE_MAX_LEN) {
    throw timezoneErr("Invalid IANA timezone (must be 1..64 characters, e.g. America/Los_Angeles)");
  }
  if (FORBIDDEN_KEYS.has(trimmed) || trimmed.split("/").some(seg => FORBIDDEN_KEYS.has(seg))) {
    throw timezoneErr("Invalid IANA timezone");
  }
  if (!TIMEZONE_RE.test(trimmed)) {
    throw timezoneErr("Invalid IANA timezone format (use an IANA name like America/Los_Angeles, not a numeric offset)");
  }
  let resolved;
  try {
    const dtf = new Intl.DateTimeFormat("en-US", {
      timeZone: trimmed,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    resolved = dtf.resolvedOptions().timeZone;
  } catch {
    throw timezoneErr(`Unknown IANA timezone: ${trimmed}`);
  }
  if (
    typeof resolved !== "string" ||
    !resolved ||
    resolved.length > TIMEZONE_MAX_LEN ||
    !TIMEZONE_RE.test(resolved)
  ) {
    throw timezoneErr(`Invalid IANA timezone: ${trimmed}`);
  }
  return resolved;
}

function tryValidateTimezone(raw) {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return validateTimezone(raw);
  } catch {
    return null;
  }
}

function toDateObj(now = new Date()) {
  const dt = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(dt.getTime())) {
    throw new Error("Invalid timestamp for timezone formatting");
  }
  return dt;
}

/**
 * Format a Date or epoch ms as YYYY-MM-DD in the given IANA timezone
 * using formatToParts() so locale separator differences never break output.
 */
function formatDateInTimezone(timeZone, now = new Date()) {
  const tz = validateTimezone(timeZone);
  const dt = toDateObj(now);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(dt);
  let year = "";
  let month = "";
  let day = "";
  for (const p of parts) {
    if (p.type === "year") year = p.value;
    else if (p.type === "month") month = p.value;
    else if (p.type === "day") day = p.value;
  }
  if (!year || !month || !day) {
    throw new Error(`Failed to format calendar date in timezone ${tz}`);
  }
  return `${year.padStart(4, "0")}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
}

/**
 * Format a Date or epoch ms as 24-hour HH:MM in the given IANA timezone.
 */
function formatTimeInTimezone(timeZone, now = new Date()) {
  const tz = validateTimezone(timeZone);
  const dt = toDateObj(now);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(dt);
  let hour = "";
  let minute = "";
  for (const p of parts) {
    if (p.type === "hour") hour = p.value;
    else if (p.type === "minute") minute = p.value;
  }
  if (!hour || !minute) return "00:00";
  const hNorm = hour === "24" ? "00" : hour.padStart(2, "0");
  return `${hNorm}:${minute.padStart(2, "0")}`;
}

function ensureUserTimezoneSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_timezones (
      uid TEXT PRIMARY KEY,
      timezone TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

function getStoredUserTimezone(db, uid) {
  if (!db || typeof uid !== "string" || !uid) return null;
  const hasTbl = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'user_timezones'").get();
  if (!hasTbl) return null;
  const row = db.prepare("SELECT timezone FROM user_timezones WHERE uid = ?").get(uid);
  return tryValidateTimezone(row?.timezone);
}

function setStoredUserTimezone(db, uid, rawTimezone, nowMs = Date.now()) {
  const tz = validateTimezone(rawTimezone);
  const hasTbl = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'user_timezones'").get();
  if (!hasTbl) ensureUserTimezoneSchema(db);
  db.prepare(
    "INSERT INTO user_timezones (uid, timezone, updated_at) VALUES (?, ?, ?) ON CONFLICT(uid) DO UPDATE SET timezone = excluded.timezone, updated_at = excluded.updated_at"
  ).run(uid, tz, new Date(nowMs).toISOString());
  return tz;
}

module.exports = {
  TIMEZONE_MAX_LEN,
  TIMEZONE_RE,
  timezoneErr,
  validateTimezone,
  tryValidateTimezone,
  formatDateInTimezone,
  formatTimeInTimezone,
  ensureUserTimezoneSchema,
  getStoredUserTimezone,
  setStoredUserTimezone,
};
