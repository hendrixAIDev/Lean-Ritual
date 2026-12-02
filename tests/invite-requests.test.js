"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");

const {
  MAX_BODY_BYTES,
  MAX_NAME_LEN,
  MAX_GOAL_LEN,
  MAX_NOTE_LEN,
  DEFAULT_RETENTION_DAYS,
  MAX_RETENTION_DAYS,
  inviteRequestOptions,
  pruneInviteRequestData,
  formatAlertBody,
  sendInviteRequestAlert,
  createInviteRequests,
  parseSystemdEnvFile,
  loadEnvFile,
  countBetaSpots,
  fulfillInviteRequests
} = require("../lib/invite-requests");
const { createInvitations } = require("../lib/invitations");
const { createMailer } = require("../lib/mail");
const { createSnapshot, restoreSnapshot } = require("../lib/snapshots");
const { readLedger, validateLedger } = require("../lib/deletion-ledger");
const { collectDailySummary, formatSummaryText } = require("../lib/daily-summary");

const ROOT = path.resolve(__dirname, "..");
const AXE = fs.readFileSync(path.join(ROOT, "tests/fixtures/axe-core/axe.min.js"), "utf8");

function loadPlaywright() {
  try {
    const pw = require("playwright");
    if (pw?.chromium) return { chromium: pw.chromium, executablePath: process.env.CHROMIUM_PATH || undefined };
  } catch {}
  try {
    const { resolvePlaywright } = require("../tools/demo-video/playwright-loader");
    return resolvePlaywright();
  } catch {
    return null;
  }
}

const PW = loadPlaywright();

function openMemoryDb() {
  return new DatabaseSync(":memory:");
}

function rowObj(row) {
  return row ? { ...row } : null;
}

test("unit: validation, strict no-op pending dedup, decoupled metadata-only alerts, hashed-IP limits & retention prune", async () => {
  const db = openMemoryDb();
  let nowMs = Date.parse("2026-11-27T10:00:00.000Z");
  const alerts = [];
  const logs = [];
  let alertDelayMs = 0;
  const fetcher = async (url, init) => {
    if (alertDelayMs > 0) await new Promise(r => setTimeout(r, alertDelayMs));
    alerts.push({ url, headers: init.headers, body: init.body, redirect: init.redirect });
    return { status: 200 };
  };

  const svc = createInviteRequests(db, {
    ipHourly: 4,
    ipDaily: 6,
    globalDaily: 8,
    retentionDays: 90,
    alertUrl: "https://ntfy.example.com/secret-topic",
    ipHashSecret: "unit-test-secret-key-at-least-32-chars",
    fetcher,
    now: () => nowMs,
    log: msg => logs.push(String(msg))
  });

  // 1. Valid mainland China phone normalization (+86) + decoupled non-blocking webhook timing
  alertDelayMs = 300;
  const t0 = Date.now();
  const r1 = await svc.submit({
    name: "  小\u200E明\t测试  ",
    contactKind: "phone",
    contactValue: "138 0013 8000",
    goal: "减脂 5kg，我有哮喘和膝伤，微信号 secret_wx_123",
    note: "私密补充说明",
    lang: "zh"
  }, { ip: "203.0.113.10" });
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 150, `submit must not await external webhook latency (took ${elapsedMs}ms)`);
  assert.equal(r1.ok, true);
  assert.equal(r1.honeypot, false);
  assert.equal(r1.deduplicated, false);
  assert.match(r1.id, /^req_[0-9a-f]{12}$/);
  assert.equal(alerts.length, 0, "slow webhook still in flight right after submit returns");
  await svc.flushPendingAlerts();
  alertDelayMs = 0;

  const origPhoneRow = rowObj(db.prepare("SELECT * FROM invite_requests WHERE id = ?").get(r1.id));
  assert.equal(origPhoneRow.name, "小明 测试");
  assert.equal(origPhoneRow.contact_kind, "phone");
  assert.equal(origPhoneRow.contact_value, "+8613800138000");
  assert.equal(origPhoneRow.note, "私密补充说明");
  assert.equal(origPhoneRow.status, "pending");

  // Alert payload is strictly metadata only: ZERO free text (no name, contact, goal, or note)
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].redirect, "manual");
  assert.equal(alerts[0].body, `[invite-request] #${r1.id} (phone, zh)`);
  for (const leak of ["13800138000", "+8613800138000", "小明", "哮喘", "膝伤", "secret_wx_123", "私密补充说明", "减脂"]) {
    assert.ok(!alerts[0].body.includes(leak), `alert leaked ${leak}: ${alerts[0].body}`);
  }

  // Rate-limit table never stores raw IP
  const rlRows = db.prepare("SELECT bucket, window, n FROM invite_request_rate_limits").all();
  assert.ok(rlRows.some(r => r.bucket.startsWith("ip:") && !r.bucket.includes("203.0.113.10")));
  assert.ok(rlRows.every(r => !JSON.stringify(r).includes("203.0.113.10")));

  // 2. Strict no-op pending deduplication for normalized PHONE:
  // Every column of the original row must stay 100% unchanged and no second alert fires.
  nowMs += 60 * 1000;
  const r1Dup = await svc.submit({
    name: "恶意覆盖者",
    contactKind: "phone",
    contactValue: "+86-138-0013-8000",
    goal: "被替换的目标",
    note: "被替换的备注",
    lang: "en"
  }, { ip: "203.0.113.10" });
  await svc.flushPendingAlerts();

  assert.equal(r1Dup.ok, true);
  assert.equal(r1Dup.deduplicated, true);
  assert.equal(r1Dup.id, r1.id);
  assert.equal(alerts.length, 1, "no duplicate alert for pending phone duplicate");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM invite_requests").get().n, 1);
  assert.deepEqual(
    rowObj(db.prepare("SELECT * FROM invite_requests WHERE id = ?").get(r1.id)),
    origPhoneRow,
    "every column of the original pending phone row must remain untouched"
  );

  // 3. Valid email submission + strict no-op pending deduplication for normalized EMAIL
  const rEmail = await svc.submit({
    name: "A", // single-character name: still never in metadata-only alert
    contactKind: "email",
    contactValue: "  Alice@Example.COM ",
    goal: "Stay consistent with lifting",
    note: "Private note",
    lang: "en"
  }, { ip: "203.0.113.10" });
  await svc.flushPendingAlerts();
  assert.equal(alerts.length, 2);
  assert.equal(alerts[1].body, `[invite-request] #${rEmail.id} (email, en)`);
  const origEmailRow = rowObj(db.prepare("SELECT * FROM invite_requests WHERE id = ?").get(rEmail.id));
  assert.equal(origEmailRow.contact_value, "alice@example.com");

  nowMs += 60 * 1000;
  const rEmailDup = await svc.submit({
    name: "Attacker Overwrite",
    contactKind: "email",
    contactValue: "alice@example.com",
    goal: "Overwritten goal",
    note: "Overwritten note",
    lang: "zh"
  }, { ip: "203.0.113.10" });
  await svc.flushPendingAlerts();
  assert.equal(rEmailDup.ok, true);
  assert.equal(rEmailDup.deduplicated, true);
  assert.equal(alerts.length, 2, "no duplicate alert for pending email duplicate");
  assert.deepEqual(
    rowObj(db.prepare("SELECT * FROM invite_requests WHERE id = ?").get(rEmail.id)),
    origEmailRow,
    "every column of the original pending email row must remain untouched"
  );

  // 4. Honeypot silent drop: returns ok without storing, alerting, or burning rate-limit quota
  const hp = await svc.submit({
    name: "SpamBot",
    contactKind: "email",
    contactValue: "bot@spam.example",
    goal: "Buy cheap stuff",
    website: "https://spam.example"
  }, { ip: "203.0.113.10" });
  assert.equal(hp.ok, true);
  assert.equal(hp.honeypot, true);
  assert.equal(alerts.length, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM invite_requests").get().n, 2);

  // 5. Per-IP hourly limit (4/hr reached for 203.0.113.10)
  await assert.rejects(
    () => svc.submit({
      name: "Fifth",
      contactKind: "email",
      contactValue: "fifth@example.com",
      goal: "Get leaner"
    }, { ip: "203.0.113.10" }),
    err => err.status === 429 && err.code === "rate_limited"
  );

  // Advance 1 hour -> hourly bucket resets, daily bucket still tracks 4/6
  nowMs += 60 * 60 * 1000;
  const rUs = await svc.submit({
    name: "Alex",
    contactKind: "phone",
    contactValue: "+1 (415) 555-2671",
    goal: "Build strength",
    lang: "en"
  }, { ip: "203.0.113.10" });
  assert.equal(db.prepare("SELECT contact_value FROM invite_requests WHERE id = ?").get(rUs.id).contact_value, "+14155552671");

  await svc.submit({ name: "Sixth", contactKind: "email", contactValue: "sixth@example.com", goal: "Cut weight" }, { ip: "203.0.113.10" });

  // 6. Per-IP daily limit (6/day reached even after another hour)
  nowMs += 60 * 60 * 1000;
  await assert.rejects(
    () => svc.submit({ name: "Seventh", contactKind: "email", contactValue: "seventh@example.com", goal: "Cut weight" }, { ip: "203.0.113.10" }),
    err => err.status === 429 && err.code === "rate_limited"
  );

  // 7. Global daily limit (8/day across IPs)
  await svc.submit({ name: "G1", contactKind: "email", contactValue: "g1@example.com", goal: "Goal 1" }, { ip: "203.0.113.20" });
  await svc.submit({ name: "G2", contactKind: "email", contactValue: "g2@example.com", goal: "Goal 2" }, { ip: "203.0.113.20" });
  await assert.rejects(
    () => svc.submit({ name: "G3", contactKind: "email", contactValue: "g3@example.com", goal: "Goal 3" }, { ip: "203.0.113.30" }),
    err => err.status === 429 && err.code === "rate_limited"
  );
  await svc.flushPendingAlerts();

  // 8. Validation rejections (advance 1 day)
  nowMs += 24 * 60 * 60 * 1000;
  await assert.rejects(() => svc.submit({ name: " ", contactKind: "email", contactValue: "a@b.com", goal: "x" }), e => e.code === "name_required");
  await assert.rejects(() => svc.submit({ name: "a".repeat(MAX_NAME_LEN + 1), contactKind: "email", contactValue: "a@b.com", goal: "x" }), e => e.code === "name_too_long");
  await assert.rejects(() => svc.submit({ name: "A\x00B", contactKind: "email", contactValue: "a@b.com", goal: "x" }), e => e.code === "bad_request");
  await assert.rejects(() => svc.submit({ name: "A", contactKind: "fax", contactValue: "123", goal: "x" }), e => e.code === "invalid_contact_kind");
  await assert.rejects(() => svc.submit({ name: "A", contactKind: "email", contactValue: "not-an-email", goal: "x" }), e => e.code === "invalid_email");
  await assert.rejects(() => svc.submit({ name: "A", contactKind: "email", contactValue: "phone-123@phone.leanritual.invalid", goal: "x" }), e => e.code === "invalid_email");
  await assert.rejects(() => svc.submit({ name: "A", contactKind: "phone", contactValue: "12345", goal: "x" }), e => e.code === "invalid_phone");
  await assert.rejects(() => svc.submit({ name: "A", contactKind: "email", contactValue: "a@b.com", goal: "" }), e => e.code === "goal_required");
  await assert.rejects(() => svc.submit({ name: "A", contactKind: "email", contactValue: "a@b.com", goal: "g".repeat(MAX_GOAL_LEN + 1) }), e => e.code === "goal_too_long");
  await assert.rejects(() => svc.submit({ name: "A", contactKind: "email", contactValue: "a@b.com", goal: "ok", note: "n".repeat(MAX_NOTE_LEN + 1) }), e => e.code === "note_too_long");

  // 9. Retention max cap clamping (<= 90 days) & deterministic retention/rate-limit pruning
  assert.equal(DEFAULT_RETENTION_DAYS, 90);
  assert.equal(MAX_RETENTION_DAYS, 90);
  assert.equal(inviteRequestOptions({}).retentionDays, 90);
  assert.equal(inviteRequestOptions({ INVITE_REQUEST_RETENTION_DAYS: "30" }).retentionDays, 30);
  assert.equal(inviteRequestOptions({ INVITE_REQUEST_RETENTION_DAYS: "91" }).retentionDays, 90);
  assert.equal(inviteRequestOptions({ INVITE_REQUEST_RETENTION_DAYS: "3650" }).retentionDays, 90);
  assert.throws(() => inviteRequestOptions({ INVITE_REQUEST_RETENTION_DAYS: "0" }));
  assert.throws(() => inviteRequestOptions({ INVITE_REQUEST_RETENTION_DAYS: "-5" }));
  assert.throws(() => inviteRequestOptions({ INVITE_REQUEST_RETENTION_DAYS: "abc" }));

  // Even when a caller passes retentionDays > 90 directly to pruneInviteRequestData, it clamps to 90 days
  nowMs += 95 * 24 * 60 * 60 * 1000; // 95 days later -> all prior requests & rate-limit buckets expired
  const fresh = await svc.submit({ name: "Fresh", contactKind: "email", contactValue: "fresh@example.com", goal: "Keep me" }, { ip: "203.0.113.99" });
  await svc.flushPendingAlerts();
  // Insert an old rate-limit bucket explicitly to prove deterministic prune clears it independently of submit()
  db.prepare("INSERT OR REPLACE INTO invite_request_rate_limits (bucket, window, n) VALUES ('ip:oldbucket', 'd:2026-01-01', 3)").run();
  const pruned = pruneInviteRequestData(db, { nowMs, retentionDays: 365 });
  assert.ok(pruned.deletedRequests >= 6, `expected expired requests pruned under 90-day clamp, got ${pruned.deletedRequests}`);
  assert.ok(pruned.deletedRateLimits >= 1, `expected expired rate-limit buckets pruned, got ${pruned.deletedRateLimits}`);
  assert.deepEqual(
    db.prepare("SELECT id FROM invite_requests").all().map(r => r.id),
    [fresh.id],
    "only fresh request remains after 90-day clamped retention prune"
  );
  // Expired requests get tombstones in invite_request_deletions (zero PII)
  assert.ok(db.prepare("SELECT 1 FROM invite_request_deletions WHERE id = ?").get(r1.id));
  assert.ok(db.prepare("SELECT 1 FROM invite_request_deletions WHERE id = ?").get(rEmail.id));
  assert.equal(db.prepare("SELECT 1 FROM invite_request_rate_limits WHERE bucket = 'ip:oldbucket'").get(), undefined);

  // 10. Alert formatting & failure handling never leaks ALERT_URL
  assert.equal(formatAlertBody({ id: "req_1234567890ab", contactKind: "email", lang: "en" }), "[invite-request] #req_1234567890ab (email, en)");
  const failLogs = [];
  const resErr = await sendInviteRequestAlert({
    alertUrl: "https://ntfy.example.com/ultra-secret-topic-xyz",
    record: { id: "req_1234567890ab", contactKind: "email", lang: "zh" },
    fetcher: async () => { throw new Error("network down"); },
    log: msg => failLogs.push(String(msg))
  });
  assert.equal(resErr.sent, false);
  assert.ok(failLogs.length >= 1);
  assert.ok(failLogs.every(l => !l.includes("ultra-secret-topic-xyz")), "never logs ALERT_URL");

  db.close();
});

