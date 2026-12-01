"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");

const { createMailer, renderEmail, DEFAULT_REPLY_TO } = require("../lib/mail");
const { syntheticPhoneEmail } = require("../lib/phone");
const {
  sha256Email,
  calendarDaysBetween,
  conservativeRefDate,
  ensureRetentionNudgesTable,
  evaluateRetentionCandidates,
  getRetentionNudgeStatus,
  sendPendingRetentionNudges
} = require("../lib/retention-nudge");
const {
  openLiveAuthSqlite,
  openStagedReadOnlySqlite,
  openConsistentStagedReadOnlyPair
} = require("../scripts/retention-nudge-admin");
const { collectDailySummary, formatSummaryText } = require("../lib/daily-summary");

const ROOT = path.join(__dirname, "..");
const CLI_SCRIPT = path.join(ROOT, "scripts", "retention-nudge-admin.js");
const CJK_RE = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/;

function createDatabases(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ritual-retention-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const bojinDb = new DatabaseSync(path.join(dir, "bojin.db"));
  bojinDb.exec(`
    CREATE TABLE docs (path TEXT PRIMARY KEY, uid TEXT NOT NULL, parent TEXT NOT NULL, data TEXT NOT NULL, updated TEXT NOT NULL);
    CREATE TABLE deletion_jobs (uid TEXT PRIMARY KEY, requested TEXT NOT NULL, completed TEXT, photos TEXT NOT NULL);
  `);

  const authDb = new DatabaseSync(path.join(dir, "auth.sqlite"));
  authDb.exec(`
    CREATE TABLE user (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      emailVerified INTEGER NOT NULL DEFAULT 0,
      phoneNumber TEXT,
      role TEXT,
      banned INTEGER DEFAULT 0,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
  `);

  t.after(() => {
    try { bojinDb.close(); } catch {}
    try { authDb.close(); } catch {}
  });

  function addUser({
    id,
    name = "Beta User",
    email,
    emailVerified = 1,
    phoneNumber = null,
    role = null,
    banned = 0,
    createdAt
  }) {
    authDb.prepare(
      "INSERT INTO user (id, name, email, emailVerified, phoneNumber, role, banned, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(id, name, email, emailVerified, phoneNumber, role, banned, createdAt, createdAt);
  }

  function addProfile(uid, profile = { lang: "zh", weight: 70 }, updated = "2026-11-19T00:00:00.000Z") {
    const docPath = `data/users/${uid}/app/app/profile`;
    bojinDb.prepare(
      "INSERT OR REPLACE INTO docs (path, uid, parent, data, updated) VALUES (?, ?, ?, ?, ?)"
    ).run(docPath, uid, `data/users/${uid}/app/app`, JSON.stringify(profile), updated);
  }

  function addDay(uid, date, doc, updated = `${date}T12:00:00.000Z`) {
    const docPath = `data/users/${uid}/app/days/${date}`;
    bojinDb.prepare(
      "INSERT OR REPLACE INTO docs (path, uid, parent, data, updated) VALUES (?, ?, ?, ?, ?)"
    ).run(docPath, uid, `data/users/${uid}/app/days`, JSON.stringify(doc), updated);
  }

  function markDeleted(uid) {
    bojinDb.prepare(
      "INSERT INTO deletion_jobs (uid, requested, completed, photos) VALUES (?, ?, ?, '[]')"
    ).run(uid, "2026-11-22T00:00:00.000Z", "2026-11-22T00:01:00.000Z");
  }

  return { dir, bojinDb, authDb, addUser, addProfile, addDay, markDeleted };
}

test("1. Eligibility filtering: never_logged, lapsed, too-new, recently-active, unverified, phone-only, pre-trial, owner/test/smoke, deleted, disabled", t => {
  const fx = createDatabases(t);
  // Reference instant: 2026-11-25T16:00:00Z -> UTC-12 conservative refDate is 2026-11-25
  const nowIso = "2026-11-25T16:00:00.000Z";
  const nowMs = Date.parse(nowIso);
  assert.equal(conservativeRefDate(nowMs), "2026-11-25");
  assert.equal(calendarDaysBetween("2026-11-22", "2026-11-25"), 3);

  // Eligible #1: never_logged (>= 3 days old, profile exists, only empty/malformed placeholder day doc)
  fx.addUser({ id: "u_never1", name: "小王", email: "wang@qq.com", createdAt: "2026-11-20T10:00:00.000Z" });
  fx.addProfile("u_never1", { lang: "zh", weight: 72 });
  fx.addDay("u_never1", "2026-11-24", { checkin: {}, meals: [{}], workout: { done: false }, cardio: [{}] });

  // Eligible #2: lapsed via checkin (last logged 2026-11-22T10:00:00Z -> >72h and 3 calendar days before 2026-11-25T16:00:00Z)
  fx.addUser({ id: "u_lapsed_ck", name: "Alice", email: "alice@gmail.com", createdAt: "2026-11-19T10:00:00.000Z" });
  fx.addProfile("u_lapsed_ck", { lang: "en", weight: 65 });
  fx.addDay("u_lapsed_ck", "2026-11-22", { checkin: { weight: 64.8 }, meals: [] }, "2026-11-22T10:00:00.000Z");

  // Eligible #3: lapsed via cardio (last logged 2026-11-21T10:00:00Z -> >4 days ago)
  fx.addUser({ id: "u_lapsed_cardio", name: "Bob", email: "bob@outlook.com", createdAt: "2026-11-18T08:00:00.000Z" });
  fx.addDay("u_lapsed_cardio", "2026-11-21", { cardio: [{ type: "run", minutes: 25, intensity: "mod" }] }, "2026-11-21T10:00:00.000Z");

  // Skipped: too new (< 3 days old, even with no logs)
  fx.addUser({ id: "u_new", name: "Newbie", email: "newbie@gmail.com", createdAt: "2026-11-23T10:00:00.000Z" });

  // Skipped: recently active via meal (logged 2026-11-23 -> only 2 days ago)
  fx.addUser({ id: "u_active_meal", name: "Carol", email: "carol@gmail.com", createdAt: "2026-11-18T10:00:00.000Z" });
  fx.addDay("u_active_meal", "2026-11-23", { meals: [{ id: "m1", text: "Chicken rice" }] });

  // Skipped: recently active via workout (logged today 2026-11-25)
  fx.addUser({ id: "u_active_wo", name: "Dave", email: "dave@gmail.com", createdAt: "2026-11-18T10:00:00.000Z" });
  fx.addDay("u_active_wo", "2026-11-25", { workout: { key: "push", done: true, exercises: [] } });

  // Skipped: recently active via cardio (logged 2026-11-24 -> 1 day ago)
  fx.addUser({ id: "u_active_cardio", name: "Eve", email: "eve@gmail.com", createdAt: "2026-11-18T10:00:00.000Z" });
  fx.addDay("u_active_cardio", "2026-11-24", { cardio: [{ type: "incline_walk", minutes: 30, intensity: "low" }] });

  // Skipped: unverified email
  fx.addUser({ id: "u_unver", name: "Unver", email: "unver@gmail.com", emailVerified: 0, createdAt: "2026-11-19T10:00:00.000Z" });

  // Skipped: phone-only user
  fx.addUser({
    id: "u_phone",
    name: "Phone",
    email: syntheticPhoneEmail("u_phone"),
    emailVerified: 0,
    phoneNumber: "+8613800138000",
    createdAt: "2026-11-19T10:00:00.000Z"
  });

  // Excluded: pre-TRIAL_START (2026-11-17)
  fx.addUser({ id: "u_pretrial", name: "Old", email: "old@gmail.com", createdAt: "2026-11-17T23:59:59.000Z" });

  // Excluded: owner / reply-to / plus-tag / role / smoke / test / SUMMARY_EXCLUDE_EMAILS / --exclude-email
  fx.addUser({ id: "u_owner1", name: "Jay", email: DEFAULT_REPLY_TO, createdAt: "2026-11-19T00:00:00.000Z" });
  fx.addUser({ id: "u_owner2", name: "Jay2", email: "hendrix.ai.dev+beta@gmail.com", createdAt: "2026-11-19T00:00:00.000Z" });
  fx.addUser({ id: "u_owner_role", name: "Admin", email: "ops-person@gmail.com", role: "owner", createdAt: "2026-11-19T00:00:00.000Z" });
  fx.addUser({ id: "u_smoke_dom", name: "Smoke", email: "journey-1@example.com", createdAt: "2026-11-19T00:00:00.000Z" });
  fx.addUser({ id: "u_smoke_local", name: "Smoke2", email: "smoke-check@gmail.com", createdAt: "2026-11-19T00:00:00.000Z" });
  fx.addUser({ id: "u_env_excl", name: "Excl1", email: "friend-exclude@gmail.com", createdAt: "2026-11-19T00:00:00.000Z" });
  fx.addUser({ id: "u_cli_excl", name: "Excl2", email: "cli-exclude@gmail.com", createdAt: "2026-11-19T00:00:00.000Z" });

  // Excluded: deleted & banned
  fx.addUser({ id: "u_deleted", name: "Del", email: "del@gmail.com", createdAt: "2026-11-19T00:00:00.000Z" });
  fx.markDeleted("u_deleted");
  fx.addUser({ id: "u_banned", name: "Ban", email: "ban@gmail.com", banned: 1, createdAt: "2026-11-19T00:00:00.000Z" });

  const { summary, eligible } = evaluateRetentionCandidates({
    bojinDb: fx.bojinDb,
    authDb: fx.authDb,
    env: { SUMMARY_EXCLUDE_EMAILS: "friend-exclude@gmail.com" },
    excludeEmails: ["cli-exclude@gmail.com"],
    inactiveDays: 3,
    trialStart: "2026-11-18",
    nowMs
  });

  assert.deepEqual(
    eligible.map(e => ({ userId: e.userId, segment: e.segment, lang: e.lang })),
    [
      { userId: "u_lapsed_cardio", segment: "lapsed", lang: "zh" },
      { userId: "u_lapsed_ck", segment: "lapsed", lang: "en" },
      { userId: "u_never1", segment: "never_logged", lang: "zh" }
    ]
  );
  assert.equal(summary.eligibleCount, 3);
  assert.equal(summary.skippedTooNewCount, 1);
  assert.equal(summary.skippedRecentlyActiveCount, 3);
  assert.equal(summary.skippedNoVerifiedEmailCount, 2);
  assert.equal(summary.excludedPreTrialCount, 1);
  assert.equal(summary.excludedOwnerOrTestCount, 7);
  assert.equal(summary.excludedDeletedCount, 1);
  assert.equal(summary.excludedDisabledCount, 1);
});

test("2. At-most-once durability, crash-safe sending/uncertain/failed state machine, duplicate email_sha256 protection, and --dry-run", async t => {
  const fx = createDatabases(t);
  const nowMs = Date.parse("2026-11-25T16:00:00.000Z");

  fx.addUser({ id: "u_ok", name: "Alice", email: "alice@gmail.com", createdAt: "2026-11-19T00:00:00.000Z" });
  fx.addProfile("u_ok", { lang: "en" });

  fx.addUser({ id: "u_fail_retry", name: "Bob", email: "bob@qq.com", createdAt: "2026-11-19T01:00:00.000Z" });
  fx.addUser({ id: "u_uncertain", name: "Carol", email: "carol@outlook.com", createdAt: "2026-11-19T02:00:00.000Z" });

  // 2a. --dry-run mutates NOTHING (table not even created) and sends nothing
  let sendCalls = 0;
  const dryRes = await sendPendingRetentionNudges({
    bojinDb: fx.bojinDb,
    authDb: fx.authDb,
    dryRun: true,
    limit: 2,
    now: () => nowMs,
    mailer: {
      async sendRetentionNudgeEmail() {
        sendCalls++;
      }
    }
  });
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.eligibleCount, 3);
  assert.equal(dryRes.wouldSendCount, 2);
  assert.deepEqual(dryRes.wouldSendUserIds, ["u_ok", "u_fail_retry"]);
  assert.equal(dryRes.sentCount, 0);
  assert.equal(sendCalls, 0);
  assert.equal(
    fx.bojinDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='retention_nudges'").get(),
    undefined,
    "dry-run must not create retention_nudges table"
  );

  // 2b. Live run #1: u_ok succeeds (verify 'sending' persisted BEFORE SMTP completes),
  //     u_fail_retry hits definite pre-send ECONNREFUSED -> 'failed' (retryable),
  //     u_uncertain hits ambiguous ETIMEDOUT -> 'uncertain' (never re-sent!).
  const delivered = [];
  let sawSendingInDb = false;
  const run1 = await sendPendingRetentionNudges({
    bojinDb: fx.bojinDb,
    authDb: fx.authDb,
    now: () => nowMs,
    mailer: {
      async sendRetentionNudgeEmail(msg) {
        if (msg.to === "alice@gmail.com") {
          const inFlight = fx.bojinDb.prepare("SELECT status FROM retention_nudges WHERE user_id = ?").get("u_ok");
          sawSendingInDb = inFlight?.status === "sending";
          delivered.push(msg);
          return;
        }
        if (msg.to === "bob@qq.com") {
          const err = new Error("connect ECONNREFUSED");
          err.code = "ECONNREFUSED";
          throw err;
        }
        if (msg.to === "carol@outlook.com") {
          const err = new Error("socket timeout");
          err.code = "ETIMEDOUT";
          throw err;
        }
      }
    }
  });

  assert.equal(sawSendingInDb, true, "status='sending' must be committed before SMTP call");
  assert.equal(run1.ok, false);
  assert.equal(run1.sentCount, 1);
  assert.deepEqual(run1.sentUserIds, ["u_ok"]);
  assert.equal(run1.failedCount, 2);
  assert.equal(run1.uncertainCount, 1);
  assert.deepEqual(run1.uncertainUserIds, ["u_uncertain"]);

  const rowOk = fx.bojinDb.prepare("SELECT * FROM retention_nudges WHERE user_id = ?").get("u_ok");
  assert.equal(rowOk.status, "sent");
  assert.equal(rowOk.email_sha256, sha256Email("alice@gmail.com"));
  assert.equal(rowOk.lang, "en");
  assert.equal(rowOk.segment, "never_logged");
  assert.ok(rowOk.sent_at);

  const rowFail = fx.bojinDb.prepare("SELECT * FROM retention_nudges WHERE user_id = ?").get("u_fail_retry");
  assert.equal(rowFail.status, "failed");
  assert.equal(rowFail.error, "ECONNREFUSED");

  const rowUnc = fx.bojinDb.prepare("SELECT * FROM retention_nudges WHERE user_id = ?").get("u_uncertain");
  assert.equal(rowUnc.status, "uncertain");
  assert.equal(rowUnc.error, "ETIMEDOUT");

  // 2c. Live run #2 (10 days later, even if u_ok logged once and lapsed again!):
  //     - u_ok MUST NOT re-send (already 'sent')
  //     - u_uncertain MUST NOT re-send (stays 'uncertain' & surfaces in uncertainCount)
  //     - u_fail_retry IS retried and succeeds!
  fx.addDay("u_ok", "2026-11-27", { checkin: { weight: 69 } });
  const laterMs = Date.parse("2026-12-05T16:00:00.000Z");
  const run2Delivered = [];
  const run2 = await sendPendingRetentionNudges({
    bojinDb: fx.bojinDb,
    authDb: fx.authDb,
    now: () => laterMs,
    mailer: {
      async sendRetentionNudgeEmail(msg) {
        run2Delivered.push(msg.to);
      }
    }
  });
  assert.equal(run2.ok, true);
  assert.deepEqual(run2Delivered, ["bob@qq.com"]);
  assert.equal(run2.sentCount, 1);
  assert.deepEqual(run2.sentUserIds, ["u_fail_retry"]);
  assert.equal(run2.alreadyNudgedCount, 1);
  assert.equal(run2.uncertainCount, 1);
  assert.deepEqual(run2.uncertainUserIds, ["u_uncertain"]);

  // 2d. Duplicate email_sha256 across different user_id (e.g., deleted + re-registered with same email) is blocked
  fx.authDb.prepare("DELETE FROM user WHERE id = ?").run("u_ok");
  fx.addUser({ id: "u_ok_reregistered", name: "Alice Again", email: "ALICE@GMAIL.COM", createdAt: "2026-11-26T00:00:00.000Z" });
  const run3Delivered = [];
  const run3 = await sendPendingRetentionNudges({
    bojinDb: fx.bojinDb,
    authDb: fx.authDb,
    now: () => laterMs,
    mailer: {
      async sendRetentionNudgeEmail(msg) {
        run3Delivered.push(msg.to);
      }
    }
  });
  assert.deepEqual(run3Delivered, []);
  assert.equal(run3.sentCount, 0);
  assert.equal(run3.alreadyNudgedCount, 2, "re-registered user sharing email_sha256 must be blocked as already nudged");

  // 2e. Pre-existing stuck 'sending' row also blocks sending and surfaces in uncertainCount
  fx.addUser({ id: "u_stuck", name: "Stuck", email: "stuck@gmail.com", createdAt: "2026-11-19T00:00:00.000Z" });
  fx.bojinDb.prepare(`
    INSERT INTO retention_nudges (user_id, email_sha256, lang, segment, status, created_at, updated_at, sent_at, error)
    VALUES (?, ?, 'zh', 'never_logged', 'sending', '2026-11-25T00:00:00.000Z', '2026-11-25T00:00:00.000Z', NULL, NULL)
  `).run("u_stuck", sha256Email("stuck@gmail.com"));
  const st = getRetentionNudgeStatus({ bojinDb: fx.bojinDb, authDb: fx.authDb, nowMs: laterMs });
  assert.equal(st.eligibleCount, 0);
  assert.equal(st.uncertainCount, 2);
  assert.ok(st.uncertainUserIds.includes("u_stuck"));
  assert.ok(st.uncertainUserIds.includes("u_uncertain"));
});

