#!/usr/bin/env node
// 薄肌日课 · 独立部署服务器
// Node + Better Auth；运行前 npm ci。
// 功能：账号密码登录、每人私有的数据存储（与 Claude 页面版同样的路径结构）、照片存储、AI 代理（Google Gemini API / OpenRouter，密钥只在服务器上）。
"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { pipeline } = require("node:stream");

const ROOT = __dirname;
// The deployment bundle records only a public Git revision, never configuration.
let releaseRevision;
try {
  const value = JSON.parse(fs.readFileSync(path.join(ROOT, ".release.json"), "utf8")).revision;
  if (/^[0-9a-f]{40}$/.test(value)) releaseRevision = value;
} catch (error) { if (error.code !== "ENOENT") throw error; }
const CFG = {
  port: +(process.env.PORT || 8080),
  host: process.env.HOST || "127.0.0.1",
  dataDir: path.resolve(process.env.DATA_DIR || path.join(ROOT, "data")),
  publicDir: path.join(ROOT, "public"),
  // Approved landing-page videos; unset means the page ships without a video (see docs/OPERATIONS.md).
  mediaDir: process.env.MEDIA_DIR ? path.resolve(process.env.MEDIA_DIR) : null,
  authBaseURL: process.env.AUTH_BASE_URL || "http://127.0.0.1:8080",
  authSecret: process.env.AUTH_SECRET || "",
  aiProvider: process.env.AI_PROVIDER,
  orKey: process.env.OPENROUTER_API_KEY || "",
  orBase: process.env.OPENROUTER_BASE || "https://openrouter.ai/api/v1",
  orModel: process.env.OPENROUTER_MODEL || "google/gemini-3.8-flash",
  geminiKey: process.env.GEMINI_API_KEY || "",
  geminiBase: process.env.GEMINI_BASE || "https://generativelanguage.googleapis.com/v1beta/openai",
  geminiModel: process.env.GEMINI_MODEL || "gemini-3.8-flash",
  aiGlobalDaily: +(process.env.AI_GLOBAL_DAILY_LIMIT ?? 300),
  aiMaxTokens: +(process.env.AI_MAX_OUTPUT_TOKENS ?? 2000),
  aiMaxConcurrent: process.env.AI_MAX_CONCURRENT,
  aiDaily: +(process.env.AI_DAILY_LIMIT ?? 60),            // 每人每天 AI 次数上限
  aiUserMonthlyUsd: process.env.AI_USER_MONTHLY_USD,
  aiGlobalMonthlyUsd: process.env.AI_GLOBAL_MONTHLY_USD,
  aiPricing: require("./lib/ai-pricing").parsePricing(process.env),
  aiReasoningEffort: process.env.AI_REASONING_EFFORT,
  aiFreeDailyCap: process.env.AI_FREE_DAILY_CAP ? Number(process.env.AI_FREE_DAILY_CAP) : 12,
  googleClientId: process.env.GOOGLE_CLIENT_ID || "",
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
  googleMockBase: process.env.GOOGLE_OAUTH_MOCK_BASE || "",
  stripeSecretKey: process.env.STRIPE_SECRET_KEY || "",
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET || "",
  stripeWebhookSecretPrevious: process.env.STRIPE_WEBHOOK_SECRET_PREVIOUS || "",
  stripeApiBase: process.env.STRIPE_API_BASE_URL || "",
  alertUrl: typeof process.env.ALERT_URL === "string" ? process.env.ALERT_URL.trim() : "",
  cookieSecure: process.env.COOKIE_SECURE === "1",         // 走 HTTPS 时设为 1
  trustProxy: process.env.TRUST_PROXY === "1",             // 在 Caddy/Nginx 后面时设为 1，按 X-Forwarded-For 限流
};

const releaseDataAccess = require("./lib/data-access").shared(CFG.dataDir);
process.once("exit", releaseDataAccess);
if (process.argv[2] === "import-account") {
  const { runImportAccountCli } = require("./lib/import-export");
  runImportAccountCli(process.argv.slice(3), { dataDir: CFG.dataDir, env: process.env })
    .then(() => { releaseDataAccess(); process.exit(0); }, e => { console.error(e.message); releaseDataAccess(); process.exit(1); });
  return;
}
fs.mkdirSync(path.join(CFG.dataDir, "blobs"), { recursive: true });
const db = new DatabaseSync(path.join(CFG.dataDir, "bojin.db"));
db.exec(`
  PRAGMA busy_timeout = 5000;
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, pass TEXT NOT NULL, created TEXT NOT NULL, mustChange INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, uid TEXT NOT NULL, expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS docs (path TEXT PRIMARY KEY, uid TEXT NOT NULL, parent TEXT NOT NULL, data TEXT NOT NULL, updated TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS docs_parent ON docs(parent);
  CREATE TABLE IF NOT EXISTS blobs (id TEXT PRIMARY KEY, uid TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, created TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS ai_usage (uid TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(uid, day));
`);

// Authentication lives in auth.sqlite; old users/sessions are retained only for
// explicit migration, never accepted for web login.
let authentication;
const accountData = require("./lib/account-data").createAccountData(db, CFG.dataDir);
const exportingUsers = new Set();
const uploads = require("./lib/uploads").createUploads(db, CFG.dataDir, {
  userBytes: +(process.env.PHOTO_USER_BYTES ?? 262144000), totalBytes: +(process.env.PHOTO_TOTAL_BYTES ?? 5368709120), daily: +(process.env.PHOTO_DAILY_LIMIT ?? 60)
});
const {createDocQuota,docQuotaOptions} = require("./lib/doc-quota");
const docQuota = createDocQuota(db, docQuotaOptions());
const { createFeedback, feedbackOptions, MAX_BODY_BYTES: FEEDBACK_MAX_BODY } = require("./lib/feedback");
const feedback = createFeedback(db, CFG.dataDir, {
  uploads,
  accountData,
  releaseRevision,
  ...feedbackOptions()
});
const { createInviteRequests, inviteRequestOptions, readInviteRequestBody, MAX_BODY_BYTES: INVITE_REQUEST_MAX_BODY } = require("./lib/invite-requests");
const inviteRequestCfg = inviteRequestOptions();
const inviteRequests = createInviteRequests(db, inviteRequestCfg);
const normName = s => String(s || "").trim().toLowerCase();
const clientIP = req => (CFG.trustProxy && String(req.headers["x-forwarded-for"] || "").split(",")[0].trim()) || req.socket.remoteAddress || "?";

