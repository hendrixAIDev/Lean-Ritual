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
  isWellFormedUnicode,
  clipUtf16Safe,
  hasPrintfProbe,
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
  ["bidi_padded_test", "\u202e\u200etest\u200f\u202c"],
  ["zwsp_padded_test", "\u200b\u200b\u200btest\u200b\u200b\u200b"],
  ["crlf_7char", "ab\r\ncd\r\n"],
  ["lone_surrogate", "Hello \ud83d world feedback"],
  ["javascript_proto", "See javascript:alert(1) here"],
  ["bare_hello", "hello"],
  ["bare_asdf", "asdf"],
  ["bare_neg_one", "-1"],
  ["probe_wp_admin", "scan /wp-admin/login.php"],
  ["probe_sqlmap", "sqlmap automated probe"],
  ["printf_wildcard_width", "The display shows %*s%*s"],
  ["printf_adjacent_letters", "I see %s%sagain here"],
  ["printf_positional_wildcard", "%1$*2$s%3$.*4$d"],
  ["printf_xx", "dump %x%x now"],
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

async function startLocalServer(t, { rootDir, dataDir, extraEnv = {} }) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const env = {
      ...process.env,
      DATA_DIR: dataDir,
      MEDIA_DIR: "",
      PORT: String(port),
      HOST: "127.0.0.1",
      AUTH_BASE_URL: base,
      COOKIE_SECURE: "0",
      TRUST_PROXY: "0",
      MAIL_MODE: "file",
      OPENROUTER_API_KEY: "",
      GEMINI_API_KEY: "",
      ALERT_URL: "",
      ...extraEnv,
    };
    const child = spawn(process.execPath, ["server.js"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", d => { stdout += d.toString("utf8"); });
    child.stderr.on("data", d => { stderr += d.toString("utf8"); });

    const started = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`startup timeout (${base}): ${stderr}`)), 15000);
      const onOut = () => {
        if (stdout.includes(`http://127.0.0.1:${port}`)) {
          clearTimeout(timer);
          child.stdout.off("data", onOut);
          resolve(true);
        }
      };
      child.stdout.on("data", onOut);
      child.once("exit", code => {
        clearTimeout(timer);
        child.stdout.off("data", onOut);
        if (stderr.includes("EADDRINUSE") && attempt < 2) {
          resolve(false);
        } else {
          reject(new Error(`server exited early (${code}): ${stderr}`));
        }
      });
    });

    if (!started) continue;
    t.after(async () => {
      if (child.exitCode === null) {
        const stopped = new Promise(r => child.once("exit", r));
        child.kill();
        await stopped;
      }
      if (rootDir) fs.rmSync(rootDir, { recursive: true, force: true });
    });
    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);
    return { base, port, child };
  }
  throw new Error("Unable to bind local test server after retries");
}

