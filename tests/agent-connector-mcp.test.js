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

async function doOAuthFlow(base, {
  redirectUri = "https://claude.ai/api/mcp/auth_callback",
  clientName = "Claude Test",
  scope = "fitness:read fitness:write feedback:write",
  existingJar = null,
  action = "shadow",
} = {}) {
  const regRes = await fetch(`${base}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: clientName, redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
  });
  assert.equal(regRes.status, 201);
  const client = await regRes.json();
  const { verifier, challenge } = makePkce();
  const state = "st_" + crypto.randomBytes(8).toString("hex");
  const jar = existingJar || new CookieJar();

  const authUrl = new URL(`${base}/oauth/authorize`);
  authUrl.searchParams.set("client_id", client.client_id);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", scope);
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");

  const getAuth = await fetch(authUrl, { redirect: "manual", headers: jar.header() ? { Cookie: jar.header() } : {} });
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
    scope,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    lang: "en",
    action,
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
  return { client, code, verifier, tokens, jar, html };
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

test("OAuth 2.1 discovery, DCR redirect_uri security (including @ authority), PKCE S256, CSRF, hashed storage, replay revocation & rotation", { timeout: 30000 }, async t => {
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

  // 2. DCR redirect_uri validation (including empty userinfo https://@evil.com/cb)
  const badUris = [
    "javascript:alert(1)",
    "data:text/html,hi",
    "http://evil.example.com/callback",
    "https://claude.ai/callback#frag",
    "https://claude.ai/*",
    "http://0.0.0.0:8080/cb",
    "https://leanritual.app@evil.com/cb",
    "https://@evil.com/cb",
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

  // 5. Full 1-Tap shadow account OAuth flow (mints lr_shadow_owner_proof cookie)
  const flow = await doOAuthFlow(srv.base);
  assert.ok(flow.jar.map.has("lr_shadow_owner_proof"), "1-tap shadow creation must issue lr_shadow_owner_proof cookie");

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

  assert.equal((await mcpCall(srv.base, flow.tokens.access_token, "ping")).status, 200);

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
  assert.equal((await mcpCall(srv.base, flow.tokens.access_token, "ping")).status, 401);

  // 7. Refresh token rotation & replay revocation
  const flow2 = await doOAuthFlow(srv.base);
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
  assert.equal((await mcpCall(srv.base, flow2.tokens.access_token, "ping")).status, 401);
  assert.equal((await mcpCall(srv.base, rotated.access_token, "ping")).status, 200);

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

test("Security regressions: P0-1 cross-user /r/<token> phishing blocked, P0-2 verified/handoff session isolation, P1-1 scope enforcement, P1-2 coercion/proto, P1-3 batch cap, P2 consent & feedback spoof", { timeout: 30000 }, async t => {
  const srv = await startServer(t);

  // --- P0-1 Variant 1: Cross-user /r/<token> phishing in Victim's logged-in browser ---
  const victim = await signUpEmailUser(srv.base, "victim@example.com", "VictimPass1234!", "Victim");
  // Seed private victim data
  await fetch(`${srv.base}/api/doc?path=${encodeURIComponent(`data/users/${victim.me.id}/app/days/2026-12-23`)}`, {
    method: "PUT",
    headers: { Cookie: victim.jar.header(), "X-Bojin": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ data: { date: "2026-12-23", meals: [], checkin: { weight: 66.6, note: "victim private note" } } }),
  });

  const attacker = await doOAuthFlow(srv.base);
  const attCheckin = await mcpCall(srv.base, attacker.tokens.access_token, "tools/call", {
    name: "log_checkin",
    arguments: { weight: 80.1, date: "2026-12-23" },
  });
  const attackerReceipt = attCheckin.body.result.structuredContent.receiptUrl;
  assert.ok(attackerReceipt.startsWith(`${srv.base}/r/`));

  // Victim clicks attacker's receipt link while signed into victim_V
  const phishGet = await fetch(attackerReceipt, { redirect: "manual", headers: { Cookie: victim.jar.header() } });
  assert.equal(phishGet.status, 409, "cross-account /r/<token> must return 409 isolation page");
  assert.equal(phishGet.headers.get("set-cookie"), null, "must never overwrite or stage cookies onto Victim");
  const phishHtml = await phishGet.text();
  assert.ok(!phishHtml.includes("receipt-merge-btn"), "must never offer cross-account merge button on /r/<token>");

  // Legacy /r/<token>/merge endpoint must no longer exist (403 without CSRF or 405 with X-Bojin)
  const phishPost = await fetch(`${attackerReceipt}/merge`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: victim.jar.header(), Origin: srv.base },
    body: "action=merge",
  });
  assert.ok([403, 404, 405].includes(phishPost.status));
  const phishPostCsrf = await fetch(`${attackerReceipt}/merge`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: victim.jar.header(), Origin: srv.base, "X-Bojin": "1" },
    body: "action=merge",
  });
  assert.ok([404, 405].includes(phishPostCsrf.status));

  // Attacker's Bearer token STILL only sees attacker's shadow data, NOT victim's 66.6!
  const attProg = await fetch(`${srv.base}/api/connector/v1/review-context?endDate=2026-12-23`, {
    headers: { Authorization: `Bearer ${attacker.tokens.access_token}` },
  });
  assert.equal(attProg.status, 200);
  const attRev = await attProg.json();
  assert.ok(!JSON.stringify(attRev).includes("66.6"), "attacker must never read victim weight");

  // --- P0-1 Variant 2 + P0-2: Unauthenticated Victim opens Attacker's /r/<token> -> handoff-restricted session ---
  const handoffJar = new CookieJar();
  const handoffRes = await fetch(attackerReceipt, { redirect: "manual" });
  assert.equal(handoffRes.status, 303);
  assert.equal(handoffRes.headers.get("referrer-policy"), "no-referrer");
  assert.equal(handoffRes.headers.get("location"), "/#progress");
  handoffJar.ingest(handoffRes);
  assert.equal(handoffJar.map.has("lr_shadow_owner_proof"), false, "/r/<token> MUST NEVER mint lr_shadow_owner_proof");

  // Handoff session MUST be blocked on /api/account/export, /api/ai, /api/auth/delete-user, and /api/account/merge-shadow!
  const meHandoff = await (await fetch(`${srv.base}/api/me`, { headers: { Cookie: handoffJar.header() } })).json();
  assert.equal(meHandoff.isShadow, true);
  assert.equal(meHandoff.isHandoff, true);

  assert.equal((await fetch(`${srv.base}/api/account/export`, { headers: { Cookie: handoffJar.header() } })).status, 403);
  assert.equal((await fetch(`${srv.base}/api/ai`, {
    method: "POST",
    headers: { Cookie: handoffJar.header(), "X-Bojin": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
  })).status, 403);
  assert.equal((await fetch(`${srv.base}/api/auth/delete-user`, {
    method: "POST",
    headers: { Cookie: handoffJar.header(), Origin: srv.base, "Content-Type": "application/json" },
    body: JSON.stringify({}),
  })).status, 403);
  const handoffMerge = await fetch(`${srv.base}/api/account/merge-shadow`, {
    method: "POST",
    headers: { Cookie: handoffJar.header(), "X-Bojin": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ identifier: "victim@example.com", password: "VictimPass1234!" }),
  });
  assert.equal(handoffMerge.status, 403, "handoff session without shadow_owner_proof cannot merge into existing account");
  assert.equal((await handoffMerge.json()).error, "shadow_owner_proof_required");

  // If unauthenticated victim claims that shadow account via Bind Email (without lr_shadow_owner_proof),
  // ALL preexisting Attacker OAuth tokens & refresh tokens MUST be revoked immediately!
  const bindRes = await fetch(`${srv.base}/api/account/bind-email`, {
    method: "POST",
    headers: { Cookie: handoffJar.header(), "X-Bojin": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ email: "claimed-no-proof@example.com", lang: "en" }),
  });
  assert.equal(bindRes.status, 200);
  const mailDir = path.join(srv.dataDir, "mail");
  const mailFile = fs.readdirSync(mailDir).sort().at(-1);
  const verifyMatch = fs.readFileSync(path.join(mailDir, mailFile), "utf8").match(/\/api\/auth\/verify-bind-email\?token=([A-Za-z0-9_-]+)/);
  assert.ok(verifyMatch);
  const vRes = await fetch(`${srv.base}${verifyMatch[0]}`, { redirect: "manual", headers: { Cookie: handoffJar.header() } });
  assert.equal(vRes.status, 302);

  // Attacker's preexisting Bearer token AND refresh token MUST now be dead!
  assert.equal((await mcpCall(srv.base, attacker.tokens.access_token, "ping")).status, 401, "attacker access token revoked on cross-browser claim");
  const attRefresh = await fetch(`${srv.base}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grant_type: "refresh_token", client_id: attacker.client.client_id, refresh_token: attacker.tokens.refresh_token }),
  });
  assert.equal(attRefresh.status, 400, "attacker refresh token revoked on cross-browser claim");

  // --- P0-2: Verified user's OAuth token NEVER mints /r/<token> auto-login session ---
  const verifiedOAuth = await doOAuthFlow(srv.base, { existingJar: victim.jar, action: "approve" });
  const vCheckin = await mcpCall(srv.base, verifiedOAuth.tokens.access_token, "tools/call", {
    name: "log_checkin",
    arguments: { weight: 66.4, date: "2026-12-24" },
  });
  assert.equal(vCheckin.body.result.structuredContent.receiptUrl, `${srv.base}/#progress`, "verified user gets canonical deep-link, never /r/<token>");

  // Even if a receipt link row existed for a verified user, GET /r/<token> unauthenticated NEVER mints a session cookie
  const rawFakeToken = crypto.randomBytes(24).toString("base64url");
  const dbW = new DatabaseSync(path.join(srv.dataDir, "bojin.db"));
  dbW.prepare("INSERT INTO receipt_links (token_hash, uid, target_hash, expires_at, used_at, created_at) VALUES (?, ?, '#progress', ?, NULL, ?)")
    .run(crypto.createHash("sha256").update(rawFakeToken).digest("hex"), victim.me.id, Date.now() + 60000, new Date().toISOString());
  dbW.close();
  const verReceiptGet = await fetch(`${srv.base}/r/${rawFakeToken}`, { redirect: "manual" });
  assert.equal(verReceiptGet.status, 303);
  assert.equal(verReceiptGet.headers.get("location"), "/login.html?next=%2F%23progress");
  assert.equal(verReceiptGet.headers.get("set-cookie"), null, "verified user /r/<token> must never mint a session cookie");

  // --- P1-1: Strict OAuth Scope Enforcement & Accurate Consent UI ---
  const readOnlyFlow = await doOAuthFlow(srv.base, { scope: "fitness:read" });
  assert.ok(readOnlyFlow.html.includes("Read today"), "read-only consent shows read scope");
  assert.ok(!readOnlyFlow.html.includes("Submit product feedback"), "read-only consent must NOT show feedback scope");
  assert.ok(!readOnlyFlow.html.includes("Log body weight"), "read-only consent must NOT show write scope");

  // Read tool succeeds, and receipt link for read-only token is canonical (NO /r/<token>!)
  const roProg = await fetch(`${srv.base}/api/connector/v1/progress`, {
    headers: { Authorization: `Bearer ${readOnlyFlow.tokens.access_token}` },
  });
  assert.equal(roProg.status, 200);
  const roProgData = await roProg.json();
  assert.equal(roProgData.receiptUrl, `${srv.base}/#progress`, "read-only token must not mint /r/<token> handoff link");

  // Write & feedback tools MUST return 403 insufficient_scope on BOTH REST and MCP!
  const roWriteRest = await fetch(`${srv.base}/api/connector/v1/checkin`, {
    method: "POST",
    headers: { Authorization: `Bearer ${readOnlyFlow.tokens.access_token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ weight: 70 }),
  });
  assert.equal(roWriteRest.status, 403);
  assert.match(roWriteRest.headers.get("www-authenticate"), /insufficient_scope/);
  assert.equal((await roWriteRest.json()).error, "insufficient_scope");

  const roWriteMcp = await mcpCall(srv.base, readOnlyFlow.tokens.access_token, "tools/call", {
    name: "log_checkin",
    arguments: { weight: 70 },
  });
  assert.equal(roWriteMcp.status, 403);
  assert.equal(roWriteMcp.body.error_code, "insufficient_scope");

  const roFbRest = await fetch(`${srv.base}/api/connector/v1/feedback`, {
    method: "POST",
    headers: { Authorization: `Bearer ${readOnlyFlow.tokens.access_token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "bug", message: "blocked" }),
  });
  assert.equal(roFbRest.status, 403);

  // --- P1-2: Prototype-Key & null/Boolean Numeric Coercion Rejection ---
  const tok = verifiedOAuth.tokens.access_token;
  for (const [ep, payload] of [
    ["/api/connector/v1/plan/adjust", { exerciseSwap: { from: "__proto__", to: "Evil" } }],
    ["/api/connector/v1/plan/adjust", { exerciseSwap: { from: "Bench", to: "constructor" } }],
    ["/api/connector/v1/plan/adjust", { kcalAdjust: null }],
    ["/api/connector/v1/plan/adjust", { kcalAdjust: false }],
    ["/api/connector/v1/meals", { slot: "lunch", name: "Test", kcal: null, proteinG: "" }],
    ["/api/connector/v1/meals", { slot: "lunch", name: "Test", kcal: true, proteinG: 20 }],
    ["/api/connector/v1/checkin", { weight: null }],
    ["/api/connector/v1/checkin", { weight: true }],
    ["/api/connector/v1/workout/sets", { exercises: [{ name: "__proto__", sets: [{ weight: 50, reps: 5 }] }] }],
  ]) {
    const r = await fetch(`${srv.base}${ep}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    assert.equal(r.status, 400, `${ep} must reject ${JSON.stringify(payload)} with 400`);
  }

  // --- P1-3: Bounded /mcp JSON-RPC Batch Size ---
  const emptyBatch = await fetch(`${srv.base}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
    body: JSON.stringify([]),
  });
  assert.equal(emptyBatch.status, 400);
  const bigBatch = await fetch(`${srv.base}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
    body: JSON.stringify(Array.from({ length: 17 }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "ping" }))),
  });
  assert.equal(bigBatch.status, 400);
  const okBatch = await fetch(`${srv.base}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
    body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", id: 2, method: "ping" }]),
  });
  assert.equal(okBatch.status, 200);
  assert.equal((await okBatch.json()).length, 2);

  // --- P2-4: In-app /api/feedback cannot spoof surface ---
  const spoofFb = await fetch(`${srv.base}/api/feedback`, {
    method: "POST",
    headers: { Cookie: victim.jar.header(), "X-Bojin": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ type: "idea", message: "try spoof surface", surface: "cli" }),
  });
  assert.equal(spoofFb.status, 201);
  assert.equal((await spoofFb.json()).surface, "pwa");

  // --- P2-1: Unconsented verified user blocked on /mcp ---
  const authDb = new DatabaseSync(path.join(srv.dataDir, "auth.sqlite"));
  authDb.prepare("UPDATE user SET consentVersion = NULL, consentedAt = NULL WHERE id = ?").run(victim.me.id);
  authDb.close();
  const unconsentedMcp = await mcpCall(srv.base, tok, "ping");
  assert.equal(unconsentedMcp.status, 403);
  assert.equal(unconsentedMcp.body.error, "consent_required");
});

