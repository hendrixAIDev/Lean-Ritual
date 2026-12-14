"use strict";

const LIBRARY_DOC_RE = /^data\/users\/[^/]+\/app\/(?:app\/)?library$/;
const VIDEO_LINKS_MAX_PER_EX = 3;
const VIDEO_LABEL_MAX_LEN = 24;
const VIDEO_URL_MAX_LEN = 2000;
const VIDEO_KEY_MAX_LEN = 80;
const VIDEO_MAX_EXERCISES = 300;

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function libraryLinksErr(message) {
  const err = new Error(message || "视频收藏格式有误");
  err.status = 400;
  err.code = "invalid_library_links";
  return err;
}

function isLibraryDocPath(docPath) {
  return typeof docPath === "string" && LIBRARY_DOC_RE.test(docPath);
}

function trimSurrogateBoundary(str) {
  let s = str.trim();
  while (s && (/\s$/.test(s) || /[\uD800-\uDBFF]$/.test(s))) {
    s = s.replace(/[\uD800-\uDBFF]$/, "").trim();
  }
  return s;
}

function cleanVideoKey(raw) {
  if (typeof raw !== "string") return "";
  const collapsed = raw
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!collapsed) return "";
  const chars = Array.from(collapsed);
  const sliced = chars.length > VIDEO_KEY_MAX_LEN ? chars.slice(0, VIDEO_KEY_MAX_LEN).join("") : collapsed;
  return trimSurrogateBoundary(sliced);
}

function cleanVideoLabel(raw) {
  if (typeof raw !== "string") return "";
  const collapsed = raw
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!collapsed) return "";
  const chars = Array.from(collapsed);
  const sliced = chars.length > VIDEO_LABEL_MAX_LEN ? chars.slice(0, VIDEO_LABEL_MAX_LEN).join("") : collapsed;
  return trimSurrogateBoundary(sliced);
}

function cleanVideoUrl(raw, { strict = false } = {}) {
  if (typeof raw !== "string") {
    if (strict) throw libraryLinksErr("视频链接必须是文本");
    return "";
  }
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.length > VIDEO_URL_MAX_LEN || /[\s\u0000-\u001F\u007F-\u009F]/.test(trimmed)) {
    if (strict) throw libraryLinksErr("视频链接包含无效字符或过长");
    return "";
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    if (strict) throw libraryLinksErr("视频链接必须是以 http:// 或 https:// 开头的有效网址");
    return "";
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    if (strict) throw libraryLinksErr("仅支持 http:// 或 https:// 链接");
    return "";
  }
  return trimmed;
}

function appendUniqueVideo(list, url, label, { strict = false } = {}) {
  const existingIdx = list.findIndex(item => item.url === url);
  if (existingIdx >= 0) {
    list[existingIdx] = { url, label };
    return;
  }
  if (list.length >= VIDEO_LINKS_MAX_PER_EX) {
    if (strict) throw libraryLinksErr(`每个动作最多收藏 ${VIDEO_LINKS_MAX_PER_EX} 条视频`);
    return;
  }
  list.push({ url, label });
}

function sanitizeExerciseVideoList(rawVal, { strict = false } = {}) {
  const out = [];
  if (rawVal === undefined || rawVal === null) return out;
  if (typeof rawVal === "string") {
    const url = cleanVideoUrl(rawVal, { strict });
    if (url) appendUniqueVideo(out, url, "", { strict });
    return out;
  }
  if (!Array.isArray(rawVal)) {
    if (strict) throw libraryLinksErr("动作视频列表格式有误");
    return out;
  }
  for (const item of rawVal) {
    if (typeof item === "string") {
      const url = cleanVideoUrl(item, { strict });
      if (!url) {
        if (strict) throw libraryLinksErr("视频链接不能为空");
        continue;
      }
      appendUniqueVideo(out, url, "", { strict });
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const url = cleanVideoUrl(item.url, { strict });
      if (!url) {
        if (strict) throw libraryLinksErr("视频链接不能为空");
        continue;
      }
      if (item.label !== undefined && item.label !== null && typeof item.label !== "string") {
        if (strict) throw libraryLinksErr("视频标签必须是文本");
        appendUniqueVideo(out, url, "", { strict });
      } else {
        const label = cleanVideoLabel(item.label || "");
        appendUniqueVideo(out, url, label, { strict });
      }
    } else {
      if (strict) throw libraryLinksErr("视频条目格式有误");
    }
  }
  return out;
}

function sanitizeLibraryLinks(raw, { strict = false } = {}) {
  const out = Object.create(null);
  if (raw === undefined) return out;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    if (strict) throw libraryLinksErr("视频收藏集合格式不对");
    return out;
  }
  const keys = Object.keys(raw);
  if (strict && keys.length > VIDEO_MAX_EXERCISES) {
    throw libraryLinksErr("收藏视频的动作数量过多");
  }
  for (const rawKey of keys) {
    const key = cleanVideoKey(rawKey);
    if (!key) {
      if (strict) throw libraryLinksErr("收藏视频的动作名无效");
      continue;
    }
    const list = sanitizeExerciseVideoList(raw[rawKey], { strict });
    if (!list.length) continue;
    if (hasOwn(out, key)) {
      const merged = out[key].slice();
      for (const entry of list) {
        appendUniqueVideo(merged, entry.url, entry.label, { strict });
      }
      out[key] = merged;
    } else {
      out[key] = list;
    }
  }
  return out;
}

function prepareLibraryDocForWrite(docPath, oldDoc, nextDoc, { strict = true } = {}) {
  if (!isLibraryDocPath(docPath) || !nextDoc || typeof nextDoc !== "object" || Array.isArray(nextDoc)) {
    return nextDoc;
  }
  const hasLinks = hasOwn(nextDoc, "links") && nextDoc.links !== undefined;
  const cleanLinks = hasLinks ? sanitizeLibraryLinks(nextDoc.links, { strict }) : Object.create(null);
  const out = {};
  for (const k of Object.keys(nextDoc)) {
    if (k === "links") continue;
    Object.defineProperty(out, k, { value: nextDoc[k], enumerable: true, writable: true, configurable: true });
  }
  Object.defineProperty(out, "links", { value: cleanLinks, enumerable: true, writable: true, configurable: true });
  return out;
}

module.exports = {
  LIBRARY_DOC_RE,
  VIDEO_LINKS_MAX_PER_EX,
  VIDEO_LABEL_MAX_LEN,
  VIDEO_URL_MAX_LEN,
  VIDEO_KEY_MAX_LEN,
  VIDEO_MAX_EXERCISES,
  isLibraryDocPath,
  cleanVideoKey,
  cleanVideoLabel,
  cleanVideoUrl,
  sanitizeExerciseVideoList,
  sanitizeLibraryLinks,
  prepareLibraryDocForWrite
};
