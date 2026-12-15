"use strict";

const DAY_DOC_RE = /^data\/users\/[^/]+\/app\/(?:app\/)?days\/\d{4}-\d{2}-\d{2}$/;
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function dayDocErr(message) {
  const err = new Error(message || "每日记录格式有误");
  err.status = 400;
  err.code = "invalid_day_doc";
  return err;
}

function isDayDocPath(docPath) {
  return typeof docPath === "string" && DAY_DOC_RE.test(docPath);
}

function prepareDayDocForWrite(docPath, oldDoc, nextDoc, { strict = true } = {}) {
  if (!isDayDocPath(docPath) || !nextDoc || typeof nextDoc !== "object" || Array.isArray(nextDoc)) {
    return nextDoc;
  }
  if (!hasOwn(nextDoc, "mealsComplete")) return nextDoc;
  const raw = nextDoc.mealsComplete;
  const hasMeals = Array.isArray(nextDoc.meals) && nextDoc.meals.length > 0;
  let keepValue;
  if (raw === null || raw === undefined) {
    keepValue = undefined;
  } else if (typeof raw === "boolean") {
    keepValue = hasMeals ? raw : undefined;
  } else {
    if (strict) throw dayDocErr("饮食记全开关值必须是布尔值");
    keepValue = undefined;
  }
  if (keepValue === raw && keepValue !== undefined) return nextDoc;
  const out = {};
  for (const k of Object.keys(nextDoc)) {
    if (k === "mealsComplete") continue;
    Object.defineProperty(out, k, { value: nextDoc[k], enumerable: true, writable: true, configurable: true });
  }
  if (keepValue !== undefined) {
    Object.defineProperty(out, "mealsComplete", { value: keepValue, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

module.exports = {
  DAY_DOC_RE,
  isDayDocPath,
  prepareDayDocForWrite
};