/* ---------- 工具 ---------- */
function httpErr(status, code, message){ const e = new Error(message || code); e.status = status; e.code = code; return e; }
function send(res, status, obj, headers = {}){
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers }); res.end(body);
}
function readBody(req, max){
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on("data", c => { n += c.length; if (n > max) { reject(httpErr(413, "too_large", "内容太大")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks))); req.on("error", reject);
  });
}
async function readJSON(req, max = 2e6){ const b = await readBody(req, max); try { return JSON.parse(b.toString("utf8") || "{}"); } catch { throw httpErr(400, "bad_json"); } }

// 文档路径：只允许读写自己的 data/users/<uid>/...（和 Claude 页面版一样的结构）
const SEG = /^[A-Za-z0-9_\-.~:@+]{1,200}$/;
function ownPath(p, user, wantDoc){
  const segs = String(p || "").split("/");
  if (!segs.every(s => SEG.test(s) && s !== "." && s !== "..")) throw httpErr(400, "bad_path");
  if (segs[0] !== "data" || segs[1] !== "users" || segs[2] !== user.id) throw httpErr(403, "forbidden", "只能访问自己的数据");
  if (wantDoc ? segs.length % 2 !== 0 : segs.length % 2 !== 1) throw httpErr(400, "bad_path");
  return segs.join("/");
}
const parentOf = p => p.split("/").slice(0, -1).join("/");
function getDoc(p){ const r = db.prepare("SELECT data FROM docs WHERE path = ?").get(p); return r ? JSON.parse(r.data) : null; }
function putDoc(p, uid, data, write = docQuota.write){
  write(uid, p, data, serialized => db.prepare("INSERT INTO docs (path, uid, parent, data, updated) VALUES (?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET data = excluded.data, updated = excluded.updated")
    .run(p, uid, parentOf(p), serialized, new Date().toISOString()));
}
// 和 Firestore 一样的 update：顶层字段合并，值为 {"__delete__":true} 时删掉
function mergeDoc(old, patch){
  const o = {};
  for (const [k, v] of Object.entries(old || {})) Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === "object" && v.__delete__ === true) delete o[k];
    else Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
  }
  return o;
}
const { prepareProfileDocForWrite, isProfileDocPath } = require("./lib/exercise-notes");
const { prepareLibraryDocForWrite } = require("./lib/library-links");
const { prepareDayDocForWrite } = require("./lib/day-doc");
const { ensureUserTimezoneSchema, getStoredUserTimezone, setStoredUserTimezone, tryValidateTimezone } = require("./lib/timezone");
ensureUserTimezoneSchema(db);
function prepareDocForWrite(docPath, oldDoc, nextDoc, opts) {
  let out = prepareProfileDocForWrite(docPath, oldDoc, nextDoc, opts);
  if (isProfileDocPath(docPath) && out && typeof out === "object" && !Array.isArray(out) && opts?.uid && !opts?.deletedTimezone) {
    if (!Object.prototype.hasOwnProperty.call(out, "timezone") || out.timezone === undefined) {
      const existingProfTz = tryValidateTimezone(oldDoc?.timezone);
      const savedTz = getStoredUserTimezone(db, opts.uid);
      const browserTz = !opts?.isHandoff ? tryValidateTimezone(opts?.browserTimezone) : null;
      const resolvedTz = existingProfTz || savedTz || browserTz;
      if (resolvedTz) {
        const withTz = {};
        for (const k of Object.keys(out)) {
          Object.defineProperty(withTz, k, { value: out[k], enumerable: true, writable: true, configurable: true });
        }
        Object.defineProperty(withTz, "timezone", { value: resolvedTz, enumerable: true, writable: true, configurable: true });
        out = withTz;
      }
    }
  }
  out = prepareLibraryDocForWrite(docPath, oldDoc, out, opts);
  out = prepareDayDocForWrite(docPath, oldDoc, out, opts);
  return out;
}
function syncProfileTimezoneAfterWrite(docPath, uid, doc) {
  if (!isProfileDocPath(docPath) || !doc || typeof doc !== "object") return;
  const tz = tryValidateTimezone(doc.timezone);
  if (tz) setStoredUserTimezone(db, uid, tz);
}
function assertHandoffMayWriteProfileTimezone(docPath, user, oldDoc, nextDoc, { deletedTimezone = false } = {}) {
  if (!user?.isHandoff || !isProfileDocPath(docPath)) return;
  const existingTz = tryValidateTimezone(oldDoc?.timezone) || getStoredUserTimezone(db, user.id) || null;
  const nextTz = tryValidateTimezone(nextDoc?.timezone) || null;
  if ((deletedTimezone && existingTz !== null) || nextTz !== existingTz) {
    throw httpErr(403, "handoff_session_restricted", "临时直达会话不能修改账号时区设置");
  }
}

/* ---------- AI 代理 ---------- */
const getUserLang = user => { try { return user?.id ? getDoc(`data/users/${user.id}/app/app/profile`)?.lang : null; } catch { return null; } };
const aiCredits = require("./lib/ai-credits").createAiCredits(db, {
  freeDailyCap: Number.isSafeInteger(CFG.aiFreeDailyCap) && CFG.aiFreeDailyCap >= 1 ? CFG.aiFreeDailyCap : 12
});
const stripeBilling = require("./lib/stripe-billing").createStripeBilling(db, {
  secretKey: CFG.stripeSecretKey,
  webhookSecret: CFG.stripeWebhookSecret,
  webhookSecretPrevious: CFG.stripeWebhookSecretPrevious,
  stripeApiBase: CFG.stripeApiBase,
  publicOrigin: CFG.authBaseURL,
  aiCredits,
  isUserPresent: uid => (authentication ? authentication.isUserPresent(uid) : true),
});
const getCreditsStatus = user => ({ ...aiCredits.getStatus(user), hasBillingPortal: stripeBilling.hasCustomerForUser(user.id) });
const aiProxy = require("./lib/ai").createAIProxy(db, { ...CFG, getUserLang, aiCredits });
const { createOAuth } = require("./lib/oauth");
const { createConnectorTools } = require("./lib/connector-tools");
const { createMcpAndOpenApi } = require("./lib/mcp");
const oauth = createOAuth({
  db,
  baseURL: CFG.authBaseURL,
  cookieSecure: CFG.cookieSecure,
  getAuth: () => authentication,
  accountData,
  docQuota,
  clientIP,
  readBody,
});
const connectorTools = createConnectorTools({
  db,
  docQuota,
  accountData,
  aiCredits,
  feedback,
  oauth,
});
const mcpApi = createMcpAndOpenApi({
  baseURL: CFG.authBaseURL,
  oauth,
  tools: connectorTools,
  readBody,
});
const { importRoutinesWithAI } = require("./lib/routine-import");
const clientErrors = require("./lib/client-errors").createClientErrors({
  expectedOrigin: new URL(CFG.authBaseURL).origin,
  releaseRevision
});

