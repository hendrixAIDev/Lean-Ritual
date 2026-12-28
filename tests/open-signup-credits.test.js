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
const { createAiCredits } = require("../lib/ai-credits");
const { CONSENT_VERSION } = require("../lib/auth");

const ROOT = path.join(__dirname, "..");
const AXE_PATH = path.join(ROOT, "tests/fixtures/axe-core/axe.min.js");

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
      const mod = require(spec);
      const execPath = mod.chromium.executablePath();
      if (execPath && fs.existsSync(execPath)) return { chromium: mod.chromium, executablePath: execPath };
    } catch {}
  }
  return null;
}

async function assertAxeClean(context, page, axeSource, label) {
  const cdp = await context.newCDPSession(page);
  try {
    await cdp.send("Runtime.evaluate", { expression: axeSource, awaitPromise: false });
    const res = await cdp.send("Runtime.evaluate", {
      expression: `window.axe.run(document, {
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] },
        rules: { 'target-size': { enabled: true } }
      }).then(r => JSON.stringify(r.violations))`,
      awaitPromise: true,
      returnByValue: true,
    });
    assert.deepEqual(JSON.parse(res.result.value), [], `Axe violations on ${label}`);
  } finally {
    await cdp.detach();
  }
}

async function assertNoHorizontalOverflow(page, label) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.equal(overflow, 0, `${label} horizontal overflow: ${overflow}px`);
}

function makeMockIdToken(claims) {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    iss: "https://accounts.google.com",
    aud: "mock-google-client-id",
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...claims,
  })).toString("base64url");
  return `${header}.${payload}.mock-sig`;
}

function createMockGoogleOAuthServer() {
  const codes = new Map();
  let nextProfile = {
    sub: "google-sub-default",
    email: "google-default@gmail.com",
    email_verified: true,
    name: "Google User",
  };
  let seenAuthRequests = [];

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/auth" && req.method === "GET") {
      const state = u.searchParams.get("state");
      const redirectUri = u.searchParams.get("redirect_uri");
      const codeChallenge = u.searchParams.get("code_challenge");
      const codeChallengeMethod = u.searchParams.get("code_challenge_method");
      seenAuthRequests.push({ state, redirectUri, codeChallenge, codeChallengeMethod });
      const code = "g_code_" + crypto.randomBytes(8).toString("hex");
      codes.set(code, { profile: { ...nextProfile }, codeChallenge, codeChallengeMethod, redirectUri });
      const dest = new URL(redirectUri);
      dest.searchParams.set("code", code);
      dest.searchParams.set("state", state || "");
      res.writeHead(302, { Location: dest.toString() });
      res.end();
      return;
    }
    if (u.pathname === "/token" && req.method === "POST") {
      let raw = "";
      req.on("data", c => { raw += c; });
      req.on("end", () => {
        const params = new URLSearchParams(raw);
        const code = params.get("code");
        const verifier = params.get("code_verifier");
        const entry = codes.get(code);
        if (!entry) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }
        codes.delete(code);
        // Verify PKCE S256 challenge matches verifier
        if (entry.codeChallenge && entry.codeChallengeMethod === "S256") {
          const expected = crypto.createHash("sha256").update(verifier || "").digest("base64url");
          if (expected !== entry.codeChallenge) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_grant", error_description: "PKCE mismatch" }));
            return;
          }
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          access_token: "mock-access-" + crypto.randomBytes(6).toString("hex"),
          token_type: "Bearer",
          expires_in: 3600,
          scope: "openid email profile",
          id_token: makeMockIdToken(entry.profile),
        }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return {
    server,
    setNextProfile(p) { nextProfile = { ...p }; },
    getSeenAuthRequests() { return seenAuthRequests; },
    async start() {
      await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
      return `http://127.0.0.1:${server.address().port}`;
    },
    async close() {
      await new Promise(resolve => server.close(resolve));
    },
  };
}

function createMockAiUpstream() {
  let mode = "ok"; // ok | fail503 | invalid_json | truncated | custom
  let customFn = null;
  let calls = 0;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", c => { raw += c; });
    req.on("end", () => {
      calls++;
      let body = {};
      try { body = JSON.parse(raw); } catch {}
      if (mode === "custom" && customFn) {
        return customFn(req, res, body, calls);
      }
      if (mode === "fail503") {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: 503, status: "UNAVAILABLE", message: "Upstream unavailable" } }));
        return;
      }
      if (mode === "invalid_json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          choices: [{ message: { content: "Sorry, I cannot output JSON right now." }, finish_reason: "stop" }],
          usage: { prompt_tokens: 20, completion_tokens: 10 },
        }));
        return;
      }
      if (mode === "truncated") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          choices: [{ message: { content: '{"kcal": 50' }, finish_reason: "length" }],
          usage: { prompt_tokens: 20, completion_tokens: 200 },
        }));
        return;
      }
      const prompt = JSON.stringify(body.messages || []);
      let content = '{"kcal":520,"protein":42,"carbs":48,"fat":14,"items":[{"name":"Chicken rice","amount":"1 bowl"}]}';
      if (prompt.includes("USER_ROUTINE_TEXT")) {
        content = JSON.stringify({
          routines: [{
            name: "Upper Push",
            exercises: [{ name: "Barbell Bench Press", sets: 3, lo: 6, hi: 8, timed: false, restSec: 150, bw: false }],
          }],
        });
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 80, completion_tokens: 40 },
      }));
    });
  });

  return {
    server,
    setMode(m, fn = null) { mode = m; customFn = fn; },
    getCalls() { return calls; },
    resetCalls() { calls = 0; },
    async start() {
      await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
      return `http://127.0.0.1:${server.address().port}`;
    },
    async close() {
      await new Promise(resolve => server.close(resolve));
    },
  };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function startTestServer(t, { googleMockBase = "", aiUpstreamBase = "", extraEnv = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ritual-osc-"));
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  let preloadPath = null;
  if (aiUpstreamBase) {
    preloadPath = path.join(dir, "mock-ai-fetch.cjs");
    fs.writeFileSync(preloadPath, `
      const origFetch = global.fetch;
      global.fetch = (input, init) => {
        const u = typeof input === "string" ? input : input?.url || "";
        if (u.startsWith("https://generativelanguage.googleapis.com") || u.startsWith("https://openrouter.ai")) {
          return origFetch(${JSON.stringify(aiUpstreamBase)} + "/v1/chat/completions", init);
        }
        return origFetch(input, init);
      };
    `);
  }
  const env = {
    ...process.env,
    HOST: "127.0.0.1",
    PORT: String(port),
    DATA_DIR: dir,
    AUTH_BASE_URL: base,
    AUTH_SECRET: "open-signup-credits-test-secret-0123456789abcdef",
    COOKIE_SECURE: "0",
    MAIL_MODE: "file",
    AI_PROVIDER: "gemini",
    GEMINI_API_KEY: aiUpstreamBase ? "mock-gemini-key" : "",
    OPENROUTER_API_KEY: "",
    GOOGLE_CLIENT_ID: googleMockBase ? "mock-google-client-id" : "",
    GOOGLE_CLIENT_SECRET: googleMockBase ? "mock-google-client-secret" : "",
    GOOGLE_OAUTH_MOCK_BASE: googleMockBase,
    ...extraEnv,
  };
  const nodeArgs = preloadPath ? ["--require", preloadPath, "server.js"] : ["server.js"];
  const child = spawn(process.execPath, nodeArgs, { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", d => { stdout += d; });
  child.stderr.on("data", d => { stderr += d; });
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = new Promise(resolve => child.once("exit", resolve));
      child.kill();
      await exited;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("server startup timeout:\n" + stderr + "\n" + stdout)), 10000);
    const check = () => { if (stdout.includes("薄肌日课已启动")) { clearTimeout(timer); resolve(); } };
    child.stdout.on("data", check);
    child.once("error", reject);
    child.once("exit", () => { clearTimeout(timer); reject(new Error("server exited early:\n" + stderr + "\n" + stdout)); });
  });
  return { dir, base, env, getLogs: () => ({ stdout, stderr }) };
}