test("3. Retention nudge email templates (zh & en) include Reply-To, app URL, sanitized names, and zero CJK in English", async t => {
  const appUrl = "https://leanritual.app/app/";

  // zh never_logged & lapsed + hostile display name sanitization
  const zhNever = renderEmail({
    kind: "retention_nudge",
    url: appUrl,
    lang: "zh",
    name: "<b>阿明</b>\r\nBcc: evil@attacker.invalid",
    segment: "never_logged",
    replyTo: DEFAULT_REPLY_TO,
    allowedOrigin: "https://leanritual.app"
  });
  assert.equal(zhNever.lang, "zh");
  assert.equal(zhNever.subject, "薄肌日课小问候：不用补账，随时从今天重新开始");
  assert.ok(zhNever.text.includes(appUrl));
  assert.ok(zhNever.text.includes("不用补前几天的账"));
  assert.ok(zhNever.text.includes("一键确认体重打卡"));
  assert.ok(zhNever.text.includes("我的 → 意见反馈"));
  assert.ok(zhNever.text.includes("Jay · 薄肌日课"));
  assert.ok(zhNever.text.includes(DEFAULT_REPLY_TO));
  assert.ok(!zhNever.html.includes("<b>阿明</b>"), "HTML must escape angle brackets in display name");
  assert.ok(zhNever.html.includes("&lt;b&gt;阿明&lt;/b&gt;"));

  const zhBlank = renderEmail({
    kind: "retention_nudge",
    url: appUrl,
    lang: "zh",
    name: "   \r\n\t ",
    segment: "lapsed",
    replyTo: DEFAULT_REPLY_TO,
    allowedOrigin: "https://leanritual.app"
  });
  assert.ok(zhBlank.text.startsWith("你好！\n"), "blank zh name falls back to 你好！");
  assert.ok(zhBlank.text.includes("已经记录过"));

  // en never_logged & lapsed (zero CJK leakage)
  for (const segment of ["never_logged", "lapsed"]) {
    const enMail = renderEmail({
      kind: "retention_nudge",
      url: appUrl,
      lang: "en",
      name: segment === "lapsed" ? "Taylor" : "",
      segment,
      replyTo: DEFAULT_REPLY_TO,
      allowedOrigin: "https://leanritual.app"
    });
    assert.equal(enMail.lang, "en");
    assert.equal(enMail.subject, "Quick check-in from Lean Ritual — no backfill needed, jump back in anytime");
    assert.ok(enMail.text.includes(appUrl));
    assert.ok(enMail.text.includes("never any need to backfill missed days"));
    assert.ok(enMail.text.includes("Me -> Feedback"));
    assert.ok(enMail.text.includes("Jay · Lean Ritual"));
    assert.ok(enMail.text.includes(DEFAULT_REPLY_TO));
    assert.ok(enMail.text.startsWith(segment === "lapsed" ? "Hi Taylor," : "Hi there,"));
    assert.doesNotMatch(enMail.subject, CJK_RE, `en subject must not contain CJK (${segment})`);
    assert.doesNotMatch(enMail.text, CJK_RE, `en text must not contain CJK (${segment})`);
    assert.doesNotMatch(enMail.html, CJK_RE, `en html must not contain CJK (${segment})`);
  }

  // SMTP mailer passes exact from, replyTo, to, subject, text, html
  const sentMessages = [];
  const smtpMailer = createMailer(
    {
      MAIL_MODE: "smtp",
      SMTP_HOST: "smtp.resend.com",
      SMTP_PORT: "587",
      SMTP_USER: "resend",
      SMTP_PASS: "re_test_key",
      MAIL_FROM: "Lean Ritual <noreply@leanritual.app>",
      MAIL_REPLY_TO: DEFAULT_REPLY_TO
    },
    {
      baseURL: "https://leanritual.app",
      log() {},
      warn() {},
      transport: {
        async sendMail(m) {
          sentMessages.push(m);
          return { response: "250 OK" };
        }
      }
    }
  );
  await smtpMailer.sendRetentionNudgeEmail({
    to: "tester@gmail.com",
    url: appUrl,
    lang: "en",
    name: "Sam",
    segment: "lapsed"
  });
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].from, "Lean Ritual <noreply@leanritual.app>");
  assert.equal(sentMessages[0].replyTo, DEFAULT_REPLY_TO);
  assert.equal(sentMessages[0].to, "tester@gmail.com");
  assert.ok(sentMessages[0].text.includes("https://leanritual.app/app/"));
  assert.ok(sentMessages[0].html.includes("https://leanritual.app/app/"));
});

