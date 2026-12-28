"use strict";
const crypto = require("node:crypto");
const { normalizeEmail } = require("./invitations");
const { isSyntheticPhoneEmail } = require("./phone");

const PRODUCT_SLUG = "lean-ritual";
const CHECKOUT_DISPLAY_NAME = "Lean Ritual";
const WEBHOOK_TOLERANCE_SEC = 300;
const PRO_RENEWAL_GRACE_MS = 24 * 60 * 60 * 1000;
const CHECKOUT_SESSION_ID_RE = /^cs_(?:test_|live_)?[A-Za-z0-9_]{6,128}$/;
const SUBSCRIPTION_ID_RE = /^sub_[A-Za-z0-9_]{4,128}$/;
const STRIPE_CHECKOUT_HOSTS = new Set(["checkout.stripe.com", "pay.stripe.com"]);
const STRIPE_PORTAL_HOSTS = new Set(["billing.stripe.com"]);
const CHECKOUT_NAME_FIELD = "branding_settings[display_name]";
const STRIPE_LINK_FIELD = "allowed_payment_method_types[1]";

const BILLING_PLANS = Object.freeze({
  starter_100: Object.freeze({
    id: "starter_100",
    mode: "payment",
    amountCents: 100,
    currency: "usd",
    credits: 100,
    interval: null,
    defaultSelected: false,
    badge: "impulse",
    productName: "Lean Ritual — 100 AI Credits",
    productDescription: "100 never-expiring AI credits. Permanently lifts the 12/day free-tier pacing cap.",
  }),
  pack_600: Object.freeze({
    id: "pack_600",
    mode: "payment",
    amountCents: 490,
    currency: "usd",
    credits: 600,
    interval: null,
    defaultSelected: true,
    badge: "recommended",
    productName: "Lean Ritual — 600 AI Credits Pack",
    productDescription: "600 never-expiring AI credits (+20% bonus vs $1 packs). Permanently lifts the 12/day free-tier pacing cap.",
  }),
  pro_monthly: Object.freeze({
    id: "pro_monthly",
    mode: "subscription",
    amountCents: 499,
    currency: "usd",
    credits: null,
    interval: "month",
    defaultSelected: false,
    badge: null,
    productName: "Lean Ritual Pro (Monthly)",
    productDescription: "Unlimited native AI meal estimates, exercise swaps, routine imports, and 14-day coach reviews.",
  }),
  pro_yearly: Object.freeze({
    id: "pro_yearly",
    mode: "subscription",
    amountCents: 3900,
    currency: "usd",
    credits: null,
    interval: "year",
    defaultSelected: false,
    badge: "best_value",
    productName: "Lean Ritual Pro (Yearly)",
    productDescription: "Unlimited native AI all year (~35% savings vs monthly).",
  }),
});

const PLAN_ORDER = Object.freeze(["pack_600", "starter_100", "pro_monthly", "pro_yearly"]);

function getPublicPlans() {
  return PLAN_ORDER.map(id => {
    const p = BILLING_PLANS[id];
    return {
      id: p.id,
      mode: p.mode,
      amountCents: p.amountCents,
      currency: p.currency,
      credits: p.credits,
      interval: p.interval,
      defaultSelected: p.defaultSelected,
      badge: p.badge,
      productName: p.productName,
    };
  });
}

function getNeutralUpgradeOptions() {
  return PLAN_ORDER.map(id => {
    const p = BILLING_PLANS[id];
    return {
      plan: p.id,
      mode: p.mode,
      amount_cents: p.amountCents,
      currency: p.currency,
      ...(p.credits ? { credits: p.credits, never_expires: true } : { unlimited_ai: true, interval: p.interval }),
      ...(p.defaultSelected ? { default_selected: true } : {}),
    };
  });
}

function failure(status, code, message, extra) {
  const err = new Error(message || code);
  err.status = status;
  err.code = code;
  if (extra && typeof extra === "object") err.extra = extra;
  return err;
}

function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function hasColumn(db, table, col) {
  if (!hasTable(db, table)) return false;
  return db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col);
}

function hasDeletionTombstone(db, uid) {
  if (typeof uid !== "string" || !uid) return true;
  if (!hasTable(db, "deletion_jobs")) return false;
  return !!db.prepare("SELECT 1 FROM deletion_jobs WHERE uid = ?").get(uid);
}