test("HTTP integration + body timeout + admin CLI (list/show/mark/delete/prune) + deletion-ledger restore replay + daily-summary", { timeout: 30000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ritual-invite-req-"));
  const dataDir = path.join(dir, "data");
  const port = 18112;
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    DATA_DIR: dataDir,
    PORT: String(port),
    HOST: "127.0.0.1",
    AUTH_BASE_URL: base,
    AUTH_SECRET: "invite-requests-http-test-secret-32-chars",
    COOKIE_SECURE: "0",
    TRUST_PROXY: "1",
    MAIL_MODE: "file",
    OPENROUTER_API_KEY: "",
    GEMINI_API_KEY: "",
    INVITE_REQUEST_IP_HOURLY_LIMIT: "3",
    INVITE_REQUEST_IP_DAILY_LIMIT: "5",
    INVITE_REQUEST_GLOBAL_DAILY_LIMIT: "8",
    INVITE_REQUEST_BODY_TIMEOUT_MS: "250",
    ALERT_URL: ""
  };

  const child = spawn(process.execPath, ["server.js"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", d => { stdout += d; });
  child.stderr.on("data", d => { stderr += d; });
  t.after(async () => {
    if (child.exitCode === null) {
      const stopped = new Promise(r => child.once("exit", r));
      child.kill();
      await stopped;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("startup timeout: " + stderr)), 8000);
    child.stdout.once("data", () => { clearTimeout(timer); resolve(); });
    child.once("exit", () => { clearTimeout(timer); reject(new Error(stderr)); });
  });

  const post = (body, { csrf = true, ip = "198.51.100.1", lang = "zh", rawBody = null } = {}) =>
    fetch(base + "/api/invite-requests", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(csrf ? { "X-Bojin": "1" } : {}),
        "X-Forwarded-For": ip,
        "X-Ritual-Lang": lang
      },
      body: rawBody !== null ? rawBody : JSON.stringify(body)
    });

  // CSRF required
  const noCsrf = await post({ name: "A", contactKind: "email", contactValue: "a@example.com", goal: "fit" }, { csrf: false });
  assert.equal(noCsrf.status, 403);
  assert.equal((await noCsrf.json()).error, "csrf");

  // GET rejected with 405
  assert.equal((await fetch(base + "/api/invite-requests")).status, 405);

  // Oversized body rejected with 413
  const tooBig = await post(null, { rawBody: JSON.stringify({ name: "A", contactKind: "email", contactValue: "a@example.com", goal: "x".repeat(MAX_BODY_BYTES + 100) }) });
  assert.equal(tooBig.status, 413);

  // Slow-drip chunked upload hits route-level body deadline (408 request_timeout) promptly
  const slowStart = Date.now();
  const slowResult = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: "/api/invite-requests",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Transfer-Encoding": "chunked",
        "X-Bojin": "1",
        "X-Forwarded-For": "198.51.100.99"
      }
    }, res => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", c => { data += c; });
      res.on("end", () => resolve({ status: res.statusCode, body: data, elapsedMs: Date.now() - slowStart }));
    });
    req.on("error", err => {
      // Ignore ECONNRESET/EPIPE after server closes timed-out socket
      if (!["ECONNRESET", "EPIPE"].includes(err.code)) reject(err);
    });
    req.write('{"name":"slow-drip'); // deliberately never call req.end()
  });
  assert.equal(slowResult.status, 408);
  assert.equal(JSON.parse(slowResult.body).error, "request_timeout");
  assert.ok(slowResult.elapsedMs < 2000, `slow body should abort promptly (took ${slowResult.elapsedMs}ms)`);

  // Valid phone (+86) submission
  const pRes = await post({
    name: "张三私密昵称",
    contactKind: "phone",
    contactValue: "139 0013 9000",
    goal: "减脂增肌",
    note: "微信 zhangsan_secret",
    lang: "zh"
  }, { ip: "198.51.100.1" });
  assert.equal(pRes.status, 200);
  assert.deepEqual(await pRes.json(), { ok: true });

  // Duplicate pending phone is a strict no-op (original fields preserved intact)
  const pDup = await post({
    name: "恶意替换名称",
    contactKind: "phone",
    contactValue: "+8613900139000",
    goal: "恶意替换目标",
    note: "恶意替换备注",
    lang: "en"
  }, { ip: "198.51.100.1" });
  assert.equal(pDup.status, 200);
  assert.deepEqual(await pDup.json(), { ok: true });

  // Valid email submission
  const eRes = await post({
    name: "Jane SecretName",
    contactKind: "email",
    contactValue: "Jane.Secret@Example.COM",
    goal: "Build strength and track protein",
    lang: "en"
  }, { ip: "198.51.100.1", lang: "en" });
  assert.equal(eRes.status, 200);
  assert.deepEqual(await eRes.json(), { ok: true });

  // Second email from another IP (for delete --contact test)
  const e2Res = await post({
    name: "RemoveMe",
    contactKind: "email",
    contactValue: "remove.me@example.com",
    goal: "Test deletion by contact",
    lang: "en"
  }, { ip: "198.51.100.2", lang: "en" });
  assert.equal(e2Res.status, 200);

  // Honeypot silent drop
  const hpRes = await post({
    name: "Bot",
    contactKind: "email",
    contactValue: "bot@example.com",
    goal: "Spam",
    website: "http://spam.test"
  }, { ip: "198.51.100.1" });
  assert.equal(hpRes.status, 200);
  assert.deepEqual(await hpRes.json(), { ok: true });

  // 4th real request from 198.51.100.1 hits per-IP hourly limit (3)
  const limited = await post({
    name: "Over",
    contactKind: "email",
    contactValue: "over@example.com",
    goal: "Goal"
  }, { ip: "198.51.100.1" });
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).error, "rate_limited");

  // Zero PII in server logs
  const combinedLogs = stdout + "\n" + stderr;
  for (const secret of ["13900139000", "jane.secret@example.com", "Jane.Secret@Example.COM", "张三私密昵称", "Jane SecretName", "zhangsan_secret", "恶意替换名称"]) {
    assert.ok(!combinedLogs.includes(secret), `server log leaked PII: ${secret}`);
  }
  assert.match(combinedLogs, /invite-request.*"contactKind":"phone".*"status":"created"/);
  assert.match(combinedLogs, /invite-request.*"contactKind":"phone".*"status":"duplicate"/);
  assert.match(combinedLogs, /invite-request.*"contactKind":"email".*"status":"created"/);

  // Admin CLI: list, show, mark (while server is running, sharing data-access lease)
  const runAdmin = args => spawnSync(process.execPath, ["scripts/invite-requests-admin.js", ...args], {
    cwd: ROOT,
    env,
    encoding: "utf8",
    timeout: 5000
  });

  const listAll = runAdmin(["list", "--json"]);
  assert.equal(listAll.status, 0, listAll.stderr);
  const items = JSON.parse(listAll.stdout);
  assert.equal(items.length, 3, "honeypot dropped and duplicate pending did not duplicate");
  const phoneItem = items.find(i => i.contactKind === "phone");
  const emailItem = items.find(i => i.contactValue === "jane.secret@example.com");
  const removeItem = items.find(i => i.contactValue === "remove.me@example.com");
  assert.equal(phoneItem.contactValue, "+8613900139000");
  assert.equal(phoneItem.name, "张三私密昵称", "pending duplicate did not overwrite name");
  assert.equal(phoneItem.goal, "减脂增肌", "pending duplicate did not overwrite goal");
  assert.equal(phoneItem.note, "微信 zhangsan_secret", "pending duplicate did not overwrite note");
  assert.equal(phoneItem.lang, "zh", "pending duplicate did not overwrite lang");
  assert.equal(phoneItem.created, phoneItem.updated, "pending duplicate did not bump updated");

  const shown = runAdmin(["show", phoneItem.id, "--json"]);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(JSON.parse(shown.stdout).id, phoneItem.id);

  const shownText = runAdmin(["show", phoneItem.id]);
  assert.equal(shownText.status, 0, shownText.stderr);
  assert.match(shownText.stdout, /Status:\s+pending/);
  assert.match(shownText.stdout, /\+8613900139000/);

  const marked = runAdmin(["mark", phoneItem.id, "--status", "invited", "--note", "sent via WeChat", "--json"]);
  assert.equal(marked.status, 0, marked.stderr);
  const markedObj = JSON.parse(marked.stdout);
  assert.equal(markedObj.status, "invited");
  assert.equal(markedObj.statusNote, "sent via WeChat");

  const listPending = runAdmin(["list", "--status", "pending", "--json"]);
  assert.equal(listPending.status, 0, listPending.stderr);
  assert.deepEqual(JSON.parse(listPending.stdout).map(i => i.id).sort(), [emailItem.id, removeItem.id].sort());

  const listInvited = runAdmin(["list", "--status", "invited", "--json"]);
  assert.equal(listInvited.status, 0, listInvited.stderr);
  assert.deepEqual(JSON.parse(listInvited.stdout).map(i => i.id), [phoneItem.id]);

  const badStatus = runAdmin(["mark", emailItem.id, "--status", "all"]);
  assert.notEqual(badStatus.status, 0);
  const missingId = runAdmin(["show", "req_nonexistent"]);
  assert.notEqual(missingId.status, 0);

  // Stop server, take snapshot BEFORE deletions, then delete by ID and by --contact,
  // and verify deletion-ledger replay prevents resurrection on restore!
  const stopped = new Promise(r => child.once("exit", r));
  child.kill();
  await stopped;

  const snapBeforeDelete = path.join(dir, "backups", "snapshot-20261127T120000Z");
  await createSnapshot(dataDir, snapBeforeDelete);

  // Daily summary on snapshot before deletions
  const summary = collectDailySummary({
    dataDir,
    snapshotDir: snapBeforeDelete,
    noJournal: true,
    noSystemd: true
  });
  assert.equal(summary.inviteRequests.snapshotAvailable, true);
  assert.equal(summary.inviteRequests.tablePresent, true);
  assert.equal(summary.inviteRequests.pendingTotal, 2);
  assert.deepEqual(summary.inviteRequests.byStatus, { pending: 2, invited: 1, dismissed: 0 });
  assert.deepEqual(summary.inviteRequests.last24h, { new: 3, byKind: { phone: 1, email: 2 } });
  assert.deepEqual(summary.inviteRequests.trialToDate, { new: 3, byKind: { phone: 1, email: 2 } });

  const reportText = formatSummaryText(summary);
  assert.match(reportText, /\[内测申请 \/ Invite Requests\]/);
  assert.match(reportText, /待处理 \(pending\): 2/);
  const summaryBlob = JSON.stringify(summary) + "\n" + reportText;
  for (const secret of ["13900139000", "jane.secret@example.com", "张三私密昵称", "Jane SecretName", "减脂增肌"]) {
    assert.ok(!summaryBlob.includes(secret), `daily-summary leaked PII: ${secret}`);
  }

  // Delete by ID (phoneItem) and by --contact (removeItem, case-insensitive email)
  const delById = runAdmin(["delete", phoneItem.id, "--json"]);
  assert.equal(delById.status, 0, delById.stderr);
  assert.deepEqual(JSON.parse(delById.stdout).deletedIds, [phoneItem.id]);

  const delByContact = runAdmin(["delete", "--contact", "REMOVE.ME@EXAMPLE.COM", "--json"]);
  assert.equal(delByContact.status, 0, delByContact.stderr);
  assert.deepEqual(JSON.parse(delByContact.stdout).deletedIds, [removeItem.id]);

  // Verify deletion ledger contains ONLY random req_* IDs + timestamps (zero PII)
  const ledger = readLedger(dataDir);
  assert.equal(ledger.version, 1);
  assert.deepEqual(ledger.inviteRequests.map(r => r.id).sort(), [phoneItem.id, removeItem.id].sort());
  const ledgerStr = JSON.stringify(ledger);
  for (const secret of ["13900139000", "remove.me@example.com", "张三私密昵称", "RemoveMe"]) {
    assert.ok(!ledgerStr.includes(secret), `deletion ledger leaked PII: ${secret}`);
  }
  // Backward compatibility & validation of validateLedger
  assert.ok(validateLedger({ version: 1, exportedAt: new Date().toISOString(), users: [] }));
  assert.throws(() => validateLedger({ version: 1, exportedAt: new Date().toISOString(), users: [], inviteRequests: [{ id: "bad_id", deleted: "2026-11-27T00:00:00Z" }] }));

  // Restore older pre-delete snapshot with latest deletion ledger -> deleted requests MUST stay gone!
  const restoredDir = path.join(dir, "restored");
  restoreSnapshot(snapBeforeDelete, restoredDir, ledger);
  const restoredDb = new DatabaseSync(path.join(restoredDir, "bojin.db"), { readOnly: true });
  try {
    const remaining = restoredDb.prepare("SELECT id FROM invite_requests ORDER BY id").all().map(r => r.id);
    assert.deepEqual(remaining, [emailItem.id], "restore replay must erase deleted invite requests and keep others");
    const tombstones = restoredDb.prepare("SELECT id FROM invite_request_deletions ORDER BY id").all().map(r => r.id);
    assert.deepEqual(tombstones, [phoneItem.id, removeItem.id].sort(), "restore replay preserves tombstones");
  } finally {
    restoredDb.close();
  }

  // Admin CLI prune command runs cleanly and rejects --days > 90
  const pruneOut = runAdmin(["prune", "--days", "90", "--json"]);
  assert.equal(pruneOut.status, 0, pruneOut.stderr);
  assert.equal(JSON.parse(pruneOut.stdout).ok, true);
  const pruneTooHigh = runAdmin(["prune", "--days", "91"]);
  assert.notEqual(pruneTooHigh.status, 0, "prune --days must reject values above 90");
});