test("Round 2 security regressions: handoff session resists updateAge extension, hard-expires at 24h (401, never self-promotes), blocks assets, and is revoked across browsers on shadow claim", { timeout: 30000 }, async t => {
  const srv = await startServer(t);

  // 1. Create shadow account in Browser A (owner) and mint a /r/<token> receipt link
  const owner = await doOAuthFlow(srv.base);
  const ci1 = await mcpCall(srv.base, owner.tokens.access_token, "tools/call", {
    name: "log_checkin",
    arguments: { weight: 71.5, date: "2026-12-25" },
  });
  const receipt1 = ci1.body.result.structuredContent.receiptUrl;
  assert.ok(receipt1.startsWith(`${srv.base}/r/`));

  // Browser B opens /r/<token> -> receives 24h handoff session
  const hJar = new CookieJar();
  const r1 = await fetch(receipt1, { redirect: "manual" });
  assert.equal(r1.status, 303);
  hJar.ingest(r1);

  const inspectSessionExpiry = () => {
    const adb = new DatabaseSync(path.join(srv.dataDir, "auth.sqlite"), { readOnly: true });
    const rows = adb.prepare("SELECT token, expiresAt FROM session ORDER BY createdAt DESC").all();
    adb.close();
    return rows;
  };

  const beforeRows = inspectSessionExpiry();
  const handoffSessionRow = beforeRows[0];
  assert.ok(handoffSessionRow);
  const initialExpMs = Date.parse(handoffSessionRow.expiresAt);
  assert.ok(initialExpMs <= Date.now() + 25 * 3600 * 1000, "handoff session starts at <=24h TTL");

  // Call GET /api/me AND GET /api/auth/get-session (would normally trigger Better Auth updateAge to 7d!)
  const me1 = await fetch(`${srv.base}/api/me`, { headers: { Cookie: hJar.header() } });
  assert.equal(me1.status, 200);
  const me1Json = await me1.json();
  assert.equal(me1Json.isHandoff, true);

  const gs1 = await fetch(`${srv.base}/api/auth/get-session`, { headers: { Cookie: hJar.header() } });
  assert.equal(gs1.status, 200);

  // Verify session.expiresAt in auth.sqlite was NOT extended to 7 days by updateAge!
  const afterRows = inspectSessionExpiry();
  const afterRow = afterRows.find(r => r.token === handoffSessionRow.token);
  assert.ok(afterRow, "handoff session still exists while active");
  assert.ok(Date.parse(afterRow.expiresAt) <= Date.now() + 25 * 3600 * 1000, "Better Auth updateAge must NOT extend 24h handoff session to 7d");

  // Verify POST /api/assets is also blocked on handoff sessions (403)
  const assetRes = await fetch(`${srv.base}/api/assets`, {
    method: "POST",
    headers: { Cookie: hJar.header(), "X-Bojin": "1", "Content-Type": "image/png" },
    body: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  });
  assert.equal(assetRes.status, 403);
  assert.equal((await assetRes.json()).error, "handoff_session_restricted");

  // Simulate >24h elapsed (even with auth.sqlite session artificially extended to +6 days!)
  const adbW = new DatabaseSync(path.join(srv.dataDir, "auth.sqlite"));
  adbW.prepare("UPDATE session SET expiresAt = ? WHERE token = ?").run(new Date(Date.now() + 6 * 86400 * 1000).toISOString(), handoffSessionRow.token);
  adbW.close();
  const bdbW = new DatabaseSync(path.join(srv.dataDir, "bojin.db"));
  bdbW.prepare("UPDATE handoff_sessions SET expires_at = ? WHERE token_hash = ?")
    .run(Date.now() - 1000, crypto.createHash("sha256").update(handoffSessionRow.token).digest("hex"));
  bdbW.close();

  // At 24h+1s: MUST fail closed 401 (NEVER self-promoting to isHandoff: false or 200 /api/account/export!)
  assert.equal((await fetch(`${srv.base}/api/me`, { headers: { Cookie: hJar.header() } })).status, 401);
  assert.equal((await fetch(`${srv.base}/api/account/export`, { headers: { Cookie: hJar.header() } })).status, 401);
  const postExpireRows = inspectSessionExpiry();
  assert.equal(postExpireRows.some(r => r.token === handoffSessionRow.token), false, "expired handoff session must be deleted from auth.sqlite");

  // 2. Claiming shadow account immediately revokes any separate browser's pre-claim /r/<token> handoff session!
  const ci2 = await mcpCall(srv.base, owner.tokens.access_token, "tools/call", {
    name: "log_checkin",
    arguments: { weight: 71.2, date: "2026-12-26" },
  });
  const leakedJar = new CookieJar();
  const r2 = await fetch(ci2.body.result.structuredContent.receiptUrl, { redirect: "manual" });
  assert.equal(r2.status, 303);
  leakedJar.ingest(r2);
  assert.equal((await fetch(`${srv.base}/api/me`, { headers: { Cookie: leakedJar.header() } })).status, 200);

  // Legitimate owner in Browser A claims the shadow account via bind-email + verify
  const bindRes = await fetch(`${srv.base}/api/account/bind-email`, {
    method: "POST",
    headers: { Cookie: owner.jar.header(), "X-Bojin": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ email: "owner-claimed-r2@example.com", lang: "en" }),
  });
  assert.equal(bindRes.status, 200);
  const mailDir = path.join(srv.dataDir, "mail");
  const mailFile = fs.readdirSync(mailDir).sort().at(-1);
  const verifyMatch = fs.readFileSync(path.join(mailDir, mailFile), "utf8").match(/\/api\/auth\/verify-bind-email\?token=([A-Za-z0-9_-]+)/);
  assert.ok(verifyMatch);
  const vRes = await fetch(`${srv.base}${verifyMatch[0]}`, { redirect: "manual", headers: { Cookie: owner.jar.header() } });
  assert.equal(vRes.status, 302);

  // Browser A (legitimate owner) remains signed in as verified user with 100 credits
  const ownerMe = await (await fetch(`${srv.base}/api/me`, { headers: { Cookie: owner.jar.header() } })).json();
  assert.equal(ownerMe.isShadow, false);
  assert.equal(ownerMe.email, "owner-claimed-r2@example.com");
  assert.equal(ownerMe.aiCredits.totalCredits, 100);

  // Separate Browser B's pre-claim /r/<token> handoff session is IMMEDIATELY revoked (401)!
  assert.equal((await fetch(`${srv.base}/api/me`, { headers: { Cookie: leakedJar.header() } })).status, 401);
  assert.equal((await fetch(`${srv.base}/api/account/export`, { headers: { Cookie: leakedJar.header() } })).status, 401);
});