test("4. CLI retention-nudge-admin.js: --env-file parsing, --dry-run, live send-pending (real clock), status, and zero-PII stdout/stderr", t => {
  const fx = createDatabases(t);
  const nowMs = Date.now();
  const sixDaysAgoIso = new Date(nowMs - 6 * 24 * 3600 * 1000).toISOString();
  const fiveDaysAgoDate = new Date(nowMs - 5 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const fiveDaysAgoIso = new Date(nowMs - 5 * 24 * 3600 * 1000).toISOString();
  const trialStartDate = new Date(nowMs - 10 * 24 * 3600 * 1000).toISOString().slice(0, 10);

  fx.addUser({ id: "u_cli_zh", name: "SecretZhName", email: "secret-zh@qq.com", createdAt: sixDaysAgoIso });
  fx.addProfile("u_cli_zh", { lang: "zh" }, sixDaysAgoIso);
  fx.addUser({ id: "u_cli_en", name: "SecretEnName", email: "secret-en@gmail.com", createdAt: new Date(nowMs - 6 * 24 * 3600 * 1000 + 60000).toISOString() });
  fx.addProfile("u_cli_en", { lang: "en" }, sixDaysAgoIso);
  fx.addDay("u_cli_en", fiveDaysAgoDate, { checkin: { weight: 71.2 } }, fiveDaysAgoIso);
  fx.addUser({
    id: "u_cli_phone",
    name: "SecretPhoneName",
    email: syntheticPhoneEmail("u_cli_phone"),
    emailVerified: 0,
    phoneNumber: "+8613911112222",
    createdAt: new Date(nowMs - 6 * 24 * 3600 * 1000 + 120000).toISOString()
  });

  const envFilePath = path.join(fx.dir, "bojin.env");
  fs.writeFileSync(
    envFilePath,
    [
      `DATA_DIR=${fx.dir}`,
      "AUTH_BASE_URL=http://localhost:8080",
      "MAIL_MODE=file",
      'MAIL_FROM="Lean Ritual <noreply@leanritual.app>"',
      `MAIL_REPLY_TO=${DEFAULT_REPLY_TO}`,
      `TRIAL_START=${trialStartDate}`
    ].join("\n") + "\n",
    { mode: 0o600 }
  );

  const piiSecrets = [
    "secret-zh@qq.com",
    "secret-en@gmail.com",
    "SecretZhName",
    "SecretEnName",
    "SecretPhoneName",
    "13911112222"
  ];
  const assertNoPii = (res, label) => {
    const combined = `${res.stdout}\n${res.stderr}`;
    for (const secret of piiSecrets) {
      assert.ok(!combined.includes(secret), `${label} leaked PII (${secret}) in output`);
    }
  };

  // 4a. status --json (zero .access created)
  const stRes = spawnSync(
    process.execPath,
    [CLI_SCRIPT, "status", "--env-file", envFilePath, "--json"],
    { encoding: "utf8" }
  );
  assert.equal(stRes.status, 0, stRes.stderr);
  assertNoPii(stRes, "status --json");
  assert.equal(fs.existsSync(path.join(fx.dir, ".access")), false, "status must not create .access");
  const stJson = JSON.parse(stRes.stdout);
  assert.equal(stJson.eligibleCount, 2);
  assert.equal(stJson.skippedNoVerifiedEmailCount, 1);
  assert.deepEqual(stJson.eligibleUserIds, ["u_cli_zh", "u_cli_en"]);

  // 4b. send-pending --dry-run --json (zero .access and zero mail files created)
  const dryRes = spawnSync(
    process.execPath,
    [CLI_SCRIPT, "send-pending", "--env-file", envFilePath, "--inactive-days", "3", "--limit", "20", "--dry-run", "--json"],
    { encoding: "utf8" }
  );
  assert.equal(dryRes.status, 0, dryRes.stderr);
  assertNoPii(dryRes, "send-pending --dry-run --json");
  assert.equal(fs.existsSync(path.join(fx.dir, ".access")), false, "dry-run must not create .access");
  const dryJson = JSON.parse(dryRes.stdout);
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.wouldSendCount, 2);
  assert.equal(dryJson.sentCount, 0);
  assert.equal(fs.existsSync(path.join(fx.dir, "mail")), false, "dry-run must not write mail files");

  // 4c. Live send-pending --json (uses real system clock; --now is disallowed on live send)
  const sendRes = spawnSync(
    process.execPath,
    [CLI_SCRIPT, "send-pending", "--env-file", envFilePath, "--inactive-days", "3", "--limit", "20", "--json"],
    { encoding: "utf8" }
  );
  assert.equal(sendRes.status, 0, sendRes.stderr);
  assertNoPii(sendRes, "send-pending --json");
  const sendJson = JSON.parse(sendRes.stdout);
  assert.equal(sendJson.ok, true);
  assert.equal(sendJson.dryRun, false);
  assert.equal(sendJson.sentCount, 2);
  assert.deepEqual(sendJson.sentUserIds, ["u_cli_zh", "u_cli_en"]);

  // Verify the 2 delivered mail files (zh + en, Reply-To set)
  const mailDir = path.join(fx.dir, "mail");
  const mailFiles = fs.readdirSync(mailDir).filter(f => f.endsWith(".json")).sort();
  assert.equal(mailFiles.length, 2);
  const mails = mailFiles.map(f => JSON.parse(fs.readFileSync(path.join(mailDir, f), "utf8")));
  const zhMail = mails.find(m => m.to === "secret-zh@qq.com");
  const enMail = mails.find(m => m.to === "secret-en@gmail.com");
  assert.ok(zhMail && enMail);
  assert.equal(zhMail.lang, "zh");
  assert.equal(zhMail.segment, "never_logged");
  assert.equal(zhMail.replyTo, DEFAULT_REPLY_TO);
  assert.equal(enMail.lang, "en");
  assert.equal(enMail.segment, "lapsed");
  assert.equal(enMail.replyTo, DEFAULT_REPLY_TO);

  // 4d. Second live run sends 0 and text output stays zero-PII
  const againRes = spawnSync(
    process.execPath,
    [CLI_SCRIPT, "send-pending", "--env-file", envFilePath],
    { encoding: "utf8" }
  );
  assert.equal(againRes.status, 0, againRes.stderr);
  assertNoPii(againRes, "second send-pending text");
  assert.match(againRes.stdout, /Sent:\s+0/);
  assert.match(againRes.stdout, /Already nudged:\s+2/);
});