test("Playwright Chromium: landing invite-request form (zh/en, 375px & desktop, a11y, CSP, phone/email submit)", {
  skip: PW ? false : "Playwright is not installed",
  timeout: 120000
}, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ritual-invite-browser-"));
  const dataDir = path.join(dir, "data");
  const port = 18113;
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    DATA_DIR: dataDir,
    PORT: String(port),
    HOST: "127.0.0.1",
    AUTH_BASE_URL: base,
    AUTH_SECRET: "invite-browser-test-secret-at-least-32-chars",
    COOKIE_SECURE: "0",
    TRUST_PROXY: "0",
    MAIL_MODE: "file",
    OPENROUTER_API_KEY: "",
    GEMINI_API_KEY: "",
    INVITE_REQUEST_IP_HOURLY_LIMIT: "20",
    INVITE_REQUEST_IP_DAILY_LIMIT: "30",
    INVITE_REQUEST_GLOBAL_DAILY_LIMIT: "50",
    ALERT_URL: ""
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
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("startup timeout: " + stderr)), 8000);
    child.stdout.once("data", () => { clearTimeout(timer); resolve(); });
    child.once("exit", () => { clearTimeout(timer); reject(new Error(stderr)); });
  });

  const browser = await PW.chromium.launch({
    executablePath: PW.executablePath || undefined,
    args: ["--no-sandbox"]
  });
  t.after(() => browser.close());

  async function openWatched(options) {
    const context = await browser.newContext(options);
    const page = await context.newPage();
    const log = { errors: [], csp: [], external: [] };
    await page.exposeFunction("__recordCSP", v => log.csp.push(v));
    await page.addInitScript(() => document.addEventListener("securitypolicyviolation", e => window.__recordCSP(e.violatedDirective + " " + e.blockedURI)));
    page.on("console", m => { if (m.type() === "error") log.errors.push(m.text()); });
    page.on("pageerror", e => log.errors.push(e.message));
    page.on("request", r => {
      const u = r.url();
      if (/^https?:/.test(u) && !u.startsWith(base)) log.external.push(u);
    });
    return { context, page, log };
  }

  async function runAxe(page) {
    await page.evaluate(AXE);
    return page.evaluate(async () => {
      const res = await window.axe.run(document, { resultTypes: ["violations"] });
      return res.violations.map(v => `${v.id} (${v.impact}): ${v.nodes.slice(0, 3).map(n => n.target.join(" ")).join(" | ")}`);
    });
  }

  async function assertContactMode(page, expected, label, { modalOpen = true } = {}) {
    const isEmail = expected === "email";
    const state = await page.evaluate(() => ({
      emailPressed: document.querySelector('#apply-method button[data-kind="email"]').getAttribute("aria-pressed"),
      phonePressed: document.querySelector('#apply-method button[data-kind="phone"]').getAttribute("aria-pressed"),
      emailWrapHidden: document.getElementById("apply-email-wrap").hidden,
      phoneWrapHidden: document.getElementById("apply-phone-wrap").hidden,
      ccWrapHidden: document.getElementById("apply-cc-wrap").hidden,
      emailRequired: document.getElementById("apply-email").required,
      phoneRequired: document.getElementById("apply-phone").required,
      emailInputMode: document.getElementById("apply-email").getAttribute("inputmode"),
      phoneInputMode: document.getElementById("apply-phone").getAttribute("inputmode")
    }));
    assert.deepEqual(state, {
      emailPressed: String(isEmail),
      phonePressed: String(!isEmail),
      emailWrapHidden: !isEmail,
      phoneWrapHidden: isEmail,
      ccWrapHidden: isEmail,
      emailRequired: isEmail,
      phoneRequired: !isEmail,
      emailInputMode: "email",
      phoneInputMode: "tel"
    }, label);
    if (modalOpen) {
      assert.equal(await page.locator("#apply-email").isVisible(), isEmail, `${label}: #apply-email visibility`);
      assert.equal(await page.locator("#apply-phone").isVisible(), !isEmail, `${label}: #apply-phone visibility`);
      assert.equal(await page.locator("#apply-cc").isVisible(), !isEmail, `${label}: #apply-cc visibility`);
    }
  }

  // 1. Mobile 375x667 zh flow
  {
    const { context, page, log } = await openWatched({ viewport: { width: 375, height: 667 }, locale: "zh-CN", reducedMotion: "reduce" });
    await page.goto(base + "/?lang=zh");
    const triggers = page.locator('[data-open-apply][data-i="cta.ask"]');
    assert.equal(await triggers.count(), 2);
    assert.equal(await triggers.nth(0).textContent(), "申请内测");
    assert.equal(await triggers.nth(1).textContent(), "申请内测");
    assert.match(await page.locator('footer a[data-i="foot.contact"]').getAttribute("href"), /^mailto:hendrix\.ai\.dev@gmail\.com/);

    await triggers.nth(0).click();
    await page.locator("#apply-modal").waitFor({ state: "visible" });
    assert.equal(await page.locator("#apply-cc").inputValue(), "CN");
    assert.equal(await page.locator('#apply-method button[data-kind="phone"]').getAttribute("aria-pressed"), "true");

    const metrics = await page.evaluate(() => {
      const controls = [...document.querySelectorAll("#apply-modal input:not(#apply-website), #apply-modal select, #apply-modal textarea")];
      const fontSizes = controls.map(el => ({ id: el.id, fs: parseFloat(getComputedStyle(el).fontSize) }));
      const closeBox = document.getElementById("apply-close").getBoundingClientRect();
      const submitBox = document.getElementById("apply-submit").getBoundingClientRect();
      const methodBoxes = [...document.querySelectorAll("#apply-method button")].map(b => b.getBoundingClientRect());
      return {
        fontSizes,
        closeW: closeBox.width, closeH: closeBox.height,
        submitH: submitBox.height,
        methodMinH: Math.min(...methodBoxes.map(b => b.height)),
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        dialogOverflow: document.querySelector(".apply-dialog").scrollWidth - document.querySelector(".apply-dialog").clientWidth
      };
    });
    for (const item of metrics.fontSizes) {
      assert.ok(item.fs >= 16, `${item.id} font-size ${item.fs} < 16px`);
    }
    assert.ok(metrics.closeW >= 44 && metrics.closeH >= 44, `close tap target ${metrics.closeW}x${metrics.closeH}`);
    assert.ok(metrics.submitH >= 44, `submit height ${metrics.submitH}`);
    assert.ok(metrics.methodMinH >= 44, `method toggle height ${metrics.methodMinH}`);
    assert.equal(metrics.overflow, 0, "no page horizontal overflow on 375px");
    assert.equal(metrics.dialogOverflow, 0, "no modal horizontal overflow on 375px");

    assert.deepEqual(await runAxe(page), [], "axe violations in zh 375px modal");

    await page.keyboard.press("Escape");
    await page.locator("#apply-modal").waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => document.activeElement?.matches('.hero [data-open-apply]')), true, "focus restored to hero trigger");

    await triggers.nth(0).click();
    await page.fill("#apply-name", "林小满");
    await page.fill("#apply-phone", "138 0013 8888");
    await page.click("#apply-submit");
    assert.equal(await page.locator("#apply-err").textContent(), "请填写你想达成的目标");

    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "EN" }).click();
    assert.equal(await triggers.nth(0).textContent(), "Request an invite");
    assert.equal(await triggers.nth(1).textContent(), "Request an invite");
    await triggers.nth(0).click();
    assert.equal(await page.locator("#apply-name").inputValue(), "林小满");
    assert.equal(await page.locator("#apply-phone").inputValue(), "138 0013 8888");
    assert.equal(await page.locator("#apply-err").textContent(), "Please tell us your goal.");
    assert.equal(await page.locator('#apply-method button[data-kind="phone"]').getAttribute("aria-pressed"), "true");

    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "中" }).click();
    await triggers.nth(0).click();
    await page.fill("#apply-goal", "3 个月减脂 4 公斤并规律力量训练");
    await page.fill("#apply-note", "微信号 lin_test");
    await page.click("#apply-submit");
    await page.locator("#apply-done").waitFor({ state: "visible" });
    assert.equal(
      await page.locator(".apply-done-msg").textContent(),
      "已收到你的内测申请！我们会尽快把专属邀请链接发到你留下的联系方式。"
    );

    assert.deepEqual([log.errors, log.csp, log.external], [[], [], []]);
    await context.close();
  }

  // 2. Desktop 1440x900 en flow + #apply/?apply=1 + language-switch contact mode rules + post-submit/reset
  {
    const { context, page, log } = await openWatched({ viewport: { width: 1440, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
    await page.goto(base + "/?lang=en&apply=1");
    await page.locator("#apply-modal").waitFor({ state: "visible" });
    await assertContactMode(page, "email", "en ?apply=1 defaults to email");
    assert.equal(await page.locator('.apply-privacy a[href="/privacy.html"]').textContent(), "Privacy Notice");

    assert.deepEqual(await runAxe(page), [], "axe violations in en 1440px modal");

    let sawDisabled = false;
    await page.route("**/api/invite-requests", async route => {
      sawDisabled = await page.locator("#apply-submit").isDisabled();
      await route.continue();
    });
    await page.fill("#apply-name", "Taylor");
    await page.fill("#apply-email", "taylor@example.com");
    await page.fill("#apply-goal", "Lean out and track protein");
    await page.click("#apply-submit");
    await page.locator("#apply-done").waitFor({ state: "visible" });
    assert.equal(sawDisabled, true, "submit button disabled while in-flight");
    assert.equal(
      await page.locator(".apply-done-msg").textContent(),
      "Request received! We'll send your personal invite link to the contact you provided soon."
    );
    await page.unroute("**/api/invite-requests");

    // Direct load at /?lang=en#apply defaults to Email; switching to Phone submits Phone, then resets back to Email on reopen
    await page.goto(base + "/?lang=en#apply");
    await page.locator("#apply-modal").waitFor({ state: "visible" });
    await assertContactMode(page, "email", "en /?lang=en#apply defaults to email");
    await page.click('#apply-method button[data-kind="phone"]');
    await assertContactMode(page, "phone", "en manual click switches to phone");
    assert.equal(await page.locator("#apply-cc").inputValue(), "US");
    await page.fill("#apply-name", "Jordan");
    await page.fill("#apply-phone", "(415) 555-2671");
    await page.fill("#apply-goal", "Consistent 4x/week lifting");
    await page.click("#apply-submit");
    await page.locator("#apply-done").waitFor({ state: "visible" });

    // Closing & reopening in en after a Phone submission resets contactModeTouched and defaults back to Email
    await page.click("#apply-done-close");
    await page.locator("#apply-modal").waitFor({ state: "hidden" });
    await assertContactMode(page, "email", "post-submit resets hidden modal back to en email default", { modalOpen: false });
    await page.locator('.hero [data-open-apply]').click();
    await page.locator("#apply-modal").waitFor({ state: "visible" });
    await assertContactMode(page, "email", "reopen in en after phone submit defaults to email");

    // Native form.reset() also resets contactModeTouched back to defaultContactModeForLang(lang)
    await page.click('#apply-method button[data-kind="phone"]');
    await assertContactMode(page, "phone", "manual phone click before form.reset()");
    await page.evaluate(() => document.getElementById("apply-form").reset());
    await assertContactMode(page, "email", "form.reset() restores en email default");

    assert.deepEqual([log.errors, log.csp, log.external], [[], [], []]);
    await context.close();
  }

  // 3. Direct /#apply via English navigator.language (no ?lang=), saved localStorage 'en', zh /#apply, CTA click in en, and zh <-> en toggle rules
  {
    // 3a. Direct /#apply with English navigator.language (en-US, no ?lang= or saved bj-lang) -> Email active & email submit succeeds
    const enNav = await openWatched({ viewport: { width: 375, height: 812 }, locale: "en-US", reducedMotion: "reduce" });
    await enNav.page.goto(base + "/#apply");
    await enNav.page.locator("#apply-modal").waitFor({ state: "visible" });
    assert.equal(await enNav.page.locator("html").getAttribute("data-lang"), "en");
    await assertContactMode(enNav.page, "email", "en-US navigator.language /#apply defaults to email");
    assert.deepEqual(await runAxe(enNav.page), [], "axe violations in en 375px modal");

    await enNav.page.fill("#apply-name", "Morgan");
    await enNav.page.fill("#apply-email", "morgan@example.com");
    await enNav.page.fill("#apply-goal", "Track meals and stay lean");
    await enNav.page.click("#apply-submit");
    await enNav.page.locator("#apply-done").waitFor({ state: "visible" });
    assert.deepEqual([enNav.log.errors, enNav.log.csp, enNav.log.external], [[], [], []]);
    await enNav.context.close();

    // 3b. Direct /#apply with saved localStorage bj-lang="en" (even under zh-CN locale) -> Email active
    const savedEn = await openWatched({ viewport: { width: 1280, height: 800 }, locale: "zh-CN", reducedMotion: "reduce" });
    await savedEn.page.addInitScript(() => { localStorage.setItem("bj-lang", "en"); });
    await savedEn.page.goto(base + "/#apply");
    await savedEn.page.locator("#apply-modal").waitFor({ state: "visible" });
    assert.equal(await savedEn.page.locator("html").getAttribute("data-lang"), "en");
    await assertContactMode(savedEn.page, "email", "saved localStorage en /#apply defaults to email");
    assert.deepEqual([savedEn.log.errors, savedEn.log.csp, savedEn.log.external], [[], [], []]);
    await savedEn.context.close();

    // 3c. Clicking "Request an invite" in en (without #apply) -> initial hidden state and opened modal both default to Email
    const enCta = await openWatched({ viewport: { width: 1280, height: 800 }, locale: "en-US", reducedMotion: "reduce" });
    await enCta.page.goto(base + "/");
    await assertContactMode(enCta.page, "email", "initial hidden modal in en defaults to email", { modalOpen: false });
    await enCta.page.locator('.hero [data-open-apply][data-i="cta.ask"]').click();
    await enCta.page.locator("#apply-modal").waitFor({ state: "visible" });
    await assertContactMode(enCta.page, "email", "clicking Request an invite in en opens in email mode");

    // Typing a value in email preserves Email across en -> zh switch
    await enCta.page.fill("#apply-email", "keep-me@example.com");
    await enCta.page.keyboard.press("Escape");
    await enCta.page.getByRole("button", { name: "中" }).click();
    await enCta.page.locator('.hero [data-open-apply]').click();
    await assertContactMode(enCta.page, "email", "typed email value preserved across en -> zh switch");
    assert.equal(await enCta.page.locator("#apply-email").inputValue(), "keep-me@example.com");

    // Clearing the typed value (without clicking a contact tab) lets language switch update to default mode again
    await enCta.page.fill("#apply-email", "");
    await enCta.page.evaluate(() => document.querySelector('button[data-lang="en"]').click());
    await assertContactMode(enCta.page, "email", "cleared input in en stays email");
    await enCta.page.evaluate(() => document.querySelector('button[data-lang="zh"]').click());
    await assertContactMode(enCta.page, "phone", "cleared untouched input switches en -> zh to phone while modal open");
    assert.equal(await enCta.page.locator("#apply-cc").inputValue(), "CN");
    assert.deepEqual([enCta.log.errors, enCta.log.csp, enCta.log.external], [[], [], []]);
    await enCta.context.close();

    // 3d. Direct /?lang=zh#apply defaults to Phone (+86/CN); untouched zh <-> en toggling switches Email/Phone; manual click locks choice
    const zhToggle = await openWatched({ viewport: { width: 1280, height: 800 }, locale: "zh-CN", reducedMotion: "reduce" });
    await zhToggle.page.goto(base + "/?lang=zh#apply");
    await zhToggle.page.locator("#apply-modal").waitFor({ state: "visible" });
    await assertContactMode(zhToggle.page, "phone", "zh /?lang=zh#apply defaults to phone");
    assert.equal(await zhToggle.page.locator("#apply-cc").inputValue(), "CN");

    // Stale invalid_phone error on empty field clears when untouched zh -> en switches to email
    await zhToggle.page.fill("#apply-name", "小陈");
    await zhToggle.page.click("#apply-submit");
    assert.match(await zhToggle.page.locator("#apply-err").textContent(), /有效的手机号/);
    await zhToggle.page.keyboard.press("Escape");
    await zhToggle.page.getByRole("button", { name: "EN" }).click();
    await zhToggle.page.locator('.hero [data-open-apply]').click();
    await assertContactMode(zhToggle.page, "email", "untouched zh -> en toggle switches active contact mode to email");
    assert.equal(await zhToggle.page.locator("#apply-err").textContent(), "", "stale invalid_phone error cleared on auto-switch to email");

    // Untouched en -> zh toggle switches back to Phone (+86/CN)
    await zhToggle.page.keyboard.press("Escape");
    await zhToggle.page.getByRole("button", { name: "中" }).click();
    await zhToggle.page.locator('.hero [data-open-apply]').click();
    await assertContactMode(zhToggle.page, "phone", "untouched en -> zh toggle switches back to phone");
    assert.equal(await zhToggle.page.locator("#apply-cc").inputValue(), "CN");

    // Manual click on Phone in en (even with empty inputs) preserves Phone across en -> zh -> en
    await zhToggle.page.keyboard.press("Escape");
    await zhToggle.page.getByRole("button", { name: "EN" }).click();
    await zhToggle.page.locator('.hero [data-open-apply]').click();
    await assertContactMode(zhToggle.page, "email", "back in en untouched is email");
    await zhToggle.page.click('#apply-method button[data-kind="phone"]');
    await assertContactMode(zhToggle.page, "phone", "manual phone click in en");
    await zhToggle.page.keyboard.press("Escape");
    await zhToggle.page.getByRole("button", { name: "中" }).click();
    await zhToggle.page.getByRole("button", { name: "EN" }).click();
    await zhToggle.page.locator('.hero [data-open-apply]').click();
    await assertContactMode(zhToggle.page, "phone", "manual phone choice in en preserved across en -> zh -> en");

    assert.deepEqual([zhToggle.log.errors, zhToggle.log.csp, zhToggle.log.external], [[], [], []]);
    await zhToggle.context.close();

    // 3e. Codex regression scenarios A, B, and C for phone country state across language switches
    // Scenario A (P1): zh /?lang=zh&apply=1 -> type 13802228000 (without touching country <select>) -> close -> EN -> reopen -> submit => +8613802228000
    const draftCountry = await openWatched({ viewport: { width: 1280, height: 800 }, locale: "zh-CN", reducedMotion: "reduce" });
    await draftCountry.page.goto(base + "/?lang=zh&apply=1");
    await draftCountry.page.locator("#apply-modal").waitFor({ state: "visible" });
    await assertContactMode(draftCountry.page, "phone", "scenario A: zh ?apply=1 defaults to phone");
    assert.equal(await draftCountry.page.locator("#apply-cc").inputValue(), "CN");
    await draftCountry.page.fill("#apply-name", "Wei");
    await draftCountry.page.fill("#apply-phone", "13802228000");
    await draftCountry.page.fill("#apply-goal", "Cut fat steadily");
    await draftCountry.page.keyboard.press("Escape");
    await draftCountry.page.locator("#apply-modal").waitFor({ state: "hidden" });
    await draftCountry.page.getByRole("button", { name: "EN" }).click();
    await draftCountry.page.locator('.hero [data-open-apply]').click();
    await draftCountry.page.locator("#apply-modal").waitFor({ state: "visible" });
    await assertContactMode(draftCountry.page, "phone", "scenario A: phone mode kept after zh -> en with draft");
    assert.equal(await draftCountry.page.locator("#apply-cc").inputValue(), "CN", "scenario A: country stays CN (+86) after zh -> en");
    await draftCountry.page.click("#apply-submit");
    await draftCountry.page.locator("#apply-done").waitFor({ state: "visible" });
    assert.deepEqual([draftCountry.log.errors, draftCountry.log.csp, draftCountry.log.external], [[], [], []]);
    await draftCountry.context.close();

    // Scenario B (P2): fresh zh modal -> type "+1" (inferred US) -> clear to empty => immediately resets to CN (+86), and zh -> en -> zh stays Phone + CN
    const clearInferred = await openWatched({ viewport: { width: 1280, height: 800 }, locale: "zh-CN", reducedMotion: "reduce" });
    await clearInferred.page.goto(base + "/?lang=zh#apply");
    await clearInferred.page.locator("#apply-modal").waitFor({ state: "visible" });
    assert.equal(await clearInferred.page.locator("#apply-cc").inputValue(), "CN");
    await clearInferred.page.fill("#apply-phone", "+1");
    assert.equal(await clearInferred.page.locator("#apply-cc").inputValue(), "US", "scenario B: +1 infers US");
    await clearInferred.page.fill("#apply-phone", "");
    assert.equal(await clearInferred.page.locator("#apply-cc").inputValue(), "CN", "scenario B: clearing +1 immediately resets to CN (+86)");
    await clearInferred.page.keyboard.press("Escape");
    await clearInferred.page.getByRole("button", { name: "EN" }).click();
    await clearInferred.page.getByRole("button", { name: "中" }).click();
    await clearInferred.page.locator('.hero [data-open-apply]').click();
    await clearInferred.page.locator("#apply-modal").waitFor({ state: "visible" });
    await assertContactMode(clearInferred.page, "phone", "scenario B: zh -> en -> zh after clearing +1 returns to phone");
    assert.equal(await clearInferred.page.locator("#apply-cc").inputValue(), "CN", "scenario B: country stays CN (+86) after zh -> en -> zh");

    // Scenario C: manually selecting US (+1) in zh preserves US across input clear and language switches until form.reset()
    await clearInferred.page.selectOption("#apply-cc", "US");
    await clearInferred.page.fill("#apply-phone", "4155550199");
    await clearInferred.page.fill("#apply-phone", "");
    assert.equal(await clearInferred.page.locator("#apply-cc").inputValue(), "US", "scenario C: manual US choice preserved after clearing input");
    await clearInferred.page.keyboard.press("Escape");
    await clearInferred.page.getByRole("button", { name: "EN" }).click();
    await clearInferred.page.getByRole("button", { name: "中" }).click();
    await clearInferred.page.locator('.hero [data-open-apply]').click();
    await assertContactMode(clearInferred.page, "phone", "scenario C: manual country select locks phone mode across zh -> en -> zh");
    assert.equal(await clearInferred.page.locator("#apply-cc").inputValue(), "US", "scenario C: manual US choice preserved across zh -> en -> zh");
    await clearInferred.page.evaluate(() => document.getElementById("apply-form").reset());
    assert.equal(await clearInferred.page.locator("#apply-cc").inputValue(), "CN", "scenario C: form.reset() restores zh CN (+86) default");
    assert.deepEqual([clearInferred.log.errors, clearInferred.log.csp, clearInferred.log.external], [[], [], []]);
    await clearInferred.context.close();
  }

  const db = new DatabaseSync(path.join(dataDir, "bojin.db"), { readOnly: true });
  const saved = db.prepare("SELECT name, contact_kind, contact_value, lang, status FROM invite_requests ORDER BY created ASC").all().map(r => ({ ...r }));
  db.close();
  assert.deepEqual(saved, [
    { name: "林小满", contact_kind: "phone", contact_value: "+8613800138888", lang: "zh", status: "pending" },
    { name: "Taylor", contact_kind: "email", contact_value: "taylor@example.com", lang: "en", status: "pending" },
    { name: "Jordan", contact_kind: "phone", contact_value: "+14155552671", lang: "en", status: "pending" },
    { name: "Morgan", contact_kind: "email", contact_value: "morgan@example.com", lang: "en", status: "pending" },
    { name: "Wei", contact_kind: "phone", contact_value: "+8613802228000", lang: "en", status: "pending" }
  ]);
});

test("privacy.html and docs/OPERATIONS.md accurately cover metadata-only alerts, status note, 90-day live-DB vs backup retention, and ledger-conditional restore replay", () => {
  const html = fs.readFileSync(path.join(ROOT, "public/privacy.html"), "utf8");
  const zh = html.match(/<article id="doc-zh">([\s\S]*?)<\/article>/)[1];
  const en = html.match(/<article id="doc-en" hidden>([\s\S]*?)<\/article>/)[1];
  const ops = fs.readFileSync(path.join(ROOT, "docs/OPERATIONS.md"), "utf8");

  for (const term of [
    "申请内测",
    "审核/处理状态备注",
    "加盐哈希后的 IP 桶",
    "2 天后自动清理",
    "仅含元数据的纯文本提醒",
    "不包含你的称呼、手机号、邮箱地址、目标正文、补充说明或状态备注",
    "实时主机数据库中默认并最多保留 90 天",
    "服务启动时及每小时会自动清理超期记录",
    "服务器备份快照按下方独立的备份保留策略留存副本",
    "恢复时可用的最新删除清单",
    "随机申请编号与删除时间"
  ]) {
    assert.ok(zh.includes(term), `privacy.html zh missing term: ${term}`);
  }
  for (const term of [
    "Request an invite",
    "operator status note",
    "salted HMAC-hashed IP buckets",
    "pruned after 2 days",
    "metadata-only plain-text notification",
    "never your name, phone number, email address, goal text, optional note, or status note",
    "In the live host database",
    "capped at 90 days maximum",
    "swept automatically at server startup and hourly",
    "Server backup snapshots retain copies under their own separate backup retention schedule",
    "latest available deletion ledger is replayed on restore",
    "random request ID and deletion timestamp only"
  ]) {
    assert.ok(en.includes(term), `privacy.html en missing term: ${term}`);
  }
  assert.ok(!zh.includes("目标前 80 字预览"), "zh privacy notice must not claim goal previews are sent to alerts");
  assert.ok(!en.includes("first 80 characters of your goal"), "en privacy notice must not claim goal previews are sent to alerts");

  for (const term of [
    "INVITE_REQUEST_BODY_TIMEOUT_MS=5000",
    "INVITE_REQUEST_RETENTION_DAYS",
    "values above `90` are clamped to `90`",
    "[invite-request] #id (phone|email, zh|en)",
    "invite_request_deletions",
    "invite-requests-admin.js fulfill-pending",
    "invite-requests-admin.js delete",
    "invite-requests-admin.js prune",
    "deletions-live.json",
    "When the outgoing `DATA_DIR` is unavailable",
    "deleted_req_ids"
  ]) {
    assert.ok(ops.includes(term), `docs/OPERATIONS.md missing term: ${term}`);
  }
});

test("systemd --env-file parser handles MAIL_FROM=<...>, literal backslashes, multiline quotes, symlinks, and process.env precedence", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ritual-envfile-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const parsed = parseSystemdEnvFile([
    "# Systemd EnvironmentFile example",
    "; semicolon comment",
    "",
    "DATA_DIR=/var/lib/bojin",
    "MAIL_MODE=smtp",
    "MAIL_FROM=Lean Ritual <noreply@leanritual.app>",
    'MAIL_REPLY_TO="Lean Ritual Support <support@leanritual.app>"',
    "SMTP_PASS=re_secret#with#hashes$and$(not_evaled)",
    'MAIL_FROM_QUOTED_INTERIOR=Lean "Ritual" <noreply@leanritual.app>',
    "IT_S_LITERAL=it's",
    'SMTP_PASS_IQ=prefix"suffix"',
    "SMTP_PASS_SQ_INT=a'b'c",
    'SMTP_PASS_MIXED=unmatched"quote\'here',
    "SMTP_PASS_ESC=foo\\bar",
    "SMTP_PASS_BS=foo\\\\bar",
    'SMTP_PASS_ESQ=foo\\"bar',
    'SMTP_PASS_DQ="re_abc\\ndef\\t123\\"quote\\\\slash\\$dollar\\`tick"',
    "SINGLE_QUOTED='literal \\n value <keep>'",
    'ESCAPED_TRAIL="foo\\\\"',
    "CONTINUED=hello\\",
    "world",
    'DQ_CONTINUED="part1\\',
    'part2"',
    'MULTILINE_DQ="line one',
    'line two\\nliteral"',
    "MULTILINE_SQ='single 1",
    "single 2 \\keep'",
    "EMPTY_VAL=",
    "TRAILING_EOF_BS=abc\\"
  ].join("\n"));

  assert.equal(parsed.DATA_DIR, "/var/lib/bojin");
  assert.equal(parsed.MAIL_MODE, "smtp");
  assert.equal(parsed.MAIL_FROM, "Lean Ritual <noreply@leanritual.app>");
  assert.equal(parsed.MAIL_FROM_QUOTED_INTERIOR, 'Lean "Ritual" <noreply@leanritual.app>', "unquoted values must preserve interior double quotes literally");
  assert.equal(parsed.IT_S_LITERAL, "it's", "unquoted values must preserve interior apostrophes literally");
  assert.equal(parsed.MAIL_REPLY_TO, "Lean Ritual Support <support@leanritual.app>");
  assert.equal(parsed.SMTP_PASS, "re_secret#with#hashes$and$(not_evaled)");
  assert.equal(parsed.SMTP_PASS_IQ, 'prefix"suffix"', "unquoted values must preserve interior double quotes literally");
  assert.equal(parsed.SMTP_PASS_SQ_INT, "a'b'c", "unquoted values must preserve interior single quotes literally");
  assert.equal(parsed.SMTP_PASS_MIXED, 'unmatched"quote\'here', "unquoted values must preserve unmatched interior quotes literally");
  assert.equal(parsed.SMTP_PASS_ESC, "foobar", "POSIX/systemd unquoted backslash escapes ordinary char");
  assert.equal(parsed.SMTP_PASS_BS, "foo\\bar", "POSIX/systemd unquoted double backslash yields single literal backslash");
  assert.equal(parsed.SMTP_PASS_ESQ, 'foo"bar', "POSIX/systemd unquoted \\\" yields literal double quote");
  assert.equal(parsed.SMTP_PASS_DQ, 're_abc\\ndef\\t123"quote\\slash$dollar`tick', "systemd preserves \\n and \\t in double quotes while unescaping \", \\, $, `");
  assert.equal(parsed.SINGLE_QUOTED, "literal \\n value <keep>");
  assert.equal(parsed.ESCAPED_TRAIL, "foo\\");
  assert.equal(parsed.CONTINUED, "helloworld");
  assert.equal(parsed.DQ_CONTINUED, "part1part2");
  assert.equal(parsed.MULTILINE_DQ, "line one\nline two\\nliteral");
  assert.equal(parsed.MULTILINE_SQ, "single 1\nsingle 2 \\keep");
  assert.equal(parsed.EMPTY_VAL, "");
  assert.equal(parsed.TRAILING_EOF_BS, "abc", "trailing lone backslash at EOF must be handled safely");

  const envPath = path.join(dir, "environment");
  fs.writeFileSync(envPath, "DATA_DIR=/from/envfile\nMAIL_FROM=Lean Ritual <noreply@leanritual.app>\nAUTH_BASE_URL=https://leanritual.app\n");
  const merged = loadEnvFile(envPath, { DATA_DIR: "/override/from/process" });
  assert.equal(merged.DATA_DIR, "/override/from/process", "existing process.env must win over --env-file");
  assert.equal(merged.MAIL_FROM, "Lean Ritual <noreply@leanritual.app>");
  assert.equal(merged.AUTH_BASE_URL, "https://leanritual.app");

  // Symlink env-files must be refused
  const symlinkPath = path.join(dir, "env-link");
  fs.symlinkSync(envPath, symlinkPath);
  assert.throws(() => loadEnvFile(symlinkPath, {}), /Refusing symlink --env-file/);

  assert.throws(() => parseSystemdEnvFile("BAD LINE WITHOUT EQUALS"), /Invalid env-file syntax at line 1/);
  assert.throws(() => parseSystemdEnvFile("1INVALID_KEY=value"), /Invalid environment variable name at line 1/);
  assert.throws(() => parseSystemdEnvFile('UNCLOSED="abc'), /Unterminated double-quoted value/);
  assert.throws(() => parseSystemdEnvFile("UNCLOSED='abc"), /Unterminated single-quoted value/);
  assert.throws(() => parseSystemdEnvFile('TRAILING_DQ="abc"extra'), /Unexpected trailing characters after double-quoted value/);
  assert.throws(() => parseSystemdEnvFile("TRAILING_SQ='abc'extra"), /Unexpected trailing characters after single-quoted value/);
  assert.throws(() => loadEnvFile(path.join(dir, "missing.env"), {}), /Failed to read --env-file/);
});

