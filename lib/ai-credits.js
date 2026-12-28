"use strict";
const crypto = require("node:crypto");
const { normalizeEmail } = require("./invitations");
const { normalizePhone, isSyntheticPhoneEmail, isSyntheticAccountEmail } = require("./phone");
const { getNeutralUpgradeOptions } = require("./stripe-billing");

const WELCOME_FREE_CREDITS = 100;
const DEFAULT_FREE_DAILY_CAP = 12;
const WELCOME_GRANT_KIND = "welcome_100";
const VALID_CREDIT_REASONS = new Set([
  "ai_call",
  "ai_meal",
  "ai_swap",
  "ai_import_routine",
  "ai_coach_review",
]);

function failure(status, code, message, extra) {
  return Object.assign(new Error(message), { status, code, ...(extra ? { extra } : {}) });
}

function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function hasDeletionTombstone(db, uid) {
  if (typeof uid !== "string" || !uid) return true;
  if (!hasTable(db, "deletion_jobs")) return false;
  return !!db.prepare("SELECT 1 FROM deletion_jobs WHERE uid = ?").get(uid);
}

function hashIdentityClaim(grantKind, identityKind, normalizedValue) {
  return crypto
    .createHash("sha256")
    .update(`lean-ritual:credit-claim:v1:${grantKind}:${identityKind}:${normalizedValue}`)
    .digest("hex");
}

function normalizeCreditReason(reason) {
  return typeof reason === "string" && VALID_CREDIT_REASONS.has(reason) ? reason : "ai_call";
}

function canonicalEmailForCreditClaim(rawEmail) {
  const norm = normalizeEmail(rawEmail);
  if (!norm) return "";
  const at = norm.lastIndexOf("@");
  if (at <= 0 || at === norm.length - 1) return norm;
  let local = norm.slice(0, at);
  let domain = norm.slice(at + 1);
  if (domain === "gmail.com" || domain === "googlemail.com") {
    domain = "gmail.com";
    const plus = local.indexOf("+");
    if (plus >= 0) local = local.slice(0, plus);
    local = local.replace(/\./g, "");
  }
  return local ? `${local}@${domain}` : norm;
}

