"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const { CONSENT_VERSION } = require("../lib/auth");
const {
  PRODUCT_SLUG,
  BILLING_PLANS,
  verifyStripeWebhookSignature,
  isStripeLinkUnavailableError,
  isCheckoutNameRejected,
} = require("../lib/stripe-billing");

const ROOT = path.join(__dirname, "..");
const AXE_PATH = path.join(ROOT, "tests/fixtures/axe-core/axe.min.js");
const WEBHOOK_SECRET = "whsec_test_leanritual_primary_0123456789";
const WEBHOOK_SECRET_PREV = "whsec_test_leanritual_previous_9876543210";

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

function signStripeWebhook(payloadObj, secret = WEBHOOK_SECRET, timestampSec = Math.floor(Date.now() / 1000)) {
  const rawBody = Buffer.from(JSON.stringify(payloadObj), "utf8");
  const signedPayload = Buffer.concat([Buffer.from(`${timestampSec}.`, "utf8"), rawBody]);
  const sig = crypto.createHmac("sha256", secret).update(signedPayload).digest("hex");
  return { rawBody, header: `t=${timestampSec},v1=${sig}` };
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

function createMockStripeServer() {
  const requests = [];
  const sessions = new Map();
  const subscriptions = new Map();
  let rejectLink = false;
  let rejectBranding = false;
  let failSubLookupStatus = 0;
  let sessionSeq = 0;

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    let raw = "";
    req.on("data", c => { raw += c; });
    req.on("end", () => {
      const form = new URLSearchParams(raw);
      const rec = {
        method: req.method,
        path: u.pathname,
        query: Object.fromEntries(u.searchParams.entries()),
        auth: req.headers.authorization || "",
        form: Object.fromEntries(form.entries()),
      };
      requests.push(rec);

      if (u.pathname === "/v1/checkout/sessions" && req.method === "POST") {
        if (rejectBranding && form.has("branding_settings[display_name]")) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            error: {
              type: "invalid_request_error",
              param: "branding_settings[display_name]",
              message: "Received unknown parameter: branding_settings[display_name]",
            },
          }));
          return;
        }
        if (form.has("payment_method_types[0]") || form.has("payment_method_types")) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            error: {
              type: "invalid_request_error",
              param: "payment_method_types",
              message: "The `payment_method_types` parameter is no longer supported when creating a Checkout Session. Use `allowed_payment_method_types`.",
            },
          }));
          return;
        }
        if (rejectLink && form.get("allowed_payment_method_types[1]") === "link") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            error: {
              type: "invalid_request_error",
              param: "allowed_payment_method_types[1]",
              message: "The payment method type 'link' is invalid or not activated for this account.",
            },
          }));
          return;
        }

        const isLive = rec.auth.includes("sk_live_");
        const id = `cs_${isLive ? "live" : "test"}_mock_${++sessionSeq}`;
        const mode = form.get("mode");
        const planId = form.get("metadata[plan_id]");
        const uid = form.get("metadata[user_id]");
        const product = form.get("metadata[product]");
        const amountTotal = Number(form.get("line_items[0][price_data][unit_amount]") || 0);
        const currency = form.get("line_items[0][price_data][currency]") || "usd";
        const customerId = form.get("customer") || `cus_mock_${uid}`;
        const piId = mode === "payment" ? `pi_mock_${sessionSeq}` : null;
        const subId = mode === "subscription" ? `sub_mock_${sessionSeq}` : null;
        const periodEnd = Math.floor(Date.now() / 1000) + (planId === "pro_yearly" ? 365 : 30) * 86400;

        if (subId) {
          subscriptions.set(subId, {
            id: subId,
            object: "subscription",
            customer: customerId,
            status: "active",
            livemode: isLive,
            current_period_end: periodEnd,
            cancel_at_period_end: false,
            metadata: { product, user_id: uid, plan_id: planId },
          });
        }

        const sessionObj = {
          id,
          object: "checkout.session",
          url: `https://checkout.stripe.com/c/pay/${id}`,
          livemode: isLive,
          mode,
          status: "complete",
          payment_status: "paid",
          amount_total: amountTotal,
          currency,
          customer: customerId,
          customer_email: form.get("customer_email") || null,
          payment_intent: piId,
          subscription: subId ? subscriptions.get(subId) : null,
          metadata: { product, user_id: uid, plan_id: planId },
        };
        sessions.set(id, sessionObj);

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(sessionObj));
        return;
      }

      const getSess = u.pathname.match(/^\/v1\/checkout\/sessions\/([^/]+)$/);
      if (getSess && req.method === "GET") {
        const s = sessions.get(decodeURIComponent(getSess[1]));
        if (!s) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { type: "invalid_request_error", message: "No such checkout.session" } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(s));
        return;
      }

      const getSub = u.pathname.match(/^\/v1\/subscriptions\/([^/]+)$/);
      if (getSub && req.method === "GET") {
        if (failSubLookupStatus) {
          res.writeHead(failSubLookupStatus, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { type: "api_error", message: "Simulated Stripe outage" } }));
          return;
        }
        const sub = subscriptions.get(decodeURIComponent(getSub[1]));
        if (!sub) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { type: "invalid_request_error", message: "No such subscription" } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(sub));
        return;
      }

      if (u.pathname === "/v1/billing_portal/sessions" && req.method === "POST") {
        const cust = form.get("customer");
        const returnUrl = form.get("return_url");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id: `bps_mock_${++sessionSeq}`,
          object: "billing_portal.session",
          customer: cust,
          return_url: returnUrl,
          url: `https://billing.stripe.com/p/session/mock_${cust}`,
        }));
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not_found" } }));
    });
  });

  return {
    server,
    requests,
    sessions,
    subscriptions,
    setRejectLink(v) { rejectLink = Boolean(v); },
    setRejectBranding(v) { rejectBranding = Boolean(v); },
    setFailSubLookupStatus(code) { failSubLookupStatus = Number(code) || 0; },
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
  let calls = 0;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", c => { raw += c; });
    req.on("end", () => {
      calls++;
      let body = {};
      try { body = JSON.parse(raw); } catch {}
      const prompt = JSON.stringify(body.messages || []);
      let content = '{"kcal":540,"protein":45,"carbs":52,"fat":14,"items":[{"name":"Grilled chicken bowl","amount":"1 bowl"}]}';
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
        usage: { prompt_tokens: 70, completion_tokens: 35 },
      }));
    });
  });
  return {
    server,
    getCalls: () => calls,
    async start() {
      await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
      return `http://127.0.0.1:${server.address().port}`;
    },
    async close() {
      await new Promise(resolve => server.close(resolve));
    },
  };
}