test("fulfillInviteRequests: auto-emails zh/en requests, rolls back on SMTP failure, enforces 50-spot cap, and keeps phone rows pending with zero PII", async () => {
  const bojinDb = openMemoryDb();
  const authDb = openMemoryDb();
  let nowMs = Date.parse("2026-11-27T12:00:00.000Z");

  authDb.exec(`
    CREATE TABLE "user" (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      emailVerified INTEGER NOT NULL,
      createdAt TEXT NOT NULL
    );
  `);
  const insertUser = authDb.prepare('INSERT INTO "user" (id, email, emailVerified, createdAt) VALUES (?, ?, 1, ?)');
  // Seed 47 existing registered users
  for (let i = 1; i <= 47; i++) {
    insertUser.run(`u_seed_${i}`, `seed${i}@example.com`, "2026-11-20T00:00:00.000Z");
  }
  const invitations = createInvitations(authDb);
  // Seed 1 active unused invite (total 48 spots used), 1 expired unused invite (must NOT count), 1 revoked invite (must NOT count)
  invitations.issue("active-unused@example.com", { expiresInDays: 7 });
  const toRevoke = invitations.issue("revoked-only@example.com", { expiresInDays: 7 });
  invitations.revoke(toRevoke.token);
  authDb.prepare(
    "INSERT INTO launch_invites(tokenHash, email, phone, userId, expires, consumed, revoked) VALUES (?, ?, NULL, ?, ?, NULL, 0)"
  ).run("expired_hash_1", "expired@example.com", "u_expired_1", nowMs - 1000);

  assert.deepEqual(countBetaSpots(authDb, { nowMs }), {
    registeredUsers: 47,
    activeUnusedInvites: 1,
    expiredUnusedInvites: 1,
    spotsUsed: 48
  });

  const svc = createInviteRequests(bojinDb, { now: () => nowMs });
  const rPhone = await svc.submit({
    name: "张保密",
    contactKind: "phone",
    contactValue: "13800138999",
    goal: "Private phone goal",
    lang: "zh"
  }, { ip: "198.51.100.1" });
  nowMs += 1000;
  const rEmail1 = await svc.submit({
    name: "林保密",
    contactKind: "email",
    contactValue: "first.secret@163.com",
    goal: "减脂增肌",
    lang: "zh"
  }, { ip: "198.51.100.2" });
  nowMs += 1000;
  const rEmail2 = await svc.submit({
    name: "Alex Secret",
    contactKind: "email",
    contactValue: "second.secret@example.com",
    goal: "Lean bulk",
    lang: "en"
  }, { ip: "198.51.100.3" });
  nowMs += 1000;
  const rEmail3 = await svc.submit({
    name: "Third OverCap",
    contactKind: "email",
    contactValue: "third.overcap@example.com",
    goal: "Waitlist over 50 cap",
    lang: "en"
  }, { ip: "198.51.100.4" });

  // 1. Mock SMTP transport fails on second.secret@example.com first -> verify rollback!
  const sentMessages = [];
  const mailLogs = [];
  let failSecondOnce = true;
  const smtpEnv = {
    MAIL_MODE: "smtp",
    SMTP_HOST: "smtp.resend.com",
    SMTP_PORT: "465",
    SMTP_USER: "resend",
    SMTP_PASS: "re_test_key",
    MAIL_FROM: "Lean Ritual <noreply@leanritual.app>"
  };
  const mailer = createMailer(smtpEnv, {
    baseURL: "https://leanritual.app",
    log: line => mailLogs.push(line),
    transport: {
      async sendMail(opts) {
        if (failSecondOnce && opts.to === "second.secret@example.com") {
          failSecondOnce = false;
          const err = new Error(`550 Temporary reject for ${opts.to}`);
          err.code = "EENVELOPE";
          err.responseCode = 550;
          throw err;
        }
        sentMessages.push(opts);
        return { response: "250 OK" };
      }
    }
  });

  // Cap is 50; 48 spots used -> rEmail1 succeeds (49), rEmail2 fails SMTP and rolls back (still 49!), rEmail3 succeeds (50)
  const run1 = await fulfillInviteRequests({
    bojinDb,
    authDb,
    mailer,
    baseURL: "https://leanritual.app",
    maxSpots: 50,
    now: () => nowMs
  });

  assert.equal(run1.ok, false, "partial SMTP failure marks ok=false while reporting metadata");
  assert.equal(run1.spotsUsed, 50);
  assert.equal(run1.maxSpots, 50);
  assert.equal(run1.capReached, true);
  assert.equal(run1.emailedCount, 2);
  assert.deepEqual(run1.emailedIds, [rEmail1.id, rEmail3.id]);
  assert.equal(run1.failedCount, 1);
  assert.deepEqual(run1.failedIds, [{ id: rEmail2.id, code: "EENVELOPE" }]);
  assert.equal(run1.phonePendingCount, 1);
  assert.deepEqual(run1.phonePendingIds, [rPhone.id]);

  // Verify rollback: second.secret@example.com row stayed pending AND its launch_invites token was revoked!
  const row2AfterFail = bojinDb.prepare("SELECT status, status_note FROM invite_requests WHERE id = ?").get(rEmail2.id);
  assert.equal(row2AfterFail.status, "pending");
  assert.equal(row2AfterFail.status_note, "");
  const inv2Rows = authDb.prepare("SELECT revoked, consumed FROM launch_invites WHERE email = ?").all("second.secret@example.com");
  assert.equal(inv2Rows.length, 1);
  assert.equal(inv2Rows[0].revoked, 1, "failed SMTP delivery must revoke the newly issued invite token");
  assert.equal(inv2Rows[0].consumed, null);

  // Verify succeeded rows marked invited with auto-emailed note and localized emails sent with {name} greeting
  const row1After = bojinDb.prepare("SELECT status, status_note FROM invite_requests WHERE id = ?").get(rEmail1.id);
  assert.equal(row1After.status, "invited");
  assert.equal(row1After.status_note, "auto-emailed invite");
  assert.equal(sentMessages.length, 2);
  assert.equal(sentMessages[0].to, "first.secret@163.com");
  assert.equal(sentMessages[0].subject, "你的薄肌日课内测邀请");
  assert.equal(sentMessages[0].text.split("\n")[0], "你好 林保密，");
  assert.ok(sentMessages[0].html.includes("你好 林保密，"));
  assert.equal(sentMessages[1].to, "third.overcap@example.com");
  assert.equal(sentMessages[1].subject, "Your Lean Ritual beta invite");
  assert.equal(sentMessages[1].text.split("\n")[0], "Hi Third OverCap,");
  assert.ok(sentMessages[1].html.includes("Hi Third OverCap,"));

  // Phone-only row remained untouched pending
  assert.equal(bojinDb.prepare("SELECT status FROM invite_requests WHERE id = ?").get(rPhone.id).status, "pending");

  // 2. Now at 50/50 cap: next run MUST issue zero invites and leave rEmail2 pending!
  const runAtCap = await fulfillInviteRequests({
    bojinDb,
    authDb,
    mailer,
    baseURL: "https://leanritual.app",
    maxSpots: 50,
    now: () => nowMs
  });
  assert.equal(runAtCap.ok, true);
  assert.equal(runAtCap.capReached, true);
  assert.equal(runAtCap.spotsUsed, 50);
  assert.equal(runAtCap.maxSpots, 50);
  assert.equal(runAtCap.emailedCount, 0);
  assert.deepEqual(runAtCap.emailedIds, []);
  assert.equal(runAtCap.phonePendingCount, 1);
  assert.deepEqual(runAtCap.phonePendingIds, [rPhone.id]);
  assert.equal(sentMessages.length, 2, "must not send any email when cap is reached");

  // 3. Raising cap to 51 lets the retried rEmail2 succeed cleanly via single-row fulfill!
  const retryOne = await fulfillInviteRequests({
    bojinDb,
    authDb,
    mailer,
    baseURL: "https://leanritual.app",
    maxSpots: 51,
    targetId: rEmail2.id,
    now: () => nowMs
  });
  assert.equal(retryOne.ok, true);
  assert.equal(retryOne.spotsUsed, 51);
  assert.equal(retryOne.emailedCount, 1);
  assert.deepEqual(retryOne.emailedIds, [rEmail2.id]);
  assert.equal(bojinDb.prepare("SELECT status, status_note FROM invite_requests WHERE id = ?").get(rEmail2.id).status, "invited");

  // 4. Single-row fulfill rejects phone-only and already-invited rows
  await assert.rejects(
    () => fulfillInviteRequests({ bojinDb, authDb, mailer, baseURL: "https://leanritual.app", maxSpots: 60, targetId: rPhone.id }),
    /phone-only/
  );
  await assert.rejects(
    () => fulfillInviteRequests({ bojinDb, authDb, mailer, baseURL: "https://leanritual.app", maxSpots: 60, targetId: rEmail2.id }),
    /not pending/
  );

  // 5. Strict zero-PII check across outputs & mail logs
  const combined = JSON.stringify([run1, runAtCap, retryOne]) + "\n" + mailLogs.join("\n");
  for (const leak of ["first.secret@163.com", "second.secret@example.com", "third.overcap@example.com", "13800138999", "张保密", "林保密", "invite="]) {
    assert.ok(!combined.includes(leak), `fulfill metadata/logs leaked ${leak}`);
  }

  bojinDb.close();
  authDb.close();
});

