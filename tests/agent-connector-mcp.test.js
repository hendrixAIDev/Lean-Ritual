"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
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

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(err => (err ? reject(err) : resolve(p)));
    });
  });
}

async function startServer(t, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lr-connector-test-"));
  const dataDir = path.join(dir, "data");
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    PORT: String(port),
    HOST: "127.0.0.1",
    DATA_DIR: dataDir,
    AUTH_BASE_URL: base,
    AUTH_SECRET: "connector-test-secret-must-be-at-least-32-chars-long",
    COOKIE_SECURE: "0",
    TRUST_PROXY: "0",
    MAIL_MODE: "file",
    OPENROUTER_API_KEY: "",
    GEMINI_API_KEY: "",
    ...extraEnv,
  };
  const child = spawn(process.execPath, ["server.js"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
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

function makePkce() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function extractHidden(html, name) {
  const m = html.match(new RegExp(`name="${name}"\\s+value="([^"]*)"`));
  return m ? m[1] : null;
}

async function doShadowOAuthFlow(base, { redirectUri = "https://claude.ai/api/mcp/auth_callback", clientName = "Claude Test" } = {}) {
  const regRes = await fetch(`${base}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: clientName, redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
  });
  assert.equal(regRes.status, 201);
  const client = await regRes.json();
  const { verifier, challenge } = makePkce();
  const state = "st_" + crypto.randomBytes(8).toString("hex");
  const jar = new CookieJar();

  const authUrl = new URL(`${base}/oauth/authorize`);
  authUrl.searchParams.set("client_id", client.client_id);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", "fitness:read fitness:write feedback:write");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");

  const getAuth = await fetch(authUrl, { redirect: "manual" });
  assert.equal(getAuth.status, 200);
  jar.ingest(getAuth);
  const html = await getAuth.text();
  const csrfToken = extractHidden(html, "csrf_token");
  assert.ok(csrfToken, "CSRF token must be embedded in authorize form");

  const form = new URLSearchParams({
    csrf_token: csrfToken,
    client_id: client.client_id,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "fitness:read fitness:write feedback:write",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    lang: "en",
    action: "shadow",
  });
  const postAuth = await fetch(`${base}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: jar.header(), Origin: base },
    body: form.toString(),
  });
  assert.equal(postAuth.status, 302);
  jar.ingest(postAuth);
  const loc = new URL(postAuth.headers.get("location"));
  assert.equal(loc.origin + loc.pathname, redirectUri);
  assert.equal(loc.searchParams.get("state"), state);
  const code = loc.searchParams.get("code");
  assert.ok(code);

  const tokRes = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client.client_id,
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }).toString(),
  });
  assert.equal(tokRes.status, 200);
  const tokens = await tokRes.json();
  assert.ok(tokens.access_token);
  assert.ok(tokens.refresh_token);
  return { client, code, verifier, tokens, jar };
}

async function mcpCall(base, token, method, params = {}, extraHeaders = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, headers: res.headers, body: await res.json() };
}

async function signUpEmailUser(base, email, password, name = "Verified User") {
  const jar = new CookieJar();
  const res = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base },
    body: JSON.stringify({
      email,
      password,
      name,
      callbackURL: "/?verified=1",
      consentTerms: true,
      consentSensitiveCrossBorder: true,
      agreedConsentVersion: CONSENT_VERSION,
    }),
  });
  assert.equal(res.status, 200);
  jar.ingest(res);
  const meRes = await fetch(`${base}/api/me`, { headers: { Cookie: jar.header() } });
  assert.equal(meRes.status, 200);
  const me = await meRes.json();
  return { jar, me };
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

