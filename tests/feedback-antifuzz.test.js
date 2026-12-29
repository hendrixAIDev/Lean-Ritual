"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const net = require("node:net");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");

const {
  createFeedback,
  detectFeedbackFuzzReason,
  classifyFeedbackRouting,
} = require("../lib/feedback");
const { createAccountData } = require("../lib/account-data");
const { createUploads } = require("../lib/uploads");

const ROOT = path.resolve(__dirname, "..");

const FUZZ_VECTORS = [
  ["bare_zero", "0"],
  ["bare_one", "1"],
  ["bare_true", "true"],
  ["quoted_true", '"true"'],
  ["quoted_test", "'test'"],
  ["bare_brackets", "[]"],
  ["bare_braces", "{}"],
  ["bare_obj", "[object Object]"],
  ["bare_ping", "ping"],
  ["bare_healthcheck", "healthcheck"],
  ["short_ok", "ok"],
  ["short_digits", "1234567"],
  ["short_cjk_2", "测试"],
  ["short_cjk_3", "测试中"],
  ["no_letters_digits", "1234567890"],
  ["no_letters_punct", "!@#$%^&*()"],
  ["one_letter", "a123456789"],
  ["repeated_a", "aaaaaaaaaa"],
  ["repeated_zero", "0000000000"],
  ["repeated_cjk_bang", "！！！！！！！！！！"],
  ["printf_multi_s", "%s%s%s"],
  ["printf_multi_x", "%x%x%x"],
  ["printf_multi_p", "%p%p"],
  ["printf_n", "%n"],
  ["printf_pos_n", "probe %1$n value"],
  ["null_byte", "hello\u0000world test"],
  ["bell_ctrl", "hello\x07world test"],
  ["probe_pp_fuzz", "/tmp/pp-fuzz/probe"],
  ["probe_proto", "payload __proto__ check"],
  ["probe_ctor_proto", "constructor.prototype pollution"],
  ["probe_jndi", "${jndi:ldap://x} test"],
  ["probe_script", "<script>alert(1)</script>"],
  ["probe_traversal", "../../etc/passwd"],
  ["probe_etc_passwd", "read /etc/passwd now"],
  ["smoke_tag", "[smoke-test] hello"],
  ["smoke_stage7", "stage7-smoke probe"],
  ["smoke_solodesk", "solodesk-smoke test"],
  ["smoke_e2e", "[e2e-smoke] automated check"],
];

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(err => (err ? reject(err) : resolve(p)));
    });
    s.on("error", reject);
  });
}

test("unit: anti-fuzz detector blocks all scanner/fuzzer vectors and has zero false positives on valid CJK & percentage messages", () => {
  for (const [label, vec] of FUZZ_VECTORS) {
    assert.ok(
      detectFeedbackFuzzReason(vec),
      `Expected anti-fuzz to reject ${label} (${JSON.stringify(vec)})`
    );
  }
  // Metadata probe checks
  assert.ok(detectFeedbackFuzzReason("Valid feedback message here", { page: "/tmp/pp-fuzz/probe" }));
  assert.ok(detectFeedbackFuzzReason("Valid feedback message here", { context: "${jndi:ldap://evil}" }));
  assert.ok(detectFeedbackFuzzReason("Valid feedback message here", { author_alias: "alice\x00bob" }));

  // Zero false positives on legitimate messages
  const legit = [
    "深色模式很好",
    "闪退打不开",
    "体脂率从18%降到15%",
    "体脂从 18% 降到 15% 了",
    "100% working great",
    "100% love the 7-day trend chart!",
    "Body fat dropped from 18% to 15% normal pace",
    "Great app!",
    "希望能支持导出 CSV 表格",
    "The $4.90 credit pack pricing is super clear",
  ];
  for (const msg of legit) {
    assert.equal(detectFeedbackFuzzReason(msg), null, `False positive on valid message: ${JSON.stringify(msg)}`);
  }
});