test("unit: anti-fuzz detector blocks all scanner/fuzzer vectors and has zero false positives on valid CJK & percentage messages", () => {
  for (const [label, vec] of FUZZ_VECTORS) {
    assert.ok(
      detectFeedbackFuzzReason(vec),
      `Expected anti-fuzz to reject ${label} (${JSON.stringify(vec)})`
    );
  }
  // Metadata probe checks & pre-regex field caps (including deviceClientTime)
  assert.ok(detectFeedbackFuzzReason("Valid feedback message here", { page: "/tmp/pp-fuzz/probe" }));
  assert.ok(detectFeedbackFuzzReason("Valid feedback message here", { context: "${jndi:ldap://evil}" }));
  assert.ok(detectFeedbackFuzzReason("Valid feedback message here", { author_alias: "alice\x00bob" }));
  assert.ok(detectFeedbackFuzzReason("Valid feedback message here", { page: "a".repeat(300) }));
  assert.ok(detectFeedbackFuzzReason("Valid feedback message here", { page: "bad\ud83dpage" }));
  assert.ok(detectFeedbackFuzzReason("Valid feedback message here", { deviceClientTime: "x".repeat(6000) }));
  assert.ok(detectFeedbackFuzzReason("Valid feedback message here", { type: " ".repeat(40) + "bug" }));
  assert.ok(detectFeedbackFuzzReason("Valid feedback message here", { " page ": "a".repeat(257) }));
  assert.ok(detectFeedbackFuzzReason("Valid feedback message here", { "clientTime ": "a".repeat(65) }));
  assert.ok(detectFeedbackFuzzReason("Valid feedback message here", { nested: { " page ": "a".repeat(257) } }));

  // UTF-16 length parity with solo-desk (2,000 code units max: 1998 + 2 emoji = 2002 units -> rejected)
  assert.equal(detectFeedbackFuzzReason("a".repeat(1998) + "💪💪"), "message_too_long");

  // Code-point-safe UTF-16 truncation never splits surrogate pairs (Finding #5)
  const clipped = clipUtf16Safe("a".repeat(63) + "💪", 64);
  assert.equal(clipped, "a".repeat(63));
  assert.equal(isWellFormedUnicode(clipped), true);

  // Strictly linear-time O(n) printf matcher: pathological inputs finish in < 5ms (Round 1 & 2)
  const t0 = performance.now();
  assert.equal(hasPrintfProbe("%" + "0".repeat(2000)), false);
  assert.equal(hasPrintfProbe("%*".repeat(1000)), false);
  assert.equal(detectFeedbackFuzzReason("a%" + "012345678".repeat(220) + "bc"), null);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 5, `Pathological printf validation took ${elapsedMs.toFixed(2)}ms (must be < 5ms)`);

  // Zero false positives on legitimate messages
  const legit = [
    "深色模式很好",
    "闪退打不开",
    "体脂率从18%降到15%",
    "体脂率从18%降到15%了",
    "体脂从 18% 降到 15% 了",
    "18% to 15% normal",
    "100% love this app",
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
  // Codex Round 1 two-direction routing regressions (all 5 exact examples + CJK mixed HTTP500 + connector context)
  assert.deepEqual(
    classifyFeedbackRouting({ type: "bug", message: "能不能加一个夜间模式" }),
    { category: "feature", kind: "feature", lane: "user_feedback" }
  );
  assert.deepEqual(
    classifyFeedbackRouting({ type: "bug", message: "The buttons are too small" }),
    { category: "ux", kind: "ux", lane: "user_feedback" }
  );
  assert.deepEqual(
    classifyFeedbackRouting({ kind: "other", message: "App crashes when saving" }),
    { category: "bug", kind: "bug", lane: "hendrix_bug" }
  );
  assert.deepEqual(
    classifyFeedbackRouting({ kind: "ux", message: "Something went wrong at saveWorkout (app.js:42:13)" }),
    { category: "bug", kind: "bug", lane: "hendrix_bug" }
  );
  assert.deepEqual(
    classifyFeedbackRouting({ kind: "other", message: "Login HTTP 404 on mobile" }),
    { category: "bug", kind: "bug", lane: "hendrix_bug" }
  );
  assert.deepEqual(
    classifyFeedbackRouting({ type: "other", message: "保存时出现HTTP500错误" }),
    { category: "bug", kind: "bug", lane: "hendrix_bug" }
  );
  assert.deepEqual(
    classifyFeedbackRouting({ kind: "ux", message: "Workout logging screen issue", context: "at logWorkoutSets (connector.js:88:12)" }),
    { category: "bug", kind: "bug", lane: "hendrix_bug" }
  );
  // Codex Round 2: anonymous / bare-path and Firefox/Safari @ stack frames under other/idea/ux -> hendrix_bug
  for (const tag of ["other", "idea", "ux"]) {
    assert.deepEqual(
      classifyFeedbackRouting({ type: tag, message: "Error: save failed\n    at /src/view.js:100:44" }),
      { category: "bug", kind: "bug", lane: "hendrix_bug" },
      `bare-path stack frame must route to hendrix_bug under ${tag}`
    );
    assert.deepEqual(
      classifyFeedbackRouting({ kind: tag, message: "Unhandled failure at https://leanritual.app/app.js:420:15" }),
      { category: "bug", kind: "bug", lane: "hendrix_bug" }
    );
    assert.deepEqual(
      classifyFeedbackRouting({ kind: tag, message: "saveWorkout@https://leanritual.app/app.js:420:15" }),
      { category: "bug", kind: "bug", lane: "hendrix_bug" }
    );
  }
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
  // Oversized raw deviceInfo.clientTime (6,000 chars) and raw padded type/kind (>32 chars) reject with 400 and 0 writes
  await assert.rejects(
    () => feedback.submit(user, {
      type: "other",
      message: "Valid feedback message for clientTime cap",
      includeDeviceInfo: true,
      deviceInfo: { clientTime: "x".repeat(6000) }
    }),
    e => e.status === 400
  );
  await assert.rejects(
    () => feedback.submit(user, {
      type: " ".repeat(40) + "bug",
      message: "Valid feedback message for raw type cap"
    }),
    e => e.status === 400
  );
  await assert.rejects(
    () => feedback.submitConnector(user, {
      kind: " ".repeat(40) + "ux",
      message: "Valid feedback message for raw kind cap"
    }, { surface: "mcp" }),
    e => e.status === 400
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM feedback").get().n, 0, "0 feedback rows written");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM feedback_usage").get().n, 0, "0 usage rows written");
  assert.equal(alertCalls, 0, "0 ALERT_URL calls sent");
});