test("MCP 8 tools, OpenAPI 3.1 parity, feedback surface tagging, milestone-only PWA hints, and same-browser shadow merge/claim", { timeout: 30000 }, async t => {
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

  const flow = await doOAuthFlow(srv.base);
  const tok = flow.tokens.access_token;

  const initRes = await mcpCall(srv.base, tok, "initialize", { protocolVersion: "2025-03-26" });
  assert.equal(initRes.status, 200);
  const listRes = await mcpCall(srv.base, tok, "tools/list");
  assert.equal(listRes.body.result.tools.length, 8);

  // Tool 1: log_checkin (lb lossless conversion)
  const c1 = await mcpCall(srv.base, tok, "tools/call", {
    name: "log_checkin",
    arguments: { weight: 165, unit: "lb", steps: 9200, date: "2026-12-20" },
  });
  assert.equal(c1.body.result.isError, false);
  const c1Data = c1.body.result.structuredContent;
  assert.equal(c1Data.weightKg, 74.8427);
  assert.equal(c1Data.weightDisplay, 165);
  assert.equal(c1Data.pwaHint, undefined);
  assert.ok(c1Data.receiptUrl.startsWith(`${srv.base}/r/`));

  // Tool 3 before profile setup: rookie preview
  const wPreview = await mcpCall(srv.base, tok, "tools/call", { name: "get_today_workout", arguments: { date: "2026-12-20" } });
  assert.equal(wPreview.body.result.structuredContent.profileInitialized, false);

  // Tool 7: apply_plan_adjustment + undo snapshot
  const planAdj = await mcpCall(srv.base, tok, "tools/call", {
    name: "apply_plan_adjustment",
    arguments: { sex: "m", age: 30, heightCm: 178, weight: 75, weightUnit: "kg", goal: "cut", scheduleMode: "flexible" },
  });
  assert.equal(planAdj.body.result.structuredContent.initialized, true);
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
    if (i === 5) assert.ok(md.pwaHint);
    else assert.equal(md.pwaHint, undefined);
  }

  // Tool 4: log_workout_sets (calls 1..4 -> milestone #1 ONLY on call 3 + weekly cap <= 2)
  await mcpCall(srv.base, tok, "tools/call", {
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
  await mcpCall(srv.base, tok, "tools/call", {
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
  assert.equal(w3.body.result.structuredContent.prs.length, 1);
  assert.ok(w3.body.result.structuredContent.pwaHint);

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
  assert.equal(w4.body.result.structuredContent.pwaHint, undefined, "weekly hint cap enforced");

  // Tool 5 & 6
  const progRes = await mcpCall(srv.base, tok, "tools/call", { name: "get_progress_summary", arguments: { days: 14, endDate: "2026-12-21" } });
  assert.equal(progRes.body.result.structuredContent.training.workoutDays, 4);
  const revRes = await fetch(`${srv.base}/api/connector/v1/review-context?endDate=2026-12-21`, {
    headers: { Authorization: `Bearer ${tok}` },
  });
  assert.equal(revRes.status, 200);

  // Tool 8: feedback surface tagging
  const fbMcp = await mcpCall(srv.base, tok, "tools/call", { name: "submit_feedback", arguments: { kind: "feature", message: "MCP feedback works great" } });
  const fbConn = await (await fetch(`${srv.base}/api/connector/v1/feedback`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "ux", message: "Connector feedback works great" }),
  })).json();
  const fbCli = await (await fetch(`${srv.base}/api/connector/v1/feedback`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json", "X-LeanRitual-Client": "cli" },
    body: JSON.stringify({ kind: "praise", message: "CLI feedback works great" }),
  })).json();
  assert.equal(fbMcp.body.result.structuredContent.surface, "mcp");
  assert.equal(fbConn.surface, "connector");
  assert.equal(fbCli.surface, "cli");

  // Same-browser shadow merge (holding lr_shadow_owner_proof + fresh credentials) preserves same-owner OAuth token!
  const verified = await signUpEmailUser(srv.base, "owner-merge@example.com", "OwnerPass1234!", "Owner");
  const mergeRes = await fetch(`${srv.base}/api/account/merge-shadow`, {
    method: "POST",
    headers: { Cookie: flow.jar.header(), "X-Bojin": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ identifier: "owner-merge@example.com", password: "OwnerPass1234!" }),
  });
  assert.equal(mergeRes.status, 200);
  const mergeBody = await mergeRes.json();
  assert.equal(mergeBody.repointedTokens, 1, "same-browser shadow_owner_proof allows repointing same-owner grant");
  assert.equal((await mcpCall(srv.base, tok, "ping")).status, 200, "same-owner connector token continues working on merged verified account");

  // Same-browser shadow in-place claim via bind-email -> 100 credits AND preserves same-owner token!
  const flowClaim = await doOAuthFlow(srv.base);
  const bindRes = await fetch(`${srv.base}/api/account/bind-email`, {
    method: "POST",
    headers: { Cookie: flowClaim.jar.header(), "X-Bojin": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ email: "same-browser-claim@example.com", lang: "en" }),
  });
  assert.equal(bindRes.status, 200);
  const mailDir = path.join(srv.dataDir, "mail");
  const mailFile = fs.readdirSync(mailDir).sort().at(-1);
  const verifyMatch = fs.readFileSync(path.join(mailDir, mailFile), "utf8").match(/\/api\/auth\/verify-bind-email\?token=([A-Za-z0-9_-]+)/);
  await fetch(`${srv.base}${verifyMatch[0]}`, { redirect: "manual", headers: { Cookie: flowClaim.jar.header() } });
  const claimedMe = await (await fetch(`${srv.base}/api/me`, { headers: { Cookie: flowClaim.jar.header() } })).json();
  assert.equal(claimedMe.isShadow, false);
  assert.equal(claimedMe.aiCredits.totalCredits, 100);
  assert.equal((await mcpCall(srv.base, flowClaim.tokens.access_token, "ping")).status, 200, "same-browser claim preserves same-owner token");
});

