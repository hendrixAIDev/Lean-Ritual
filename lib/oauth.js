"use strict";
const crypto = require("node:crypto");
const { isConsentSatisfied } = require("./auth");
const { prepareProfileDocForWrite } = require("./exercise-notes");
const { prepareDayDocForWrite } = require("./day-doc");
const {
  ensureUserTimezoneSchema,
  getStoredUserTimezone,
  setStoredUserTimezone,
  tryValidateTimezone,
} = require("./timezone");

const CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TOKEN_TTL_SEC = 3600;
const REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const RECEIPT_TTL_MS = 30 * 60 * 1000;
const HANDOFF_SESSION_TTL_SEC = 24 * 60 * 60;
const DCR_RATE_LIMIT = { windowMs: 3600 * 1000, max: 30 };
const MAX_DCR_BUCKETS = 10000;
const ALLOWED_SCOPES = ["fitness:read", "fitness:write", "feedback:write"];
const DEFAULT_SCOPE = ALLOWED_SCOPES.join(" ");
const ALLOWED_AUTH_METHODS = new Set(["none", "client_secret_post", "client_secret_basic"]);
const ALLOWED_RECEIPT_HASHES = new Set(["#progress", "#today", "#meals", "#me", "#review"]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PKCE_RE = /^[A-Za-z0-9_-]{43,128}$/;

function sha256Hex(raw) {
  return crypto.createHash("sha256").update(String(raw)).digest("hex");
}

function sha256Base64Url(raw) {
  return crypto.createHash("sha256").update(String(raw)).digest("base64url");
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function escHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function parseCookiesFromHeader(raw) {
  const out = Object.create(null);
  if (typeof raw !== "string" || !raw) return out;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    if (!k || FORBIDDEN_KEYS.has(k)) continue;
    const v = part.slice(eq + 1).trim();
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return out;
}

function parseCookies(req) {
  return parseCookiesFromHeader(req?.headers?.cookie);
}

function detectLang(req, url) {
  const q = url?.searchParams?.get("lang");
  if (q === "en" || q === "zh") return q;
  const hdr = String(req?.headers?.["accept-language"] || "").toLowerCase();
  if (hdr && !hdr.includes("zh")) return "en";
  return "zh";
}

function validateRedirectUri(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s || s.length > 2048 || /[\x00-\x1f\x7f\s*]/.test(s) || s.includes("#")) return null;
  const schemeEnd = s.indexOf("://");
  if (schemeEnd <= 0) return null;
  const afterScheme = s.slice(schemeEnd + 3);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const authority = authorityEnd >= 0 ? afterScheme.slice(0, authorityEnd) : afterScheme;
  // Reject any userinfo (including empty-userinfo like https://@evil.com/cb).
  if (!authority || authority.includes("@")) return null;

  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.username || u.password || u.hash) return null;
  if (u.protocol === "https:") {
    if (!u.hostname) return null;
    return s;
  }
  if (u.protocol === "http:") {
    const host = u.hostname.toLowerCase();
    if (host === "127.0.0.1" || host === "localhost" || host === "[::1]") {
      return s;
    }
  }
  return null;
}

function sanitizeScope(raw, { strict = false } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return DEFAULT_SCOPE;
  if (typeof raw !== "string") return strict ? null : DEFAULT_SCOPE;
  const requested = raw.trim().split(/\s+/).filter(Boolean);
  const valid = requested.filter(s => ALLOWED_SCOPES.includes(s));
  if (!valid.length) return strict ? null : DEFAULT_SCOPE;
  if (strict && valid.length !== requested.length) return null;
  return [...new Set(valid)].join(" ");
}

function hasScope(grantedScopeStr, requiredScope) {
  if (!requiredScope) return true;
  if (typeof grantedScopeStr !== "string" || !grantedScopeStr.trim()) return false;
  return grantedScopeStr.trim().split(/\s+/).includes(requiredScope);
}

function appendSetCookie(res, cookieVal) {
  if (!cookieVal) return;
  const existing = res.getHeader("Set-Cookie");
  if (!existing) {
    res.setHeader("Set-Cookie", [cookieVal]);
  } else if (Array.isArray(existing)) {
    res.setHeader("Set-Cookie", [...existing, cookieVal]);
  } else {
    res.setHeader("Set-Cookie", [existing, cookieVal]);
  }
}