test("OAuth 2.1 discovery, DCR redirect_uri security, PKCE S256, CSRF, hashed storage, replay revocation & rotation", { timeout: 30000 }, async t => {
  const srv = await startServer(t);

  // 1. Discovery endpoints
  for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
    const r = await fetch(`${srv.base}${p}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("access-control-allow-origin"), "*");
    const j = await r.json();
    assert.equal(j.resource, `${srv.base}/mcp`);
    assert.deepEqual(j.authorization_servers, [srv.base]);
    assert.deepEqual(j.bearer_methods_supported, ["header"]);
  }
  const asRes = await fetch(`${srv.base}/.well-known/oauth-authorization-server`);
  assert.equal(asRes.status, 200);
  const asMeta = await asRes.json();
  assert.equal(asMeta.issuer, srv.base);
  assert.equal(asMeta.authorization_endpoint, `${srv.base}/oauth/authorize`);
  assert.equal(asMeta.token_endpoint, `${srv.base}/oauth/token`);
  assert.equal(asMeta.registration_endpoint, `${srv.base}/oauth/register`);
  assert.deepEqual(asMeta.code_challenge_methods_supported, ["S256"]);

  // 2. DCR redirect_uri validation (reject unsafe URIs, accept https & loopback)
  const badUris = [
    "javascript:alert(1)",
    "data:text/html,hi",
    "http://evil.example.com/callback",
    "https://claude.ai/callback#frag",
    "https://claude.ai/*",
    "http://0.0.0.0:8080/cb",
  ];
  for (const bad of badUris) {
    const r = await fetch(`${srv.base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Bad", redirect_uris: [bad] }),
    });
    assert.equal(r.status, 400, `DCR must reject ${bad}`);
  }

  const goodReg = await fetch(`${srv.base}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Loopback & HTTPS",
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback", "http://127.0.0.1:43210/callback", "http://localhost:43211/callback"],
    }),
  });
  assert.equal(goodReg.status, 201);
  const regClient = await goodReg.json();

  // 3. Fail-closed /oauth/authorize (never redirect to unregistered redirect_uri; require S256)
  const badRedirectRes = await fetch(
    `${srv.base}/oauth/authorize?client_id=${encodeURIComponent(regClient.client_id)}&redirect_uri=${encodeURIComponent("https://evil.example.com/cb")}&response_type=code&code_challenge=${"a".repeat(43)}&code_challenge_method=S256`,
    { redirect: "manual" }
  );
  assert.equal(badRedirectRes.status, 400);
  assert.equal(badRedirectRes.headers.get("location"), null);

  const plainPkceRes = await fetch(
    `${srv.base}/oauth/authorize?client_id=${encodeURIComponent(regClient.client_id)}&redirect_uri=${encodeURIComponent("https://claude.ai/api/mcp/auth_callback")}&response_type=code&code_challenge=${"a".repeat(43)}&code_challenge_method=plain`,
    { redirect: "manual" }
  );
  assert.equal(plainPkceRes.status, 400);

  // 4. CSRF rejected on POST /oauth/authorize
  const csrfFail = await fetch(`${srv.base}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: srv.base },
    body: new URLSearchParams({
      csrf_token: "forged-token",
      client_id: regClient.client_id,
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      response_type: "code",
      code_challenge: "a".repeat(43),
      code_challenge_method: "S256",
      action: "shadow",
    }).toString(),
  });
  assert.equal(csrfFail.status, 403);

  // 5. Full 1-Tap shadow account OAuth flow
  const flow = await doShadowOAuthFlow(srv.base);

  // Shadow account has isShadow=true and 0 AI credits
  const meRes = await fetch(`${srv.base}/api/me`, { headers: { Cookie: flow.jar.header() } });
  assert.equal(meRes.status, 200);
  const me = await meRes.json();
  assert.equal(me.isShadow, true);
  assert.equal(me.aiCredits.totalCredits, 0);
  assert.equal(me.aiCredits.blockReason, "shadow_account_no_credits");

  // Verify SQLite never stores plaintext codes or tokens!
  const db = new DatabaseSync(path.join(srv.dataDir, "bojin.db"), { readOnly: true });
  const codes = db.prepare("SELECT code_hash FROM oauth_codes").all();
  const atRows = db.prepare("SELECT token_hash FROM oauth_tokens").all();
  const rtRows = db.prepare("SELECT token_hash FROM oauth_refresh_tokens").all();
  assert.ok(codes.length >= 1 && codes.every(r => r.code_hash !== flow.code && /^[0-9a-f]{64}$/.test(r.code_hash)));
  assert.ok(atRows.length >= 1 && atRows.every(r => r.token_hash !== flow.tokens.access_token && /^[0-9a-f]{64}$/.test(r.token_hash)));
  assert.ok(rtRows.length >= 1 && rtRows.every(r => r.token_hash !== flow.tokens.refresh_token && /^[0-9a-f]{64}$/.test(r.token_hash)));
  db.close();

  // Verify token works on /mcp before replay
  const pingOk = await mcpCall(srv.base, flow.tokens.access_token, "ping");
  assert.equal(pingOk.status, 200);

  // 6. Code replay MUST fail AND immediately revoke issued tokens per OAuth 2.1!
  const replay = await fetch(`${srv.base}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: flow.client.client_id,
      code: flow.code,
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      code_verifier: flow.verifier,
    }).toString(),
  });
  assert.equal(replay.status, 400);
  const pingRevoked = await mcpCall(srv.base, flow.tokens.access_token, "ping");
  assert.equal(pingRevoked.status, 401);

  // 7. Refresh token rotation & replay revocation
  const flow2 = await doShadowOAuthFlow(srv.base);
  const rotRes = await fetch(`${srv.base}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "refresh_token",
      client_id: flow2.client.client_id,
      refresh_token: flow2.tokens.refresh_token,
    }),
  });
  assert.equal(rotRes.status, 200);
  const rotated = await rotRes.json();
  assert.notEqual(rotated.access_token, flow2.tokens.access_token);
  assert.notEqual(rotated.refresh_token, flow2.tokens.refresh_token);
  assert.equal((await mcpCall(srv.base, flow2.tokens.access_token, "ping")).status, 401, "old access token revoked on rotation");
  assert.equal((await mcpCall(srv.base, rotated.access_token, "ping")).status, 200, "rotated access token active");

  // Replaying old refresh token revokes the entire grant (including rotated access token)
  const rtReplay = await fetch(`${srv.base}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "refresh_token",
      client_id: flow2.client.client_id,
      refresh_token: flow2.tokens.refresh_token,
    }),
  });
  assert.equal(rtReplay.status, 400);
  assert.equal((await mcpCall(srv.base, rotated.access_token, "ping")).status, 401);
});

test("MCP 8 tools, OpenAPI 3.1 parity, feedback surface tagging, and milestone-only PWA hints", { timeout: 30000 }, async t => {
  const srv = await startServer(t);

  // Unauthenticated /mcp returns 401 JSON with WWW-Authenticate resource_metadata
  const unauthMcp = await fetch(`${srv.base}/mcp`);
  assert.equal(unauthMcp.status, 401);
  assert.match(unauthMcp.headers.get("content-type"), /application\/json/i);
  assert.match(unauthMcp.headers.get("www-authenticate"), /Bearer resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource"/);

  // OpenAPI 3.1 spec
  const oapiRes = await fetch(`${srv.base}/openapi.json`);
  assert.equal(oapiRes.status, 200);
  const oapi = await oapiRes.json();
  assert.equal(oapi.openapi, "3.1.0");
  assert.ok(oapi.info.termsOfService.endsWith("/terms.html"));
  assert.ok(oapi.externalDocs.url.endsWith("/privacy.html"));
  assert.equal(Object.keys(oapi.paths).length, 8);

  const flow = await doShadowOAuthFlow(srv.base);
  const tok = flow.tokens.access_token;

  // initialize + tools/list
  const initRes = await mcpCall(srv.base, tok, "initialize", { protocolVersion: "2025-03-26" });
  assert.equal(initRes.status, 200);
  assert.equal(initRes.body.result.protocolVersion, "2025-03-26");
  const listRes = await mcpCall(srv.base, tok, "tools/list");
  assert.equal(listRes.body.result.tools.length, 8);

  // Tool 1: log_checkin works on fresh shadow account (lb lossless conversion)
  const c1 = await mcpCall(srv.base, tok, "tools/call", {
    name: "log_checkin",
    arguments: { weight: 165, unit: "lb", steps: 9200, date: "2026-12-20" },
  });
  assert.equal(c1.body.result.isError, false);
  const c1Data = c1.body.result.structuredContent;
  assert.equal(c1Data.weightKg, 74.8427);
  assert.equal(c1Data.weightDisplay, 165);
  assert.equal(c1Data.pwaHint, undefined, "no spam hint on call 1");
  assert.ok(c1Data.receiptUrl.startsWith(`${srv.base}/r/`));

  // Tool 3 before profile setup: rookie preview
  const wPreview = await mcpCall(srv.base, tok, "tools/call", { name: "get_today_workout", arguments: { date: "2026-12-20" } });
  assert.equal(wPreview.body.result.structuredContent.profileInitialized, false);
  assert.ok(wPreview.body.result.structuredContent.exercises.length >= 4);

  // Tool 7: apply_plan_adjustment initializes profile & computes targets
  const planAdj = await mcpCall(srv.base, tok, "tools/call", {
    name: "apply_plan_adjustment",
    arguments: { sex: "m", age: 30, heightCm: 178, weight: 75, weightUnit: "kg", goal: "cut", scheduleMode: "flexible" },
  });
  assert.equal(planAdj.body.result.structuredContent.initialized, true);
  assert.ok(planAdj.body.result.structuredContent.targets.kcal > 1400);

  // Second adjustment saves undo snapshot
  const planAdj2 = await mcpCall(srv.base, tok, "tools/call", {
    name: "apply_plan_adjustment",
    arguments: { kcalAdjust: -100, exerciseSwap: { from: "侧平举", to: "绳索侧平举" } },
  });
  assert.ok(planAdj2.body.result.structuredContent.snapshotId);

  // Tool 2: log_meal_macros + milestone #3 only on 5th meal log
  for (let i = 1; i <= 6; i++) {
    const slot = i === 1 ? "breakfast" : i === 2 ? "lunch" : "snack";
    const mRes = await mcpCall(srv.base, tok, "tools/call", {
      name: "log_meal_macros",
      arguments: { slot, name: `Meal ${i}`, kcal: 420, proteinG: 35, carbsG: 40, fatG: 12, date: "2026-12-20" },
    });
    const md = mRes.body.result.structuredContent;
    if (i === 5) assert.ok(md.pwaHint, "5th meal log should emit milestone hint");
    else assert.equal(md.pwaHint, undefined, `meal log #${i} must NOT emit spam hint`);
    if (i >= 2) assert.equal(md.isComplete, true, "2 distinct main meals marks day complete");
  }

  // Tool 4: log_workout_sets (multi-exercise calls 1, 2, 3, 4 -> milestone #1 ONLY on call 3 + PR detection)
  const w1 = await mcpCall(srv.base, tok, "tools/call", {
    name: "log_workout_sets",
    arguments: {
      date: "2026-12-18",
      sessionKey: "push",
      exercises: [
        { name: "平板杠铃卧推", sets: [{ weight: 80, reps: 5 }, { weight: 80, reps: 5 }], note: "Bench pin 4" },
        { name: "侧平举", sets: [{ weight: 10, reps: 12 }] },
      ],
      cardio: { modality: "incline_walk", minutes: 20, intensity: "mod" },
    },
  });
  assert.equal(w1.body.result.structuredContent.pwaHint, undefined, "workout 1: no hint");
  assert.ok(w1.body.result.structuredContent.cardio.kcal > 50);

  const w2 = await mcpCall(srv.base, tok, "tools/call", {
    name: "log_workout_sets",
    arguments: {
      date: "2026-12-19",
      sessionKey: "pull",
      exercises: [
        { name: "硬拉", sets: [{ weight: 100, reps: 5 }] },
        { name: "面拉", sets: [{ weight: 20, reps: 15 }] },
      ],
    },
  });
  assert.equal(w2.body.result.structuredContent.pwaHint, undefined, "workout 2: no hint");

  const w3 = await mcpCall(srv.base, tok, "tools/call", {
    name: "log_workout_sets",
    arguments: {
      date: "2026-12-20",
      sessionKey: "push",
      exercises: [
        { name: "平板杠铃卧推", sets: [{ weight: 85, reps: 6 }] },
        { name: "侧平举", sets: [{ weight: 10, reps: 12 }] },
      ],
    },
  });
  const w3d = w3.body.result.structuredContent;
  assert.equal(w3d.prs.length, 1, "85x6 over 80x5 must trigger PR");
  assert.equal(w3d.prs[0].exercise, "平板杠铃卧推");
  assert.ok(w3d.pwaHint, "3rd multi-exercise workout emits milestone hint (within 2/week cap)");

  // Now 2 hints have been emitted in this 7-day window (meal #5 + workout #3), so even another PR must respect the <=2/week cap!
  const w4 = await mcpCall(srv.base, tok, "tools/call", {
    name: "log_workout_sets",
    arguments: {
      date: "2026-12-21",
      sessionKey: "legs",
      exercises: [
        { name: "平板杠铃卧推", sets: [{ weight: 90, reps: 6 }] },
        { name: "罗马尼亚硬拉", sets: [{ weight: 80, reps: 8 }] },
      ],
    },
  });
  assert.equal(w4.body.result.structuredContent.prs.length, 1);
  assert.equal(w4.body.result.structuredContent.pwaHint, undefined, "4th workout must respect weekly cap (<=2 hints/week)");

  // Tool 3 after profile + note + swap: returns personalized plan
  const todayRes = await fetch(`${srv.base}/api/connector/v1/workout/today?date=2026-12-22&sessionKey=push`, {
    headers: { Authorization: `Bearer ${tok}` },
  });
  assert.equal(todayRes.status, 200);
  const todayData = await todayRes.json();
  assert.equal(todayData.profileInitialized, true);
  const benchEx = todayData.exercises.find(e => e.name === "平板杠铃卧推");
  assert.equal(benchEx.personalNote, "Bench pin 4");
  assert.ok(todayData.exercises.some(e => e.name === "绳索侧平举"), "exerciseSwap applied");

  // Tool 5 & Tool 6: progress summary & 14d review context
  const progRes = await mcpCall(srv.base, tok, "tools/call", { name: "get_progress_summary", arguments: { days: 14, endDate: "2026-12-21" } });
  assert.equal(progRes.body.result.structuredContent.training.workoutDays, 4);
  assert.equal(progRes.body.result.structuredContent.nutrition.completeMealDays, 1);

  const revRes = await fetch(`${srv.base}/api/connector/v1/review-context?endDate=2026-12-21`, {
    headers: { Authorization: `Bearer ${tok}` },
  });
  assert.equal(revRes.status, 200);
  const revData = await revRes.json();
  assert.ok(revData.coachingRules.methodology.includes("Bigger, Leaner, Stronger"));
  assert.ok(revData.dailyRecords.length >= 4);

  // Tool 8: submit_feedback surface tagging (mcp, connector, cli, pwa)
  const fbMcp = await mcpCall(srv.base, tok, "tools/call", {
    name: "submit_feedback",
    arguments: { kind: "feature", message: "MCP feedback test", page: "mcp" },
  });
  assert.equal(fbMcp.body.result.structuredContent.surface, "mcp");

  const fbConnRes = await fetch(`${srv.base}/api/connector/v1/feedback`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "ux", message: "Connector REST feedback" }),
  });
  assert.equal(fbConnRes.status, 200);
  const fbConn = await fbConnRes.json();
  assert.equal(fbConn.surface, "connector");

  const fbCliRes = await fetch(`${srv.base}/api/connector/v1/feedback`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json", "X-LeanRitual-Client": "cli" },
    body: JSON.stringify({ kind: "praise", message: "CLI feedback" }),
  });
  assert.equal(fbCliRes.status, 200);
  const fbCli = await fbCliRes.json();
  assert.equal(fbCli.surface, "cli");

  const fbPwaRes = await fetch(`${srv.base}/api/feedback`, {
    method: "POST",
    headers: { Cookie: flow.jar.header(), "X-Bojin": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ type: "idea", message: "PWA in-app feedback" }),
  });
  assert.equal(fbPwaRes.status, 201);
  const fbPwa = await fbPwaRes.json();
  assert.equal(fbPwa.surface, "pwa");

  const db = new DatabaseSync(path.join(srv.dataDir, "bojin.db"), { readOnly: true });
  const rows = db.prepare("SELECT id, surface FROM feedback").all();
  const byId = Object.fromEntries(rows.map(r => [r.id, r.surface]));
  assert.equal(byId[fbMcp.body.result.structuredContent.id], "mcp");
  assert.equal(byId[fbConn.id], "connector");
  assert.equal(byId[fbCli.id], "cli");
  assert.equal(byId[fbPwa.id], "pwa");
  db.close();
});

