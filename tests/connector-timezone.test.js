"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");

const {
  validateTimezone,
  tryValidateTimezone,
  formatDateInTimezone,
  formatTimeInTimezone,
} = require("../lib/timezone");
const { createAccountData } = require("../lib/account-data");
const { createDocQuota, docQuotaOptions } = require("../lib/doc-quota");
const { createAiCredits } = require("../lib/ai-credits");
const { createFeedback } = require("../lib/feedback");
const { createOAuth } = require("../lib/oauth");
const { createConnectorTools } = require("../lib/connector-tools");
const { createMcpAndOpenApi } = require("../lib/mcp");
const { CONSENT_VERSION } = require("../lib/auth");

const ROOT = path.join(__dirname, "..");

function loadPlaywright() {
  const candidates = ["playwright"];
  const home = os.homedir();
  for (const rel of [
    ".claude/skills/gstack/node_modules/playwright",
    ".agents/skills/gstack/node_modules/playwright",
  ]) {
    candidates.push(path.join(home, rel));
  }
  const npxDir = path.join(home, ".npm", "_npx");
  if (fs.existsSync(npxDir)) {
    for (const entry of fs.readdirSync(npxDir)) {
      candidates.push(path.join(npxDir, entry, "node_modules", "playwright"));
    }
  }
  for (const spec of candidates) {
    try {
      const pw = require(spec);
      const execPath = process.env.CHROMIUM_PATH
        || (fs.existsSync("/usr/bin/chromium") ? "/usr/bin/chromium"
          : fs.existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome"
            : pw.chromium.executablePath());
      if (execPath && fs.existsSync(execPath)) return { chromium: pw.chromium, executablePath: execPath };
    } catch {}
  }
  return null;
}

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on("data", c => {
      n += c.length;
      if (n > max) {
        const err = new Error("Too large");
        err.status = 413;
        reject(err);
        req.destroy();
      } else {
        chunks.push(c);
      }
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(err => (err ? reject(err) : resolve(p)));
    });
  });
}