async function startTestServer(t, { stripeApiBase = "", aiUpstreamBase = "", extraEnv = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ritual-billing-"));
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
    AUTH_SECRET: "stripe-billing-test-secret-0123456789abcdef",
    COOKIE_SECURE: "0",
    MAIL_MODE: "file",
    AI_PROVIDER: "gemini",
    GEMINI_API_KEY: aiUpstreamBase ? "mock-gemini-key" : "",
    OPENROUTER_API_KEY: "",
    STRIPE_SECRET_KEY: stripeApiBase ? "sk_test_mock_leanritual_000000000000" : "",
    STRIPE_WEBHOOK_SECRET: stripeApiBase ? `${WEBHOOK_SECRET},${WEBHOOK_SECRET_PREV}` : "",
    STRIPE_API_BASE_URL: stripeApiBase,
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

async function createVerifiedUser(srv, email, name = "Billing User") {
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
  const signup = await req("/api/auth/sign-up/email", {
    email,
    name,
    password: "billing-test-password-123",
    callbackURL: "/?verified=1",
    consentTerms: true,
    consentSensitiveCrossBorder: true,
    agreedConsentVersion: CONSENT_VERSION,
  });
  assert.equal(signup.status, 200, await signup.clone().text());
  const uid = (await signup.json()).user.id;
  const cookie = extractCookieJar("", signup);
  const mail = readMailFiles(srv.dir).find(m => m.to === email && m.kind === "verify");
  assert.ok(mail, "verification email created");
  const ver = await fetch(mail.url, { redirect: "manual", headers: { cookie } });
  assert.equal(ver.status, 302);
  return { uid, cookie, req };
}

test("unit: Stripe signature verification, Link/branding error heuristics, and single-source-of-truth pricing", () => {
  assert.equal(PRODUCT_SLUG, "lean-ritual");
  assert.equal(BILLING_PLANS.starter_100.amountCents, 100);
  assert.equal(BILLING_PLANS.starter_100.credits, 100);
  assert.equal(BILLING_PLANS.pack_600.amountCents, 490);
  assert.equal(BILLING_PLANS.pack_600.credits, 600);
  assert.equal(BILLING_PLANS.pack_600.defaultSelected, true);
  assert.equal(BILLING_PLANS.pro_monthly.amountCents, 499);
  assert.equal(BILLING_PLANS.pro_monthly.interval, "month");
  assert.equal(BILLING_PLANS.pro_yearly.amountCents, 3900);
  assert.equal(BILLING_PLANS.pro_yearly.interval, "year");

  const nowSec = 1798400000;
  const payload = { id: "evt_unit_1", type: "checkout.session.completed", livemode: false, data: { object: {} } };
  const { rawBody, header } = signStripeWebhook(payload, WEBHOOK_SECRET, nowSec);

  assert.equal(verifyStripeWebhookSignature(rawBody, header, WEBHOOK_SECRET, nowSec).ok, true);
  // Multi-secret overlap accepts previous secret too
  const { rawBody: rawPrev, header: hdrPrev } = signStripeWebhook(payload, WEBHOOK_SECRET_PREV, nowSec);
  assert.equal(verifyStripeWebhookSignature(rawPrev, hdrPrev, `${WEBHOOK_SECRET},${WEBHOOK_SECRET_PREV}`, nowSec).ok, true);
  // Tampered payload rejected
  assert.equal(verifyStripeWebhookSignature(Buffer.from(rawBody.toString("utf8") + " "), header, WEBHOOK_SECRET, nowSec).ok, false);
  // Expired timestamp (>300s) rejected
  const expired = verifyStripeWebhookSignature(rawBody, header, WEBHOOK_SECRET, nowSec + 301);
  assert.equal(expired.ok, false);
  assert.equal(expired.error, "stripe_signature_expired");

  // HM-9 fallback detectors
  assert.equal(isStripeLinkUnavailableError(400, {
    error: { type: "invalid_request_error", param: "allowed_payment_method_types[1]", message: "The payment method type 'link' is invalid." },
  }), true);
  assert.equal(isStripeLinkUnavailableError(400, {
    error: { type: "invalid_request_error", param: "success_url", message: "Invalid checkout link URL." },
  }), false);
  assert.equal(isCheckoutNameRejected(400, {
    error: { type: "invalid_request_error", param: "branding_settings[display_name]", message: "Unknown param" },
  }), true);
});

test("HTTP E2E: all 4 plans, HM-9 card/Link & branding fallback, HM-4 cross-product & 503 livemode gate, idempotent reconcile+webhook race, HM-6 $1 cap lift, HM-2 Pro stacking & renewal, HM-3 refunds & disputes, HM-7 portal", { timeout: 90000 }, async t => {
  const mockStripe = createMockStripeServer();
  const stripeApiBase = await mockStripe.start();
  t.after(() => mockStripe.close());

  const mockAi = createMockAiUpstream();
  const aiUpstreamBase = await mockAi.start();
  t.after(() => mockAi.close());

  const srv = await startTestServer(t, { stripeApiBase, aiUpstreamBase });

  const sendWebhook = async (eventObj, { secret = WEBHOOK_SECRET, badSig = false, timestampSec = Math.floor(Date.now() / 1000) } = {}) => {
    const { rawBody, header } = signStripeWebhook(eventObj, secret, timestampSec);
    return fetch(srv.base + "/api/stripe/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Stripe-Signature": badSig ? `t=${timestampSec},v1=${"0".repeat(64)}` : header,
      },
      body: rawBody,
    });
  };

  // 1. /api/billing/config exposes single-source-of-truth pricing with zero secrets
  const cfgRes = await fetch(srv.base + "/api/billing/config");
  assert.equal(cfgRes.status, 200);
  const cfg = await cfgRes.json();
  assert.equal(cfg.ok, true);
  assert.equal(cfg.product, "lean-ritual");
  assert.equal(cfg.mode, "test");
  assert.equal(cfg.billing_enabled, true);
  assert.equal(cfg.webhook_configured, true);
  assert.equal(cfg.schema_ready, true);
  assert.equal(cfg.plans.length, 4);
  assert.equal(cfg.plans.find(p => p.defaultSelected).id, "pack_600");
  assert.ok(!JSON.stringify(cfg).includes("sk_test_") && !JSON.stringify(cfg).includes("whsec_"));

  // 2. Create two verified users
  const u1 = await createVerifiedUser(srv, "buyer1@example.com", "Buyer One");
  const u2 = await createVerifiedUser(srv, "buyer2@example.com", "Buyer Two");

  // 3. Checkout creation for all 4 plans + metadata[product]="lean-ritual" + safe redirect URL (ignores forged Host/Origin)
  for (const planId of ["starter_100", "pack_600", "pro_monthly", "pro_yearly"]) {
    const beforeLen = mockStripe.requests.length;
    const res = await fetch(srv.base + "/api/billing/checkout", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Bojin": "1",
        Origin: "https://evil.example",
        cookie: u1.cookie,
      },
      body: JSON.stringify({ plan: planId, lang: "en" }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.plan, planId);
    assert.match(data.checkoutUrl, /^https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_/);

    const stripeReq = mockStripe.requests[beforeLen];
    assert.equal(stripeReq.form["metadata[product]"], "lean-ritual");
    assert.equal(stripeReq.form["metadata[user_id]"], u1.uid);
    assert.equal(stripeReq.form["metadata[plan_id]"], planId);
    assert.equal(stripeReq.form["allowed_payment_method_types[0]"], "card");
    assert.equal(stripeReq.form["allowed_payment_method_types[1]"], "link");
    assert.equal(stripeReq.form["branding_settings[display_name]"], "Lean Ritual");
    assert.equal(stripeReq.form["success_url"], `${srv.base}/?checkout=success&session_id={CHECKOUT_SESSION_ID}`);
    assert.equal(stripeReq.form["cancel_url"], `${srv.base}/?checkout=canceled`);
    if (planId.startsWith("pro_")) {
      assert.equal(stripeReq.form["subscription_data[metadata][product]"], "lean-ritual");
      assert.equal(stripeReq.form["subscription_data[metadata][user_id]"], u1.uid);
      assert.equal(stripeReq.form["subscription_data[metadata][plan_id]"], planId);
    } else {
      assert.equal(stripeReq.form["payment_intent_data[metadata][product]"], "lean-ritual");
      assert.equal(stripeReq.form["payment_intent_data[metadata][user_id]"], u1.uid);
      assert.equal(stripeReq.form["payment_intent_data[metadata][plan_id]"], planId);
    }
  }

  // 4. HM-9 graceful fallback when Stripe rejects branding_settings AND link
  mockStripe.setRejectBranding(true);
  mockStripe.setRejectLink(true);
  const fbBefore = mockStripe.requests.length;
  const fbRes = await u1.req("/api/billing/checkout", { plan: "starter_100", lang: "en" }, u1.cookie);
  assert.equal(fbRes.status, 200);
  const fbCalls = mockStripe.requests.slice(fbBefore);
  assert.equal(fbCalls.length, 3, "retried dropping branding_settings then link");
  assert.equal(fbCalls[2].form["allowed_payment_method_types[0]"], "card");
  assert.equal(fbCalls[2].form["allowed_payment_method_types[1]"], undefined);
  assert.equal(fbCalls[2].form["branding_settings[display_name]"], undefined);
  mockStripe.setRejectBranding(false);
  mockStripe.setRejectLink(false);

  // 5. HM-4 Webhook bad signature (400), expired timestamp (400), livemode mismatch (503, 0 DB writes), foreign product (200 ignored, 0 DB writes)
  const badSigRes = await sendWebhook({
    id: "evt_bad_sig",
    type: "checkout.session.completed",
    livemode: false,
    data: { object: { id: "cs_test_bad", mode: "payment", payment_status: "paid", currency: "usd", metadata: { product: "lean-ritual", user_id: u1.uid, plan_id: "starter_100" } } },
  }, { badSig: true });
  assert.equal(badSigRes.status, 400);

  const expiredRes = await sendWebhook({
    id: "evt_expired",
    type: "checkout.session.completed",
    livemode: false,
    data: { object: { id: "cs_test_exp", mode: "payment", payment_status: "paid", currency: "usd", metadata: { product: "lean-ritual", user_id: u1.uid, plan_id: "starter_100" } } },
  }, { timestampSec: Math.floor(Date.now() / 1000) - 400 });
  assert.equal(expiredRes.status, 400);

  const liveMismatchRes = await sendWebhook({
    id: "evt_live_mismatch",
    type: "checkout.session.completed",
    livemode: true,
    data: { object: { id: "cs_live_1", livemode: true, mode: "payment", payment_status: "paid", currency: "usd", metadata: { product: "lean-ritual", user_id: u1.uid, plan_id: "pack_600" } } },
  });
  assert.equal(liveMismatchRes.status, 503);
  assert.equal((await liveMismatchRes.json()).error, "billing_mode_transition");

  const foreignRes = await sendWebhook({
    id: "evt_foreign_rg",
    type: "checkout.session.completed",
    livemode: false,
    data: { object: { id: "cs_test_rg_1", livemode: false, mode: "payment", payment_status: "paid", currency: "usd", metadata: { product: "reviewgate", user_id: u1.uid, plan_id: "pack_600" } } },
  });
  assert.equal(foreignRes.status, 200);
  assert.equal((await foreignRes.json()).ignored, "foreign_product");

  const meAfterGuards = await (await u1.req("/api/me", undefined, u1.cookie)).json();
  assert.equal(meAfterGuards.aiCredits.paidCredits, 0, "0 DB writes from rejected/ignored webhooks");
  assert.equal(meAfterGuards.aiCredits.hasPaid, false);

  // 6. HM-6: Hit 12/12 free daily cap, then buy $1 starter_100 via simultaneous reconcile + webhook race -> grants +100 strictly ONCE and call #13 succeeds immediately!
  for (let i = 0; i < 12; i++) {
    const r = await u1.req("/api/ai", { messages: [{ content: `free meal ${i}` }], json: true, purpose: "ai_meal" }, u1.cookie);
    assert.equal(r.status, 200);
  }
  const capped = await u1.req("/api/ai", { messages: [{ content: "call 13" }], json: true, purpose: "ai_meal" }, u1.cookie);
  assert.equal(capped.status, 429);
  const cappedJson = await capped.json();
  assert.equal(cappedJson.error, "free_credit_daily_cap");
  assert.ok(Array.isArray(cappedJson.upgrade_options) && cappedJson.upgrade_options.length === 4, "HM-8 neutral upgrade_options present on 429");

  const starterCheckout = await (await u1.req("/api/billing/checkout", { plan: "starter_100", lang: "en" }, u1.cookie)).json();
  const starterSession = mockStripe.sessions.get(starterCheckout.sessionId);

  // User 2 cannot reconcile User 1's checkout session
  const stolenRec = await u2.req("/api/billing/reconcile", { sessionId: starterCheckout.sessionId }, u2.cookie);
  assert.equal(stolenRec.status, 403);

  // Simultaneous reconcile + webhook race!
  const [recRes, whRes] = await Promise.all([
    u1.req("/api/billing/reconcile", { sessionId: starterCheckout.sessionId }, u1.cookie),
    sendWebhook({
      id: "evt_starter_completed",
      type: "checkout.session.completed",
      livemode: false,
      data: { object: starterSession },
    }),
  ]);
  assert.equal(recRes.status, 200);
  assert.equal(whRes.status, 200);

  // Replay webhook again with previous signing secret (dual-secret rotation overlap!)
  const replayWh = await sendWebhook({
    id: "evt_starter_completed_replay",
    type: "checkout.session.completed",
    livemode: false,
    data: { object: starterSession },
  }, { secret: WEBHOOK_SECRET_PREV });
  assert.equal(replayWh.status, 200);

  const meAfterStarter = await (await u1.req("/api/me", undefined, u1.cookie)).json();
  assert.equal(meAfterStarter.aiCredits.freeCredits, 88);
  assert.equal(meAfterStarter.aiCredits.paidCredits, 100, "reconcile + webhook race granted +100 strictly once");
  assert.equal(meAfterStarter.aiCredits.hasPaid, true);
  assert.equal(meAfterStarter.aiCredits.hasBillingPortal, true);

  // HM-6: Call #13 in the EXACT same minute succeeds immediately!
  const call13 = await u1.req("/api/ai", { messages: [{ content: "call 13 after $1" }], json: true, purpose: "ai_meal" }, u1.cookie);
  assert.equal(call13.status, 200, "HM-6: $1 purchase lifts 12/day free pacing cap immediately");

  // HM-7: Billing Portal works for paying user and returns 404 for non-paying user
  const portalOk = await u1.req("/api/billing/portal", { lang: "en" }, u1.cookie);
  assert.equal(portalOk.status, 200);
  assert.match((await portalOk.json()).url, /^https:\/\/billing\.stripe\.com\/p\/session\//);
  const portal404 = await u2.req("/api/billing/portal", { lang: "en" }, u2.cookie);
  assert.equal(portal404.status, 404);
  assert.equal((await portal404.json()).error, "no_billing_customer");

  // 7. HM-2: Credit pack stacking (80 free + 600 paid) + Pro monthly upgrade + AI calls (0 pack credits deducted) + invoice.paid renewal (deduped) + subscription cancel (80 free + 600 paid 100% intact!)
  const bojinDb = new DatabaseSync(path.join(srv.dir, "bojin.db"));
  bojinDb.prepare("UPDATE user_credits SET free_credits = 80 WHERE uid = ?").run(u2.uid);

  const packCheckout = await (await u2.req("/api/billing/checkout", { plan: "pack_600", lang: "en" }, u2.cookie)).json();
  const packSession = mockStripe.sessions.get(packCheckout.sessionId);
  assert.equal((await sendWebhook({
    id: "evt_u2_pack600",
    type: "checkout.session.completed",
    livemode: false,
    data: { object: packSession },
  })).status, 200);

  let u2Me = await (await u2.req("/api/me", undefined, u2.cookie)).json();
  assert.equal(u2Me.aiCredits.freeCredits, 80);
  assert.equal(u2Me.aiCredits.paidCredits, 600);

  const proCheckout = await (await u2.req("/api/billing/checkout", { plan: "pro_monthly", lang: "en" }, u2.cookie)).json();
  const proSession = mockStripe.sessions.get(proCheckout.sessionId);
  const subId = proSession.subscription.id;
  assert.equal((await sendWebhook({
    id: "evt_u2_pro_start",
    type: "checkout.session.completed",
    livemode: false,
    data: { object: proSession },
  })).status, 200);

  u2Me = await (await u2.req("/api/me", undefined, u2.cookie)).json();
  assert.equal(u2Me.aiCredits.proActive, true);
  assert.equal(u2Me.aiCredits.proPlan, "pro_monthly");
  assert.equal(u2Me.aiCredits.freeCredits, 80, "HM-2: free credits preserved on Pro upgrade");
  assert.equal(u2Me.aiCredits.paidCredits, 600, "HM-2: paid pack credits preserved on Pro upgrade");

  // Make 3 AI calls while Pro is active -> 0 credits deducted!
  for (let i = 0; i < 3; i++) {
    assert.equal((await u2.req("/api/ai", { messages: [{ content: `pro call ${i}` }], json: true, purpose: "ai_meal" }, u2.cookie)).status, 200);
  }
  u2Me = await (await u2.req("/api/me", undefined, u2.cookie)).json();
  assert.equal(u2Me.aiCredits.freeCredits, 80);
  assert.equal(u2Me.aiCredits.paidCredits, 600);

  // Next-month invoice.paid renewal extends proExpiresAt and preserves 80 free + 600 paid; replay is deduped!
  const nextMonthEnd = Math.floor(Date.now() / 1000) + 65 * 86400;
  const invPayload = {
    id: "evt_u2_inv_paid_1",
    type: "invoice.paid",
    livemode: false,
    created: Math.floor(Date.now() / 1000) + 10,
    data: {
      object: {
        id: "in_mock_u2_month2",
        livemode: false,
        customer: proSession.customer,
        subscription: subId,
        billing_reason: "subscription_cycle",
        lines: { data: [{ period: { end: nextMonthEnd }, metadata: { product: "lean-ritual", user_id: u2.uid, plan_id: "pro_monthly" } }] },
      },
    },
  };
  const inv1 = await sendWebhook(invPayload);
  assert.equal(inv1.status, 200);
  assert.equal((await inv1.json()).renewed, true);

  const invReplay = await sendWebhook({ ...invPayload, id: "evt_u2_inv_paid_replay" });
  assert.equal(invReplay.status, 200);
  assert.equal((await invReplay.json()).duplicate, true);

  u2Me = await (await u2.req("/api/me", undefined, u2.cookie)).json();
  assert.equal(u2Me.aiCredits.proActive, true);
  assert.equal(u2Me.aiCredits.freeCredits, 80, "HM-2: free credits intact after invoice.paid renewal");
  assert.equal(u2Me.aiCredits.paidCredits, 600, "HM-2: paid pack credits intact after invoice.paid renewal");

  // Cancel Pro (customer.subscription.deleted) -> Pro ends, 80 free + 600 paid STILL 100% intact!
  const delSubRes = await sendWebhook({
    id: "evt_u2_sub_deleted",
    type: "customer.subscription.deleted",
    livemode: false,
    created: Math.floor(Date.now() / 1000) + 20,
    data: {
      object: {
        id: subId,
        livemode: false,
        customer: proSession.customer,
        status: "canceled",
        metadata: { product: "lean-ritual", user_id: u2.uid, plan_id: "pro_monthly" },
      },
    },
  });
  assert.equal(delSubRes.status, 200);

  // Stale/late update cannot resurrect terminal_canceled subscription
  await sendWebhook({
    id: "evt_u2_sub_late_active",
    type: "customer.subscription.updated",
    livemode: false,
    created: Math.floor(Date.now() / 1000) + 25,
    data: {
      object: {
        id: subId,
        livemode: false,
        customer: proSession.customer,
        status: "active",
        metadata: { product: "lean-ritual", user_id: u2.uid, plan_id: "pro_monthly" },
      },
    },
  });

  u2Me = await (await u2.req("/api/me", undefined, u2.cookie)).json();
  assert.equal(u2Me.aiCredits.proActive, false, "terminal_canceled stays canceled");
  assert.equal(u2Me.aiCredits.freeCredits, 80, "HM-2: 80 free credits intact after cancel");
  assert.equal(u2Me.aiCredits.paidCredits, 600, "HM-2: 600 paid credits intact after cancel");
  assert.equal(u2Me.aiCredits.hasPaid, true);

  // 8. HM-3: Partial refund (does not over-revoke), full refund (reclaims remaining & sets has_paid=0 -> 402), and charge.dispute.created!
  // Zero out u2 free_credits so we verify fail-closed 402 once paid pack is refunded
  bojinDb.prepare("UPDATE user_credits SET free_credits = 0 WHERE uid = ?").run(u2.uid);

  // 50% partial refund of pack_600 ($2.45 of $4.90) -> reclaims 300, leaves 300 intact
  const partialRef = await sendWebhook({
    id: "evt_u2_partial_refund",
    type: "charge.refunded",
    livemode: false,
    data: {
      object: {
        id: "ch_mock_u2_pack600",
        livemode: false,
        payment_intent: packSession.payment_intent,
        amount: 490,
        amount_refunded: 245,
        refunded: false,
        metadata: { product: "lean-ritual", user_id: u2.uid, plan_id: "pack_600" },
      },
    },
  });
  assert.equal(partialRef.status, 200);
  u2Me = await (await u2.req("/api/me", undefined, u2.cookie)).json();
  assert.equal(u2Me.aiCredits.paidCredits, 300, "HM-3: partial refund reclaims proportional 300, never over-revokes");
  assert.equal(u2Me.aiCredits.hasPaid, true);

  // Remaining 50% refunded (full refund $4.90/$4.90) -> reclaims remaining 300, paidCredits=0, hasPaid=false -> 402!
  const fullRef = await sendWebhook({
    id: "evt_u2_full_refund",
    type: "charge.refunded",
    livemode: false,
    data: {
      object: {
        id: "ch_mock_u2_pack600",
        livemode: false,
        payment_intent: packSession.payment_intent,
        amount: 490,
        amount_refunded: 490,
        refunded: true,
        metadata: { product: "lean-ritual", user_id: u2.uid, plan_id: "pack_600" },
      },
    },
  });
  assert.equal(fullRef.status, 200);
  u2Me = await (await u2.req("/api/me", undefined, u2.cookie)).json();
  assert.equal(u2Me.aiCredits.paidCredits, 0);
  assert.equal(u2Me.aiCredits.hasPaid, false);

  const blocked402 = await u2.req("/api/ai", { messages: [{ content: "after refund" }], json: true, purpose: "ai_meal" }, u2.cookie);
  assert.equal(blocked402.status, 402);
  const blocked402Json = await blocked402.json();
  assert.equal(blocked402Json.error, "insufficient_credits");
  assert.ok(Array.isArray(blocked402Json.upgrade_options) && blocked402Json.upgrade_options.length === 4);
  // HM-8: verify neutral JSON payload has zero manipulative/behavioral-steering directives
  assert.doesNotMatch(JSON.stringify(blocked402Json), /ask the user|immediately continue|hurry|last chance|limited time/i);

  // Dispute on u1's starter_100 -> revokes paidCredits & hasPaid (with free_credits zeroed, fails closed with 402)
  bojinDb.prepare("UPDATE user_credits SET free_credits = 0 WHERE uid = ?").run(u1.uid);
  const disputeRes = await sendWebhook({
    id: "evt_u1_dispute",
    type: "charge.dispute.created",
    livemode: false,
    data: {
      object: {
        id: "dp_mock_u1_starter",
        livemode: false,
        charge: "ch_mock_u1_starter",
        payment_intent: starterSession.payment_intent,
        amount: 100,
        metadata: { product: "lean-ritual", user_id: u1.uid, plan_id: "starter_100" },
      },
    },
  });
  assert.equal(disputeRes.status, 200);
  const u1AfterDispute = await (await u1.req("/api/me", undefined, u1.cookie)).json();
  assert.equal(u1AfterDispute.aiCredits.paidCredits, 0);
  assert.equal(u1AfterDispute.aiCredits.hasPaid, false);
  const u1Blocked = await u1.req("/api/ai", { messages: [{ content: "after dispute" }], json: true, purpose: "ai_meal" }, u1.cookie);
  assert.equal(u1Blocked.status, 402);

  // HM-3 multi-pack safety: user buys starter_100 + pack_600; refunding starter_100 leaves pack_600 (600) & hasPaid=true intact!
  const mp1 = await (await u2.req("/api/billing/checkout", { plan: "starter_100", lang: "en" }, u2.cookie)).json();
  const mp2 = await (await u2.req("/api/billing/checkout", { plan: "pack_600", lang: "en" }, u2.cookie)).json();
  assert.equal((await sendWebhook({ id: "evt_mp1", type: "checkout.session.completed", livemode: false, data: { object: mockStripe.sessions.get(mp1.sessionId) } })).status, 200);
  assert.equal((await sendWebhook({ id: "evt_mp2", type: "checkout.session.completed", livemode: false, data: { object: mockStripe.sessions.get(mp2.sessionId) } })).status, 200);
  assert.equal((await sendWebhook({
    id: "evt_mp1_refund",
    type: "charge.refunded",
    livemode: false,
    data: {
      object: {
        id: "ch_mp1",
        livemode: false,
        payment_intent: mockStripe.sessions.get(mp1.sessionId).payment_intent,
        amount: 100,
        amount_refunded: 100,
        refunded: true,
        metadata: { product: "lean-ritual", user_id: u2.uid, plan_id: "starter_100" },
      },
    },
  })).status, 200);
  const u2AfterMp1Refund = await (await u2.req("/api/me", undefined, u2.cookie)).json();
  assert.equal(u2AfterMp1Refund.aiCredits.paidCredits, 600);
  assert.equal(u2AfterMp1Refund.aiCredits.hasPaid, true);

  // Shadow account is rejected from checkout (403 shadow_account_billing_blocked)
  const authDb = new DatabaseSync(path.join(srv.dir, "auth.sqlite"));
  authDb.prepare("UPDATE user SET isShadow = 1 WHERE id = ?").run(u1.uid);
  authDb.close();
  const shadowCo = await u1.req("/api/billing/checkout", { plan: "starter_100", lang: "en" }, u1.cookie);
  assert.equal(shadowCo.status, 403);
  assert.equal((await shadowCo.json()).error, "shadow_account_billing_blocked");

  bojinDb.close();
});

test("HTTP E2E: unconfigured billing fails gracefully with billing_enabled=false and 503 (never 500)", { timeout: 30000 }, async t => {
  const srv = await startTestServer(t, { stripeApiBase: "", aiUpstreamBase: "" });
  const cfg = await (await fetch(srv.base + "/api/billing/config")).json();
  assert.equal(cfg.ok, true);
  assert.equal(cfg.mode, "unconfigured");
  assert.equal(cfg.billing_enabled, false);
  assert.equal(cfg.live_ready, false);

  const u = await createVerifiedUser(srv, "unconf@example.com", "Unconf User");
  const co = await u.req("/api/billing/checkout", { plan: "pack_600", lang: "en" }, u.cookie);
  assert.equal(co.status, 503);
  assert.equal((await co.json()).error, "billing_not_configured");
});

test("Playwright E2E + axe-core (HM-1, HM-5, HM-7, HM-8): bilingual light/dark pricing modal at 390x844 & 1440x900, pre-402 draft preservation, cross-tab hot-refresh, and billing portal", { timeout: 120000 }, async t => {
  const pw = loadPlaywright();
  if (!pw) {
    assert.notEqual(process.env.REQUIRE_PLAYWRIGHT, "1", "Playwright Chromium is required when REQUIRE_PLAYWRIGHT=1");
    t.skip("Chromium Playwright not installed");
    return;
  }
  const axeSource = fs.readFileSync(AXE_PATH, "utf8");

  const mockStripe = createMockStripeServer();
  const stripeApiBase = await mockStripe.start();
  t.after(() => mockStripe.close());

  const mockAi = createMockAiUpstream();
  const aiUpstreamBase = await mockAi.start();
  t.after(() => mockAi.close());

  const srv = await startTestServer(t, { stripeApiBase, aiUpstreamBase });
  const u = await createVerifiedUser(srv, "pw-billing@example.com", "PW Buyer");

  // Seed profile so app lands directly in authenticated workspace, and zero free credits to exercise 402 flow!
  const putProfile = await u.req(
    `/api/doc?path=${encodeURIComponent(`data/users/${u.uid}/app/app/profile`)}`,
    {
      data: {
        sex: "m", age: 29, height: 176, weight: 74, weightUnit: "kg",
        steps: 9000, exp: "mid", stage: "cut", trainDays: [1, 3, 5],
        slot: "pm", equipment: "gym", startDate: "2026-12-01",
        injuries: [], supps: ["creatine"], guideDismissed: true, lang: "zh",
      },
    },
    u.cookie,
    "PUT"
  );
  assert.equal(putProfile.status, 200);

  const bojinDb = new DatabaseSync(path.join(srv.dir, "bojin.db"));
  bojinDb.prepare("UPDATE user_credits SET free_credits = 0 WHERE uid = ?").run(u.uid);
  bojinDb.close();

  const browser = await pw.chromium.launch({ executablePath: pw.executablePath, headless: true });
  t.after(() => browser.close());

  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  t.after(() => context.close());

  // Inject authenticated session cookie into browser context
  const cookiePairs = u.cookie.split(";").map(p => p.trim()).filter(Boolean).map(p => {
    const idx = p.indexOf("=");
    return { name: p.slice(0, idx), value: p.slice(idx + 1), url: srv.base };
  });
  await context.addCookies(cookiePairs);

  const page = await context.newPage();
  const consoleErrors = [];
  page.on("pageerror", err => consoleErrors.push(String(err)));
  page.on("console", msg => { if (msg.type() === "error") consoleErrors.push(msg.text()); });

  // Open a second tab (HM-5 cross-tab hot-refresh verification!)
  const page2 = await context.newPage();
  page2.on("pageerror", err => consoleErrors.push("tab2:" + String(err)));

  await page.goto(srv.base + "/", { waitUntil: "networkidle" });
  await page2.goto(srv.base + "/", { waitUntil: "networkidle" });

  // Navigate tab 2 to Me so we can watch its #account-ai-credits flip live from 0 -> 600 without reload!
  await page2.click('button[data-act="tab"][data-v="me"]');
  await page2.waitForSelector("#account-ai-credits");
  assert.match(await page2.textContent("#account-ai-credits"), /0/);

  // Navigate tab 1 to Meals, verify 0-credit notice + inline upgrade CTA, type unsaved meal draft!
  await page.click('button[data-act="tab"][data-v="food"]');
  await page.waitForSelector("#m-text");
  const mealDraft = "Chicken breast 200g + jasmine rice 180g + steamed broccoli";
  await page.fill("#m-text", mealDraft);

  // Open Billing Modal from inline 0-credit CTA on Meals
  await page.click('.ai-credit-notice button[data-act="billing-open"]');
  await page.waitForSelector("#billing-modal-dialog");

  // Verify $4.90 pack_600 is pre-selected/recommended alongside all 4 plans
  const recPlan = await page.getAttribute('[data-billing-plan="pack_600"]', "data-default-selected");
  assert.equal(recPlan, "true");
  for (const pid of ["pack_600", "starter_100", "pro_monthly", "pro_yearly"]) {
    assert.ok(await page.isVisible(`#billing-buy-${pid}`), `plan button visible: ${pid}`);
  }

  // Audit 390x844 zh light & dark + 1440x900 en light & dark (axe-core + 0px overflow)
  await assertNoHorizontalOverflow(page, "billing modal 390x844 zh light");
  await assertAxeClean(context, page, axeSource, "billing modal 390x844 zh light");

  await page.evaluate(() => { document.documentElement.setAttribute("data-theme", "dark"); });
  await assertNoHorizontalOverflow(page, "billing modal 390x844 zh dark");
  await assertAxeClean(context, page, axeSource, "billing modal 390x844 zh dark");

  // Switch to English & Desktop 1440x900
  await page.evaluate(() => { document.documentElement.setAttribute("data-theme", "light"); });
  await page.click("#billing-modal-close");
  await page.click('button[data-act="tab"][data-v="me"]');
  await page.click('button[data-act="lang"][data-v="en"]');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.click("#account-billing-open-btn");
  await page.waitForSelector("#billing-modal-dialog");
  assert.match(await page.textContent("#billing-modal-title"), /Add AI Credits or Go Pro/);
  await assertNoHorizontalOverflow(page, "billing modal 1440x900 en light");
  await assertAxeClean(context, page, axeSource, "billing modal 1440x900 en light");

  await page.evaluate(() => { document.documentElement.setAttribute("data-theme", "dark"); });
  await assertNoHorizontalOverflow(page, "billing modal 1440x900 en dark");
  await assertAxeClean(context, page, axeSource, "billing modal 1440x900 en dark");

  // Return to 390x844 light, go back to Meals with draft, trigger checkout & intercept Stripe redirect
  await page.evaluate(() => { document.documentElement.setAttribute("data-theme", "light"); });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click("#billing-modal-close");
  await page.click('button[data-act="tab"][data-v="food"]');
  await page.waitForSelector("#m-text");
  assert.equal(await page.inputValue("#m-text"), mealDraft);

  // Intercept /api/billing/checkout to capture the created sessionId and prevent external navigation to checkout.stripe.com
  let capturedSessionId = null;
  await page.route("**/api/billing/checkout", async route => {
    const upstream = await route.fetch();
    const json = await upstream.json();
    capturedSessionId = json.sessionId;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ...json, checkoutUrl: `${srv.base}/?checkout=success&session_id=${encodeURIComponent(json.sessionId)}` }),
    });
  });

  await page.click('.ai-credit-notice button[data-act="billing-open"]');
  await page.waitForSelector("#billing-buy-pack_600");
  await page.click("#billing-buy-pack_600");

  // HM-1 & HM-7: Returning to /?checkout=success&session_id=... scrubs URL, shows dismissible banner with 0px overflow, restores Meals tab + exact drafted text, and grants 600 credits!
  await page.waitForSelector("#billing-return-banner");
  assert.ok(capturedSessionId, "captured checkout session ID");
  assert.equal(await page.evaluate(() => location.search), "", "URL query params scrubbed cleanly");
  await assertNoHorizontalOverflow(page, "post-checkout return banner 390x844");
  await assertAxeClean(context, page, axeSource, "post-checkout return banner 390x844");
  assert.equal(await page.inputValue("#m-text"), mealDraft, "HM-1: meal draft survived Stripe Checkout redirect verbatim!");

  // Submit the preserved meal draft immediately in 1 tap -> AI estimation succeeds!
  await page.click('button[data-act="add-meal"]');
  await page.waitForFunction(() => document.body.textContent.includes("540") || document.body.textContent.includes("599"));

  // HM-5: Verify page2 (open in background!) hot-refreshed its credits from 0 -> 599/600 WITHOUT manual reload or re-login!
  await page2.waitForFunction(() => {
    const el = document.getElementById("account-ai-credits");
    return el && /599|600/.test(el.textContent || "");
  }, { timeout: 8000 });
  assert.match(await page2.textContent("#account-ai-credits"), /599|600/, "HM-5: second tab hot-refreshed entitlement");

  // HM-7: Billing Portal button now appears in Me and calls /api/billing/portal!
  let portalCalled = false;
  await page2.route("**/api/billing/portal", async route => {
    portalCalled = true;
    const upstream = await route.fetch();
    const json = await upstream.json();
    assert.match(json.url, /^https:\/\/billing\.stripe\.com\/p\/session\//);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, url: `${srv.base}/?billing_portal=return` }),
    });
  });
  await page2.waitForSelector("#account-billing-portal-btn");
  await page2.click("#account-billing-portal-btn");
  await page2.waitForSelector("#billing-return-banner");
  assert.equal(portalCalled, true, "HM-7: Billing Portal endpoint invoked cleanly");

  // Dismiss return banner cleanly
  await page.click("#billing-banner-close");
  assert.equal(await page.locator("#billing-return-banner").count(), 0);

  // Finding 4 (P1): Honest pending checkout return banner when /api/billing/reconcile returns pending (never falsely claims credits unlocked!)
  await page.route("**/api/billing/reconcile", async route => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, status: "pending", grantedNow: false, planId: "pack_600" }),
    });
  });
  await page.goto(`${srv.base}/?checkout=success&session_id=cs_test_pending_only`, { waitUntil: "networkidle" });
  await page.waitForSelector("#billing-return-banner.is-muted");
  const pendingBannerText = await page.textContent("#billing-return-banner");
  assert.match(pendingBannerText, /confirming|正在确认/i, "Finding 4: pending reconcile shows honest confirming notice");
  assert.doesNotMatch(pendingBannerText, /600.*added|已到账/i, "Finding 4: must not falsely claim credits granted when pending");
  await page.unroute("**/api/billing/reconcile");

  // Finding 2 (P1 UI): When user has active Pro, billing modal disables Pro subscription buttons and highlights Billing Portal
  const proDb = new DatabaseSync(path.join(srv.dir, "bojin.db"));
  proDb.prepare(
    "UPDATE user_credits SET pro_tier = 'pro', pro_plan = 'pro_monthly', pro_status = 'active', pro_expires_at = ? WHERE uid = ?"
  ).run(Date.now() + 30 * 86400 * 1000, u.uid);
  proDb.close();
  await page.goto(srv.base + "/", { waitUntil: "networkidle" });
  await page.click('button[data-act="tab"][data-v="me"]');
  await page.click("#account-billing-open-btn");
  await page.waitForSelector("#billing-pro-active-note");
  assert.equal(await page.isDisabled("#billing-buy-pro_monthly"), true, "Finding 2: pro_monthly disabled for active Pro");
  assert.equal(await page.isDisabled("#billing-buy-pro_yearly"), true, "Finding 2: pro_yearly disabled for active Pro");
  assert.equal(await page.isDisabled("#billing-buy-pack_600"), false, "Active Pro can still buy one-time packs");
  assert.ok(await page.isVisible("#billing-modal-portal-btn.primary"), "Billing Portal promoted to primary CTA for active Pro");
  await assertNoHorizontalOverflow(page, "active Pro billing modal 390x844");
  await assertAxeClean(context, page, axeSource, "active Pro billing modal 390x844");
  await page.click("#billing-modal-close");

  // HM-1 (Routine Import Draft): Verify Me -> Import routine with AI draft also survives checkout cancel/return!
  await page.click("#me-import-toggle-btn");
  await page.waitForSelector("#me-rt-text");
  const rtDraft = "Mon Push: Incline Bench 3x6, Lateral Raise 3x12";
  await page.fill("#me-rt-text", rtDraft);
  await page.unroute("**/api/billing/checkout");
  await page.route("**/api/billing/checkout", async route => {
    const upstream = await route.fetch();
    const json = await upstream.json();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ...json, checkoutUrl: `${srv.base}/?checkout=canceled` }),
    });
  });
  await page.click("#account-billing-open-btn");
  await page.waitForSelector("#billing-buy-starter_100");
  await Promise.all([
    page.waitForNavigation({ waitUntil: "domcontentloaded" }),
    page.click("#billing-buy-starter_100"),
  ]);
  await page.waitForSelector("#me-rt-text");
  assert.equal(await page.inputValue("#me-rt-text"), rtDraft, "HM-1: routine import draft survived checkout redirect");

  // Finding 3 (P1): Logout purges user-scoped sessionStorage checkout drafts AND unscoped bj-billing-sync from localStorage!
  await page.evaluate(uid => {
    sessionStorage.setItem(`bj-user:${uid}:bj-checkout-draft`, JSON.stringify({ uid, mealText: "secret meal draft" }));
    localStorage.setItem(`bj-user:${uid}:bj-checkout-draft`, JSON.stringify({ uid, mealText: "secret meal draft" }));
    localStorage.setItem("bj-billing-sync", JSON.stringify({ type: "entitlement_updated", uid, ts: Date.now() }));
  }, u.uid);
  await page.click('button[data-act="logout"]');
  await page.waitForURL(/\/login\.html/);
  const leftoverStorage = await page.evaluate(uid => ({
    sessDraft: sessionStorage.getItem(`bj-user:${uid}:bj-checkout-draft`),
    lsDraft: localStorage.getItem(`bj-user:${uid}:bj-checkout-draft`),
    billingSync: localStorage.getItem("bj-billing-sync"),
  }), u.uid);
  assert.equal(leftoverStorage.sessDraft, null, "Finding 3: sessionStorage checkout draft purged on logout");
  assert.equal(leftoverStorage.lsDraft, null, "Finding 3: localStorage checkout draft purged on logout");
  assert.equal(leftoverStorage.billingSync, null, "Finding 3: bj-billing-sync purged on logout");

  assert.deepEqual(consoleErrors, [], `Zero console/page/CSP errors expected, got: ${consoleErrors.join("; ")}`);
});