test("5. daily-summary.js gracefully handles snapshots both without and with retention_nudges table", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ritual-rn-summary-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const snapshotDir = path.join(root, "snapshot-20261125T040000Z");
  fs.mkdirSync(snapshotDir, { recursive: true });

  const sha256File = p => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
  const writeManifest = () => {
    const files = ["bojin.db", "auth.sqlite"].map(name => {
      const full = path.join(snapshotDir, name);
      return { name, size: fs.statSync(full).size, sha256: sha256File(full) };
    });
    fs.writeFileSync(
      path.join(snapshotDir, "manifest.json"),
      JSON.stringify({ version: 1, created: "2026-11-25T04:00:00.000Z", files }, null, 2)
    );
  };

  const authDb = new DatabaseSync(path.join(snapshotDir, "auth.sqlite"));
  authDb.exec(`
    PRAGMA journal_mode = DELETE;
    CREATE TABLE user (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, emailVerified INTEGER NOT NULL DEFAULT 1, createdAt TEXT NOT NULL);
    INSERT INTO user (id, name, email, emailVerified, createdAt) VALUES ('u_1', 'A', 'a@gmail.com', 1, '2026-11-19T00:00:00.000Z');
  `);
  authDb.close();

  const bojinDb = new DatabaseSync(path.join(snapshotDir, "bojin.db"));
  bojinDb.exec(`
    PRAGMA journal_mode = DELETE;
    CREATE TABLE docs (path TEXT PRIMARY KEY, uid TEXT NOT NULL, parent TEXT NOT NULL, data TEXT NOT NULL, updated TEXT NOT NULL);
    CREATE TABLE blobs (id TEXT PRIMARY KEY, uid TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, created TEXT NOT NULL);
    CREATE TABLE ai_usage (uid TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(uid, day));
  `);
  bojinDb.close();
  writeManifest();

  // 5a. Snapshot WITHOUT retention_nudges table
  const withoutTable = collectDailySummary({
    snapshotDir,
    sinceMs: Date.parse("2026-11-18T00:00:00.000Z"),
    nowMs: Date.parse("2026-11-25T10:00:00.000Z"),
    noJournal: true,
    noSystemd: true
  });
  assert.equal(withoutTable.retentionNudges.snapshotAvailable, true);
  assert.equal(withoutTable.retentionNudges.tablePresent, false);
  assert.equal(withoutTable.retentionNudges.total, 0);
  const textWithout = formatSummaryText(withoutTable);
  assert.ok(!textWithout.includes("回访轻提醒"));

  // 5b. Snapshot WITH retention_nudges table
  const bojinDb2 = new DatabaseSync(path.join(snapshotDir, "bojin.db"));
  ensureRetentionNudgesTable(bojinDb2);
  bojinDb2.prepare(`
    INSERT INTO retention_nudges (user_id, email_sha256, lang, segment, status, created_at, updated_at, sent_at, error)
    VALUES
      ('u_1', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'zh', 'never_logged', 'sent', '2026-11-24T20:00:00.000Z', '2026-11-24T20:00:01.000Z', '2026-11-24T20:00:01.000Z', NULL),
      ('u_2', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'en', 'lapsed', 'sent', '2026-11-22T10:00:00.000Z', '2026-11-22T10:00:01.000Z', '2026-11-22T10:00:01.000Z', NULL),
      ('u_3', 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', 'zh', 'lapsed', 'failed', '2026-11-24T22:00:00.000Z', '2026-11-24T22:00:01.000Z', NULL, 'ECONNREFUSED'),
      ('u_4', 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd', 'zh', 'never_logged', 'uncertain', '2026-11-24T23:00:00.000Z', '2026-11-24T23:00:01.000Z', NULL, 'ETIMEDOUT')
  `).run();
  bojinDb2.close();
  writeManifest();

  const withTable = collectDailySummary({
    snapshotDir,
    sinceMs: Date.parse("2026-11-18T00:00:00.000Z"),
    nowMs: Date.parse("2026-11-25T10:00:00.000Z"),
    noJournal: true,
    noSystemd: true
  });
  assert.equal(withTable.retentionNudges.tablePresent, true);
  assert.equal(withTable.retentionNudges.total, 4);
  assert.equal(withTable.retentionNudges.byStatus.sent, 2);
  assert.equal(withTable.retentionNudges.byStatus.failed, 1);
  assert.equal(withTable.retentionNudges.byStatus.uncertain, 1);
  assert.equal(withTable.retentionNudges.sentBySegment.never_logged, 1);
  assert.equal(withTable.retentionNudges.sentBySegment.lapsed, 1);
  assert.equal(withTable.retentionNudges.last24hSent, 1);
  assert.equal(withTable.retentionNudges.trialToDateSent, 2);

  const textWith = formatSummaryText(withTable);
  assert.match(textWith, /回访轻提醒 \(Retention Nudges\): 累计已发 2 \(近24h 1; never_logged 1, lapsed 1; 失败 1, 待核查 1\)/);
  assert.ok(!textWith.includes("aaaaaaa"), "summary must never emit email hashes");
  assert.ok(!textWith.includes("u_1"), "summary must never emit raw user IDs");
});