function readMailFiles(dir) {
  const mailDir = path.join(dir, "mail");
  if (!fs.existsSync(mailDir)) return [];
  return fs.readdirSync(mailDir).sort().map(f => JSON.parse(fs.readFileSync(path.join(mailDir, f), "utf8")));
}

function extractCookieJar(prevJar, res) {
  const map = new Map();
  if (prevJar) {
    for (const part of prevJar.split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) map.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
    }
  }
  const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  for (const raw of setCookies) {
    const first = raw.split(";")[0];
    const idx = first.indexOf("=");
    if (idx <= 0) continue;
    const k = first.slice(0, idx).trim();
    const v = first.slice(idx + 1).trim();
    if (/Max-Age=0/i.test(raw) || v === "") map.delete(k);
    else map.set(k, v);
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

test("unit: ai-credits concurrency race safety, 12/day unpaid cap vs paid/Pro exemption, shadow block, and anti-farming claims", async () => {
  const db = new DatabaseSync(":memory:");
  let nowMs = Date.UTC(2026, 11, 27, 12, 0, 0);
  const credits = createAiCredits(db, { freeDailyCap: 12, now: () => nowMs });

  // 1. Shadow account gets 0 credits and is blocked even with emailVerified=true
  const shadow = { id: "u_shadow_1", email: "shadow@example.com", emailVerified: true, isShadow: true };
  assert.equal(credits.ensureWelcomeCredits(shadow).granted, false);
  assert.equal(credits.getStatus(shadow).totalCredits, 0);
  assert.equal(credits.getStatus(shadow).blockReason, "shadow_account_no_credits");
  assert.throws(() => credits.reserveCredit(shadow, { reason: "ai_meal" }), e => e.status === 403 && e.code === "shadow_account_no_credits");

  // 2. Unpaid verified user gets 100 free credits and hits 12/day pacing cap on call #13 (leaving 88 intact)
  const unpaid = { id: "u_unpaid_1", email: "unpaid@example.com", emailVerified: true, isShadow: false };
  assert.equal(credits.ensureWelcomeCredits(unpaid).granted, true);
  assert.equal(credits.getStatus(unpaid).freeCredits, 100);
  assert.equal(credits.getStatus(unpaid).hasPaid, false);

  for (let i = 0; i < 12; i++) {
    const r = credits.reserveCredit(unpaid, { reason: "ai_meal" });
    assert.equal(r.kind, "free");
  }
  assert.equal(credits.getStatus(unpaid).freeCredits, 88);
  assert.equal(credits.getStatus(unpaid).freeUsedToday, 12);
  assert.equal(credits.getStatus(unpaid).blockReason, "free_credit_daily_cap");
  assert.throws(
    () => credits.reserveCredit(unpaid, { reason: "ai_meal", lang: "en" }),
    e => e.status === 429 && e.code === "free_credit_daily_cap"
  );
  // Remaining 88 free credits are intact for tomorrow
  assert.equal(credits.getStatus(unpaid).freeCredits, 88);

  // Next UTC day resets daily free pacing slot and allows call #13
  nowMs += 24 * 3600 * 1000;
  const nextDayRes = credits.reserveCredit(unpaid, { reason: "ai_swap" });
  assert.equal(nextDayRes.kind, "free");
  assert.equal(credits.getStatus(unpaid).freeCredits, 87);

  // 3. Paying user (has_paid=1 with leftover free credits + paid credits) is COMPLETELY exempt from 12/day cap!
  const paidWithFree = { id: "u_paid_free", email: "paidfree@example.com", emailVerified: true, isShadow: false };
  assert.equal(credits.ensureWelcomeCredits(paidWithFree).granted, true);
  credits.grantPaidCredits(paidWithFree.id, 100, "paid_pack_small");
  assert.equal(credits.getStatus(paidWithFree).hasPaid, true);
  assert.equal(credits.getStatus(paidWithFree).freeDailyCap, null);
  for (let i = 0; i < 15; i++) {
    const r = credits.reserveCredit(paidWithFree, { reason: "ai_meal" });
    assert.equal(r.kind, "free", "paying user spends leftover free credits with zero 12/day cap");
    assert.equal(r.isPaidCustomer, true);
  }
  assert.equal(credits.getStatus(paidWithFree).freeCredits, 85);
  assert.equal(credits.getStatus(paidWithFree).paidCredits, 100);

  // 4. Paying user with 0 free + 100 paid credits makes 15 calls in one day with zero 12/day cap
  const paidOnly = { id: "u_paid_only", email: "paidonly@example.com", emailVerified: true, isShadow: false };
  credits.ensureWelcomeCredits(paidOnly);
  db.prepare("UPDATE user_credits SET free_credits = 0 WHERE uid = ?").run(paidOnly.id);
  credits.grantPaidCredits(paidOnly.id, 100, "paid_pack_small");
  for (let i = 0; i < 15; i++) {
    const r = credits.reserveCredit(paidOnly, { reason: "ai_coach_review" });
    assert.equal(r.kind, "paid");
  }
  assert.equal(credits.getStatus(paidOnly).paidCredits, 85);

  // 5. Active Pro user makes 15 calls in one day with 0 credits deducted and zero 12/day cap
  const proUser = { id: "u_pro_1", email: "pro@example.com", emailVerified: true, isShadow: false };
  assert.equal(credits.ensureWelcomeCredits(proUser).granted, true);
  credits.setProTier(proUser.id, "pro", nowMs + 30 * 86400 * 1000);
  for (let i = 0; i < 15; i++) {
    const r = credits.reserveCredit(proUser, { reason: "ai_meal" });
    assert.equal(r.kind, "pro");
  }
  assert.equal(credits.getStatus(proUser).freeCredits, 100, "Pro consumes 0 credits");

  // 6. Concurrency burst with 1 credit left: Promise.all never overdraws below 0
  const raceUser = { id: "u_race_1", email: "race@example.com", emailVerified: true, isShadow: false };
  credits.ensureWelcomeCredits(raceUser);
  db.prepare("UPDATE user_credits SET free_credits = 1 WHERE uid = ?").run(raceUser.id);
  const burst = await Promise.all(
    Array.from({ length: 6 }, () => Promise.resolve().then(() => {
      try { credits.reserveCredit(raceUser, { reason: "ai_meal" }); return "ok"; }
      catch (e) { return e.code; }
    }))
  );
  assert.equal(burst.filter(x => x === "ok").length, 1);
  assert.equal(burst.filter(x => x === "insufficient_credits").length, 5);
  assert.equal(credits.getStatus(raceUser).freeCredits, 0);

  // 7. Anti-farming dedupe across deleted/recreated user with same email AND Gmail +tag/dot aliases
  const farmer2 = { id: "u_unpaid_reborn", email: "UNPAID@example.com", emailVerified: true, isShadow: false };
  const secondGrant = credits.ensureWelcomeCredits(farmer2);
  assert.equal(secondGrant.granted, false);
  assert.equal(secondGrant.reason, "already_claimed");
  assert.equal(credits.getStatus(farmer2).freeCredits, 0);

  const gmail1 = { id: "u_gmail_1", email: "farmer+1@gmail.com", emailVerified: true, isShadow: false };
  assert.equal(credits.ensureWelcomeCredits(gmail1).granted, true);
  assert.equal(credits.getStatus(gmail1).freeCredits, 100);
  const gmail2 = { id: "u_gmail_2", email: "f.a.r.m.e.r+2@googlemail.com", emailVerified: true, isShadow: false };
  const gmail2Grant = credits.ensureWelcomeCredits(gmail2);
  assert.equal(gmail2Grant.granted, false);
  assert.equal(gmail2Grant.reason, "already_claimed");
  assert.equal(credits.getStatus(gmail2).freeCredits, 0);

  // credit_grant_claims stores only SHA-256 hashes, zero plaintext emails
  const claimDump = JSON.stringify(db.prepare("SELECT * FROM credit_grant_claims").all());
  assert.ok(!claimDump.includes("unpaid@example.com"));
  assert.ok(!claimDump.includes("farmer"));

  db.close();
});

test("HTTP E2E: open email signup (0 -> 100 credits on verify), all 4 AI endpoints, upstream refund, 12/day unpaid cap vs paid exemption, and $80 circuit breaker", { timeout: 60000 }, async t => {
  const aiUp = createMockAiUpstream();
  const aiUpstreamBase = await aiUp.start();
  t.after(() => aiUp.close());

  const srv = await startTestServer(t, { aiUpstreamBase });
  const req = (route, payload, cookie, method) => fetch(srv.base + route, {
    method: method || (payload !== undefined ? "POST" : "GET"),
    redirect: "manual",
    headers: {
      origin: srv.base,
      "X-Bojin": "1",
      ...(payload !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(cookie ? { cookie } : {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });

  // 1. Open email signup WITHOUT any invitation token succeeds & auto-signs in
  const email = "open-user@example.com";
  const password = "open-signup-password-123";
  const signup = await req("/api/auth/sign-up/email", {
    email,
    name: "Open User",
    password,
    callbackURL: "/?verified=1",
    consentTerms: true,
    consentSensitiveCrossBorder: true,
    agreedConsentVersion: CONSENT_VERSION,
  });
  assert.equal(signup.status, 200, await signup.clone().text());
  const signupJson = await signup.json();
  const uid = signupJson.user.id;
  assert.match(uid, /^u_/);
  let cookie = extractCookieJar("", signup);
  assert.ok(cookie.includes("session_token"), "open email signup auto-signs in");

  // 2. Deterministic core works immediately at 0 AI credits
  const meBefore = await (await req("/api/me", undefined, cookie)).json();
  assert.equal(meBefore.emailVerified, false);
  assert.equal(meBefore.aiCredits.totalCredits, 0);
  assert.equal(meBefore.aiCredits.blockReason, "credits_verification_required");

  const putProfile = await req(
    `/api/doc?path=${encodeURIComponent(`data/users/${uid}/app/app/profile`)}`,
    { data: { sex: "m", age: 28, h: 175, w: 72, lang: "zh" } },
    cookie,
    "PUT"
  );
  assert.equal(putProfile.status, 200);

  // AI call is blocked at 0 credits before verification (upstream is never called)
  const blockedAi = await req("/api/ai", { messages: [{ content: "chicken rice" }], json: true, purpose: "ai_meal" }, cookie);
  assert.equal(blockedAi.status, 403);
  assert.equal((await blockedAi.json()).error, "credits_verification_required");
  assert.equal(aiUp.getCalls(), 0);

  // 3. Click verification link -> atomically grants 100 free non-expiring credits
  const verifyMail = readMailFiles(srv.dir).find(m => m.to === email && m.kind === "verify");
  assert.ok(verifyMail, "verification email sent on open signup");
  const verRes = await fetch(verifyMail.url, { redirect: "manual", headers: { cookie } });
  assert.equal(verRes.status, 302);
  const meAfter = await (await req("/api/me", undefined, cookie)).json();
  assert.equal(meAfter.emailVerified, true);
  assert.equal(meAfter.aiCredits.freeCredits, 100);
  assert.equal(meAfter.aiCredits.totalCredits, 100);
  assert.equal(meAfter.aiCredits.canUseAi, true);

  // 4. All 4 AI endpoints deduct exactly 1 credit each (100 -> 96)
  const rMeal = await req("/api/ai", { messages: [{ content: "meal photo" }], json: true, purpose: "ai_meal" }, cookie);
  assert.equal(rMeal.status, 200);
  assert.equal(JSON.parse(rMeal.headers.get("x-bojin-ai-credits")).freeCredits, 99);

  const rSwap = await req("/api/ai", { messages: [{ content: "swap bench" }], json: true, purpose: "ai_swap" }, cookie);
  assert.equal(rSwap.status, 200);
  assert.equal(JSON.parse(rSwap.headers.get("x-bojin-ai-credits")).freeCredits, 98);

  const rImport = await req("/api/ai/import-routine", { text: "Push day: Bench Press 3x6, Lateral Raise 3x12", lang: "en" }, cookie);
  assert.equal(rImport.status, 200);
  assert.equal(JSON.parse(rImport.headers.get("x-bojin-ai-credits")).freeCredits, 97);

  const rReview = await req("/api/ai", { messages: [{ content: "14-day review" }], json: true, purpose: "ai_coach_review" }, cookie);
  assert.equal(rReview.status, 200);
  assert.equal(JSON.parse(rReview.headers.get("x-bojin-ai-credits")).freeCredits, 96);

  // 5. Upstream 5xx failure AND malformed JSON output refund the reserved credit + daily slot atomically
  aiUp.setMode("fail503");
  const r503 = await req("/api/ai", { messages: [{ content: "meal retry" }], json: true, purpose: "ai_meal" }, cookie);
  assert.equal(r503.status, 502);
  assert.equal(JSON.parse(r503.headers.get("x-bojin-ai-credits")).freeCredits, 96);
  assert.equal(JSON.parse(r503.headers.get("x-bojin-ai-credits")).freeUsedToday, 4);

  aiUp.setMode("invalid_json");
  const rBadJson = await req("/api/ai", { messages: [{ content: "bad json" }], json: true, purpose: "ai_meal" }, cookie);
  assert.equal(rBadJson.status, 502);
  assert.equal((await rBadJson.json()).error, "invalid_json");
  assert.equal(JSON.parse(rBadJson.headers.get("x-bojin-ai-credits")).freeCredits, 96);
  assert.equal(JSON.parse(rBadJson.headers.get("x-bojin-ai-credits")).freeUsedToday, 4);

  const rBadImport = await req("/api/ai/import-routine", { text: "Push: Bench 3x6", lang: "en" }, cookie);
  assert.equal(rBadImport.status, 502);
  assert.equal(JSON.parse(rBadImport.headers.get("x-bojin-ai-credits")).freeCredits, 96);
  assert.equal(JSON.parse(rBadImport.headers.get("x-bojin-ai-credits")).freeUsedToday, 4);

  // 6. Unpaid user hits 12/day cap on call #13 (already used 4 today -> 8 more succeed -> 13th returns 429)
  aiUp.setMode("ok");
  for (let i = 0; i < 8; i++) {
    const okRes = await req("/api/ai", { messages: [{ content: `call ${i}` }], json: true, purpose: "ai_meal" }, cookie);
    assert.equal(okRes.status, 200);
  }
  const meAtCap = await (await req("/api/me", undefined, cookie)).json();
  assert.equal(meAtCap.aiCredits.freeCredits, 88);
  assert.equal(meAtCap.aiCredits.freeUsedToday, 12);

  const call13 = await req("/api/ai", { messages: [{ content: "call 13" }], json: true, purpose: "ai_meal" }, cookie);
  assert.equal(call13.status, 429);
  assert.equal((await call13.json()).error, "free_credit_daily_cap");
  assert.equal((await (await req("/api/me", undefined, cookie)).json()).aiCredits.freeCredits, 88);

  // 7. Once user makes a paid credit purchase (has_paid=1 + paid_credits=100), they are IMMEDIATELY exempt from 12/day cap
  // even while still holding 88 leftover free credits!
  const bojinDb = new DatabaseSync(path.join(srv.dir, "bojin.db"));
  const creditsAdmin = createAiCredits(bojinDb);
  creditsAdmin.grantPaidCredits(uid, 100, "paid_pack_small");
  for (let i = 0; i < 4; i++) {
    const paidRes = await req("/api/ai", { messages: [{ content: `paid-exempt ${i}` }], json: true, purpose: "ai_meal" }, cookie);
    assert.equal(paidRes.status, 200, "paying user must not hit 12/day cap");
  }
  const meAfterPaidCalls = await (await req("/api/me", undefined, cookie)).json();
  assert.equal(meAfterPaidCalls.aiCredits.hasPaid, true);
  assert.equal(meAfterPaidCalls.aiCredits.freeCredits, 84, "leftover free credits consumed cleanly without 12/day cap");
  assert.equal(meAfterPaidCalls.aiCredits.paidCredits, 100);

  // 8. Site-wide $80 monthly USD hard circuit breaker still blocks and refunds any reserved credit
  const month = new Date().toISOString().slice(0, 7);
  bojinDb.prepare(
    "INSERT OR REPLACE INTO ai_global_monthly_baseline (month, baseline_nanos, note, updated) VALUES (?, ?, ?, ?)"
  ).run(month, 80_000_000_000, "test $80 breaker", new Date().toISOString());
  const breakerRes = await req("/api/ai", { messages: [{ content: "over $80" }], json: true, purpose: "ai_meal" }, cookie);
  assert.equal(breakerRes.status, 503);
  assert.equal((await breakerRes.json()).error, "ai_global_monthly_cap");
  assert.equal((await (await req("/api/me", undefined, cookie)).json()).aiCredits.freeCredits, 84, "credit refunded on global $80 breaker");
  bojinDb.close();
});

test("HTTP E2E: open phone signup anti-bot shield (0 credits -> bind & verify email unlocks 100) + legacy phone invite still gets 100", { timeout: 45000 }, async t => {
  const aiUp = createMockAiUpstream();
  const aiUpstreamBase = await aiUp.start();
  t.after(() => aiUp.close());

  const srv = await startTestServer(t, { aiUpstreamBase });
  const req = (route, payload, cookie) => fetch(srv.base + route, {
    method: payload !== undefined ? "POST" : "GET",
    redirect: "manual",
    headers: {
      origin: srv.base,
      "X-Bojin": "1",
      ...(payload !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(cookie ? { cookie } : {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });

  // 1. Open self-registered phone account starts with 0 credits (Shield a)
  const phoneSignup = await req("/api/auth/sign-up/phone-number", {
    phoneNumber: "+8613800138901",
    name: "Open Phone",
    password: "phone-open-password-123",
    consentTerms: true,
    consentSensitiveCrossBorder: true,
    agreedConsentVersion: CONSENT_VERSION,
  });
  assert.equal(phoneSignup.status, 200, await phoneSignup.clone().text());
  const phoneCookie = extractCookieJar("", phoneSignup);
  const mePhone0 = await (await req("/api/me", undefined, phoneCookie)).json();
  assert.equal(mePhone0.phoneNumber, "+8613800138901");
  assert.equal(mePhone0.phoneNumberVerified, false);
  assert.equal(mePhone0.aiCredits.totalCredits, 0);
  assert.equal(mePhone0.aiCredits.blockReason, "credits_verification_required");

  // AI blocked at 0 credits
  assert.equal((await req("/api/ai", { messages: [{ content: "test" }], json: true }, phoneCookie)).status, 403);

  // Bind & verify an email in 1 tap from Me -> unlocks 100 free non-expiring credits
  const bindRes = await req("/api/account/bind-email", { email: "phone-unlocked@example.com", lang: "en" }, phoneCookie);
  assert.equal(bindRes.status, 200, await bindRes.clone().text());
  const bindMail = readMailFiles(srv.dir).find(m => m.to === "phone-unlocked@example.com" && m.kind === "verify");
  assert.ok(bindMail);
  const verifyBind = await fetch(bindMail.url, { redirect: "manual", headers: { cookie: phoneCookie } });
  assert.equal(verifyBind.status, 302);
  assert.equal(verifyBind.headers.get("location"), "/?verified=1");

  const mePhone100 = await (await req("/api/me", undefined, phoneCookie)).json();
  assert.equal(mePhone100.email, "phone-unlocked@example.com");
  assert.equal(mePhone100.emailVerified, true);
  assert.equal(mePhone100.aiCredits.freeCredits, 100);

  const aiOk = await req("/api/ai", { messages: [{ content: "unlocked meal" }], json: true, purpose: "ai_meal" }, phoneCookie);
  assert.equal(aiOk.status, 200);
  assert.equal(JSON.parse(aiOk.headers.get("x-bojin-ai-credits")).freeCredits, 99);

  // 2. Legacy admin-issued phone invite token still grants verified status + 100 credits immediately
  const invProc = spawnSync(process.execPath, ["scripts/auth-admin.js", "invite", "--phone", "+8613800138902"], {
    cwd: ROOT, env: srv.env, encoding: "utf8", timeout: 5000,
  });
  assert.equal(invProc.status, 0, invProc.stderr);
  const phoneInv = JSON.parse(invProc.stdout);
  const invitedPhoneSignup = await req("/api/auth/sign-up/phone-number", {
    phoneNumber: phoneInv.phone,
    name: "Invited Phone",
    password: "invited-phone-password-123",
    invitation: phoneInv.token,
    consentTerms: true,
    consentSensitiveCrossBorder: true,
    agreedConsentVersion: CONSENT_VERSION,
  });
  assert.equal(invitedPhoneSignup.status, 200);
  const invitedCookie = extractCookieJar("", invitedPhoneSignup);
  const meInvited = await (await req("/api/me", undefined, invitedCookie)).json();
  assert.equal(meInvited.phoneNumberVerified, true);
  assert.equal(meInvited.aiCredits.freeCredits, 100);
});

test("HTTP E2E: Google OAuth PKCE/state CSRF, email_verified=false rejection, pre-hijack protection, safe linking, and anti-farming re-registration", { timeout: 60000 }, async t => {
  const mockGoogle = createMockGoogleOAuthServer();
  const googleMockBase = await mockGoogle.start();
  t.after(() => mockGoogle.close());

  const aiUp = createMockAiUpstream();
  const aiUpstreamBase = await aiUp.start();
  t.after(() => aiUp.close());

  const srv = await startTestServer(t, { googleMockBase, aiUpstreamBase, extraEnv: { TRUST_PROXY: "1" } });
  let ipCounter = 10;
  const req = (route, payload, cookie, ip = "192.0.2.1") => fetch(srv.base + route, {
    method: payload !== undefined ? "POST" : "GET",
    redirect: "manual",
    headers: {
      origin: srv.base,
      "X-Bojin": "1",
      "X-Forwarded-For": ip,
      ...(payload !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(cookie ? { cookie } : {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });

  const cfg = await (await req("/api/config")).json();
  assert.equal(cfg.googleAuth, true);

  async function runGoogleFlow(profile, existingCookie = "", route = "/api/auth/sign-in/social") {
    const ip = `192.0.2.${++ipCounter}`;
    mockGoogle.setNextProfile(profile);
    const startRes = await req(route, {
      provider: "google",
      callbackURL: route.includes("link") ? "/?google_linked=1" : "/",
      errorCallbackURL: "/login.html?error=GOOGLE_AUTH_FAILED",
    }, existingCookie, ip);
    assert.equal(startRes.status, 200, await startRes.clone().text());
    let jar = extractCookieJar(existingCookie, startRes);
    const { url: authUrl } = await startRes.json();
    assert.ok(authUrl.startsWith(googleMockBase + "/auth"), "redirects to Google OAuth authorization endpoint");
    const parsedAuth = new URL(authUrl);
    assert.equal(parsedAuth.searchParams.get("code_challenge_method"), "S256");
    assert.ok(parsedAuth.searchParams.get("state"));
    assert.equal(parsedAuth.searchParams.get("redirect_uri"), `${srv.base}/api/auth/callback/google`);

    // Step 2: mock Google redirects back to /api/auth/callback/google?code=...&state=...
    const googleRedir = await fetch(authUrl, { redirect: "manual" });
    assert.equal(googleRedir.status, 302);
    const cbUrl = googleRedir.headers.get("location");
    const cbRes = await fetch(cbUrl, { redirect: "manual", headers: { cookie: jar, "X-Forwarded-For": ip } });
    jar = extractCookieJar(jar, cbRes);
    return { cbRes, jar, cbUrl };
  }

  // 1. Tampered state / missing state cookie on callback fails CSRF check
  const tamperedCb = await fetch(`${srv.base}/api/auth/callback/google?code=fake&state=tampered`, { redirect: "manual" });
  assert.equal(tamperedCb.status, 302);
  assert.match(tamperedCb.headers.get("location") || "", /login\.html\?error=/);

  // 2. email_verified: false from Google is strictly rejected
  const unverifiedGoogle = await runGoogleFlow({
    sub: "sub-unverified",
    email: "unverified-google@example.com",
    email_verified: false,
    name: "Unverified Google",
  });
  assert.equal(unverifiedGoogle.cbRes.status, 302);
  assert.match(unverifiedGoogle.cbRes.headers.get("location") || "", /error=/);
  assert.equal((await req("/api/me", undefined, unverifiedGoogle.jar)).status, 401);

  // 3. Pre-hijack account takeover protection:
  // (a) Implicit Google sign-in onto an unverified local email account is blocked (account_not_linked).
  // (b) Explicit POST /api/auth/link-social from an unverified email account is ALSO blocked (403 EMAIL_NOT_VERIFIED)
  //     so an attacker cannot attach their foreign Google account as a persistent backdoor.
  // (c) Unverified email accounts CANNOT abuse POST /api/account/bind-email to spam third-party addresses.
  const victimEmail = "victim-prehijack@gmail.com";
  const attackerSignup = await req("/api/auth/sign-up/email", {
    email: victimEmail,
    name: "Attacker",
    password: "attacker-password-123",
    consentTerms: true,
    consentSensitiveCrossBorder: true,
    agreedConsentVersion: CONSENT_VERSION,
  });
  assert.equal(attackerSignup.status, 200);
  const attackerCookie = extractCookieJar("", attackerSignup);

  // P0 regression: explicit /link-social from unverified email account MUST be rejected (403)
  const linkBackdoorRes = await req("/api/auth/link-social", {
    provider: "google",
    callbackURL: "/?google_linked=1",
    errorCallbackURL: "/login.html",
  }, attackerCookie, "192.0.2.91");
  assert.equal(linkBackdoorRes.status, 403, "unverified email account must not link Google");
  assert.equal((await linkBackdoorRes.json()).code, "EMAIL_NOT_VERIFIED");
  const victimMeAfterLinkAttempt = await (await req("/api/me", undefined, attackerCookie)).json();
  assert.equal(victimMeAfterLinkAttempt.googleLinked, false);

  // P2 regression: unverified email account MUST NOT be able to trigger bind-email to third-party address
  const thirdPartyEmail = "innocent-third-party@example.com";
  const spamBindRes = await req("/api/account/bind-email", { email: thirdPartyEmail, lang: "en" }, attackerCookie, "192.0.2.92");
  assert.equal(spamBindRes.status, 400, "unverified email account cannot call bind-email");
  assert.equal((await spamBindRes.json()).error, "EMAIL_ALREADY_SET");
  assert.equal(readMailFiles(srv.dir).some(m => m.to === thirdPartyEmail), false, "zero emails sent to third party");

  const hijackAttempt = await runGoogleFlow({
    sub: "sub-victim-real",
    email: victimEmail,
    email_verified: true,
    name: "Real Victim",
  });
  assert.equal(hijackAttempt.cbRes.status, 302);
  assert.match(hijackAttempt.cbRes.headers.get("location") || "", /account_not_linked/);
  assert.equal((await req("/api/me", undefined, hijackAttempt.jar)).status, 401);

  // 4. Safe account linking: verified email account links Google safely and does NOT double-claim 100 credits
  const verifiedEmail = "existing-verified@gmail.com";
  const vSignup = await req("/api/auth/sign-up/email", {
    email: verifiedEmail,
    name: "Verified User",
    password: "verified-password-123",
    consentTerms: true,
    consentSensitiveCrossBorder: true,
    agreedConsentVersion: CONSENT_VERSION,
  });
  const vCookie = extractCookieJar("", vSignup);
  const vMail = readMailFiles(srv.dir).find(m => m.to === verifiedEmail && m.kind === "verify");
  await fetch(vMail.url, { redirect: "manual", headers: { cookie: vCookie } });
  const vMeBefore = await (await req("/api/me", undefined, vCookie)).json();
  assert.equal(vMeBefore.aiCredits.freeCredits, 100);
  // Spend 1 credit -> 99 remaining
  assert.equal((await req("/api/ai", { messages: [{ content: "meal 1" }], json: true, purpose: "ai_meal" }, vCookie)).status, 200);

  const linkedLogin = await runGoogleFlow({
    sub: "sub-existing-verified",
    email: verifiedEmail,
    email_verified: true,
    name: "Verified User Google",
  });
  assert.equal(linkedLogin.cbRes.status, 302);
  assert.equal(linkedLogin.cbRes.headers.get("location"), "/");
  const vMeAfter = await (await req("/api/me", undefined, linkedLogin.jar)).json();
  assert.equal(vMeAfter.id, vMeBefore.id, "linked to the exact same existing user");
  assert.equal(vMeAfter.googleLinked, true);
  assert.equal(vMeAfter.aiCredits.freeCredits, 99, "does not grant a second welcome_100");

  // 5. Brand-new Google user receives 100 credits immediately, accepts consent, deletes account, and CANNOT farm credits on re-registration
  const freshGoogle = await runGoogleFlow({
    sub: "sub-fresh-google-1",
    email: "fresh-google@gmail.com",
    email_verified: true,
    name: "Fresh Google",
  });
  assert.equal(freshGoogle.cbRes.status, 302);
  assert.equal(freshGoogle.cbRes.headers.get("location"), "/");
  const gMe = await (await req("/api/me", undefined, freshGoogle.jar)).json();
  assert.match(gMe.id, /^u_/);
  assert.equal(gMe.googleLinked, true);
  assert.equal(gMe.hasPassword, false);
  assert.equal(gMe.consentRequired, true, "new Google user goes through in-app consent gate");
  assert.equal(gMe.aiCredits.freeCredits, 100);

  // P2 regression: unconsented user cannot trigger outbound verification emails before accepting consent
  assert.equal((await req("/api/account/bind-email", { email: "before-consent@example.com" }, freshGoogle.jar)).status, 403);
  assert.equal((await req("/api/account/resend-verification", {}, freshGoogle.jar)).status, 403);

  // Accept consent -> can use AI
  const consentRes = await req("/api/account/consent", {
    consentTerms: true,
    consentSensitiveCrossBorder: true,
    consentVersion: CONSENT_VERSION,
  }, freshGoogle.jar);
  assert.equal(consentRes.status, 200);
  assert.equal((await req("/api/ai", { messages: [{ content: "google meal" }], json: true, purpose: "ai_meal" }, freshGoogle.jar)).status, 200);

  // Delete passwordless Google account
  const delRes = await req("/api/auth/delete-user", {}, freshGoogle.jar);
  assert.equal(delRes.status, 200, await delRes.clone().text());

  // Re-register with the same Google account -> receives 0 credits (anti-farming deduplication!)
  const rebornGoogle = await runGoogleFlow({
    sub: "sub-fresh-google-1",
    email: "fresh-google@gmail.com",
    email_verified: true,
    name: "Fresh Google Reborn",
  });
  assert.equal(rebornGoogle.cbRes.status, 302);
  const rebornMe = await (await req("/api/me", undefined, rebornGoogle.jar)).json();
  assert.notEqual(rebornMe.id, gMe.id);
  assert.equal(rebornMe.aiCredits.freeCredits, 0, "re-registration cannot farm welcome_100 twice");
  assert.equal(rebornMe.aiCredits.welcomeAlreadyClaimedByIdentity, true);

  // 6. Open phone-only user links Google via /api/auth/link-social -> unlocks 100 free credits
  const phRes = await req("/api/auth/sign-up/phone-number", {
    phoneNumber: "+8613800138955",
    name: "Phone Linker",
    password: "phone-link-password-123",
    consentTerms: true,
    consentSensitiveCrossBorder: true,
    agreedConsentVersion: CONSENT_VERSION,
  });
  const phCookie = extractCookieJar("", phRes);
  assert.equal((await (await req("/api/me", undefined, phCookie)).json()).aiCredits.freeCredits, 0);
  const linkFlow = await runGoogleFlow({
    sub: "sub-phone-linker",
    email: "phone-linker@gmail.com",
    email_verified: true,
    name: "Phone Linker",
  }, phCookie, "/api/auth/link-social");
  assert.equal(linkFlow.cbRes.status, 302);
  assert.equal(linkFlow.cbRes.headers.get("location"), "/?google_linked=1");
  const phMeLinked = await (await req("/api/me", undefined, phCookie)).json();
  assert.equal(phMeLinked.googleLinked, true);
  assert.equal(phMeLinked.aiCredits.freeCredits, 100);
});

test("Playwright 390x844 mobile E2E + axe-core: landing, login (Google/Email/Phone), in-app credits UI across zh/en and light/dark", { timeout: 90000 }, async t => {
  const mockGoogle = createMockGoogleOAuthServer();
  const googleMockBase = await mockGoogle.start();
  t.after(() => mockGoogle.close());

  const aiUp = createMockAiUpstream();
  const aiUpstreamBase = await aiUp.start();
  t.after(() => aiUp.close());

  const srv = await startTestServer(t, { googleMockBase, aiUpstreamBase });
  const pw = loadPlaywright();
  if (!pw) {
    t.skip("Playwright Chromium not available in this environment");
    return;
  }
  const axeSource = fs.readFileSync(AXE_PATH, "utf8");
  const browser = await pw.chromium.launch({ executablePath: pw.executablePath, headless: true, args: ["--no-sandbox"] });
  t.after(() => browser.close());

  const attachWatchers = async page => {
    const errs = [];
    page.on("pageerror", e => errs.push("pageerror: " + e.message));
    page.on("console", m => { if (m.type() === "error") errs.push("console: " + m.text()); });
    await page.exposeFunction("__recordCsp", v => errs.push("csp: " + v));
    await page.addInitScript(() => document.addEventListener("securitypolicyviolation", e => window.__recordCsp(`${e.violatedDirective}: ${e.blockedURI}`)));
    return errs;
  };

  // 1. Check landing & login at 390x844 across zh/en and light/dark: 0 axe violations, 0 overflow, 0 errors
  for (const lang of ["zh", "en"]) {
    for (const colorScheme of ["light", "dark"]) {
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme, reducedMotion: "reduce", locale: lang === "en" ? "en-US" : "zh-CN" });
      const page = await ctx.newPage();
      const errs = await attachWatchers(page);

      await page.goto(`${srv.base}/?lang=${lang}`, { waitUntil: "networkidle" });
      await assertNoHorizontalOverflow(page, `landing-${lang}-${colorScheme}`);
      await assertAxeClean(ctx, page, axeSource, `landing-${lang}-${colorScheme}`);

      await page.goto(`${srv.base}/login.html?mode=register&lang=${lang}`, { waitUntil: "networkidle" });
      assert.equal(await page.locator("#google-auth-btn").isVisible(), true);
      assert.equal(await page.locator("#iw").isVisible(), false, "invite input hidden on open signup");
      await assertNoHorizontalOverflow(page, `login-${lang}-${colorScheme}`);
      await assertAxeClean(ctx, page, axeSource, `login-${lang}-${colorScheme}`);
      assert.deepEqual(errs, [], `errors ${lang} ${colorScheme}`);
      await ctx.close();
    }
  }

  // 2. Full browser Continue with Google -> Consent Gate -> Setup -> Me tab showing 100 non-expiring credits + axe clean in light & dark
  mockGoogle.setNextProfile({
    sub: "sub-pw-google",
    email: "pw-google@gmail.com",
    email_verified: true,
    name: "PW Google",
  });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: "dark", locale: "zh-CN" });
  const page = await ctx.newPage();
  const errs = await attachWatchers(page);

  await page.goto(`${srv.base}/login.html?lang=zh`, { waitUntil: "networkidle" });
  await page.locator("#google-auth-btn").click();
  await page.locator("#cg-terms").waitFor({ state: "visible" });
  await page.locator("#cg-terms").check();
  await page.locator("#cg-sensitive").check();
  await page.locator('[data-act="consent-accept"]').click();

  await page.locator("#setup").waitFor({ state: "visible" });
  await page.locator("#f-age").fill("28");
  await page.locator("#f-height").fill("176");
  await page.locator("#f-weight").fill("72");
  await page.locator('button[type="submit"]').click();
  await page.locator("nav#tabs").waitFor({ state: "visible" });

  // Me tab shows 100 non-expiring AI credits in zh & en, dark & light, 0 axe violations, 0 overflow
  await page.locator('nav#tabs [data-act="tab"][data-v="me"]').click();
  await page.locator("#account-ai-credits").waitFor({ state: "visible" });
  assert.match(await page.locator("#account-ai-credits").textContent(), /剩余 100 次（永久有效）/);
  await assertNoHorizontalOverflow(page, "app-me-zh-dark");
  await assertAxeClean(ctx, page, axeSource, "app-me-zh-dark");

  // Food tab shows compact AI credit indicator
  await page.locator('nav#tabs [data-act="tab"][data-v="food"]').click();
  await page.locator(".ai-credit-notice").first().waitFor({ state: "visible" });
  assert.match(await page.locator(".ai-credit-notice").first().textContent(), /剩余 100 次/);
  await assertNoHorizontalOverflow(page, "app-food-zh-dark");
  await assertAxeClean(ctx, page, axeSource, "app-food-zh-dark");

  // Switch to English + light theme -> verify clean UI, visible googleEmail, & axe
  await page.emulateMedia({ colorScheme: "light" });
  await page.locator('nav#tabs [data-act="tab"][data-v="me"]').click();
  await page.locator('[data-act="lang"][data-v="en"]').click();
  await page.waitForFunction(() => (document.getElementById("account-ai-credits")?.textContent || "").includes("100 left"));
  assert.match(await page.locator("#account-card").textContent(), /pw-google@gmail\.com/);
  await assertNoHorizontalOverflow(page, "app-me-en-light");
  await assertAxeClean(ctx, page, axeSource, "app-me-en-light");

  // P2 regression: login.js sends clean errorCallbackURL="/login.html" and renders specific Google errors even if duplicate ?error= params arrive
  await page.goto(`${srv.base}/login.html?lang=en&error=GOOGLE_AUTH_FAILED&error=account_not_linked`, { waitUntil: "networkidle" });
  assert.match(await page.locator("#err").textContent(), /Forgot password/i);
  await page.goto(`${srv.base}/login.html?lang=en&error=GOOGLE_AUTH_FAILED&error=GOOGLE_EMAIL_NOT_VERIFIED`, { waitUntil: "networkidle" });
  assert.match(await page.locator("#err").textContent(), /verified with Google/i);

  // P0 UI check: unverified email account in Me tab does NOT show Link Google button
  const uvCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: "dark", locale: "en-US" });
  const uvPage = await uvCtx.newPage();
  await uvPage.goto(`${srv.base}/login.html?mode=register&lang=en`, { waitUntil: "networkidle" });
  await uvPage.locator("#n").fill("Unverified UI");
  await uvPage.locator("#e").fill("unverified-ui@example.com");
  await uvPage.locator("#p").fill("strong-ui-password-123");
  await uvPage.locator("#c-terms").check();
  await uvPage.locator("#c-sensitive").check();
  await uvPage.locator("#go").click();
  await uvPage.locator("#setup").waitFor({ state: "visible" });
  await uvPage.locator("#f-age").fill("29");
  await uvPage.locator("#f-height").fill("175");
  await uvPage.locator("#f-weight").fill("70");
  await uvPage.locator('button[type="submit"]').click();
  await uvPage.locator("nav#tabs").waitFor({ state: "visible" });
  await uvPage.locator('nav#tabs [data-act="tab"][data-v="me"]').click();
  await uvPage.locator("#account-card").waitFor({ state: "visible" });
  assert.equal(await uvPage.locator('[data-act="resend-verify"]').isVisible(), true);
  assert.equal(await uvPage.locator('[data-act="link-google"]').count(), 0, "unverified email user must not see Link Google button");
  await uvCtx.close();

  assert.deepEqual(errs, [], "zero console/page/CSP errors during browser E2E");
  await ctx.close();
});

test("deployment probe: scripts/check-public-deployment.py login and public endpoint checks pass against a live local server", { timeout: 30000 }, async t => {
  const srv = await startTestServer(t);
  const py = `
import importlib.util, json, subprocess, sys
from unittest import mock
spec = importlib.util.spec_from_file_location("check_public", "scripts/check-public-deployment.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
live_http = sys.argv[1]
https_alias = live_http.replace("http://", "https://", 1)
orig_run = subprocess.run
def rewritten_run(args, **kw):
    mapped = [a.replace(https_alias, live_http) if isinstance(a, str) else a for a in args]
    return orig_run(mapped, **kw)
with mock.patch.object(mod.subprocess, "run", rewritten_run):
    results = mod.check(https_alias)
print(json.dumps({r["check"]: r["pass"] for r in results}))
`;
  const run = spawnSync("python3", ["-c", py, srv.base], { cwd: ROOT, encoding: "utf8", timeout: 15000 });
  assert.equal(run.status, 0, run.stderr);
  const lastLine = run.stdout.trim().split("\n").at(-1);
  const checks = JSON.parse(lastLine);
  for (const name of [
    "Anonymous root serves the landing page, not the app",
    "Anonymous app pages redirect to login",
    "Open signup, Google OAuth, and password login UI",
    "Health and optional expected revision",
    "Public config exposes open signup flags and no credentials",
    "Public operator/privacy contact",
    "Hosting/email disclosure reflects current deployment",
    "Basic response security headers",
    "Anonymous record guards",
    "Anonymous account export denied",
    "Anonymous auth session is null",
    "Legacy registration endpoint retired",
    "Standalone browser adapter available",
  ]) {
    assert.equal(checks[name], true, `check-public-deployment.py failed: ${name}`);
  }
});