test("Receipt deep-links (303 no-referrer, single-use), shadow in-place claim (100 credits), and atomic shadow merge with OAuth token re-pointing", { timeout: 30000 }, async t => {
  const srv = await startServer(t);

  // A. Receipt deep-link: no session -> sets session cookie, Referrer-Policy: no-referrer, 303 -> /#progress, single-use replay -> 410
  const flowA = await doShadowOAuthFlow(srv.base);
  const cRes = await mcpCall(srv.base, flowA.tokens.access_token, "tools/call", {
    name: "log_checkin",
    arguments: { weight: 72.5, date: "2026-12-22" },
  });
  const receiptUrl = cRes.body.result.structuredContent.receiptUrl;
  const rJar = new CookieJar();
  const r1 = await fetch(receiptUrl, { redirect: "manual" });
  assert.equal(r1.status, 303);
  assert.equal(r1.headers.get("location"), "/#progress");
  assert.equal(r1.headers.get("referrer-policy"), "no-referrer");
  rJar.ingest(r1);
  const rMe = await fetch(`${srv.base}/api/me`, { headers: { Cookie: rJar.header() } });
  assert.equal(rMe.status, 200);
  assert.equal((await rMe.json()).isShadow, true);

  // Replay rejected 410
  const r2 = await fetch(receiptUrl, { redirect: "manual" });
  assert.equal(r2.status, 410);

  // B. Shadow account in-place upgrade via bind-email -> unlocks 100 free AI credits!
  const bindRes = await fetch(`${srv.base}/api/account/bind-email`, {
    method: "POST",
    headers: { Cookie: rJar.header(), "X-Bojin": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ email: "claimed-shadow@example.com", lang: "en" }),
  });
  assert.equal(bindRes.status, 200);
  const mailDir = path.join(srv.dataDir, "mail");
  const mailFile = fs.readdirSync(mailDir).sort().at(-1);
  const mailBody = fs.readFileSync(path.join(mailDir, mailFile), "utf8");
  const verifyMatch = mailBody.match(/\/api\/auth\/verify-bind-email\?token=([A-Za-z0-9_-]+)/);
  assert.ok(verifyMatch, "verification link sent");
  const vRes = await fetch(`${srv.base}${verifyMatch[0]}`, { redirect: "manual" });
  assert.equal(vRes.status, 302);
  assert.equal(vRes.headers.get("location"), "/?verified=1");

  const upgradedMe = await (await fetch(`${srv.base}/api/me`, { headers: { Cookie: rJar.header() } })).json();
  assert.equal(upgradedMe.isShadow, false);
  assert.equal(upgradedMe.email, "claimed-shadow@example.com");
  assert.equal(upgradedMe.emailVerified, true);
  assert.equal(upgradedMe.aiCredits.totalCredits, 100);

  // C. Receipt deep-link clicked while ALREADY signed into a DIFFERENT verified account -> safe merge prompt -> merges data & re-points OAuth tokens!
  const verified = await signUpEmailUser(srv.base, "existing-real@example.com", "StrongPass1234!", "Real Lifter");
  const flowB = await doShadowOAuthFlow(srv.base);
  const bCheckin = await mcpCall(srv.base, flowB.tokens.access_token, "tools/call", {
    name: "log_checkin",
    arguments: { weight: 78.4, steps: 10500, date: "2026-12-23" },
  });
  const bReceipt = bCheckin.body.result.structuredContent.receiptUrl;

  // Clicking shadow receipt while logged in as verified user MUST NOT log verified user out!
  const mergePromptRes = await fetch(bReceipt, { redirect: "manual", headers: { Cookie: verified.jar.header() } });
  assert.equal(mergePromptRes.status, 200);
  assert.equal(mergePromptRes.headers.get("referrer-policy"), "no-referrer");
  verified.jar.ingest(mergePromptRes);
  const mergeHtml = await mergePromptRes.text();
  assert.ok(mergeHtml.includes("receipt-merge-btn"));
  const mergeCsrf = extractHidden(mergeHtml, "csrf_token");
  assert.ok(mergeCsrf);

  // Confirm merge via POST /r/<token>/merge
  const mergePost = await fetch(`${bReceipt}/merge`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: verified.jar.header(), Origin: srv.base },
    body: new URLSearchParams({ csrf_token: mergeCsrf, action: "merge", lang: "en" }).toString(),
  });
  assert.equal(mergePost.status, 303);
  assert.equal(mergePost.headers.get("location"), "/?merged=1#progress");

  // Verify shadow data is now inside verified user's docs
  const docRes = await fetch(`${srv.base}/api/doc?path=${encodeURIComponent(`data/users/${verified.me.id}/app/days/2026-12-23`)}`, {
    headers: { Cookie: verified.jar.header() },
  });
  assert.equal(docRes.status, 200);
  const docJson = await docRes.json();
  assert.equal(docJson.exists, true);
  assert.equal(docJson.data.checkin.weight, 78.4);

  // CRITICAL: live MCP Bearer token from Shadow B MUST continue working seamlessly on Verified account!
  const afterMergeMcp = await mcpCall(srv.base, flowB.tokens.access_token, "tools/call", {
    name: "log_meal_macros",
    arguments: { slot: "dinner", name: "Steak & Rice", kcal: 700, proteinG: 55, date: "2026-12-23" },
  });
  assert.equal(afterMergeMcp.status, 200);
  assert.equal(afterMergeMcp.body.result.isError, false);
  const docAfter = await (await fetch(`${srv.base}/api/doc?path=${encodeURIComponent(`data/users/${verified.me.id}/app/days/2026-12-23`)}`, {
    headers: { Cookie: verified.jar.header() },
  })).json();
  assert.equal(docAfter.data.meals.length, 1);
  assert.equal(docAfter.data.meals[0].text, "Steak & Rice");

  // D. Direct in-app POST /api/account/merge-shadow from shadow session into existing verified account
  const flowC = await doShadowOAuthFlow(srv.base);
  await mcpCall(srv.base, flowC.tokens.access_token, "tools/call", {
    name: "log_checkin",
    arguments: { weight: 77.9, date: "2026-12-24" },
  });
  const mergeApi = await fetch(`${srv.base}/api/account/merge-shadow`, {
    method: "POST",
    headers: { Cookie: flowC.jar.header(), "X-Bojin": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ identifier: "existing-real@example.com", password: "StrongPass1234!" }),
  });
  assert.equal(mergeApi.status, 200);
  flowC.jar.ingest(mergeApi);
  const swappedMe = await (await fetch(`${srv.base}/api/me`, { headers: { Cookie: flowC.jar.header() } })).json();
  assert.equal(swappedMe.id, verified.me.id);
  assert.equal(swappedMe.isShadow, false);
  const doc24 = await (await fetch(`${srv.base}/api/doc?path=${encodeURIComponent(`data/users/${verified.me.id}/app/days/2026-12-24`)}`, {
    headers: { Cookie: flowC.jar.header() },
  })).json();
  assert.equal(doc24.data.checkin.weight, 77.9);
  // Shadow C's live OAuth token also continues working on Verified account!
  assert.equal((await mcpCall(srv.base, flowC.tokens.access_token, "ping")).status, 200);
});