/* ---------- 静态文件 ---------- */
// A missing/unreadable file must never crash the process: an unhandled stream
// "error" event would take the whole service down for every user.
// Headers are only sent once the file is open, so a missing file becomes a 404.
function streamFile(file, res, headers){
  const stream = fs.createReadStream(file);
  stream.once("error", error => {
    if (res.headersSent) return;                      // pipeline below handles mid-stream errors
    console.error("file stream failed", error.code || "error");
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }); res.end();
  });
  stream.once("open", () => {
    if (res.destroyed || res.writableEnded) { stream.destroy(); return; }
    res.writeHead(200, headers);
    pipeline(stream, res, error => { if (error && error.code !== "ERR_STREAM_PREMATURE_CLOSE") console.error("file stream failed", error.code || "error"); });
  });
  res.once("close", () => { if (!res.writableEnded) stream.destroy(); });
}
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".wasm": "application/wasm", ".json": "application/json", ".webmanifest": "application/manifest+json", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".woff2": "font/woff2", ".webp": "image/webp", ".jpg": "image/jpeg", ".txt": "text/plain; charset=utf-8", ".tgz": "application/gzip" };
function serveStatic(req, res, user){
  let p, parsedUrl;
  try {
    parsedUrl = new URL(req.url, "http://x");
    p = decodeURIComponent(parsedUrl.pathname);
  } catch { throw httpErr(400, "bad_path"); }
  const applyRedirectLocation = () => {
    const langParam = String(parsedUrl.searchParams.get("lang") || "").trim().toLowerCase();
    const langSuffix = (langParam === "zh" || langParam === "en") ? `&lang=${langParam}` : "";
    return `/login.html?mode=register${langSuffix}`;
  };
  // "/" is the landing page for visitors and the app for signed-in users, so it varies by cookie.
  if (p === "/") {
    res.setHeader("Vary", "Cookie");
    if (!user && parsedUrl.searchParams.get("verified") === "1") {
      res.writeHead(302, { Location: "/login.html?verified=1" });
      return res.end();
    }
    if (!user && parsedUrl.searchParams.get("apply") === "1") {
      res.writeHead(302, { Location: applyRedirectLocation() });
      return res.end();
    }
    p = user ? "/index.html" : "/landing.html";
  } else if (p === "/privacy") {
    p = "/privacy.html";
  } else if (p === "/terms") {
    p = "/terms.html";
  } else if (p === "/icon-512.png") {
    p = "/icons/icon-512.png";
  }
  const f = path.join(CFG.publicDir, path.normalize(p).replace(/^([/\\])+/, ""));
  if (!f.startsWith(CFG.publicDir + path.sep)) { res.writeHead(404); return res.end(); }
  // Gate the file that will actually be served, so //index.html or /x/..%2findex.html can't skip it.
  const rel = "/" + path.relative(CFG.publicDir, f).split(path.sep).join("/");
  if (rel.toLowerCase() === "/index.html") {
    res.setHeader("Vary", "Cookie");
    if (!user) { res.writeHead(302, { Location: "/login.html" }); return res.end(); }
  }
  if (rel === "/landing.html") {
    if (parsedUrl.searchParams.get("apply") === "1") {
      res.writeHead(302, { Location: applyRedirectLocation() });
      return res.end();
    }
    return sendLanding(res, req.method === "HEAD");
  }
  // Media assets are public only through the media route, however the path is spelled.
  if (rel.toLowerCase().startsWith("/media/")) { res.writeHead(404, { "Cache-Control": "no-cache" }); return res.end(); }
  fs.stat(f, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); return res.end(req.method === "HEAD" ? undefined : "没有这个页面"); }
    const ext = path.extname(f);
    const headers = { "Content-Type": MIME[ext] || "application/octet-stream", "Content-Length": st.size,
      "Cache-Control": (ext === ".html" || rel === "/client-errors.js" || /^\/(landing|site)\/[a-z]+\.(css|js)$/.test(rel)) ? "no-cache" : "public, max-age=86400" };
    if (req.method === "HEAD") { res.writeHead(200, headers); return res.end(); }
    streamFile(f, res, headers);
  });
}

const { createMedia, mediaOptions } = require("./lib/media");
const media = createMedia({ mediaDir: CFG.mediaDir, ...mediaOptions() });
const { renderLanding } = require("./lib/landing");
async function sendLanding(res, headOnly = false){
  const body = await renderLanding(CFG.publicDir, await media.enabled());
  res.writeHead(200, { "Content-Type": MIME[".html"], "Content-Length": Buffer.byteLength(body), "Cache-Control": "no-cache" });
  res.end(headOnly ? undefined : body);
}