async function startInjectableHarness(t, initialNowIso = "2026-12-30T01:30:00.000Z", { docQuotaOpts = null } = {}) {
  let currentNowMs = Date.parse(initialNowIso);
  const nowFn = () => currentNowMs;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lr-tz-harness-"));
  const db = new DatabaseSync(path.join(dir, "bojin.db"));
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, pass TEXT NOT NULL, created TEXT NOT NULL, mustChange INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, uid TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS docs (path TEXT PRIMARY KEY, uid TEXT NOT NULL, parent TEXT NOT NULL, data TEXT NOT NULL, updated TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS docs_parent ON docs(parent);
    CREATE TABLE IF NOT EXISTS blobs (id TEXT PRIMARY KEY, uid TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, created TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ai_usage (uid TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(uid, day));
  `);

  const users = new Map();
  const fakeAuth = {
    getUserById: uid => users.get(uid) || null,
    sessionUser: async () => null,
    createShadowUser: async () => {
      const id = "sh_" + crypto.randomBytes(6).toString("hex");
      const user = { id, username: id, isShadow: true, emailVerified: false, consentVersion: CONSENT_VERSION };
      users.set(id, user);
      return { user, setCookie: `sid=${id}; Path=/; HttpOnly` };
    },
    deleteShadowUser: uid => users.delete(uid),
  };

  const accountData = createAccountData(db, dir);
  const docQuota = createDocQuota(db, docQuotaOpts || docQuotaOptions());
  const aiCredits = createAiCredits(db, { freeDailyCap: 12 });
  const feedback = createFeedback(db, dir, { accountData, now: nowFn });

  let baseUrl = "";
  let oauth;
  let tools;
  let mcpApi;

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, baseUrl);
      const oRes = await oauth.handle(req, res, url);
      if (oRes !== false) return;
      const mRes = await mcpApi.handle(req, res, url);
      if (mRes !== false) return;
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    } catch (err) {
      res.writeHead(err.status || 500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err.code || "server_error", message: err.message }));
    }
  });

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  baseUrl = `http://127.0.0.1:${port}`;

  oauth = createOAuth({
    db,
    baseURL: baseUrl,
    cookieSecure: false,
    getAuth: () => fakeAuth,
    accountData,
    docQuota,
    clientIP: () => "127.0.0.1",
    readBody,
    now: nowFn,
  });
  tools = createConnectorTools({
    db,
    docQuota,
    accountData,
    aiCredits,
    feedback,
    oauth,
    now: nowFn,
  });
  mcpApi = createMcpAndOpenApi({
    baseURL: baseUrl,
    oauth,
    tools,
    readBody,
  });

  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    try { db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function mintTokenForUser(uid, scope = "fitness:read fitness:write feedback:write") {
    const rawToken = "lra_" + crypto.randomBytes(24).toString("base64url");
    const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
    db.prepare(
      "INSERT INTO oauth_tokens (token_hash, grant_id, client_id, uid, scope, expires_at, revoked_at, owner_proof_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)"
    ).run(tokenHash, "gr_" + uid + "_" + crypto.randomBytes(4).toString("hex"), "cl_test", uid, scope, currentNowMs + 86400 * 1000 * 365, new Date(currentNowMs).toISOString());
    return rawToken;
  }

  function mintShadowToken(scope = "fitness:read fitness:write feedback:write") {
    const uid = "sh_" + crypto.randomBytes(6).toString("hex");
    const user = { id: uid, username: uid, isShadow: true, emailVerified: false, consentVersion: CONSENT_VERSION };
    users.set(uid, user);
    return { uid, user, token: mintTokenForUser(uid, scope) };
  }

  return {
    base: baseUrl,
    dir,
    db,
    tools,
    setNow: isoOrMs => {
      currentNowMs = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
    },
    mintShadowToken,
    mintTokenForUser,
  };
}

async function mcpToolCall(base, token, name, args = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  return { status: res.status, body: await res.json() };
}

async function restCall(base, token, method, apiPath, payload = undefined) {
  const url = new URL(apiPath, base);
  const headers = { Authorization: `Bearer ${token}` };
  let body;
  if (method === "GET" && payload) {
    for (const [k, v] of Object.entries(payload)) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
  } else if (method !== "GET") {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(payload ?? {});
  }
  const res = await fetch(url, { method, headers, body });
  return { status: res.status, body: await res.json() };
}

async function startRealServer(t, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lr-tz-real-"));
  const dataDir = path.join(dir, "data");
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      DATA_DIR: dataDir,
      AUTH_BASE_URL: base,
      AUTH_SECRET: "timezone-real-server-test-secret-at-least-32-chars",
      COOKIE_SECURE: "0",
      TRUST_PROXY: "0",
      MAIL_MODE: "file",
      OPENROUTER_API_KEY: "",
      GEMINI_API_KEY: "",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", d => { stderr += d; });
  t.after(async () => {
    if (child.exitCode === null) {
      const done = new Promise(r => child.once("exit", r));
      child.kill("SIGTERM");
      await done;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server startup timeout:\n${stderr}`)), 10000);
    child.stdout.once("data", () => { clearTimeout(timer); resolve(); });
    child.once("exit", code => { clearTimeout(timer); reject(new Error(`Server exited ${code}:\n${stderr}`)); });
  });
  return { dir, dataDir, base, port };
}

class CookieJar {
  constructor() { this.map = new Map(); }
  ingest(res) {
    const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    for (const raw of setCookies) {
      const first = raw.split(";")[0];
      const eq = first.indexOf("=");
      if (eq <= 0) continue;
      const k = first.slice(0, eq).trim();
      const v = first.slice(eq + 1).trim();
      if (!v || /max-age=0/i.test(raw)) this.map.delete(k);
      else this.map.set(k, v);
    }
  }
  header() {
    return [...this.map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

test("lib/timezone strict IANA validation & deterministic calendar date formatting across all 5 boundaries", () => {
  assert.equal(validateTimezone("America/New_York"), "America/New_York");
  assert.equal(validateTimezone("america/los_angeles"), "America/Los_Angeles");
  assert.equal(validateTimezone("Europe/Brussels"), "Europe/Brussels");
  assert.equal(validateTimezone("Asia/Shanghai"), "Asia/Shanghai");
  assert.equal(validateTimezone("UTC"), "UTC");
  assert.equal(validateTimezone("Etc/GMT+8"), "Etc/GMT+8");

  // 1. 20:30 America/New_York (next UTC day 2026-12-30T01:30:00Z)
  assert.equal(formatDateInTimezone("America/New_York", new Date("2026-12-30T01:30:00.000Z")), "2026-12-29");
  assert.equal(formatTimeInTimezone("America/New_York", new Date("2026-12-30T01:30:00.000Z")), "20:30");

  // 2. 21:30 America/Los_Angeles (next UTC day 2026-12-30T05:30:00Z)
  assert.equal(formatDateInTimezone("America/Los_Angeles", new Date("2026-12-30T05:30:00.000Z")), "2026-12-29");
  assert.equal(formatTimeInTimezone("America/Los_Angeles", new Date("2026-12-30T05:30:00.000Z")), "21:30");

  // 3. 00:30 Europe/Brussels & 07:30 Asia/Shanghai (previous UTC day 2026-12-29T23:30:00Z)
  assert.equal(formatDateInTimezone("Europe/Brussels", new Date("2026-12-29T23:30:00.000Z")), "2026-12-30");
  assert.equal(formatTimeInTimezone("Europe/Brussels", new Date("2026-12-29T23:30:00.000Z")), "00:30");
  assert.equal(formatDateInTimezone("Asia/Shanghai", new Date("2026-12-29T23:30:00.000Z")), "2026-12-30");
  assert.equal(formatTimeInTimezone("Asia/Shanghai", new Date("2026-12-29T23:30:00.000Z")), "07:30");

  // 4. New Year rollover: 2026-12-31 21:00 America/Los_Angeles (2027-01-01T05:00:00Z)
  assert.equal(formatDateInTimezone("America/Los_Angeles", new Date("2027-01-01T05:00:00.000Z")), "2026-12-31");
  assert.equal(formatTimeInTimezone("America/Los_Angeles", new Date("2027-01-01T05:00:00.000Z")), "21:00");

  // 5. Strict invalid timezone rejection
  const invalidZones = [
    "",
    "   ",
    "Mars/Olympus",
    "Invalid/Zone",
    "PST99",
    "+08:00",
    "+0800",
    "-05:00",
    "__proto__",
    "constructor",
    "prototype",
    "America/__proto__",
    "America/New_York\n",
    "America/New_York\x00",
    "A".repeat(65),
    null,
    undefined,
    123,
    {},
    [],
  ];
  for (const bad of invalidZones) {
    assert.throws(
      () => validateTimezone(bad),
      err => err && err.status === 400 && err.code === "invalid_timezone",
      `Expected 400 invalid_timezone for ${JSON.stringify(bad)}`
    );
    assert.equal(tryValidateTimezone(bad), null);
  }
});

test("MCP & OpenAPI REST resolve local 'today' across all 7 tools at 20:30 America/New_York, 21:30 America/Los_Angeles, 00:30 Europe/Brussels, and New Year rollover", async t => {
  const h = await startInjectableHarness(t, "2026-12-30T01:30:00.000Z");

  // --- Scenario 1: 20:30 America/New_York (2026-12-30T01:30:00.000Z -> 2026-12-29) ---
  const nyMcp = h.mintShadowToken();
  const nyRest = h.mintShadowToken();

  const nyPlanMcp = await mcpToolCall(h.base, nyMcp.token, "apply_plan_adjustment", {
    sex: "m", age: 30, heightCm: 178, weight: 75, weightUnit: "kg", goal: "cut", scheduleMode: "flexible", timezone: "America/New_York",
  });
  assert.equal(nyPlanMcp.body.result.isError, false);
  assert.equal(nyPlanMcp.body.result.structuredContent.date, "2026-12-29");
  assert.equal(nyPlanMcp.body.result.structuredContent.logged_for, "2026-12-29");
  assert.equal(nyPlanMcp.body.result.structuredContent.timezone, "America/New_York");
  assert.equal(nyPlanMcp.body.result.structuredContent.timezone_source, "request");
  assert.equal(nyPlanMcp.body.result.structuredContent.timezone_hint, undefined);
  assert.match(nyPlanMcp.body.result.content[0].text, /2026-12-29 \(America\/New_York\)/);

  const nyCiMcp = await mcpToolCall(h.base, nyMcp.token, "log_checkin", { weight: 74.8, steps: 9100 });
  assert.equal(nyCiMcp.body.result.structuredContent.date, "2026-12-29");
  assert.equal(nyCiMcp.body.result.structuredContent.logged_for, "2026-12-29");
  assert.equal(nyCiMcp.body.result.structuredContent.timezone, "America/New_York");
  assert.equal(nyCiMcp.body.result.structuredContent.timezone_source, "profile");
  assert.match(nyCiMcp.body.result.content[0].text, /Logged for 2026-12-29 \(America\/New_York\)/);

  const nyMealRest = await restCall(h.base, nyRest.token, "POST", "/api/connector/v1/meals", {
    slot: "dinner", name: "Chicken Rice Bowl", kcal: 640, proteinG: 48, timezone: "America/New_York",
  });
  assert.equal(nyMealRest.status, 200);
  assert.equal(nyMealRest.body.date, "2026-12-29");
  assert.equal(nyMealRest.body.logged_for, "2026-12-29");
  assert.equal(nyMealRest.body.timezone, "America/New_York");
  assert.equal(nyMealRest.body.timezone_source, "request");

  const nyProgRest = await restCall(h.base, nyRest.token, "GET", "/api/connector/v1/progress", { days: 14 });
  assert.equal(nyProgRest.status, 200);
  assert.equal(nyProgRest.body.endDate, "2026-12-29");
  assert.equal(nyProgRest.body.as_of_date, "2026-12-29");
  assert.equal(nyProgRest.body.timezone, "America/New_York");
  assert.equal(nyProgRest.body.timezone_source, "profile");

  // --- Scenario 2: 21:30 America/Los_Angeles (2026-12-30T05:30:00.000Z -> 2026-12-29) ---
  h.setNow("2026-12-30T05:30:00.000Z");
  const la = h.mintShadowToken();

  // Initialize profile with America/Los_Angeles & seed two prior weigh-ins (Dec 27 & Dec 28)
  const laPlan = await restCall(h.base, la.token, "POST", "/api/connector/v1/plan/adjust", {
    sex: "m", age: 29, heightCm: 176, weight: 75, weightUnit: "kg", goal: "cut", scheduleMode: "flexible", timezone: "America/Los_Angeles",
  });
  assert.equal(laPlan.status, 200);
  assert.equal(laPlan.body.date, "2026-12-29");
  assert.equal(laPlan.body.profile.timezone, "America/Los_Angeles");

  await restCall(h.base, la.token, "POST", "/api/connector/v1/checkin", { weight: 75.4, date: "2026-12-27" });
  await restCall(h.base, la.token, "POST", "/api/connector/v1/checkin", { weight: 75.1, date: "2026-12-28" });

  // Now omit date & timezone on every call — MUST resolve to 2026-12-29 from saved profile timezone!
  const laCi = await mcpToolCall(h.base, la.token, "log_checkin", { weight: 74.8, steps: 9500 });
  assert.equal(laCi.body.result.structuredContent.date, "2026-12-29");
  assert.equal(laCi.body.result.structuredContent.logged_for, "2026-12-29");
  assert.equal(laCi.body.result.structuredContent.timezone, "America/Los_Angeles");
  assert.equal(laCi.body.result.structuredContent.timezone_source, "profile");
  assert.equal(laCi.body.result.structuredContent.avg7dSamples, 3);
  assert.equal(laCi.body.result.structuredContent.avg7dKg, 75.1);

  const laDinner = await mcpToolCall(h.base, la.token, "log_meal_macros", {
    slot: "dinner", name: "Salmon & Rice", kcal: 700, proteinG: 50,
  });
  assert.equal(laDinner.body.result.structuredContent.date, "2026-12-29");
  assert.equal(laDinner.body.result.structuredContent.logged_for, "2026-12-29");
  assert.equal(laDinner.body.result.structuredContent.timezone, "America/Los_Angeles");
  assert.equal(laDinner.body.result.structuredContent.dailyTotals.kcal, 700);
  assert.ok(laDinner.body.result.structuredContent.remaining.kcal > 0);
  // Check local meal time stored in SQLite is 21:30, NOT 05:30 UTC!
  const laDayDoc = JSON.parse(h.db.prepare("SELECT data FROM docs WHERE path = ?").get(`data/users/${la.uid}/app/days/2026-12-29`).data);
  assert.equal(laDayDoc.meals[0].time, "21:30");

  const laWorkout = await mcpToolCall(h.base, la.token, "log_workout_sets", {
    sessionKey: "push",
    exercises: [{ name: "平板杠铃卧推", sets: [{ weight: 80, reps: 6 }, { weight: 80, reps: 6 }] }],
  });
  assert.equal(laWorkout.body.result.structuredContent.date, "2026-12-29");
  assert.equal(laWorkout.body.result.structuredContent.logged_for, "2026-12-29");
  assert.equal(laWorkout.body.result.structuredContent.timezone, "America/Los_Angeles");

  const laToday = await mcpToolCall(h.base, la.token, "get_today_workout", {});
  assert.equal(laToday.body.result.structuredContent.date, "2026-12-29");
  assert.equal(laToday.body.result.structuredContent.as_of_date, "2026-12-29");
  assert.equal(laToday.body.result.structuredContent.timezone, "America/Los_Angeles");
  assert.equal(laToday.body.result.structuredContent.alreadyLogged, true);

  const laProg = await mcpToolCall(h.base, la.token, "get_progress_summary", { days: 14 });
  assert.equal(laProg.body.result.structuredContent.endDate, "2026-12-29");
  assert.equal(laProg.body.result.structuredContent.startDate, "2026-12-16");
  assert.equal(laProg.body.result.structuredContent.timezone, "America/Los_Angeles");
  assert.equal(laProg.body.result.structuredContent.training.workoutDays, 1);

  const laReview = await mcpToolCall(h.base, la.token, "get_14d_review_context", {});
  assert.equal(laReview.body.result.structuredContent.endDate, "2026-12-29");
  assert.equal(laReview.body.result.structuredContent.startDate, "2026-12-16");
  assert.equal(laReview.body.result.structuredContent.timezone, "America/Los_Angeles");
  assert.ok(laReview.body.result.structuredContent.dailyRecords.some(d => d.date === "2026-12-29" && d.workout !== null));
  assert.equal(h.db.prepare("SELECT data FROM docs WHERE path = ?").get(`data/users/${la.uid}/app/days/2026-12-30`), undefined, "must NOT write onto next UTC day 2026-12-30");

  // --- Scenario 3: 00:30 Europe/Brussels (2026-12-29T23:30:00.000Z -> 2026-12-30, never rejected as future!) ---
  h.setNow("2026-12-29T23:30:00.000Z");
  const be = h.mintShadowToken();

  const beCiMcp = await mcpToolCall(h.base, be.token, "log_checkin", { weight: 71.2, timezone: "Europe/Brussels" });
  assert.equal(beCiMcp.body.result.isError, false);
  assert.equal(beCiMcp.body.result.structuredContent.date, "2026-12-30");
  assert.equal(beCiMcp.body.result.structuredContent.logged_for, "2026-12-30");
  assert.equal(beCiMcp.body.result.structuredContent.timezone, "Europe/Brussels");
  assert.equal(beCiMcp.body.result.structuredContent.timezone_source, "request");

  // Explicit 2026-12-30 (ahead of UTC 2026-12-29) must also succeed!
  const beMealRest = await restCall(h.base, be.token, "POST", "/api/connector/v1/meals", {
    slot: "breakfast", name: "Early Oats", kcal: 420, proteinG: 30, date: "2026-12-30",
  });
  assert.equal(beMealRest.status, 200);
  assert.equal(beMealRest.body.date, "2026-12-30");
  assert.equal(beMealRest.body.timezone, "Europe/Brussels");
  assert.equal(beMealRest.body.timezone_source, "explicit_date");

  const beTodayRest = await restCall(h.base, be.token, "GET", "/api/connector/v1/workout/today");
  assert.equal(beTodayRest.status, 200);
  assert.equal(beTodayRest.body.date, "2026-12-30");
  assert.equal(beTodayRest.body.timezone, "Europe/Brussels");

  // Asia/Shanghai at 23:30Z (07:30 local) also resolves to 2026-12-30
  const sh = h.mintShadowToken();
  const shCi = await restCall(h.base, sh.token, "POST", "/api/connector/v1/checkin", { weight: 68.5, timezone: "Asia/Shanghai" });
  assert.equal(shCi.status, 200);
  assert.equal(shCi.body.date, "2026-12-30");
  assert.equal(shCi.body.timezone, "Asia/Shanghai");

  // --- Scenario 4: New Year rollover 2026-12-31 21:00 America/Los_Angeles (2027-01-01T05:00:00.000Z -> 2026-12-31) ---
  h.setNow("2027-01-01T05:00:00.000Z");
  const nyE = h.mintShadowToken();
  const nyeChecks = [
    await mcpToolCall(h.base, nyE.token, "apply_plan_adjustment", { timezone: "America/Los_Angeles", goal: "cut" }),
    await mcpToolCall(h.base, nyE.token, "log_checkin", { weight: 74.0 }),
    await mcpToolCall(h.base, nyE.token, "log_meal_macros", { slot: "dinner", name: "NYE Steak", kcal: 820, proteinG: 65 }),
    await mcpToolCall(h.base, nyE.token, "log_workout_sets", { exercises: [{ name: "深蹲", sets: [{ weight: 100, reps: 5 }] }] }),
    await mcpToolCall(h.base, nyE.token, "get_today_workout", {}),
    await mcpToolCall(h.base, nyE.token, "get_progress_summary", { days: 14 }),
    await mcpToolCall(h.base, nyE.token, "get_14d_review_context", {}),
  ];
  for (const res of nyeChecks) {
    assert.equal(res.body.result.isError, false);
    const sc = res.body.result.structuredContent;
    assert.equal(sc.date, "2026-12-31", `Expected 2026-12-31 on NYE rollover, got ${sc.date}`);
    assert.equal(sc.timezone, "America/Los_Angeles");
    if (sc.endDate) assert.equal(sc.endDate, "2026-12-31");
  }
  const nyeRestReview = await restCall(h.base, nyE.token, "GET", "/api/connector/v1/review-context");
  assert.equal(nyeRestReview.status, 200);
  assert.equal(nyeRestReview.body.endDate, "2026-12-31");
  assert.equal(nyeRestReview.body.startDate, "2026-12-18");
});

test("Invalid timezone fails closed (400 invalid_timezone on REST, isError=true on MCP, zero DB writes) & UTC fallback hint lifecycle", async t => {
  const h = await startInjectableHarness(t, "2026-12-30T05:30:00.000Z");
  const u = h.mintShadowToken();

  // 1. Brand-new shadow account with NO timezone and NO date -> UTC fallback + hint
  const fbCheckin = await mcpToolCall(h.base, u.token, "log_checkin", { weight: 73.0 });
  assert.equal(fbCheckin.body.result.isError, false);
  const fbSc = fbCheckin.body.result.structuredContent;
  assert.equal(fbSc.date, "2026-12-30");
  assert.equal(fbSc.timezone, "UTC");
  assert.equal(fbSc.timezone_source, "utc_fallback");
  assert.ok(typeof fbSc.timezone_hint === "string" && fbSc.timezone_hint.includes("America/Los_Angeles"));
  assert.ok(fbCheckin.body.result.content[0].text.includes(fbSc.timezone_hint));

  // 2. Invalid timezones fail closed on REST & MCP even when valid date is also provided (zero DB writes!)
  const badZones = ["Mars/Olympus", "+08:00", "+0800", "__proto__", "constructor", "", "America/New_York\n", "A".repeat(65)];
  const docsBefore = h.db.prepare("SELECT COUNT(*) AS n FROM docs WHERE uid = ?").get(u.uid).n;
  for (const bad of badZones) {
    const rPost = await restCall(h.base, u.token, "POST", "/api/connector/v1/checkin", { weight: 72.5, date: "2026-12-29", timezone: bad });
    assert.equal(rPost.status, 400, `POST checkin must reject timezone=${JSON.stringify(bad)} with 400`);
    assert.equal(rPost.body.error, "invalid_timezone");

    const rGet = await restCall(h.base, u.token, "GET", "/api/connector/v1/workout/today", { date: "2026-12-29", timezone: bad });
    assert.equal(rGet.status, 400, `GET workout/today must reject timezone=${JSON.stringify(bad)} with 400`);
    assert.equal(rGet.body.error, "invalid_timezone");

    const mCall = await mcpToolCall(h.base, u.token, "log_meal_macros", {
      slot: "lunch", name: "Bowl", kcal: 500, proteinG: 40, date: "2026-12-29", timezone: bad,
    });
    assert.equal(mCall.status, 200);
    assert.equal(mCall.body.result.isError, true, `MCP must return isError=true for timezone=${JSON.stringify(bad)}`);
    assert.equal(mCall.body.result.structuredContent.error, "invalid_timezone");
  }
  const docsAfter = h.db.prepare("SELECT COUNT(*) AS n FROM docs WHERE uid = ?").get(u.uid).n;
  assert.equal(docsAfter, docsBefore, "Rejected timezone calls must perform zero DB writes");

  // 3. Explicit UTC on a write tool saves timezone so subsequent call omits fallback hint!
  const uUtc = h.mintShadowToken();
  const cUtc1 = await mcpToolCall(h.base, uUtc.token, "log_checkin", { weight: 72.5, timezone: "UTC" });
  assert.equal(cUtc1.body.result.structuredContent.timezone, "UTC");
  assert.equal(cUtc1.body.result.structuredContent.timezone_source, "request");
  assert.equal(cUtc1.body.result.structuredContent.timezone_hint, undefined);

  const cUtc2 = await mcpToolCall(h.base, uUtc.token, "get_today_workout", {});
  assert.equal(cUtc2.body.result.structuredContent.timezone, "UTC");
  assert.equal(cUtc2.body.result.structuredContent.timezone_source, "profile");
  assert.equal(cUtc2.body.result.structuredContent.timezone_hint, undefined);

  // 4. Shadow account persistence without initializing app/profile early
  const uShadow = h.mintShadowToken();
  const s1 = await mcpToolCall(h.base, uShadow.token, "log_checkin", { weight: 76.0, timezone: "America/Los_Angeles" });
  assert.equal(s1.body.result.structuredContent.date, "2026-12-29");
  assert.equal(s1.body.result.structuredContent.profileInitialized, false, "saving timezone must not prematurely mark profileInitialized=true");

  const s2 = await mcpToolCall(h.base, uShadow.token, "log_meal_macros", { slot: "dinner", name: "Steak", kcal: 650, proteinG: 52 });
  assert.equal(s2.body.result.structuredContent.date, "2026-12-29");
  assert.equal(s2.body.result.structuredContent.timezone, "America/Los_Angeles");
  assert.equal(s2.body.result.structuredContent.timezone_source, "profile");
  assert.equal(s2.body.result.structuredContent.timezone_hint, undefined);
  assert.equal(s2.body.result.structuredContent.profileInitialized, false);

  // Once apply_plan_adjustment initializes the profile, it inherits saved timezone!
  const sInit = await mcpToolCall(h.base, uShadow.token, "apply_plan_adjustment", { goal: "cut" });
  assert.equal(sInit.body.result.structuredContent.initialized, true);
  assert.equal(sInit.body.result.structuredContent.date, "2026-12-29");
  assert.equal(sInit.body.result.structuredContent.profile.timezone, "America/Los_Angeles");
});

test("CLI bin/leanritual.js and unpacked public/downloads/leanritual-cli.tgz validate --timezone locally (<500ms, 0 HTTP) and auto-detect local timezone", async t => {
  // Build tarball only if not already built by `npm run build`
  const tgzPath = path.join(ROOT, "public/downloads/leanritual-cli.tgz");
  if (!fs.existsSync(tgzPath)) {
    const buildRes = spawnSync(process.execPath, ["build.js"], { cwd: ROOT, encoding: "utf8" });
    assert.equal(buildRes.status, 0, buildRes.stderr);
  }

  const unpackDir = fs.mkdtempSync(path.join(os.tmpdir(), "lr-cli-tz-unpack-"));
  t.after(() => fs.rmSync(unpackDir, { recursive: true, force: true }));
  const untar = spawnSync("tar", ["-xzf", path.join(ROOT, "public/downloads/leanritual-cli.tgz"), "-C", unpackDir], { encoding: "utf8" });
  assert.equal(untar.status, 0, untar.stderr);

  const bins = [
    path.join(ROOT, "bin/leanritual.js"),
    path.join(unpackDir, "package/bin/leanritual.js"),
  ];

  // Trap server to guarantee ZERO network calls on invalid --timezone
  let trapHits = 0;
  const trap = http.createServer((req, res) => {
    trapHits++;
    res.writeHead(500);
    res.end("unexpected");
  });
  await new Promise(resolve => trap.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => trap.close(resolve)));
  const trapBase = `http://127.0.0.1:${trap.address().port}`;

  const badCliCases = [
    ["checkin", "74", "--timezone", "Mars/Olympus"],
    ["meal", "--slot", "dinner", "--name", "Steak", "--kcal", "600", "--protein", "50", "--timezone", "+08:00"],
    ["today", "--timezone", "__proto__"],
    ["log", "Bench", "80x5", "--timezone", ""],
    ["progress", "--timezone", "A".repeat(65)],
    ["today", "--timezone"],
    ["log", "--json", '{"timezone":"Mars/Olympus","exercises":[{"name":"Bench","sets":[{"weight":80,"reps":5}]}]}'],
    ["log", "--json", '{"date":"","exercises":[{"name":"Bench","sets":[{"weight":80,"reps":5}]}]}'],
    ["log", "--json", '{"date":123,"exercises":[{"name":"Bench","sets":[{"weight":80,"reps":5}]}]}'],
    ["log", "--json", '{"date":false,"exercises":[{"name":"Bench","sets":[{"weight":80,"reps":5}]}]}'],
  ];

  for (const bin of bins) {
    for (const args of badCliCases) {
      const t0 = Date.now();
      const res = spawnSync(process.execPath, [bin, ...args], {
        env: { PATH: process.env.PATH, HOME: unpackDir, LEANRITUAL_TOKEN: "dummy", LEANRITUAL_BASE_URL: trapBase },
        encoding: "utf8",
        timeout: 3000,
      });
      const elapsed = Date.now() - t0;
      assert.equal(res.status, 1, `Expected exit 1 for ${bin} ${args.join(" ")} (stderr=${res.stderr})`);
      assert.ok(elapsed < 500, `Expected local fast-fail (<500ms) for ${args.join(" ")}, got ${elapsed}ms`);
    }
    // Fix 8: Explicit invalid LEANRITUAL_TIMEZONE env var MUST fail closed locally with exit 1 & 0 HTTP requests!
    for (const args of [
      ["checkin", "74"],
      ["today"],
      ["log", "--json", '{"date":null,"exercises":[{"name":"Bench","sets":[{"weight":80,"reps":5}]}]}'],
    ]) {
      const resEnv = spawnSync(process.execPath, [bin, ...args], {
        env: {
          PATH: process.env.PATH,
          HOME: unpackDir,
          LEANRITUAL_TOKEN: "dummy",
          LEANRITUAL_BASE_URL: trapBase,
          LEANRITUAL_TIMEZONE: "Mars/Olympus",
        },
        encoding: "utf8",
        timeout: 3000,
      });
      assert.equal(resEnv.status, 1, `Expected exit 1 for invalid LEANRITUAL_TIMEZONE on ${args.join(" ")}`);
      assert.match(resEnv.stderr, /LEANRITUAL_TIMEZONE/);
    }
  }
  assert.equal(trapHits, 0, "Invalid --timezone / LEANRITUAL_TIMEZONE / date must make zero network requests");

  // Live CLI against injectable-clock server at 2026-12-30T05:30:00.000Z (21:30 America/Los_Angeles -> 2026-12-29)
  // Note: must use async spawn (not spawnSync) so the in-process HTTP server's event loop stays responsive!
  const runCliAsync = (bin, args, env) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { child.kill("SIGTERM"); reject(new Error(`CLI timed out: ${args.join(" ")}`)); }, 5000);
    child.stdout.on("data", d => { stdout += d; });
    child.stderr.on("data", d => { stderr += d; });
    child.on("error", err => { clearTimeout(timer); reject(err); });
    child.on("close", code => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
  });

  const h = await startInjectableHarness(t, "2026-12-30T05:30:00.000Z");
  const u = h.mintShadowToken();

  for (const bin of bins) {
    // Explicit --timezone America/Los_Angeles
    const rCi = await runCliAsync(bin, ["checkin", "74.5", "--timezone", "America/Los_Angeles", "--json"], {
      PATH: process.env.PATH, HOME: unpackDir, LEANRITUAL_TOKEN: u.token, LEANRITUAL_BASE_URL: h.base,
    });
    assert.equal(rCi.status, 0, rCi.stderr);
    const ciJson = JSON.parse(rCi.stdout);
    assert.equal(ciJson.date, "2026-12-29");
    assert.equal(ciJson.timezone, "America/Los_Angeles");

    // Omitted --date and --timezone -> auto-detected from LEANRITUAL_TIMEZONE
    const uAuto = h.mintShadowToken();
    const envAuto = {
      PATH: process.env.PATH,
      HOME: unpackDir,
      LEANRITUAL_TOKEN: uAuto.token,
      LEANRITUAL_BASE_URL: h.base,
      LEANRITUAL_TIMEZONE: "America/Los_Angeles",
    };
    const rMeal = await runCliAsync(bin, ["meal", "--slot", "dinner", "--name", "Chicken", "--kcal", "550", "--protein", "45", "--json"], envAuto);
    assert.equal(rMeal.status, 0, rMeal.stderr);
    assert.equal(JSON.parse(rMeal.stdout).date, "2026-12-29");
    assert.equal(JSON.parse(rMeal.stdout).timezone, "America/Los_Angeles");

    const rToday = await runCliAsync(bin, ["today", "--json"], envAuto);
    assert.equal(rToday.status, 0, rToday.stderr);
    assert.equal(JSON.parse(rToday.stdout).date, "2026-12-29");

    const rLog = await runCliAsync(bin, ["log", "Bench Press", "80x6", "--json"], envAuto);
    assert.equal(rLog.status, 0, rLog.stderr);
    assert.equal(JSON.parse(rLog.stdout).date, "2026-12-29");

    const rProg = await runCliAsync(bin, ["progress", "--days", "14", "--json"], envAuto);
    assert.equal(rProg.status, 0, rProg.stderr);
    assert.equal(JSON.parse(rProg.stdout).endDate, "2026-12-29");

    // Fix 8: log --json with date:null attaches local OS/env timezone (logging onto 2026-12-29, NOT 2026-12-30 UTC!)
    const uNullDate = h.mintShadowToken();
    const rNullDate = await runCliAsync(
      bin,
      ["log", "--json", '{"date":null,"exercises":[{"name":"Bench Press","sets":[{"weight":80,"reps":5}]}]}', "--json"],
      {
        PATH: process.env.PATH,
        HOME: unpackDir,
        LEANRITUAL_TOKEN: uNullDate.token,
        LEANRITUAL_BASE_URL: h.base,
        TZ: "America/Los_Angeles",
      }
    );
    assert.equal(rNullDate.status, 0, rNullDate.stderr);
    const nullDateJson = JSON.parse(rNullDate.stdout);
    assert.equal(nullDateJson.date, "2026-12-29");
    assert.equal(nullDateJson.timezone, "America/Los_Angeles");
  }
});

test("Real server.js E2E: /openapi.json timezone schema, /api/doc profile timezone validation/preservation, /oauth/authorize browser timezone capture, and shadow merge/claim preservation", { timeout: 45000 }, async t => {
  const srv = await startRealServer(t);

  // 1. OpenAPI 3.1 exposes timezone parameter & date/timezone response fields on all 7 date-sensitive endpoints
  const oapi = await (await fetch(`${srv.base}/openapi.json`)).json();
  for (const [p, m] of [
    ["/api/connector/v1/checkin", "post"],
    ["/api/connector/v1/meals", "post"],
    ["/api/connector/v1/workout/today", "get"],
    ["/api/connector/v1/workout/sets", "post"],
    ["/api/connector/v1/progress", "get"],
    ["/api/connector/v1/review-context", "get"],
    ["/api/connector/v1/plan/adjust", "post"],
  ]) {
    const op = oapi.paths[p][m];
    if (m === "get") {
      assert.ok(op.parameters.some(param => param.name === "timezone"), `GET ${p} must declare timezone query param`);
    } else {
      assert.ok(op.requestBody.content["application/json"].schema.properties.timezone, `POST ${p} must declare timezone body param`);
    }
    const respProps = op.responses["200"].content["application/json"].schema.properties;
    assert.ok(respProps.date && respProps.timezone && respProps.timezone_source, `${m.toUpperCase()} ${p} response schema must document date/timezone/timezone_source`);
  }

  // 2. Register an email user & test /api/doc profile timezone validation + preservation
  async function signUp(email, password) {
    const jar = new CookieJar();
    const res = await fetch(`${srv.base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srv.base },
      body: JSON.stringify({
        email,
        password,
        name: "TZ User",
        callbackURL: "/?verified=1",
        consentTerms: true,
        consentSensitiveCrossBorder: true,
        agreedConsentVersion: CONSENT_VERSION,
      }),
    });
    assert.equal(res.status, 200);
    jar.ingest(res);
    const me = await (await fetch(`${srv.base}/api/me`, { headers: { Cookie: jar.header() } })).json();
    return { jar, me };
  }

  const userA = await signUp("tz-user-a@example.com", "TzUserPass1234!");
  const profUrl = `${srv.base}/api/doc?path=${encodeURIComponent(`data/users/${userA.me.id}/app/app/profile`)}`;

  // Invalid timezone in PUT /api/doc rejected with 400 invalid_timezone
  const badPut = await fetch(profUrl, {
    method: "PUT",
    headers: { Cookie: userA.jar.header(), "X-Bojin": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ data: { sex: "m", age: 30, height: 175, weight: 72, timezone: "Mars/Olympus" } }),
  });
  assert.equal(badPut.status, 400);
  assert.equal((await badPut.json()).error, "invalid_timezone");

  // Valid timezone in PUT /api/doc preserved and normalized
  const goodPut = await fetch(profUrl, {
    method: "PUT",
    headers: { Cookie: userA.jar.header(), "X-Bojin": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ data: { sex: "m", age: 30, height: 175, weight: 72, timezone: "america/los_angeles" } }),
  });
  assert.equal(goodPut.status, 200);
  const gotProf = await (await fetch(profUrl, { headers: { Cookie: userA.jar.header() } })).json();
  assert.equal(gotProf.data.timezone, "America/Los_Angeles");

  // Subsequent PUT omitting timezone preserves saved timezone from user_timezones (never stripped!)
  const keepPut = await fetch(profUrl, {
    method: "PUT",
    headers: { Cookie: userA.jar.header(), "X-Bojin": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ data: { sex: "m", age: 31, height: 175, weight: 72 } }),
  });
  assert.equal(keepPut.status, 200);
  const gotProf2 = await (await fetch(profUrl, { headers: { Cookie: userA.jar.header() } })).json();
  assert.equal(gotProf2.data.timezone, "America/Los_Angeles");

  // 3. OAuth authorize POST captures timezone on 1-tap shadow account & preserves on merge into target account!
  async function oauthAuthorizeWithTz({ timezone, existingJar = null, action = "shadow" }) {
    const redirectUri = "https://claude.ai/api/mcp/auth_callback";
    const reg = await (await fetch(`${srv.base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "TZ Test Client", redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
    })).json();
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const jar = existingJar || new CookieJar();
    const getRes = await fetch(
      `${srv.base}/oauth/authorize?client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=fitness:read+fitness:write&state=tz1&code_challenge=${challenge}&code_challenge_method=S256&lang=en`,
      { headers: jar.header() ? { Cookie: jar.header() } : {} }
    );
    assert.equal(getRes.status, 200);
    jar.ingest(getRes);
    const html = await getRes.text();
    assert.ok(html.includes('name="timezone"'), "/oauth/authorize must include hidden timezone field");
    assert.ok(html.includes('/site/oauthtz.js'), "/oauth/authorize must load external /site/oauthtz.js");
    const csrf = html.match(/name="csrf_token"\s+value="([^"]+)"/)[1];
    const postRes = await fetch(`${srv.base}/oauth/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: jar.header(), Origin: srv.base },
      body: new URLSearchParams({
        csrf_token: csrf,
        client_id: reg.client_id,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "fitness:read fitness:write",
        state: "tz1",
        code_challenge: challenge,
        code_challenge_method: "S256",
        lang: "en",
        timezone: timezone || "",
        action,
      }).toString(),
    });
    assert.equal(postRes.status, 302);
    jar.ingest(postRes);
    const code = new URL(postRes.headers.get("location")).searchParams.get("code");
    const tok = await (await fetch(`${srv.base}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: reg.client_id,
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    })).json();
    return { jar, tok, reg };
  }

  // 3a. 1-Tap Shadow captures Europe/Brussels from OAuth form -> immediate tool call uses Europe/Brussels!
  const shadow1 = await oauthAuthorizeWithTz({ timezone: "Europe/Brussels", action: "shadow" });
  const shToday = await restCall(srv.base, shadow1.tok.access_token, "GET", "/api/connector/v1/workout/today");
  assert.equal(shToday.status, 200);
  assert.equal(shToday.body.timezone, "Europe/Brussels");
  assert.equal(shToday.body.timezone_source, "profile");
  assert.equal(shToday.body.timezone_hint, undefined);

  // Merge shadow1 (Europe/Brussels) into brand-new target userB (no timezone) -> userB inherits Europe/Brussels!
  const userB = await signUp("tz-user-b@example.com", "TzUserPass1234!");
  const mergeB = await fetch(`${srv.base}/api/account/merge-shadow`, {
    method: "POST",
    headers: { Cookie: shadow1.jar.header(), "X-Bojin": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ identifier: "tz-user-b@example.com", password: "TzUserPass1234!" }),
  });
  assert.equal(mergeB.status, 200);
  const afterMergeB = await restCall(srv.base, shadow1.tok.access_token, "GET", "/api/connector/v1/workout/today");
  assert.equal(afterMergeB.status, 200);
  assert.equal(afterMergeB.body.timezone, "Europe/Brussels");
  assert.equal(afterMergeB.body.timezone_source, "profile");

  // 3b. Merge shadow2 (Asia/Shanghai) into userA (already America/Los_Angeles) -> userA keeps America/Los_Angeles!
  const shadow2 = await oauthAuthorizeWithTz({ timezone: "Asia/Shanghai", action: "shadow" });
  const mergeA = await fetch(`${srv.base}/api/account/merge-shadow`, {
    method: "POST",
    headers: { Cookie: shadow2.jar.header(), "X-Bojin": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ identifier: "tz-user-a@example.com", password: "TzUserPass1234!" }),
  });
  assert.equal(mergeA.status, 200);
  const afterMergeA = await restCall(srv.base, shadow2.tok.access_token, "GET", "/api/connector/v1/workout/today");
  assert.equal(afterMergeA.status, 200);
  assert.equal(afterMergeA.body.timezone, "America/Los_Angeles");
  assert.equal(afterMergeA.body.timezone_source, "profile");

  // 4. Playwright check: /oauth/authorize auto-fills hidden timezone input with zero CSP/console errors
  const pw = loadPlaywright();
  if (!pw) {
    assert.notEqual(process.env.REQUIRE_PLAYWRIGHT, "1", "Playwright required when REQUIRE_PLAYWRIGHT=1");
    return;
  }
  const browser = await pw.chromium.launch({ executablePath: pw.executablePath, headless: true });
  t.after(() => browser.close());
  const ctx = await browser.newContext({ timezoneId: "America/Los_Angeles", viewport: { width: 390, height: 844 } });
  t.after(() => ctx.close());
  const page = await ctx.newPage();
  const errors = [];
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", e => errors.push(e.message));
  const redirectUri = "http://127.0.0.1:49998/cb";
  const reg = await (await fetch(`${srv.base}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Browser TZ Test", redirect_uris: [redirectUri] }),
  })).json();
  const challenge = crypto.createHash("sha256").update(crypto.randomBytes(32).toString("base64url")).digest("base64url");
  await page.goto(
    `${srv.base}/oauth/authorize?client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=fitness:read+fitness:write&state=pw1&code_challenge=${challenge}&code_challenge_method=S256&lang=en`,
    { waitUntil: "networkidle" }
  );
  const filledTz = await page.locator('input[name="timezone"]').first().inputValue();
  assert.equal(filledTz, "America/Los_Angeles", "oauthtz.js must auto-fill hidden timezone input under strict CSP");
  assert.deepEqual(errors, [], "Zero CSP/console/page errors on /oauth/authorize");
});

test("Round 1 fixes: read-only scope never mutates timezone, atomic quota rollback, future-date bounds & historical detectStalledLifts ceiling", async t => {
  // --- Fix 1: Read-only tools & REST GET never mutate saved timezone ---
  const h = await startInjectableHarness(t, "2026-12-30T05:30:00.000Z");
  const rw = h.mintShadowToken("fitness:read fitness:write");
  const initPlan = await restCall(h.base, rw.token, "POST", "/api/connector/v1/plan/adjust", {
    sex: "m", age: 30, heightCm: 178, weight: 75, weightUnit: "kg", goal: "cut", timezone: "Europe/Brussels",
  });
  assert.equal(initPlan.status, 200);
  assert.equal(initPlan.body.profile.timezone, "Europe/Brussels");

  const readOnlyTok = h.mintTokenForUser(rw.uid, "fitness:read");

  // Call ALL 3 read endpoints via both MCP and REST GET with timezone=America/Los_Angeles
  for (const [toolName, restPath] of [
    ["get_today_workout", "/api/connector/v1/workout/today"],
    ["get_progress_summary", "/api/connector/v1/progress"],
    ["get_14d_review_context", "/api/connector/v1/review-context"],
  ]) {
    const mRes = await mcpToolCall(h.base, readOnlyTok, toolName, { timezone: "America/Los_Angeles" });
    assert.equal(mRes.body.result.isError, false);
    assert.equal(mRes.body.result.structuredContent.timezone, "America/Los_Angeles");
    assert.equal(mRes.body.result.structuredContent.timezone_source, "request");
    assert.equal(mRes.body.result.structuredContent.date, "2026-12-29");
    if (toolName === "get_14d_review_context") {
      assert.equal(mRes.body.result.structuredContent.profile.timezone, "Europe/Brussels", "saved profile timezone must stay Europe/Brussels");
    }

    const rRes = await restCall(h.base, readOnlyTok, "GET", restPath, { timezone: "America/Los_Angeles" });
    assert.equal(rRes.status, 200);
    assert.equal(rRes.body.timezone, "America/Los_Angeles");
    assert.equal(rRes.body.timezone_source, "request");
    assert.equal(rRes.body.date, "2026-12-29");
  }

  // Verify BOTH SQLite stores (user_timezones & docs profile) remain Europe/Brussels!
  const tzRow = h.db.prepare("SELECT timezone FROM user_timezones WHERE uid = ?").get(rw.uid);
  const profDoc = JSON.parse(h.db.prepare("SELECT data FROM docs WHERE path = ?").get(`data/users/${rw.uid}/app/app/profile`).data);
  assert.equal(tzRow.timezone, "Europe/Brussels", "user_timezones must NOT be mutated by read-only calls");
  assert.equal(profDoc.timezone, "Europe/Brussels", "profile.timezone must NOT be mutated by read-only calls");

  // Verify OpenAPI / MCP differentiate read vs write timezone descriptions
  const oapi = await (await fetch(`${h.base}/openapi.json`)).json();
  const readDesc = oapi.paths["/api/connector/v1/workout/today"].get.parameters.find(p => p.name === "timezone").description;
  const writeDesc = oapi.paths["/api/connector/v1/checkin"].post.requestBody.content["application/json"].schema.properties.timezone.description;
  assert.match(readDesc, /without modifying saved account preferences/i);
  assert.match(writeDesc, /saves it to your profile/i);

  // --- Fix 5: Atomic rollback on 413 doc_quota (DOC_USER_COUNT=1 and near-byte-limit profile) ---
  const hCount = await startInjectableHarness(t, "2026-12-30T05:30:00.000Z", {
    docQuotaOpts: { userCount: 1, userBytes: 50 * 1024 * 1024, writePerMin: 240 },
  });
  const uCount = hCount.mintShadowToken();
  const initCount = await restCall(hCount.base, uCount.token, "POST", "/api/connector/v1/plan/adjust", {
    goal: "cut", timezone: "UTC",
  });
  assert.equal(initCount.status, 200);
  // 2nd doc (day checkin) exceeds DOC_USER_COUNT=1 -> 413 doc_quota; BOTH user_timezones and profile.timezone MUST stay UTC!
  const failCount = await restCall(hCount.base, uCount.token, "POST", "/api/connector/v1/checkin", {
    weight: 74.0, timezone: "America/Los_Angeles",
  });
  assert.equal(failCount.status, 413);
  assert.equal(failCount.body.error, "doc_quota");
  assert.equal(hCount.db.prepare("SELECT timezone FROM user_timezones WHERE uid = ?").get(uCount.uid).timezone, "UTC");
  assert.equal(JSON.parse(hCount.db.prepare("SELECT data FROM docs WHERE path = ?").get(`data/users/${uCount.uid}/app/app/profile`).data).timezone, "UTC");

  // Near-byte-limit profile: growing "UTC" -> "America/Los_Angeles" (+16 bytes) trips 413 doc_quota -> atomic rollback!
  const probeProfile = JSON.parse(hCount.db.prepare("SELECT data FROM docs WHERE path = ?").get(`data/users/${uCount.uid}/app/app/profile`).data);
  const exactBytes = Buffer.byteLength(JSON.stringify(probeProfile));
  const hBytes = await startInjectableHarness(t, "2026-12-30T05:30:00.000Z", {
    docQuotaOpts: { userCount: 100, userBytes: exactBytes + 5, writePerMin: 240 },
  });
  const uBytes = hBytes.mintShadowToken();
  const initBytes = await restCall(hBytes.base, uBytes.token, "POST", "/api/connector/v1/plan/adjust", {
    goal: "cut", timezone: "UTC",
  });
  assert.equal(initBytes.status, 200);
  const failBytes = await restCall(hBytes.base, uBytes.token, "POST", "/api/connector/v1/checkin", {
    weight: 74.0, timezone: "America/Los_Angeles",
  });
  assert.equal(failBytes.status, 413);
  assert.equal(failBytes.body.error, "doc_quota");
  assert.equal(hBytes.db.prepare("SELECT timezone FROM user_timezones WHERE uid = ?").get(uBytes.uid).timezone, "UTC");
  assert.equal(JSON.parse(hBytes.db.prepare("SELECT data FROM docs WHERE path = ?").get(`data/users/${uBytes.uid}/app/app/profile`).data).timezone, "UTC");

  // --- Fix 7: Future-date upper bounds & historical detectStalledLifts ceiling ---
  h.setNow("2027-01-01T05:00:00.000Z"); // 2026-12-31 21:00 America/Los_Angeles
  const uBound = h.mintShadowToken();
  await restCall(h.base, uBound.token, "POST", "/api/connector/v1/plan/adjust", { goal: "cut", timezone: "America/Los_Angeles" });

  // All 4 writes + 2 historical read tools MUST reject 2027-01-01 at 2026-12-31 21:00 LA!
  for (const [method, ep, body] of [
    ["POST", "/api/connector/v1/checkin", { weight: 74, date: "2027-01-01" }],
    ["POST", "/api/connector/v1/meals", { slot: "dinner", name: "Steak", kcal: 600, proteinG: 50, date: "2027-01-01" }],
    ["POST", "/api/connector/v1/workout/sets", { date: "2027-01-01", exercises: [{ name: "Bench", sets: [{ weight: 80, reps: 5 }] }] }],
    ["POST", "/api/connector/v1/plan/adjust", { goal: "maintain", date: "2027-01-01" }],
    ["GET", "/api/connector/v1/progress", { endDate: "2027-01-01" }],
    ["GET", "/api/connector/v1/review-context", { endDate: "2027-01-01" }],
  ]) {
    const r = await restCall(h.base, uBound.token, method, ep, body);
    assert.equal(r.status, 400, `${method} ${ep} must reject future date 2027-01-01`);
    assert.equal(r.body.error, "future_date_not_allowed");
  }
  const mFuture = await mcpToolCall(h.base, uBound.token, "log_checkin", { weight: 74, date: "2027-01-01" });
  assert.equal(mFuture.body.result.isError, true);
  assert.equal(mFuture.body.result.structuredContent.error, "future_date_not_allowed");

  // get_today_workout allows up to +14 days preview (2027-01-14) and rejects +15 days (2027-01-15)
  assert.equal((await restCall(h.base, uBound.token, "GET", "/api/connector/v1/workout/today", { date: "2027-01-14" })).status, 200);
  const farPreview = await restCall(h.base, uBound.token, "GET", "/api/connector/v1/workout/today", { date: "2027-01-15" });
  assert.equal(farPreview.status, 400);
  assert.equal(farPreview.body.error, "future_date_not_allowed");

  // utc_fallback caps at Pacific/Kiritimati (UTC+14): at 2026-12-29T23:30:00Z, 2026-12-30 is allowed, 2026-12-31 is rejected!
  h.setNow("2026-12-29T23:30:00.000Z");
  const uFallback = h.mintShadowToken();
  assert.equal((await restCall(h.base, uFallback.token, "POST", "/api/connector/v1/checkin", { weight: 73, date: "2026-12-30" })).status, 200);
  const fbTooFar = await restCall(h.base, uFallback.token, "POST", "/api/connector/v1/checkin", { weight: 73, date: "2026-12-31" });
  assert.equal(fbTooFar.status, 400);
  assert.equal(fbTooFar.body.error, "future_date_not_allowed");

  // detectStalledLifts ceiling: 2 workouts through Dec 27 + 3rd on Dec 28 must NOT flag a stall when endDate=2026-12-27!
  const uStall = h.mintShadowToken();
  for (const dt of ["2026-12-26", "2026-12-27", "2026-12-28"]) {
    const wr = await restCall(h.base, uStall.token, "POST", "/api/connector/v1/workout/sets", {
      date: dt,
      exercises: [{ name: "Barbell Bench Press", sets: [{ weight: 80, reps: 5 }] }],
    });
    assert.equal(wr.status, 200);
  }
  const prog27 = await restCall(h.base, uStall.token, "GET", "/api/connector/v1/progress", { endDate: "2026-12-27" });
  const rev27 = await restCall(h.base, uStall.token, "GET", "/api/connector/v1/review-context", { endDate: "2026-12-27" });
  assert.deepEqual(prog27.body.training.stalledLifts, [], "Dec 28 session must NOT leak into Dec 27 summary stall detection");
  assert.deepEqual(rev27.body.summary.training.stalledLifts, [], "Dec 28 session must NOT leak into Dec 27 review stall detection");

  const prog28 = await restCall(h.base, uStall.token, "GET", "/api/connector/v1/progress", { endDate: "2026-12-28" });
  assert.equal(prog28.body.training.stalledLifts.length, 1, "Dec 28 summary should detect the 3-session stall");
});

test("Round 1 fixes (real server.js + Playwright): shadow merge preserves table-only target timezone, first-time Setup preserves stored timezone, and /r/<token> handoff viewer never mutates timezone", { timeout: 60000 }, async t => {
  const srv = await startRealServer(t);

  async function signUp(email, password) {
    const jar = new CookieJar();
    const res = await fetch(`${srv.base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srv.base },
      body: JSON.stringify({
        email,
        password,
        name: "R1 User",
        callbackURL: "/?verified=1",
        consentTerms: true,
        consentSensitiveCrossBorder: true,
        agreedConsentVersion: CONSENT_VERSION,
      }),
    });
    assert.equal(res.status, 200);
    jar.ingest(res);
    const me = await (await fetch(`${srv.base}/api/me`, { headers: { Cookie: jar.header() } })).json();
    return { jar, me };
  }

  async function oauthFlow({ timezone = "", existingJar = null, action = "shadow" }) {
    const redirectUri = "https://claude.ai/api/mcp/auth_callback";
    const reg = await (await fetch(`${srv.base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "R1 Client", redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
    })).json();
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const jar = existingJar || new CookieJar();
    const getRes = await fetch(
      `${srv.base}/oauth/authorize?client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=fitness:read+fitness:write&state=r1&code_challenge=${challenge}&code_challenge_method=S256&lang=en`,
      { headers: jar.header() ? { Cookie: jar.header() } : {} }
    );
    assert.equal(getRes.status, 200);
    jar.ingest(getRes);
    const html = await getRes.text();
    const csrf = html.match(/name="csrf_token"\s+value="([^"]+)"/)[1];
    const postRes = await fetch(`${srv.base}/oauth/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: jar.header(), Origin: srv.base },
      body: new URLSearchParams({
        csrf_token: csrf,
        client_id: reg.client_id,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "fitness:read fitness:write",
        state: "r1",
        code_challenge: challenge,
        code_challenge_method: "S256",
        lang: "en",
        timezone,
        action,
      }).toString(),
    });
    assert.equal(postRes.status, 302);
    jar.ingest(postRes);
    const code = new URL(postRes.headers.get("location")).searchParams.get("code");
    const tok = await (await fetch(`${srv.base}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: reg.client_id,
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    })).json();
    return { jar, tok };
  }

  // --- Fix 3A: Target user with America/Los_Angeles ONLY in user_timezones (no profile doc) merges shadow with Europe/Brussels profile ---
  const targetUser = await signUp("r1-target-la@example.com", "R1TargetPass123!");
  const targetOAuth = await oauthFlow({ timezone: "America/Los_Angeles", existingJar: targetUser.jar, action: "approve" });
  const targetMe = await (await fetch(`${srv.base}/api/me`, { headers: { Cookie: targetUser.jar.header() } })).json();
  assert.equal(targetMe.timezone, "America/Los_Angeles", "/api/me must expose table-only stored timezone");

  // Shadow has an initialized profile with Europe/Brussels
  const shadowBrussels = await oauthFlow({ timezone: "Europe/Brussels", action: "shadow" });
  const shInit = await restCall(srv.base, shadowBrussels.tok.access_token, "POST", "/api/connector/v1/plan/adjust", {
    sex: "m", age: 28, heightCm: 175, weight: 74, goal: "cut", timezone: "Europe/Brussels",
  });
  assert.equal(shInit.status, 200);

  // Merge shadow into targetUser -> BOTH user_timezones AND merged profile.timezone MUST stay America/Los_Angeles!
  const mergeRes = await fetch(`${srv.base}/api/account/merge-shadow`, {
    method: "POST",
    headers: { Cookie: shadowBrussels.jar.header(), "X-Bojin": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ identifier: "r1-target-la@example.com", password: "R1TargetPass123!" }),
  });
  assert.equal(mergeRes.status, 200);

  const afterMergeToday = await restCall(srv.base, targetOAuth.tok.access_token, "GET", "/api/connector/v1/workout/today");
  assert.equal(afterMergeToday.status, 200);
  assert.equal(afterMergeToday.body.timezone, "America/Los_Angeles");
  const mergedProf = await (await fetch(`${srv.base}/api/doc?path=${encodeURIComponent(`data/users/${targetUser.me.id}/app/app/profile`)}`, {
    headers: { Cookie: targetUser.jar.header() },
  })).json();
  assert.equal(mergedProf.data.timezone, "America/Los_Angeles", "merged profile.timezone must preserve target account's America/Los_Angeles");

  // --- Fix 4 (HTTP + Playwright): /r/<token> receipt viewer must NEVER mutate utc_fallback shadow account timezone ---
  const utcShadow = await oauthFlow({ timezone: "", action: "shadow" });
  // Initialize profile WITHOUT timezone so shadow stays utc_fallback
  const utcInit = await restCall(srv.base, utcShadow.tok.access_token, "POST", "/api/connector/v1/plan/adjust", {
    sex: "m", age: 30, heightCm: 176, weight: 73, goal: "cut",
  });
  assert.equal(utcInit.status, 200);
  assert.equal(utcInit.body.timezone_source, "utc_fallback");
  const receiptUrl = utcInit.body.receiptUrl;
  assert.ok(receiptUrl.startsWith(`${srv.base}/r/`));

  // Direct HTTP handoff session attempting PUT /api/doc to set timezone -> 403 handoff_session_restricted!
  const utcInit2 = await restCall(srv.base, utcShadow.tok.access_token, "POST", "/api/connector/v1/checkin", { weight: 73.1 });
  const hJar = new CookieJar();
  const rHop = await fetch(utcInit2.body.receiptUrl, { redirect: "manual" });
  assert.equal(rHop.status, 303);
  hJar.ingest(rHop);
  const hMe = await (await fetch(`${srv.base}/api/me`, { headers: { Cookie: hJar.header() } })).json();
  assert.equal(hMe.isHandoff, true);
  assert.equal(hMe.timezone, null);

  const hProfPath = encodeURIComponent(`data/users/${hMe.id}/app/app/profile`);
  const hPutTz = await fetch(`${srv.base}/api/doc?path=${hProfPath}`, {
    method: "PUT",
    headers: { Cookie: hJar.header(), "X-Bojin": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ data: { sex: "m", age: 30, height: 176, weight: 73, timezone: "America/Los_Angeles" } }),
  });
  assert.equal(hPutTz.status, 403);
  assert.equal((await hPutTz.json()).error, "handoff_session_restricted");

  const hPatchTz = await fetch(`${srv.base}/api/doc?path=${hProfPath}`, {
    method: "PATCH",
    headers: { Cookie: hJar.header(), "X-Bojin": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ data: { timezone: "America/Los_Angeles" } }),
  });
  assert.equal(hPatchTz.status, 403);
  assert.equal((await hPatchTz.json()).error, "handoff_session_restricted");

  // Playwright checks for Fix 3B (first-time Setup preserves stored Europe/Brussels) & Fix 4 (/r/<token> viewer keeps utc_fallback)
  const pw = loadPlaywright();
  if (!pw) {
    assert.notEqual(process.env.REQUIRE_PLAYWRIGHT, "1", "Playwright required when REQUIRE_PLAYWRIGHT=1");
    return;
  }
  const browser = await pw.chromium.launch({ executablePath: pw.executablePath, headless: true });
  t.after(() => browser.close());

  // Fix 4 browser check: open receiptUrl in America/Los_Angeles Chromium -> shadow stays utc_fallback!
  const ctxHandoff = await browser.newContext({ timezoneId: "America/Los_Angeles", viewport: { width: 390, height: 844 } });
  t.after(() => ctxHandoff.close());
  const pageHandoff = await ctxHandoff.newPage();
  await pageHandoff.goto(receiptUrl, { waitUntil: "networkidle" });
  await pageHandoff.waitForSelector("#shadow-claim-banner", { timeout: 10000 });
  await pageHandoff.waitForTimeout(500);
  const afterView = await restCall(srv.base, utcShadow.tok.access_token, "GET", "/api/connector/v1/workout/today");
  assert.equal(afterView.status, 200);
  assert.equal(afterView.body.timezone, "UTC");
  assert.equal(afterView.body.timezone_source, "utc_fallback", "opening /r/<token> in America/Los_Angeles browser must NOT mutate shadow timezone");
  assert.ok(afterView.body.timezone_hint);

  // Fix 3B browser check: registered user with Europe/Brussels in user_timezones (no profile doc) completes Setup in America/Los_Angeles browser -> keeps Europe/Brussels!
  const setupUser = await signUp("r1-setup-be@example.com", "R1SetupPass123!");
  await oauthFlow({ timezone: "Europe/Brussels", existingJar: setupUser.jar, action: "approve" });
  const ctxSetup = await browser.newContext({ timezoneId: "America/Los_Angeles", viewport: { width: 390, height: 844 }, locale: "en-US" });
  t.after(() => ctxSetup.close());
  const cookieList = [...setupUser.jar.map.entries()].map(([name, value]) => ({ name, value, url: srv.base }));
  await ctxSetup.addCookies(cookieList);
  const pageSetup = await ctxSetup.newPage();
  await pageSetup.goto(`${srv.base}/?lang=en`, { waitUntil: "networkidle" });
  await pageSetup.waitForSelector("#f-age", { timeout: 10000 });
  await pageSetup.fill("#f-age", "30");
  await pageSetup.fill("#f-height", "178");
  await pageSetup.fill("#f-weight", "75");
  await pageSetup.click('#setup button[type="submit"]');
  await pageSetup.waitForSelector("#tabs:not([hidden])", { timeout: 10000 });

  const savedSetupProf = await (await fetch(`${srv.base}/api/doc?path=${encodeURIComponent(`data/users/${setupUser.me.id}/app/app/profile`)}`, {
    headers: { Cookie: setupUser.jar.header() },
  })).json();
  assert.equal(savedSetupProf.data.timezone, "Europe/Brussels", "first-time Setup must preserve stored Europe/Brussels instead of overwriting with browser America/Los_Angeles");
  const savedSetupMe = await (await fetch(`${srv.base}/api/me`, { headers: { Cookie: setupUser.jar.header() } })).json();
  assert.equal(savedSetupMe.timezone, "Europe/Brussels");
});

test("Round 2 fixes (real server.js + Playwright + tight quota): handoff /oauth/authorize & DELETE profile blocked, Setup preserves concurrent connector timezone, OAuth quota atomic, and wording polish", { timeout: 60000 }, async t => {
  const srv = await startRealServer(t);

  async function signUp(email, password) {
    const jar = new CookieJar();
    const res = await fetch(`${srv.base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srv.base },
      body: JSON.stringify({
        email,
        password,
        name: "R2 User",
        callbackURL: "/?verified=1",
        consentTerms: true,
        consentSensitiveCrossBorder: true,
        agreedConsentVersion: CONSENT_VERSION,
      }),
    });
    assert.equal(res.status, 200);
    jar.ingest(res);
    const me = await (await fetch(`${srv.base}/api/me`, { headers: { Cookie: jar.header() } })).json();
    return { jar, me };
  }

  async function registerClient(name = "R2 Client") {
    const redirectUri = "https://claude.ai/api/mcp/auth_callback";
    const reg = await (await fetch(`${srv.base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: name, redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
    })).json();
    return { reg, redirectUri };
  }

  async function oauthFlow({ timezone = "", existingJar = null, action = "shadow" }) {
    const { reg, redirectUri } = await registerClient("R2 Flow");
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const jar = existingJar || new CookieJar();
    const getRes = await fetch(
      `${srv.base}/oauth/authorize?client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=fitness:read+fitness:write&state=r2&code_challenge=${challenge}&code_challenge_method=S256&lang=en`,
      { headers: jar.header() ? { Cookie: jar.header() } : {} }
    );
    assert.equal(getRes.status, 200);
    jar.ingest(getRes);
    const html = await getRes.text();
    const csrf = html.match(/name="csrf_token"\s+value="([^"]+)"/)[1];
    const postRes = await fetch(`${srv.base}/oauth/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: jar.header(), Origin: srv.base },
      body: new URLSearchParams({
        csrf_token: csrf,
        client_id: reg.client_id,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "fitness:read fitness:write",
        state: "r2",
        code_challenge: challenge,
        code_challenge_method: "S256",
        lang: "en",
        timezone,
        action,
      }).toString(),
    });
    assert.equal(postRes.status, 302);
    jar.ingest(postRes);
    const code = new URL(postRes.headers.get("location")).searchParams.get("code");
    const tok = await (await fetch(`${srv.base}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: reg.client_id,
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    })).json();
    return { jar, tok };
  }

  // --- Item 1: Handoff session blocked on /oauth/authorize (GET unauthenticated, POST approve/shadow 403) AND DELETE /api/doc profile (403) ---
  const utcShadow = await oauthFlow({ timezone: "", action: "shadow" });
  const initRes = await restCall(srv.base, utcShadow.tok.access_token, "POST", "/api/connector/v1/plan/adjust", {
    sex: "m", age: 30, heightCm: 176, weight: 74, goal: "cut",
  });
  assert.equal(initRes.status, 200);
  assert.equal(initRes.body.timezone_source, "utc_fallback");
  assert.match(initRes.body.timezone_hint, /read query.*override/i, "UTC fallback hint must clarify read override vs write save");
  assert.match(initRes.body.timezone_hint, /write tool.*save/i, "UTC fallback hint must clarify write tool saves timezone");

  const hJar = new CookieJar();
  const hop = await fetch(initRes.body.receiptUrl, { redirect: "manual" });
  assert.equal(hop.status, 303);
  hJar.ingest(hop);
  const hMe = await (await fetch(`${srv.base}/api/me`, { headers: { Cookie: hJar.header() } })).json();
  assert.equal(hMe.isHandoff, true);

  // 1A: GET /oauth/authorize with handoff cookie must treat as unauthenticated (no action="approve" button)
  const { reg, redirectUri } = await registerClient("R2 Handoff Check");
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const getAuth = await fetch(
    `${srv.base}/oauth/authorize?client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=fitness:read+fitness:write&state=h1&code_challenge=${challenge}&code_challenge_method=S256&lang=en`,
    { headers: { Cookie: hJar.header() } }
  );
  assert.equal(getAuth.status, 200);
  hJar.ingest(getAuth);
  const authHtml = await getAuth.text();
  assert.ok(!authHtml.includes('value="approve"'), "GET /oauth/authorize with handoff cookie must NOT offer existing-session approve button");
  const csrf = authHtml.match(/name="csrf_token"\s+value="([^"]+)"/)[1];

  // POST /oauth/authorize with action=approve under handoff cookie -> 403, zero timezone mutation, zero auth code
  for (const blockedAction of ["approve", "shadow"]) {
    const postBlocked = await fetch(`${srv.base}/oauth/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: hJar.header(), Origin: srv.base },
      body: new URLSearchParams({
        csrf_token: csrf,
        client_id: reg.client_id,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "fitness:read fitness:write",
        state: "h1",
        code_challenge: challenge,
        code_challenge_method: "S256",
        lang: "en",
        timezone: "America/Los_Angeles",
        action: blockedAction,
      }).toString(),
    });
    assert.equal(postBlocked.status, 403, `POST /oauth/authorize action=${blockedAction} must return 403 for handoff session`);
    assert.equal(postBlocked.headers.get("location"), null, `action=${blockedAction} must not redirect or issue auth code`);
  }

  // Verify shadow account is still untouched utc_fallback
  const stillUtc = await restCall(srv.base, utcShadow.tok.access_token, "GET", "/api/connector/v1/workout/today");
  assert.equal(stillUtc.body.timezone, "UTC");
  assert.equal(stillUtc.body.timezone_source, "utc_fallback");

  // 1B: DELETE /api/doc on profile under handoff cookie -> 403 handoff_session_restricted, profile intact
  const hProfPath = encodeURIComponent(`data/users/${hMe.id}/app/app/profile`);
  const delProf = await fetch(`${srv.base}/api/doc?path=${hProfPath}`, {
    method: "DELETE",
    headers: { Cookie: hJar.header(), "X-Bojin": "1" },
  });
  assert.equal(delProf.status, 403);
  assert.equal((await delProf.json()).error, "handoff_session_restricted");
  const profAfterDel = await (await fetch(`${srv.base}/api/doc?path=${hProfPath}`, {
    headers: { Cookie: hJar.header() },
  })).json();
  assert.equal(profAfterDel.exists, true, "profile doc must remain intact after blocked handoff DELETE");

  // --- Item 5: /openapi.json and MCP tools/list wording polish + scanner invariants ---
  const openApi = await (await fetch(`${srv.base}/openapi.json`)).json();
  assert.match(openApi.paths["/api/connector/v1/checkin"].post.requestBody.content["application/json"].schema.properties.date.description, /UTC\+14/);
  assert.match(openApi.paths["/api/connector/v1/progress"].get.parameters.find(p => p.name === "endDate").description, /UTC\+14/);
  assert.match(openApi.paths["/api/connector/v1/workout/today"].get.parameters.find(p => p.name === "date").description, /\+14 days.*UTC\+14/i);
  const openApiStr = JSON.stringify(openApi);
  for (const forbidden of ["npx ", "npm install", "uvx ", "pip install", "claude mcp add", "leanritual mcp", "stdio"]) {
    assert.ok(!openApiStr.toLowerCase().includes(forbidden), `/openapi.json must not contain forbidden token ${forbidden}`);
  }

  // --- Item 4A: OAuth optional timezone capture enforces DOC_USER_BYTES atomically (no desync) ---
  const tightSrv = await startRealServer(t, { DOC_USER_BYTES: "20" });
  const tightJar = new CookieJar();
  const tightSignUp = await fetch(`${tightSrv.base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: tightSrv.base },
    body: JSON.stringify({
      email: "r2-tight-oauth@example.com",
      password: "R2TightPass123!",
      name: "Tight User",
      callbackURL: "/?verified=1",
      consentTerms: true,
      consentSensitiveCrossBorder: true,
      agreedConsentVersion: CONSENT_VERSION,
    }),
  });
  assert.equal(tightSignUp.status, 200);
  tightJar.ingest(tightSignUp);
  const tightMe = await (await fetch(`${tightSrv.base}/api/me`, { headers: { Cookie: tightJar.header() } })).json();
  const tightProfPath = encodeURIComponent(`data/users/${tightMe.id}/app/app/profile`);
  const putSmall = await fetch(`${tightSrv.base}/api/doc?path=${tightProfPath}`, {
    method: "PUT",
    headers: { Cookie: tightJar.header(), "X-Bojin": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ data: { weight: 71 } }), // 13 bytes <= 20
  });
  assert.equal(putSmall.status, 200);

  // Run OAuth approve with timezone=America/Los_Angeles (would grow profile to 46 bytes > 20)
  const tightReg = await (await fetch(`${tightSrv.base}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Tight OAuth", redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
  })).json();
  const tVer = crypto.randomBytes(32).toString("base64url");
  const tChal = crypto.createHash("sha256").update(tVer).digest("base64url");
  const tGet = await fetch(
    `${tightSrv.base}/oauth/authorize?client_id=${encodeURIComponent(tightReg.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=fitness:read+fitness:write&state=tq&code_challenge=${tChal}&code_challenge_method=S256&lang=en`,
    { headers: { Cookie: tightJar.header() } }
  );
  assert.equal(tGet.status, 200);
  tightJar.ingest(tGet);
  const tCsrf = (await tGet.text()).match(/name="csrf_token"\s+value="([^"]+)"/)[1];
  const tPost = await fetch(`${tightSrv.base}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: tightJar.header(), Origin: tightSrv.base },
    body: new URLSearchParams({
      csrf_token: tCsrf,
      client_id: tightReg.client_id,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "fitness:read fitness:write",
      state: "tq",
      code_challenge: tChal,
      code_challenge_method: "S256",
      lang: "en",
      timezone: "America/Los_Angeles",
      action: "approve",
    }).toString(),
  });
  assert.equal(tPost.status, 302, "OAuth consent must still succeed when optional timezone capture hits doc_quota");
  const tightProfAfter = await (await fetch(`${tightSrv.base}/api/doc?path=${tightProfPath}`, {
    headers: { Cookie: tightJar.header() },
  })).json();
  assert.equal(tightProfAfter.data.timezone, undefined, "profile must not exceed DOC_USER_BYTES");
  const tightMeAfter = await (await fetch(`${tightSrv.base}/api/me`, { headers: { Cookie: tightJar.header() } })).json();
  assert.equal(tightMeAfter.timezone, null, "user_timezones must stay empty (no desync) when profile write exceeds DOC_USER_BYTES");

  // --- Item 2 (Playwright Chromium): First-time Setup never overwrites a newer connector-saved timezone ---
  const pw = loadPlaywright();
  if (!pw) {
    assert.notEqual(process.env.REQUIRE_PLAYWRIGHT, "1", "Playwright required when REQUIRE_PLAYWRIGHT=1");
    return;
  }
  const browser = await pw.chromium.launch({ executablePath: pw.executablePath, headless: true });
  t.after(() => browser.close());

  async function runSetupRaceScenario({ email, initialOAuthTz, midSetupConnectorTz, expectedFinalTz }) {
    const u = await signUp(email, "R2SetupPass123!");
    const oa = await oauthFlow({ timezone: initialOAuthTz, existingJar: u.jar, action: "approve" });
    const ctx = await browser.newContext({ timezoneId: "America/Los_Angeles", viewport: { width: 390, height: 844 }, locale: "en-US" });
    t.after(() => ctx.close());
    await ctx.addCookies([...u.jar.map.entries()].map(([name, value]) => ({ name, value, url: srv.base })));
    const page = await ctx.newPage();
    await page.goto(`${srv.base}/?lang=en`, { waitUntil: "networkidle" });
    await page.waitForSelector("#f-age", { timeout: 10000 });

    if (midSetupConnectorTz) {
      const ci = await restCall(srv.base, oa.tok.access_token, "POST", "/api/connector/v1/checkin", {
        weight: 74.2,
        timezone: midSetupConnectorTz,
      });
      assert.equal(ci.status, 200);
      assert.equal(ci.body.timezone, midSetupConnectorTz);
    }

    await page.fill("#f-age", "31");
    await page.fill("#f-height", "178");
    await page.fill("#f-weight", "74");
    await page.click('#setup button[type="submit"]');
    await page.waitForSelector("#tabs:not([hidden])", { timeout: 10000 });

    const prof = await (await fetch(`${srv.base}/api/doc?path=${encodeURIComponent(`data/users/${u.me.id}/app/app/profile`)}`, {
      headers: { Cookie: u.jar.header() },
    })).json();
    const meAfter = await (await fetch(`${srv.base}/api/me`, { headers: { Cookie: u.jar.header() } })).json();
    assert.equal(prof.data.timezone, expectedFinalTz, `${email}: profile.timezone expected ${expectedFinalTz}`);
    assert.equal(meAfter.timezone, expectedFinalTz, `${email}: /api/me timezone expected ${expectedFinalTz}`);
  }

  // Case 2A: Brussels cached on Setup open -> Connector switches to Asia/Tokyo -> Setup submit keeps Asia/Tokyo
  await runSetupRaceScenario({
    email: "r2-race-brussels-tokyo@example.com",
    initialOAuthTz: "Europe/Brussels",
    midSetupConnectorTz: "Asia/Tokyo",
    expectedFinalTz: "Asia/Tokyo",
  });

  // Case 2B: Empty cached on Setup open in Los Angeles browser -> Connector saves Asia/Tokyo -> Setup submit keeps Asia/Tokyo
  await runSetupRaceScenario({
    email: "r2-race-empty-tokyo@example.com",
    initialOAuthTz: "",
    midSetupConnectorTz: "Asia/Tokyo",
    expectedFinalTz: "Asia/Tokyo",
  });

  // Case 2C: Empty cached on Setup open in Los Angeles browser -> No connector write -> Setup submit initializes America/Los_Angeles
  await runSetupRaceScenario({
    email: "r2-default-la@example.com",
    initialOAuthTz: "",
    midSetupConnectorTz: "",
    expectedFinalTz: "America/Los_Angeles",
  });
});