test("6. P1 regression: enforce >=72h elapsed inactivity via docs.updated, block fresh backfills, reject inactiveDays<3, and disallow --now on live sends", async t => {
  const fx = createDatabases(t);

  // 6a. Exact Codex reproduction: check-in for Nov 22 saved at Nov 22 23:50 PST (Nov 23 07:50 UTC)
  //     At Nov 25 12:00 UTC only 52h 10m have elapsed (< 72h) -> MUST be ineligible!
  fx.addUser({ id: "u_pst", name: "PST User", email: "pst@gmail.com", createdAt: "2026-11-18T10:00:00.000Z" });
  fx.addDay("u_pst", "2026-11-22", { checkin: { weight: 71.0 } }, "2026-11-23T07:50:00.000Z");

  // 6b. Fresh backfill of an older calendar date (Nov 18) saved 5 minutes before Nov 25 12:00 UTC -> MUST be ineligible!
  fx.addUser({ id: "u_backfill", name: "Backfill", email: "backfill@gmail.com", createdAt: "2026-11-18T10:00:00.000Z" });
  fx.addDay("u_backfill", "2026-11-18", { meals: [{ id: "m1", text: "Beef rice" }] }, "2026-11-25T11:55:00.000Z");

  // 6c. Legacy doc with unparseable/empty docs.updated for Nov 22 -> conservative UTC-12 end-of-day (Nov 23 11:59:59.999Z)
  fx.addUser({ id: "u_legacy", name: "Legacy", email: "legacy@gmail.com", createdAt: "2026-11-18T10:00:00.000Z" });
  fx.addDay("u_legacy", "2026-11-22", { checkin: { weight: 70.0 } }, "");

  const at52h = evaluateRetentionCandidates({
    bojinDb: fx.bojinDb,
    authDb: fx.authDb,
    nowMs: Date.parse("2026-11-25T12:00:00.000Z")
  });
  assert.equal(at52h.eligible.length, 0, "none of the 3 users have >=72h elapsed at Nov 25 12:00 UTC");
  assert.equal(at52h.summary.skippedRecentlyActiveCount, 3);

  // At Nov 26 07:50 UTC (exact 72h after Nov 23 07:50 UTC): u_pst becomes eligible; u_backfill (19h55m) and u_legacy (67h50m) stay ineligible
  const at72hPst = evaluateRetentionCandidates({
    bojinDb: fx.bojinDb,
    authDb: fx.authDb,
    nowMs: Date.parse("2026-11-26T07:50:00.000Z")
  });
  assert.deepEqual(at72hPst.eligible.map(e => e.userId), ["u_pst"]);

  // At Nov 26 12:00 UTC (>72h after Nov 23 11:59:59.999Z): u_legacy also becomes eligible; u_backfill still <72h
  const at72hLegacy = evaluateRetentionCandidates({
    bojinDb: fx.bojinDb,
    authDb: fx.authDb,
    nowMs: Date.parse("2026-11-26T12:00:00.000Z")
  });
  assert.deepEqual(at72hLegacy.eligible.map(e => e.userId), ["u_legacy", "u_pst"]);

  // 6d. Enforce inactiveDays >= 3 unconditionally in lib & CLI
  for (const bad of [0, 1, 2, -1]) {
    assert.throws(
      () => evaluateRetentionCandidates({ bojinDb: fx.bojinDb, authDb: fx.authDb, inactiveDays: bad }),
      /--inactive-days must be an integer between 3 and 365/
    );
  }
  const cliBadDays = spawnSync(
    process.execPath,
    [CLI_SCRIPT, "send-pending", "--data-dir", fx.dir, "--inactive-days", "1", "--dry-run"],
    { encoding: "utf8" }
  );
  assert.notEqual(cliBadDays.status, 0);
  assert.match(cliBadDays.stderr, /--inactive-days must be an integer between 3 and 365/);

  // 6e. Disallow --now on live send-pending (without --dry-run), allow on --dry-run and status
  const cliLiveNow = spawnSync(
    process.execPath,
    [CLI_SCRIPT, "send-pending", "--data-dir", fx.dir, "--now", "2026-12-30T00:00:00.000Z"],
    { encoding: "utf8" }
  );
  assert.notEqual(cliLiveNow.status, 0);
  assert.match(cliLiveNow.stderr, /--now is only allowed with status or send-pending --dry-run/);
});