/* ---------- 路由 ---------- */
// Generated from the final HTML by build.js; deploy it with the public assets.
const isExecutableInlineScript = attrs => !/\bsrc\s*=/i.test(attrs) && !/\btype\s*=\s*["']?application\/ld\+json["']?/i.test(attrs);
let scriptHashes = [];
if (process.argv.length === 2) {
  try {
    scriptHashes = JSON.parse(fs.readFileSync(path.join(CFG.publicDir, "csp-hashes.json"), "utf8"));
    const actual = new Set();
    for (const name of ["index.html", "landing.html", "login.html", "privacy.html", "terms.html", "guide.html"]) {
      const html = fs.readFileSync(path.join(CFG.publicDir, name), "utf8");
      for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi))
        if (isExecutableInlineScript(m[1])) actual.add("'sha256-" + crypto.createHash("sha256").update(m[2].replace(/\r\n?/g, "\n")).digest("base64") + "'");
    }
    if (!Array.isArray(scriptHashes) || JSON.stringify([...new Set(scriptHashes)].sort()) !== JSON.stringify([...actual].sort()))
      throw new Error("hash mismatch");
  } catch (error) { throw new Error("CSP manifest missing or stale; run npm run build", {cause:error}); }
}
const SEC_HEADERS = {
  "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin", "X-Frame-Options": "DENY",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
  "Content-Security-Policy": "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' " + [...scriptHashes].join(" ") + "; worker-src 'self' blob:; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
};
function securityHeaders(req, res) {
  for (const [k, v] of Object.entries(SEC_HEADERS)) res.setHeader(k, v);
  if (new URL(req.url, "http://x").pathname === "/vendor/heic2any-worker.js")
    res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-eval'");
  if (CFG.cookieSecure || (CFG.trustProxy && String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase() === "https"))
    res.setHeader("Strict-Transport-Security", "max-age=15552000; includeSubDomains");
}
async function handle(req, res){
  securityHeaders(req, res);
  const url = new URL(req.url, "http://x"), p = url.pathname, m = req.method;
  if (p === "/api/auth/verify-bind-email" && m === "GET") {
    const result = await authentication.verifyBindEmail(url.searchParams.get("token"), req);
    if (result.ok) {
      res.writeHead(302, { Location: "/?verified=1" });
      return res.end();
    }
    res.writeHead(302, { Location: `/login.html?error=${encodeURIComponent(result.error || "INVALID_TOKEN")}` });
    return res.end();
  }
  if (p.startsWith("/api/auth/")) return authentication.handle(req, res);
  if (p === "/api/stripe/webhook") {
    if (m !== "POST") throw httpErr(405, "method");
    const rawBody = await readBody(req, 1024 * 1024);
    const sig = typeof req.headers["stripe-signature"] === "string" ? req.headers["stripe-signature"] : "";
    const result = await stripeBilling.handleWebhook(rawBody, sig);
    return send(res, 200, result);
  }
  if (p === "/api/client-error") {
    return clientErrors.handle(req, res, { getUser: () => authentication.telemetryUser(req), ip: clientIP(req), readBody });
  }
  const oauthResult = await oauth.handle(req, res, url);
  if (oauthResult !== false) return;
  const mcpResult = await mcpApi.handle(req, res, url);
  if (mcpResult !== false) return;
  // Public, cookie-independent media: answer before the session lookup so video range requests stay cheap.
  if (p.startsWith("/media/")) return media.handle(req, res);
  const user = await authentication.sessionUser(req);
  // 改数据的请求必须带自定义头，挡掉跨站表单提交（CSRF）
  if (m !== "GET" && m !== "HEAD" && req.headers["x-bojin"] !== "1") throw httpErr(403, "csrf", "请求来源不对");

  if (p === "/api/health") {
    // Prove the database answers, not just that the process accepts connections.
    db.prepare("SELECT 1").get();
    return send(res, 200, { ok: true, ...(releaseRevision ? { revision: releaseRevision } : {}) });
  }
  if (p === "/api/config" && m === "GET") return send(res, 200, { allowSignup: true, invite: false, ai: aiProxy.enabled, googleAuth: Boolean(authentication?.googleEnabled) });
  if (p === "/api/billing/config" && m === "GET") return send(res, 200, stripeBilling.getConfig());
  if (p === "/api/invite-requests") {
    if (m !== "POST") throw httpErr(405, "method");
    const raw = await readInviteRequestBody(req, res, {
      maxBytes: INVITE_REQUEST_MAX_BODY,
      timeoutMs: inviteRequestCfg.bodyTimeoutMs
    });
    let b;
    try { b = JSON.parse(raw.toString("utf8") || "{}"); } catch { throw httpErr(400, "bad_json"); }
    const result = await inviteRequests.submit(b, {
      ip: clientIP(req),
      headerLang: typeof req.headers["x-ritual-lang"] === "string" ? req.headers["x-ritual-lang"] : null
    });
    if (result.honeypot) {
      console.log("invite-request", JSON.stringify({ status: "dropped" }));
    } else {
      console.log("invite-request", JSON.stringify({
        id: result.id,
        contactKind: result.contactKind,
        status: result.deduplicated ? "duplicate" : "created"
      }));
    }
    return send(res, 200, { ok: true });
  }

  if (["/api/register", "/api/login", "/api/password", "/api/logout"].includes(p)) {
    throw httpErr(410, "auth_endpoint_retired", "请使用新的账号页面");
  }

  if (p.startsWith("/api/")) {
    if (!user) throw httpErr(401, "session_expired", "请先登录");
    accountData.ensureActive(user.id);
    const { CONSENT_VERSION, isConsentSatisfied } = require("./lib/auth");
    const consentRequired = !isConsentSatisfied(user);
    if (p === "/api/account/export" && m === "GET") {
      if (user.isHandoff) throw httpErr(403, "handoff_session_restricted", "请先正式登录后再导出账号数据");
      if (exportingUsers.has(user.id)) throw httpErr(429, "export_busy", "已有导出正在进行");
      exportingUsers.add(user.id);
      try {
        res.writeHead(200, {"Content-Type":"application/x-ndjson", "Content-Disposition":'attachment; filename="lean-ritual-export.ndjson"', "Cache-Control":"no-store"});
        for await (const chunk of accountData.exportChunks(user)) {
          if (res.destroyed) break;
          if (!res.write(chunk)) await new Promise(resolve => {const done=()=>{res.off("drain",done);res.off("close",done);resolve();};res.once("drain",done);res.once("close",done);});
        }
        res.end();
      } finally { exportingUsers.delete(user.id); feedback.sweep(); }
      return;
    }
    if (p === "/api/me" && m === "GET") {
      const credits = getCreditsStatus(user);
      const profDoc = getDoc(`data/users/${user.id}/app/app/profile`);
      const savedTimezone = tryValidateTimezone(profDoc?.timezone) || getStoredUserTimezone(db, user.id) || null;
      return send(res, 200, {
        id: user.id,
        username: user.username,
        email: user.email,
        emailVerified: Boolean(user.emailVerified),
        phoneNumber: user.phoneNumber || null,
        phoneNumberVerified: Boolean(user.phoneNumberVerified),
        googleLinked: Boolean(user.googleLinked),
        googleEmail: user.googleEmail || null,
        googleAuthEnabled: Boolean(authentication?.googleEnabled),
        hasPassword: Boolean(user.hasPassword),
        isShadow: Boolean(user.isShadow),
        isHandoff: Boolean(user.isHandoff),
        timezone: savedTimezone,
        created: user.created,
        mustChange: !!user.mustChange,
        ai: aiProxy.enabled,
        aiModel: aiProxy.model,
        aiBudget: aiProxy.enabled ? aiProxy.getBudgetStatus(user.id) : null,
        aiCredits: credits,
        billing: stripeBilling.getConfig(),
        consentVersion: user.consentVersion || null,
        consentedAt: user.consentedAt || null,
        requiredConsentVersion: CONSENT_VERSION,
        consentRequired
      });
    }
    if (p === "/api/account/consent" && m === "POST") {
      const b = await readJSON(req, 16384);
      accountData.ensureActive(user.id);
      if (b?.consentTerms !== true || b?.consentSensitiveCrossBorder !== true) {
        throw httpErr(400, "consent_required", "请先勾选同意使用条款、隐私说明及敏感个人信息处理与跨境传输授权");
      }
      const submittedVersion = typeof b?.consentVersion === "string" ? b.consentVersion.trim() : "";
      if (submittedVersion !== CONSENT_VERSION) {
        return send(res, 409, {
          error: "consent_version_mismatch",
          message: "使用条款或隐私说明已更新，请刷新页面重新阅读后再同意",
          requiredConsentVersion: CONSENT_VERSION
        });
      }
      const recorded = authentication.recordConsent(user.id, submittedVersion);
      return send(res, 200, { ok: true, ...recorded });
    }
    if (consentRequired) throw httpErr(403, "consent_required", "请先同意使用条款、隐私说明及数据处理授权");
    if (p === "/api/account/bind-email" && m === "POST") {
      const b = await readJSON(req, 4096);
      accountData.ensureActive(user.id);
      const lang = typeof b?.lang === "string" ? b.lang : (getUserLang(user) || "zh");
      const resBind = await authentication.requestBindEmail(user.id, b?.email, { lang });
      return send(res, 200, resBind);
    }
    if (user.isHandoff && (p.startsWith("/api/account/import") || p.startsWith("/api/account/delete") || p.startsWith("/api/billing/") || p === "/api/ai" || p.startsWith("/api/ai/"))) {
      throw httpErr(403, "handoff_session_restricted", "临时直达会话不能执行该敏感操作，请先正式登录");
    }
    if (p === "/api/account/merge-shadow" && m === "POST") {
      if (!user.isShadow) throw httpErr(400, "not_shadow_account", "当前账号已是正式账号，无需合并");
      const cookieHeader = req.headers.cookie || "";
      const ownerProof = oauth.hasValidShadowOwnerProof(cookieHeader, user.id);
      if (user.isHandoff && !ownerProof.valid) {
        throw httpErr(403, "shadow_owner_proof_required", "临时直达会话无法直接合并到已有账号，请直接登录已有账号并重新授权连接器");
      }
      const b = await readJSON(req, 4096);
      accountData.ensureActive(user.id);
      const rawIdentifier = typeof b?.identifier === "string" ? b.identifier.trim() : "";
      const email = typeof b?.email === "string" && b.email.trim()
        ? b.email.trim()
        : (rawIdentifier.includes("@") ? rawIdentifier : "");
      const phoneNumber = typeof b?.phoneNumber === "string" && b.phoneNumber.trim()
        ? b.phoneNumber.trim()
        : (!rawIdentifier.includes("@") ? rawIdentifier : "");
      const targetUser = await authentication.verifyExistingCredentials({
        email,
        phoneNumber,
        password: b?.password,
        ip: clientIP(req),
      });
      const mergeRes = oauth.mergeShadowIntoUser(user.id, targetUser.id, {
        cookieHeader,
        allowTokenRepoint: true,
      });
      const { setCookie } = await authentication.createSessionCookieForUser(targetUser.id);
      return send(res, 200, mergeRes, { "Set-Cookie": setCookie });
    }
    if (p === "/api/account/resend-verification" && m === "POST") {
      const b = await readJSON(req, 4096);
      accountData.ensureActive(user.id);
      const lang = typeof b?.lang === "string" ? b.lang : (getUserLang(user) || "zh");
      const resVerify = await authentication.resendVerificationForUser(user, { lang });
      return send(res, 200, resVerify);
    }
    if (p === "/api/billing/checkout" && m === "POST") {
      const b = await readJSON(req, 4096);
      accountData.ensureActive(user.id);
      const lang = typeof b?.lang === "string" ? b.lang : (getUserLang(user) || "zh");
      const result = await stripeBilling.createCheckoutSession(user, { ...b, lang });
      return send(res, 200, result);
    }
    if (p === "/api/billing/portal" && m === "POST") {
      const b = await readJSON(req, 4096);
      accountData.ensureActive(user.id);
      const lang = typeof b?.lang === "string" ? b.lang : (getUserLang(user) || "zh");
      const result = await stripeBilling.createPortalSession(user, { ...b, lang });
      return send(res, 200, result);
    }
    if (p === "/api/billing/reconcile" && m === "POST") {
      const b = await readJSON(req, 4096);
      accountData.ensureActive(user.id);
      const result = await stripeBilling.reconcileCheckoutSession(user, b?.sessionId);
      const credits = result.aiCredits ? getCreditsStatus(user) : null;
      const headers = credits ? { "X-Bojin-AI-Credits": JSON.stringify(credits) } : {};
      return send(res, 200, { ...result, ...(credits ? { aiCredits: credits } : {}) }, headers);
    }
    if (p === "/api/doc-commit" && m === "POST") {
      docQuota.throttle(user.id, res);
      const body = await readJSON(req, 12e6);
      accountData.ensureActive(user.id);
      if (!Array.isArray(body?.changes) || !body.changes.length || body.changes.length > 3) throw httpErr(400, "bad_request");
      const isDoc = value => value && typeof value === "object" && !Array.isArray(value);
      const changes = body.changes.map(change => {
        if (!change || !(change.before === null || isDoc(change.before)) || ("after" in change && !isDoc(change.after))) throw httpErr(400, "bad_request");
        return {...change, path: ownPath(change.path, user, true)};
      });
      if (new Set(changes.map(change => change.path)).size !== changes.length) throw httpErr(400, "bad_request");
      const written = {};
      const browserTimezone = typeof req.headers["x-browser-timezone"] === "string" ? req.headers["x-browser-timezone"] : null;
      docQuota.transaction(() => {
        for (const {path, before} of changes) {
          if (JSON.stringify(getDoc(path)) !== JSON.stringify(before)) throw httpErr(409, "doc_conflict", "数据已在其他页面更新，请重试");
        }
        for (const {path, before, after} of changes) {
          if (after !== undefined) {
            const next = prepareDocForWrite(path, before, after, {
              uid: user.id,
              isHandoff: Boolean(user.isHandoff),
              browserTimezone,
            });
            assertHandoffMayWriteProfileTimezone(path, user, before, next);
            putDoc(path, user.id, next, docQuota.writeInTransaction);
            if (!user.isHandoff) syncProfileTimezoneAfterWrite(path, user.id, next);
            written[path] = next;
          }
        }
      });
      return send(res, 200, {ok: true, docs: written});
    }
    if (p === "/api/doc") {
      const dp = ownPath(url.searchParams.get("path"), user, true);
      if (["PUT", "PATCH", "DELETE"].includes(m)) docQuota.throttle(user.id, res);
      const browserTimezone = typeof req.headers["x-browser-timezone"] === "string" ? req.headers["x-browser-timezone"] : null;
      if (m === "GET") { const d = getDoc(dp); return send(res, 200, { exists: !!d, data: d }); }
      if (m === "PUT") {
        const b = await readJSON(req);
        accountData.ensureActive(user.id);
        if (!b || !b.data || typeof b.data !== "object" || Array.isArray(b.data)) throw httpErr(400, "bad_request");
        docQuota.transaction(() => {
          const old = getDoc(dp);
          const next = prepareDocForWrite(dp, old, b.data, {
            uid: user.id,
            isHandoff: Boolean(user.isHandoff),
            browserTimezone,
          });
          assertHandoffMayWriteProfileTimezone(dp, user, old, next);
          putDoc(dp, user.id, next, docQuota.writeInTransaction);
          if (!user.isHandoff) syncProfileTimezoneAfterWrite(dp, user.id, next);
        });
        return send(res, 200, { ok: true });
      }
      if (m === "PATCH") {
        const b = await readJSON(req);
        accountData.ensureActive(user.id);
        if (!b || !b.data || typeof b.data !== "object" || Array.isArray(b.data)) throw httpErr(400, "bad_request");
        docQuota.transaction(() => {
          const old = getDoc(dp);
          if (!old) throw httpErr(404, "not_found");
          const deletedExNotes = !!(Object.prototype.hasOwnProperty.call(b.data, "exNotes") && b.data.exNotes && typeof b.data.exNotes === "object" && b.data.exNotes.__delete__ === true);
          const deletedTimezone = !!(Object.prototype.hasOwnProperty.call(b.data, "timezone") && b.data.timezone && typeof b.data.timezone === "object" && b.data.timezone.__delete__ === true);
          const merged = mergeDoc(old, b.data);
          const next = prepareDocForWrite(dp, old, merged, {
            deletedExNotes,
            deletedTimezone,
            uid: user.id,
            isHandoff: Boolean(user.isHandoff),
            browserTimezone,
          });
          assertHandoffMayWriteProfileTimezone(dp, user, old, next, { deletedTimezone });
          putDoc(dp, user.id, next, docQuota.writeInTransaction);
          if (!user.isHandoff) {
            if (deletedTimezone && isProfileDocPath(dp)) {
              db.prepare("DELETE FROM user_timezones WHERE uid = ?").run(user.id);
            } else {
              syncProfileTimezoneAfterWrite(dp, user.id, next);
            }
          }
        });
        return send(res, 200, { ok: true });
      }
      if (m === "DELETE") {
        accountData.ensureActive(user.id);
        if (user.isHandoff && isProfileDocPath(dp)) {
          throw httpErr(403, "handoff_session_restricted", "临时直达会话不能删除个人档案");
        }
        db.prepare("DELETE FROM docs WHERE path = ?").run(dp);
        return send(res, 200, { ok: true });
      }
    }
    if (p === "/api/list" && m === "GET") {
      const col = ownPath(url.searchParams.get("col"), user, false);
      const order = url.searchParams.get("order"), dir = url.searchParams.get("dir") === "asc" ? "ASC" : "DESC";
      const limit = Math.min(1000, Math.max(1, +url.searchParams.get("limit") || 1000));
      let rows;
      if (order && /^[A-Za-z0-9_]{1,64}$/.test(order)) rows = db.prepare(`SELECT path, data FROM docs WHERE parent = ? ORDER BY json_extract(data, '$.' || ?) ${dir} LIMIT ?`).all(col, order, limit);
      else rows = db.prepare("SELECT path, data FROM docs WHERE parent = ? ORDER BY path LIMIT ?").all(col, limit);
      return send(res, 200, { docs: rows.map(r => ({ id: r.path.split("/").pop(), data: JSON.parse(r.data) })) });
    }
    if (p === "/api/assets" && m === "POST") {
      if (user.isHandoff) throw httpErr(403, "handoff_session_restricted", "临时直达会话不能上传照片，请先正式登录");
      const type = String(req.headers["content-type"] || "").split(";")[0].trim();
      if (!/^image\/(jpeg|png|webp|gif|heic|heif)$/.test(type)) throw httpErr(415, "bad_type", "只能传图片");
      const key = uploads.parseKey(req.headers["idempotency-key"]);
      const hit = key && uploads.lookup(user.id, key);
      if (hit) { await readBody(req, 15 * 1024 * 1024); return send(res, 200, hit); }
      const release = uploads.begin(user.id);
      try {
        const buf = await readBody(req, 15 * 1024 * 1024);
        const normalized = await uploads.normalize(buf);
        accountData.ensureActive(user.id);
        return send(res, 200, uploads.save(user.id, normalized, key));
      } finally { release(); }
    }
    const am = p.match(/^\/api\/assets\/([0-9a-f]{32})$/);
    if (am && m === "DELETE") {
      if (user.isHandoff) throw httpErr(403, "handoff_session_restricted", "临时直达会话不能删除照片，请先正式登录");
      const b = db.prepare("SELECT uid FROM blobs WHERE id = ?").get(am[1]);
      if (!b || b.uid !== user.id) throw httpErr(404, "not_found");
      db.prepare("DELETE FROM upload_keys WHERE uid = ? AND blob_id = ?").run(user.id, am[1]);
      db.prepare("DELETE FROM blobs WHERE id = ?").run(am[1]); fs.rmSync(path.join(CFG.dataDir, "blobs", am[1]), { force: true });
      return send(res, 200, { ok: true });
    }
    if (p === "/api/ai" && m === "POST") {
      const b = await readJSON(req, 20e6);
      accountData.ensureActive(user.id);
      try {
        const result = await aiProxy(user, b);
        const budget = aiProxy.enabled ? aiProxy.getBudgetStatus(user.id) : null;
        const credits = getCreditsStatus(user);
        const headers = { "X-Bojin-AI-Credits": JSON.stringify(credits) };
        if (budget) headers["X-Bojin-AI-Budget"] = JSON.stringify(budget);
        return send(res, 200, result, headers);
      } catch (err) {
        const budget = aiProxy.enabled ? aiProxy.getBudgetStatus(user.id) : null;
        if (budget) res.setHeader("X-Bojin-AI-Budget", JSON.stringify(budget));
        try { res.setHeader("X-Bojin-AI-Credits", JSON.stringify(getCreditsStatus(user))); } catch {}
        throw err;
      }
    }
    if (p === "/api/ai/import-routine" && m === "POST") {
      const b = await readJSON(req, 16384);
      accountData.ensureActive(user.id);
      try {
        const result = await importRoutinesWithAI(aiProxy, user, b, { getUserLang });
        const budget = aiProxy.enabled ? aiProxy.getBudgetStatus(user.id) : null;
        const credits = getCreditsStatus(user);
        const headers = { "X-Bojin-AI-Credits": JSON.stringify(credits) };
        if (budget) headers["X-Bojin-AI-Budget"] = JSON.stringify(budget);
        return send(res, 200, result, headers);
      } catch (err) {
        const budget = aiProxy.enabled ? aiProxy.getBudgetStatus(user.id) : null;
        if (budget) res.setHeader("X-Bojin-AI-Budget", JSON.stringify(budget));
        try { res.setHeader("X-Bojin-AI-Credits", JSON.stringify(getCreditsStatus(user))); } catch {}
        throw err;
      }
    }
    if (p === "/api/feedback" && m === "POST") {
      const release = feedback.begin(user.id);
      try {
        const b = await readJSON(req, FEEDBACK_MAX_BODY);
        accountData.ensureActive(user.id);
        return send(res, 201, await feedback.submit(user, b, { prechecked: true }));
      } finally { release(); }
    }
    throw httpErr(404, "not_found");
  }

  const bm = p.match(/^\/_blob\/([0-9a-f]{32})$/);
  if (bm) {
    if (user) {
      accountData.ensureActive(user.id);
      if (user.isHandoff) throw httpErr(403, "handoff_session_restricted", "临时直达会话不能读取历史照片");
      const { isConsentSatisfied } = require("./lib/auth");
      if (!isConsentSatisfied(user)) throw httpErr(403, "consent_required", "请先同意使用条款、隐私说明及数据处理授权");
    }
    const b = user && db.prepare("SELECT uid, type, size FROM blobs WHERE id = ?").get(bm[1]);
    if (!b || b.uid !== user.id) { res.writeHead(404); return res.end(); }
    return streamFile(path.join(CFG.dataDir, "blobs", bm[1]), res, { "Content-Type": b.type, "Content-Length": b.size, "Cache-Control": "private, no-store" });
  }
  if (m !== "GET" && m !== "HEAD") throw httpErr(405, "method");
  return serveStatic(req, res, user);
}