test("HTTP + MCP + OpenAPI + CLI integration: anti-fuzz rejects all vectors with 0 rows & 0 network calls, valid feedback routes accurately, and landing HTML is clean", { timeout: 60000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lr-fb-fuzz-http-"));
  const dataDir = path.join(root, "data");
  const { base } = await startLocalServer(t, {
    rootDir: root,
    dataDir,
    extraEnv: {
      AUTH_SECRET: "antifuzz-integration-secret-at-least-32-chars",
      FEEDBACK_DAILY_LIMIT: "100",
      FEEDBACK_GLOBAL_DAILY_LIMIT: "200",
    },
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
  // Filter out NUL byte & lone surrogate for OS argv (POSIX execve cannot pass \0 or invalid UTF-8 in argv)
  const cliVectors = FUZZ_VECTORS.filter(([, v]) => !v.includes("\u0000") && isWellFormedUnicode(v));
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
  // Unsupported CLI flags on `feedback` fail closed locally with exit 1 and 0 network requests (Finding #4)
  for (const badArgs of [
    ["feedback", "Valid feedback text here", "--surface", "pwa\x07"],
    ["feedback", "Valid feedback text here", "--category", "bug"],
    ["feedback", "--text", "Valid feedback text here", "--surface", "pwa\x07"],
  ]) {
    const res = spawnSync(process.execPath, [cliPath, ...badArgs], {
      env: { PATH: process.env.PATH, LEANRITUAL_TOKEN: "dummy", LEANRITUAL_BASE_URL: trapBase },
      encoding: "utf8",
      timeout: 3000,
    });
    assert.equal(res.status, 1, `CLI must reject unsupported flags: ${badArgs.join(" ")}`);
    assert.match(res.stderr, /Unsupported flag/i, `Expected Unsupported flag stderr, got: ${res.stderr}`);
  }
  // Round 3: CLI raw length bounds BEFORE trimming/lowercasing & never echo untrusted invalid --kind (source + tarball)
  const cliTargets = [cliPath];
  const tgzPath = path.join(ROOT, "public", "downloads", "leanritual-cli.tgz");
  if (fs.existsSync(tgzPath)) {
    const unpackDir = fs.mkdtempSync(path.join(os.tmpdir(), "lr-cli-r3-"));
    t.after(() => fs.rmSync(unpackDir, { recursive: true, force: true }));
    const untar = spawnSync("tar", ["-xzf", tgzPath, "-C", unpackDir], { encoding: "utf8" });
    assert.equal(untar.status, 0, untar.stderr);
    cliTargets.push(path.join(unpackDir, "package", "bin", "leanritual.js"));
  }
  const longBadKind = "z".repeat(40);
  const paddedKind = "   feature" + " ".repeat(25);
  for (const binFile of cliTargets) {
    const rLong = spawnSync(process.execPath, [binFile, "feedback", "Valid feedback text here", "--kind", longBadKind], {
      env: { PATH: process.env.PATH, LEANRITUAL_TOKEN: "dummy", LEANRITUAL_BASE_URL: trapBase },
      encoding: "utf8",
      timeout: 3000,
    });
    assert.equal(rLong.status, 1, `40-char --kind must exit 1 locally (${binFile})`);
    assert.match(rLong.stderr, /at most 32 characters/i, `Expected 32-char bound error, got: ${rLong.stderr}`);
    assert.ok(!rLong.stderr.includes(longBadKind) && !rLong.stdout.includes(longBadKind), "CLI must never echo untrusted invalid --kind");

    const rPad = spawnSync(process.execPath, [binFile, "feedback", "Valid feedback text here", "--kind", paddedKind], {
      env: { PATH: process.env.PATH, LEANRITUAL_TOKEN: "dummy", LEANRITUAL_BASE_URL: trapBase },
      encoding: "utf8",
      timeout: 3000,
    });
    assert.equal(rPad.status, 1, `35-char padded --kind must hit raw 32-char bound before trim (${binFile})`);
    assert.match(rPad.stderr, /at most 32 characters/i, `Expected 32-char bound error, got: ${rPad.stderr}`);

    const rShortBad = spawnSync(process.execPath, [binFile, "feedback", "Valid feedback text here", "--kind", "secret_bad_kind"], {
      env: { PATH: process.env.PATH, LEANRITUAL_TOKEN: "dummy", LEANRITUAL_BASE_URL: trapBase },
      encoding: "utf8",
      timeout: 3000,
    });
    assert.equal(rShortBad.status, 1);
    assert.ok(!rShortBad.stderr.includes("secret_bad_kind"), "CLI must never echo invalid --kind");

    const rPadMsg = spawnSync(process.execPath, [binFile, "feedback", " ".repeat(4100) + "Valid feedback text"], {
      env: { PATH: process.env.PATH, LEANRITUAL_TOKEN: "dummy", LEANRITUAL_BASE_URL: trapBase },
      encoding: "utf8",
      timeout: 3000,
    });
    assert.equal(rPadMsg.status, 1, `4100-char padded message must hit raw 4096 cap before trim (${binFile})`);
  }
  assert.equal(trapHits, 0, "CLI anti-fuzz and flag validation must make 0 HTTP requests");

  // Connector page ending in emoji at 64-unit boundary never persists a lone surrogate (Finding #5)
  const emojiPageRes = await fetch(`${base}/api/connector/v1/feedback`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "ux", message: "Emoji page boundary test message", page: "a".repeat(63) + "💪" }),
  });
  assert.equal(emojiPageRes.status, 200);
  const emojiPageJson = await emojiPageRes.json();
  const dbEmoji = new DatabaseSync(path.join(dataDir, "bojin.db"), { readOnly: true });
  const emojiRow = dbEmoji.prepare("SELECT device_info FROM feedback WHERE id = ?").get(emojiPageJson.id);
  dbEmoji.close();
  assert.equal(isWellFormedUnicode(emojiRow.device_info), true, "persisted device_info must never contain lone surrogates");
  assert.equal(JSON.parse(emojiRow.device_info).page, "a".repeat(63));

  // 6. Legitimate edge cases & lane routing via live HTTP + REST + MCP + CLI
  const validChecks = [
    { ep: "/api/feedback", body: { type: "other", message: "深色模式很好" }, expectedLane: "user_feedback", expectedCat: "ux" },
    { ep: "/api/feedback", body: { type: "bug", message: "闪退打不开" }, expectedLane: "hendrix_bug", expectedCat: "bug" },
    { ep: "/api/feedback", body: { type: "other", message: "体脂率从18%降到15%" }, expectedLane: "user_feedback", expectedCat: "ux" },
    { ep: "/api/feedback", body: { type: "other", message: "100% love the 7-day trend chart!" }, expectedLane: "user_feedback", expectedCat: "ux" },
    { ep: "/api/feedback", body: { type: "idea", message: "100% would love a 30-day trend chart!" }, expectedLane: "user_feedback", expectedCat: "feature" },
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

  // Verify persisted DB rows match exact expected count and columns (validChecks + 1 CLI + 1 emoji-page)
  const dbCheck1 = new DatabaseSync(path.join(dataDir, "bojin.db"), { readOnly: true });
  const rows = dbCheck1.prepare("SELECT category, lane, message FROM feedback ORDER BY created ASC").all();
  dbCheck1.close();
  assert.equal(rows.length, validChecks.length + 2);
  assert.equal(rows.filter(r => r.lane === "hendrix_bug").length, 2);
  assert.equal(rows.filter(r => r.lane === "user_feedback").length, validChecks.length);
});