function ensureStripeBillingSchema(db) {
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
    CREATE TABLE IF NOT EXISTS stripe_customers (
      uid TEXT PRIMARY KEY,
      stripe_customer_id TEXT UNIQUE NOT NULL,
      email TEXT,
      livemode INTEGER NOT NULL DEFAULT 0 CHECK (livemode IN (0, 1)),
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS stripe_credit_grants (
      checkout_session_id TEXT PRIMARY KEY,
      uid TEXT NOT NULL,
      plan_id TEXT NOT NULL,
      credits_granted INTEGER NOT NULL CHECK (credits_granted > 0),
      credits_reclaimed INTEGER NOT NULL DEFAULT 0 CHECK (credits_reclaimed >= 0),
      amount_total INTEGER NOT NULL DEFAULT 0,
      amount_refunded INTEGER NOT NULL DEFAULT 0 CHECK (amount_refunded >= 0),
      currency TEXT NOT NULL DEFAULT 'usd',
      livemode INTEGER NOT NULL DEFAULT 0 CHECK (livemode IN (0, 1)),
      stripe_customer_id TEXT,
      payment_intent_id TEXT,
      charge_id TEXT,
      status TEXT NOT NULL DEFAULT 'granted',
      revoked_reason TEXT,
      revoked_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS stripe_credit_grants_uid_idx ON stripe_credit_grants(uid);
    CREATE INDEX IF NOT EXISTS stripe_credit_grants_pi_idx ON stripe_credit_grants(payment_intent_id);
    CREATE INDEX IF NOT EXISTS stripe_credit_grants_charge_idx ON stripe_credit_grants(charge_id);
    CREATE TABLE IF NOT EXISTS stripe_subscriptions (
      stripe_subscription_id TEXT PRIMARY KEY,
      uid TEXT NOT NULL,
      stripe_customer_id TEXT,
      plan_id TEXT NOT NULL,
      status TEXT NOT NULL,
      livemode INTEGER NOT NULL DEFAULT 0 CHECK (livemode IN (0, 1)),
      current_period_end INTEGER,
      cancel_at_period_end INTEGER NOT NULL DEFAULT 0 CHECK (cancel_at_period_end IN (0, 1)),
      last_event_created INTEGER NOT NULL DEFAULT 0,
      terminal_canceled INTEGER NOT NULL DEFAULT 0 CHECK (terminal_canceled IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS stripe_subscriptions_uid_idx ON stripe_subscriptions(uid);
    CREATE INDEX IF NOT EXISTS stripe_subscriptions_cust_idx ON stripe_subscriptions(stripe_customer_id);
    CREATE TABLE IF NOT EXISTS stripe_invoice_grants (
      invoice_id TEXT PRIMARY KEY,
      stripe_subscription_id TEXT NOT NULL,
      uid TEXT NOT NULL,
      billing_reason TEXT,
      period_end INTEGER,
      created_at TEXT NOT NULL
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
  if (!hasColumn(db, "stripe_credit_grants", "amount_refunded")) {
    db.exec("ALTER TABLE stripe_credit_grants ADD COLUMN amount_refunded INTEGER NOT NULL DEFAULT 0 CHECK (amount_refunded >= 0);");
  }
}

function parseWebhookSecrets(primary, previous) {
  const out = [];
  const seen = new Set();
  for (const src of [primary, previous]) {
    if (typeof src !== "string" || !src.trim()) continue;
    for (const part of src.split(",")) {
      const s = part.trim();
      if (s && !seen.has(s)) {
        seen.add(s);
        out.push(s);
      }
    }
  }
  return out;
}

function verifyStripeWebhookSignature(rawBodyBytes, sigHeader, webhookSecrets, nowSec = Math.floor(Date.now() / 1000)) {
  const secretsList = (typeof webhookSecrets === "string" ? webhookSecrets.split(",") : Array.isArray(webhookSecrets) ? webhookSecrets : [])
    .map(s => String(s || "").trim())
    .filter(Boolean);

  if (!secretsList.length) {
    return { ok: false, status: 503, error: "webhook_secret_not_configured", message: "Webhook verification is not configured." };
  }
  if (typeof sigHeader !== "string" || !sigHeader.trim()) {
    return { ok: false, status: 400, error: "invalid_stripe_signature", message: "Missing Stripe-Signature header." };
  }

  let timestampStr = null;
  const v1Signatures = [];
  for (const part of sigHeader.split(",")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const k = part.slice(0, eqIdx).trim();
    const v = part.slice(eqIdx + 1).trim();
    if (k === "t" && !timestampStr) timestampStr = v;
    else if (k === "v1" && v) v1Signatures.push(v);
  }

  if (!timestampStr || !/^\d+$/.test(timestampStr) || v1Signatures.length === 0) {
    return { ok: false, status: 400, error: "invalid_stripe_signature", message: "Stripe-Signature header missing valid t or v1 component." };
  }

  const ts = Number(timestampStr);
  if (!Number.isSafeInteger(ts) || Math.abs(nowSec - ts) > WEBHOOK_TOLERANCE_SEC) {
    return { ok: false, status: 400, error: "stripe_signature_expired", message: "Stripe webhook timestamp is outside the ±300s tolerance window." };
  }

  const rawBuf = Buffer.isBuffer(rawBodyBytes) ? rawBodyBytes : Buffer.from(rawBodyBytes || "");
  const signedPayload = Buffer.concat([Buffer.from(`${timestampStr}.`, "utf8"), rawBuf]);

  let matched = false;
  for (const secret of secretsList) {
    const expectedHex = crypto.createHmac("sha256", secret).update(signedPayload).digest("hex");
    const expectedBuf = Buffer.from(expectedHex, "utf8");
    for (const candidate of v1Signatures) {
      const candBuf = Buffer.from(candidate.toLowerCase(), "utf8");
      if (candBuf.length === expectedBuf.length && crypto.timingSafeEqual(candBuf, expectedBuf)) {
        matched = true;
      }
    }
  }

  if (!matched) {
    return { ok: false, status: 400, error: "invalid_stripe_signature", message: "Stripe signature verification failed." };
  }
  return { ok: true };
}

function isStripeLinkUnavailableError(status, errData) {
  const error = errData?.error;
  if (status !== 400 || error?.type !== "invalid_request_error" || typeof error.message !== "string") {
    return false;
  }
  const param = error.param;
  const linkParams = ["allowed_payment_method_types", "allowed_payment_method_types[1]", "payment_method_types", "payment_method_types[1]"];
  if (param != null && param !== "" && !linkParams.includes(param)) return false;

  const message = error.message;
  const stripeDocsUrl = /https?:\/\/(?:docs|dashboard|support)\.stripe\.com\/[^\s)\]]*/gi;
  const hyperlink = /https?:\/\/|\/link\b|\burls?\b|\b(?:payment[- ]method|redirect|checkout) link\b/i;
  const rejectedValue = /\b(?:invalid|unsupported|unavailable|disabled)\s+(?:(?:payment methods?(?: types?)?|value)\s*:?\s*)?["']?link\b/i;
  const linkRejected = /\blink["']?,?\s+(?:(?:is|was)\s+)?(?:invalid|unsupported|unavailable|disabled|not (?:a valid|activated|active|available|enabled|supported|allowed|configured))\b/i;
  const paymentMethod = /\b(?:payment methods?|(?:allowed_)?payment_method_types)\b/i;
  const cleanedMessage = message.replace(stripeDocsUrl, "");
  return (
    !hyperlink.test(cleanedMessage) &&
    cleanedMessage.split(/[.!?]\s+/).some(sentence =>
      (Boolean(param) || paymentMethod.test(sentence)) &&
      (linkRejected.test(sentence) || rejectedValue.test(sentence))
    )
  );
}

function isCheckoutNameRejected(status, errData) {
  const error = errData?.error;
  return (
    status === 400 &&
    error?.type === "invalid_request_error" &&
    (error.param === "branding_settings" || error.param === CHECKOUT_NAME_FIELD)
  );
}

function extractStripeId(field) {
  if (typeof field === "string" && field.trim()) return field.trim();
  if (field && typeof field === "object" && typeof field.id === "string" && field.id.trim()) return field.id.trim();
  return null;
}

function extractMetadataProduct(meta) {
  if (!meta || typeof meta !== "object") return null;
  const raw = meta.product;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed || null;
}

function extractPositiveInt(val) {
  const n = Number(val);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function extractInvoiceSubscriptionId(invoice) {
  return (
    extractStripeId(invoice?.subscription) ||
    extractStripeId(invoice?.parent?.subscription_details?.subscription) ||
    extractStripeId(invoice?.lines?.data?.[0]?.parent?.subscription_item_details?.subscription) ||
    null
  );
}

function extractInvoicePeriodEnd(invoice) {
  return (
    extractPositiveInt(invoice?.lines?.data?.[0]?.period?.end) ||
    extractPositiveInt(invoice?.period_end) ||
    null
  );
}

function extractInvoiceProduct(invoice) {
  return (
    extractMetadataProduct(invoice?.parent?.subscription_details?.metadata) ||
    extractMetadataProduct(invoice?.subscription_details?.metadata) ||
    extractMetadataProduct(invoice?.lines?.data?.[0]?.metadata) ||
    extractMetadataProduct(invoice?.metadata) ||
    null
  );
}

function detectModeFromKey(secretKey) {
  const k = typeof secretKey === "string" ? secretKey.trim() : "";
  if (!k) return "unconfigured";
  if (k.startsWith("sk_live_") || k.startsWith("rk_live_")) return "live";
  if (k.startsWith("sk_test_") || k.startsWith("rk_test_")) return "test";
  return "unconfigured";
}

function parseStripeApiBase(raw) {
  const candidate = typeof raw === "string" && raw.trim() ? raw.trim() : "https://api.stripe.com";
  const parsed = new URL(candidate);
  const isLocal = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (!isLocal && (parsed.protocol !== "https:" || parsed.hostname !== "api.stripe.com")) {
    throw new Error("STRIPE_API_BASE_URL must use https://api.stripe.com or localhost for tests");
  }
  return (parsed.origin + parsed.pathname).replace(/\/+$/, "");
}

function parsePublicOrigin(raw) {
  const parsed = new URL(raw || "http://127.0.0.1:8080");
  return parsed.origin;
}

function validateStripeRedirectUrl(rawUrl, allowedHosts, allowLocalTestHost = false) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  let parsed;
  try { parsed = new URL(rawUrl); } catch { return null; }
  if (parsed.username || parsed.password) return null;
  if (parsed.protocol === "https:" && parsed.port === "" && allowedHosts.has(parsed.hostname.toLowerCase())) {
    return parsed.toString();
  }
  if (allowLocalTestHost && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") && (parsed.protocol === "http:" || parsed.protocol === "https:")) {
    return parsed.toString();
  }
  return null;
}

function inferUserVerifiedEmail(user) {
  if (!user || typeof user !== "object") return null;
  const rawEmail = typeof user.email === "string" ? normalizeEmail(user.email) : "";
  if (rawEmail && !isSyntheticPhoneEmail(rawEmail) && user.emailVerified === true) {
    return rawEmail;
  }
  const googleEmail = typeof user.googleEmail === "string" ? normalizeEmail(user.googleEmail) : "";
  if (googleEmail && !isSyntheticPhoneEmail(googleEmail)) {
    return googleEmail;
  }
  return null;
}

function createStripeBilling(db, options = {}) {
  const secretKey = typeof options.secretKey === "string" ? options.secretKey.trim() : "";
  const webhookSecrets = parseWebhookSecrets(options.webhookSecret, options.webhookSecretPrevious);
  const stripeApiBase = parseStripeApiBase(options.stripeApiBase);
  const isLocalStripeApi = new URL(stripeApiBase).hostname === "127.0.0.1" || new URL(stripeApiBase).hostname === "localhost";
  const publicOrigin = parsePublicOrigin(options.publicOrigin);
  const aiCredits = options.aiCredits || null;
  const isUserPresent = typeof options.isUserPresent === "function" ? options.isUserPresent : null;
  const fetcher = typeof options.fetcher === "function" ? options.fetcher : fetch;
  const nowFn = typeof options.now === "function" ? options.now : Date.now;
  const mode = detectModeFromKey(secretKey);
  const serverLivemode = mode === "live";

  ensureStripeBillingSchema(db);

  function isDeletedUser(uid) {
    if (typeof uid !== "string" || !uid) return true;
    if (hasDeletionTombstone(db, uid)) return true;
    if (isUserPresent) {
      try { if (!isUserPresent(uid)) return true; } catch { return true; }
    }
    return false;
  }

  function hasActiveProSubscription(uid) {
    const livemodeInt = serverLivemode ? 1 : 0;
    const sub = db.prepare(
      `SELECT stripe_subscription_id FROM stripe_subscriptions
       WHERE uid = ? AND livemode = ? AND terminal_canceled = 0 AND status IN ('active', 'trialing')
       LIMIT 1`
    ).get(uid, livemodeInt);
    if (sub) return true;
    const row = db.prepare(
      "SELECT pro_tier, pro_expires_at FROM user_credits WHERE uid = ?"
    ).get(uid);
    return Boolean(row && row.pro_tier === "pro" && Number(row.pro_expires_at || 0) > nowFn());
  }

  function getConfig() {
    const schemaReady = [
      "user_credits",
      "credit_ledger",
      "stripe_customers",
      "stripe_credit_grants",
      "stripe_subscriptions",
      "stripe_invoice_grants",
    ].every(t => hasTable(db, t));
    const webhookConfigured = webhookSecrets.length > 0;
    const liveReady = mode === "live" && webhookConfigured && schemaReady;
    const billingEnabled = mode === "live" ? liveReady : (mode === "test" && schemaReady);
    return {
      ok: true,
      product: PRODUCT_SLUG,
      mode,
      live_ready: liveReady,
      billing_enabled: billingEnabled,
      webhook_configured: webhookConfigured,
      schema_ready: schemaReady,
      plans: getPublicPlans(),
    };
  }

  async function stripeRequest(method, apiPath, formParams = null, extraHeaders = {}) {
    if (!secretKey || mode === "unconfigured") {
      throw failure(503, "billing_not_configured", "Billing is not configured yet.");
    }
    const headers = {
      Authorization: `Bearer ${secretKey}`,
      ...extraHeaders,
    };
    let body;
    if (formParams !== null && formParams !== undefined) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      body = formParams instanceof URLSearchParams ? formParams.toString() : String(formParams);
    }
    let resp;
    try {
      resp = await fetcher(`${stripeApiBase}${apiPath}`, {
        method,
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      throw failure(502, "stripe_unreachable", "Unable to reach Stripe right now. Please try again.");
    }
    let json = null;
    try { json = await resp.json(); } catch {}
    return { ok: resp.ok, status: resp.status, json };
  }

  function getCustomerIdForUser(uid) {
    const row = db.prepare(
      "SELECT stripe_customer_id FROM stripe_customers WHERE uid = ? AND livemode = ?"
    ).get(uid, serverLivemode ? 1 : 0);
    return row?.stripe_customer_id || null;
  }

  function upsertCustomerInTx(uid, customerId, email, livemodeInt, isoNow) {
    if (!uid || !customerId) return;
    db.prepare(
      `INSERT INTO stripe_customers (uid, stripe_customer_id, email, livemode, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(uid) DO UPDATE SET
         stripe_customer_id = excluded.stripe_customer_id,
         email = COALESCE(excluded.email, stripe_customers.email),
         livemode = excluded.livemode,
         updated_at = excluded.updated_at`
    ).run(uid, customerId, email || null, livemodeInt, isoNow);
    const exists = db.prepare("SELECT 1 FROM user_credits WHERE uid = ?").get(uid);
    if (exists) {
      db.prepare("UPDATE user_credits SET stripe_customer_id = ?, updated_at = ? WHERE uid = ?").run(customerId, isoNow, uid);
    } else {
      db.prepare(
        "INSERT INTO user_credits (uid, free_credits, paid_credits, has_paid, pro_tier, pro_expires_at, welcome_granted_at, updated_at, stripe_customer_id) VALUES (?, 0, 0, 0, 'free', NULL, NULL, ?, ?)"
      ).run(uid, isoNow, customerId);
    }
  }

  function recomputeHasPaidInTx(uid, atMs) {
    const row = db.prepare(
      "SELECT paid_credits, pro_tier, pro_expires_at FROM user_credits WHERE uid = ?"
    ).get(uid);
    if (!row) return 0;
    const proActive = row.pro_tier === "pro" && Number(row.pro_expires_at || 0) > atMs;
    const activeGrant = db.prepare(
      `SELECT 1 FROM stripe_credit_grants
       WHERE uid = ? AND status IN ('granted', 'partially_refunded') AND credits_granted > credits_reclaimed
       LIMIT 1`
    ).get(uid);
    const hasPaid = (proActive || row.paid_credits > 0 || Boolean(activeGrant)) ? 1 : 0;
    db.prepare("UPDATE user_credits SET has_paid = ? WHERE uid = ?").run(hasPaid, uid);
    return hasPaid;
  }

  async function createCheckoutSession(user, body = {}) {
    if (!user || typeof user.id !== "string" || !user.id) {
      throw failure(401, "session_expired", "Please sign in first.");
    }
    const lang = body?.lang === "en" ? "en" : "zh";
    if (user.isShadow === true) {
      throw failure(
        403,
        "shadow_account_billing_blocked",
        lang === "en"
          ? "Please bind an email, Google account, or phone number before purchasing credits so your balance stays linked to your account."
          : "购买额度前请先绑定邮箱、Google 账号或手机号，避免清理浏览器后丢失已购额度。"
      );
    }
    const cfg = getConfig();
    if (!cfg.billing_enabled) {
      throw failure(
        503,
        "billing_not_configured",
        lang === "en" ? "Billing is coming soon." : "充值功能即将开放。"
      );
    }
    const planId = typeof body?.plan === "string" ? body.plan.trim() : "";
    const plan = BILLING_PLANS[planId];
    if (!plan) {
      throw failure(400, "invalid_plan", "Invalid billing plan.");
    }
    if (plan.mode === "subscription" && hasActiveProSubscription(user.id)) {
      throw failure(
        409,
        "already_pro_subscriber",
        lang === "en"
          ? "You already have an active Pro subscription. Open Manage Billing & Receipts to switch plans or manage your subscription."
          : "你当前已是有效 Pro 会员，如需切换月付/年付或管理订阅，请前往「管理账单与发票」。",
        { portal_endpoint: "/api/billing/portal" }
      );
    }

    const existingCustomerId = getCustomerIdForUser(user.id);
    const verifiedEmail = inferUserVerifiedEmail(user);
    const successUrl = `${publicOrigin}/?checkout=success&session_id={CHECKOUT_SESSION_ID}`;
    const cancelUrl = `${publicOrigin}/?checkout=canceled`;

    const buildForm = ({ includeLink, includeBranding }) => {
      const f = new URLSearchParams();
      f.set("mode", plan.mode);
      f.set("success_url", successUrl);
      f.set("cancel_url", cancelUrl);
      f.set("client_reference_id", user.id);
      f.set("allowed_payment_method_types[0]", "card");
      if (includeLink) f.set(STRIPE_LINK_FIELD, "link");
      if (includeBranding) f.set(CHECKOUT_NAME_FIELD, CHECKOUT_DISPLAY_NAME);

      f.set("line_items[0][quantity]", "1");
      f.set("line_items[0][price_data][currency]", plan.currency);
      f.set("line_items[0][price_data][unit_amount]", String(plan.amountCents));
      f.set("line_items[0][price_data][product_data][name]", plan.productName);
      f.set("line_items[0][price_data][product_data][description]", plan.productDescription);
      if (plan.mode === "subscription") {
        f.set("line_items[0][price_data][recurring][interval]", plan.interval);
        f.set("subscription_data[metadata][product]", PRODUCT_SLUG);
        f.set("subscription_data[metadata][user_id]", user.id);
        f.set("subscription_data[metadata][plan_id]", plan.id);
      } else {
        if (!existingCustomerId) f.set("customer_creation", "always");
        f.set("payment_intent_data[metadata][product]", PRODUCT_SLUG);
        f.set("payment_intent_data[metadata][user_id]", user.id);
        f.set("payment_intent_data[metadata][plan_id]", plan.id);
      }

      f.set("metadata[product]", PRODUCT_SLUG);
      f.set("metadata[user_id]", user.id);
      f.set("metadata[plan_id]", plan.id);

      if (existingCustomerId) {
        f.set("customer", existingCustomerId);
      } else if (verifiedEmail) {
        f.set("customer_email", verifiedEmail);
      }
      return f;
    };

    let includeLink = true;
    let includeBranding = true;
    let lastRes = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const form = buildForm({ includeLink, includeBranding });
      lastRes = await stripeRequest("POST", "/v1/checkout/sessions", form);
      if (lastRes.ok) break;
      if (includeBranding && isCheckoutNameRejected(lastRes.status, lastRes.json)) {
        includeBranding = false;
        continue;
      }
      if (includeLink && isStripeLinkUnavailableError(lastRes.status, lastRes.json)) {
        includeLink = false;
        continue;
      }
      break;
    }

    if (!lastRes || !lastRes.ok || !lastRes.json?.id) {
      throw failure(502, "stripe_checkout_failed", lang === "en" ? "Unable to start checkout right now. Please try again." : "暂时无法创建支付会话，请稍后再试。");
    }
    const checkoutUrl = validateStripeRedirectUrl(lastRes.json.url, STRIPE_CHECKOUT_HOSTS, isLocalStripeApi);
    if (!checkoutUrl) {
      throw failure(502, "stripe_invalid_redirect", "Stripe returned an invalid checkout URL.");
    }

    return {
      ok: true,
      sessionId: lastRes.json.id,
      checkoutUrl,
      plan: plan.id,
      mode,
    };
  }

  async function createPortalSession(user, body = {}) {
    if (!user || typeof user.id !== "string" || !user.id) {
      throw failure(401, "session_expired", "Please sign in first.");
    }
    const lang = body?.lang === "en" ? "en" : "zh";
    if (user.isShadow === true) {
      throw failure(403, "shadow_account_billing_blocked", lang === "en" ? "Billing portal is unavailable for this account." : "当前账号暂不支持账单管理。");
    }
    const cfg = getConfig();
    if (!cfg.billing_enabled) {
      throw failure(503, "billing_not_configured", lang === "en" ? "Billing is coming soon." : "充值功能即将开放。");
    }
    const customerId = getCustomerIdForUser(user.id);
    if (!customerId) {
      throw failure(
        404,
        "no_billing_customer",
        lang === "en" ? "No Stripe billing history found for this account yet." : "当前账号尚未产生 Stripe 账单记录。"
      );
    }

    const form = new URLSearchParams();
    form.set("customer", customerId);
    form.set("return_url", `${publicOrigin}/?billing_portal=return`);
    const res = await stripeRequest("POST", "/v1/billing_portal/sessions", form);
    if (!res.ok || !res.json?.url) {
      throw failure(502, "stripe_portal_failed", lang === "en" ? "Unable to open billing portal right now." : "暂时无法打开账单管理页面，请稍后再试。");
    }
    const portalUrl = validateStripeRedirectUrl(res.json.url, STRIPE_PORTAL_HOSTS, isLocalStripeApi);
    if (!portalUrl) {
      throw failure(502, "stripe_invalid_redirect", "Stripe returned an invalid billing portal URL.");
    }
    return { ok: true, url: portalUrl };
  }

  function fulfillOneTimePackInTx(session, plan, uid, atMs) {
    const isoNow = new Date(atMs).toISOString();
    const sessionId = extractStripeId(session?.id);
    const customerId = extractStripeId(session?.customer);
    const paymentIntentId = extractStripeId(session?.payment_intent);
    const chargeId =
      extractStripeId(session?.payment_intent?.latest_charge) ||
      extractStripeId(session?.charge) ||
      null;
    const customerEmail =
      (typeof session?.customer_details?.email === "string" && session.customer_details.email.trim()) ||
      (typeof session?.customer_email === "string" && session.customer_email.trim()) ||
      null;
    const livemodeInt = session?.livemode ? 1 : 0;
    const amountTotal = extractPositiveInt(session?.amount_total) || plan.amountCents;

    if (customerId) {
      upsertCustomerInTx(uid, customerId, customerEmail, livemodeInt, isoNow);
    }

    const ins = db.prepare(
      `INSERT OR IGNORE INTO stripe_credit_grants
        (checkout_session_id, uid, plan_id, credits_granted, credits_reclaimed, amount_total, currency, livemode, stripe_customer_id, payment_intent_id, charge_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, 'granted', ?, ?)`
    ).run(
      sessionId,
      uid,
      plan.id,
      plan.credits,
      amountTotal,
      plan.currency,
      livemodeInt,
      customerId,
      paymentIntentId,
      chargeId,
      isoNow,
      isoNow
    );

    if (ins.changes === 0) {
      // Backfill payment_intent_id / charge_id / customer_id if the earlier path didn't have them.
      db.prepare(
        `UPDATE stripe_credit_grants
         SET stripe_customer_id = COALESCE(stripe_customer_id, ?),
             payment_intent_id = COALESCE(payment_intent_id, ?),
             charge_id = COALESCE(charge_id, ?),
             updated_at = ?
         WHERE checkout_session_id = ?`
      ).run(customerId, paymentIntentId, chargeId, isoNow, sessionId);
      return { grantedNow: false, credits: plan.credits };
    }

    const existing = db.prepare("SELECT free_credits, paid_credits FROM user_credits WHERE uid = ?").get(uid);
    if (existing) {
      db.prepare(
        "UPDATE user_credits SET paid_credits = paid_credits + ?, has_paid = 1, stripe_customer_id = COALESCE(?, stripe_customer_id), updated_at = ? WHERE uid = ?"
      ).run(plan.credits, customerId, isoNow, uid);
    } else {
      db.prepare(
        "INSERT INTO user_credits (uid, free_credits, paid_credits, has_paid, pro_tier, pro_expires_at, welcome_granted_at, updated_at, stripe_customer_id) VALUES (?, 0, ?, 1, 'free', NULL, NULL, ?, ?)"
      ).run(uid, plan.credits, isoNow, customerId);
    }
    const next = db.prepare("SELECT free_credits, paid_credits FROM user_credits WHERE uid = ?").get(uid);
    db.prepare(
      "INSERT INTO credit_ledger (uid, delta_free, delta_paid, balance_free, balance_paid, reason, ref_id, created_at) VALUES (?, 0, ?, ?, ?, ?, ?, ?)"
    ).run(uid, plan.credits, next.free_credits, next.paid_credits, `stripe_${plan.id}`, sessionId, isoNow);

    return { grantedNow: true, credits: plan.credits };
  }

  function applySubscriptionStateInTx({ uid, subscriptionId, customerId, customerEmail, planId, status, periodEndSec, cancelAtPeriodEnd, eventCreatedSec, livemodeInt, forceTerminalCanceled, atMs }) {
    if (isDeletedUser(uid)) {
      return { applied: false, reason: "deleted_user" };
    }
    const isoNow = new Date(atMs).toISOString();
    if (customerId) {
      upsertCustomerInTx(uid, customerId, customerEmail, livemodeInt, isoNow);
    }

    const existingSub = db.prepare(
      "SELECT * FROM stripe_subscriptions WHERE stripe_subscription_id = ?"
    ).get(subscriptionId);

    if (existingSub && existingSub.terminal_canceled === 1 && !forceTerminalCanceled) {
      return { applied: false, reason: "terminal_canceled" };
    }
    if (existingSub && Number(eventCreatedSec || 0) > 0 && Number(eventCreatedSec) < Number(existingSub.last_event_created || 0)) {
      return { applied: false, reason: "stale_event" };
    }

    const normStatus = String(status || "active").trim().toLowerCase();
    const isTerminal = Boolean(forceTerminalCanceled || normStatus === "canceled");
    const effectivePeriodEndSec = Math.max(
      Number(existingSub?.current_period_end || 0),
      Number(periodEndSec || 0)
    ) || null;
    const effectivePlanId = (planId && BILLING_PLANS[planId]?.mode === "subscription")
      ? planId
      : (existingSub?.plan_id || "pro_monthly");
    const nextEventCreated = Math.max(Number(existingSub?.last_event_created || 0), Number(eventCreatedSec || 0));

    if (existingSub) {
      db.prepare(
        `UPDATE stripe_subscriptions
         SET uid = ?,
             stripe_customer_id = COALESCE(?, stripe_customer_id),
             plan_id = ?,
             status = ?,
             livemode = ?,
             current_period_end = COALESCE(?, current_period_end),
             cancel_at_period_end = ?,
             last_event_created = ?,
             terminal_canceled = CASE WHEN ? = 1 THEN 1 ELSE terminal_canceled END,
             updated_at = ?
         WHERE stripe_subscription_id = ?`
      ).run(
        uid,
        customerId,
        effectivePlanId,
        normStatus,
        livemodeInt,
        effectivePeriodEndSec,
        cancelAtPeriodEnd ? 1 : 0,
        nextEventCreated,
        isTerminal ? 1 : 0,
        isoNow,
        subscriptionId
      );
    } else {
      db.prepare(
        `INSERT INTO stripe_subscriptions
          (stripe_subscription_id, uid, stripe_customer_id, plan_id, status, livemode, current_period_end, cancel_at_period_end, last_event_created, terminal_canceled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        subscriptionId,
        uid,
        customerId,
        effectivePlanId,
        normStatus,
        livemodeInt,
        effectivePeriodEndSec,
        cancelAtPeriodEnd ? 1 : 0,
        nextEventCreated,
        isTerminal ? 1 : 0,
        isoNow,
        isoNow
      );
    }

    const isActiveStatus = !isTerminal && (normStatus === "active" || normStatus === "trialing");
    const defaultSpanMs = effectivePlanId === "pro_yearly" ? 366 * 86400 * 1000 : 32 * 86400 * 1000;
    const nextExpiresAtMs = isActiveStatus
      ? (effectivePeriodEndSec ? effectivePeriodEndSec * 1000 + PRO_RENEWAL_GRACE_MS : atMs + defaultSpanMs)
      : null;

    const existingCredits = db.prepare("SELECT uid, pro_expires_at, stripe_subscription_id FROM user_credits WHERE uid = ?").get(uid);
    if (isActiveStatus) {
      // HM-2: NEVER overwrite or zero free_credits or paid_credits when activating/renewing Pro!
      const mergedExp = Math.max(Number(existingCredits?.pro_expires_at || 0), nextExpiresAtMs);
      if (existingCredits) {
        db.prepare(
          `UPDATE user_credits
           SET pro_tier = 'pro',
               pro_expires_at = ?,
               pro_plan = ?,
               pro_status = ?,
               stripe_subscription_id = ?,
               stripe_customer_id = COALESCE(?, stripe_customer_id),
               has_paid = 1,
               updated_at = ?
           WHERE uid = ?`
        ).run(mergedExp, effectivePlanId, normStatus, subscriptionId, customerId, isoNow, uid);
      } else {
        db.prepare(
          `INSERT INTO user_credits
            (uid, free_credits, paid_credits, has_paid, pro_tier, pro_expires_at, welcome_granted_at, updated_at, stripe_customer_id, pro_plan, pro_status, stripe_subscription_id)
           VALUES (?, 0, 0, 1, 'pro', ?, NULL, ?, ?, ?, ?, ?)`
        ).run(uid, mergedExp, isoNow, customerId, effectivePlanId, normStatus, subscriptionId);
      }
    } else if (existingCredits) {
      // Only clear Pro if this subscription is the user's active subscription (or no other active sub exists).
      const otherActive = db.prepare(
        `SELECT stripe_subscription_id, plan_id, status, current_period_end
         FROM stripe_subscriptions
         WHERE uid = ? AND stripe_subscription_id != ? AND terminal_canceled = 0 AND status IN ('active', 'trialing')
         ORDER BY updated_at DESC LIMIT 1`
      ).get(uid, subscriptionId);
      if (otherActive) {
        const otherExp = otherActive.current_period_end
          ? otherActive.current_period_end * 1000 + PRO_RENEWAL_GRACE_MS
          : atMs + 32 * 86400 * 1000;
        db.prepare(
          `UPDATE user_credits
           SET pro_tier = 'pro', pro_expires_at = ?, pro_plan = ?, pro_status = ?, stripe_subscription_id = ?, updated_at = ?
           WHERE uid = ?`
        ).run(otherExp, otherActive.plan_id, otherActive.status, otherActive.stripe_subscription_id, isoNow, uid);
      } else {
        // HM-2: Preserve 100% of free_credits and paid_credits when Pro ends!
        db.prepare(
          `UPDATE user_credits
           SET pro_tier = 'free', pro_expires_at = NULL, pro_status = ?, updated_at = ?
           WHERE uid = ?`
        ).run(normStatus, isoNow, uid);
        recomputeHasPaidInTx(uid, atMs);
      }
    }

    return { applied: true, status: normStatus, planId: effectivePlanId };
  }

  async function fetchSubscriptionLookup(subscriptionId) {
    if (!subscriptionId || !SUBSCRIPTION_ID_RE.test(subscriptionId)) return { kind: "not_found", sub: null };
    try {
      const res = await stripeRequest("GET", `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`);
      if (res.status === 404) return { kind: "not_found", sub: null };
      if (!res.ok || !res.json) return { kind: "transient_error", sub: null };
      return { kind: "found", sub: res.json };
    } catch {
      return { kind: "transient_error", sub: null };
    }
  }

  async function fetchSubscriptionDetails(subscriptionId) {
    const lookup = await fetchSubscriptionLookup(subscriptionId);
    return lookup.kind === "found" ? lookup.sub : null;
  }

  async function fulfillCheckoutSession(session, eventCreatedSec = 0, { throwOnTransientSubLookup = false } = {}) {
    const product = extractMetadataProduct(session?.metadata);
    if (product !== PRODUCT_SLUG) {
      return { ok: true, ignored: "foreign_product" };
    }
    const uid = typeof session?.metadata?.user_id === "string" ? session.metadata.user_id.trim() : "";
    const planId = typeof session?.metadata?.plan_id === "string" ? session.metadata.plan_id.trim() : "";
    const plan = BILLING_PLANS[planId];
    if (!uid || !plan) {
      return { ok: true, ignored: "invalid_metadata" };
    }
    const sessionMode = typeof session?.mode === "string" ? session.mode.trim().toLowerCase() : "";
    const sessionCurrency = typeof session?.currency === "string" ? session.currency.trim().toLowerCase() : "";
    if (sessionMode !== plan.mode || (sessionCurrency && sessionCurrency !== plan.currency)) {
      return { ok: true, ignored: "plan_spec_mismatch" };
    }

    if (plan.mode === "payment") {
      if (session?.payment_status !== "paid") {
        return { ok: true, status: session?.payment_status === "unpaid" ? "unpaid" : "pending", grantedNow: false, planId };
      }
      const atMs = nowFn();
      db.exec("BEGIN IMMEDIATE");
      try {
        if (isDeletedUser(uid)) {
          db.exec("COMMIT");
          return { ok: true, ignored: "deleted_user" };
        }
        const result = fulfillOneTimePackInTx(session, plan, uid, atMs);
        db.exec("COMMIT");
        return { ok: true, status: "fulfilled", grantedNow: result.grantedNow, planId, credits: result.credits };
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch {}
        throw err;
      }
    }

    // Subscription checkout: fail closed unless payment is confirmed AND Stripe subscription status is active/trialing with a valid period end.
    const paidConfirmed = session?.payment_status === "paid" || session?.payment_status === "no_payment_required";
    if (!paidConfirmed) {
      return { ok: true, status: session?.payment_status === "unpaid" ? "unpaid" : "pending", grantedNow: false, planId };
    }

    let subObj = session?.subscription && typeof session.subscription === "object" ? session.subscription : null;
    const subscriptionId = extractStripeId(session?.subscription);
    if (!subscriptionId) {
      return { ok: true, status: "pending", grantedNow: false, planId };
    }
    if (!subObj || typeof subObj.status !== "string" || !extractPositiveInt(subObj.current_period_end)) {
      const lookup = await fetchSubscriptionLookup(subscriptionId);
      if (lookup.kind === "transient_error") {
        if (throwOnTransientSubLookup) {
          throw failure(503, "stripe_subscription_lookup_retry", "Temporary Stripe subscription lookup failure; retry shortly.");
        }
        return { ok: true, status: "pending", grantedNow: false, planId };
      }
      if (lookup.kind === "found") subObj = lookup.sub;
    }

    const resolvedStatus = typeof subObj?.status === "string" ? subObj.status.trim().toLowerCase() : "";
    const periodEndSec = extractPositiveInt(subObj?.current_period_end);
    if ((resolvedStatus !== "active" && resolvedStatus !== "trialing") || !periodEndSec) {
      return { ok: true, status: "pending", grantedNow: false, planId };
    }

    const customerId = extractStripeId(session?.customer) || extractStripeId(subObj?.customer);
    const customerEmail =
      (typeof session?.customer_details?.email === "string" && session.customer_details.email.trim()) ||
      (typeof session?.customer_email === "string" && session.customer_email.trim()) ||
      null;
    const cancelAtPeriodEnd = Boolean(subObj?.cancel_at_period_end);
    const livemodeInt = session?.livemode ? 1 : 0;

    const atMs = nowFn();
    db.exec("BEGIN IMMEDIATE");
    try {
      if (isDeletedUser(uid)) {
        db.exec("COMMIT");
        return { ok: true, ignored: "deleted_user" };
      }
      const hadActive = Boolean(db.prepare("SELECT 1 FROM stripe_subscriptions WHERE stripe_subscription_id = ?").get(subscriptionId));
      const applied = applySubscriptionStateInTx({
        uid,
        subscriptionId,
        customerId,
        customerEmail,
        planId,
        status: resolvedStatus,
        periodEndSec,
        cancelAtPeriodEnd,
        eventCreatedSec,
        livemodeInt,
        forceTerminalCanceled: false,
        atMs,
      });
      db.exec("COMMIT");
      return { ok: true, status: "fulfilled", grantedNow: !hadActive && applied.applied, planId };
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
  }

  async function reconcileCheckoutSession(user, sessionId) {
    if (!user || typeof user.id !== "string" || !user.id) {
      throw failure(401, "session_expired", "Please sign in first.");
    }
    if (user.isShadow === true) {
      throw failure(403, "shadow_account_billing_blocked", "Billing is unavailable for this account.");
    }
    const sid = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!CHECKOUT_SESSION_ID_RE.test(sid)) {
      throw failure(400, "invalid_session_id", "Invalid checkout session ID.");
    }
    const cfg = getConfig();
    if (!cfg.billing_enabled) {
      throw failure(503, "billing_not_configured", "Billing is not configured.");
    }

    const res = await stripeRequest(
      "GET",
      `/v1/checkout/sessions/${encodeURIComponent(sid)}?expand[]=subscription&expand[]=payment_intent`
    );
    if (!res.ok || !res.json?.id) {
      throw failure(502, "stripe_session_lookup_failed", "Could not verify checkout session.");
    }
    const session = res.json;
    if (Boolean(session.livemode) !== serverLivemode) {
      throw failure(503, "billing_mode_transition", "Stripe livemode does not match server configuration.");
    }
    const product = extractMetadataProduct(session.metadata);
    const metaUid = typeof session?.metadata?.user_id === "string" ? session.metadata.user_id.trim() : "";
    if (product !== PRODUCT_SLUG || metaUid !== user.id) {
      throw failure(403, "session_ownership_mismatch", "Checkout session does not belong to this account.");
    }

    const fulfilled = await fulfillCheckoutSession(session);
    return {
      ok: true,
      status: fulfilled.status || "pending",
      grantedNow: Boolean(fulfilled.grantedNow),
      planId: fulfilled.planId || session?.metadata?.plan_id || null,
      aiCredits: aiCredits ? aiCredits.getStatus(user) : null,
    };
  }

  async function resolveSubscriptionTarget(subscriptionId, explicitMeta, customerId) {
    const explicitProduct = extractMetadataProduct(explicitMeta);
    if (explicitProduct !== null && explicitProduct !== PRODUCT_SLUG) {
      return { owned: false, reason: "foreign_product" };
    }

    const localSub = subscriptionId
      ? db.prepare("SELECT uid, plan_id, stripe_customer_id FROM stripe_subscriptions WHERE stripe_subscription_id = ?").get(subscriptionId)
      : null;
    if (localSub) {
      return {
        owned: true,
        uid: localSub.uid,
        planId: (typeof explicitMeta?.plan_id === "string" && BILLING_PLANS[explicitMeta.plan_id]) ? explicitMeta.plan_id : localSub.plan_id,
        customerId: customerId || localSub.stripe_customer_id || null,
      };
    }

    if (explicitProduct === PRODUCT_SLUG) {
      let uid = typeof explicitMeta?.user_id === "string" ? explicitMeta.user_id.trim() : "";
      if (!uid && customerId) {
        uid = db.prepare("SELECT uid FROM stripe_customers WHERE stripe_customer_id = ?").get(customerId)?.uid || "";
      }
      if (uid) {
        return {
          owned: true,
          uid,
          planId: (typeof explicitMeta?.plan_id === "string" && BILLING_PLANS[explicitMeta.plan_id]) ? explicitMeta.plan_id : "pro_monthly",
          customerId: customerId || null,
        };
      }
    }

    if (subscriptionId) {
      const remoteSub = await fetchSubscriptionDetails(subscriptionId);
      if (remoteSub) {
        const remoteProd = extractMetadataProduct(remoteSub.metadata);
        if (remoteProd !== PRODUCT_SLUG) {
          return { owned: false, reason: "foreign_product" };
        }
        const remoteUid = typeof remoteSub?.metadata?.user_id === "string" ? remoteSub.metadata.user_id.trim() : "";
        const remoteCust = extractStripeId(remoteSub.customer) || customerId;
        const resolvedUid = remoteUid || (remoteCust ? db.prepare("SELECT uid FROM stripe_customers WHERE stripe_customer_id = ?").get(remoteCust)?.uid : "");
        if (resolvedUid) {
          return {
            owned: true,
            uid: resolvedUid,
            planId: (typeof remoteSub?.metadata?.plan_id === "string" && BILLING_PLANS[remoteSub.metadata.plan_id]) ? remoteSub.metadata.plan_id : "pro_monthly",
            customerId: remoteCust || null,
            remoteSub,
          };
        }
      }
    }

    return { owned: false, reason: "foreign_product" };
  }

  async function handleInvoicePaid(invoice, eventCreatedSec, livemodeInt) {
    const explicitProduct = extractInvoiceProduct(invoice);
    if (explicitProduct !== null && explicitProduct !== PRODUCT_SLUG) {
      return { ok: true, ignored: "foreign_product" };
    }
    const invoiceId = extractStripeId(invoice?.id);
    const subscriptionId = extractInvoiceSubscriptionId(invoice);
    if (!invoiceId || !subscriptionId) {
      return { ok: true, ignored: "non_subscription_invoice" };
    }
    const customerId = extractStripeId(invoice?.customer);
    const subMeta =
      invoice?.parent?.subscription_details?.metadata ||
      invoice?.subscription_details?.metadata ||
      invoice?.lines?.data?.[0]?.metadata ||
      invoice?.metadata ||
      null;

    const target = await resolveSubscriptionTarget(subscriptionId, subMeta, customerId);
    if (!target.owned) {
      return { ok: true, ignored: "foreign_product" };
    }

    let periodEndSec = extractInvoicePeriodEnd(invoice);
    if (!periodEndSec && target.remoteSub) {
      periodEndSec = extractPositiveInt(target.remoteSub.current_period_end);
    }
    if (!periodEndSec) {
      const fetched = await fetchSubscriptionDetails(subscriptionId);
      periodEndSec = extractPositiveInt(fetched?.current_period_end);
    }

    const atMs = nowFn();
    const isoNow = new Date(atMs).toISOString();
    const billingReason = typeof invoice?.billing_reason === "string" ? invoice.billing_reason : null;

    db.exec("BEGIN IMMEDIATE");
    try {
      if (isDeletedUser(target.uid)) {
        db.exec("COMMIT");
        return { ok: true, ignored: "deleted_user" };
      }
      const dedup = db.prepare(
        `INSERT OR IGNORE INTO stripe_invoice_grants
          (invoice_id, stripe_subscription_id, uid, billing_reason, period_end, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(invoiceId, subscriptionId, target.uid, billingReason, periodEndSec, isoNow);
      if (dedup.changes === 0) {
        db.exec("COMMIT");
        return { ok: true, duplicate: true };
      }

      applySubscriptionStateInTx({
        uid: target.uid,
        subscriptionId,
        customerId: target.customerId,
        customerEmail: typeof invoice?.customer_email === "string" ? invoice.customer_email.trim() : null,
        planId: target.planId,
        status: "active",
        periodEndSec,
        cancelAtPeriodEnd: false,
        eventCreatedSec,
        livemodeInt,
        forceTerminalCanceled: false,
        atMs,
      });
      db.exec("COMMIT");
      return { ok: true, renewed: true, invoiceId };
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
  }

  async function handleInvoicePaymentFailed(invoice, eventCreatedSec, livemodeInt) {
    const explicitProduct = extractInvoiceProduct(invoice);
    if (explicitProduct !== null && explicitProduct !== PRODUCT_SLUG) {
      return { ok: true, ignored: "foreign_product" };
    }
    const subscriptionId = extractInvoiceSubscriptionId(invoice);
    if (!subscriptionId) return { ok: true, ignored: "non_subscription_invoice" };
    const customerId = extractStripeId(invoice?.customer);
    const subMeta =
      invoice?.parent?.subscription_details?.metadata ||
      invoice?.subscription_details?.metadata ||
      invoice?.metadata ||
      null;
    const target = await resolveSubscriptionTarget(subscriptionId, subMeta, customerId);
    if (!target.owned) return { ok: true, ignored: "foreign_product" };

    const atMs = nowFn();
    db.exec("BEGIN IMMEDIATE");
    try {
      if (isDeletedUser(target.uid)) {
        db.exec("COMMIT");
        return { ok: true, ignored: "deleted_user" };
      }
      applySubscriptionStateInTx({
        uid: target.uid,
        subscriptionId,
        customerId: target.customerId,
        customerEmail: null,
        planId: target.planId,
        status: "past_due",
        periodEndSec: null,
        cancelAtPeriodEnd: false,
        eventCreatedSec,
        livemodeInt,
        forceTerminalCanceled: false,
        atMs,
      });
      db.exec("COMMIT");
      return { ok: true, status: "past_due" };
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
  }

  async function handleSubscriptionChange(subscription, eventType, eventCreatedSec, livemodeInt) {
    const explicitProduct = extractMetadataProduct(subscription?.metadata);
    if (explicitProduct !== null && explicitProduct !== PRODUCT_SLUG) {
      return { ok: true, ignored: "foreign_product" };
    }
    const subscriptionId = extractStripeId(subscription?.id);
    if (!subscriptionId) return { ok: true, ignored: "missing_subscription_id" };
    const customerId = extractStripeId(subscription?.customer);
    const target = await resolveSubscriptionTarget(subscriptionId, subscription?.metadata, customerId);
    if (!target.owned) return { ok: true, ignored: "foreign_product" };

    const isDeleted = eventType === "customer.subscription.deleted";
    const status = isDeleted ? "canceled" : (typeof subscription?.status === "string" ? subscription.status : "active");
    const periodEndSec = extractPositiveInt(subscription?.current_period_end);
    const cancelAtPeriodEnd = Boolean(subscription?.cancel_at_period_end);
    const atMs = nowFn();

    db.exec("BEGIN IMMEDIATE");
    try {
      if (isDeletedUser(target.uid)) {
        db.exec("COMMIT");
        return { ok: true, ignored: "deleted_user" };
      }
      applySubscriptionStateInTx({
        uid: target.uid,
        subscriptionId,
        customerId: target.customerId,
        customerEmail: null,
        planId: target.planId,
        status,
        periodEndSec,
        cancelAtPeriodEnd,
        eventCreatedSec,
        livemodeInt,
        forceTerminalCanceled: isDeleted,
        atMs,
      });
      db.exec("COMMIT");
      return { ok: true, status };
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
  }

  function handleRefundOrDispute(obj, eventType, eventId) {
    const explicitProduct = extractMetadataProduct(obj?.metadata);
    if (explicitProduct !== null && explicitProduct !== PRODUCT_SLUG) {
      return { ok: true, ignored: "foreign_product" };
    }
    const isDispute = eventType === "charge.dispute.created";
    const paymentIntentId = extractStripeId(obj?.payment_intent);
    const chargeId = isDispute ? extractStripeId(obj?.charge) : extractStripeId(obj?.id);

    let grant = null;
    if (paymentIntentId) {
      grant = db.prepare("SELECT checkout_session_id FROM stripe_credit_grants WHERE payment_intent_id = ?").get(paymentIntentId);
    }
    if (!grant && chargeId) {
      grant = db.prepare("SELECT checkout_session_id FROM stripe_credit_grants WHERE charge_id = ?").get(chargeId);
    }
    if (!grant) {
      return { ok: true, ignored: explicitProduct === PRODUCT_SLUG ? "grant_not_found" : "foreign_product" };
    }

    const atMs = nowFn();
    const isoNow = new Date(atMs).toISOString();
    const reason = isDispute ? "stripe_dispute" : "stripe_refund";
    const incomingAmount = extractPositiveInt(obj?.amount) || 0;
    const incomingAmountRefunded = Math.max(0, Math.trunc(Number(obj?.amount_refunded || 0)) || 0);

    db.exec("BEGIN IMMEDIATE");
    try {
      const fresh = db.prepare("SELECT * FROM stripe_credit_grants WHERE checkout_session_id = ?").get(grant.checkout_session_id);
      if (!fresh) {
        db.exec("COMMIT");
        return { ok: true, reclaimed: 0 };
      }

      const totalAmount = incomingAmount || fresh.amount_total || 0;
      const recordedAmountRefunded = Math.max(0, Number(fresh.amount_refunded || 0));
      let nextAmountRefunded = Math.max(recordedAmountRefunded, incomingAmountRefunded);
      let targetReclaimed = fresh.credits_reclaimed;
      let nextStatus = fresh.status;

      if (isDispute || fresh.status === "disputed") {
        targetReclaimed = fresh.credits_granted;
        nextStatus = "disputed";
        if (totalAmount > 0) nextAmountRefunded = Math.max(nextAmountRefunded, totalAmount);
      } else if (fresh.status === "refunded" || obj?.refunded === true || (totalAmount > 0 && nextAmountRefunded >= totalAmount)) {
        targetReclaimed = fresh.credits_granted;
        nextStatus = "refunded";
        if (totalAmount > 0) nextAmountRefunded = Math.max(nextAmountRefunded, totalAmount);
      } else if (totalAmount > 0 && nextAmountRefunded > 0) {
        targetReclaimed = Math.max(
          fresh.credits_reclaimed,
          Math.min(fresh.credits_granted, Math.floor((fresh.credits_granted * nextAmountRefunded) / totalAmount))
        );
        nextStatus = "partially_refunded";
      } else {
        db.exec("COMMIT");
        return { ok: true, reclaimed: 0, status: fresh.status };
      }

      const deltaReclaim = Math.max(0, targetReclaimed - fresh.credits_reclaimed);
      const nextReclaimed = Math.min(fresh.credits_granted, fresh.credits_reclaimed + deltaReclaim);

      db.prepare(
        `UPDATE stripe_credit_grants
         SET credits_reclaimed = ?,
             amount_refunded = ?,
             status = ?,
             charge_id = COALESCE(charge_id, ?),
             revoked_reason = CASE WHEN ? IN ('refunded', 'disputed') OR revoked_reason IS NULL THEN ? ELSE revoked_reason END,
             revoked_at = COALESCE(revoked_at, ?),
             updated_at = ?
         WHERE checkout_session_id = ?`
      ).run(nextReclaimed, nextAmountRefunded, nextStatus, chargeId, nextStatus, reason, isoNow, isoNow, fresh.checkout_session_id);

      let actualDeducted = 0;
      if (deltaReclaim > 0) {
        const curCredits = db.prepare("SELECT free_credits, paid_credits FROM user_credits WHERE uid = ?").get(fresh.uid);
        if (curCredits) {
          actualDeducted = Math.min(curCredits.paid_credits, deltaReclaim);
          const nextPaid = Math.max(0, curCredits.paid_credits - deltaReclaim);
          db.prepare(
            "UPDATE user_credits SET paid_credits = ?, updated_at = ? WHERE uid = ?"
          ).run(nextPaid, isoNow, fresh.uid);
          const after = db.prepare("SELECT free_credits, paid_credits FROM user_credits WHERE uid = ?").get(fresh.uid);
          db.prepare(
            "INSERT INTO credit_ledger (uid, delta_free, delta_paid, balance_free, balance_paid, reason, ref_id, created_at) VALUES (?, 0, ?, ?, ?, ?, ?, ?)"
          ).run(fresh.uid, -actualDeducted, after.free_credits, after.paid_credits, reason, eventId || fresh.checkout_session_id, isoNow);
        }
      }
      const hasPaidAfter = recomputeHasPaidInTx(fresh.uid, atMs);
      db.exec("COMMIT");
      return {
        ok: true,
        revoked: nextStatus === "refunded" || nextStatus === "disputed",
        status: nextStatus,
        reclaimed: deltaReclaim,
        deductedFromBalance: actualDeducted,
        hasPaid: Boolean(hasPaidAfter),
      };
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
  }

  async function handleWebhook(rawBodyBytes, sigHeader) {
    const nowSec = Math.floor(nowFn() / 1000);
    const sigCheck = verifyStripeWebhookSignature(rawBodyBytes, sigHeader, webhookSecrets, nowSec);
    if (!sigCheck.ok) {
      throw failure(sigCheck.status, sigCheck.error, sigCheck.message);
    }

    let event;
    try {
      const text = Buffer.isBuffer(rawBodyBytes) ? rawBodyBytes.toString("utf8") : Buffer.from(rawBodyBytes).toString("utf8");
      event = JSON.parse(text);
    } catch {
      throw failure(400, "bad_json", "Invalid webhook JSON payload.");
    }
    if (!event || typeof event !== "object" || typeof event.type !== "string" || typeof event.livemode !== "boolean" || !event.data || typeof event.data.object !== "object") {
      throw failure(400, "invalid_webhook_event", "Invalid Stripe webhook event structure.");
    }

    // HM-4: Mode-agreement gate BEFORE any SQLite write!
    const obj = event.data.object;
    const eventLivemode = event.livemode;
    const objLivemodeDisagrees = typeof obj?.livemode === "boolean" && obj.livemode !== eventLivemode;
    if (mode === "unconfigured" || eventLivemode !== serverLivemode || objLivemodeDisagrees) {
      throw failure(503, "billing_mode_transition", "Stripe livemode does not match server billing mode.");
    }

    const eventCreatedSec = extractPositiveInt(event.created) || nowSec;
    const livemodeInt = eventLivemode ? 1 : 0;

    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded":
        return fulfillCheckoutSession(obj, eventCreatedSec, { throwOnTransientSubLookup: true });
      case "invoice.paid":
        return handleInvoicePaid(obj, eventCreatedSec, livemodeInt);
      case "invoice.payment_failed":
        return handleInvoicePaymentFailed(obj, eventCreatedSec, livemodeInt);
      case "customer.subscription.updated":
      case "customer.subscription.deleted":
        return handleSubscriptionChange(obj, event.type, eventCreatedSec, livemodeInt);
      case "charge.refunded":
      case "charge.dispute.created":
        return handleRefundOrDispute(obj, event.type, extractStripeId(event.id));
      default:
        return { ok: true, ignored: "unhandled_event_type" };
    }
  }

  return {
    productSlug: PRODUCT_SLUG,
    mode,
    plans: BILLING_PLANS,
    getConfig,
    hasCustomerForUser: uid => Boolean(getCustomerIdForUser(uid)),
    createCheckoutSession,
    createPortalSession,
    reconcileCheckoutSession,
    handleWebhook,
    fulfillCheckoutSession,
  };
}

module.exports = {
  PRODUCT_SLUG,
  CHECKOUT_DISPLAY_NAME,
  BILLING_PLANS,
  PLAN_ORDER,
  PRO_RENEWAL_GRACE_MS,
  getPublicPlans,
  getNeutralUpgradeOptions,
  ensureStripeBillingSchema,
  verifyStripeWebhookSignature,
  isStripeLinkUnavailableError,
  isCheckoutNameRejected,
  createStripeBilling,
};