/* ---------- 命令行：旧数据导入 ---------- */
// node server.js import <用户名> <导出目录>        （导入 Claude 页面版导出的记录和照片）
function importDir(username, dir){
  const u = db.prepare("SELECT id FROM users WHERE username = ?").get(normName(username));
  if (!u) throw new Error("没有这个用户：" + username);
  const docsDir = path.join(dir, "docs"), blobsDir = path.join(dir, "blobs");
  let nd = 0, nb = 0, skipped = 0;
  const walk = d => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const fp = path.join(d, f.name); if (f.isDirectory()) walk(fp); else if (f.name.endsWith(".json")) {
    const rel = path.relative(docsDir, fp).replace(/\\/g, "/").replace(/\.json$/, "");   // 例如 app/profile、days/2026-10-12
    const target = `data/users/${u.id}/app/${rel}`;
    if (getDoc(target)) { skipped++; continue; }                                         // 只补缺，不覆盖已有数据
    const raw = JSON.parse(fs.readFileSync(fp, "utf8")); putDoc(target, u.id, raw); nd++;
  } } };
  if (fs.existsSync(docsDir)) walk(docsDir);
  if (fs.existsSync(blobsDir)) for (const f of fs.readdirSync(blobsDir)) {
    const id = f.replace(/\.[a-z0-9]+$/i, ""); if (!/^[0-9a-f]{32}$/.test(id)) continue;
    if (db.prepare("SELECT 1 FROM blobs WHERE id = ?").get(id)) continue;
    const buf = fs.readFileSync(path.join(blobsDir, f)), ext = path.extname(f).slice(1).toLowerCase();
    const type = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", heic: "image/heic" }[ext] || "image/jpeg";
    const dest = path.join(CFG.dataDir, "blobs", id);
    let fd;
    try { fd = fs.openSync(dest, "wx", 0o600); }
    catch (err) { if (err.code === "EEXIST") { skipped++; continue; } throw err; }
    try { fs.writeFileSync(fd, buf); fs.fsyncSync(fd); }
    catch (err) { try { fs.closeSync(fd); } catch {} fs.rmSync(dest, { force: true }); throw err; }
    fs.closeSync(fd);
    try {
      db.prepare("INSERT INTO blobs (id, uid, type, size, created) VALUES (?, ?, ?, ?, ?)").run(id, u.id, type, buf.length, new Date().toISOString());
    } catch (err) {
      fs.rmSync(dest, { force: true });
      throw err;
    }
    nb++;
  }
  console.log(`导入完成：文档 ${nd} 条（已存在跳过 ${skipped} 条），照片 ${nb} 张`);
}