test("unit: classifyFeedbackRouting separates technical hendrix_bug from human user_feedback cleanly", () => {
  assert.deepEqual(
    classifyFeedbackRouting({ type: "bug", message: "Clicking Save Workout throws HTTP 500 on iOS Safari" }),
    { category: "bug", kind: "bug", lane: "hendrix_bug" }
  );
  assert.deepEqual(
    classifyFeedbackRouting({ type: "other", message: "闪退打不开" }),
    { category: "bug", kind: "bug", lane: "hendrix_bug" }
  );
  assert.deepEqual(
    classifyFeedbackRouting({ kind: "error_report", message: "Meal estimation timed out unexpectedly" }),
    { category: "bug", kind: "error_report", lane: "hendrix_bug" }
  );
  assert.deepEqual(
    classifyFeedbackRouting({ type: "other", message: "TypeError: Cannot read properties of undefined" }),
    { category: "bug", kind: "bug", lane: "hendrix_bug" }
  );
  // Accidental type="bug" on pure feature/pricing wishes reclassifies to user_feedback
  assert.deepEqual(
    classifyFeedbackRouting({ type: "bug", message: "希望能支持 Apple Health 同步" }),
    { category: "feature", kind: "feature", lane: "user_feedback" }
  );
  assert.deepEqual(
    classifyFeedbackRouting({ type: "bug", message: "建议出个季卡价格" }),
    { category: "ux", kind: "ux", lane: "user_feedback" }
  );
  // Standard human feature/UX/praise feedback
  assert.deepEqual(
    classifyFeedbackRouting({ type: "idea", message: "希望能支持导出 CSV 表格" }),
    { category: "feature", kind: "feature", lane: "user_feedback" }
  );
  assert.deepEqual(
    classifyFeedbackRouting({ kind: "praise", message: "The $4.90 credit pack pricing is super clear" }),
    { category: "ux", kind: "praise", lane: "user_feedback" }
  );
});

test("unit: rejected fuzz payloads write 0 SQLite rows and send 0 ALERT_URL notifications", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lr-fb-fuzz-unit-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(path.join(dataDir, "blobs"), { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, "bojin.db"));
  db.exec(`
    CREATE TABLE docs (path TEXT PRIMARY KEY, uid TEXT NOT NULL, parent TEXT NOT NULL, data TEXT NOT NULL, updated TEXT NOT NULL);
    CREATE TABLE blobs (id TEXT PRIMARY KEY, uid TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, created TEXT NOT NULL);
    CREATE TABLE ai_usage (uid TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(uid, day));
    CREATE TABLE sessions (token TEXT PRIMARY KEY, uid TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE users (id TEXT PRIMARY KEY);
  `);
  let alertCalls = 0;
  const feedback = createFeedback(db, dataDir, {
    uploads: createUploads(db, dataDir),
    accountData: createAccountData(db, dataDir),
    alertUrl: "https://ntfy.example.test/lean-ritual",
    fetcher: async () => {
      alertCalls++;
      return { ok: true, status: 200 };
    },
  });
  t.after(() => {
    try { db.close(); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  });

  const user = { id: "u_fuzz_unit" };
  for (const [label, vec] of FUZZ_VECTORS) {
    await assert.rejects(
      () => feedback.submit(user, { type: "bug", message: vec }),
      e => e.status === 400 && e.code === "invalid_feedback_message",
      `submit() must reject ${label} with 400 invalid_feedback_message`
    );
    await assert.rejects(
      () => feedback.submitConnector(user, { kind: "bug", message: vec }, { surface: "mcp" }),
      e => e.status === 400 && e.code === "invalid_feedback_message",
      `submitConnector() must reject ${label} with 400 invalid_feedback_message`
    );
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM feedback").get().n, 0, "0 feedback rows written");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM feedback_usage").get().n, 0, "0 usage rows written");
  assert.equal(alertCalls, 0, "0 ALERT_URL calls sent");
});