function getVerifiedIdentityKeys(user) {
  if (!user || typeof user !== "object" || user.isShadow === true) return [];
  const out = [];
  const seen = new Set();
  const add = (kind, rawVal) => {
    if (!rawVal) return;
    const key = `${kind}:${rawVal}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      kind,
      value: rawVal,
      hash: hashIdentityClaim(WELCOME_GRANT_KIND, kind, rawVal),
    });
  };

  const rawEmail = typeof user.email === "string" ? normalizeEmail(user.email) : "";
  if (rawEmail && !isSyntheticAccountEmail(rawEmail) && user.emailVerified === true) {
    add("email", canonicalEmailForCreditClaim(rawEmail));
  }

  const googleSub = typeof user.googleSub === "string" ? user.googleSub.trim() : "";
  if (googleSub) {
    add("google", googleSub);
    const googleEmail = typeof user.googleEmail === "string" ? normalizeEmail(user.googleEmail) : "";
    if (googleEmail && !isSyntheticAccountEmail(googleEmail)) {
      add("email", canonicalEmailForCreditClaim(googleEmail));
    }
  }

  const rawPhone = typeof user.phoneNumber === "string" ? normalizePhone(user.phoneNumber) : null;
  if (rawPhone && user.phoneNumberVerified === true) {
    add("phone", rawPhone);
  }

  return out;
}

function isUserVerifiedForCredits(user) {
  return Boolean(user && user.isShadow !== true && getVerifiedIdentityKeys(user).length > 0);
}

function creditMessage(code, lang, freeDailyCap = DEFAULT_FREE_DAILY_CAP) {
  const isEn = lang === "en";
  if (code === "shadow_account_no_credits") {
    return isEn
      ? "This account needs a verified sign-in before using server-paid AI credits. Manual tracking stays free forever."
      : "当前账号需先完成身份验证才能使用免费 AI 额度，手动训练与饮食记录永久免费。";
  }
  if (code === "credits_verification_required") {
    return isEn
      ? "Verify your email or link Google in Me to unlock 100 non-expiring free AI credits. Manual logging stays free forever."
      : "验证邮箱或绑定 Google 后即可免费领取 100 次永久有效 AI 额度；手动训练、饮食与体重记录永久免费。";
  }
  if (code === "free_credit_daily_cap") {
    return isEn
      ? `Free AI credits pace at ${freeDailyCap} calls/day and reset tomorrow (UTC). Any credit top-up ($1+) or Pro removes the daily cap; manual tracking stays free forever.`
      : `免费 AI 额度每天最多使用 ${freeDailyCap} 次，明天（UTC）自动恢复；任意充值（$1 起）或升级 Pro 可立即解除每日限速，手动记录永久免费。`;
  }
  if (code === "insufficient_credits") {
    return isEn
      ? "Your free AI credits are used up. You can add never-expiring credits ($1 / $4.90) or upgrade to Pro; manual workout, macro, and 7-day weight tracking stay free forever."
      : "你的 AI 额度已用完。可按需充值永久有效额度（$1 / $4.90）或升级 Pro；手动训练、饮食和 7 日均线体重记录永久免费。";
  }
  return isEn
    ? "AI credits are currently unavailable. You can still log manually."
    : "当前暂无法使用 AI 额度，你仍可手动记录。";
}

function hasColumn(db, table, col) {
  if (!hasTable(db, table)) return false;
  return db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col);
}

function ensureAiCreditsSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_credits (
      uid TEXT PRIMARY KEY,
      free_credits INTEGER NOT NULL DEFAULT 0 CHECK (free_credits >= 0),
      paid_credits INTEGER NOT NULL DEFAULT 0 CHECK (paid_credits >= 0),
      has_paid INTEGER NOT NULL DEFAULT 0 CHECK (has_paid IN (0, 1)),
      pro_tier TEXT NOT NULL DEFAULT 'free',
      pro_expires_at INTEGER,
      welcome_granted_at TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS credit_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uid TEXT NOT NULL,
      delta_free INTEGER NOT NULL DEFAULT 0,
      delta_paid INTEGER NOT NULL DEFAULT 0,
      balance_free INTEGER NOT NULL,
      balance_paid INTEGER NOT NULL,
      reason TEXT NOT NULL,
      ref_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS credit_ledger_uid_idx ON credit_ledger(uid, id);
    CREATE TABLE IF NOT EXISTS credit_grant_claims (
      claim_hash TEXT PRIMARY KEY,
      grant_kind TEXT NOT NULL,
      identity_kind TEXT NOT NULL,
      claimed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ai_free_daily_usage (
      uid TEXT NOT NULL,
      day TEXT NOT NULL,
      n INTEGER NOT NULL DEFAULT 0 CHECK (n >= 0),
      PRIMARY KEY (uid, day)
    );
  `);
  if (!hasColumn(db, "user_credits", "has_paid")) {
    db.exec("ALTER TABLE user_credits ADD COLUMN has_paid INTEGER NOT NULL DEFAULT 0 CHECK (has_paid IN (0, 1));");
  }
  if (!hasColumn(db, "user_credits", "stripe_customer_id")) {
    db.exec("ALTER TABLE user_credits ADD COLUMN stripe_customer_id TEXT;");
  }
  if (!hasColumn(db, "user_credits", "pro_plan")) {
    db.exec("ALTER TABLE user_credits ADD COLUMN pro_plan TEXT;");
  }
  if (!hasColumn(db, "user_credits", "pro_status")) {
    db.exec("ALTER TABLE user_credits ADD COLUMN pro_status TEXT;");
  }
  if (!hasColumn(db, "user_credits", "stripe_subscription_id")) {
    db.exec("ALTER TABLE user_credits ADD COLUMN stripe_subscription_id TEXT;");
  }
}