test("HTTP E2E (Fix Round 1 regressions): Finding 1 fail-closed subscription verification, Finding 2 409 double-subscribe guard, Finding 5 deleted-user late webhook guard, Finding 6 out-of-order partial refund monotonic status & non-boolean livemode rejection", { timeout: 60000 }, async t => {
  const mockStripe = createMockStripeServer();
  const stripeApiBase = await mockStripe.start();
  t.after(() => mockStripe.close());

  const srv = await startTestServer(t, { stripeApiBase });
  const sendWebhook = async (eventObj) => {
    const { rawBody, header } = signStripeWebhook(eventObj, WEBHOOK_SECRET);
    return fetch(srv.base + "/api/stripe/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Stripe-Signature": header },
      body: rawBody,
    });
  };

  const uSub = await createVerifiedUser(srv, "sub-guard@example.com", "Sub Guard");
  const uDel = await createVerifiedUser(srv, "del-guard@example.com", "Deleted User");

  // Extra hardening: non-boolean event.livemode rejected with 400
  const badLivemodeRes = await sendWebhook({
    id: "evt_nonbool_livemode",
    type: "checkout.session.completed",
    livemode: "false",
    data: { object: { id: "cs_test_nonbool" } },
  });
  assert.equal(badLivemodeRes.status, 400);
  assert.equal((await badLivemodeRes.json()).error, "invalid_webhook_event");

  // Finding 1a: Unpaid subscription checkout with status="complete" MUST NOT activate Pro (neither webhook nor reconcile)!
  const unpaidSubSession = {
    id: "cs_test_unpaid_sub_1",
    object: "checkout.session",
    livemode: false,
    mode: "subscription",
    status: "complete",
    payment_status: "unpaid",
    currency: "usd",
    customer: "cus_unpaid_1",
    subscription: "sub_missing_in_stripe",
    metadata: { product: "lean-ritual", user_id: uSub.uid, plan_id: "pro_monthly" },
  };
  mockStripe.sessions.set(unpaidSubSession.id, unpaidSubSession);
  const whUnpaid = await sendWebhook({
    id: "evt_unpaid_sub_1",
    type: "checkout.session.completed",
    livemode: false,
    data: { object: unpaidSubSession },
  });
  assert.equal(whUnpaid.status, 200);
  const whUnpaidJson = await whUnpaid.json();
  assert.equal(whUnpaidJson.status, "unpaid");
  assert.equal(whUnpaidJson.grantedNow, false);

  const recUnpaid = await uSub.req("/api/billing/reconcile", { sessionId: unpaidSubSession.id }, uSub.cookie);
  assert.equal(recUnpaid.status, 200);
  const recUnpaidJson = await recUnpaid.json();
  assert.equal(recUnpaidJson.status, "unpaid");
  assert.equal(recUnpaidJson.grantedNow, false);
  assert.equal(recUnpaidJson.aiCredits.proActive, false);
  assert.equal(recUnpaidJson.aiCredits.hasPaid, false);

  // Finding 1b: Paid subscription checkout whose Stripe subscription status is "incomplete" MUST stay pending, NOT fulfilled!
  mockStripe.subscriptions.set("sub_incomplete_1", {
    id: "sub_incomplete_1",
    object: "subscription",
    customer: "cus_inc_1",
    status: "incomplete",
    livemode: false,
    current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
    metadata: { product: "lean-ritual", user_id: uSub.uid, plan_id: "pro_monthly" },
  });
  const incSubSession = {
    id: "cs_test_inc_sub_1",
    object: "checkout.session",
    livemode: false,
    mode: "subscription",
    status: "complete",
    payment_status: "paid",
    currency: "usd",
    customer: "cus_inc_1",
    subscription: "sub_incomplete_1",
    metadata: { product: "lean-ritual", user_id: uSub.uid, plan_id: "pro_monthly" },
  };
  mockStripe.sessions.set(incSubSession.id, incSubSession);
  const whInc = await sendWebhook({
    id: "evt_inc_sub_1",
    type: "checkout.session.completed",
    livemode: false,
    data: { object: incSubSession },
  });
  assert.equal(whInc.status, 200);
  const whIncJson = await whInc.json();
  assert.equal(whIncJson.status, "pending");
  assert.equal(whIncJson.grantedNow, false);
  assert.equal((await (await uSub.req("/api/me", undefined, uSub.cookie)).json()).aiCredits.proActive, false);

  // Finding 1c: Transient Stripe 500 during subscription lookup fails closed (503 on webhook for retry, pending on reconcile), NEVER defaults to active!
  const transientSubSession = {
    id: "cs_test_transient_sub_1",
    object: "checkout.session",
    livemode: false,
    mode: "subscription",
    status: "complete",
    payment_status: "paid",
    currency: "usd",
    customer: "cus_trans_1",
    subscription: "sub_transient_500",
    metadata: { product: "lean-ritual", user_id: uSub.uid, plan_id: "pro_monthly" },
  };
  mockStripe.sessions.set(transientSubSession.id, transientSubSession);
  mockStripe.setFailSubLookupStatus(500);
  const whTrans = await sendWebhook({
    id: "evt_trans_sub_1",
    type: "checkout.session.completed",
    livemode: false,
    data: { object: transientSubSession },
  });
  assert.equal(whTrans.status, 503, "webhook returns 503 so Stripe retries on transient subscription lookup outage");
  assert.equal((await whTrans.json()).error, "stripe_subscription_lookup_retry");
  const recTrans = await uSub.req("/api/billing/reconcile", { sessionId: transientSubSession.id }, uSub.cookie);
  assert.equal(recTrans.status, 200);
  assert.equal((await recTrans.json()).status, "pending");
  assert.equal((await (await uSub.req("/api/me", undefined, uSub.cookie)).json()).aiCredits.proActive, false);
  mockStripe.setFailSubLookupStatus(0);

  // Finding 2: Active Pro subscriber cannot create a duplicate Pro subscription checkout (409 already_pro_subscriber), but can still buy one-time packs!
  const realProCo = await (await uSub.req("/api/billing/checkout", { plan: "pro_monthly", lang: "en" }, uSub.cookie)).json();
  assert.equal((await sendWebhook({
    id: "evt_real_pro_start",
    type: "checkout.session.completed",
    livemode: false,
    data: { object: mockStripe.sessions.get(realProCo.sessionId) },
  })).status, 200);
  const stripeReqBeforeDup = mockStripe.requests.length;
  const dupYearly = await uSub.req("/api/billing/checkout", { plan: "pro_yearly", lang: "en" }, uSub.cookie);
  assert.equal(dupYearly.status, 409);
  const dupJson = await dupYearly.json();
  assert.equal(dupJson.error, "already_pro_subscriber");
  assert.equal(dupJson.portal_endpoint, "/api/billing/portal");
  assert.equal(mockStripe.requests.length, stripeReqBeforeDup, "zero Stripe checkout sessions created for duplicate Pro attempt");
  // One-time pack still allowed for active Pro
  const packForPro = await uSub.req("/api/billing/checkout", { plan: "pack_600", lang: "en" }, uSub.cookie);
  assert.equal(packForPro.status, 200);
  const packForProJson = await packForPro.json();
  const packForProSession = mockStripe.sessions.get(packForProJson.sessionId);
  assert.equal((await sendWebhook({
    id: "evt_pack_for_pro",
    type: "checkout.session.completed",
    livemode: false,
    data: { object: packForProSession },
  })).status, 200);

  // Finding 6: Out-of-order partial refund webhook arriving AFTER full refund MUST NOT downgrade status or restore credits!
  assert.equal((await sendWebhook({
    id: "evt_full_refund_first",
    type: "charge.refunded",
    livemode: false,
    data: {
      object: {
        id: "ch_pack_for_pro",
        livemode: false,
        payment_intent: packForProSession.payment_intent,
        amount: 490,
        amount_refunded: 490,
        refunded: true,
        metadata: { product: "lean-ritual", user_id: uSub.uid, plan_id: "pack_600" },
      },
    },
  })).status, 200);
  const delayedPartial = await sendWebhook({
    id: "evt_delayed_partial_after_full",
    type: "charge.refunded",
    livemode: false,
    data: {
      object: {
        id: "ch_pack_for_pro",
        livemode: false,
        payment_intent: packForProSession.payment_intent,
        amount: 490,
        amount_refunded: 245,
        refunded: false,
        metadata: { product: "lean-ritual", user_id: uSub.uid, plan_id: "pack_600" },
      },
    },
  });
  assert.equal(delayedPartial.status, 200);
  const delayedJson = await delayedPartial.json();
  assert.equal(delayedJson.status, "refunded", "Finding 6: delayed partial refund never downgrades refunded status");
  assert.equal(delayedJson.reclaimed, 0);

  const dbCheck = new DatabaseSync(path.join(srv.dir, "bojin.db"));
  const grantRow = dbCheck.prepare("SELECT status, amount_refunded, credits_reclaimed FROM stripe_credit_grants WHERE checkout_session_id = ?").get(packForProSession.id);
  assert.equal(grantRow.status, "refunded");
  assert.equal(grantRow.amount_refunded, 490);
  assert.equal(grantRow.credits_reclaimed, 600);

  // Finding 5: Deleted user (delete-user + deletion_jobs tombstone) ignores late webhooks with 0 resurrected rows!
  const delRes = await uDel.req("/api/auth/delete-user", { password: "billing-test-password-123" }, uDel.cookie);
  assert.equal(delRes.status, 200, await delRes.clone().text());

  const lateSubUpdate = await sendWebhook({
    id: "evt_late_sub_upd_deleted",
    type: "customer.subscription.updated",
    livemode: false,
    data: {
      object: {
        id: "sub_deleted_user_late",
        livemode: false,
        customer: "cus_deleted_user_late",
        status: "active",
        current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
        metadata: { product: "lean-ritual", user_id: uDel.uid, plan_id: "pro_monthly" },
      },
    },
  });
  assert.equal(lateSubUpdate.status, 200);
  assert.equal((await lateSubUpdate.json()).ignored, "deleted_user");

  const lateInvFail = await sendWebhook({
    id: "evt_late_inv_fail_deleted",
    type: "invoice.payment_failed",
    livemode: false,
    data: {
      object: {
        id: "in_deleted_user_late",
        livemode: false,
        customer: "cus_deleted_user_late",
        subscription: "sub_deleted_user_late",
        metadata: { product: "lean-ritual", user_id: uDel.uid, plan_id: "pro_monthly" },
      },
    },
  });
  assert.equal(lateInvFail.status, 200);
  assert.equal((await lateInvFail.json()).ignored, "deleted_user");

  const latePack = await sendWebhook({
    id: "evt_late_pack_deleted",
    type: "checkout.session.completed",
    livemode: false,
    data: {
      object: {
        id: "cs_test_deleted_late",
        livemode: false,
        mode: "payment",
        payment_status: "paid",
        currency: "usd",
        customer: "cus_deleted_user_late",
        payment_intent: "pi_deleted_late",
        metadata: { product: "lean-ritual", user_id: uDel.uid, plan_id: "starter_100" },
      },
    },
  });
  assert.equal(latePack.status, 200);
  assert.equal((await latePack.json()).ignored, "deleted_user");

  for (const tbl of ["user_credits", "stripe_customers", "stripe_subscriptions", "stripe_credit_grants", "stripe_invoice_grants"]) {
    const cnt = dbCheck.prepare(`SELECT COUNT(*) AS n FROM ${tbl} WHERE uid = ?`).get(uDel.uid).n;
    assert.equal(cnt, 0, `Finding 5: zero rows resurrected in ${tbl} for deleted user`);
  }
  dbCheck.close();
});