test("CLI scripts/invite-requests-admin.js fulfill-pending & fulfill with --env-file emit metadata-only JSON and issue claimable invite links", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ritual-fulfill-cli-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir, { recursive: true });

  const bojinDb = new DatabaseSync(path.join(dataDir, "bojin.db"));
  const svc = createInviteRequests(bojinDb);
  const rEmail = await svc.submit({
    name: "CLI Tester",
    contactKind: "email",
    contactValue: "cli.tester@example.com",
    goal: "Cut 4kg",
    lang: "en"
  }, { ip: "198.51.100.55" });
  const rPhone = await svc.submit({
    name: "CLI Phone",
    contactKind: "phone",
    contactValue: "13900139000",
    goal: "Build lean muscle",
    lang: "zh"
  }, { ip: "198.51.100.56" });
  bojinDb.close();

  // Write a systemd-style env file with MAIL_FROM containing <...> and a different DATA_DIR to test precedence
  const envFile = path.join(dir, "bojin.environment");
  fs.writeFileSync(envFile, [
    "# production-style systemd EnvironmentFile",
    "DATA_DIR=/nonexistent/must-be-overridden-by-process-env",
    "MAIL_MODE=file",
    "MAIL_FROM=Lean Ritual <noreply@leanritual.app>",
    "AUTH_BASE_URL=http://127.0.0.1:8080"
  ].join("\n"));

  const runCli = (args) => spawnSync(
    process.execPath,
    [path.join(ROOT, "scripts/invite-requests-admin.js"), ...args],
    {
      cwd: ROOT,
      env: { PATH: process.env.PATH, DATA_DIR: dataDir },
      encoding: "utf8",
      timeout: 10000
    }
  );

  const res = runCli(["fulfill-pending", "--env-file", envFile, "--max-spots", "50", "--json"]);
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.deepEqual(out, {
    ok: true,
    spotsUsed: 1,
    maxSpots: 50,
    capReached: false,
    emailedCount: 1,
    emailedIds: [rEmail.id],
    resolvedCount: 0,
    resolvedIds: [],
    failedCount: 0,
    failedIds: [],
    uncertainCount: 0,
    uncertainIds: [],
    phonePendingCount: 1,
    phonePendingIds: [rPhone.id]
  });

  // Zero PII or bearer tokens in CLI stdout/stderr
  const cliText = res.stdout + "\n" + res.stderr;
  for (const leak of ["cli.tester@example.com", "13900139000", "CLI Tester", "CLI Phone", "invite="]) {
    assert.ok(!cliText.includes(leak), `CLI output leaked ${leak}`);
  }

  // Delivered mail file contains a valid single-use invite URL that claims cleanly in auth.sqlite!
  const mailDir = path.join(dataDir, "mail");
  const mailFiles = fs.readdirSync(mailDir).filter(f => f.endsWith(".json"));
  assert.equal(mailFiles.length, 1);
  const mail = JSON.parse(fs.readFileSync(path.join(mailDir, mailFiles[0]), "utf8"));
  assert.equal(mail.kind, "invite");
  assert.equal(mail.lang, "en");
  assert.equal(mail.to, "cli.tester@example.com");
  assert.equal(mail.subject, "Your Lean Ritual beta invite");
  assert.equal(mail.text.split("\n")[0], "Hi CLI Tester,");
  assert.ok(mail.html.includes("Hi CLI Tester,"));
  const parsedUrl = new URL(mail.url);
  assert.equal(parsedUrl.origin, "http://127.0.0.1:8080");
  assert.equal(parsedUrl.pathname, "/login.html");
  assert.equal(parsedUrl.searchParams.get("email"), "cli.tester@example.com");
  const token = parsedUrl.searchParams.get("invite");
  assert.ok(token && token.length >= 32);

  const authDb = new DatabaseSync(path.join(dataDir, "auth.sqlite"));
  const inv = createInvitations(authDb);
  const claimedUid = inv.claim(token, "cli.tester@example.com");
  assert.match(claimedUid, /^u_/);
  authDb.close();
});