test("CLI end-to-end execution (0600 creds, checkin, meal, today, log, progress, feedback surface=cli, stdio mcp proxy) + live exposure probe", { timeout: 30000 }, async t => {
  const srv = await startServer(t);
  const flow = await doShadowOAuthFlow(srv.base);
  const cfgPath = path.join(srv.dir, "cli-creds", "credentials.json");

  const runCli = (args, input = undefined) => spawnSync(process.execPath, [path.join(ROOT, "bin/leanritual.js"), ...args], {
    cwd: ROOT,
    encoding: "utf8",
    input,
    timeout: 10000,
    env: { ...process.env, LEANRITUAL_CONFIG: cfgPath, LEANRITUAL_BASE_URL: srv.base },
  });

  assert.equal(runCli(["--version"]).status, 0);
  assert.match(runCli(["--help"]).stdout, /leanritual/);

  // Save token via CLI and assert strict 0600 file permissions
  const loginRes = runCli(["auth", "login", "--token", flow.tokens.access_token, "--json"]);
  assert.equal(loginRes.status, 0, loginRes.stderr);
  const st = fs.statSync(cfgPath);
  assert.equal(st.mode & 0o777, 0o600, "CLI credentials file must have 0600 permissions");

  assert.equal(runCli(["auth", "status"]).status, 0);

  const ci = runCli(["checkin", "74.2", "--unit", "kg", "--steps", "8800", "--date", "2026-12-25", "--json"]);
  assert.equal(ci.status, 0, ci.stderr);
  assert.equal(JSON.parse(ci.stdout).weightKg, 74.2);

  const ml = runCli(["meal", "--slot", "lunch", "--name", "Salmon Bowl", "--kcal", "620", "--protein", "46", "--date", "2026-12-25", "--json"]);
  assert.equal(ml.status, 0, ml.stderr);
  assert.equal(JSON.parse(ml.stdout).meal.kcal, 620);

  const td = runCli(["today", "--date", "2026-12-25", "--json"]);
  assert.equal(td.status, 0, td.stderr);
  assert.ok(JSON.parse(td.stdout).exercises.length >= 4);

  const lg = runCli(["log", "Barbell Bench Press", "80x6", "80x6", "--unit", "kg", "--date", "2026-12-25", "--json"]);
  assert.equal(lg.status, 0, lg.stderr);
  assert.equal(JSON.parse(lg.stdout).totalSets, 2);

  const pg = runCli(["progress", "--json"]);
  assert.equal(pg.status, 0, pg.stderr);
  assert.equal(JSON.parse(pg.stdout).ok, true);

  const fb = runCli(["feedback", "CLI works great!", "--kind", "praise", "--json"]);
  assert.equal(fb.status, 0, fb.stderr);
  const fbJson = JSON.parse(fb.stdout);
  assert.equal(fbJson.surface, "cli");

  const db = new DatabaseSync(path.join(srv.dataDir, "bojin.db"), { readOnly: true });
  const fbRow = db.prepare("SELECT surface FROM feedback WHERE id = ?").get(fbJson.id);
  assert.equal(fbRow.surface, "cli");
  db.close();

  // stdio MCP proxy
  const mcpStdio = runCli(["mcp"], `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
  assert.equal(mcpStdio.status, 0, mcpStdio.stderr);
  const lines = mcpStdio.stdout.trim().split("\n").map(l => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[1].result.tools.length, 8);

  // Live exposure probe against local ephemeral server!
  const probe = spawnSync("python3", ["scripts/verify_exposure_contract.py", "probe", "--repo", ".", "--base-url", srv.base], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(probe.status, 0, `Exposure probe failed:\n${probe.stdout}\n${probe.stderr}`);
});

test("Playwright 390x844 + axe-core E2E: /oauth/authorize (zh & en) and shadow-account claim/merge banner in app/index.html", { timeout: 60000 }, async t => {
  const pw = loadPlaywright();
  if (!pw) {
    t.skip("Playwright Chromium not installed in this environment");
    return;
  }
  const srv = await startServer(t);
  const axeSource = fs.readFileSync(AXE_PATH, "utf8");

  // Register a client with a local loopback redirect
  const redirectUri = "http://127.0.0.1:49999/callback";
  const reg = await (await fetch(`${srv.base}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Claude Desktop", redirect_uris: [redirectUri] }),
  })).json();
  const { challenge } = makePkce();

  const browser = await pw.chromium.launch({ executablePath: pw.executablePath, headless: true });
  t.after(() => browser.close());

  for (const lang of ["zh", "en"]) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: lang === "en" ? "en-US" : "zh-CN" });
    const page = await context.newPage();
    const errors = [];
    page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
    page.on("pageerror", e => errors.push(e.message));
    const authUrl = `${srv.base}/oauth/authorize?client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=fitness:read+fitness:write&state=s1&code_challenge=${challenge}&code_challenge_method=S256&lang=${lang}`;
    await page.goto(authUrl, { waitUntil: "networkidle" });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.equal(overflow, 0, `/oauth/authorize ${lang} horizontal overflow: ${overflow}px`);
    assert.deepEqual(errors, [], `/oauth/authorize ${lang} console/page errors`);
    await assertAxeClean(context, page, axeSource, `/oauth/authorize (${lang})`);
    await context.close();
  }

  // Click 1-Tap shadow creation, then open receipt link in browser and audit #shadow-claim-banner in zh & en!
  const flow = await doShadowOAuthFlow(srv.base);
  await mcpCall(srv.base, flow.tokens.access_token, "tools/call", {
    name: "apply_plan_adjustment",
    arguments: { sex: "m", age: 29, heightCm: 176, weight: 74, weightUnit: "kg", goal: "cut" },
  });

  for (const lang of ["zh", "en"]) {
    const ci = await mcpCall(srv.base, flow.tokens.access_token, "tools/call", {
      name: "log_checkin",
      arguments: { weight: 73.8, date: "2026-12-26" },
    });
    const receiptUrl = ci.body.result.structuredContent.receiptUrl;
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: lang === "en" ? "en-US" : "zh-CN" });
    const page = await context.newPage();
    const errors = [];
    page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
    page.on("pageerror", e => errors.push(e.message));
    await page.goto(receiptUrl, { waitUntil: "networkidle" });
    await page.waitForSelector("#shadow-claim-banner", { timeout: 10000 });
    await page.evaluate(l => {
      try { localStorage.setItem("bj-lang", l); } catch {}
    }, lang);
    await page.goto(`${srv.base}/?lang=${lang}#progress`, { waitUntil: "networkidle" });
    await page.waitForSelector("#shadow-claim-banner", { timeout: 10000 });

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.equal(overflow, 0, `app shadow banner ${lang} horizontal overflow: ${overflow}px`);
    assert.deepEqual(errors, [], `app shadow banner ${lang} console/page errors`);
    await assertAxeClean(context, page, axeSource, `app shadow banner (${lang})`);
    await context.close();
  }
});