test("7. P1 regression: valid cardio-only sessions in 361-600 minute range count as logged activity", t => {
  const fx = createDatabases(t);
  const nowMs = Date.parse("2026-11-25T16:00:00.000Z");

  // 420-minute ride saved that morning -> active, MUST NOT be classified as never_logged or eligible
  fx.addUser({ id: "u_ride_today", name: "Rider1", email: "rider1@gmail.com", createdAt: "2026-11-18T10:00:00.000Z" });
  fx.addDay("u_ride_today", "2026-11-25", { cardio: [{ type: "bike", minutes: 420, intensity: "mod" }] }, "2026-11-25T08:00:00.000Z");

  // 600-minute walk saved 4 days ago -> recognized as valid activity -> eligible as 'lapsed' (NOT 'never_logged')
  fx.addUser({ id: "u_walk_600", name: "Walker", email: "walker@gmail.com", createdAt: "2026-11-18T10:00:00.000Z" });
  fx.addDay("u_walk_600", "2026-11-21", { cardio: [{ type: "incline_walk", minutes: "600", intensity: "low" }] }, "2026-11-21T10:00:00.000Z");

  // 601-minute invalid cardio -> still ignored (never_logged)
  fx.addUser({ id: "u_bad_601", name: "BadCardio", email: "badcardio@gmail.com", createdAt: "2026-11-18T10:00:00.000Z" });
  fx.addDay("u_bad_601", "2026-11-25", { cardio: [{ type: "bike", minutes: 601, intensity: "mod" }] }, "2026-11-25T08:00:00.000Z");

  const { summary, eligible } = evaluateRetentionCandidates({
    bojinDb: fx.bojinDb,
    authDb: fx.authDb,
    nowMs
  });

  assert.equal(summary.skippedRecentlyActiveCount, 1);
  assert.deepEqual(
    eligible.map(e => ({ userId: e.userId, segment: e.segment })),
    [
      { userId: "u_bad_601", segment: "never_logged" },
      { userId: "u_walk_600", segment: "lapsed" }
    ]
  );
});

test("8. P1 regression: claim-time re-verification skips later recipients who log activity, lose verification, or request deletion mid-batch", async t => {
  const fx = createDatabases(t);
  let clockMs = Date.parse("2026-11-25T16:00:00.000Z");

  fx.addUser({ id: "u_1", name: "First", email: "first@gmail.com", createdAt: "2026-11-19T00:00:00.000Z" });
  fx.addUser({ id: "u_2", name: "Second", email: "second@gmail.com", createdAt: "2026-11-19T01:00:00.000Z" });
  fx.addUser({ id: "u_3", name: "Third", email: "third@gmail.com", createdAt: "2026-11-19T02:00:00.000Z" });
  fx.addUser({ id: "u_4", name: "Fourth", email: "fourth@gmail.com", createdAt: "2026-11-19T03:00:00.000Z" });

  const emailed = [];
  const res = await sendPendingRetentionNudges({
    bojinDb: fx.bojinDb,
    authDb: fx.authDb,
    now: () => clockMs,
    mailer: {
      async sendRetentionNudgeEmail(msg) {
        emailed.push(msg.to);
        if (msg.to === "first@gmail.com") {
          clockMs += 5000;
          // While candidate #1's SMTP send is in flight:
          // (a) candidate #2 saves a fresh check-in
          fx.addDay("u_2", "2026-11-25", { checkin: { weight: 70.5 } }, new Date(clockMs).toISOString());
          // (b) candidate #3 becomes unverified in auth.sqlite
          fx.authDb.prepare("UPDATE user SET emailVerified = 0 WHERE id = ?").run("u_3");
          // (c) candidate #4 requests account deletion in bojin.db
          fx.markDeleted("u_4");
        }
      }
    }
  });

  assert.equal(res.ok, true);
  assert.deepEqual(emailed, ["first@gmail.com"]);
  assert.equal(res.sentCount, 1);
  assert.deepEqual(res.sentUserIds, ["u_1"]);
  assert.equal(res.skippedBecameIneligibleCount, 3);
  assert.deepEqual(res.skippedBecameIneligibleUserIds, ["u_2", "u_3", "u_4"]);

  const ledgerRows = fx.bojinDb.prepare("SELECT user_id, status FROM retention_nudges ORDER BY user_id").all();
  assert.deepEqual(
    ledgerRows.map(r => ({ user_id: r.user_id, status: r.status })),
    [{ user_id: "u_1", status: "sent" }]
  );
});

