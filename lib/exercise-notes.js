"use strict";

const PROFILE_DOC_RE = /^data\/users\/[^/]+\/app\/(?:app\/)?profile$/;
const EX_NOTE_MAX_LEN = 500;
const EX_NOTE_KEY_MAX = 80;
const EX_NOTE_MAX_ENTRIES = 200;
const EX_NOTE_MAX_TOMBSTONES = 200;
const EX_NOTE_MAX_RAW_KEYS = 500;
const MAX_EX_NOTE_TS = 8640000000000000;

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function exNotesErr(message) {
  const err = new Error(message || "动作笔记格式有误");
  err.status = 400;
  err.code = "invalid_ex_notes";
  return err;
}

function isProfileDocPath(docPath) {
  return typeof docPath === "string" && PROFILE_DOC_RE.test(docPath);
}

function trimSurrogateBoundary(str) {
  let s = str.trim();
  while (s && (/\s$/.test(s) || /[\uD800-\uDBFF]$/.test(s))) {
    s = s.replace(/[\uD800-\uDBFF]$/, "").trim();
  }
  return s;
}

function cleanExNoteKey(raw) {
  if (typeof raw !== "string") return "";
  const collapsed = raw
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!collapsed) return "";
  const chars = Array.from(collapsed);
  const sliced = chars.length > EX_NOTE_KEY_MAX ? chars.slice(0, EX_NOTE_KEY_MAX).join("") : collapsed;
  return trimSurrogateBoundary(sliced);
}

function cleanExNoteText(raw) {
  if (typeof raw !== "string") return "";
  const normalized = raw
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, " ")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "")
    .trim();
  if (!normalized) return "";
  const chars = Array.from(normalized);
  const sliced = chars.length > EX_NOTE_MAX_LEN ? chars.slice(0, EX_NOTE_MAX_LEN).join("") : normalized;
  return trimSurrogateBoundary(sliced);
}

function parseExNoteUpdatedAt(raw, { strict = false } = {}) {
  if (raw === undefined) return 0;
  if (typeof raw === "number") {
    if (Number.isSafeInteger(raw) && raw >= 0 && raw <= MAX_EX_NOTE_TS) return raw;
    if (strict) throw exNotesErr("动作笔记时间戳无效");
    return 0;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n) && n >= 0 && n <= MAX_EX_NOTE_TS) return n;
      if (strict) throw exNotesErr("动作笔记时间戳无效");
      return 0;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= MAX_EX_NOTE_TS) return Math.floor(parsed);
    if (strict) throw exNotesErr("动作笔记时间戳无效");
    return 0;
  }
  if (strict) throw exNotesErr("动作笔记时间戳无效");
  return 0;
}

// Total-order CRDT join on (updatedAt, isTombstone, text) so merges are
// commutative, associative, and idempotent across devices and retries.
function mergeExNoteEntry(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? a : b;
  if (a.text === b.text) return a;
  const aEmpty = a.text === "" ? 1 : 0;
  const bEmpty = b.text === "" ? 1 : 0;
  if (aEmpty !== bEmpty) return aEmpty > bEmpty ? a : b;
  return a.text > b.text ? a : b;
}

function pruneExNotes(map) {
  const active = [];
  const tombstones = [];
  for (const key of Object.keys(map)) {
    const entry = map[key];
    if (!entry) continue;
    if (entry.text !== "") active.push([key, entry]);
    else if (entry.updatedAt > 0) tombstones.push([key, entry]);
  }
  const byNewest = (a, b) => (b[1].updatedAt - a[1].updatedAt) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  if (active.length > EX_NOTE_MAX_ENTRIES) {
    active.sort(byNewest);
    active.length = EX_NOTE_MAX_ENTRIES;
  }
  if (tombstones.length > EX_NOTE_MAX_TOMBSTONES) {
    tombstones.sort(byNewest);
    tombstones.length = EX_NOTE_MAX_TOMBSTONES;
  }
  const out = Object.create(null);
  for (const [k, v] of active) out[k] = { text: v.text, updatedAt: v.updatedAt };
  for (const [k, v] of tombstones) out[k] = { text: "", updatedAt: v.updatedAt };
  return out;
}