async function cli(args){
  const [cmd, a, b] = args;
  if (["create-user", "set-password", "invite", "revoke-invite"].includes(cmd)) throw new Error("Use scripts/auth-admin.js for invitations; use email recovery to reset passwords.");
  if (cmd === "import") { importDir(a, path.resolve(b)); return true; }
  if (cmd === "import-account") {
    const { runImportAccountCli } = require("./lib/import-export");
    await runImportAccountCli(args.slice(1), { dataDir: CFG.dataDir, db, docQuota, accountData, env: process.env });
    return true;
  }
  return false;
}

(async () => {
  const args = process.argv.slice(2);
  if (args.length) {
    try { if (await cli(args)) { db.close(); releaseDataAccess(); process.exit(0); } }
    catch (e) { console.error(e.message); try { db.close(); } catch {} releaseDataAccess(); process.exit(1); }
    console.error("不认识的命令：" + args[0]); try { db.close(); } catch {} releaseDataAccess(); process.exit(1);
  }
  const { createAuth } = require("./lib/auth");
  const { createMailer } = require("./lib/mail");
  authentication = await createAuth({
    dataDir: CFG.dataDir,
    baseURL: CFG.authBaseURL,
    secret: CFG.authSecret,
    cookieSecure: CFG.cookieSecure,
    clientIP,
    getUserLang,
    googleClientId: CFG.googleClientId,
    googleClientSecret: CFG.googleClientSecret,
    googleMockBase: CFG.googleMockBase,
    getHandoffState: token => oauth.getHandoffState(token),
    onShadowClaimed: (uid, meta) => oauth.reconcileShadowGrantsOnClaim(uid, meta?.cookieHeader || ""),
    onUserVerified: user => aiCredits.ensureWelcomeCredits(user),
    onDeleteRequested: user => accountData.requestDeletion(user),
    onDeleteCompleted: user => { authentication.purgeDeletedArtifacts(user.id); accountData.completeDeletion(user.id); },
    sendEmail: createMailer(process.env, { dataDir: CFG.dataDir, baseURL: CFG.authBaseURL })
  });
  // Retry interrupted deletion cleanup only after auth confirms the account is gone.
  const retryDeletes = () => { try { for (const {uid} of accountData.pending()) {
    if (!authentication.isUserPresent(uid)) { try {authentication.purgeDeletedArtifacts(uid);accountData.completeDeletion(uid);} catch {console.error("Account deletion cleanup needs attention");} }
  }} catch { console.error("Account deletion retry check failed; will retry"); } };
  retryDeletes();
  const flushAiAlerts = () => { if (aiProxy.enabled) aiProxy.flushAlerts().catch(() => {}); };
  flushAiAlerts();
  let lastInvitePrune = 0;
  const pruneInviteRequests = () => {
    const nowMs = Date.now();
    if (nowMs - lastInvitePrune < 3600000) return;
    lastInvitePrune = nowMs;
    try { inviteRequests.pruneExpired(); } catch { console.error("Invite request retention prune failed; will retry"); }
  };
  pruneInviteRequests();
  setInterval(() => { retryDeletes(); flushAiAlerts(); pruneInviteRequests(); try { oauth.pruneExpired(); } catch {} }, 60000).unref();
  const server = http.createServer((req, res) => {
    handle(req, res).catch(e => {
      const status = e.status || 500; if (status >= 500) console.error("request failed", e.code || "server_error");
      if (!res.headersSent) send(res, status, { error: e.code || "server_error", message: status >= 500 && !e.code ? "服务器出错" : e.message, ...(e.extra && typeof e.extra === "object" ? e.extra : {}) });
      else res.destroy();
    });
  });
  // Caddy keeps upstream connections alive for up to 2 minutes. Node's 5 s default
  // lets Node close a socket Caddy is about to reuse, which surfaces as a random 502.
  server.keepAliveTimeout = 125000;
  server.headersTimeout = 126000;
  server.listen(CFG.port, CFG.host, () => console.log(`薄肌日课已启动：http://${CFG.host}:${server.address().port}  （AI ${aiProxy.enabled ? `已配置 ${aiProxy.provider}/${aiProxy.model}${aiProxy.hasFallback ? "，备用 openrouter/" + aiProxy.fallbackModel : ""}` : "未配置"}）`));
  let stopping = false, exitCode = 0;
  const closeDatabases = () => {
    try { authentication.close(); } catch {}
    try { db.close(); } catch {}
  };
  const shutdown = code => {
    if (code) exitCode = code;
    if (stopping) return;
    stopping = true;
    server.close(() => { closeDatabases(); process.exit(exitCode); });
    server.closeIdleConnections();
    setTimeout(() => {
      server.closeAllConnections();
      closeDatabases();
      process.exit(exitCode);
    }, 5000).unref();
  };
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => shutdown(0));
  // After an unexpected error the process state is unknown. Stop taking requests,
  // close the databases cleanly and exit non-zero so systemd/Docker restart it.
  // The "exit" handler above releases the data lease, so backups keep working.
  const fatal = kind => error => {
    console.error(kind, error && error.stack ? error.stack : String(error));
    shutdown(1);
  };
  process.on("uncaughtException", fatal("Uncaught exception; restarting:"));
  process.on("unhandledRejection", fatal("Unhandled promise rejection; restarting:"));
})().catch(e => { console.error("Startup failed:", e.message); process.exitCode = 1; });