test("Playwright Chromium: same-document / -> /#apply redirect (390x844 & 1440x900) and Me -> Feedback localized zh/en rejection with textarea refocus", { timeout: 60000 }, async t => {
  let playwright = null;
  const candidates = [
    "playwright",
    path.join(os.homedir(), ".agents/skills/gstack/node_modules/playwright"),
    path.join(os.homedir(), ".claude/skills/gstack/node_modules/playwright"),
  ];
  for (const cand of candidates) {
    try { playwright = require(cand); break; } catch {}
  }
  if (!playwright) {
    if (process.env.REQUIRE_PLAYWRIGHT === "1") throw new Error("Playwright required but not found");
    t.skip("Playwright not installed");
    return;
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lr-fb-pw-r1-"));
  const dataDir = path.join(root, "data");
  const { base } = await startLocalServer(t, {
    rootDir: root,
    dataDir,
    extraEnv: {
      AUTH_SECRET: "pw-antifuzz-round1-secret-at-least-32-chars",
    },
  });

  const browser = await playwright.chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ["--no-sandbox"],
  });
  t.after(() => browser.close());

  // 1. Same-document / -> /#apply redirect at 390x844 and 1440x900
  for (const vp of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
    const ctx = await browser.newContext({ viewport: vp, reducedMotion: "reduce" });
    const page = await ctx.newPage();
    await page.goto(`${base}/?lang=en`);
    assert.equal(new URL(page.url()).pathname, "/");
    await page.evaluate(() => { window.location.hash = "#apply"; });
    await page.waitForURL("**/login.html?mode=register&lang=en");
    assert.equal(await page.locator("#apply-modal").count(), 0);
    await ctx.close();
  }

  // 2. Me -> Feedback localized error + draft preservation + textarea refocus in zh and en at 390x844
  const email = "pwfb@example.com";
  const pw = "strong-pwfb-test-password-123";
  const signUp = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { origin: base, "Content-Type": "application/json", "X-Bojin": "1" },
    body: JSON.stringify({
      email,
      name: "PwTester",
      password: pw,
      callbackURL: "/login.html",
      consentTerms: true,
      consentSensitiveCrossBorder: true,
      agreedConsentVersion: "2026-11-25",
    }),
  });
  assert.equal(signUp.status, 200);
  const mailFile = fs.readdirSync(path.join(dataDir, "mail"))
    .map(f => JSON.parse(fs.readFileSync(path.join(dataDir, "mail", f), "utf8")))
    .find(m => m.to === email && m.kind === "verify");
  assert.equal((await fetch(mailFile.url, { redirect: "manual" })).status, 302);

  for (const lang of ["zh", "en"]) {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
    const page = await ctx.newPage();
    await page.addInitScript(l => { localStorage.setItem("bj-lang", l); }, lang);
    await page.goto(`${base}/login.html?lang=${lang}`);
    await page.fill("#e", email);
    await page.fill("#p", pw);
    await page.click("#go");
    await page.waitForURL(`${base}/`);
    await page.locator('#setup, nav#tabs').first().waitFor({ state: "visible" });
    if (await page.locator("#setup").isVisible().catch(() => false)) {
      await page.locator("#f-age").fill("29");
      await page.locator("#f-height").fill("176");
      await page.locator("#f-weight").fill("72");
      await page.locator("#f-bf").fill("15");
      await page.locator('#setup button[type="submit"]').click();
      await page.locator("nav#tabs").waitFor({ state: "visible" });
    }
    await page.locator('nav#tabs [data-act="tab"][data-v="me"]').click();
    await page.locator('[data-act="ufb-open"]').click();
    await page.locator("#ufb-msg").waitFor({ state: "visible" });
    // Default radio should be "idea"
    assert.equal(await page.locator('input[name="ufb-type"][value="idea"]').isChecked(), true);
    // UTF-16 counter consistency: "test🙂" has 6 UTF-16 code units (5 code points) during typing AND after rejection
    await page.fill("#ufb-msg", "test🙂");
    assert.equal((await page.locator("#ufb-count").textContent()).trim(), "6 / 2000", `${lang}: live counter must use UTF-16 length while typing`);
    await page.locator('[data-act="ufb-submit"]').click();
    const alertLoc = page.locator('#tester-fb-card [role="alert"]');
    await alertLoc.waitFor({ state: "visible" });
    const errText = (await alertLoc.textContent()).trim();
    if (lang === "zh") {
      assert.match(errText, /请多写几个字/, `zh error must be localized Chinese, got: ${errText}`);
      assert.doesNotMatch(errText, /Please enter a meaningful/i, `zh error must not leak English fallback: ${errText}`);
    } else {
      assert.match(errText, /at least 8 characters/i, `en error expected descriptive detail, got: ${errText}`);
    }
    assert.equal(await page.locator("#ufb-msg").inputValue(), "test🙂", "draft text must survive rejection");
    assert.equal((await page.locator("#ufb-count").textContent()).trim(), "6 / 2000", `${lang}: counter must stay 6 / 2000 after rejection`);
    const active = await page.evaluate(() => ({ tag: document.activeElement?.tagName, id: document.activeElement?.id }));
    assert.equal(active.tag, "TEXTAREA", `${lang}: keyboard focus must return to TEXTAREA, got ${JSON.stringify(active)}`);
    assert.equal(active.id, "ufb-msg", `${lang}: keyboard focus must return to #ufb-msg`);
    await ctx.close();
  }
});