function sanitizeExNotes(raw, { strict = false } = {}) {
  const out = Object.create(null);
  if (raw === undefined) return out;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    if (strict) throw exNotesErr("动作笔记格式不对");
    return out;
  }
  const keys = Object.keys(raw);
  if (strict && keys.length > EX_NOTE_MAX_RAW_KEYS) {
    throw exNotesErr("动作笔记条数过多");
  }
  for (const rawKey of keys) {
    const key = cleanExNoteKey(rawKey);
    if (!key) {
      if (strict) throw exNotesErr("动作笔记动作名无效");
      continue;
    }
    const rawVal = raw[rawKey];
    let text = "";
    let updatedAt = 0;
    if (typeof rawVal === "string") {
      text = cleanExNoteText(rawVal);
      updatedAt = 0;
    } else if (rawVal && typeof rawVal === "object" && !Array.isArray(rawVal)) {
      if (typeof rawVal.text !== "string") {
        if (strict) throw exNotesErr("动作笔记内容必须是文本");
        continue;
      }
      text = cleanExNoteText(rawVal.text);
      updatedAt = parseExNoteUpdatedAt(rawVal.updatedAt, { strict });
    } else {
      if (strict) throw exNotesErr("动作笔记条目格式不对");
      continue;
    }
    if (text === "" && updatedAt <= 0) continue;
    const candidate = { text, updatedAt };
    out[key] = hasOwn(out, key) ? mergeExNoteEntry(out[key], candidate) : candidate;
  }
  return pruneExNotes(out);
}

function mergeExNotes(baseRaw, incomingRaw, { strictIncoming = false } = {}) {
  const base = sanitizeExNotes(baseRaw, { strict: false });
  const incoming = incomingRaw === undefined ? Object.create(null) : sanitizeExNotes(incomingRaw, { strict: strictIncoming });
  const merged = Object.create(null);
  for (const k of Object.keys(base)) merged[k] = base[k];
  for (const k of Object.keys(incoming)) {
    merged[k] = hasOwn(merged, k) ? mergeExNoteEntry(merged[k], incoming[k]) : incoming[k];
  }
  return pruneExNotes(merged);
}

function prepareProfileDocForWrite(docPath, oldDoc, nextDoc, { deletedExNotes = false } = {}) {
  if (!isProfileDocPath(docPath) || !nextDoc || typeof nextDoc !== "object" || Array.isArray(nextDoc)) {
    return nextDoc;
  }
  if (deletedExNotes) return nextDoc;
  const hasIncoming = hasOwn(nextDoc, "exNotes") && nextDoc.exNotes !== undefined;
  const hasOld = !!(oldDoc && typeof oldDoc === "object" && !Array.isArray(oldDoc) && hasOwn(oldDoc, "exNotes") && oldDoc.exNotes !== undefined);
  if (!hasIncoming && !hasOld) return nextDoc;
  const merged = mergeExNotes(hasOld ? oldDoc.exNotes : undefined, hasIncoming ? nextDoc.exNotes : undefined, { strictIncoming: hasIncoming });
  const out = {};
  for (const k of Object.keys(nextDoc)) {
    if (k === "exNotes") continue;
    Object.defineProperty(out, k, { value: nextDoc[k], enumerable: true, writable: true, configurable: true });
  }
  if (Object.keys(merged).length > 0) {
    Object.defineProperty(out, "exNotes", { value: merged, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

module.exports = {
  PROFILE_DOC_RE,
  EX_NOTE_MAX_LEN,
  EX_NOTE_KEY_MAX,
  EX_NOTE_MAX_ENTRIES,
  EX_NOTE_MAX_TOMBSTONES,
  EX_NOTE_MAX_RAW_KEYS,
  isProfileDocPath,
  cleanExNoteKey,
  cleanExNoteText,
  parseExNoteUpdatedAt,
  mergeExNoteEntry,
  sanitizeExNotes,
  mergeExNotes,
  prepareProfileDocForWrite
};