function createAiCredits(db, options = {}) {
  const freeDailyCap = Number.isSafeInteger(options.freeDailyCap) && options.freeDailyCap >= 1
    ? options.freeDailyCap
    : DEFAULT_FREE_DAILY_CAP;
  const welcomeCredits = Number.isSafeInteger(options.welcomeCredits) && options.welcomeCredits >= 0
    ? options.welcomeCredits
    : WELCOME_FREE_CREDITS;
  const nowFn = typeof options.now === "function" ? options.now : Date.now;

  ensureAiCreditsSchema(db);

  function getRow(uid) {
    return db.prepare(
      "SELECT uid, free_credits, paid_credits, has_paid, pro_tier, pro_expires_at, welcome_granted_at, updated_at, stripe_customer_id, pro_plan, pro_status, stripe_subscription_id FROM user_credits WHERE uid = ?"
    ).get(uid) || null;
  }

  function hasAnyClaim(identities) {
    for (const id of identities) {
      const hit = db.prepare(
        "SELECT 1 FROM credit_grant_claims WHERE claim_hash = ? AND grant_kind = ?"
      ).get(id.hash, WELCOME_GRANT_KIND);
      if (hit) return true;
    }
    return false;
  }

  function recordClaimsInTx(identities, isoNow) {
    const stmt = db.prepare(
      "INSERT OR IGNORE INTO credit_grant_claims (claim_hash, grant_kind, identity_kind, claimed_at) VALUES (?, ?, ?, ?)"
    );
    for (const id of identities) {
      stmt.run(id.hash, WELCOME_GRANT_KIND, id.kind, isoNow);
    }
  }

  function ensureWelcomeCredits(user) {
    if (!user || typeof user.id !== "string" || !user.id) {
      return { granted: false, reason: "invalid_user" };
    }
    if (user.isShadow === true) {
      return { granted: false, reason: "shadow_account" };
    }
    const identities = getVerifiedIdentityKeys(user);
    if (!identities.length) {
      return { granted: false, reason: "unverified" };
    }
    const atMs = nowFn();
    const isoNow = new Date(atMs).toISOString();

    db.exec("BEGIN IMMEDIATE");
    try {
      if (hasDeletionTombstone(db, user.id)) {
        db.exec("COMMIT");
        return { granted: false, reason: "account_deleting" };
      }
      const existing = getRow(user.id);
      if (existing && existing.welcome_granted_at) {
        // Record any newly linked verified identities so later re-registration cannot farm welcome credits.
        recordClaimsInTx(identities, isoNow);
        db.exec("COMMIT");
        return { granted: false, reason: "already_granted" };
      }
      if (hasAnyClaim(identities)) {
        // An identity already claimed welcome_100 previously (e.g. deleted + re-registered account).
        if (!existing) {
          db.prepare(
            "INSERT INTO user_credits (uid, free_credits, paid_credits, pro_tier, pro_expires_at, welcome_granted_at, updated_at) VALUES (?, 0, 0, 'free', NULL, NULL, ?)"
          ).run(user.id, isoNow);
        }
        recordClaimsInTx(identities, isoNow);
        db.exec("COMMIT");
        return { granted: false, reason: "already_claimed" };
      }

      recordClaimsInTx(identities, isoNow);
      if (existing) {
        db.prepare(
          "UPDATE user_credits SET free_credits = free_credits + ?, welcome_granted_at = ?, updated_at = ? WHERE uid = ?"
        ).run(welcomeCredits, isoNow, isoNow, user.id);
      } else {
        db.prepare(
          "INSERT INTO user_credits (uid, free_credits, paid_credits, pro_tier, pro_expires_at, welcome_granted_at, updated_at) VALUES (?, ?, 0, 'free', NULL, ?, ?)"
        ).run(user.id, welcomeCredits, isoNow, isoNow);
      }
      const next = getRow(user.id);
      db.prepare(
        "INSERT INTO credit_ledger (uid, delta_free, delta_paid, balance_free, balance_paid, reason, ref_id, created_at) VALUES (?, ?, 0, ?, ?, ?, NULL, ?)"
      ).run(user.id, welcomeCredits, next.free_credits, next.paid_credits, WELCOME_GRANT_KIND, isoNow);
      db.exec("COMMIT");
      return { granted: true, amount: welcomeCredits };
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
  }

  function getStatus(user) {
    const isShadow = Boolean(user?.isShadow === true);
    const verified = isUserVerifiedForCredits(user);
    if (verified && !isShadow) {
      ensureWelcomeCredits(user);
    }
    const atMs = nowFn();
    const day = new Date(atMs).toISOString().slice(0, 10);
    const row = user?.id ? getRow(user.id) : null;
    const freeCredits = row ? row.free_credits : 0;
    const paidCredits = row ? row.paid_credits : 0;
    const proTier = row ? row.pro_tier : "free";
    const proActive = proTier === "pro" && Number(row?.pro_expires_at || 0) > atMs;
    const hasPaid = Boolean(proActive || row?.has_paid === 1 || paidCredits > 0);
    const freeUsedToday = user?.id
      ? (db.prepare("SELECT n FROM ai_free_daily_usage WHERE uid = ? AND day = ?").get(user.id, day)?.n || 0)
      : 0;
    const freeRemainingToday = hasPaid ? null : Math.max(0, freeDailyCap - freeUsedToday);
    const totalCredits = freeCredits + paidCredits;
    const welcomeGranted = Boolean(row?.welcome_granted_at);
    const identities = getVerifiedIdentityKeys(user);
    const welcomeAlreadyClaimedByIdentity = !welcomeGranted && identities.length > 0 && hasAnyClaim(identities);

    let blockReason = null;
    if (isShadow) blockReason = "shadow_account_no_credits";
    else if (!proActive) {
      if (hasPaid) {
        blockReason = (freeCredits > 0 || paidCredits > 0) ? null : "insufficient_credits";
      } else if (freeCredits > 0 && freeUsedToday < freeDailyCap) {
        blockReason = null;
      } else if (freeCredits > 0 && freeUsedToday >= freeDailyCap) {
        blockReason = "free_credit_daily_cap";
      } else if (!verified) {
        blockReason = "credits_verification_required";
      } else {
        blockReason = "insufficient_credits";
      }
    }

    const hasBillingPortal = Boolean(
      row?.stripe_customer_id ||
      (user?.id && hasTable(db, "stripe_customers") && db.prepare("SELECT 1 FROM stripe_customers WHERE uid = ?").get(user.id))
    );

    return {
      freeCredits,
      paidCredits,
      totalCredits,
      hasPaid,
      proActive,
      proTier,
      proPlan: row?.pro_plan || null,
      proStatus: row?.pro_status || null,
      proExpiresAt: proActive && Number(row?.pro_expires_at || 0) > 0 ? new Date(Number(row.pro_expires_at)).toISOString() : null,
      hasBillingPortal,
      freeDailyCap: hasPaid ? null : freeDailyCap,
      freeUsedToday,
      freeRemainingToday,
      verified,
      isShadow,
      welcomeGranted,
      welcomeAlreadyClaimedByIdentity,
      canUseAi: blockReason === null,
      blockReason,
    };
  }

  function reserveCredit(user, { reason = "ai_call", refId = null, lang = "zh" } = {}) {
    if (!user || typeof user.id !== "string" || !user.id) {
      throw failure(401, "session_expired", lang === "en" ? "Please sign in first." : "请先登录");
    }
    if (user.isShadow === true) {
      throw failure(403, "shadow_account_no_credits", creditMessage("shadow_account_no_credits", lang, freeDailyCap));
    }
    const verified = isUserVerifiedForCredits(user);
    if (verified) {
      ensureWelcomeCredits(user);
    }

    const safeReason = normalizeCreditReason(reason);
    const safeRefId = typeof refId === "string" && refId.trim() ? refId.trim().slice(0, 64) : crypto.randomBytes(8).toString("hex");
    const atMs = nowFn();
    const isoNow = new Date(atMs).toISOString();
    const day = isoNow.slice(0, 10);

    db.exec("BEGIN IMMEDIATE");
    try {
      if (hasDeletionTombstone(db, user.id)) {
        throw failure(423, "account_deleting", "账号删除处理中，不能再写入或读取记录");
      }
      const row = getRow(user.id);
      const freeCredits = row ? row.free_credits : 0;
      const paidCredits = row ? row.paid_credits : 0;
      const proActive = row?.pro_tier === "pro" && Number(row?.pro_expires_at || 0) > atMs;
      const isPaidCustomer = Boolean(proActive || row?.has_paid === 1 || paidCredits > 0);

      if (proActive) {
        db.exec("COMMIT");
        return { kind: "pro", uid: user.id, day, refId: safeRefId, reason: safeReason, isPaidCustomer: true, countedDaily: false, refunded: false };
      }

      const freeUsedToday = db.prepare(
        "SELECT n FROM ai_free_daily_usage WHERE uid = ? AND day = ?"
      ).get(user.id, day)?.n || 0;

      // Paying customers (has_paid=1, paid_credits>0, or active Pro) are completely exempt from the 12/day free pacing cap,
      // even when consuming leftover initial free bonus credits.
      if (freeCredits > 0 && (isPaidCustomer || freeUsedToday < freeDailyCap)) {
        const upd = db.prepare(
          "UPDATE user_credits SET free_credits = free_credits - 1, updated_at = ? WHERE uid = ? AND free_credits > 0"
        ).run(isoNow, user.id);
        if (upd.changes !== 1) {
          throw failure(402, "insufficient_credits", creditMessage("insufficient_credits", lang, freeDailyCap), { upgrade_options: getNeutralUpgradeOptions() });
        }
        let countedDaily = false;
        if (!isPaidCustomer) {
          db.prepare(
            "INSERT INTO ai_free_daily_usage (uid, day, n) VALUES (?, ?, 1) ON CONFLICT(uid, day) DO UPDATE SET n = n + 1"
          ).run(user.id, day);
          countedDaily = true;
        }
        const next = getRow(user.id);
        db.prepare(
          "INSERT INTO credit_ledger (uid, delta_free, delta_paid, balance_free, balance_paid, reason, ref_id, created_at) VALUES (?, -1, 0, ?, ?, ?, ?, ?)"
        ).run(user.id, next.free_credits, next.paid_credits, safeReason, safeRefId, isoNow);
        db.exec("COMMIT");
        return { kind: "free", uid: user.id, day, refId: safeRefId, reason: safeReason, isPaidCustomer, countedDaily, refunded: false };
      }

      if (paidCredits > 0) {
        const upd = db.prepare(
          "UPDATE user_credits SET paid_credits = paid_credits - 1, updated_at = ? WHERE uid = ? AND paid_credits > 0"
        ).run(isoNow, user.id);
        if (upd.changes !== 1) {
          throw failure(402, "insufficient_credits", creditMessage("insufficient_credits", lang, freeDailyCap), { upgrade_options: getNeutralUpgradeOptions() });
        }
        const next = getRow(user.id);
        db.prepare(
          "INSERT INTO credit_ledger (uid, delta_free, delta_paid, balance_free, balance_paid, reason, ref_id, created_at) VALUES (?, 0, -1, ?, ?, ?, ?, ?)"
        ).run(user.id, next.free_credits, next.paid_credits, safeReason, safeRefId, isoNow);
        db.exec("COMMIT");
        return { kind: "paid", uid: user.id, day, refId: safeRefId, reason: safeReason, isPaidCustomer: true, countedDaily: false, refunded: false };
      }

      if (!isPaidCustomer && freeCredits > 0 && freeUsedToday >= freeDailyCap) {
        throw failure(429, "free_credit_daily_cap", creditMessage("free_credit_daily_cap", lang, freeDailyCap), { upgrade_options: getNeutralUpgradeOptions() });
      }

      if (!verified) {
        throw failure(403, "credits_verification_required", creditMessage("credits_verification_required", lang, freeDailyCap));
      }

      throw failure(402, "insufficient_credits", creditMessage("insufficient_credits", lang, freeDailyCap), { upgrade_options: getNeutralUpgradeOptions() });
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
  }

  function refundCredit(reservation, refundReason = "refund_upstream_error") {
    if (!reservation || reservation.refunded || reservation.kind === "pro") return false;
    reservation.refunded = true;
    const atMs = nowFn();
    const isoNow = new Date(atMs).toISOString();
    const safeRefundReason = typeof refundReason === "string" && /^[a-z0-9_]{1,48}$/.test(refundReason)
      ? refundReason
      : "refund_upstream_error";

    db.exec("BEGIN IMMEDIATE");
    try {
      if (hasDeletionTombstone(db, reservation.uid)) {
        db.exec("COMMIT");
        return false;
      }
      const existing = getRow(reservation.uid);
      if (!existing) {
        db.exec("COMMIT");
        return false;
      }
      if (reservation.kind === "free") {
        db.prepare(
          "UPDATE user_credits SET free_credits = free_credits + 1, updated_at = ? WHERE uid = ?"
        ).run(isoNow, reservation.uid);
        if (reservation.countedDaily !== false) {
          db.prepare(
            "UPDATE ai_free_daily_usage SET n = n - 1 WHERE uid = ? AND day = ? AND n > 0"
          ).run(reservation.uid, reservation.day);
          db.prepare(
            "DELETE FROM ai_free_daily_usage WHERE uid = ? AND day = ? AND n <= 0"
          ).run(reservation.uid, reservation.day);
        }
        const next = getRow(reservation.uid);
        db.prepare(
          "INSERT INTO credit_ledger (uid, delta_free, delta_paid, balance_free, balance_paid, reason, ref_id, created_at) VALUES (?, 1, 0, ?, ?, ?, ?, ?)"
        ).run(reservation.uid, next.free_credits, next.paid_credits, safeRefundReason, reservation.refId, isoNow);
      } else if (reservation.kind === "paid") {
        db.prepare(
          "UPDATE user_credits SET paid_credits = paid_credits + 1, updated_at = ? WHERE uid = ?"
        ).run(isoNow, reservation.uid);
        const next = getRow(reservation.uid);
        db.prepare(
          "INSERT INTO credit_ledger (uid, delta_free, delta_paid, balance_free, balance_paid, reason, ref_id, created_at) VALUES (?, 0, 1, ?, ?, ?, ?, ?)"
        ).run(reservation.uid, next.free_credits, next.paid_credits, safeRefundReason, reservation.refId, isoNow);
      }
      db.exec("COMMIT");
      return true;
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
  }

  function grantPaidCredits(uid, amount, reason = "paid_pack", refId = null) {
    if (typeof uid !== "string" || !uid) throw new Error("uid is required");
    if (!Number.isSafeInteger(amount) || amount < 1) throw new Error("amount must be a positive integer");
    const isoNow = new Date(nowFn()).toISOString();
    const safeReason = typeof reason === "string" && /^[a-z0-9_]{1,48}$/.test(reason) ? reason : "paid_pack";
    db.exec("BEGIN IMMEDIATE");
    try {
      const existing = getRow(uid);
      if (existing) {
        db.prepare(
          "UPDATE user_credits SET paid_credits = paid_credits + ?, has_paid = 1, updated_at = ? WHERE uid = ?"
        ).run(amount, isoNow, uid);
      } else {
        db.prepare(
          "INSERT INTO user_credits (uid, free_credits, paid_credits, has_paid, pro_tier, pro_expires_at, welcome_granted_at, updated_at) VALUES (?, 0, ?, 1, 'free', NULL, NULL, ?)"
        ).run(uid, amount, isoNow);
      }
      const next = getRow(uid);
      db.prepare(
        "INSERT INTO credit_ledger (uid, delta_free, delta_paid, balance_free, balance_paid, reason, ref_id, created_at) VALUES (?, 0, ?, ?, ?, ?, ?, ?)"
      ).run(uid, amount, next.free_credits, next.paid_credits, safeReason, refId, isoNow);
      db.exec("COMMIT");
      return next;
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
  }

  function setProTier(uid, proTier, expiresAtMs = null) {
    if (typeof uid !== "string" || !uid) throw new Error("uid is required");
    const tier = proTier === "pro" ? "pro" : "free";
    const exp = tier === "pro" && Number.isFinite(expiresAtMs) ? Math.trunc(expiresAtMs) : null;
    const isoNow = new Date(nowFn()).toISOString();
    db.exec("BEGIN IMMEDIATE");
    try {
      const existing = getRow(uid);
      const paidFlag = tier === "pro" ? 1 : 0;
      if (existing) {
        db.prepare(
          "UPDATE user_credits SET pro_tier = ?, pro_expires_at = ?, has_paid = CASE WHEN ? = 1 THEN 1 ELSE has_paid END, updated_at = ? WHERE uid = ?"
        ).run(tier, exp, paidFlag, isoNow, uid);
      } else {
        db.prepare(
          "INSERT INTO user_credits (uid, free_credits, paid_credits, has_paid, pro_tier, pro_expires_at, welcome_granted_at, updated_at) VALUES (?, 0, 0, ?, ?, ?, NULL, ?)"
        ).run(uid, paidFlag, tier, exp, isoNow);
      }
      const next = getRow(uid);
      db.exec("COMMIT");
      return next;
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
  }

  return {
    freeDailyCap,
    welcomeCredits,
    ensureWelcomeCredits,
    getStatus,
    reserveCredit,
    refundCredit,
    grantPaidCredits,
    setProTier,
    isUserVerifiedForCredits,
    getVerifiedIdentityKeys,
  };
}

module.exports = {
  WELCOME_FREE_CREDITS,
  DEFAULT_FREE_DAILY_CAP,
  WELCOME_GRANT_KIND,
  VALID_CREDIT_REASONS,
  hashIdentityClaim,
  getVerifiedIdentityKeys,
  isUserVerifiedForCredits,
  creditMessage,
  ensureAiCreditsSchema,
  createAiCredits,
};