test("fulfillInviteRequests preserves existing active invites, handles post-SMTP DB failures & mid-flight uncertainty safely, surfaces revoke failures, and sanitizes errors", async () => {
  const bojinDb = openMemoryDb();
  const authDb = openMemoryDb();
  let nowMs = Date.parse("2026-11-27T14:00:00.000Z");

  authDb.exec(`
    CREATE TABLE "user" (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      emailVerified INTEGER NOT NULL,
      createdAt TEXT NOT NULL
    );
  `);
  authDb.prepare('INSERT INTO "user" (id, email, emailVerified, createdAt) VALUES (?, ?, 1, ?)').run(
    "u_existing_reg",
    "already.reg@example.com",
    "2026-11-20T00:00:00.000Z"
  );
  const invitations = createInvitations(authDb);
  const priorInvite = invitations.issue("has.active@example.com", { expiresInDays: 7 });

  const svc = createInviteRequests(bojinDb, { now: () => nowMs });
  const rExistingInv = await svc.submit({
    name: "Existing Invite",
    contactKind: "email",
    contactValue: "has.active@example.com",
    goal: "Keep working link",
    lang: "en"
  }, { ip: "198.51.100.70" });
  nowMs += 1000;
  const rExistingReg = await svc.submit({
    name: "Existing User",
    contactKind: "email",
    contactValue: "already.reg@example.com",
    goal: "Already signed up",
    lang: "en"
  }, { ip: "198.51.100.71" });

  let sendCount = 0;
  const noopMailer = {
    async sendInvitationEmail() {
      sendCount++;
      return { response: "250 OK" };
    }
  };

  // 1. Existing active invite & existing registered user are resolved cleanly without sending or revoking!
  const res1 = await fulfillInviteRequests({
    bojinDb,
    authDb,
    mailer: noopMailer,
    baseURL: "https://leanritual.app",
    maxSpots: 50,
    now: () => nowMs
  });
  assert.equal(res1.ok, true);
  assert.equal(sendCount, 0, "must NOT send duplicate email to already-invited or already-registered applicant");
  assert.equal(res1.emailedCount, 0);
  assert.equal(res1.resolvedCount, 2);
  assert.deepEqual(res1.resolvedIds, [
    { id: rExistingInv.id, code: "already_invited", status: "invited" },
    { id: rExistingReg.id, code: "already_registered", status: "dismissed" }
  ]);
  assert.equal(bojinDb.prepare("SELECT status, status_note FROM invite_requests WHERE id = ?").get(rExistingInv.id).status, "invited");
  assert.equal(bojinDb.prepare("SELECT status, status_note FROM invite_requests WHERE id = ?").get(rExistingReg.id).status, "dismissed");
  // Original active invite token MUST still be unrevoked and claimable!
  assert.equal(authDb.prepare("SELECT revoked FROM launch_invites WHERE email = ?").get("has.active@example.com").revoked, 0);
  assert.equal(invitations.claim(priorInvite.token, "has.active@example.com"), priorInvite.userId);

  // 2. Post-SMTP DB update failure keeps delivered token active & row non-pending so retries NEVER rotate it!
  nowMs += 1000;
  const rPostFail = await svc.submit({
    name: "Post SMTP DB Fail",
    contactKind: "email",
    contactValue: "post.dbfail@example.com",
    goal: "Test crash after SMTP accept",
    lang: "en"
  }, { ip: "198.51.100.72" });

  // Trigger blocks ONLY finalizing status='invited' to simulate DB failure right after SMTP 250 OK.
  bojinDb.exec(`
    CREATE TRIGGER block_invited_finalize
    BEFORE UPDATE ON invite_requests
    WHEN NEW.status = 'invited'
    BEGIN
      SELECT RAISE(ABORT, 'simulated disk error on finalize');
    END;
  `);

  let deliveredToken = null;
  let postFailSends = 0;
  const captureMailer = {
    async sendInvitationEmail({ url }) {
      postFailSends++;
      deliveredToken = new URL(url).searchParams.get("invite");
      return { response: "250 OK" };
    }
  };
  const resPostFail = await fulfillInviteRequests({
    bojinDb,
    authDb,
    mailer: captureMailer,
    baseURL: "https://leanritual.app",
    maxSpots: 50,
    now: () => nowMs
  });
  assert.equal(resPostFail.ok, false);
  assert.equal(postFailSends, 1);
  assert.equal(resPostFail.emailedCount, 0);
  assert.deepEqual(resPostFail.failedIds, [{ id: rPostFail.id, code: "STATUS_UPDATE_FAILED", deliveryAccepted: true }]);
  assert.deepEqual(resPostFail.uncertainIds, [rPostFail.id]);
  const postFailRow = bojinDb.prepare("SELECT status, fulfill_token_hash FROM invite_requests WHERE id = ?").get(rPostFail.id);
  assert.equal(postFailRow.status, "sending_uncertain");
  assert.ok(postFailRow.fulfill_token_hash.length === 64);

  // Drop trigger and retry fulfill-pending: MUST NOT re-send or revoke the delivered token!
  bojinDb.exec("DROP TRIGGER block_invited_finalize;");
  const retryAfterPostFail = await fulfillInviteRequests({
    bojinDb,
    authDb,
    mailer: captureMailer,
    baseURL: "https://leanritual.app",
    maxSpots: 50,
    now: () => nowMs
  });
  assert.equal(retryAfterPostFail.ok, true);
  assert.equal(postFailSends, 1, "retry must NOT resend email for sending_uncertain row");
  assert.deepEqual(retryAfterPostFail.uncertainIds, [rPostFail.id]);
  // The originally delivered token MUST still be active and claimable!
  assert.ok(invitations.claim(deliveredToken, "post.dbfail@example.com"));

  // 3. Mid-flight ambiguous error (ETIMEDOUT, no 4xx/5xx SMTP rejection) preserves token & marks sending_uncertain
  nowMs += 1000;
  const rMidFlight = await svc.submit({
    name: "Mid Flight Timeout",
    contactKind: "email",
    contactValue: "midflight.timeout@example.com",
    goal: "Test ambiguous timeout",
    lang: "en"
  }, { ip: "198.51.100.73" });

  let midFlightToken = null;
  const timeoutMailer = {
    async sendInvitationEmail({ url }) {
      midFlightToken = new URL(url).searchParams.get("invite");
      const err = new Error("raw secret dependency message midflight.timeout@example.com");
      err.code = "ETIMEDOUT";
      throw err;
    }
  };
  await assert.rejects(
    () => fulfillInviteRequests({
      bojinDb,
      authDb,
      mailer: timeoutMailer,
      baseURL: "https://leanritual.app",
      maxSpots: 50,
      targetId: rMidFlight.id,
      now: () => nowMs
    }),
    err => {
      assert.equal(err.code, "ETIMEDOUT");
      assert.match(err.message, /Mail delivery uncertain \(ETIMEDOUT\)/);
      assert.ok(!err.message.includes("raw secret dependency message"));
      assert.ok(!err.message.includes("midflight.timeout@example.com"));
      return true;
    }
  );
  assert.equal(bojinDb.prepare("SELECT status FROM invite_requests WHERE id = ?").get(rMidFlight.id).status, "sending_uncertain");
  assert.equal(authDb.prepare("SELECT revoked FROM launch_invites WHERE email = ?").get("midflight.timeout@example.com").revoked, 0);
  assert.ok(invitations.claim(midFlightToken, "midflight.timeout@example.com"));

  // 4. Rollback revocation failure MUST surface ROLLBACK_REVOKE_FAILED (never silently swallowed)
  nowMs += 1000;
  const rRevokeFail = await svc.submit({
    name: "Revoke Fail",
    contactKind: "email",
    contactValue: "revoke.fail@example.com",
    goal: "Test revoke failure surfacing",
    lang: "en"
  }, { ip: "198.51.100.74" });

  authDb.exec(`
    CREATE TRIGGER block_invite_revoke
    BEFORE UPDATE ON launch_invites
    WHEN NEW.revoked = 1
    BEGIN
      SELECT RAISE(ABORT, 'simulated revoke write failure');
    END;
  `);
  const rejectMailer = {
    async sendInvitationEmail() {
      const err = new Error("550 Mailbox does not exist: revoke.fail@example.com");
      err.code = "EENVELOPE";
      err.responseCode = 550;
      throw err;
    }
  };
  const resRevFail = await fulfillInviteRequests({
    bojinDb,
    authDb,
    mailer: rejectMailer,
    baseURL: "https://leanritual.app",
    maxSpots: 50,
    now: () => nowMs
  });
  assert.equal(resRevFail.ok, false);
  assert.deepEqual(resRevFail.failedIds, [{ id: rRevokeFail.id, code: "ROLLBACK_REVOKE_FAILED", uncertain: true }]);
  assert.equal(bojinDb.prepare("SELECT status FROM invite_requests WHERE id = ?").get(rRevokeFail.id).status, "sending_uncertain");
  authDb.exec("DROP TRIGGER block_invite_revoke;");

  // 5. Single-request definite rejection sanitizes raw dependency error messages completely
  nowMs += 1000;
  const rSanitize = await svc.submit({
    name: "Sanitize Err",
    contactKind: "email",
    contactValue: "sanitize.err@example.com",
    goal: "Test sanitized stderr",
    lang: "en"
  }, { ip: "198.51.100.75" });
  await assert.rejects(
    () => fulfillInviteRequests({
      bojinDb,
      authDb,
      mailer: {
        async sendInvitationEmail() {
          const err = new Error("SMTP server internal leak with arbitrary text");
          err.code = "EENVELOPE";
          err.responseCode = 550;
          throw err;
        }
      },
      baseURL: "https://leanritual.app",
      maxSpots: 50,
      targetId: rSanitize.id,
      now: () => nowMs
    }),
    err => {
      assert.equal(err.message, "Mail delivery failed (EENVELOPE, smtp=550)");
      assert.ok(!err.message.includes("internal leak"));
      return true;
    }
  );
  // Rolled back cleanly to pending and revoked token
  assert.equal(bojinDb.prepare("SELECT status FROM invite_requests WHERE id = ?").get(rSanitize.id).status, "pending");
  assert.equal(authDb.prepare("SELECT revoked FROM launch_invites WHERE email = ?").get("sanitize.err@example.com").revoked, 1);

  bojinDb.close();
  authDb.close();
});