function buildCookieHeader(name, value, { maxAge = 600, secure = false, path = "/", sameSite = "Lax" } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`, "HttpOnly", `SameSite=${sameSite}`, `Max-Age=${maxAge}`];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id, X-LeanRitual-Client",
    "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
    "Access-Control-Max-Age": "86400",
  };
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function sendHtml(res, status, html, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(html);
}

function isOriginAllowedForPost(req, expectedOrigin) {
  const origin = req.headers.origin;
  if (typeof origin === "string" && origin.trim()) {
    return origin.trim() === expectedOrigin;
  }
  const referer = req.headers.referer;
  if (typeof referer === "string" && referer.trim()) {
    try { return new URL(referer).origin === expectedOrigin; } catch { return false; }
  }
  return true;
}

function hasColumn(db, table, col) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col);
}

function ensureOAuthSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS oauth_clients (
      client_id TEXT PRIMARY KEY,
      client_secret_hash TEXT,
      client_name TEXT NOT NULL,
      redirect_uris TEXT NOT NULL,
      grant_types TEXT NOT NULL,
      response_types TEXT NOT NULL,
      token_endpoint_auth_method TEXT NOT NULL,
      scope TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_codes (
      code_hash TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      uid TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      scope TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      code_challenge_method TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER,
      grant_id TEXT NOT NULL,
      owner_proof_hash TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS oauth_codes_uid_idx ON oauth_codes(uid);
    CREATE TABLE IF NOT EXISTS oauth_tokens (
      token_hash TEXT PRIMARY KEY,
      grant_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      uid TEXT NOT NULL,
      scope TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER,
      owner_proof_hash TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS oauth_tokens_uid_idx ON oauth_tokens(uid);
    CREATE INDEX IF NOT EXISTS oauth_tokens_grant_idx ON oauth_tokens(grant_id);
    CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
      token_hash TEXT PRIMARY KEY,
      grant_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      uid TEXT NOT NULL,
      scope TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER,
      revoked_at INTEGER,
      owner_proof_hash TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS oauth_refresh_uid_idx ON oauth_refresh_tokens(uid);
    CREATE INDEX IF NOT EXISTS oauth_refresh_grant_idx ON oauth_refresh_tokens(grant_id);
    CREATE TABLE IF NOT EXISTS receipt_links (
      token_hash TEXT PRIMARY KEY,
      uid TEXT NOT NULL,
      target_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS receipt_links_uid_idx ON receipt_links(uid);
    CREATE TABLE IF NOT EXISTS handoff_sessions (
      token_hash TEXT PRIMARY KEY,
      uid TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS handoff_sessions_uid_idx ON handoff_sessions(uid);
    CREATE TABLE IF NOT EXISTS shadow_owner_proofs (
      uid TEXT PRIMARY KEY,
      proof_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  for (const tbl of ["oauth_codes", "oauth_tokens", "oauth_refresh_tokens"]) {
    if (!hasColumn(db, tbl, "owner_proof_hash")) {
      db.exec(`ALTER TABLE ${tbl} ADD COLUMN owner_proof_hash TEXT`);
    }
  }
}

async function readFormOrJson(req, readBody, maxBytes = 65536) {
  const buf = await readBody(req, maxBytes);
  const raw = buf.toString("utf8");
  const ct = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (ct === "application/json") {
    try {
      const parsed = JSON.parse(raw || "{}");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return Object.create(null);
      const out = Object.create(null);
      for (const [k, v] of Object.entries(parsed)) {
        if (!FORBIDDEN_KEYS.has(k)) out[k] = v;
      }
      return out;
    } catch {
      const err = new Error("Invalid JSON body");
      err.status = 400;
      err.code = "invalid_request";
      throw err;
    }
  }
  const params = new URLSearchParams(raw);
  const out = Object.create(null);
  for (const [k, v] of params.entries()) {
    if (!FORBIDDEN_KEYS.has(k)) out[k] = v;
  }
  return out;
}

function renderNocturneShell({ lang, title, heading, subtitle, bodyHtml, langLinksHtml = "", extraScriptSrc = "" }) {
  const htmlLang = lang === "en" ? "en" : "zh-CN";
  const scriptTag = extraScriptSrc ? `\n<script src="${escHtml(extraScriptSrc)}" defer></script>` : "";
  return `<!doctype html>
<html lang="${htmlLang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#050A08">
<title>${escHtml(title)}</title>
<link rel="icon" type="image/svg+xml" href="/icons/icon.svg">
<link rel="stylesheet" href="/site/theme.css">
<link rel="stylesheet" href="/site/login.css">${scriptTag}
<style>
.lang-sw a{min-width:var(--tap);min-height:var(--tap);padding:0 12px;display:grid;place-items:center;border-radius:var(--r-pill);font:500 var(--fs-sm)/1 var(--f-body);color:var(--muted);text-decoration:none}
.lang-sw a.on{background:var(--selected);color:var(--ivory)}
.lang-sw a:hover{color:var(--ivory)}
.scope-list{margin:0;padding:0 0 0 18px;display:flex;flex-direction:column;gap:6px;color:var(--text-read);font-size:var(--fs-sm)}
.acct-pill{display:flex;flex-direction:column;gap:4px;padding:var(--sp-3) var(--sp-4);border:1px solid var(--line);border-radius:var(--r-md);background:var(--glass);font-size:var(--fs-sm)}
.acct-pill strong{color:var(--ivory);font-size:var(--fs-base)}
.acct-pill span{color:var(--muted)}
.btn-link{display:inline-flex;align-items:center;justify-content:center;width:100%;min-height:46px;padding:var(--sp-2) var(--sp-4);border:1px solid var(--line-strong);border-radius:var(--r-pill);background:var(--solid);color:var(--ivory);font:500 var(--fs-sm)/1.3 var(--f-body);text-decoration:none;text-align:center}
.btn-link:hover{background:var(--solid-hi);border-color:var(--field-line)}
.action-stack{display:flex;flex-direction:column;gap:var(--sp-3)}
.sub-note{margin:0;color:var(--muted);font-size:var(--fs-xs);line-height:1.6}
.sub-note a{color:var(--emerald-hi);text-decoration:underline;text-underline-offset:3px}
</style>
</head>
<body>
<main>
  <div class="top-row">
    <h1>${escHtml(heading)}</h1>
    ${langLinksHtml ? `<nav class="lang-sw" aria-label="${lang === "en" ? "Language" : "语言"}">${langLinksHtml}</nav>` : ""}
  </div>
  <p id="subtitle">${escHtml(subtitle)}</p>
  <section class="card" aria-label="${escHtml(title)}">
    ${bodyHtml}
  </section>
</main>
</body>
</html>`;
}

function createOAuth({
  db,
  baseURL,
  cookieSecure = false,
  getAuth,
  accountData,
  docQuota = null,
  clientIP,
  readBody,
  now = Date.now,
  dcrLimit = DCR_RATE_LIMIT,
}) {
  ensureOAuthSchema(db);
  ensureUserTimezoneSchema(db);
  const origin = new URL(baseURL).origin;
  const dcrBuckets = new Map();

  function captureOAuthTimezone(uid, rawTimezone) {
    const tz = tryValidateTimezone(rawTimezone);
    if (!tz || !uid) return;
    const profPath = `data/users/${uid}/app/app/profile`;
    const runAtomic = fn => {
      if (docQuota && typeof docQuota.transaction === "function") {
        return docQuota.transaction(fn);
      }
      db.exec("BEGIN IMMEDIATE");
      try {
        const res = fn();
        db.exec("COMMIT");
        return res;
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch {}
        throw err;
      }
    };
    try {
      runAtomic(() => {
        const profRow = db.prepare("SELECT data FROM docs WHERE path = ?").get(profPath);
        const prof = profRow ? JSON.parse(profRow.data) : null;
        const existingTz = tryValidateTimezone(prof?.timezone) || getStoredUserTimezone(db, uid);
        if (existingTz) return;
        const t = now();
        if (prof && typeof prof === "object" && !Array.isArray(prof)) {
          const nextProf = prepareProfileDocForWrite(profPath, prof, { ...prof, timezone: tz }, {});
          const writeProfile = serialized => {
            db.prepare("UPDATE docs SET data = ?, updated = ? WHERE path = ?").run(
              serialized,
              new Date(t).toISOString(),
              profPath
            );
          };
          if (docQuota && typeof docQuota.writeInTransaction === "function") {
            docQuota.writeInTransaction(uid, profPath, nextProf, writeProfile);
          } else {
            writeProfile(JSON.stringify(nextProf));
          }
        }
        setStoredUserTimezone(db, uid, tz, t);
      });
    } catch (err) {
      if (err && err.code === "doc_quota") {
        return;
      }
      throw err;
    }
  }

  function checkDcrRateLimit(ip) {
    const t = now();
    for (const [k, v] of dcrBuckets) {
      if (t >= v.resetAt) dcrBuckets.delete(k);
    }
    if (dcrBuckets.size >= MAX_DCR_BUCKETS && !dcrBuckets.has(ip)) {
      let drop = dcrBuckets.size - MAX_DCR_BUCKETS + 1;
      for (const k of dcrBuckets.keys()) {
        dcrBuckets.delete(k);
        if (--drop <= 0) break;
      }
    }
    const entry = dcrBuckets.get(ip);
    if (!entry || t >= entry.resetAt) {
      dcrBuckets.set(ip, { count: 1, resetAt: t + dcrLimit.windowMs });
      return true;
    }
    if (entry.count >= dcrLimit.max) return false;
    entry.count += 1;
    return true;
  }

  function getClient(clientId) {
    if (typeof clientId !== "string" || !clientId.trim()) return null;
    const row = db.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").get(clientId.trim());
    if (!row) return null;
    return {
      ...row,
      redirect_uris: JSON.parse(row.redirect_uris),
      grant_types: JSON.parse(row.grant_types),
      response_types: JSON.parse(row.response_types),
    };
  }

  function revokeGrant(grantId) {
    const t = now();
    db.prepare("UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE grant_id = ?").run(t, grantId);
    db.prepare("UPDATE oauth_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE grant_id = ?").run(t, grantId);
  }

  function revokeByTokenHash(tokenHash) {
    const t = now();
    db.exec("BEGIN IMMEDIATE");
    try {
      const rRow = db.prepare(
        "SELECT uid, client_id, grant_id, revoked_at, expires_at FROM oauth_refresh_tokens WHERE token_hash = ?"
      ).get(tokenHash);
      const aRow = rRow ? null : db.prepare(
        "SELECT uid, client_id, grant_id, revoked_at, expires_at FROM oauth_tokens WHERE token_hash = ?"
      ).get(tokenHash);
      const match = rRow || aRow;
      if (!match || match.revoked_at !== null) {
        db.exec("COMMIT");
        return false;
      }
      // Only apply client-wide revocation when the presented token's grant is still active,
      // making completed revocations strictly idempotent so retrying an old disconnect never
      // invalidates a newly authorized session for the same (uid, client_id).
      const grantStillActive = Boolean(
        db.prepare(
          "SELECT 1 FROM oauth_tokens WHERE grant_id = ? AND revoked_at IS NULL AND expires_at > ? LIMIT 1"
        ).get(match.grant_id, t) ||
        db.prepare(
          "SELECT 1 FROM oauth_refresh_tokens WHERE grant_id = ? AND revoked_at IS NULL AND expires_at > ? LIMIT 1"
        ).get(match.grant_id, t)
      );
      if (!grantStillActive) {
        db.exec("COMMIT");
        return false;
      }
      db.prepare("UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE uid = ? AND client_id = ?").run(t, match.uid, match.client_id);
      db.prepare("UPDATE oauth_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE uid = ? AND client_id = ?").run(t, match.uid, match.client_id);
      db.prepare("UPDATE oauth_codes SET used_at = COALESCE(used_at, ?) WHERE uid = ? AND client_id = ?").run(t, match.uid, match.client_id);
      db.exec("COMMIT");
      return true;
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
  }

  function revokeAllUserGrants(uid, { keepOwnerProofHash = null } = {}) {
    const t = now();
    if (keepOwnerProofHash) {
      db.prepare("UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE uid = ? AND (owner_proof_hash IS NULL OR owner_proof_hash != ?)").run(t, uid, keepOwnerProofHash);
      db.prepare("UPDATE oauth_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE uid = ? AND (owner_proof_hash IS NULL OR owner_proof_hash != ?)").run(t, uid, keepOwnerProofHash);
      db.prepare("UPDATE oauth_codes SET used_at = COALESCE(used_at, ?) WHERE uid = ? AND (owner_proof_hash IS NULL OR owner_proof_hash != ?)").run(t, uid, keepOwnerProofHash);
    } else {
      db.prepare("UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE uid = ?").run(t, uid);
      db.prepare("UPDATE oauth_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE uid = ?").run(t, uid);
      db.prepare("UPDATE oauth_codes SET used_at = COALESCE(used_at, ?) WHERE uid = ?").run(t, uid);
    }
  }

  function recordHandoffSession(sessionToken, uid) {
    if (!sessionToken || !uid) return;
    const t = now();
    db.prepare(
      "INSERT OR REPLACE INTO handoff_sessions (token_hash, uid, expires_at, created_at) VALUES (?, ?, ?, ?)"
    ).run(sha256Hex(sessionToken), uid, t + HANDOFF_SESSION_TTL_SEC * 1000, new Date(t).toISOString());
  }

  function getHandoffState(sessionToken) {
    if (typeof sessionToken !== "string" || !sessionToken) return "none";
    const row = db.prepare("SELECT expires_at FROM handoff_sessions WHERE token_hash = ?").get(sha256Hex(sessionToken));
    if (!row) return "none";
    return row.expires_at > now() ? "active" : "expired";
  }

  function isHandoffToken(sessionToken) {
    return getHandoffState(sessionToken) !== "none";
  }

  function issueShadowOwnerProof(uid) {
    const proofToken = "lrp_" + crypto.randomBytes(32).toString("base64url");
    const proofHash = sha256Hex(proofToken);
    db.prepare(
      "INSERT OR REPLACE INTO shadow_owner_proofs (uid, proof_hash, created_at) VALUES (?, ?, ?)"
    ).run(uid, proofHash, new Date(now()).toISOString());
    return { proofToken, proofHash };
  }

  function hasValidShadowOwnerProof(cookieHeader, shadowUid) {
    if (!shadowUid || typeof cookieHeader !== "string" || !cookieHeader) {
      return { valid: false, proofHash: null };
    }
    const cookies = parseCookiesFromHeader(cookieHeader);
    const rawProof = cookies.lr_shadow_owner_proof;
    if (typeof rawProof !== "string" || !rawProof) return { valid: false, proofHash: null };
    const row = db.prepare("SELECT proof_hash FROM shadow_owner_proofs WHERE uid = ?").get(shadowUid);
    if (!row || !row.proof_hash) return { valid: false, proofHash: null };
    const candidateHash = sha256Hex(rawProof);
    if (!timingSafeEqualStr(candidateHash, row.proof_hash)) {
      return { valid: false, proofHash: null };
    }
    return { valid: true, proofHash: row.proof_hash };
  }

  function reconcileShadowGrantsOnClaim(uid, cookieHeader = "") {
    const check = hasValidShadowOwnerProof(cookieHeader, uid);
    db.exec("BEGIN IMMEDIATE");
    try {
      if (check.valid && check.proofHash) {
        revokeAllUserGrants(uid, { keepOwnerProofHash: check.proofHash });
      } else {
        revokeAllUserGrants(uid);
      }
      db.prepare("DELETE FROM shadow_owner_proofs WHERE uid = ?").run(uid);
      db.prepare("DELETE FROM receipt_links WHERE uid = ?").run(uid);
      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
    return { preservedSameBrowserGrants: check.valid };
  }

  function createAuthCode({ clientId, uid, redirectUri, scope, codeChallenge, codeChallengeMethod, ownerProofHash = null }) {
    const rawCode = "lrc_" + crypto.randomBytes(32).toString("base64url");
    const codeHash = sha256Hex(rawCode);
    const grantId = "gr_" + crypto.randomBytes(16).toString("base64url");
    const t = now();
    db.prepare(
      "INSERT INTO oauth_codes (code_hash, client_id, uid, redirect_uri, scope, code_challenge, code_challenge_method, expires_at, used_at, grant_id, owner_proof_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)"
    ).run(codeHash, clientId, uid, redirectUri, scope, codeChallenge, codeChallengeMethod, t + CODE_TTL_MS, grantId, ownerProofHash, new Date(t).toISOString());
    return { code: rawCode, grantId };
  }

  function issueTokenPairInTx({ grantId, clientId, uid, scope, ownerProofHash = null }) {
    const t = now();
    const iso = new Date(t).toISOString();
    const accessToken = "lra_" + crypto.randomBytes(32).toString("base64url");
    const refreshToken = "lrr_" + crypto.randomBytes(32).toString("base64url");
    db.prepare(
      "INSERT INTO oauth_tokens (token_hash, grant_id, client_id, uid, scope, expires_at, revoked_at, owner_proof_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)"
    ).run(sha256Hex(accessToken), grantId, clientId, uid, scope, t + ACCESS_TOKEN_TTL_SEC * 1000, ownerProofHash, iso);
    db.prepare(
      "INSERT INTO oauth_refresh_tokens (token_hash, grant_id, client_id, uid, scope, expires_at, used_at, revoked_at, owner_proof_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)"
    ).run(sha256Hex(refreshToken), grantId, clientId, uid, scope, t + REFRESH_TOKEN_TTL_MS, ownerProofHash, iso);
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SEC,
      refresh_token: refreshToken,
      scope,
    };
  }

  function verifyClientAuth(req, body, client) {
    if (client.token_endpoint_auth_method === "none") return true;
    let presentedSecret = "";
    let presentedId = typeof body.client_id === "string" ? body.client_id.trim() : "";
    const authHdr = req.headers.authorization;
    if (typeof authHdr === "string" && authHdr.toLowerCase().startsWith("basic ")) {
      try {
        const decoded = Buffer.from(authHdr.slice(6).trim(), "base64").toString("utf8");
        const idx = decoded.indexOf(":");
        if (idx >= 0) {
          presentedId = decodeURIComponent(decoded.slice(0, idx));
          presentedSecret = decodeURIComponent(decoded.slice(idx + 1));
        }
      } catch {
        return false;
      }
    } else if (typeof body.client_secret === "string") {
      presentedSecret = body.client_secret;
    }
    if (presentedId !== client.client_id || !presentedSecret || !client.client_secret_hash) return false;
    return timingSafeEqualStr(sha256Hex(presentedSecret), client.client_secret_hash);
  }

  function createReceiptLink(uid, targetHash = "#progress", { isShadow = false, scope = "" } = {}) {
    const safeHash = ALLOWED_RECEIPT_HASHES.has(targetHash) ? targetHash : "#progress";
    // P0-2: Verified (non-shadow) accounts NEVER receive auto-login /r/<token> URLs,
    // and read-only tokens NEVER mint shadow handoff sessions.
    if (!isShadow || !hasScope(scope, "fitness:write")) {
      return `${origin}/${safeHash}`;
    }
    const rawToken = crypto.randomBytes(24).toString("base64url");
    const t = now();
    db.prepare(
      "INSERT INTO receipt_links (token_hash, uid, target_hash, expires_at, used_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)"
    ).run(sha256Hex(rawToken), uid, safeHash, t + RECEIPT_TTL_MS, new Date(t).toISOString());
    return `${origin}/r/${rawToken}`;
  }

  function pruneExpired() {
    const t = now();
    db.prepare("DELETE FROM receipt_links WHERE expires_at <= ? OR (used_at IS NOT NULL AND used_at <= ?)").run(t, t - 3600 * 1000);
    db.prepare("DELETE FROM oauth_codes WHERE expires_at <= ?").run(t - 3600 * 1000);
    // Retain expired handoff markers for 8 days (> Better Auth's 7-day session TTL) so an expired
    // handoff session can NEVER be pruned away and misclassified as a normal session.
    db.prepare("DELETE FROM handoff_sessions WHERE expires_at <= ?").run(t - 8 * 24 * 60 * 60 * 1000);
    db.prepare("DELETE FROM oauth_tokens WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at <= ?)").run(t - 86400 * 1000, t - 86400 * 1000);
    db.prepare("DELETE FROM oauth_refresh_tokens WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at <= ?)").run(t - 86400 * 1000, t - 86400 * 1000);
  }

  function mergeDayDocs(targetDay, shadowDay, date) {
    if (!targetDay) return { ...shadowDay, date };
    const out = JSON.parse(JSON.stringify(targetDay));
    out.date = out.date || date;

    if (shadowDay.checkin && typeof shadowDay.checkin === "object") {
      out.checkin = { ...(out.checkin || {}) };
      for (const [k, v] of Object.entries(shadowDay.checkin)) {
        if (FORBIDDEN_KEYS.has(k)) continue;
        if ((out.checkin[k] === undefined || out.checkin[k] === null || out.checkin[k] === "") && v !== undefined && v !== null && v !== "") {
          out.checkin[k] = v;
        }
      }
    }

    if (Array.isArray(shadowDay.meals) && shadowDay.meals.length) {
      const existingMeals = Array.isArray(out.meals) ? out.meals : [];
      const seenIds = new Set(existingMeals.map(m => m?.id).filter(Boolean));
      const mergedMeals = [...existingMeals];
      for (const m of shadowDay.meals) {
        if (m && (!m.id || !seenIds.has(m.id))) {
          mergedMeals.push(m);
          if (m.id) seenIds.add(m.id);
        }
      }
      out.meals = mergedMeals;
    }

    if (Array.isArray(shadowDay.cardio) && shadowDay.cardio.length) {
      const existingCardio = Array.isArray(out.cardio) ? out.cardio : [];
      const seenIds = new Set(existingCardio.map(c => c?.id).filter(Boolean));
      const mergedCardio = [...existingCardio];
      for (const c of shadowDay.cardio) {
        if (c && (!c.id || !seenIds.has(c.id))) {
          mergedCardio.push(c);
          if (c.id) seenIds.add(c.id);
        }
      }
      out.cardio = mergedCardio;
    }

    if (shadowDay.workout?.done && !out.workout?.done) {
      out.workout = JSON.parse(JSON.stringify(shadowDay.workout));
    }

    if (out.mealsComplete === undefined && typeof shadowDay.mealsComplete === "boolean" && Array.isArray(out.meals) && out.meals.length > 0) {
      out.mealsComplete = shadowDay.mealsComplete;
    }
    return out;
  }

  function mergeProfileDocs(targetProfile, shadowProfile, preferredTargetTz = null) {
    if (!targetProfile) {
      const out = JSON.parse(JSON.stringify(shadowProfile));
      if (preferredTargetTz) out.timezone = preferredTargetTz;
      return out;
    }
    const out = JSON.parse(JSON.stringify(targetProfile));
    const targetTz = tryValidateTimezone(out.timezone) || preferredTargetTz;
    const shadowTz = tryValidateTimezone(shadowProfile?.timezone);
    if (targetTz) out.timezone = targetTz;
    else if (shadowTz) out.timezone = shadowTz;
    if (shadowProfile?.exNotes && typeof shadowProfile.exNotes === "object") {
      const nextNotes = Object.create(null);
      for (const [k, v] of Object.entries(out.exNotes || {})) {
        if (!FORBIDDEN_KEYS.has(k)) nextNotes[k] = v;
      }
      for (const [k, v] of Object.entries(shadowProfile.exNotes)) {
        if (!FORBIDDEN_KEYS.has(k) && !Object.prototype.hasOwnProperty.call(nextNotes, k)) {
          nextNotes[k] = v;
        }
      }
      out.exNotes = Object.assign({}, nextNotes);
    }
    return out;
  }

  function mergeShadowIntoUser(shadowUid, targetUid, { cookieHeader = "", allowTokenRepoint = false } = {}) {
    const auth = getAuth();
    if (!shadowUid || !targetUid || shadowUid === targetUid) {
      throw Object.assign(new Error("Invalid shadow merge users"), { status: 400, code: "bad_request" });
    }
    const shadowUser = auth.getUserById(shadowUid);
    const targetUser = auth.getUserById(targetUid);
    if (!shadowUser || !shadowUser.isShadow) {
      throw Object.assign(new Error("Source account is not a shadow account"), { status: 400, code: "not_shadow_account" });
    }
    if (!targetUser || targetUser.isShadow) {
      throw Object.assign(new Error("Target account must be a registered account"), { status: 400, code: "invalid_target_account" });
    }
    accountData.ensureActive(targetUid);

    const proofCheck = allowTokenRepoint
      ? hasValidShadowOwnerProof(cookieHeader, shadowUid)
      : { valid: false, proofHash: null };

    const nowIso = new Date(now()).toISOString();
    let mergedDocs = 0;
    let repointedTokens = 0;
    let revokedTokens = 0;

    db.exec("BEGIN IMMEDIATE");
    try {
      const shadowDocs = db.prepare("SELECT path, data, updated FROM docs WHERE uid = ?").all(shadowUid);
      const prefix = `data/users/${shadowUid}/`;
      const targetPrefix = `data/users/${targetUid}/`;
      const targetProfPath = `${targetPrefix}app/app/profile`;
      const shadowProfPath = `${prefix}app/app/profile`;

      // Read original target and shadow timezone stores BEFORE copying any shadow documents
      // so a registered target user's saved timezone always takes precedence over the shadow's.
      const origTargetProfRow = db.prepare("SELECT data FROM docs WHERE path = ?").get(targetProfPath);
      const origTargetProf = origTargetProfRow ? JSON.parse(origTargetProfRow.data) : null;
      const origTargetTz = tryValidateTimezone(origTargetProf?.timezone) || getStoredUserTimezone(db, targetUid);

      const origShadowProfRow = db.prepare("SELECT data FROM docs WHERE path = ?").get(shadowProfPath);
      const origShadowProf = origShadowProfRow ? JSON.parse(origShadowProfRow.data) : null;
      const origShadowTz = tryValidateTimezone(origShadowProf?.timezone) || getStoredUserTimezone(db, shadowUid);
      const effectiveTargetTz = origTargetTz || origShadowTz || null;

      for (const row of shadowDocs) {
        if (!row.path.startsWith(prefix)) continue;
        const suffix = row.path.slice(prefix.length);
        const destPath = targetPrefix + suffix;
        const destParent = destPath.split("/").slice(0, -1).join("/");
        const shadowData = JSON.parse(row.data);
        const existingRow = db.prepare("SELECT data FROM docs WHERE path = ?").get(destPath);
        const existingData = existingRow ? JSON.parse(existingRow.data) : null;

        let nextData;
        const dayMatch = suffix.match(/^app\/days\/(\d{4}-\d{2}-\d{2})$/);
        if (dayMatch) {
          nextData = prepareDayDocForWrite(destPath, existingData, mergeDayDocs(existingData, shadowData, dayMatch[1]), { strict: false });
        } else if (suffix === "app/app/profile") {
          nextData = prepareProfileDocForWrite(destPath, existingData, mergeProfileDocs(existingData, shadowData, origTargetTz), {});
        } else if (!existingData) {
          nextData = shadowData;
        } else {
          nextData = null;
        }

        if (nextData) {
          db.prepare(
            "INSERT INTO docs (path, uid, parent, data, updated) VALUES (?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET data = excluded.data, updated = excluded.updated"
          ).run(destPath, targetUid, destParent, JSON.stringify(nextData), nowIso);
          mergedDocs++;
        }
      }
      db.prepare("DELETE FROM docs WHERE uid = ?").run(shadowUid);

      if (effectiveTargetTz) {
        setStoredUserTimezone(db, targetUid, effectiveTargetTz, now());
        const targetProfRow = db.prepare("SELECT data FROM docs WHERE path = ?").get(targetProfPath);
        const targetProf = targetProfRow ? JSON.parse(targetProfRow.data) : null;
        if (targetProf && tryValidateTimezone(targetProf.timezone) !== effectiveTargetTz) {
          const updatedProf = prepareProfileDocForWrite(targetProfPath, targetProf, { ...targetProf, timezone: effectiveTargetTz }, {});
          db.prepare("UPDATE docs SET data = ?, updated = ? WHERE path = ?").run(
            JSON.stringify(updatedProf),
            nowIso,
            targetProfPath
          );
        }
      }
      db.prepare("DELETE FROM user_timezones WHERE uid = ?").run(shadowUid);

      const hasFeedback = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'feedback'").get();
      if (hasFeedback) {
        db.prepare("UPDATE feedback SET uid = ? WHERE uid = ?").run(targetUid, shadowUid);
      }

      // P0-1: Only repoint OAuth grants when the browser proves cryptographic same-browser shadow ownership.
      // Otherwise revoke ALL shadow OAuth tokens, refresh tokens, and auth codes so remote attacker tokens die immediately!
      if (proofCheck.valid && proofCheck.proofHash) {
        revokeAllUserGrants(shadowUid, { keepOwnerProofHash: proofCheck.proofHash });
        const tUpd = db.prepare(
          "UPDATE oauth_tokens SET uid = ? WHERE uid = ? AND owner_proof_hash = ? AND revoked_at IS NULL"
        ).run(targetUid, shadowUid, proofCheck.proofHash);
        db.prepare(
          "UPDATE oauth_refresh_tokens SET uid = ? WHERE uid = ? AND owner_proof_hash = ? AND revoked_at IS NULL"
        ).run(targetUid, shadowUid, proofCheck.proofHash);
        db.prepare(
          "UPDATE oauth_codes SET uid = ? WHERE uid = ? AND owner_proof_hash = ? AND used_at IS NULL"
        ).run(targetUid, shadowUid, proofCheck.proofHash);
        repointedTokens = tUpd.changes || 0;
        db.prepare("DELETE FROM oauth_tokens WHERE uid = ?").run(shadowUid);
        db.prepare("DELETE FROM oauth_refresh_tokens WHERE uid = ?").run(shadowUid);
        db.prepare("DELETE FROM oauth_codes WHERE uid = ?").run(shadowUid);
      } else {
        const rev = db.prepare("DELETE FROM oauth_tokens WHERE uid = ?").run(shadowUid);
        db.prepare("DELETE FROM oauth_refresh_tokens WHERE uid = ?").run(shadowUid);
        db.prepare("DELETE FROM oauth_codes WHERE uid = ?").run(shadowUid);
        revokedTokens = rev.changes || 0;
      }

      const hasMilestones = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'connector_milestones'").get();
      if (hasMilestones) {
        const sMs = db.prepare("SELECT * FROM connector_milestones WHERE uid = ?").get(shadowUid);
        if (sMs) {
          const tMs = db.prepare("SELECT * FROM connector_milestones WHERE uid = ?").get(targetUid);
          if (!tMs) {
            db.prepare("UPDATE connector_milestones SET uid = ? WHERE uid = ?").run(targetUid, shadowUid);
          } else {
            db.prepare(
              "UPDATE connector_milestones SET chat_workouts = chat_workouts + ?, chat_meals = chat_meals + ? WHERE uid = ?"
            ).run(sMs.chat_workouts || 0, sMs.chat_meals || 0, targetUid);
            db.prepare("DELETE FROM connector_milestones WHERE uid = ?").run(shadowUid);
          }
        }
      }

      db.prepare("DELETE FROM receipt_links WHERE uid = ?").run(shadowUid);
      db.prepare("DELETE FROM handoff_sessions WHERE uid = ?").run(shadowUid);
      db.prepare("DELETE FROM shadow_owner_proofs WHERE uid = ?").run(shadowUid);
      for (const tbl of ["user_credits", "credit_ledger", "ai_free_daily_usage", "ai_usage", "feedback_usage"]) {
        const hasTbl = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tbl);
        if (hasTbl) db.prepare(`DELETE FROM ${tbl} WHERE uid = ?`).run(shadowUid);
      }
      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }

    auth.deleteShadowUser(shadowUid);
    return { ok: true, mergedFrom: shadowUid, targetUid, mergedDocs, repointedTokens, revokedTokens };
  }

  function authenticateBearer(req) {
    const authHdr = req?.headers?.authorization;
    if (typeof authHdr !== "string" || !authHdr.toLowerCase().startsWith("bearer ")) return null;
    const rawToken = authHdr.slice(7).trim();
    if (!rawToken || rawToken.length > 512) return null;
    const row = db.prepare(
      "SELECT token_hash, grant_id, client_id, uid, scope, expires_at, revoked_at FROM oauth_tokens WHERE token_hash = ?"
    ).get(sha256Hex(rawToken));
    if (!row || row.revoked_at !== null || row.expires_at <= now()) return null;
    const auth = getAuth();
    const user = auth.getUserById(row.uid);
    if (!user) return null;
    accountData.ensureActive(user.id);
    if (!user.isShadow && !isConsentSatisfied(user)) {
      return { user, tokenRow: row, scope: row.scope, consentRequired: true };
    }
    return { user, tokenRow: row, scope: row.scope, consentRequired: false };
  }

  function wwwAuthenticateHeader(extra = "") {
    const base = `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
    return extra ? `${base}, ${extra}` : base;
  }

  function renderAuthorizeError(res, lang, msg, status = 400) {
    const title = lang === "en" ? "Authorization Error · Lean Ritual" : "授权错误 · 薄肌日课";
    const heading = lang === "en" ? "Lean Ritual" : "薄肌日课";
    const html = renderNocturneShell({
      lang,
      title,
      heading,
      subtitle: lang === "en" ? "Connector authorization could not be completed." : "无法完成连接器授权。",
      bodyHtml: `<p class="err" role="alert">${escHtml(msg)}</p><a class="btn-link" href="/">${lang === "en" ? "Back to Lean Ritual" : "返回薄肌日课"}</a>`,
    });
    sendHtml(res, status, html);
  }

  function renderScopeListHtml(scopeStr, isEn) {
    const list = scopeStr.trim().split(/\s+/).filter(Boolean);
    const items = [];
    if (list.includes("fitness:write")) {
      items.push(isEn ? "Log body weight, steps, meals, workouts, cardio, and plan adjustments" : "记录每日体重、步数、饮食宏量、力量训练、有氧与计划微调");
    }
    if (list.includes("fitness:read")) {
      items.push(isEn ? "Read today's workout targets, 7-day trends, and 14-day review context" : "读取今日训练计划、7 日均重趋势与 14 天复盘数据");
    }
    if (list.includes("feedback:write")) {
      items.push(isEn ? "Submit product feedback ($0 extra server AI cost)" : "提交产品意见反馈（不消耗服务器 AI 额度）");
    }
    return `<ul class="scope-list">${items.map(x => `<li>${escHtml(x)}</li>`).join("")}</ul>`;
  }

  function renderAuthorizePage(res, { url, lang, client, redirectUri, scope, state, codeChallenge, codeChallengeMethod, sessionUser, csrfToken }) {
    const isEn = lang === "en";
    const buildLangHref = targetLang => {
      const nextUrl = new URL(url.pathname + url.search, origin);
      nextUrl.searchParams.set("lang", targetLang);
      return nextUrl.pathname + nextUrl.search;
    };
    const langLinksHtml = `<a href="${escHtml(buildLangHref("zh"))}"${!isEn ? ' class="on" aria-current="page"' : ""}>中文</a><a href="${escHtml(buildLangHref("en"))}"${isEn ? ' class="on" aria-current="page"' : ""}>English</a>`;
    const currentAuthPath = url.pathname + url.search;
    const loginHref = `/login.html?next=${encodeURIComponent(currentAuthPath)}&lang=${lang}`;

    const hiddenFields = [
      ["csrf_token", csrfToken],
      ["client_id", client.client_id],
      ["redirect_uri", redirectUri],
      ["response_type", "code"],
      ["scope", scope],
      ["state", state || ""],
      ["code_challenge", codeChallenge],
      ["code_challenge_method", codeChallengeMethod],
      ["lang", lang],
      ["timezone", ""],
    ].map(([k, v]) => `<input type="hidden" name="${escHtml(k)}" value="${escHtml(v)}">`).join("");

    const scopesHtml = renderScopeListHtml(scope, isEn);

    let bodyHtml = "";
    if (sessionUser && !sessionUser.isShadow && !isConsentSatisfied(sessionUser)) {
      bodyHtml = `
        <p class="info-box">${isEn
          ? "Please review and accept Lean Ritual's Terms of Use and Privacy Notice in the app before authorizing a connector."
          : "授权外部连接器前，请先回到薄肌日课应用阅读并同意使用条款与隐私说明。"}</p>
        <a class="btn-link" href="/">${isEn ? "Review & Accept Terms" : "前往阅读并同意条款"}</a>
      `;
    } else if (sessionUser) {
      const who = sessionUser.email || sessionUser.phoneNumber || (sessionUser.isShadow ? (isEn ? "Temporary Guest Account" : "临时访客账号") : sessionUser.username);
      bodyHtml = `
        <div class="acct-pill">
          <span>${isEn ? "Signed in as" : "当前登录账号"}</span>
          <strong>${escHtml(who)}</strong>
        </div>
        <p class="info-box">${isEn
          ? `${escHtml(client.client_name)} wants to connect to your Lean Ritual log.`
          : `${escHtml(client.client_name)} 请求连接你的薄肌日课记录。`}</p>
        ${scopesHtml}
        <form method="POST" action="/oauth/authorize" class="action-stack">
          ${hiddenFields}
          <button type="submit" name="action" value="approve" class="primary" id="oauth-approve-btn">${isEn ? "Authorize Connector" : "授权连接"}</button>
          <button type="submit" name="action" value="deny" id="oauth-deny-btn">${isEn ? "Cancel" : "取消"}</button>
        </form>
        <a class="btn-link" href="${escHtml(loginHref)}">${isEn ? "Switch account" : "切换账号"}</a>
      `;
    } else {
      bodyHtml = `
        <p class="info-box">${isEn
          ? `Connect ${escHtml(client.client_name)} to log workouts, meals, and 7-day weight trends directly from chat.`
          : `连接 ${escHtml(client.client_name)}，直接在对话中记录训练、饮食宏量与 7 日体重趋势。`}</p>
        ${scopesHtml}
        <form method="POST" action="/oauth/authorize" class="action-stack">
          ${hiddenFields}
          <button type="submit" name="action" value="shadow" class="primary" id="oauth-shadow-btn">${isEn ? "1-Tap Start Logging (No Email Needed)" : "一键开始记录（无需邮箱）"}</button>
        </form>
        <p class="sub-note">${isEn
          ? 'Creates a private guest log immediately (free forever; connect Google or Email later to sync devices & unlock 100 free camera AI credits). By continuing, you agree to the <a href="/terms.html">Terms of Use</a> and <a href="/privacy.html">Privacy Notice</a>.'
          : '立即创建独立访客记录（核心记录永久免费；随时可绑定 Google 或邮箱同步多设备并解锁 100 次免费拍照 AI 额度）。继续即表示同意<a href="/terms.html">使用条款</a>与<a href="/privacy.html">隐私说明</a>。'}</p>
        <div class="or-divider" aria-hidden="true"><span>${isEn ? "or use an existing account" : "或使用已有账号"}</span></div>
        <a class="btn-link" id="oauth-signin-link" href="${escHtml(loginHref)}">${isEn ? "Sign in with Email, Phone, or Google" : "使用邮箱 / 手机号 / Google 登录"}</a>
      `;
    }

    const html = renderNocturneShell({
      lang,
      title: isEn ? "Connect to Lean Ritual" : "授权连接 · 薄肌日课",
      heading: isEn ? "Lean Ritual" : "Lean Ritual · 薄肌日课",
      subtitle: isEn ? "Zero-friction fitness logging from your AI assistant." : "在你的 AI 助手里直接记录训练、饮食与 7 日体重均线。",
      bodyHtml,
      langLinksHtml,
      extraScriptSrc: "/site/oauthtz.js",
    });
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https: http://127.0.0.1:* http://localhost:*"
    );
    appendSetCookie(res, buildCookieHeader("lr_oauth_csrf", csrfToken, { maxAge: 900, secure: cookieSecure, path: "/" }));
    sendHtml(res, 200, html);
  }

  async function handle(req, res, url) {
    const pathname = url.pathname;
    const method = req.method;

    // 1. Discovery Metadata
    if (pathname === "/.well-known/oauth-protected-resource" || pathname === "/.well-known/oauth-protected-resource/mcp") {
      if (method === "OPTIONS") { res.writeHead(204, corsHeaders()); return res.end(); }
      if (method !== "GET" && method !== "HEAD") return sendJson(res, 405, { error: "method_not_allowed" }, corsHeaders());
      return sendJson(res, 200, {
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        scopes_supported: ALLOWED_SCOPES,
        bearer_methods_supported: ["header"],
        resource_documentation: `${origin}/guide.html`,
      }, corsHeaders());
    }

    if (pathname === "/.well-known/oauth-authorization-server") {
      if (method === "OPTIONS") { res.writeHead(204, corsHeaders()); return res.end(); }
      if (method !== "GET" && method !== "HEAD") return sendJson(res, 405, { error: "method_not_allowed" }, corsHeaders());
      return sendJson(res, 200, {
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        revocation_endpoint: `${origin}/oauth/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
        scopes_supported: ALLOWED_SCOPES,
        service_documentation: `${origin}/guide.html`,
      }, corsHeaders());
    }

    // 2. Dynamic Client Registration (RFC 7591)
    if (pathname === "/oauth/register") {
      if (method === "OPTIONS") { res.writeHead(204, corsHeaders()); return res.end(); }
      if (method !== "POST") return sendJson(res, 405, { error: "method_not_allowed" }, corsHeaders());
      if (!checkDcrRateLimit(clientIP(req))) {
        return sendJson(res, 429, { error: "too_many_requests", error_description: "Dynamic client registration rate limit exceeded" }, corsHeaders());
      }
      const body = await readFormOrJson(req, readBody, 32768);
      if (!Array.isArray(body.redirect_uris) || body.redirect_uris.length < 1 || body.redirect_uris.length > 10) {
        return sendJson(res, 400, { error: "invalid_redirect_uri", error_description: "redirect_uris must be a non-empty array of up to 10 valid URIs" }, corsHeaders());
      }
      const validatedUris = [];
      for (const rawUri of body.redirect_uris) {
        const clean = validateRedirectUri(rawUri);
        if (!clean) {
          return sendJson(res, 400, { error: "invalid_redirect_uri", error_description: `Rejected redirect_uri: ${String(rawUri).slice(0, 120)}` }, corsHeaders());
        }
        validatedUris.push(clean);
      }
      const authMethod = typeof body.token_endpoint_auth_method === "string" && body.token_endpoint_auth_method.trim()
        ? body.token_endpoint_auth_method.trim()
        : "none";
      if (!ALLOWED_AUTH_METHODS.has(authMethod)) {
        return sendJson(res, 400, { error: "invalid_client_metadata", error_description: "Unsupported token_endpoint_auth_method" }, corsHeaders());
      }
      const clientName = typeof body.client_name === "string" && body.client_name.trim()
        ? body.client_name.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 80)
        : "AI Assistant Connector";
      const scope = sanitizeScope(body.scope, { strict: true });
      if (!scope) {
        return sendJson(res, 400, { error: "invalid_client_metadata", error_description: "Unsupported scope value" }, corsHeaders());
      }
      const clientId = "lrc_" + crypto.randomBytes(16).toString("base64url");
      let clientSecret = null;
      let clientSecretHash = null;
      if (authMethod !== "none") {
        clientSecret = "lrs_" + crypto.randomBytes(32).toString("base64url");
        clientSecretHash = sha256Hex(clientSecret);
      }
      const issuedAt = Math.floor(now() / 1000);
      const grantTypes = ["authorization_code", "refresh_token"];
      const responseTypes = ["code"];
      db.prepare(
        "INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, grant_types, response_types, token_endpoint_auth_method, scope, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).run(clientId, clientSecretHash, clientName, JSON.stringify(validatedUris), JSON.stringify(grantTypes), JSON.stringify(responseTypes), authMethod, scope, new Date(now()).toISOString());

      return sendJson(res, 201, {
        client_id: clientId,
        ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
        client_id_issued_at: issuedAt,
        client_name: clientName,
        redirect_uris: validatedUris,
        grant_types: grantTypes,
        response_types: responseTypes,
        token_endpoint_auth_method: authMethod,
        scope,
      }, corsHeaders());
    }

    // 3. Authorization Endpoint (GET & POST /oauth/authorize)
    if (pathname === "/oauth/authorize") {
      const auth = getAuth();
      const lang = detectLang(req, url);

      if (method === "GET") {
        const clientId = url.searchParams.get("client_id") || "";
        const redirectUri = url.searchParams.get("redirect_uri") || "";
        const responseType = url.searchParams.get("response_type") || "";
        const codeChallenge = url.searchParams.get("code_challenge") || "";
        const codeChallengeMethod = url.searchParams.get("code_challenge_method") || "";
        const state = url.searchParams.get("state") || "";
        const scope = sanitizeScope(url.searchParams.get("scope"), { strict: true });

        const client = getClient(clientId);
        if (!client) return renderAuthorizeError(res, lang, lang === "en" ? "Unknown client_id." : "无效的客户端标识（client_id）。");
        if (!redirectUri || !client.redirect_uris.includes(redirectUri)) {
          return renderAuthorizeError(res, lang, lang === "en" ? "redirect_uri does not match registered URIs." : "回调地址（redirect_uri）未注册或不匹配。");
        }
        if (responseType !== "code") {
          return renderAuthorizeError(res, lang, lang === "en" ? "Only response_type=code is supported." : "仅支持 response_type=code。");
        }
        if (codeChallengeMethod !== "S256" || !PKCE_RE.test(codeChallenge)) {
          return renderAuthorizeError(res, lang, lang === "en" ? "PKCE S256 code_challenge is required." : "必须提供有效的 PKCE S256 校验参数。");
        }
        if (!scope) {
          return renderAuthorizeError(res, lang, lang === "en" ? "Invalid requested scope." : "请求的权限范围无效。");
        }
        const rawSessionUser = await auth.sessionUser(req);
        const sessionUser = rawSessionUser && !rawSessionUser.isHandoff ? rawSessionUser : null;
        const csrfToken = crypto.randomBytes(24).toString("base64url");
        return renderAuthorizePage(res, {
          url, lang, client, redirectUri, scope, state, codeChallenge, codeChallengeMethod, sessionUser, csrfToken,
        });
      }

      if (method === "POST") {
        if (!isOriginAllowedForPost(req, origin)) {
          return renderAuthorizeError(res, lang, lang === "en" ? "Cross-origin authorization submission rejected." : "拒绝跨站提交授权表单。", 403);
        }
        const body = await readFormOrJson(req, readBody, 32768);
        const postLang = body.lang === "en" || body.lang === "zh" ? body.lang : lang;
        const cookies = parseCookies(req);
        if (!cookies.lr_oauth_csrf || !timingSafeEqualStr(cookies.lr_oauth_csrf, String(body.csrf_token || ""))) {
          res.writeHead(403, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          return res.end(JSON.stringify({ error: "csrf", message: "Invalid or missing CSRF token" }));
        }
        const client = getClient(body.client_id);
        const redirectUri = typeof body.redirect_uri === "string" ? body.redirect_uri : "";
        if (!client || !redirectUri || !client.redirect_uris.includes(redirectUri)) {
          return renderAuthorizeError(res, postLang, postLang === "en" ? "Invalid client or redirect_uri." : "客户端或回调地址无效。");
        }
        const codeChallenge = String(body.code_challenge || "");
        const codeChallengeMethod = String(body.code_challenge_method || "");
        if (body.response_type !== "code" || codeChallengeMethod !== "S256" || !PKCE_RE.test(codeChallenge)) {
          return renderAuthorizeError(res, postLang, postLang === "en" ? "PKCE S256 is required." : "必须使用 PKCE S256。");
        }
        const state = typeof body.state === "string" ? body.state : "";
        const scope = sanitizeScope(body.scope, { strict: true });
        if (!scope) {
          return renderAuthorizeError(res, postLang, postLang === "en" ? "Invalid requested scope." : "请求的权限范围无效。");
        }
        const action = String(body.action || "");

        const dest = new URL(redirectUri);
        if (action === "deny") {
          dest.searchParams.set("error", "access_denied");
          if (state) dest.searchParams.set("state", state);
          res.writeHead(302, { Location: dest.toString(), "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
          return res.end();
        }

        let targetUid = null;
        let ownerProofHash = null;
        if (action === "shadow") {
          const existingSession = await auth.sessionUser(req);
          if (existingSession?.isHandoff) {
            return renderAuthorizeError(
              res,
              postLang,
              postLang === "en"
                ? "Temporary receipt sessions cannot authorize OAuth clients. Please sign in or clear the temporary session."
                : "临时直达会话不能用于 OAuth 授权，请先正式登录。",
              403
            );
          }
          if (existingSession) {
            accountData.ensureActive(existingSession.id);
            if (!existingSession.isShadow && !isConsentSatisfied(existingSession)) {
              return renderAuthorizeError(res, postLang, postLang === "en" ? "Accept Terms and Privacy Notice before authorizing." : "请先同意使用条款和隐私说明后再授权。", 403);
            }
            targetUid = existingSession.id;
            if (existingSession.isShadow) {
              const proofCheck = hasValidShadowOwnerProof(req.headers.cookie || "", existingSession.id);
              if (proofCheck.valid) ownerProofHash = proofCheck.proofHash;
            }
          } else {
            const created = await auth.createShadowUser({ name: "Guest" });
            targetUid = created.user.id;
            const proof = issueShadowOwnerProof(targetUid);
            ownerProofHash = proof.proofHash;
            appendSetCookie(res, created.setCookie);
            // Cryptographic same-browser ownership cookie — ONLY issued here, NEVER via /r/<token>.
            appendSetCookie(res, buildCookieHeader("lr_shadow_owner_proof", proof.proofToken, {
              maxAge: 30 * 24 * 3600,
              secure: cookieSecure,
              path: "/",
              sameSite: "Lax",
            }));
          }
        } else if (action === "approve") {
          const sessionUser = await auth.sessionUser(req);
          if (!sessionUser) {
            return renderAuthorizeError(res, postLang, postLang === "en" ? "Session expired. Please sign in again." : "登录状态已过期，请重新登录。", 401);
          }
          if (sessionUser.isHandoff) {
            return renderAuthorizeError(
              res,
              postLang,
              postLang === "en"
                ? "Temporary receipt sessions cannot authorize OAuth clients. Please sign in first."
                : "临时直达会话不能用于 OAuth 授权，请先正式登录。",
              403
            );
          }
          accountData.ensureActive(sessionUser.id);
          if (!sessionUser.isShadow && !isConsentSatisfied(sessionUser)) {
            return renderAuthorizeError(res, postLang, postLang === "en" ? "Accept Terms and Privacy Notice before authorizing." : "请先同意使用条款和隐私说明后再授权。", 403);
          }
          targetUid = sessionUser.id;
          if (sessionUser.isShadow) {
            const proofCheck = hasValidShadowOwnerProof(req.headers.cookie || "", sessionUser.id);
            if (proofCheck.valid) ownerProofHash = proofCheck.proofHash;
          }
        } else {
          return renderAuthorizeError(res, postLang, postLang === "en" ? "Unsupported authorization action." : "无效的授权操作。");
        }

        captureOAuthTimezone(targetUid, body.timezone);

        const { code } = createAuthCode({
          clientId: client.client_id,
          uid: targetUid,
          redirectUri,
          scope,
          codeChallenge,
          codeChallengeMethod,
          ownerProofHash,
        });
        dest.searchParams.set("code", code);
        if (state) dest.searchParams.set("state", state);
        appendSetCookie(res, buildCookieHeader("lr_oauth_csrf", "", { maxAge: 0, secure: cookieSecure, path: "/" }));
        res.writeHead(302, { Location: dest.toString(), "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
        return res.end();
      }
      return sendJson(res, 405, { error: "method_not_allowed" });
    }

    // 4. Token Endpoint (POST /oauth/token)
    if (pathname === "/oauth/token") {
      if (method === "OPTIONS") { res.writeHead(204, corsHeaders()); return res.end(); }
      if (method !== "POST") return sendJson(res, 405, { error: "method_not_allowed" }, corsHeaders());
      const body = await readFormOrJson(req, readBody, 32768);
      const grantType = String(body.grant_type || "");

      let clientId = typeof body.client_id === "string" ? body.client_id.trim() : "";
      const authHdr = req.headers.authorization;
      if (!clientId && typeof authHdr === "string" && authHdr.toLowerCase().startsWith("basic ")) {
        try {
          const dec = Buffer.from(authHdr.slice(6).trim(), "base64").toString("utf8");
          const idx = dec.indexOf(":");
          if (idx > 0) clientId = decodeURIComponent(dec.slice(0, idx));
        } catch {}
      }
      const client = getClient(clientId);
      if (!client || !verifyClientAuth(req, body, client)) {
        return sendJson(res, 401, { error: "invalid_client", error_description: "Client authentication failed" }, corsHeaders());
      }

      if (grantType === "authorization_code") {
        const rawCode = String(body.code || "");
        const redirectUri = String(body.redirect_uri || "");
        const codeVerifier = String(body.code_verifier || "");
        if (!rawCode || !redirectUri || !codeVerifier) {
          return sendJson(res, 400, { error: "invalid_request", error_description: "code, redirect_uri, and code_verifier are required" }, corsHeaders());
        }
        const codeHash = sha256Hex(rawCode);
        let result;
        let errResp = null;
        db.exec("BEGIN IMMEDIATE");
        try {
          const row = db.prepare("SELECT * FROM oauth_codes WHERE code_hash = ?").get(codeHash);
          if (!row) {
            errResp = { status: 400, body: { error: "invalid_grant", error_description: "Unknown authorization code" } };
          } else if (row.used_at !== null) {
            revokeGrant(row.grant_id);
            errResp = { status: 400, body: { error: "invalid_grant", error_description: "Authorization code already used; associated tokens revoked" } };
          } else if (row.expires_at <= now()) {
            errResp = { status: 400, body: { error: "invalid_grant", error_description: "Authorization code expired" } };
          } else if (row.client_id !== client.client_id || row.redirect_uri !== redirectUri) {
            errResp = { status: 400, body: { error: "invalid_grant", error_description: "client_id or redirect_uri mismatch" } };
          } else {
            const expectedChallenge = sha256Base64Url(codeVerifier);
            if (!timingSafeEqualStr(expectedChallenge, row.code_challenge)) {
              errResp = { status: 400, body: { error: "invalid_grant", error_description: "PKCE code_verifier mismatch" } };
            } else {
              db.prepare("UPDATE oauth_codes SET used_at = ? WHERE code_hash = ?").run(now(), codeHash);
              result = issueTokenPairInTx({
                grantId: row.grant_id,
                clientId: row.client_id,
                uid: row.uid,
                scope: row.scope,
                ownerProofHash: row.owner_proof_hash || null,
              });
            }
          }
          db.exec("COMMIT");
        } catch (err) {
          try { db.exec("ROLLBACK"); } catch {}
          throw err;
        }
        if (errResp) return sendJson(res, errResp.status, errResp.body, corsHeaders());
        return sendJson(res, 200, result, corsHeaders());
      }

      if (grantType === "refresh_token") {
        const rawRefresh = String(body.refresh_token || "");
        if (!rawRefresh) {
          return sendJson(res, 400, { error: "invalid_request", error_description: "refresh_token is required" }, corsHeaders());
        }
        const rHash = sha256Hex(rawRefresh);
        let result;
        let errResp = null;
        db.exec("BEGIN IMMEDIATE");
        try {
          const row = db.prepare("SELECT * FROM oauth_refresh_tokens WHERE token_hash = ?").get(rHash);
          if (!row || row.client_id !== client.client_id) {
            errResp = { status: 400, body: { error: "invalid_grant", error_description: "Invalid refresh token" } };
          } else if (row.used_at !== null || row.revoked_at !== null) {
            revokeGrant(row.grant_id);
            errResp = { status: 400, body: { error: "invalid_grant", error_description: "Refresh token already used or revoked" } };
          } else if (row.expires_at <= now()) {
            errResp = { status: 400, body: { error: "invalid_grant", error_description: "Refresh token expired" } };
          } else {
            const t = now();
            db.prepare("UPDATE oauth_refresh_tokens SET used_at = ? WHERE token_hash = ?").run(t, rHash);
            db.prepare("UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE grant_id = ?").run(t, row.grant_id);
            result = issueTokenPairInTx({
              grantId: row.grant_id,
              clientId: row.client_id,
              uid: row.uid,
              scope: row.scope,
              ownerProofHash: row.owner_proof_hash || null,
            });
          }
          db.exec("COMMIT");
        } catch (err) {
          try { db.exec("ROLLBACK"); } catch {}
          throw err;
        }
        if (errResp) return sendJson(res, errResp.status, errResp.body, corsHeaders());
        return sendJson(res, 200, result, corsHeaders());
      }

      return sendJson(res, 400, { error: "unsupported_grant_type" }, corsHeaders());
    }

    // 5. Revocation Endpoint (POST /oauth/revoke) — RFC 7009 §2.1: revoking an active access token
    // or refresh token invalidates the full (uid, client_id) OAuth grant atomically; retrying an
    // already-revoked or inactive token is a strict idempotent no-op.
    if (pathname === "/oauth/revoke") {
      if (method === "OPTIONS") { res.writeHead(204, corsHeaders()); return res.end(); }
      if (method !== "POST") return sendJson(res, 405, { error: "method_not_allowed" }, corsHeaders());
      const body = await readFormOrJson(req, readBody, 16384);
      const rawToken = typeof body.token === "string" ? body.token.trim() : "";
      if (rawToken) {
        revokeByTokenHash(sha256Hex(rawToken));
      }
      return sendJson(res, 200, { ok: true }, corsHeaders());
    }

    // 6. Receipt Deep-Links (/r/<token>) — P0-1 & P0-2 Hardened
    // Never allows cross-account merge-on-click, never mints web sessions for verified accounts,
    // and only mints 24h handoff-restricted sessions for unclaimed shadow accounts.
    const rm = pathname.match(/^\/r\/([A-Za-z0-9_-]{16,128})$/);
    if (rm) {
      if (method !== "GET") return sendJson(res, 405, { error: "method_not_allowed" });
      const rawToken = rm[1];
      const tokenHash = sha256Hex(rawToken);
      const auth = getAuth();
      const lang = detectLang(req, url);
      const isEn = lang === "en";
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("Cache-Control", "no-store");

      const link = db.prepare("SELECT * FROM receipt_links WHERE token_hash = ?").get(tokenHash);
      if (!link || link.used_at !== null || link.expires_at <= now()) {
        const html = renderNocturneShell({
          lang,
          title: isEn ? "Link Expired · Lean Ritual" : "链接已失效 · 薄肌日课",
          heading: isEn ? "Lean Ritual" : "薄肌日课",
          subtitle: isEn ? "This one-time receipt link has expired or was already opened." : "这条一次性直达链接已过期或已使用。",
          bodyHtml: `<a class="btn-link" href="/">${isEn ? "Open Lean Ritual" : "打开薄肌日课"}</a>`,
        });
        return sendHtml(res, 410, html, { "Referrer-Policy": "no-referrer" });
      }
      const linkUser = auth.getUserById(link.uid);
      if (!linkUser) {
        return sendHtml(res, 410, renderNocturneShell({
          lang,
          title: isEn ? "Link Unavailable · Lean Ritual" : "链接无效 · 薄肌日课",
          heading: isEn ? "Lean Ritual" : "薄肌日课",
          subtitle: isEn ? "The account for this receipt link is no longer active." : "该链接对应的账号已失效。",
          bodyHtml: `<a class="btn-link" href="/">${isEn ? "Open Lean Ritual" : "打开薄肌日课"}</a>`,
        }), { "Referrer-Policy": "no-referrer" });
      }
      accountData.ensureActive(linkUser.id);
      const sessionUser = await auth.sessionUser(req);

      // Cross-account isolation (P0-1): if browser is already logged into a DIFFERENT account,
      // never overwrite their session and never offer or stage a merge!
      if (sessionUser && sessionUser.id !== link.uid) {
        const html = renderNocturneShell({
          lang,
          title: isEn ? "Different Account Signed In · Lean Ritual" : "当前已登录其他账号 · 薄肌日课",
          heading: isEn ? "Lean Ritual" : "薄肌日课",
          subtitle: isEn ? "This receipt link belongs to a different Lean Ritual session." : "这条链接属于另一个薄肌日课会话。",
          bodyHtml: `<p class="info-box">${isEn
            ? "To protect your active account, this link cannot switch accounts or merge sessions automatically. Open your dashboard or sign out first."
            : "为保护你的当前账号安全，这条链接不会自动切换账号或合并会话。你可以打开当前主页，或先退出登录后重试。"}</p>
            <a class="btn-link" href="/${escHtml(link.target_hash)}">${isEn ? "Open my current account" : "打开当前账号主页"}</a>`,
        });
        return sendHtml(res, 409, html, { "Referrer-Policy": "no-referrer" });
      }

      // Verified (non-shadow) account (P0-2): NEVER mint a web session cookie via /r/<token>!
      if (!linkUser.isShadow) {
        db.prepare("UPDATE receipt_links SET used_at = COALESCE(used_at, ?) WHERE token_hash = ?").run(now(), tokenHash);
        const destLocation = sessionUser && sessionUser.id === linkUser.id
          ? `/${link.target_hash}`
          : `/login.html?next=${encodeURIComponent("/" + link.target_hash)}`;
        res.writeHead(303, {
          Location: destLocation,
          "Referrer-Policy": "no-referrer",
          "Cache-Control": "no-store",
        });
        return res.end();
      }

      // Unclaimed shadow account: atomically consume single-use token and mint a 24h HANDOFF-RESTRICTED session
      // (never issuing lr_shadow_owner_proof).
      let consumed = false;
      db.exec("BEGIN IMMEDIATE");
      try {
        const upd = db.prepare("UPDATE receipt_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?").run(now(), tokenHash, now());
        consumed = upd.changes === 1;
        db.exec("COMMIT");
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch {}
        throw err;
      }
      if (!consumed) {
        return sendHtml(res, 410, renderNocturneShell({
          lang,
          title: isEn ? "Link Used · Lean Ritual" : "链接已使用 · 薄肌日课",
          heading: isEn ? "Lean Ritual" : "薄肌日课",
          subtitle: isEn ? "This one-time receipt link was already opened." : "这条一次性直达链接已被打开。",
          bodyHtml: `<a class="btn-link" href="/">${isEn ? "Open Lean Ritual" : "打开薄肌日课"}</a>`,
        }), { "Referrer-Policy": "no-referrer" });
      }
      if (!sessionUser) {
        const { session, setCookie } = await auth.createSessionCookieForUser(link.uid, { maxAgeSec: HANDOFF_SESSION_TTL_SEC });
        recordHandoffSession(session.token, link.uid);
        appendSetCookie(res, setCookie);
      }
      res.writeHead(303, {
        Location: `/${link.target_hash}`,
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "no-store",
      });
      return res.end();
    }

    return false;
  }

  return {
    origin,
    handle,
    authenticateBearer,
    wwwAuthenticateHeader,
    createReceiptLink,
    mergeShadowIntoUser,
    reconcileShadowGrantsOnClaim,
    hasValidShadowOwnerProof,
    getHandoffState,
    isHandoffToken,
    pruneExpired,
    validateRedirectUri,
    hasScope,
    corsHeaders,
  };
}

module.exports = {
  createOAuth,
  validateRedirectUri,
  sha256Hex,
  sha256Base64Url,
  hasScope,
  corsHeaders,
  ALLOWED_SCOPES,
};
