"use strict";
const crypto = require("node:crypto");
const { prepareProfileDocForWrite } = require("./exercise-notes");
const { prepareDayDocForWrite } = require("./day-doc");
const {
  validateTimezone,
  tryValidateTimezone,
  formatDateInTimezone,
  formatTimeInTimezone,
  ensureUserTimezoneSchema,
  getStoredUserTimezone,
  setStoredUserTimezone,
} = require("./timezone");

const KG_PER_LB = 0.45359237;
const LB_PER_KG = 1 / KG_PER_LB;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const MAIN_MEAL_SLOTS = new Set(["早餐", "午餐", "晚餐"]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function assertSafeKey(raw, label = "key") {
  if (typeof raw !== "string") throw toolErr(400, "invalid_input", `${label} must be a string`);
  const clean = raw.trim();
  if (!clean || FORBIDDEN_KEYS.has(clean)) {
    throw toolErr(400, "invalid_input", `Invalid ${label}`);
  }
  return clean;
}

function parseStrictNumber(raw, { allowString = false } = {}) {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (allowString && typeof raw === "string") {
    const s = raw.trim();
    if (!s) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function assertNoForbiddenKeys(obj) {
  if (!obj || typeof obj !== "object") return;
  for (const k of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(k)) throw toolErr(400, "invalid_input", `Forbidden property key: ${k}`);
  }
}

const CARDIO_NET_METS = {
  incline_walk: { low: 3.3, mod: 4.3, high: 5.5 },
  run:          { low: 5.5, mod: 7.3, high: 9.5 },
  bike:         { low: 3.5, mod: 5.8, high: 8.0 },
  stairmaster:  { low: 4.5, mod: 6.5, high: 8.5 },
  elliptical:   { low: 3.5, mod: 4.5, high: 6.5 },
  row:          { low: 3.8, mod: 6.0, high: 8.5 },
  swim:         { low: 4.5, mod: 6.5, high: 8.8 },
  jump_rope:    { low: 6.5, mod: 8.8, high: 10.8 },
  hiit:         { low: 5.0, mod: 7.0, high: 9.0 },
  other:        { low: 3.0, mod: 4.8, high: 7.0 },
};

const ORDER = ["push", "pull", "legs"];
const PROGRAM = {
  push: {
    key: "push",
    label: "推",
    title: "Day 1 · Push (推)",
    exercises: [
      { name: "上斜杠铃卧推", en: "Incline Barbell Bench Press", sets: 3, lo: 4, hi: 6, rest: "3 min", inc: 2.5, compound: true },
      { name: "平板杠铃卧推", en: "Barbell Bench Press", sets: 3, lo: 4, hi: 6, rest: "3 min", inc: 2.5, compound: true },
      { name: "站姿杠铃推举", en: "Standing Barbell Overhead Press", sets: 3, lo: 4, hi: 6, rest: "3 min", inc: 2.5, compound: true },
      { name: "侧平举", en: "Lateral Raise", sets: 3, lo: 10, hi: 15, rest: "1-2 min", inc: 1, compound: false },
      { name: "三头伸展（绳索/哑铃）", en: "Overhead Triceps Extension", sets: 3, lo: 8, hi: 12, rest: "1-2 min", inc: 1, compound: false },
    ],
  },
  pull: {
    key: "pull",
    label: "拉",
    title: "Day 2 · Pull (拉)",
    exercises: [
      { name: "硬拉", en: "Deadlift", sets: 3, lo: 4, hi: 6, rest: "3 min", inc: 5, compound: true },
      { name: "引体向上（能做 6 个后负重）", en: "Pull-Up (Weighted after 6 reps)", sets: 3, lo: 4, hi: 6, rest: "3 min", inc: 2.5, compound: true },
      { name: "杠铃划船", en: "Barbell Row", sets: 3, lo: 4, hi: 6, rest: "3 min", inc: 2.5, compound: true },
      { name: "面拉", en: "Face Pull", sets: 3, lo: 12, hi: 15, rest: "1-2 min", inc: 1, compound: false },
      { name: "二头弯举", en: "Bicep Curl", sets: 3, lo: 8, hi: 12, rest: "1-2 min", inc: 1, compound: false },
    ],
  },
  legs: {
    key: "legs",
    label: "腿+肩",
    title: "Day 3 · Legs + Shoulders (腿+肩)",
    exercises: [
      { name: "深蹲", en: "Barbell Squat", sets: 3, lo: 4, hi: 6, rest: "3 min", inc: 5, compound: true },
      { name: "罗马尼亚硬拉", en: "Romanian Deadlift", sets: 3, lo: 6, hi: 8, rest: "2-3 min", inc: 5, compound: true },
      { name: "哑铃推举", en: "Dumbbell Overhead Press", sets: 3, lo: 4, hi: 6, rest: "3 min", inc: 1, compound: true },
      { name: "侧平举", en: "Lateral Raise", sets: 3, lo: 10, hi: 15, rest: "1-2 min", inc: 1, compound: false },
      { name: "面拉或后飞鸟", en: "Face Pull or Rear Delt Fly", sets: 3, lo: 12, hi: 15, rest: "1-2 min", inc: 1, compound: false },
      { name: "腹肌（悬垂举腿/器械卷腹）", en: "Abs (Hanging Leg Raise / Machine Crunch)", sets: 3, lo: 10, hi: 15, rest: "1 min", inc: 0, compound: false, bw: true },
    ],
  },
};

const BLS_COACHING_RULES = {
  methodology: "Bigger, Leaner, Stronger (BLS) double-progression + formula-first macro calibration",
  weightTrendRule: "Judge progress strictly by 7-day moving average (minimum 3 weigh-ins), never single-day water fluctuations.",
  cutRate: "Target -0.5% to -1.0% bodyweight/week. If 2 consecutive weeks drop < 0.5%/wk with solid meal adherence, reduce 100-150 kcal or add 2,000 daily steps. If dropping > 1.0%/wk or strength drops sharply, add back 100-150 kcal.",
  maintainRate: "Target within +/- 1 kg band; keep protein at 1.8-2.0 g/kg.",
  bulkRate: "Target +0.5% to +1.0% bodyweight/month. If gaining > 1%/month, trim 100 kcal.",
  proteinRule: "Cut: 2.2 g/kg (or 2.5 g/kg LBM if BF > 20%). Maintain: 1.9 g/kg. Lean bulk: 1.8 g/kg.",
  doubleProgression: "Add reps at same load until set 1 hits the top of rep range (e.g. 6 reps on compounds), then add +2.5 kg (+5 lb) upper / +5 kg (+10 lb) lower.",
  stallRule: "3 consecutive sessions at the same load with no rep increase flags a stall — check sleep (7-9h) and calories before swapping variations.",
  deloadRule: "Every 8-10 weeks (or earlier on persistent joint pain/fatigue), take 1 deload week at ~60% working weight and half the sets.",
};

function toolErr(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

const UTC_FALLBACK_TIMEZONE_HINT =
  'Defaulted to UTC because no timezone is saved on this account yet. Pass an IANA timezone (e.g. "America/Los_Angeles") on a read query to override today for that query, or on a write tool to save your local clock; you can also pass an explicit date ("YYYY-MM-DD").';

function parseStrictCalendarDate(raw) {
  if (typeof raw !== "string" || !DATE_RE.test(raw.trim())) {
    throw toolErr(400, "invalid_date", "date must be YYYY-MM-DD");
  }
  const s = raw.trim();
  const ms = Date.parse(`${s}T12:00:00Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== s) {
    throw toolErr(400, "invalid_date", "Invalid calendar date");
  }
  return s;
}

function addDays(dateStr, delta) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function diffDays(a, b) {
  return Math.round((Date.parse(`${a}T12:00:00Z`) - Date.parse(`${b}T12:00:00Z`)) / 86400000);
}

function validUnit(raw, fallback = "kg") {
  if (typeof raw === "string") {
    const v = raw.trim().toLowerCase();
    if (v === "kg" || v === "lb") return v;
    if (v === "lbs") return "lb";
  }
  return fallback === "lb" ? "lb" : "kg";
}

function toKg4(val, unit) {
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  if (unit === "lb") return Math.round(n * KG_PER_LB * 10000) / 10000;
  return Math.round(n * 10000) / 10000;
}

function fromKgDisplay(kg, unit, decimals = 1) {
  if (kg === null || kg === undefined || !Number.isFinite(Number(kg))) return null;
  const raw = unit === "lb" ? Number(kg) * LB_PER_KG : Number(kg);
  const f = 10 ** decimals;
  const r = Math.round(raw * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

function round1(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return null;
  const r = Math.round(Number(n) * 10) / 10;
  return Object.is(r, -0) ? 0 : r;
}

function normMealSlot(raw) {
  const s = String(raw ?? "").trim();
  const low = s.toLowerCase();
  if (s === "早餐" || low === "breakfast") return "早餐";
  if (s === "午餐" || low === "lunch") return "午餐";
  if (s === "晚餐" || low === "dinner") return "晚餐";
  if (s === "加餐" || low === "snack") return "加餐";
  if (s === "练前" || low === "pre-workout" || low === "preworkout") return "练前";
  if (s === "练后" || low === "post-workout" || low === "postworkout") return "练后";
  return null;
}

function countDistinctMainSlots(meals) {
  if (!Array.isArray(meals) || !meals.length) return 0;
  const slots = new Set();
  for (const m of meals) {
    if (!m || typeof m !== "object") continue;
    const s = normMealSlot(m.type);
    if (s && MAIN_MEAL_SLOTS.has(s)) slots.add(s);
  }
  return slots.size;
}

function isMealDayComplete(day) {
  const meals = Array.isArray(day?.meals) ? day.meals : [];
  if (!meals.length) return false;
  if (day.mealsComplete === true) return true;
  if (day.mealsComplete === false) return false;
  return countDistinctMainSlots(meals) >= 2;
}

function computeTargets(profile, curWeightKg) {
  if (!profile) return null;
  const w = Number.isFinite(Number(curWeightKg)) ? Number(curWeightKg) : Number(profile.weight);
  const h = Number(profile.height);
  const a = Number(profile.age);
  if (!Number.isFinite(w) || !Number.isFinite(h) || !Number.isFinite(a)) return null;
  const bf = profile.bf != null && Number.isFinite(Number(profile.bf)) ? Number(profile.bf) : null;
  const lbm = bf != null ? w * (1 - bf / 100) : null;
  const bmr = lbm != null ? 370 + 21.6 * lbm : 10 * w + 6.25 * h - 5 * a + (profile.sex === "f" ? -161 : 5);
  const steps = Number(profile.steps) || 6500;
  const af = Number.isFinite(Number(profile.activityFactor)) && Number(profile.activityFactor) >= 1.2 && Number(profile.activityFactor) <= 2.0
    ? Number(profile.activityFactor)
    : (steps < 5000 ? 1.35 : steps < 8000 ? 1.4 : steps < 11000 ? 1.475 : 1.55);
  const tdee = bmr * af;
  const stage = (profile.stage && profile.stage !== "auto")
    ? profile.stage
    : (bf == null ? "maintain" : bf > 13 ? "cut" : bf <= 11 ? "bulk" : "maintain");
  const base = tdee * (stage === "cut" ? 0.775 : stage === "bulk" ? 1.075 : 1);
  const kcal = Math.max(1100, Math.round((base + (Number(profile.kcalAdjust) || 0)) / 10) * 10);
  let protein = w * (stage === "cut" ? 2.2 : stage === "bulk" ? 1.8 : 1.9);
  if (bf != null && bf > 20 && lbm != null) protein = 2.5 * lbm;
  if (Number.isFinite(Number(profile.proteinOverrideG)) && Number(profile.proteinOverrideG) >= 50) {
    protein = Number(profile.proteinOverrideG);
  }
  const fat = w * (stage === "cut" ? 0.7 : 0.9);
  const carbs = Math.max(0, (kcal - 4 * protein - 9 * fat) / 4);
  return {
    weightKg: round1(w),
    bmr: Math.round(bmr),
    tdee: Math.round(tdee),
    activityFactor: af,
    stage,
    kcal,
    proteinG: Math.round(protein),
    fatG: Math.round(fat),
    carbsG: Math.round(carbs),
    formula: lbm != null ? "Katch-McArdle" : "Mifflin-St Jeor",
  };
}

function sameExName(a, b) {
  const norm = s => String(s || "").trim().toLowerCase().replace(/[（(][^）)]*[）)]/g, "").replace(/\s+/g, " ").trim();
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return false;
  return na === nb;
}

function estimateE1rm(weightKg, reps) {
  const w = Number(weightKg);
  const r = Number(reps);
  if (!Number.isFinite(w) || w <= 0 || !Number.isFinite(r) || r <= 0) return 0;
  return r === 1 ? w : w * (1 + r / 30);
}

function ensureMilestoneSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS connector_milestones (
      uid TEXT PRIMARY KEY,
      chat_workouts INTEGER NOT NULL DEFAULT 0,
      chat_meals INTEGER NOT NULL DEFAULT 0,
      hint_workout3_at INTEGER,
      hint_meal5_at INTEGER,
      hint_pr_milestone_at INTEGER,
      last_hint_at INTEGER,
      weekly_hint_window_start INTEGER,
      weekly_hint_count INTEGER NOT NULL DEFAULT 0
    );
  `);
}

function createConnectorTools({
  db,
  docQuota,
  accountData,
  aiCredits,
  feedback,
  oauth,
  now = Date.now,
}) {
  ensureMilestoneSchema(db);
  ensureUserTimezoneSchema(db);

  function resolveNowMs(opts) {
    if (opts && opts.now !== undefined) {
      if (opts.now instanceof Date) {
        const ms = opts.now.getTime();
        if (Number.isFinite(ms)) return ms;
      } else if (typeof opts.now === "number" && Number.isFinite(opts.now)) {
        return opts.now;
      } else if (typeof opts.now === "function") {
        const ms = opts.now();
        if (Number.isFinite(ms)) return ms;
      }
    }
    return now();
  }

  function getSavedUserTimezone(uid, profile) {
    return tryValidateTimezone(profile?.timezone) || getStoredUserTimezone(db, uid);
  }

  /**
   * Pure validation & date/timezone resolution (performs zero DB writes).
   * Always validates input.timezone first when provided (even if date is also supplied).
   * Enforces local calendar upper bound (or Pacific/Kiritimati UTC+14 when utc_fallback);
   * maxFutureDays > 0 permits bounded schedule preview (e.g. +14 days on get_today_workout).
   */
  function resolveDateContext(user, profile, input, nowMs, { dateField = "date", maxFutureDays = 0 } = {}) {
    const hasReqTz = Boolean(input && Object.prototype.hasOwnProperty.call(input, "timezone") && input.timezone !== undefined);
    const reqTz = hasReqTz ? validateTimezone(input.timezone) : null;
    const savedTz = getSavedUserTimezone(user.id, profile);

    const rawDate = dateField && input ? input[dateField] : undefined;
    const hasExplicitDate = rawDate !== undefined && rawDate !== null && rawDate !== "";

    if (hasExplicitDate) {
      const date = parseStrictCalendarDate(rawDate);
      const effectiveTz = reqTz || savedTz || "UTC";
      const hasKnownTz = Boolean(reqTz || savedTz);
      const baseMaxDate = hasKnownTz
        ? formatDateInTimezone(effectiveTz, nowMs)
        : formatDateInTimezone("Pacific/Kiritimati", nowMs);
      const maxAllowedDate = maxFutureDays > 0 ? addDays(baseMaxDate, maxFutureDays) : baseMaxDate;
      if (date > maxAllowedDate) {
        throw toolErr(
          400,
          "future_date_not_allowed",
          maxFutureDays > 0
            ? `${dateField} (${date}) exceeds the ${maxFutureDays}-day preview window (latest allowed: ${maxAllowedDate})`
            : `${dateField} (${date}) cannot be in the future (latest allowed: ${maxAllowedDate})`
        );
      }
      return {
        date,
        timezone: effectiveTz,
        timezoneSource: "explicit_date",
        timezoneHint: undefined,
        reqTz,
        savedTz: savedTz || null,
      };
    }

    if (reqTz) {
      return {
        date: formatDateInTimezone(reqTz, nowMs),
        timezone: reqTz,
        timezoneSource: "request",
        timezoneHint: undefined,
        reqTz,
        savedTz: savedTz || null,
      };
    }

    if (savedTz) {
      return {
        date: formatDateInTimezone(savedTz, nowMs),
        timezone: savedTz,
        timezoneSource: "profile",
        timezoneHint: undefined,
        reqTz: null,
        savedTz,
      };
    }

    return {
      date: formatDateInTimezone("UTC", nowMs),
      timezone: "UTC",
      timezoneSource: "utc_fallback",
      timezoneHint: UTC_FALLBACK_TIMEZONE_HINT,
      reqTz: null,
      savedTz: null,
    };
  }

  function saveDocInTx(uid, p, data, nowMs) {
    docQuota.writeInTransaction(uid, p, data, serialized => {
      db.prepare(
        "INSERT INTO docs (path, uid, parent, data, updated) VALUES (?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET data = excluded.data, updated = excluded.updated"
      ).run(p, uid, parentOf(p), serialized, new Date(nowMs).toISOString());
    });
  }

  /**
   * Must ONLY be called inside docQuota.transaction(...) on write-authorized tools
   * so user_timezones and docs quota checks commit or roll back atomically together.
   */
  function commitTimezoneInTx(uid, tzCtx, profile, nowMs) {
    if (!tzCtx || !tzCtx.reqTz) return profile;
    setStoredUserTimezone(db, uid, tzCtx.reqTz, nowMs);
    if (profile && typeof profile === "object" && !Array.isArray(profile)) {
      if (profile.timezone !== tzCtx.reqTz) {
        const pp = profilePath(uid);
        const nextProfile = prepareProfileDocForWrite(pp, profile, { ...profile, timezone: tzCtx.reqTz }, {});
        saveDocInTx(uid, pp, nextProfile, nowMs);
        return nextProfile;
      }
    }
    return profile;
  }

  function timezoneResponseFields(tzCtx, { isWrite = false } = {}) {
    return {
      ...(isWrite ? { logged_for: tzCtx.date } : { as_of_date: tzCtx.date }),
      timezone: tzCtx.timezone,
      timezone_source: tzCtx.timezoneSource,
      ...(tzCtx.timezoneHint ? { timezone_hint: tzCtx.timezoneHint } : {}),
    };
  }

  function profilePath(uid) {
    return `data/users/${uid}/app/app/profile`;
  }
  function libraryPath(uid) {
    return `data/users/${uid}/app/app/library`;
  }
  function dayPath(uid, date) {
    return `data/users/${uid}/app/days/${date}`;
  }
  function daysParent(uid) {
    return `data/users/${uid}/app/days`;
  }
  function parentOf(p) {
    return p.split("/").slice(0, -1).join("/");
  }

  function getDoc(p) {
    const r = db.prepare("SELECT data FROM docs WHERE path = ?").get(p);
    return r ? JSON.parse(r.data) : null;
  }

  function writeDoc(uid, p, data) {
    docQuota.write(uid, p, data, serialized => {
      db.prepare(
        "INSERT INTO docs (path, uid, parent, data, updated) VALUES (?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET data = excluded.data, updated = excluded.updated"
      ).run(p, uid, parentOf(p), serialized, new Date(now()).toISOString());
    });
  }

  function listDays(uid) {
    const rows = db.prepare("SELECT path, data FROM docs WHERE parent = ? ORDER BY path ASC").all(daysParent(uid));
    const map = Object.create(null);
    for (const r of rows) {
      const id = r.path.split("/").pop();
      try {
        const d = JSON.parse(r.data);
        if (d && typeof d === "object") {
          const dt = d.date || id;
          map[dt] = { ...d, date: dt };
        }
      } catch {}
    }
    return map;
  }

  function avgWeightInWindow(daysMap, endDate, span = 7) {
    const startDate = addDays(endDate, -(span - 1));
    const vals = [];
    for (const d of Object.values(daysMap)) {
      if (d.date >= startDate && d.date <= endDate && d.checkin && Number.isFinite(Number(d.checkin.weight))) {
        vals.push(Number(d.checkin.weight));
      }
    }
    if (vals.length < 3) return { avg: null, count: vals.length };
    return { avg: vals.reduce((a, b) => a + b, 0) / vals.length, count: vals.length };
  }

  function evaluateMilestoneHint(uid, { workoutLoggedMulti = false, mealLogged = false, prOrWeightMilestone = false, lang = "en" } = {}) {
    const t = now();
    let hint = null;
    db.exec("BEGIN IMMEDIATE");
    try {
      let row = db.prepare("SELECT * FROM connector_milestones WHERE uid = ?").get(uid);
      if (!row) {
        db.prepare("INSERT INTO connector_milestones (uid, chat_workouts, chat_meals, weekly_hint_count) VALUES (?, 0, 0, 0)").run(uid);
        row = db.prepare("SELECT * FROM connector_milestones WHERE uid = ?").get(uid);
      }
      const nextWorkouts = row.chat_workouts + (workoutLoggedMulti ? 1 : 0);
      const nextMeals = row.chat_meals + (mealLogged ? 1 : 0);

      let winStart = row.weekly_hint_window_start || 0;
      let winCount = row.weekly_hint_count || 0;
      if (!winStart || t - winStart >= WEEK_MS) {
        winStart = t;
        winCount = 0;
      }

      const canEmit = winCount < 2;
      let nextWorkout3At = row.hint_workout3_at;
      let nextMeal5At = row.hint_meal5_at;
      let nextPrAt = row.hint_pr_milestone_at;
      let nextLastAt = row.last_hint_at;

      if (canEmit && workoutLoggedMulti && nextWorkouts === 3 && !nextWorkout3At) {
        hint = lang === "zh"
          ? "小贴士：在薄肌日课 PWA 里训练时可一键「同上组」并使用内置组间休息计时器。"
          : "Tip: Next time you're at the gym, the Lean Ritual PWA includes a built-in between-set rest timer and 1-tap Copy Last Set.";
        nextWorkout3At = t;
        nextLastAt = t;
        winCount += 1;
      } else if (canEmit && mealLogged && nextMeals === 5 && !nextMeal5At) {
        hint = lang === "zh"
          ? "小贴士：在薄肌日课 PWA 里可一键复用常吃餐食，验证账号后还送 100 次免费拍照估热量额度。"
          : "Tip: The Lean Ritual PWA supports 1-tap frequent-meal reuse and 100 free camera AI meal credits once verified.";
        nextMeal5At = t;
        nextLastAt = t;
        winCount += 1;
      } else if (canEmit && prOrWeightMilestone && (!nextPrAt || t - nextPrAt >= WEEK_MS)) {
        hint = lang === "zh"
          ? "新里程碑！点上方直达链接即可在本地一键生成 1080×1350 极简战绩分享卡。"
          : "New milestone! Open the receipt link above to generate a 1-tap minimalist PNG share card locally.";
        nextPrAt = t;
        nextLastAt = t;
        winCount += 1;
      }

      db.prepare(
        "UPDATE connector_milestones SET chat_workouts = ?, chat_meals = ?, hint_workout3_at = ?, hint_meal5_at = ?, hint_pr_milestone_at = ?, last_hint_at = ?, weekly_hint_window_start = ?, weekly_hint_count = ? WHERE uid = ?"
      ).run(nextWorkouts, nextMeals, nextWorkout3At, nextMeal5At, nextPrAt, nextLastAt, winStart, winCount, uid);
      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
    return hint;
  }

  function makeReceipt(user, hash, scope = "") {
    const receiptUrl = oauth.createReceiptLink(user.id, hash, { isShadow: Boolean(user.isShadow), scope });
    return {
      receiptUrl,
      receiptMarkdown: `[View 7-day curve & PR chart ↗](${receiptUrl})`,
    };
  }

  function throttleWrite(uid, res) {
    if (res && docQuota && typeof docQuota.throttle === "function") {
      docQuota.throttle(uid, res);
    }
  }

  function userUnit(profile, requestedUnit) {
    const profileUnit = validUnit(profile?.weightUnit, "kg");
    return requestedUnit ? validUnit(requestedUnit, profileUnit) : profileUnit;
  }

  function userLang(profile) {
    return profile?.lang === "zh" ? "zh" : "en";
  }

  // 1. log_checkin
  function logCheckin(user, input = {}, opts = {}) {
    accountData.ensureActive(user.id);
    throttleWrite(user.id, opts.res);
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw toolErr(400, "invalid_input", "Input must be an object");
    }
    assertNoForbiddenKeys(input);
    const nowMs = resolveNowMs(opts);
    let profile = getDoc(profilePath(user.id));
    const tzCtx = resolveDateContext(user, profile, input, nowMs, { dateField: "date" });
    const unit = userUnit(profile, input.unit);
    const date = tzCtx.date;

    const rawWeight = parseStrictNumber(input.weight);
    if (rawWeight === null) {
      throw toolErr(400, "invalid_weight", "weight must be a finite number");
    }
    const weightKg = toKg4(rawWeight, unit);
    if (weightKg < 20 || weightKg > 350) {
      throw toolErr(400, "invalid_weight", unit === "lb" ? "weight must be between 44 and 770 lb" : "weight must be between 20 and 350 kg");
    }

    let steps = undefined;
    if (input.steps !== undefined) {
      const s = parseStrictNumber(input.steps);
      if (s === null || s < 0 || s > 200000) throw toolErr(400, "invalid_steps", "steps must be between 0 and 200000");
      steps = Math.round(s);
    }
    let bf = undefined;
    if (input.bf !== undefined) {
      const b = parseStrictNumber(input.bf);
      if (b === null || b <= 2 || b >= 60) throw toolErr(400, "invalid_bf", "bf must be between 3 and 59");
      bf = round1(b);
    }
    let sleep = undefined;
    if (input.sleep !== undefined) {
      const sl = parseStrictNumber(input.sleep);
      if (sl === null || sl < 0 || sl > 24) throw toolErr(400, "invalid_sleep", "sleep must be between 0 and 24 hours");
      sleep = round1(sl);
    }
    const note = typeof input.note === "string" && input.note.trim() ? input.note.trim().slice(0, 240) : undefined;

    const dp = dayPath(user.id, date);
    const prevDays = listDays(user.id);
    const prevAvg7 = avgWeightInWindow(prevDays, date, 7);

    const oldDay = getDoc(dp);
    const nextDay = {
      ...(oldDay || { date, meals: [] }),
      date,
      meals: Array.isArray(oldDay?.meals) ? oldDay.meals : [],
      checkin: {
        ...(oldDay?.checkin || {}),
        weight: weightKg,
        ...(steps !== undefined ? { steps } : {}),
        ...(bf !== undefined ? { bf } : {}),
        ...(sleep !== undefined ? { sleep } : {}),
        ...(note !== undefined ? { note } : {}),
      },
    };
    const prepared = prepareDayDocForWrite(dp, oldDay, nextDay, { strict: true });
    docQuota.transaction(() => {
      profile = commitTimezoneInTx(user.id, tzCtx, profile, nowMs);
      saveDocInTx(user.id, dp, prepared, nowMs);
    });

    const daysMap = { ...prevDays, [date]: prepared };
    const cur7 = avgWeightInWindow(daysMap, date, 7);
    const prior7 = avgWeightInWindow(daysMap, addDays(date, -7), 7);
    const delta7Kg = cur7.avg != null && prior7.avg != null ? round1(cur7.avg - prior7.avg) : null;
    const isWeightMilestone = Boolean(
      cur7.avg != null && (
        (prevAvg7.avg === null && cur7.count >= 3) ||
        (delta7Kg !== null && Math.abs(delta7Kg) >= 0.3)
      )
    );
    const pwaHint = evaluateMilestoneHint(user.id, { prOrWeightMilestone: isWeightMilestone, lang: userLang(profile) });
    const receipt = makeReceipt(user, "#progress", opts.scope);

    return {
      ok: true,
      date,
      ...timezoneResponseFields(tzCtx, { isWrite: true }),
      unit,
      weightKg,
      weightDisplay: fromKgDisplay(weightKg, unit, 1),
      ...(steps !== undefined ? { steps } : {}),
      ...(bf !== undefined ? { bf } : {}),
      ...(sleep !== undefined ? { sleep } : {}),
      ...(note !== undefined ? { note } : {}),
      avg7dKg: cur7.avg != null ? round1(cur7.avg) : null,
      avg7dDisplay: cur7.avg != null ? fromKgDisplay(cur7.avg, unit, 1) : null,
      avg7dSamples: cur7.count,
      prev7dKg: prior7.avg != null ? round1(prior7.avg) : null,
      delta7dKg: delta7Kg,
      delta7dDisplay: delta7Kg != null ? fromKgDisplay(delta7Kg, unit, 1) : null,
      profileInitialized: Boolean(profile),
      ...receipt,
      ...(pwaHint ? { pwaHint } : {}),
    };
  }

  // 2. log_meal_macros
  function logMealMacros(user, input = {}, opts = {}) {
    accountData.ensureActive(user.id);
    throttleWrite(user.id, opts.res);
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw toolErr(400, "invalid_input", "Input must be an object");
    }
    assertNoForbiddenKeys(input);
    const nowMs = resolveNowMs(opts);
    let profile = getDoc(profilePath(user.id));
    const tzCtx = resolveDateContext(user, profile, input, nowMs, { dateField: "date" });
    const slot = normMealSlot(input.slot || "snack");
    if (!slot) {
      throw toolErr(400, "invalid_slot", "slot must be breakfast, lunch, dinner, snack, pre-workout, or post-workout");
    }
    const name = typeof input.name === "string" ? input.name.trim().slice(0, 200) : "";
    if (!name) throw toolErr(400, "invalid_name", "name is required");
    const kcal = parseStrictNumber(input.kcal);
    const proteinRaw = input.proteinG !== undefined ? input.proteinG : input.protein;
    const proteinG = parseStrictNumber(proteinRaw);
    if (kcal === null || kcal < 0 || kcal > 15000) throw toolErr(400, "invalid_kcal", "kcal must be a finite number in 0..15000");
    if (proteinG === null || proteinG < 0 || proteinG > 1000) throw toolErr(400, "invalid_protein", "proteinG must be a finite number in 0..1000");

    let carbsG = null;
    if (input.carbsG !== undefined) {
      const c = parseStrictNumber(input.carbsG);
      if (c === null || c < 0 || c > 2000) throw toolErr(400, "invalid_carbs", "carbsG must be a finite number in 0..2000");
      carbsG = round1(c);
    }
    let fatG = null;
    if (input.fatG !== undefined) {
      const f = parseStrictNumber(input.fatG);
      if (f === null || f < 0 || f > 1000) throw toolErr(400, "invalid_fat", "fatG must be a finite number in 0..1000");
      fatG = round1(f);
    }

    const date = tzCtx.date;
    const dp = dayPath(user.id, date);
    const oldDay = getDoc(dp);
    const existingMeals = Array.isArray(oldDay?.meals) ? oldDay.meals : [];
    const nowDate = new Date(nowMs);
    const meal = {
      id: "m_" + crypto.randomBytes(6).toString("hex"),
      type: slot,
      text: name,
      time: formatTimeInTimezone(tzCtx.timezone, nowMs),
      photo: null,
      est: {
        kcal: Math.round(kcal),
        protein: round1(proteinG),
        carbs: carbsG,
        fat: fatG,
        by: "connector",
        at: nowDate.toISOString(),
      },
    };
    const nextDay = {
      ...(oldDay || { date, meals: [] }),
      date,
      meals: [...existingMeals, meal],
    };
    if (typeof input.mealsComplete === "boolean") {
      nextDay.mealsComplete = input.mealsComplete;
    }
    const prepared = prepareDayDocForWrite(dp, oldDay, nextDay, { strict: true });
    docQuota.transaction(() => {
      profile = commitTimezoneInTx(user.id, tzCtx, profile, nowMs);
      saveDocInTx(user.id, dp, prepared, nowMs);
    });

    const totals = { kcal: 0, proteinG: 0, carbsG: 0, fatG: 0, mealCount: prepared.meals.length };
    for (const m of prepared.meals) {
      if (m?.est && Number.isFinite(Number(m.est.kcal))) {
        totals.kcal += Math.round(Number(m.est.kcal));
        totals.proteinG += Number(m.est.protein) || 0;
        totals.carbsG += Number(m.est.carbs) || 0;
        totals.fatG += Number(m.est.fat) || 0;
      }
    }
    totals.proteinG = round1(totals.proteinG);
    totals.carbsG = round1(totals.carbsG);
    totals.fatG = round1(totals.fatG);

    const daysMap = listDays(user.id);
    const cur7 = avgWeightInWindow(daysMap, date, 7);
    const targets = computeTargets(profile, cur7.avg ?? profile?.weight);
    const remaining = targets ? {
      kcal: targets.kcal - totals.kcal,
      proteinG: round1(targets.proteinG - totals.proteinG),
    } : null;

    const pwaHint = evaluateMilestoneHint(user.id, { mealLogged: true, lang: userLang(profile) });
    const receipt = makeReceipt(user, "#meals", opts.scope);

    return {
      ok: true,
      date,
      ...timezoneResponseFields(tzCtx, { isWrite: true }),
      meal: { id: meal.id, slot, name, kcal: meal.est.kcal, proteinG: meal.est.protein, carbsG: meal.est.carbs, fatG: meal.est.fat },
      dailyTotals: totals,
      distinctMainSlots: countDistinctMainSlots(prepared.meals),
      isComplete: isMealDayComplete(prepared),
      profileInitialized: Boolean(profile),
      targets,
      remaining,
      ...receipt,
      ...(pwaHint ? { pwaHint } : {}),
    };
  }

  function exerciseHistory(daysMap, exName, beforeDate, limit = 5) {
    const out = [];
    const sorted = Object.values(daysMap)
      .filter(d => d.date < beforeDate && d.workout?.done && Array.isArray(d.workout.exercises))
      .sort((a, b) => b.date.localeCompare(a.date));
    for (const d of sorted) {
      const ex = d.workout.exercises.find(x => sameExName(x.name, exName));
      if (!ex || !Array.isArray(ex.sets)) continue;
      const validSets = ex.sets.filter(s => s && Number.isFinite(Number(s.r)) && Number(s.r) > 0);
      if (!validSets.length) continue;
      const first = validSets[0];
      out.push({
        date: d.date,
        weightKg: Number(first.w) || 0,
        reps: Number(first.r) || 0,
        sets: validSets.map(s => ({ weightKg: Number(s.w) || 0, reps: Number(s.r) || 0 })),
      });
      if (out.length >= limit) break;
    }
    return out;
  }

  function selectNextRotationKey(daysMap, profile, date) {
    const customRoutines = Array.isArray(profile?.customRoutines) ? profile.customRoutines : [];
    const rot = profile?.planSource === "custom" && customRoutines.length
      ? customRoutines.map(r => r.id)
      : ORDER;
    const rotSet = new Set(rot);
    const lastByKey = {};
    for (const d of Object.values(daysMap)) {
      if (d.date >= date || !d.workout?.done) continue;
      const k = d.workout.key;
      if (k && rotSet.has(k) && (!lastByKey[k] || d.date > lastByKey[k])) {
        lastByKey[k] = d.date;
      }
    }
    let best = rot[0];
    let bestDt = lastByKey[best] || "";
    for (let i = 1; i < rot.length; i++) {
      const k = rot[i];
      const dt = lastByKey[k] || "";
      if (dt.localeCompare(bestDt) < 0) {
        best = k;
        bestDt = dt;
      }
    }
    return best;
  }

  function isDeloadWeek(date, profile) {
    if (!profile) return false;
    if (profile.deloadFrom && date >= profile.deloadFrom && diffDays(date, profile.deloadFrom) < 7) return true;
    const every = Number(profile.deloadEvery) || 9;
    const wi = Math.max(0, Math.floor(diffDays(date, profile.startDate || date) / 7));
    return wi > 0 && (wi + 1) % (every + 1) === 0;
  }

  // 3. get_today_workout (read-only: timezone is a per-request override, never persisted)
  function getTodayWorkout(user, input = {}, opts = {}) {
    accountData.ensureActive(user.id);
    if (input && (typeof input !== "object" || Array.isArray(input))) {
      throw toolErr(400, "invalid_input", "Input must be an object");
    }
    assertNoForbiddenKeys(input);
    const nowMs = resolveNowMs(opts);
    const profile = getDoc(profilePath(user.id));
    const tzCtx = resolveDateContext(user, profile, input, nowMs, { dateField: "date", maxFutureDays: 14 });
    const date = tzCtx.date;
    const library = getDoc(libraryPath(user.id));
    const daysMap = listDays(user.id);
    const unit = userUnit(profile, input.unit);
    const day = daysMap[date] || null;
    const receipt = makeReceipt(user, "#today", opts.scope);

    if (!profile) {
      const preview = PROGRAM.push.exercises.map((ex, idx) => ({
        name: ex.name,
        englishName: ex.en,
        sets: ex.sets,
        repRange: `${ex.lo}-${ex.hi}`,
        rest: ex.rest,
        warmups: idx === 0 ? ["50% x 10", "70% x 4", "90% x 1"] : [],
        targetLoadDisplay: null,
        suggestion: `Start with a controlled working load for ${ex.sets}x${ex.lo}-${ex.hi}.`,
      }));
      return {
        ok: true,
        date,
        ...timezoneResponseFields(tzCtx, { isWrite: false }),
        unit,
        profileInitialized: false,
        scheduleMode: "flexible",
        isRestDay: false,
        sessionKey: "push",
        title: PROGRAM.push.title,
        alreadyLogged: Boolean(day?.workout?.done),
        exercises: preview,
        note: "Profile not set up yet — showing default BLS Day 1 Push preview. Call apply_plan_adjustment anytime to set your body stats, goal, unit (kg/lb), or split.",
        ...receipt,
      };
    }

    const scheduleMode = profile.scheduleMode === "flexible" ? "flexible" : "fixed";
    const dow = new Date(`${date}T12:00:00Z`).getUTCDay();
    const trainDays = Array.isArray(profile.trainDays) && profile.trainDays.length ? profile.trainDays : [1, 3, 5];
    const isTrainDay = scheduleMode === "flexible" ? true : trainDays.includes(dow);
    const requestedKey = typeof input.sessionKey === "string" && input.sessionKey.trim() ? input.sessionKey.trim() : null;

    let sessionKey = null;
    if (day?.workout?.done) sessionKey = day.workout.key || "custom";
    else if (requestedKey) sessionKey = requestedKey;
    else if (day?.override === "rest") sessionKey = null;
    else if (day?.override) sessionKey = day.override;
    else sessionKey = isTrainDay ? selectNextRotationKey(daysMap, profile, date) : null;

    const deload = isDeloadWeek(date, profile);

    if (!sessionKey) {
      return {
        ok: true,
        date,
        ...timezoneResponseFields(tzCtx, { isWrite: false }),
        unit,
        profileInitialized: true,
        scheduleMode,
        isRestDay: true,
        deload,
        nextScheduledKey: selectNextRotationKey(daysMap, profile, date),
        exercises: [],
        note: "Scheduled rest day. Light walking (8,000-10,000 steps) or optional low-impact cardio is great for recovery.",
        ...receipt,
      };
    }

    const customRt = Array.isArray(profile.customRoutines)
      ? profile.customRoutines.find(r => r.id === sessionKey)
      : null;
    const baseProgram = PROGRAM[sessionKey] || null;
    const title = customRt ? customRt.name : (baseProgram ? baseProgram.title : "Custom Workout");
    const rawList = customRt
      ? (customRt.exercises || []).map(e => ({ name: e.name, sets: Number(e.sets) || 3, lo: Number(e.lo) || 6, hi: Number(e.hi) || 10, rest: e.rest || "2 min", inc: e.bw ? 0 : (Number(e.inc) || 2.5), bw: !!e.bw, compound: true }))
      : (baseProgram ? baseProgram.exercises : []);

    const swaps = profile.swaps && typeof profile.swaps === "object" ? profile.swaps : {};
    const exNotes = profile.exNotes && typeof profile.exNotes === "object" ? profile.exNotes : {};
    const videoLinks = library?.links && typeof library.links === "object" ? library.links : {};

    let compoundCount = 0;
    const exercises = rawList.map(base => {
      const swappedName = typeof swaps[base.name] === "string" && swaps[base.name].trim() ? swaps[base.name].trim() : base.name;
      const sets = deload ? Math.max(1, Math.ceil(base.sets / 2)) : base.sets;
      const hist = exerciseHistory(daysMap, swappedName, date, 3);
      const last = hist[0] || null;
      let targetKg = last ? last.weightKg : null;
      let suggestion;
      if (!last) {
        suggestion = `First logged session: pick a weight you can lift cleanly for ${base.lo}-${base.hi} reps.`;
      } else if (base.bw || base.inc === 0) {
        suggestion = last.reps >= base.hi
          ? `Hit ${last.reps} reps last time — consider adding light weight or harder variation.`
          : `Last: ${last.reps} reps — aim for ${last.reps + 1} reps.`;
      } else if (last.reps >= base.hi) {
        const incKg = unit === "lb" ? (base.inc >= 5 ? toKg4(10, "lb") : base.inc >= 2 ? toKg4(5, "lb") : toKg4(2.5, "lb")) : base.inc;
        targetKg = round1(last.weightKg + incKg);
        suggestion = `Hit top of rep range (${last.reps} reps) last time — increase to ${fromKgDisplay(targetKg, unit, 1)} ${unit}.`;
      } else if (last.reps < base.lo) {
        suggestion = `Last: ${fromKgDisplay(last.weightKg, unit, 1)} ${unit} x ${last.reps} (below ${base.lo}) — hold weight and focus on hitting ${base.lo}+ reps.`;
      } else {
        suggestion = `Last: ${fromKgDisplay(last.weightKg, unit, 1)} ${unit} x ${last.reps} — keep load and aim for ${last.reps + 1} reps.`;
      }
      if (deload && targetKg != null) {
        targetKg = round1(targetKg * 0.6);
        suggestion = `Deload week (~60%): ${fromKgDisplay(targetKg, unit, 1)} ${unit}, ${sets} sets.`;
      }

      const warmups = [];
      if (base.compound && compoundCount === 0 && !base.bw) {
        if (targetKg != null && targetKg > 0) {
          warmups.push(
            `${fromKgDisplay(targetKg * 0.5, unit, 1)} ${unit} x 10`,
            `${fromKgDisplay(targetKg * 0.7, unit, 1)} ${unit} x 4`,
            `${fromKgDisplay(targetKg * 0.9, unit, 1)} ${unit} x 1`
          );
        } else {
          warmups.push("50% x 10", "70% x 4", "90% x 1");
        }
      }
      if (base.compound) compoundCount++;

      const rawNote = exNotes[swappedName] ?? exNotes[base.name];
      const personalNote = typeof rawNote === "string" ? rawNote : (rawNote && typeof rawNote.text === "string" ? rawNote.text : null);
      const rawVideo = videoLinks[swappedName] ?? videoLinks[base.name];
      const videoUrl = typeof rawVideo === "string" ? rawVideo : (rawVideo && typeof rawVideo.url === "string" ? rawVideo.url : null);

      return {
        name: swappedName,
        ...(base.en && swappedName === base.name ? { englishName: base.en } : {}),
        sets,
        repRange: `${base.lo}-${base.hi}`,
        rest: base.rest,
        warmups,
        lastWeightDisplay: last ? fromKgDisplay(last.weightKg, unit, 1) : null,
        lastReps: last ? last.reps : null,
        targetLoadDisplay: targetKg != null ? fromKgDisplay(targetKg, unit, 1) : null,
        suggestion,
        ...(personalNote ? { personalNote } : {}),
        ...(videoUrl ? { videoUrl } : {}),
      };
    });

    return {
      ok: true,
      date,
      ...timezoneResponseFields(tzCtx, { isWrite: false }),
      unit,
      profileInitialized: true,
      scheduleMode,
      isRestDay: false,
      deload,
      sessionKey,
      title,
      alreadyLogged: Boolean(day?.workout?.done),
      exercises,
      ...receipt,
    };
  }

  // 4. log_workout_sets
  function logWorkoutSets(user, input = {}, opts = {}) {
    accountData.ensureActive(user.id);
    throttleWrite(user.id, opts.res);
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw toolErr(400, "invalid_input", "Input must be an object");
    }
    assertNoForbiddenKeys(input);
    const nowMs = resolveNowMs(opts);
    let profile = getDoc(profilePath(user.id));
    const tzCtx = resolveDateContext(user, profile, input, nowMs, { dateField: "date" });
    const date = tzCtx.date;
    const unit = userUnit(profile, input.unit);
    const hasExercises = Array.isArray(input.exercises) && input.exercises.length > 0;
    const hasCardio = Boolean(input.cardio && typeof input.cardio === "object" && !Array.isArray(input.cardio));
    if (!hasExercises && !hasCardio) {
      throw toolErr(400, "invalid_input", "Provide at least one exercise with sets or a cardio session");
    }

    const daysMap = listDays(user.id);
    const dp = dayPath(user.id, date);
    const oldDay = getDoc(dp);
    const nextDay = {
      ...(oldDay || { date, meals: [] }),
      date,
      meals: Array.isArray(oldDay?.meals) ? oldDay.meals : [],
    };

    const prs = [];
    let totalVolumeKg = 0;
    let totalSets = 0;
    const loggedExercises = [];
    const notesToSave = Object.create(null);

    if (hasExercises) {
      if (input.exercises.length > 30) throw toolErr(400, "too_many_exercises", "Maximum 30 exercises per session");
      for (const rawEx of input.exercises) {
        if (!rawEx || typeof rawEx !== "object" || Array.isArray(rawEx)) throw toolErr(400, "invalid_exercise", "Invalid exercise entry");
        assertNoForbiddenKeys(rawEx);
        const exName = assertSafeKey(typeof rawEx.name === "string" ? rawEx.name.slice(0, 120) : "", "exercise name");
        if (!Array.isArray(rawEx.sets) || !rawEx.sets.length || rawEx.sets.length > 30) {
          throw toolErr(400, "invalid_sets", `Exercise "${exName}" must include 1-30 sets`);
        }
        const setsOut = [];
        let bestE1rm = 0;
        let bestSetKg = 0;
        let bestSetReps = 0;
        for (const rawSet of rawEx.sets) {
          if (!rawSet || typeof rawSet !== "object" || Array.isArray(rawSet)) throw toolErr(400, "invalid_set", "Invalid set entry");
          assertNoForbiddenKeys(rawSet);
          const hasReps = rawSet.reps !== undefined;
          const hasSeconds = rawSet.seconds !== undefined;
          if (!hasReps && !hasSeconds) {
            throw toolErr(400, "invalid_set", `Set in "${exName}" must have integer reps or seconds in 1..3600`);
          }
          const rawCount = hasReps ? parseStrictNumber(rawSet.reps) : parseStrictNumber(rawSet.seconds);
          if (rawCount === null || !Number.isInteger(rawCount) || rawCount < 1 || rawCount > 3600) {
            throw toolErr(400, "invalid_set", `Set in "${exName}" must have integer reps or seconds in 1..3600`);
          }
          if (hasReps && hasSeconds) {
            const rawSec = parseStrictNumber(rawSet.seconds);
            if (rawSec === null || !Number.isInteger(rawSec) || rawSec < 1 || rawSec > 3600) {
              throw toolErr(400, "invalid_set", `Set in "${exName}" must have integer seconds in 1..3600`);
            }
          }
          let rawW = 0;
          if (rawSet.weight !== undefined) {
            const parsedW = parseStrictNumber(rawSet.weight);
            if (parsedW === null || parsedW < 0 || parsedW > 2000) {
              throw toolErr(400, "invalid_set", `Invalid weight in "${exName}"`);
            }
            rawW = parsedW;
          }
          const wKg = rawW === 0 ? 0 : toKg4(rawW, unit);
          const repsInt = rawCount;
          setsOut.push({ w: wKg, r: repsInt });
          totalSets++;
          totalVolumeKg += wKg * repsInt;
          const e1rm = estimateE1rm(wKg, repsInt);
          if (e1rm > bestE1rm) {
            bestE1rm = e1rm;
            bestSetKg = wKg;
            bestSetReps = repsInt;
          }
        }
        loggedExercises.push({ name: exName, sets: setsOut });
        if (typeof rawEx.note === "string" && rawEx.note.trim()) {
          notesToSave[exName] = rawEx.note.trim().slice(0, 200);
        }

        // Compare against all prior logged days for PR detection
        if (bestE1rm > 0) {
          const hist = exerciseHistory(daysMap, exName, date, 200);
          let priorBestE1rm = 0;
          for (const h of hist) {
            for (const hs of h.sets) {
              const e = estimateE1rm(hs.weightKg, hs.reps);
              if (e > priorBestE1rm) priorBestE1rm = e;
            }
          }
          if (priorBestE1rm > 0 && bestE1rm > priorBestE1rm + 0.01) {
            prs.push({
              exercise: exName,
              newBestE1rmKg: round1(bestE1rm),
              newBestE1rmDisplay: fromKgDisplay(bestE1rm, unit, 1),
              previousBestE1rmKg: round1(priorBestE1rm),
              topSet: `${fromKgDisplay(bestSetKg, unit, 1)} ${unit} x ${bestSetReps}`,
            });
          }
        }
      }

      const sessionKey = typeof input.sessionKey === "string" && input.sessionKey.trim()
        ? input.sessionKey.trim().slice(0, 64)
        : (oldDay?.workout?.key || (profile ? selectNextRotationKey(daysMap, profile, date) : "custom"));
      const existingEx = Array.isArray(oldDay?.workout?.exercises) ? oldDay.workout.exercises : [];
      const mergedExercises = [...existingEx];
      for (const ex of loggedExercises) {
        const idx = mergedExercises.findIndex(x => sameExName(x.name, ex.name));
        if (idx >= 0) mergedExercises[idx] = ex;
        else mergedExercises.push(ex);
      }
      nextDay.workout = {
        ...(oldDay?.workout || {}),
        key: sessionKey,
        done: true,
        savedAt: new Date(nowMs).toISOString(),
        exercises: mergedExercises,
        plan: mergedExercises.map(e => ({
          name: e.name,
          sets: e.sets.length,
          lo: 4,
          hi: 12,
          rest: "2-3 min",
          inc: 2.5,
          orig: e.name,
        })),
      };
    }

    let cardioLogged = null;
    if (hasCardio) {
      const c = input.cardio;
      assertNoForbiddenKeys(c);
      const modalityRaw = String(c.modality || c.type || "other").trim().toLowerCase();
      const modality = Object.prototype.hasOwnProperty.call(CARDIO_NET_METS, modalityRaw) ? modalityRaw : "other";
      const minutesRaw = parseStrictNumber(c.minutes);
      const minutes = minutesRaw !== null ? Math.round(minutesRaw) : NaN;
      if (!Number.isFinite(minutes) || minutes < 1 || minutes > 600) {
        throw toolErr(400, "invalid_cardio", "cardio.minutes must be between 1 and 600");
      }
      const intensityRaw = String(c.intensity || "mod").trim().toLowerCase();
      const intensity = ["low", "mod", "high"].includes(intensityRaw) ? intensityRaw : "mod";
      const cur7 = avgWeightInWindow(daysMap, date, 7);
      const bwKg = Math.min(250, Math.max(30, cur7.avg || Number(profile?.weight) || 70));
      const netMet = CARDIO_NET_METS[modality][intensity];
      const kcal = Math.round(netMet * bwKg * (minutes / 60));
      const note = typeof c.note === "string" && c.note.trim() ? c.note.trim().slice(0, 120) : "";
      const entry = {
        id: "c_" + crypto.randomBytes(6).toString("hex"),
        type: modality,
        minutes,
        intensity,
        kcal,
        ...(note ? { note } : {}),
        at: new Date(nowMs).toISOString(),
      };
      nextDay.cardio = [...(Array.isArray(oldDay?.cardio) ? oldDay.cardio : []), entry];
      cardioLogged = entry;
    }

    const prepared = prepareDayDocForWrite(dp, oldDay, nextDay, { strict: true });
    docQuota.transaction(() => {
      profile = commitTimezoneInTx(user.id, tzCtx, profile, nowMs);
      saveDocInTx(user.id, dp, prepared, nowMs);
      // Optionally persist exercise notes to profile if profile exists
      if (profile && Object.keys(notesToSave).length > 0) {
        const pp = profilePath(user.id);
        const nextNotes = Object.create(null);
        for (const [k, v] of Object.entries(profile.exNotes || {})) {
          if (!FORBIDDEN_KEYS.has(k)) nextNotes[k] = v;
        }
        const ts = nowMs;
        for (const [exName, txt] of Object.entries(notesToSave)) {
          if (!FORBIDDEN_KEYS.has(exName)) nextNotes[exName] = { text: txt, updatedAt: ts };
        }
        const nextProfile = prepareProfileDocForWrite(pp, profile, { ...profile, exNotes: Object.assign({}, nextNotes) }, {});
        saveDocInTx(user.id, pp, nextProfile, nowMs);
        profile = nextProfile;
      }
    });

    const pwaHint = evaluateMilestoneHint(user.id, {
      workoutLoggedMulti: loggedExercises.length >= 2,
      prOrWeightMilestone: prs.length > 0,
      lang: userLang(profile),
    });
    const receipt = makeReceipt(user, "#today", opts.scope);

    return {
      ok: true,
      date,
      ...timezoneResponseFields(tzCtx, { isWrite: true }),
      unit,
      sessionKey: nextDay.workout?.key || null,
      exercisesLogged: loggedExercises.length,
      totalSets,
      totalVolumeKg: round1(totalVolumeKg),
      totalVolumeDisplay: fromKgDisplay(totalVolumeKg, unit, 1),
      prs,
      cardio: cardioLogged,
      ...receipt,
      ...(pwaHint ? { pwaHint } : {}),
    };
  }

  function detectStalledLifts(daysMap, endDate = null) {
    const byExercise = new Map();
    const sorted = Object.values(daysMap)
      .filter(d => (!endDate || d.date <= endDate) && d.workout?.done && Array.isArray(d.workout.exercises))
      .sort((a, b) => b.date.localeCompare(a.date));
    for (const d of sorted) {
      for (const ex of d.workout.exercises) {
        const s0 = Array.isArray(ex.sets) ? ex.sets.find(s => Number(s.w) > 0 && Number(s.r) > 0) : null;
        if (!s0) continue;
        const key = ex.name;
        const arr = byExercise.get(key) || [];
        if (arr.length < 3) {
          arr.push({ date: d.date, w: Number(s0.w), r: Number(s0.r) });
          byExercise.set(key, arr);
        }
      }
    }
    const stalled = [];
    for (const [name, list] of byExercise.entries()) {
      if (list.length === 3 && list.every(x => Math.abs(x.w - list[0].w) < 0.01) && list[0].r <= list[2].r) {
        stalled.push({ exercise: name, weightKg: round1(list[0].w), reps: list[0].r, sessions: 3 });
      }
    }
    return stalled;
  }

  // 5. get_progress_summary (read-only: timezone is a per-request override, never persisted)
  function getProgressSummary(user, input = {}, opts = {}) {
    accountData.ensureActive(user.id);
    if (input && (typeof input !== "object" || Array.isArray(input))) {
      throw toolErr(400, "invalid_input", "Input must be an object");
    }
    assertNoForbiddenKeys(input);
    const nowMs = resolveNowMs(opts);
    const parsedDays = input.days !== undefined ? parseStrictNumber(input.days, { allowString: true }) : 14;
    if (parsedDays === null) throw toolErr(400, "invalid_days", "days must be a number between 7 and 90");
    const span = Math.min(90, Math.max(7, Math.round(parsedDays)));
    const profile = getDoc(profilePath(user.id));
    const tzCtx = opts._resolvedTz || resolveDateContext(user, profile, input, nowMs, { dateField: "endDate" });
    const endDate = tzCtx.date;
    const startDate = addDays(endDate, -(span - 1));
    const daysMap = listDays(user.id);
    const unit = userUnit(profile, input.unit);

    const cur7 = avgWeightInWindow(daysMap, endDate, 7);
    const prior7 = avgWeightInWindow(daysMap, addDays(endDate, -7), 7);
    const delta7Kg = cur7.avg != null && prior7.avg != null ? round1(cur7.avg - prior7.avg) : null;
    const weeklyRatePct = delta7Kg != null && prior7.avg > 0 ? round1((delta7Kg / prior7.avg) * 100) : null;

    let completeMealDays = 0;
    let sumKcal = 0;
    let sumProtein = 0;
    let sumCardioKcal = 0;
    let workoutDays = 0;
    for (const d of Object.values(daysMap)) {
      if (d.date < startDate || d.date > endDate) continue;
      if (d.workout?.done) workoutDays++;
      if (Array.isArray(d.cardio)) {
        for (const c of d.cardio) sumCardioKcal += Number(c?.kcal) || 0;
      }
      if (isMealDayComplete(d)) {
        completeMealDays++;
        for (const m of d.meals || []) {
          if (m?.est && Number.isFinite(Number(m.est.kcal))) {
            sumKcal += Number(m.est.kcal) || 0;
            sumProtein += Number(m.est.protein) || 0;
          }
        }
      }
    }

    const targets = computeTargets(profile, cur7.avg ?? profile?.weight);
    const avgKcal = completeMealDays ? Math.round(sumKcal / completeMealDays) : null;
    const avgProteinG = completeMealDays ? round1(sumProtein / completeMealDays) : null;
    const avgDailyCardioKcal = Math.round(sumCardioKcal / span);
    const netCalorieBalance = avgKcal != null && targets ? Math.round(avgKcal - avgDailyCardioKcal - targets.tdee) : null;

    // Recent lift top performances in window
    const topLifts = new Map();
    for (const d of Object.values(daysMap)) {
      if (d.date < startDate || d.date > endDate || !d.workout?.done) continue;
      for (const ex of d.workout.exercises || []) {
        for (const s of ex.sets || []) {
          const e1rm = estimateE1rm(s.w, s.r);
          if (e1rm <= 0) continue;
          const prev = topLifts.get(ex.name);
          if (!prev || e1rm > prev.e1rmKg) {
            topLifts.set(ex.name, {
              exercise: ex.name,
              date: d.date,
              weightDisplay: fromKgDisplay(s.w, unit, 1),
              reps: s.r,
              e1rmKg: round1(e1rm),
              e1rmDisplay: fromKgDisplay(e1rm, unit, 1),
            });
          }
        }
      }
    }

    const stalledLifts = detectStalledLifts(daysMap, endDate);
    const credits = aiCredits.getStatus(user);
    const receipt = makeReceipt(user, "#progress", opts.scope);

    return {
      ok: true,
      date: endDate,
      ...timezoneResponseFields(tzCtx, { isWrite: false }),
      windowDays: span,
      startDate,
      endDate,
      unit,
      weight: {
        avg7dKg: cur7.avg != null ? round1(cur7.avg) : null,
        avg7dDisplay: cur7.avg != null ? fromKgDisplay(cur7.avg, unit, 1) : null,
        avg7dSamples: cur7.count,
        prev7dKg: prior7.avg != null ? round1(prior7.avg) : null,
        prev7dDisplay: prior7.avg != null ? fromKgDisplay(prior7.avg, unit, 1) : null,
        delta7dKg: delta7Kg,
        delta7dDisplay: delta7Kg != null ? fromKgDisplay(delta7Kg, unit, 1) : null,
        weeklyRatePct,
      },
      nutrition: {
        completeMealDays,
        avgKcal,
        avgProteinG,
        targetKcal: targets?.kcal ?? null,
        targetProteinG: targets?.proteinG ?? null,
        totalCardioKcal: Math.round(sumCardioKcal),
        netCalorieBalanceVsTdee: netCalorieBalance,
      },
      training: {
        workoutDays,
        recentTopLifts: [...topLifts.values()].slice(0, 10),
        stalledLifts,
      },
      aiCredits: {
        freeCredits: credits.freeCredits,
        paidCredits: credits.paidCredits,
        totalCredits: credits.totalCredits,
        hasPaid: Boolean(credits.hasPaid),
        proActive: credits.proActive,
        proExpiresAt: credits.proExpiresAt || null,
        isShadow: credits.isShadow,
        verified: credits.verified,
      },
      ...receipt,
    };
  }

  // 6. get_14d_review_context (read-only: timezone is a per-request override, never persisted)
  function get14dReviewContext(user, input = {}, opts = {}) {
    accountData.ensureActive(user.id);
    if (input && (typeof input !== "object" || Array.isArray(input))) {
      throw toolErr(400, "invalid_input", "Input must be an object");
    }
    assertNoForbiddenKeys(input);
    const nowMs = resolveNowMs(opts);
    const profile = getDoc(profilePath(user.id));
    const tzCtx = resolveDateContext(user, profile, input, nowMs, { dateField: "endDate" });
    const endDate = tzCtx.date;
    const startDate = addDays(endDate, -13);
    const daysMap = listDays(user.id);
    const unit = userUnit(profile, input.unit);
    const summary = getProgressSummary(user, { days: 14, endDate, unit }, { ...opts, now: nowMs, _resolvedTz: tzCtx });

    const dailyRecords = [];
    for (let i = 0; i < 14; i++) {
      const dt = addDays(startDate, i);
      const d = daysMap[dt];
      if (!d) continue;
      let mealKcal = 0, mealProtein = 0;
      for (const m of d.meals || []) {
        if (m?.est && Number.isFinite(Number(m.est.kcal))) {
          mealKcal += Number(m.est.kcal) || 0;
          mealProtein += Number(m.est.protein) || 0;
        }
      }
      dailyRecords.push({
        date: dt,
        weightDisplay: d.checkin?.weight != null ? fromKgDisplay(d.checkin.weight, unit, 1) : null,
        steps: d.checkin?.steps ?? null,
        sleep: d.checkin?.sleep ?? null,
        bf: d.checkin?.bf ?? null,
        mealsCount: (d.meals || []).length,
        mealsComplete: isMealDayComplete(d),
        kcal: mealKcal ? Math.round(mealKcal) : null,
        proteinG: mealProtein ? round1(mealProtein) : null,
        workout: d.workout?.done ? {
          key: d.workout.key,
          exercises: (d.workout.exercises || []).map(e => ({
            name: e.name,
            sets: (e.sets || []).map(s => `${fromKgDisplay(s.w, unit, 1)}${unit}x${s.r}`),
          })),
        } : null,
        cardio: Array.isArray(d.cardio) && d.cardio.length
          ? d.cardio.map(c => ({ type: c.type, minutes: c.minutes, intensity: c.intensity, kcal: c.kcal }))
          : null,
      });
    }

    return {
      ok: true,
      date: endDate,
      ...timezoneResponseFields(tzCtx, { isWrite: false }),
      startDate,
      endDate,
      unit,
      profile: profile ? {
        sex: profile.sex,
        age: profile.age,
        heightCm: profile.height,
        weightUnit: unit,
        goal: profile.stage || "auto",
        scheduleMode: profile.scheduleMode || "fixed",
        kcalAdjust: profile.kcalAdjust || 0,
        timezone: tryValidateTimezone(profile.timezone) || tzCtx.savedTz || null,
      } : null,
      targets: computeTargets(profile, summary.weight.avg7dKg ?? profile?.weight),
      summary: {
        weight: summary.weight,
        nutrition: summary.nutrition,
        training: summary.training,
      },
      dailyRecords,
      coachingRules: BLS_COACHING_RULES,
      receiptUrl: summary.receiptUrl,
      receiptMarkdown: summary.receiptMarkdown,
    };
  }

  // 7. apply_plan_adjustment
  function applyPlanAdjustment(user, input = {}, opts = {}) {
    accountData.ensureActive(user.id);
    throttleWrite(user.id, opts.res);
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw toolErr(400, "invalid_input", "Input must be an object");
    }
    assertNoForbiddenKeys(input);
    const nowMs = resolveNowMs(opts);
    const pp = profilePath(user.id);
    const oldProfile = getDoc(pp);
    const tzCtx = resolveDateContext(user, oldProfile, input, nowMs, { dateField: "date" });
    const today = tzCtx.date;
    const next = oldProfile ? JSON.parse(JSON.stringify(oldProfile)) : {
      sex: "m",
      age: 28,
      height: 175,
      weight: 70,
      weightUnit: "kg",
      steps: 8000,
      stage: "cut",
      scheduleMode: "flexible",
      trainDays: [1, 3, 5],
      startDate: today,
      kcalAdjust: 0,
      adjustLog: [],
    };
    const changes = [];
    if (tzCtx.reqTz) {
      next.timezone = tzCtx.reqTz;
      changes.push(`timezone=${tzCtx.reqTz}`);
    } else if (!tryValidateTimezone(next.timezone) && tzCtx.savedTz) {
      next.timezone = tzCtx.savedTz;
    }

    if (input.weightUnit !== undefined) {
      if (input.weightUnit !== "kg" && input.weightUnit !== "lb") {
        throw toolErr(400, "invalid_unit", "weightUnit must be kg or lb");
      }
      next.weightUnit = input.weightUnit;
      changes.push(`weightUnit=${input.weightUnit}`);
    }
    const activeUnit = validUnit(next.weightUnit, "kg");

    if (input.sex !== undefined) {
      if (typeof input.sex !== "string") throw toolErr(400, "invalid_sex", "sex must be m or f");
      const sx = input.sex.trim().toLowerCase();
      if (sx !== "m" && sx !== "f") throw toolErr(400, "invalid_sex", "sex must be m or f");
      next.sex = sx;
      changes.push(`sex=${sx}`);
    }
    if (input.age !== undefined) {
      const ageRaw = parseStrictNumber(input.age);
      const age = ageRaw !== null ? Math.round(ageRaw) : NaN;
      if (!Number.isFinite(age) || age < 18 || age > 90) throw toolErr(400, "invalid_age", "age must be 18..90");
      next.age = age;
      changes.push(`age=${age}`);
    }
    if (input.heightCm !== undefined) {
      const hRaw = parseStrictNumber(input.heightCm);
      const h = hRaw !== null ? round1(hRaw) : NaN;
      if (!Number.isFinite(h) || h < 120 || h > 230) throw toolErr(400, "invalid_height", "heightCm must be 120..230");
      next.height = h;
      changes.push(`heightCm=${h}`);
    }
    if (input.weight !== undefined) {
      const wRaw = parseStrictNumber(input.weight);
      if (wRaw === null) throw toolErr(400, "invalid_weight", "weight must be a finite number");
      const wKg = toKg4(wRaw, activeUnit);
      if (!Number.isFinite(wKg) || wKg < 20 || wKg > 350) throw toolErr(400, "invalid_weight", "weight out of safe bounds");
      next.weight = wKg;
      changes.push(`weight=${fromKgDisplay(wKg, activeUnit, 1)}${activeUnit}`);
    }
    if (input.bf !== undefined && input.bf !== null) {
      const bfRaw = parseStrictNumber(input.bf);
      const bf = bfRaw !== null ? round1(bfRaw) : NaN;
      if (!Number.isFinite(bf) || bf < 3 || bf > 55) throw toolErr(400, "invalid_bf", "bf must be 3..55");
      next.bf = bf;
      changes.push(`bf=${bf}%`);
    }
    if (input.goal !== undefined) {
      if (typeof input.goal !== "string") throw toolErr(400, "invalid_goal", "goal must be cut, maintain, bulk, or auto");
      const g = input.goal.trim().toLowerCase();
      if (!["cut", "maintain", "bulk", "auto"].includes(g)) throw toolErr(400, "invalid_goal", "goal must be cut, maintain, bulk, or auto");
      next.stage = g;
      changes.push(`goal=${g}`);
    }
    if (input.steps !== undefined) {
      const stRaw = parseStrictNumber(input.steps);
      const st = stRaw !== null ? Math.round(stRaw) : NaN;
      if (!Number.isFinite(st) || st < 500 || st > 50000) throw toolErr(400, "invalid_steps", "steps must be 500..50000");
      next.steps = st;
      changes.push(`steps=${st}`);
    }
    if (input.activity !== undefined) {
      const af = parseStrictNumber(input.activity);
      if (af === null || af < 1.2 || af > 1.9) throw toolErr(400, "invalid_activity", "activity must be 1.2..1.9");
      next.activityFactor = Math.round(af * 1000) / 1000;
      changes.push(`activity=${next.activityFactor}`);
    }
    if (input.scheduleMode !== undefined) {
      if (typeof input.scheduleMode !== "string") throw toolErr(400, "invalid_schedule", "scheduleMode must be fixed or flexible");
      const sm = input.scheduleMode.trim().toLowerCase();
      if (sm !== "fixed" && sm !== "flexible") throw toolErr(400, "invalid_schedule", "scheduleMode must be fixed or flexible");
      next.scheduleMode = sm;
      changes.push(`scheduleMode=${sm}`);
    }
    if (input.trainDays !== undefined) {
      if (!Array.isArray(input.trainDays) || !input.trainDays.length || input.trainDays.length > 6) {
        throw toolErr(400, "invalid_train_days", "trainDays must be an array of 1-6 weekday numbers (0-6)");
      }
      if (!input.trainDays.every(d => typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 6)) {
        throw toolErr(400, "invalid_train_days", "trainDays entries must be integers 0..6");
      }
      const cleanDays = [...new Set(input.trainDays)];
      next.trainDays = cleanDays.sort((a, b) => a - b);
      changes.push(`trainDays=[${next.trainDays.join(",")}]`);
    }
    if (input.kcalAdjust !== undefined) {
      const kaRaw = parseStrictNumber(input.kcalAdjust);
      const ka = kaRaw !== null ? Math.round(kaRaw) : NaN;
      if (!Number.isFinite(ka) || ka < -600 || ka > 600) throw toolErr(400, "invalid_kcal_adjust", "kcalAdjust must be between -600 and +600");
      next.kcalAdjust = ka;
      changes.push(`kcalAdjust=${ka >= 0 ? "+" : ""}${ka}`);
    }
    if (input.proteinOverrideG !== undefined) {
      if (input.proteinOverrideG === null) {
        delete next.proteinOverrideG;
        changes.push("proteinOverride=auto");
      } else {
        const poRaw = parseStrictNumber(input.proteinOverrideG);
        const po = poRaw !== null ? Math.round(poRaw) : NaN;
        if (!Number.isFinite(po) || po < 50 || po > 350) throw toolErr(400, "invalid_protein_override", "proteinOverrideG must be 50..350");
        next.proteinOverrideG = po;
        changes.push(`proteinOverrideG=${po}`);
      }
    }
    if (input.exerciseSwap !== undefined) {
      if (!input.exerciseSwap || typeof input.exerciseSwap !== "object" || Array.isArray(input.exerciseSwap)) {
        throw toolErr(400, "invalid_swap", "exerciseSwap must be an object with from and to");
      }
      assertNoForbiddenKeys(input.exerciseSwap);
      const from = assertSafeKey(typeof input.exerciseSwap.from === "string" ? input.exerciseSwap.from.slice(0, 120) : "", "exerciseSwap.from");
      const to = assertSafeKey(typeof input.exerciseSwap.to === "string" ? input.exerciseSwap.to.slice(0, 120) : "", "exerciseSwap.to");
      const swapsMap = Object.create(null);
      for (const [k, v] of Object.entries(next.swaps || {})) {
        if (!FORBIDDEN_KEYS.has(k)) swapsMap[k] = v;
      }
      swapsMap[from] = to;
      next.swaps = Object.assign({}, swapsMap);
      changes.push(`swap:${from}->${to}`);
    }

    if (!changes.length && oldProfile) {
      throw toolErr(400, "no_changes", "Provide at least one profile or plan parameter to adjust");
    }

    // Save undo snapshot, updated profile, and user_timezones atomically in one transaction.
    let snapshotId = null;
    next.adjustLog = Array.isArray(next.adjustLog) ? [...next.adjustLog] : [];
    next.adjustLog.push({
      date: today,
      text: changes.length ? `Connector adjustment: ${changes.join(", ")}` : "Initialized profile via Connector",
      viaCoach: "connector",
    });

    const prepared = prepareProfileDocForWrite(pp, oldProfile, next, {});
    docQuota.transaction(() => {
      if (oldProfile) {
        snapshotId = `ph_${nowMs}_${crypto.randomBytes(3).toString("hex")}`;
        const snapPath = `data/users/${user.id}/app/profileHistory/${snapshotId}`;
        saveDocInTx(user.id, snapPath, { ...oldProfile, savedAt: new Date(nowMs).toISOString(), reason: "connector_adjustment" }, nowMs);
      }
      saveDocInTx(user.id, pp, prepared, nowMs);
      if (prepared.timezone) {
        setStoredUserTimezone(db, user.id, prepared.timezone, nowMs);
      }
    });

    const daysMap = listDays(user.id);
    const cur7 = avgWeightInWindow(daysMap, today, 7);
    const targets = computeTargets(prepared, cur7.avg ?? prepared.weight);
    const receipt = makeReceipt(user, "#today", opts.scope);

    return {
      ok: true,
      date: today,
      ...timezoneResponseFields(tzCtx, { isWrite: true }),
      initialized: !oldProfile,
      snapshotId,
      changes,
      profile: {
        sex: prepared.sex,
        age: prepared.age,
        heightCm: prepared.height,
        weightKg: prepared.weight,
        weightDisplay: fromKgDisplay(prepared.weight, activeUnit, 1),
        weightUnit: activeUnit,
        goal: prepared.stage,
        scheduleMode: prepared.scheduleMode,
        kcalAdjust: prepared.kcalAdjust || 0,
        timezone: prepared.timezone || null,
      },
      targets,
      ...receipt,
    };
  }

  // 8. submit_feedback
  async function submitFeedback(user, input = {}, { surface = "connector" } = {}) {
    accountData.ensureActive(user.id);
    const res = await feedback.submitConnector(user, input, { surface });
    return res;
  }

  return {
    logCheckin,
    logMealMacros,
    getTodayWorkout,
    logWorkoutSets,
    getProgressSummary,
    get14dReviewContext,
    applyPlanAdjustment,
    submitFeedback,
  };
}

module.exports = {
  createConnectorTools,
  BLS_COACHING_RULES,
  PROGRAM,
};