test("concurrent fulfill-pending processes at 49/50 cap serialize atomically, issue at most 1 invite (50/50), and never double-claim a row", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ritual-fulfill-race-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir, { recursive: true });

  // Seed 49 existing users in auth.sqlite
  const authDb = new DatabaseSync(path.join(dataDir, "auth.sqlite"));
  authDb.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE "user" (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      emailVerified INTEGER NOT NULL,
      createdAt TEXT NOT NULL
    );
  `);
  const insU = authDb.prepare('INSERT INTO "user" (id, email, emailVerified, createdAt) VALUES (?, ?, 1, ?)');
  for (let i = 1; i <= 49; i++) {
    insU.run(`u_race_${i}`, `race${i}@example.com`, "2026-11-20T00:00:00.000Z");
  }
  createInvitations(authDb);
  authDb.close();

  // Seed 2 pending email requests in bojin.db
  const bojinDb = new DatabaseSync(path.join(dataDir, "bojin.db"));
  bojinDb.exec("PRAGMA journal_mode = WAL;");
  const svc = createInviteRequests(bojinDb);
  const reqA = await svc.submit({
    name: "Race A",
    contactKind: "email",
    contactValue: "race.a@example.com",
    goal: "First race applicant",
    lang: "en"
  }, { ip: "198.51.100.81" });
  const reqB = await svc.submit({
    name: "Race B",
    contactKind: "email",
    contactValue: "race.b@example.com",
    goal: "Second race applicant",
    lang: "en"
  }, { ip: "198.51.100.82" });
  bojinDb.close();

  const envFile = path.join(dir, "environment");
  fs.writeFileSync(envFile, [
    "MAIL_MODE=file",
    "MAIL_FROM=Lean Ritual <noreply@leanritual.app>",
    "AUTH_BASE_URL=http://127.0.0.1:8080"
  ].join("\n"));

  const spawnFulfill = () => new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [path.join(ROOT, "scripts/invite-requests-admin.js"), "fulfill-pending", "--env-file", envFile, "--max-spots", "50", "--json"],
      {
        cwd: ROOT,
        env: { PATH: process.env.PATH, DATA_DIR: dataDir },
        stdio: ["ignore", "pipe", "pipe"]
      }
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", d => { stdout += d; });
    child.stderr.on("data", d => { stderr += d; });
    child.on("error", reject);
    child.on("close", code => resolve({ code, stdout, stderr }));
  });

  // Launch two concurrent fulfill-pending processes simultaneously!
  const [p1, p2] = await Promise.all([spawnFulfill(), spawnFulfill()]);
  assert.equal(p1.code, 0, `worker 1 failed: ${p1.stderr}`);
  assert.equal(p2.code, 0, `worker 2 failed: ${p2.stderr}`);
  const o1 = JSON.parse(p1.stdout);
  const o2 = JSON.parse(p2.stdout);

  // Strictly 1 email issued across BOTH concurrent processes; zero duplicate claims!
  assert.equal(o1.emailedCount + o2.emailedCount, 1, `expected exactly 1 emailed across both workers, got ${o1.emailedCount} + ${o2.emailedCount}`);
  const allEmailedIds = [...o1.emailedIds, ...o2.emailedIds];
  assert.equal(new Set(allEmailedIds).size, 1);

  const mailFiles = fs.readdirSync(path.join(dataDir, "mail")).filter(f => f.endsWith(".json"));
  assert.equal(mailFiles.length, 1, "strictly 1 mail file must be written across concurrent workers");

  // auth.sqlite must have strictly 50 spots used (49 users + 1 active invite)
  const checkAuth = new DatabaseSync(path.join(dataDir, "auth.sqlite"), { readOnly: true });
  assert.equal(countBetaSpots(checkAuth).spotsUsed, 50);
  checkAuth.close();

  // bojin.db must have 1 invited and 1 still pending (zero stuck in sending!)
  const checkBojin = new DatabaseSync(path.join(dataDir, "bojin.db"), { readOnly: true });
  const statuses = checkBojin.prepare("SELECT id, status FROM invite_requests WHERE id IN (?, ?) ORDER BY id").all(reqA.id, reqB.id);
  checkBojin.close();
  assert.deepEqual(statuses.map(r => r.status).sort(), ["invited", "pending"]);
});

test("in-flight SMTP interleaving: active-contact dedup and auth.sqlite in_flight guard prevent false invited on SMTP 550 rejection", async () => {
  const bojinDb = openMemoryDb();
  const bojinDb2 = openMemoryDb();
  const authDb = openMemoryDb();
  const nowMs = Date.parse("2026-11-27T15:00:00.000Z");

  const svc = createInviteRequests(bojinDb, { now: () => nowMs });
  const svc2 = createInviteRequests(bojinDb2, { now: () => nowMs });
  const invitations = createInvitations(authDb);

  const req1 = await svc.submit({
    name: "Inflight User",
    contactKind: "email",
    contactValue: "inflight@example.com",
    goal: "First submission",
    lang: "en"
  }, { ip: "198.51.100.91" });

  // Competing pending row in a separate DB (tests the auth.sqlite in_flight guard even if a second row existed)
  const req2 = await svc2.submit({
    name: "Competing User",
    contactKind: "email",
    contactValue: "inflight@example.com",
    goal: "Competing row",
    lang: "en"
  }, { ip: "198.51.100.92" });

  let notifyInSmtp;
  const enteredSmtp = new Promise(resolve => { notifyInSmtp = resolve; });
  let rejectSmtp;
  const smtpGate = new Promise((_, reject) => { rejectSmtp = reject; });

  const worker1Promise = fulfillInviteRequests({
    bojinDb,
    authDb,
    baseURL: "https://leanritual.app",
    maxSpots: 50,
    now: () => nowMs,
    mailer: {
      async sendInvitationEmail() {
        notifyInSmtp();
        return smtpGate;
      }
    }
  });

  await enteredSmtp;

  // Verify req1 is currently 'sending' in bojin.db and 'sending' in auth.sqlite
  assert.equal(bojinDb.prepare("SELECT status FROM invite_requests WHERE id = ?").get(req1.id).status, "sending");
  const inFlightInv = authDb.prepare("SELECT source_request_id, delivery_state, revoked FROM launch_invites WHERE email = ?").get("inflight@example.com");
  assert.equal(inFlightInv.source_request_id, req1.id);
  assert.equal(inFlightInv.delivery_state, "sending");
  assert.equal(inFlightInv.revoked, 0);

  // Layer 1: Public re-submission during in-flight 'sending' must deduplicate to req1 without inserting a 2nd row
  const dupDuringSending = await svc.submit({
    name: "Repeat Submit",
    contactKind: "email",
    contactValue: "INFLIGHT@example.com",
    goal: "Repeat while sending",
    lang: "en"
  }, { ip: "198.51.100.93" });
  assert.equal(dupDuringSending.deduplicated, true);
  assert.equal(dupDuringSending.id, req1.id);
  assert.equal(bojinDb.prepare("SELECT COUNT(*) AS n FROM invite_requests").get().n, 1);

  // Layer 2: Direct auth.sqlite reserveEmailForFulfillment for another requestId must return 'in_flight', NEVER 'already_invited'
  const directCheck = invitations.reserveEmailForFulfillment("inflight@example.com", {
    maxSpots: 50,
    requestId: "req_other",
    nowMs
  });
  assert.equal(directCheck.outcome, "in_flight");

  // Layer 2 via fulfillInviteRequests: competing Worker 2 must NOT mark req2 'invited' and must send 0 emails
  let worker2Sent = 0;
  const worker2Res = await fulfillInviteRequests({
    bojinDb: bojinDb2,
    authDb,
    baseURL: "https://leanritual.app",
    maxSpots: 50,
    now: () => nowMs,
    mailer: { async sendInvitationEmail() { worker2Sent++; } }
  });
  assert.equal(worker2Sent, 0);
  assert.equal(worker2Res.emailedCount, 0);
  assert.equal(worker2Res.resolvedCount, 0);
  assert.equal(bojinDb2.prepare("SELECT status FROM invite_requests WHERE id = ?").get(req2.id).status, "pending");

  // Targeted fulfill for req2 while req1 is in-flight must reject with IN_FLIGHT and leave req2 pending
  await assert.rejects(
    () => fulfillInviteRequests({
      bojinDb: bojinDb2,
      authDb,
      targetId: req2.id,
      baseURL: "https://leanritual.app",
      maxSpots: 50,
      now: () => nowMs,
      mailer: { async sendInvitationEmail() { worker2Sent++; } }
    }),
    err => err.code === "IN_FLIGHT"
  );
  assert.equal(bojinDb2.prepare("SELECT status FROM invite_requests WHERE id = ?").get(req2.id).status, "pending");

  // Now Worker 1 gets SMTP 550 rejection and rolls back!
  rejectSmtp(Object.assign(new Error("550 5.1.1 User unknown"), { code: "EENVELOPE", responseCode: 550 }));
  const worker1Res = await worker1Promise;
  assert.equal(worker1Res.ok, false);
  assert.equal(worker1Res.emailedCount, 0);
  assert.equal(worker1Res.failedCount, 1);
  assert.equal(worker1Res.failedIds[0].code, "EENVELOPE");

  // ZERO rows marked 'invited' in either DB, and ZERO active unrevoked invites left in auth.sqlite!
  assert.equal(bojinDb.prepare("SELECT status FROM invite_requests WHERE id = ?").get(req1.id).status, "pending");
  assert.equal(bojinDb2.prepare("SELECT status FROM invite_requests WHERE id = ?").get(req2.id).status, "pending");
  assert.equal(countBetaSpots(authDb, { nowMs }).spotsUsed, 0);
  assert.equal(authDb.prepare("SELECT COUNT(*) AS n FROM launch_invites WHERE revoked = 0").get().n, 0);

  // Also verify active-contact dedup covers 'sending_uncertain'
  bojinDb.prepare("UPDATE invite_requests SET status = 'sending_uncertain' WHERE id = ?").run(req1.id);
  const dupDuringUncertain = await svc.submit({
    name: "Repeat Uncertain",
    contactKind: "email",
    contactValue: "inflight@example.com",
    goal: "Repeat while uncertain",
    lang: "en"
  }, { ip: "198.51.100.94" });
  assert.equal(dupDuringUncertain.deduplicated, true);
  assert.equal(dupDuringUncertain.id, req1.id);
  assert.equal(bojinDb.prepare("SELECT COUNT(*) AS n FROM invite_requests").get().n, 1);

  bojinDb.close();
  bojinDb2.close();
  authDb.close();
});

test("pre-SMTP crash orphan recovery via source_request_id/delivery_state vs mid-SMTP sending protection", async () => {
  const bojinDb = openMemoryDb();
  const authDb = openMemoryDb();
  const nowMs = Date.parse("2026-11-27T16:00:00.000Z");

  const svc = createInviteRequests(bojinDb, { now: () => nowMs });
  const invitations = createInvitations(authDb);

  // Case A: Pre-SMTP crash right after reserveEmailForFulfillment commits (delivery_state = 'reserved')
  const reqOrphan = await svc.submit({
    name: "Orphan User",
    contactKind: "email",
    contactValue: "orphan@example.com",
    goal: "Pre-SMTP crash recovery",
    lang: "zh"
  }, { ip: "198.51.100.95" });

  const orphanRes = invitations.reserveEmailForFulfillment("orphan@example.com", {
    maxSpots: 50,
    requestId: reqOrphan.id,
    nowMs
  });
  assert.equal(orphanRes.outcome, "reserved");
  assert.equal(countBetaSpots(authDb, { nowMs }).spotsUsed, 1);
  // Simulate bojin.db row reset to pending (fulfill_token_hash never persisted before crash)
  assert.equal(bojinDb.prepare("SELECT status FROM invite_requests WHERE id = ?").get(reqOrphan.id).status, "pending");

  const sentMails = [];
  const res1 = await fulfillInviteRequests({
    bojinDb,
    authDb,
    baseURL: "https://leanritual.app",
    maxSpots: 50,
    now: () => nowMs + 1000,
    mailer: {
      async sendInvitationEmail(payload) {
        sentMails.push(payload);
      }
    }
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.emailedCount, 1, "pre-SMTP orphan must be replaced and actually emailed (not misclassified as already_invited)");
  assert.deepEqual(res1.emailedIds, [reqOrphan.id]);
  assert.equal(res1.resolvedCount, 0);
  assert.equal(sentMails.length, 1);
  assert.equal(countBetaSpots(authDb, { nowMs: nowMs + 1000 }).spotsUsed, 1, "revoking orphan in-tx must not leak a beta spot");

  const orphanRows = authDb.prepare("SELECT tokenHash, revoked, delivery_state, source_request_id FROM launch_invites WHERE email = ? ORDER BY rowid ASC").all("orphan@example.com");
  assert.equal(orphanRows.length, 2);
  assert.equal(orphanRows[0].tokenHash, orphanRes.tokenHash);
  assert.equal(orphanRows[0].revoked, 1, "unsent pre-SMTP orphan token must be revoked");
  assert.equal(orphanRows[1].revoked, 0);
  assert.equal(orphanRows[1].delivery_state, "delivered");
  assert.equal(orphanRows[1].source_request_id, reqOrphan.id);

  // Delivered token is claimable and matches the emailed link
  const emailedToken = new URL(sentMails[0].url).searchParams.get("invite");
  assert.ok(invitations.claim(emailedToken, "orphan@example.com"));

  // Case B: Mid-SMTP crash after markDeliverySending (delivery_state = 'sending') + operator resets row to pending
  const reqMid = await svc.submit({
    name: "Mid SMTP User",
    contactKind: "email",
    contactValue: "midsmtp@example.com",
    goal: "Mid-SMTP crash safety",
    lang: "en"
  }, { ip: "198.51.100.96" });

  const midRes = invitations.reserveEmailForFulfillment("midsmtp@example.com", {
    maxSpots: 50,
    requestId: reqMid.id,
    nowMs: nowMs + 2000
  });
  assert.equal(midRes.outcome, "reserved");
  assert.equal(invitations.markDeliverySending(midRes.token).changes, 1);

  const res2 = await fulfillInviteRequests({
    bojinDb,
    authDb,
    baseURL: "https://leanritual.app",
    maxSpots: 50,
    now: () => nowMs + 3000,
    mailer: {
      async sendInvitationEmail(payload) {
        sentMails.push(payload);
      }
    }
  });
  assert.equal(res2.ok, false);
  assert.equal(res2.emailedCount, 0, "mid-SMTP sending invite must NEVER be rotated or re-emailed");
  assert.equal(res2.failedCount, 1);
  assert.equal(res2.failedIds[0].code, "DELIVERY_UNCERTAIN");
  assert.equal(res2.failedIds[0].uncertain, true);
  assert.deepEqual(res2.uncertainIds, [reqMid.id]);
  assert.equal(sentMails.length, 1, "no second email sent");
  assert.equal(bojinDb.prepare("SELECT status FROM invite_requests WHERE id = ?").get(reqMid.id).status, "sending_uncertain");

  // Original mid-SMTP token must remain unrevoked and claimable
  const midRow = authDb.prepare("SELECT revoked, delivery_state FROM launch_invites WHERE tokenHash = ?").get(midRes.tokenHash);
  assert.equal(midRow.revoked, 0);
  assert.equal(midRow.delivery_state, "sending");
  assert.ok(invitations.claim(midRes.token, "midsmtp@example.com"));

  bojinDb.close();
  authDb.close();
});

test("legacy invite_requests_pending_contact migration reconciles duplicate active contacts and preserves in-flight rows", async (t) => {
  // Fixture 1: Legacy schema containing sending + pending and sending_uncertain + sending + pending duplicates
  const bojinDb = openMemoryDb();
  const authDb = openMemoryDb();
  bojinDb.exec(`
    CREATE TABLE invite_requests (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      contact_kind TEXT NOT NULL,
      contact_value TEXT NOT NULL,
      goal TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      lang TEXT NOT NULL DEFAULT 'zh',
      status TEXT NOT NULL DEFAULT 'pending',
      status_note TEXT NOT NULL DEFAULT '',
      created TEXT NOT NULL,
      updated TEXT NOT NULL
    );
    CREATE UNIQUE INDEX invite_requests_pending_contact
      ON invite_requests(contact_kind, contact_value) WHERE status = 'pending';
  `);
  const ins = bojinDb.prepare(`
    INSERT INTO invite_requests (id, name, contact_kind, contact_value, goal, note, lang, status, status_note, created, updated)
    VALUES (?, ?, 'email', ?, 'goal', '', 'en', ?, '', ?, ?)
  `);
  // Contact A: one sending + one duplicate pending (permitted under legacy pending-only index)
  ins.run("req_a_send", "User A", "dup.a@example.com", "sending", "2026-11-27T10:00:00.000Z", "2026-11-27T10:01:00.000Z");
  ins.run("req_a_pend", "User A", "dup.a@example.com", "pending", "2026-11-27T10:02:00.000Z", "2026-11-27T10:02:00.000Z");
  // Contact B: one sending_uncertain + one sending + one pending
  ins.run("req_b_uncertain", "User B", "dup.b@example.com", "sending_uncertain", "2026-11-27T10:00:00.000Z", "2026-11-27T10:01:00.000Z");
  ins.run("req_b_send", "User B", "dup.b@example.com", "sending", "2026-11-27T10:03:00.000Z", "2026-11-27T10:03:00.000Z");
  ins.run("req_b_pend", "User B", "dup.b@example.com", "pending", "2026-11-27T10:04:00.000Z", "2026-11-27T10:04:00.000Z");

  await fulfillInviteRequests({
    bojinDb,
    authDb,
    baseURL: "https://leanritual.app",
    maxSpots: 50,
    mailer: { async sendInvitationEmail() {} }
  });

  const idxNames = bojinDb
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'invite_requests'")
    .all()
    .map(r => r.name);
  assert.ok(idxNames.includes("invite_requests_active_contact"), "new active-contact unique index must exist");
  assert.ok(!idxNames.includes("invite_requests_pending_contact"), "legacy pending-only index must be dropped");

  const rowsById = Object.fromEntries(
    bojinDb.prepare("SELECT id, status, status_note FROM invite_requests").all().map(r => [r.id, r])
  );
  assert.equal(rowsById.req_a_send.status, "sending", "in-flight sending row must be preserved over pending duplicate");
  assert.equal(rowsById.req_a_pend.status, "dismissed", "duplicate pending row must be dismissed");
  assert.match(rowsById.req_a_pend.status_note, /req_a_send/);

  assert.equal(rowsById.req_b_uncertain.status, "sending_uncertain", "sending_uncertain must win over sending and pending duplicates");
  assert.equal(rowsById.req_b_send.status, "dismissed");
  assert.equal(rowsById.req_b_pend.status, "dismissed");
  assert.match(rowsById.req_b_send.status_note, /req_b_uncertain/);
  assert.match(rowsById.req_b_pend.status_note, /req_b_uncertain/);

  // New unique index must actively reject inserting another active row for dup.a@example.com
  assert.throws(
    () => ins.run("req_a_new", "User A", "dup.a@example.com", "pending", "2026-11-27T10:05:00.000Z", "2026-11-27T10:05:00.000Z"),
    /UNIQUE constraint failed/i
  );

  bojinDb.close();
  authDb.close();

  // Fixture 2: File-backed legacy bojin.db with sibling auth.sqlite in-flight source_request_id tie-breaker
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ritual-migrate-dup-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fileAuthDb = new DatabaseSync(path.join(dir, "auth.sqlite"));
  const invitations = createInvitations(fileAuthDb);
  const nowMs = Date.parse("2026-11-27T11:00:00.000Z");
  const linkedRes = invitations.reserveEmailForFulfillment("tie.sending@example.com", {
    maxSpots: 50,
    requestId: "req_tie_linked",
    nowMs
  });
  assert.equal(invitations.markDeliverySending(linkedRes.token).changes, 1);
  invitations.reserveEmailForFulfillment("tie.reserved@example.com", {
    maxSpots: 50,
    requestId: "req_res_linked",
    nowMs
  });
  fileAuthDb.close();

  const fileBojinDb = new DatabaseSync(path.join(dir, "bojin.db"));
  fileBojinDb.exec(`
    CREATE TABLE invite_requests (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      contact_kind TEXT NOT NULL,
      contact_value TEXT NOT NULL,
      goal TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      lang TEXT NOT NULL DEFAULT 'zh',
      status TEXT NOT NULL DEFAULT 'pending',
      status_note TEXT NOT NULL DEFAULT '',
      created TEXT NOT NULL,
      updated TEXT NOT NULL
    );
    CREATE UNIQUE INDEX invite_requests_pending_contact
      ON invite_requests(contact_kind, contact_value) WHERE status = 'pending';
  `);
  const insFile = fileBojinDb.prepare(`
    INSERT INTO invite_requests (id, name, contact_kind, contact_value, goal, note, lang, status, status_note, created, updated)
    VALUES (?, ?, 'email', ?, 'goal', '', 'en', ?, '', ?, ?)
  `);
  // Two sending rows for tie.sending@example.com: req_tie_linked is OLDER but linked to delivery_state='sending' in sibling auth.sqlite!
  insFile.run("req_tie_linked", "Tie S", "tie.sending@example.com", "sending", "2026-11-27T10:00:00.000Z", "2026-11-27T10:01:00.000Z");
  insFile.run("req_tie_newer", "Tie S", "tie.sending@example.com", "sending", "2026-11-27T10:02:00.000Z", "2026-11-27T10:05:00.000Z");
  insFile.run("req_tie_pend", "Tie S", "tie.sending@example.com", "pending", "2026-11-27T10:06:00.000Z", "2026-11-27T10:06:00.000Z");
  // Two sending rows for tie.reserved@example.com: req_res_linked is OLDER but linked to delivery_state='reserved' in sibling auth.sqlite!
  insFile.run("req_res_linked", "Tie R", "tie.reserved@example.com", "sending", "2026-11-27T10:00:00.000Z", "2026-11-27T10:01:00.000Z");
  insFile.run("req_res_newer", "Tie R", "tie.reserved@example.com", "sending", "2026-11-27T10:02:00.000Z", "2026-11-27T10:05:00.000Z");

  // Open via createInviteRequests WITHOUT passing authDb: sibling auth.sqlite is auto-discovered read-only!
  const svc = createInviteRequests(fileBojinDb);
  const fileIdxNames = fileBojinDb
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'invite_requests'")
    .all()
    .map(r => r.name);
  assert.ok(fileIdxNames.includes("invite_requests_active_contact"));
  assert.ok(!fileIdxNames.includes("invite_requests_pending_contact"));

  const fileRows = Object.fromEntries(
    fileBojinDb.prepare("SELECT id, status, status_note FROM invite_requests").all().map(r => [r.id, r])
  );
  assert.equal(fileRows.req_tie_linked.status, "sending", "sibling auth.sqlite sending source_request_id must win over newer unlinked sending row");
  assert.equal(fileRows.req_tie_newer.status, "dismissed");
  assert.equal(fileRows.req_tie_pend.status, "dismissed");
  assert.match(fileRows.req_tie_newer.status_note, /req_tie_linked/);

  assert.equal(fileRows.req_res_linked.status, "sending", "sibling auth.sqlite reserved source_request_id must win over newer unlinked sending row");
  assert.equal(fileRows.req_res_newer.status, "dismissed");
  assert.match(fileRows.req_res_newer.status_note, /req_res_linked/);

  // Public repeat submit against preserved sending row must deduplicate cleanly
  const dupSubmit = await svc.submit({
    name: "Repeat",
    contactKind: "email",
    contactValue: "tie.sending@example.com",
    goal: "Repeat after migration",
    lang: "en"
  }, { ip: "198.51.100.99" });
  assert.equal(dupSubmit.deduplicated, true);
  assert.equal(dupSubmit.id, "req_tie_linked");

  fileBojinDb.close();
});

test("fulfillInviteRequests passes sanitized {name} greeting and empty-name fallback through createMailer in zh and en", async () => {
  const bojinDb = openMemoryDb();
  const authDb = openMemoryDb();
  const nowMs = Date.parse("2026-11-28T02:00:00.000Z");

  createInviteRequests(bojinDb, { now: () => nowMs });
  const ins = bojinDb.prepare(`
    INSERT INTO invite_requests (id, name, contact_kind, contact_value, goal, note, lang, status, status_note, created, updated)
    VALUES (?, ?, 'email', ?, 'goal', '', ?, 'pending', '', ?, ?)
  `);
  // Row 1: zh with HTML-special + newline + bidi chars in stored name
  ins.run("req_nm_1", '<img src=x>\r\n小明\u202E', "name.zh@example.com", "zh", "2026-11-28T02:00:01.000Z", "2026-11-28T02:00:01.000Z");
  // Row 2: zh with blank/whitespace name -> "你好，"
  ins.run("req_nm_2", "   ", "empty.zh@example.com", "zh", "2026-11-28T02:00:02.000Z", "2026-11-28T02:00:02.000Z");
  // Row 3: en with HTML-special + newline chars in stored name
  ins.run("req_nm_3", '<b>Sam</b>\n"O\'Neil"', "name.en@example.com", "en", "2026-11-28T02:00:03.000Z", "2026-11-28T02:00:03.000Z");
  // Row 4: en with empty name -> "Hi,"
  ins.run("req_nm_4", "", "empty.en@example.com", "en", "2026-11-28T02:00:04.000Z", "2026-11-28T02:00:04.000Z");

  const sent = [];
  const mailer = createMailer({
    MAIL_MODE: "smtp",
    SMTP_HOST: "smtp.resend.com",
    SMTP_PORT: "465",
    SMTP_USER: "resend",
    SMTP_PASS: "re_test_key",
    MAIL_FROM: "Lean Ritual <noreply@leanritual.app>"
  }, {
    baseURL: "https://leanritual.app",
    transport: {
      async sendMail(opts) {
        sent.push(opts);
        return { response: "250 OK" };
      }
    },
    log: () => {}
  });

  const res = await fulfillInviteRequests({
    bojinDb,
    authDb,
    mailer,
    baseURL: "https://leanritual.app",
    maxSpots: 50,
    now: () => nowMs
  });
  assert.equal(res.ok, true);
  assert.equal(res.emailedCount, 4);
  assert.equal(sent.length, 4);

  // 1. zh with hostile name
  assert.equal(sent[0].subject, "你的薄肌日课内测邀请");
  assert.equal(sent[0].text.split("\n")[0], "你好 <img src=x> 小明，");
  assert.ok(!sent[0].text.includes("\u202E"));
  assert.ok(sent[0].html.includes("你好 &lt;img src=x&gt; 小明，"));
  assert.ok(!sent[0].html.includes("<img"));

  // 2. zh empty name fallback
  assert.equal(sent[1].subject, "你的薄肌日课内测邀请");
  assert.equal(sent[1].text.split("\n")[0], "你好，");
  assert.ok(sent[1].html.includes(">你好，</h1>"));

  // 3. en with hostile name
  assert.equal(sent[2].subject, "Your Lean Ritual beta invite");
  assert.equal(sent[2].text.split("\n")[0], 'Hi <b>Sam</b> "O\'Neil",');
  assert.ok(sent[2].html.includes('Hi &lt;b&gt;Sam&lt;/b&gt; &quot;O&#39;Neil&quot;,'));
  assert.ok(!sent[2].html.includes("<b>Sam</b>"));

  // 4. en empty name fallback
  assert.equal(sent[3].subject, "Your Lean Ritual beta invite");
  assert.equal(sent[3].text.split("\n")[0], "Hi,");
  assert.ok(sent[3].html.includes(">Hi,</h1>"));

  bojinDb.close();
  authDb.close();
});