test("9. P2 regression: status (--snapshot and --data-dir) and send-pending --dry-run perform zero writes on chmod 0555 read-only directories", t => {
  const makeReadOnlyDir = (journalMode) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ritual-ro-${journalMode}-`));
    t.after(() => {
      try { fs.chmodSync(dir, 0o755); } catch {}
      try {
        for (const f of fs.readdirSync(dir)) {
          try { fs.chmodSync(path.join(dir, f), 0o644); } catch {}
        }
      } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const authDb = new DatabaseSync(path.join(dir, "auth.sqlite"));
    authDb.exec(`
      PRAGMA journal_mode = ${journalMode};
      CREATE TABLE user (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, emailVerified INTEGER NOT NULL DEFAULT 1, createdAt TEXT NOT NULL);
      INSERT INTO user (id, name, email, emailVerified, createdAt) VALUES ('u_ro_1', 'RO User', 'ro-user@gmail.com', 1, '2026-11-19T00:00:00.000Z');
    `);
    authDb.close();

    // Intentionally omit retention_nudges table to verify absent-table read-only handling without DDL
    const bojinDb = new DatabaseSync(path.join(dir, "bojin.db"));
    bojinDb.exec(`
      PRAGMA journal_mode = ${journalMode};
      CREATE TABLE docs (path TEXT PRIMARY KEY, uid TEXT NOT NULL, parent TEXT NOT NULL, data TEXT NOT NULL, updated TEXT NOT NULL);
    `);
    bojinDb.close();

    const sha256File = p => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
    if (journalMode === "DELETE") {
      const files = ["bojin.db", "auth.sqlite"].map(name => {
        const full = path.join(dir, name);
        return { name, size: fs.statSync(full).size, sha256: sha256File(full) };
      });
      fs.writeFileSync(
        path.join(dir, "manifest.json"),
        JSON.stringify({ version: 1, created: "2026-11-25T04:00:00.000Z", files }, null, 2)
      );
    }

    const beforeEntries = fs.readdirSync(dir).sort();
    for (const f of beforeEntries) fs.chmodSync(path.join(dir, f), 0o444);
    fs.chmodSync(dir, 0o555);
    return { dir, beforeEntries };
  };

  // 9a. DELETE-mode snapshot dir (0555 dir, 0444 files, manifest.json present, no retention_nudges table)
  const delFx = makeReadOnlyDir("DELETE");
  const snapStatus = spawnSync(
    process.execPath,
    [CLI_SCRIPT, "status", "--snapshot", delFx.dir, "--now", "2026-11-25T16:00:00.000Z", "--json"],
    { encoding: "utf8" }
  );
  assert.equal(snapStatus.status, 0, snapStatus.stderr);
  const snapJson = JSON.parse(snapStatus.stdout);
  assert.equal(snapJson.eligibleCount, 1);
  assert.equal(snapJson.ledgerTablePresent, false);
  assert.deepEqual(snapJson.eligibleUserIds, ["u_ro_1"]);
  assert.deepEqual(fs.readdirSync(delFx.dir).sort(), delFx.beforeEntries, "status --snapshot must create zero files");

  const dataStatus = spawnSync(
    process.execPath,
    [CLI_SCRIPT, "status", "--data-dir", delFx.dir, "--now", "2026-11-25T16:00:00.000Z", "--json"],
    { encoding: "utf8" }
  );
  assert.equal(dataStatus.status, 0, dataStatus.stderr);
  assert.equal(JSON.parse(dataStatus.stdout).eligibleCount, 1);
  assert.deepEqual(fs.readdirSync(delFx.dir).sort(), delFx.beforeEntries, "status --data-dir must create zero files");

  const dryRunRes = spawnSync(
    process.execPath,
    [CLI_SCRIPT, "send-pending", "--data-dir", delFx.dir, "--dry-run", "--now", "2026-11-25T16:00:00.000Z", "--json"],
    { encoding: "utf8" }
  );
  assert.equal(dryRunRes.status, 0, dryRunRes.stderr);
  const dryJson = JSON.parse(dryRunRes.stdout);
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.wouldSendCount, 1);
  assert.deepEqual(dryJson.wouldSendUserIds, ["u_ro_1"]);
  assert.deepEqual(fs.readdirSync(delFx.dir).sort(), delFx.beforeEntries, "send-pending --dry-run must create zero files");

  // 9b. WAL-header DBs in a 0555 read-only directory also succeed cleanly with zero writes
  const walFx = makeReadOnlyDir("WAL");
  const walStatus = spawnSync(
    process.execPath,
    [CLI_SCRIPT, "status", "--data-dir", walFx.dir, "--now", "2026-11-25T16:00:00.000Z", "--json"],
    { encoding: "utf8" }
  );
  assert.equal(walStatus.status, 0, walStatus.stderr);
  assert.equal(JSON.parse(walStatus.stdout).eligibleCount, 1);
  assert.deepEqual(fs.readdirSync(walFx.dir).sort(), walFx.beforeEntries, "WAL read-only status must create zero files");
});

test("10. Round 2 P2 regression: status and --dry-run create zero -wal/-shm/.access sidecars in writable 0755 WAL dirs and read uncheckpointed WAL frames", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ritual-wal-writable-"));
  fs.chmodSync(dir, 0o755);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const authPath = path.join(dir, "auth.sqlite");
  const bojinPath = path.join(dir, "bojin.db");

  const authDb = new DatabaseSync(authPath);
  authDb.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE user (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, emailVerified INTEGER NOT NULL DEFAULT 1, createdAt TEXT NOT NULL);
    INSERT INTO user (id, name, email, emailVerified, createdAt) VALUES ('u_wal_1', 'WAL User', 'wal-user@gmail.com', 1, '2026-11-19T00:00:00.000Z');
    PRAGMA wal_checkpoint(TRUNCATE);
  `);
  authDb.close();

  const bojinDb = new DatabaseSync(bojinPath);
  bojinDb.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE docs (path TEXT PRIMARY KEY, uid TEXT NOT NULL, parent TEXT NOT NULL, data TEXT NOT NULL, updated TEXT NOT NULL);
    PRAGMA wal_checkpoint(TRUNCATE);
  `);
  bojinDb.close();

  const beforeFiles = fs.readdirSync(dir).sort();
  assert.deepEqual(beforeFiles, ["auth.sqlite", "bojin.db"], "fixture starts checkpointed with zero sidecars");

  // 10a. status --json on writable 0755 WAL dir leaves zero sidecars
  const stRes = spawnSync(
    process.execPath,
    [CLI_SCRIPT, "status", "--data-dir", dir, "--now", "2026-11-25T16:00:00.000Z", "--json"],
    { encoding: "utf8" }
  );
  assert.equal(stRes.status, 0, stRes.stderr);
  assert.equal(JSON.parse(stRes.stdout).eligibleCount, 1);
  assert.deepEqual(fs.readdirSync(dir).sort(), beforeFiles, "status on writable WAL dir must create zero -wal/-shm/.access files");

  // 10b. send-pending --dry-run --json on writable 0755 WAL dir leaves zero sidecars
  const dryRes = spawnSync(
    process.execPath,
    [CLI_SCRIPT, "send-pending", "--data-dir", dir, "--dry-run", "--now", "2026-11-25T16:00:00.000Z", "--json"],
    { encoding: "utf8" }
  );
  assert.equal(dryRes.status, 0, dryRes.stderr);
  assert.equal(JSON.parse(dryRes.stdout).wouldSendCount, 1);
  assert.deepEqual(fs.readdirSync(dir).sort(), beforeFiles, "send-pending --dry-run on writable WAL dir must create zero -wal/-shm/.access files");

  // 10c. Uncheckpointed WAL frame is visible to staged status --json without mutating source dir
  const liveWriter = new DatabaseSync(bojinPath);
  t.after(() => { try { liveWriter.close(); } catch {} });
  liveWriter.exec("PRAGMA wal_autocheckpoint = 0;");
  liveWriter.prepare(
    "INSERT INTO docs (path, uid, parent, data, updated) VALUES (?, ?, ?, ?, ?)"
  ).run(
    "data/users/u_wal_1/app/days/2026-11-25",
    "u_wal_1",
    "data/users/u_wal_1/app/days",
    JSON.stringify({ checkin: { weight: 71.0 } }),
    "2026-11-25T15:00:00.000Z"
  );
  assert.equal(fs.existsSync(`${bojinPath}-wal`), true, "uncheckpointed check-in should live in bojin.db-wal");

  const walStRes = spawnSync(
    process.execPath,
    [CLI_SCRIPT, "status", "--data-dir", dir, "--now", "2026-11-25T16:00:00.000Z", "--json"],
    { encoding: "utf8" }
  );
  assert.equal(walStRes.status, 0, walStRes.stderr);
  const walStJson = JSON.parse(walStRes.stdout);
  assert.equal(walStJson.eligibleCount, 0, "uncheckpointed WAL check-in must be visible to status");
  assert.equal(walStJson.skippedRecentlyActiveCount, 1);
  assert.equal(fs.existsSync(path.join(dir, ".access")), false, "status must still create no .access");
});

test("11. Round 2 P1 regression: live send-pending opens auth.sqlite directly (fails closed without copy/immutable fallback and sees live WAL commits mid-batch)", async t => {
  // 11a. Fail-closed: openLiveAuthSqlite MUST throw on a WAL DB in a 0555 directory (never falling back to copy/immutable)
  const roDir = fs.mkdtempSync(path.join(os.tmpdir(), "ritual-live-failclosed-"));
  t.after(() => {
    try { fs.chmodSync(roDir, 0o755); } catch {}
    try {
      for (const f of fs.readdirSync(roDir)) {
        try { fs.chmodSync(path.join(roDir, f), 0o644); } catch {}
      }
    } catch {}
    fs.rmSync(roDir, { recursive: true, force: true });
  });
  const roAuthPath = path.join(roDir, "auth.sqlite");
  const initAuth = new DatabaseSync(roAuthPath);
  initAuth.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE user (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, emailVerified INTEGER NOT NULL DEFAULT 1, createdAt TEXT NOT NULL);
    INSERT INTO user (id, name, email, emailVerified, createdAt) VALUES ('u_fc', 'FC', 'fc@gmail.com', 1, '2026-11-19T00:00:00.000Z');
  `);
  initAuth.close();
  fs.chmodSync(roAuthPath, 0o444);
  fs.chmodSync(roDir, 0o555);

  assert.throws(
    () => openLiveAuthSqlite(roAuthPath),
    /readonly|unable to open|permission|access/i,
    "openLiveAuthSqlite must fail closed without falling back to copy or immutable URI"
  );

  // 11b. Live WAL visibility across external writer connection during a multi-recipient batch
  const liveDir = fs.mkdtempSync(path.join(os.tmpdir(), "ritual-live-wal-"));
  t.after(() => fs.rmSync(liveDir, { recursive: true, force: true }));
  const liveAuthPath = path.join(liveDir, "auth.sqlite");
  const liveBojinPath = path.join(liveDir, "bojin.db");

  const externalAuthWriter = new DatabaseSync(liveAuthPath);
  t.after(() => { try { externalAuthWriter.close(); } catch {} });
  externalAuthWriter.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE user (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, emailVerified INTEGER NOT NULL DEFAULT 1, createdAt TEXT NOT NULL);
    INSERT INTO user (id, name, email, emailVerified, createdAt) VALUES
      ('u_live_1', 'Live1', 'live1@gmail.com', 1, '2026-11-19T00:00:00.000Z'),
      ('u_live_2', 'Live2', 'live2@gmail.com', 1, '2026-11-19T01:00:00.000Z');
  `);

  const liveBojinDb = new DatabaseSync(liveBojinPath);
  t.after(() => { try { liveBojinDb.close(); } catch {} });
  liveBojinDb.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE docs (path TEXT PRIMARY KEY, uid TEXT NOT NULL, parent TEXT NOT NULL, data TEXT NOT NULL, updated TEXT NOT NULL);
  `);

  const liveAuthReader = openLiveAuthSqlite(liveAuthPath);
  t.after(() => { try { liveAuthReader.close(); } catch {} });

  const emailed = [];
  const res = await sendPendingRetentionNudges({
    bojinDb: liveBojinDb,
    authDb: liveAuthReader,
    now: () => Date.parse("2026-11-25T16:00:00.000Z"),
    mailer: {
      async sendRetentionNudgeEmail(msg) {
        emailed.push(msg.to);
        if (msg.to === "live1@gmail.com") {
          // Concurrent external SQLite connection un-verifies u_live_2 while u_live_1 is sending
          externalAuthWriter.prepare("UPDATE user SET emailVerified = 0 WHERE id = ?").run("u_live_2");
        }
      }
    }
  });

  assert.equal(res.ok, true);
  assert.deepEqual(emailed, ["live1@gmail.com"]);
  assert.equal(res.sentCount, 1);
  assert.deepEqual(res.sentUserIds, ["u_live_1"]);
  assert.equal(res.skippedBecameIneligibleCount, 1);
  assert.deepEqual(res.skippedBecameIneligibleUserIds, ["u_live_2"]);
  const rows = liveBojinDb.prepare("SELECT user_id, status FROM retention_nudges ORDER BY user_id").all();
  assert.deepEqual(rows.map(r => ({ user_id: r.user_id, status: r.status })), [{ user_id: "u_live_1", status: "sent" }]);
});