test("HTTP + MCP + OpenAPI + CLI integration: anti-fuzz rejects all vectors with 0 rows & 0 network calls, valid feedback routes accurately, and landing HTML is clean", { timeout: 60000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lr-fb-fuzz-http-"));
  const dataDir = path.join(root, "data");
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    DATA_DIR: dataDir,
    MEDIA_DIR: "",
    PORT: String(port),
    HOST: "127.0.0.1",
    AUTH_BASE_URL: base,
    AUTH_SECRET: "antifuzz-integration-secret-at-least-32-chars",
    COOKIE_SECURE: "0",
    TRUST_PROXY: "0",
    MAIL_MODE: "file",
    OPENROUTER_API_KEY: "",
    GEMINI_API_KEY: "",
    FEEDBACK_DAILY_LIMIT: "100",
    FEEDBACK_GLOBAL_DAILY_LIMIT: "200",
    ALERT_URL: "",
  };

  const child = spawn(process.execPath, ["server.js"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", d => { stderr += d; });
  t.after(async () => {
    if (child.exitCode === null) {
      const stopped = new Promise(r => child.once("exit", r));
      child.kill();
      await stopped;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("startup timeout: " + stderr)), 10000);
    child.stdout.once("data", () => { clearTimeout(timer); resolve(); });
    child.once("exit", () => { clearTimeout(timer); reject(new Error(stderr)); });
  });

  // 1. Raw pre-hydration HTML check & ?apply=1 redirect
  const landingRes = await fetch(`${base}/`);
  assert.equal(landingRes.status, 200);
  const landingHtml = await landingRes.text();
  for (const forbidden of ["申请内测", "内测", "受邀", "邀请码", "Request an invite", "invite-only", "apply-modal"]) {
    assert.ok(!landingHtml.includes(forbidden), `GET / raw HTML must not contain ${forbidden}`);
  }
  const applyRedir = await fetch(`${base}/?lang=en&apply=1`, { redirect: "manual" });
  assert.equal(applyRedir.status, 302);
  assert.equal(applyRedir.headers.get("location"), "/login.html?mode=register&lang=en");

  // 2. Register & sign in a user for /api/feedback
  const email = "antifuzz@example.com";
  const pw = "strong-antifuzz-test-password-123";
  const signUp = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { origin: base, "Content-Type": "application/json", "X-Bojin": "1" },
    body: JSON.stringify({
      email,
      name: "FuzzTester",
      password: pw,
      callbackURL: "/login.html",
      consentTerms: true,
      consentSensitiveCrossBorder: true,
      agreedConsentVersion: "2026-11-25",
    }),
  });
  assert.equal(signUp.status, 200, await signUp.clone().text());
  const mailFile = fs.readdirSync(path.join(dataDir, "mail"))
    .map(f => JSON.parse(fs.readFileSync(path.join(dataDir, "mail", f), "utf8")))
    .find(m => m.to === email && m.kind === "verify");
  assert.ok(mailFile);
  assert.equal((await fetch(mailFile.url, { redirect: "manual" })).status, 302);
  const signIn = await fetch(`${base}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { origin: base, "Content-Type": "application/json", "X-Bojin": "1" },
    body: JSON.stringify({ email, password: pw }),
  });
  assert.equal(signIn.status, 200);
  const cookie = signIn.headers.getSetCookie().map(c => c.split(";")[0]).join("; ");

  // 3. Mint an OAuth Bearer token with feedback:write scope for /mcp & /api/connector/v1/feedback
  const redirectUri = "http://127.0.0.1:43210/cb";
  const regRes = await fetch(`${base}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "AntiFuzz Test Client",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
    }),
  });
  const { client_id } = await regRes.json();
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const authUrl = `${base}/oauth/authorize?client_id=${encodeURIComponent(client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=${encodeURIComponent("fitness:read fitness:write feedback:write")}&state=s1&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`;
  const authRes = await fetch(authUrl, { headers: { Cookie: cookie } });
  const authPage = await authRes.text();
  const authCookies = authRes.headers.getSetCookie().map(c => c.split(";")[0]);
  const combinedCookie = [cookie, ...authCookies].filter(Boolean).join("; ");
  const csrfMatch = authPage.match(/name="csrf_token"\s+value="([^"]+)"/);
  assert.ok(csrfMatch, "csrf_token found on OAuth authorize page");
  const consentRes = await fetch(`${base}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { Cookie: combinedCookie, "Content-Type": "application/x-www-form-urlencoded", origin: base },
    body: new URLSearchParams({
      csrf_token: csrfMatch[1],
      client_id,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "fitness:read fitness:write feedback:write",
      state: "s1",
      code_challenge: challenge,
      code_challenge_method: "S256",
      lang: "en",
      action: "approve",
    }).toString(),
  });
  assert.equal(consentRes.status, 302);
  const code = new URL(consentRes.headers.get("location")).searchParams.get("code");
  const tokRes = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "authorization_code",
      client_id,
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }),
  });
  const { access_token: bearer } = await tokRes.json();
  assert.ok(bearer);

  // 4. Send EVERY fuzzer vector across POST /api/feedback, POST /api/connector/v1/feedback, and POST /mcp submit_feedback
  for (const [label, vec] of FUZZ_VECTORS) {
    const rWeb = await fetch(`${base}/api/feedback`, {
      method: "POST",
      headers: { Cookie: cookie, origin: base, "X-Bojin": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ type: "bug", message: vec }),
    });
    assert.equal(rWeb.status, 400, `/api/feedback must reject ${label} with 400`);
    const bWeb = await rWeb.json();
    assert.equal(bWeb.error, "invalid_feedback_message", `/api/feedback error code for ${label}`);

    const rRest = await fetch(`${base}/api/connector/v1/feedback`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "bug", message: vec }),
    });
    assert.equal(rRest.status, 400, `/api/connector/v1/feedback must reject ${label} with 400`);
    const bRest = await rRest.json();
    assert.equal(bRest.error, "invalid_feedback_message", `/api/connector/v1/feedback error code for ${label}`);

    const rMcp = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "submit_feedback", arguments: { kind: "bug", message: vec } },
      }),
    });
    assert.equal(rMcp.status, 200);
    const bMcp = await rMcp.json();
    assert.equal(bMcp.result.isError, true, `/mcp submit_feedback must return isError for ${label}`);
    assert.equal(bMcp.result.structuredContent.error, "invalid_feedback_message", `/mcp error code for ${label}`);
  }

  // Verify ZERO rows were written to SQLite across all fuzzer vectors!
  const dbCheck0 = new DatabaseSync(path.join(dataDir, "bojin.db"), { readOnly: true });
  assert.equal(dbCheck0.prepare("SELECT COUNT(*) AS n FROM feedback").get().n, 0, "0 rows after all fuzzer probes");
  dbCheck0.close();

  // 5. CLI local <0.1s fast-fail check (0 network calls on trap server)
  let trapHits = 0;
  const trap = http.createServer((req, res) => { trapHits++; res.writeHead(500); res.end(); });
  await new Promise(resolve => trap.listen(0, "127.0.0.1", resolve));
  const trapBase = `http://127.0.0.1:${trap.address().port}`;
  t.after(() => trap.close());

  const cliPath = path.join(ROOT, "bin", "leanritual.js");
  // Filter out NUL byte for OS argv (POSIX execve cannot pass \0 in argv strings)
  const cliVectors = FUZZ_VECTORS.filter(([, v]) => !v.includes("\u0000"));
  for (const [label, vec] of cliVectors) {
    const t0 = Date.now();
    const res = spawnSync(process.execPath, [cliPath, "feedback", vec, "--kind", "bug"], {
      env: { PATH: process.env.PATH, LEANRITUAL_TOKEN: "dummy", LEANRITUAL_BASE_URL: trapBase },
      encoding: "utf8",
      timeout: 3000,
    });
    const elapsed = Date.now() - t0;
    assert.equal(res.status, 1, `CLI must exit 1 locally for ${label}`);
    assert.match(res.stderr, /Invalid feedback message/i, `CLI stderr for ${label}: ${res.stderr}`);
    assert.ok(elapsed < 2000, `CLI fast-fail for ${label} took ${elapsed}ms`);
  }
  assert.equal(trapHits, 0, "CLI anti-fuzz must make 0 HTTP requests");

  // 6. Legitimate edge cases & lane routing via live HTTP + REST + MCP + CLI
  const validChecks = [
    { ep: "/api/feedback", body: { type: "other", message: "深色模式很好" }, expectedLane: "user_feedback", expectedCat: "ux" },
    { ep: "/api/feedback", body: { type: "bug", message: "闪退打不开" }, expectedLane: "hendrix_bug", expectedCat: "bug" },
    { ep: "/api/feedback", body: { type: "other", message: "体脂率从18%降到15%" }, expectedLane: "user_feedback", expectedCat: "ux" },
    { ep: "/api/feedback", body: { type: "idea", message: "100% love the 7-day trend chart!" }, expectedLane: "user_feedback", expectedCat: "feature" },
    { ep: "/api/feedback", body: { type: "other", message: "Body fat dropped from 18% to 15% normal pace" }, expectedLane: "user_feedback", expectedCat: "ux" },
    { ep: "/api/feedback", body: { type: "bug", message: "Clicking Save Workout throws HTTP 500 on iOS Safari" }, expectedLane: "hendrix_bug", expectedCat: "bug" },
    { ep: "/api/feedback", body: { type: "bug", message: "希望能支持导出 CSV 表格" }, expectedLane: "user_feedback", expectedCat: "feature" },
    { ep: "/api/connector/v1/feedback", body: { kind: "praise", message: "The $4.90 credit pack pricing is super clear" }, expectedLane: "user_feedback", expectedCat: "ux" },
  ];

  for (const c of validChecks) {
    const isConn = c.ep.startsWith("/api/connector/");
    const res = await fetch(`${base}${c.ep}`, {
      method: "POST",
      headers: isConn
        ? { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" }
        : { Cookie: cookie, origin: base, "X-Bojin": "1", "Content-Type": "application/json" },
      body: JSON.stringify(c.body),
    });
    assert.equal(res.status, isConn ? 200 : 201, `Expected success for ${JSON.stringify(c.body)}, got ${res.status}`);
    const data = await res.json();
    assert.equal(data.lane, c.expectedLane, `lane mismatch for ${c.body.message}`);
    assert.equal(data.category, c.expectedCat, `category mismatch for ${c.body.message}`);
  }

  // CLI valid feedback succeeds against local server
  const cliOk = spawnSync(
    process.execPath,
    [cliPath, "feedback", "The $4.90 credit pack pricing is super clear", "--kind", "ux", "--json"],
    {
      env: { PATH: process.env.PATH, LEANRITUAL_TOKEN: bearer, LEANRITUAL_BASE_URL: base },
      encoding: "utf8",
      timeout: 5000,
    }
  );
  assert.equal(cliOk.status, 0, cliOk.stderr);
  const cliOkJson = JSON.parse(cliOk.stdout);
  assert.equal(cliOkJson.lane, "user_feedback");
  assert.equal(cliOkJson.category, "ux");
  assert.equal(cliOkJson.surface, "cli");

  // Verify persisted DB rows match exact expected count and columns
  const dbCheck1 = new DatabaseSync(path.join(dataDir, "bojin.db"), { readOnly: true });
  const rows = dbCheck1.prepare("SELECT category, lane, message FROM feedback ORDER BY created ASC").all();
  dbCheck1.close();
  assert.equal(rows.length, validChecks.length + 1);
  assert.equal(rows.filter(r => r.lane === "hendrix_bug").length, 2);
  assert.equal(rows.filter(r => r.lane === "user_feedback").length, validChecks.length - 1);
});