test("CLI end-to-end execution (0600 creds, symlink rejection, refresh_token auto-refresh, --token-stdin, global-flag log --json, stdio mcp proxy) + live exposure probe", { timeout: 30000 }, async t => {
  const srv = await startServer(t);
  const flow = await doOAuthFlow(srv.base);
  const cfgPath = path.join(srv.dir, "cli-creds", "credentials.json");

  const runCli = (args, input = undefined, extraEnv = {}) => spawnSync(process.execPath, [path.join(ROOT, "bin/leanritual.js"), ...args], {
    cwd: ROOT,
    encoding: "utf8",
    input,
    timeout: 10000,
    env: { ...process.env, LEANRITUAL_CONFIG: cfgPath, LEANRITUAL_BASE_URL: srv.base, ...extraEnv },
  });

  assert.equal(runCli(["--version"]).status, 0);
  assert.match(runCli(["--help"]).stdout, /leanritual/);

  // P1-4: --token-stdin saves 0600 credentials
  const stdinLogin = runCli(["auth", "login", "--token-stdin", "--json"], `${flow.tokens.access_token}\n`);
  assert.equal(stdinLogin.status, 0, stdinLogin.stderr);
  assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);

  // P1-4: Symlink rejection for credential file and directory
  const targetFile = path.join(srv.dir, "victim-target.txt");
  fs.writeFileSync(targetFile, "secret\n");
  const symFile = path.join(srv.dir, "sym-creds.json");
  fs.symlinkSync(targetFile, symFile);
  const symRead = runCli(["auth", "status"], undefined, { LEANRITUAL_CONFIG: symFile });
  assert.notEqual(symRead.status, 0, "CLI must reject symlinked credentials file on read");
  assert.match(symRead.stderr, /symlink/i);
  const symWrite = runCli(["auth", "login", "--token", "abc"], undefined, { LEANRITUAL_CONFIG: symFile });
  assert.notEqual(symWrite.status, 0, "CLI must reject symlinked credentials file on write");
  assert.equal(fs.readFileSync(targetFile, "utf8"), "secret\n", "symlink target must remain untouched");

  const symDir = path.join(srv.dir, "sym-dir");
  fs.symlinkSync(srv.dir, symDir);
  const symDirWrite = runCli(["auth", "login", "--token", "abc"], undefined, { LEANRITUAL_CONFIG: path.join(symDir, "credentials.json") });
  assert.notEqual(symDirWrite.status, 0, "CLI must reject symlinked config directory");

  // P1-4: Expired access token automatically refreshes via refresh_token (both REST and stdio MCP!)
  fs.writeFileSync(cfgPath, JSON.stringify({
    baseUrl: srv.base,
    clientId: flow.client.client_id,
    accessToken: "lra_expired_invalid_token",
    refreshToken: flow.tokens.refresh_token,
    expiresAt: Date.now() - 5000,
  }), { mode: 0o600 });

  const ci = runCli(["checkin", "74.2", "--unit", "kg", "--steps", "8800", "--date", "2026-12-25", "--json"]);
  assert.equal(ci.status, 0, `Auto-refresh checkin failed: ${ci.stderr}`);
  assert.equal(JSON.parse(ci.stdout).weightKg, 74.2);
  const refreshedCreds = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  assert.notEqual(refreshedCreds.accessToken, "lra_expired_invalid_token");
  assert.notEqual(refreshedCreds.refreshToken, flow.tokens.refresh_token);

  // P1-4: Global flags preceding `log --json <payload>`
  const lgJson = runCli(["--base-url", srv.base, "log", "--json", JSON.stringify({
    date: "2026-12-25",
    exercises: [{ name: "Barbell Bench Press", sets: [{ weight: 80, reps: 6 }] }],
  })]);
  assert.equal(lgJson.status, 0, lgJson.stderr);

  const ml = runCli(["meal", "--slot", "lunch", "--name", "Salmon Bowl", "--kcal", "620", "--protein", "46", "--date", "2026-12-25", "--json"]);
  assert.equal(ml.status, 0, ml.stderr);
  assert.equal(JSON.parse(ml.stdout).meal.kcal, 620);

  const fb = runCli(["feedback", "CLI works great!", "--kind", "praise", "--json"]);
  assert.equal(fb.status, 0, fb.stderr);
  assert.equal(JSON.parse(fb.stdout).surface, "cli");

  // P1-4: stdio MCP proxy auto-refreshes when access token is invalidated/revoked!
  const beforeMcpCreds = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  fs.writeFileSync(cfgPath, JSON.stringify({
    ...beforeMcpCreds,
    accessToken: "lra_stale_for_mcp_401_test",
    expiresAt: Date.now() + 3600 * 1000, // looks unexpired locally, server returns 401 -> proxy refreshes!
  }), { mode: 0o600 });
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

  const flow = await doOAuthFlow(srv.base);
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

test("Phase 2 x Phase 3 security & integration: handoff and OAuth Bearer blocked on /api/billing/*, Stripe pack and Pro reflected live on active /mcp Bearer token", { timeout: 30000 }, async t => {
  const whSecret = "whsec_test_connector_billing_bridge_0123456789";
  const srv = await startServer(t, {
    STRIPE_SECRET_KEY: "sk_test_connector_billing_bridge_placeholder",
    STRIPE_WEBHOOK_SECRET: whSecret,
  });

  // 1. Shadow handoff session from /r/<token> MUST be blocked (403 handoff_session_restricted) on all /api/billing/* mutation endpoints
  const shadowFlow = await doOAuthFlow(srv.base);
  const ci = await mcpCall(srv.base, shadowFlow.tokens.access_token, "tools/call", {
    name: "log_checkin",
    arguments: { weight: 74.0, date: "2026-12-27" },
  });
  const receiptUrl = ci.body.result.structuredContent.receiptUrl;
  const handoffJar = new CookieJar();
  const rRes = await fetch(receiptUrl, { redirect: "manual" });
  assert.equal(rRes.status, 303);
  handoffJar.ingest(rRes);
  for (const [ep, payload] of [
    ["/api/billing/checkout", { plan: "starter_100", lang: "en" }],
    ["/api/billing/portal", { lang: "en" }],
    ["/api/billing/reconcile", { sessionId: "cs_test_123" }],
  ]) {
    const res = await fetch(`${srv.base}${ep}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Bojin": "1", Cookie: handoffJar.header() },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 403, `Handoff session must be blocked on ${ep}`);
    assert.equal((await res.json()).error, "handoff_session_restricted");
  }

  // 2. OAuth Bearer token MUST NOT authenticate cookie-only /api/billing/* routes (401)
  for (const [ep, payload] of [
    ["/api/billing/checkout", { plan: "starter_100", lang: "en" }],
    ["/api/billing/portal", { lang: "en" }],
    ["/api/billing/reconcile", { sessionId: "cs_test_123" }],
  ]) {
    const res = await fetch(`${srv.base}${ep}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Bojin": "1",
        Authorization: `Bearer ${shadowFlow.tokens.access_token}`,
      },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 401, `OAuth Bearer token must be rejected on ${ep}`);
  }

  // 3. Verified user authorizes MCP connector -> purchases $4.90 pack + Pro via Stripe webhook -> existing active /mcp Bearer token sees updated credits & Pro live!
  const signedUp = await signUpEmailUser(srv.base, "pro-connector@example.com", "Password12345!", "ProConnectorUser");
  const authDb = new DatabaseSync(path.join(srv.dataDir, "auth.sqlite"));
  const uid = authDb.prepare("SELECT id FROM user WHERE email = ?").get("pro-connector@example.com").id;
  authDb.prepare("UPDATE user SET emailVerified = 1 WHERE id = ?").run(uid);
  authDb.close();
  const userJar = signedUp.jar;
  const si = await fetch(`${srv.base}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: srv.base },
    body: JSON.stringify({ email: "pro-connector@example.com", password: "Password12345!" }),
  });
  assert.equal(si.status, 200);
  userJar.ingest(si);

  const verifiedFlow = await doOAuthFlow(srv.base, { action: "approve", existingJar: userJar });
  const beforeProg = await mcpCall(srv.base, verifiedFlow.tokens.access_token, "tools/call", {
    name: "get_progress_summary",
    arguments: {},
  });
  assert.equal(beforeProg.status, 200);
  const beforeCr = beforeProg.body.result.structuredContent.aiCredits;
  assert.equal(beforeCr.freeCredits, 100);
  assert.equal(beforeCr.paidCredits, 0);
  assert.equal(beforeCr.proActive, false);
  assert.equal(beforeCr.hasPaid, false);

  function signWh(obj) {
    const ts = Math.floor(Date.now() / 1000);
    const raw = Buffer.from(JSON.stringify(obj), "utf8");
    const sig = crypto.createHmac("sha256", whSecret).update(Buffer.concat([Buffer.from(`${ts}.`, "utf8"), raw])).digest("hex");
    return { raw, sigHeader: `t=${ts},v1=${sig}` };
  }

  // Simulate $4.90 Value Pack (600 credits) checkout.session.completed webhook
  const packWh = signWh({
    id: "evt_mcp_pack_600",
    type: "checkout.session.completed",
    livemode: false,
    data: {
      object: {
        id: "cs_test_mcp_pack_600",
        livemode: false,
        mode: "payment",
        payment_status: "paid",
        currency: "usd",
        amount_total: 490,
        customer: "cus_mcp_bridge_1",
        payment_intent: "pi_mcp_pack_600",
        metadata: { product: "lean-ritual", user_id: uid, plan_id: "pack_600", credits: "600" },
      },
    },
  });
  const packRes = await fetch(`${srv.base}/api/stripe/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Stripe-Signature": packWh.sigHeader },
    body: packWh.raw,
  });
  assert.equal(packRes.status, 200);

  const afterPackProg = await mcpCall(srv.base, verifiedFlow.tokens.access_token, "tools/call", {
    name: "get_progress_summary",
    arguments: {},
  });
  const afterPackCr = afterPackProg.body.result.structuredContent.aiCredits;
  assert.equal(afterPackCr.freeCredits, 100);
  assert.equal(afterPackCr.paidCredits, 600);
  assert.equal(afterPackCr.totalCredits, 700);
  assert.equal(afterPackCr.hasPaid, true);
  assert.equal(afterPackCr.proActive, false);

  // Simulate Pro Monthly subscription activation via customer.subscription.updated webhook
  const periodEnd = Math.floor(Date.now() / 1000) + 30 * 86400;
  const proWh = signWh({
    id: "evt_mcp_pro_sub",
    type: "customer.subscription.updated",
    livemode: false,
    data: {
      object: {
        id: "sub_mcp_bridge_1",
        livemode: false,
        status: "active",
        customer: "cus_mcp_bridge_1",
        current_period_end: periodEnd,
        cancel_at_period_end: false,
        metadata: { product: "lean-ritual", user_id: uid, plan_id: "pro_monthly" },
        items: { data: [{ current_period_end: periodEnd, price: { currency: "usd", unit_amount: 499, recurring: { interval: "month" } } }] },
      },
    },
  });
  const proRes = await fetch(`${srv.base}/api/stripe/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Stripe-Signature": proWh.sigHeader },
    body: proWh.raw,
  });
  assert.equal(proRes.status, 200);

  const afterProProg = await mcpCall(srv.base, verifiedFlow.tokens.access_token, "tools/call", {
    name: "get_progress_summary",
    arguments: {},
  });
  const afterProCr = afterProProg.body.result.structuredContent.aiCredits;
  assert.equal(afterProCr.proActive, true, "Active /mcp Bearer token sees Pro immediately");
  assert.ok(typeof afterProCr.proExpiresAt === "string" && afterProCr.proExpiresAt.length >= 10);
  assert.equal(afterProCr.totalCredits, 700, "Stacked non-expiring credits preserved while Pro active");
});

test("Anthropic Connectors Directory automated scanner compliance for /mcp (Rules 1 & 2)", async t => {
  const srv = await startServer(t);
  const flow = await doOAuthFlow(srv.base, { action: "shadow" });
  const tok = flow.tokens.access_token;

  const initRes = await mcpCall(srv.base, tok, "initialize", { protocolVersion: "2025-03-26", capabilities: {} });
  assert.equal(initRes.status, 200);
  const listRes = await mcpCall(srv.base, tok, "tools/list", {});
  assert.equal(listRes.status, 200);
  const tools = listRes.body.result.tools;
  assert.equal(tools.length, 8, "Expected all 8 /mcp tools");

  const UNDECLARED_SERVER_RE = /\b(npx|npm\s+i|npm\s+install|uvx|pip\s+install|claude\s+mcp\s+add|leanritual\s+mcp|stdio)\b/i;

  // Rule 1: Every /mcp tool explicitly states deterministic calculations/response construction and that no server-side AI or language model writes, parses, or modifies the response, while accurately disclosing SQLite receipt-link writes and optional metadata-only feedback alerts.
  for (const tool of tools) {
    assert.match(
      tool.description,
      /deterministic/i,
      `Tool ${tool.name} description must explicitly state deterministic execution`
    );
    assert.match(
      tool.description,
      /no server-side AI or language model writes, parses, or modifies the response/i,
      `Tool ${tool.name} description must explicitly state no server-side AI or language model writes, parses, or modifies the response`
    );
    assert.doesNotMatch(tool.description, /Deterministic SQLite (?:read|storage) only/i, `Tool ${tool.name} must not overstate read-only or storage-only side effects`);
    if (tool.name === "submit_feedback") {
      assert.match(tool.description, /metadata-only HTTPS notification/i, "submit_feedback must disclose optional metadata-only operator alert webhook");
    } else {
      assert.match(tool.description, /receipt link in SQLite|Receipt Deep-Link.*SQLite/i, `Tool ${tool.name} must disclose SQLite receipt-link issuance`);
    }
    // Rule 2: No tool description or inputSchema property description may instruct installing an undeclared local server/CLI.
    assert.doesNotMatch(tool.description, UNDECLARED_SERVER_RE, `Tool ${tool.name} description must not mention undeclared local server install commands`);
    assert.doesNotMatch(JSON.stringify(tool.inputSchema || {}), UNDECLARED_SERVER_RE, `Tool ${tool.name} inputSchema must not mention undeclared local server install commands`);
  }

  // Rule 2 across initialize response, /openapi.json, /.well-known/*, and server.json
  assert.doesNotMatch(JSON.stringify(initRes.body.result), UNDECLARED_SERVER_RE, "initialize response must not mention undeclared local server commands");

  for (const metaPath of ["/openapi.json", "/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server"]) {
    const r = await fetch(srv.base + metaPath);
    assert.equal(r.status, 200, `${metaPath} must return 200`);
    const txt = await r.text();
    assert.doesNotMatch(txt, UNDECLARED_SERVER_RE, `${metaPath} must not mention undeclared local server commands`);
    if (metaPath === "/openapi.json") {
      assert.match(txt, /no server-side AI or language model writes, parses, or modifies responses/i, "/openapi.json must state deterministic execution without server-side AI generation");
      assert.match(txt, /receipt links in SQLite/i, "/openapi.json must disclose single-use receipt link storage");
      assert.match(txt, /metadata-only HTTPS operator alert/i, "/openapi.json must disclose optional metadata-only feedback alert");
    }
  }

  const serverJson = fs.readFileSync(path.join(ROOT, "server.json"), "utf8");
  assert.doesNotMatch(serverJson, UNDECLARED_SERVER_RE, "server.json must not mention undeclared local server commands");

  // Confirm zero .claude-plugin manifests exist with undeclared servers
  const pluginFiles = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      if (entry.name.includes(".claude-plugin")) pluginFiles.push(full);
      else if (entry.isDirectory()) walk(full);
    }
  }
  walk(ROOT);
  assert.deepEqual(pluginFiles, [], "No undeclared .claude-plugin manifests should exist");

  // Confirm privacy.html names exact in-app model family + operator (including OpenRouter default primary/backup route in ZH & EN), states zero server-side AI model calls + accurate side effects for /mcp tools, and preserves PR #92 OAuth revocation caveats
  const privacy = fs.readFileSync(path.join(ROOT, "public/privacy.html"), "utf8");
  assert.match(privacy, /Google Gemini AI models operated by Google/);
  assert.match(privacy, /OpenRouter operated by OpenRouter, Inc\./);
  assert.match(privacy, /No server-side AI or language model writes, parses, or modifies tool responses/);
  assert.match(privacy, /由\s*(?:<strong>)?Google 运营的 Google Gemini AI 模型/);
  assert.match(privacy, /默认主路由并可在直连受限时作为自动备用通道/);
  assert.match(privacy, /没有任何服务端 AI 或语言模型生成、解析或改写工具返回结果/);
  assert.match(privacy, /token=&lt;access_or_refresh_token&gt;/);
  assert.match(privacy, /If <code>leanritual auth logout<\/code> is run offline, local stored file credentials are deleted immediately without remote server revocation/);
});