test("12. Round 3 P2 regression: concurrent wal_checkpoint(TRUNCATE) between main and WAL copy is detected, retried, and never resurrects revoked verification", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ritual-ckpt-race-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const authPath = path.join(dir, "auth.sqlite");
  const bojinPath = path.join(dir, "bojin.db");

  const authWriter = new DatabaseSync(authPath);
  t.after(() => { try { authWriter.close(); } catch {} });
  authWriter.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE user (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, emailVerified INTEGER NOT NULL DEFAULT 1, createdAt TEXT NOT NULL);
    INSERT INTO user (id, name, email, emailVerified, createdAt) VALUES ('u_ckpt', 'Revoked User', 'revoked@gmail.com', 1, '2026-11-19T00:00:00.000Z');
    PRAGMA wal_checkpoint(TRUNCATE);
    PRAGMA wal_autocheckpoint = 0;
  `);
  // Commit emailVerified=0 into auth.sqlite-wal while main auth.sqlite still holds emailVerified=1
  authWriter.prepare("UPDATE user SET emailVerified = 0 WHERE id = ?").run("u_ckpt");
  assert.equal(fs.existsSync(`${authPath}-wal`), true);

  const bojinWriter = new DatabaseSync(bojinPath);
  t.after(() => { try { bojinWriter.close(); } catch {} });
  bojinWriter.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE docs (path TEXT PRIMARY KEY, uid TEXT NOT NULL, parent TEXT NOT NULL, data TEXT NOT NULL, updated TEXT NOT NULL);
    PRAGMA wal_checkpoint(TRUNCATE);
  `);

  const tempDirs = [];
  t.after(() => {
    for (const d of tempDirs) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
    }
  });

  let checkpointTriggered = false;
  const staged = openConsistentStagedReadOnlyPair({
    authDbPath: authPath,
    bojinDbPath: bojinPath,
    tempDirs,
    onAfterMainCopy({ attempt, dbPath }) {
      if (attempt === 1 && dbPath === authPath && !checkpointTriggered) {
        checkpointTriggered = true;
        // Exact Codex race: truncate WAL into main file right between main copy and WAL copy!
        authWriter.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      }
    }
  });
  t.after(() => {
    try { staged.authDb?.close(); } catch {}
    try { staged.bojinDb?.close(); } catch {}
  });

  assert.equal(checkpointTriggered, true, "test must have triggered mid-copy wal_checkpoint(TRUNCATE)");
  assert.equal(staged.attempt, 2, "staging must detect the torn checkpoint on attempt 1 and succeed on attempt 2");

  const status = getRetentionNudgeStatus({
    bojinDb: staged.bojinDb,
    authDb: staged.authDb,
    nowMs: Date.parse("2026-11-25T16:00:00.000Z")
  });
  assert.equal(status.eligibleCount, 0, "revoked verification must never be resurrected by a torn WAL checkpoint");
  assert.equal(status.skippedNoVerifiedEmailCount, 1);
  assert.equal(fs.existsSync(path.join(dir, ".access")), false, "reporting path must never create .access");
});

test("13. Round 3 P2 regression: persistent concurrent mutations across all maxAttempts fail closed and leak zero temp directories", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ritual-ckpt-failclosed-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const authPath = path.join(dir, "auth.sqlite");
  const bojinPath = path.join(dir, "bojin.db");

  const authWriter = new DatabaseSync(authPath);
  t.after(() => { try { authWriter.close(); } catch {} });
  authWriter.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE user (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, emailVerified INTEGER NOT NULL DEFAULT 1, createdAt TEXT NOT NULL);
    INSERT INTO user (id, name, email, emailVerified, createdAt) VALUES ('u_busy', 'Busy', 'busy@gmail.com', 1, '2026-11-19T00:00:00.000Z');
  `);

  const bojinWriter = new DatabaseSync(bojinPath);
  t.after(() => { try { bojinWriter.close(); } catch {} });
  bojinWriter.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE docs (path TEXT PRIMARY KEY, uid TEXT NOT NULL, parent TEXT NOT NULL, data TEXT NOT NULL, updated TEXT NOT NULL);
  `);

  const listRoTmpDirs = () => new Set(fs.readdirSync(os.tmpdir()).filter(n => n.startsWith("bojin-ro-")));
  const beforeTmp = listRoTmpDirs();
  const tempDirs = [];
  let mutationCount = 0;

  assert.throws(
    () => openConsistentStagedReadOnlyPair({
      authDbPath: authPath,
      bojinDbPath: bojinPath,
      tempDirs,
      maxAttempts: 3,
      onAfterMainCopy({ dbPath }) {
        if (dbPath === authPath) {
          mutationCount++;
          authWriter.prepare("UPDATE user SET name = ? WHERE id = ?").run(`Busy-${mutationCount}`, "u_busy");
          authWriter.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        }
      }
    }),
    /Concurrent database modification detected while staging read-only snapshot/
  );

  assert.equal(mutationCount, 3, "should attempt exactly maxAttempts times before failing closed");
  assert.equal(tempDirs.length, 0, "failed staging must not register leaked temp dirs");
  const afterTmp = listRoTmpDirs();
  for (const name of afterTmp) {
    assert.ok(beforeTmp.has(name), `failed staging leaked temp directory: ${name}`);
  }

  // Also verify single-DB openStagedReadOnlySqlite fails closed cleanly with zero leaked temp dirs
  let singleMutations = 0;
  assert.throws(
    () => openStagedReadOnlySqlite(authPath, tempDirs, {
      maxAttempts: 2,
      onAfterMainCopy() {
        singleMutations++;
        authWriter.prepare("UPDATE user SET name = ? WHERE id = ?").run(`Single-${singleMutations}`, "u_busy");
        authWriter.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      }
    }),
    /Concurrent database modification detected while staging read-only snapshot/
  );
  assert.equal(singleMutations, 2);
  assert.equal(tempDirs.length, 0);
  const afterSingleTmp = listRoTmpDirs();
  for (const name of afterSingleTmp) {
    assert.ok(beforeTmp.has(name), `failed single staging leaked temp directory: ${name}`);
  }
});
