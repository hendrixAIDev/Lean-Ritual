"use strict";
const crypto = require("node:crypto");
const { prepareProfileDocForWrite } = require("./exercise-notes");
const { prepareDayDocForWrite } = require("./day-doc");

const CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TOKEN_TTL_SEC = 3600;
const REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const RECEIPT_TTL_MS = 30 * 60 * 1000;
const DCR_RATE_LIMIT = { windowMs: 3600 * 1000, max: 30 };
const ALLOWED_SCOPES = ["fitness:read", "fitness:write", "feedback:write"];
const DEFAULT_SCOPE = ALLOWED_SCOPES.join(" ");
const ALLOWED_AUTH_METHODS = new Set(["none", "client_secret_post", "client_secret_basic"]);
const ALLOWED_RECEIPT_HASHES = new Set(["#progress", "#today", "#meals", "#me", "#review"]);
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

function parseCookies(req) {
  const out = Object.create(null);
  const raw = req?.headers?.cookie;
  if (typeof raw !== "string" || !raw) return out;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return out;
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

function sanitizeScope(raw) {
  if (typeof raw !== "string" || !raw.trim()) return DEFAULT_SCOPE;
  const requested = raw.trim().split(/\s+/).filter(Boolean);
  const valid = requested.filter(s => ALLOWED_SCOPES.includes(s));
  return valid.length ? [...new Set(valid)].join(" ") : DEFAULT_SCOPE;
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
  `);
}

async function readFormOrJson(req, readBody, maxBytes = 65536) {
  const buf = await readBody(req, maxBytes);
  const raw = buf.toString("utf8");
  const ct = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (ct === "application/json") {
    try {
      const parsed = JSON.parse(raw || "{}");
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      const err = new Error("Invalid JSON body");
      err.status = 400;
      err.code = "invalid_request";
      throw err;
    }
  }
  const params = new URLSearchParams(raw);
  const out = {};
  for (const [k, v] of params.entries()) out[k] = v;
  return out;
}

function renderNocturneShell({ lang, title, heading, subtitle, bodyHtml, langLinksHtml = "" }) {
  const htmlLang = lang === "en" ? "en" : "zh-CN";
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
<link rel="stylesheet" href="/site/login.css">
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
  clientIP,
  readBody,
  now = Date.now,
  dcrLimit = DCR_RATE_LIMIT,
}) {
  ensureOAuthSchema(db);
  const origin = new URL(baseURL).origin;
  const dcrBuckets = new Map();

  function checkDcrRateLimit(ip) {
    const t = now();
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

  function createAuthCode({ clientId, uid, redirectUri, scope, codeChallenge, codeChallengeMethod }) {
    const rawCode = "lrc_" + crypto.randomBytes(32).toString("base64url");
    const codeHash = sha256Hex(rawCode);
    const grantId = "gr_" + crypto.randomBytes(16).toString("base64url");
    const t = now();
    db.prepare(
      "INSERT INTO oauth_codes (code_hash, client_id, uid, redirect_uri, scope, code_challenge, code_challenge_method, expires_at, used_at, grant_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)"
    ).run(codeHash, clientId, uid, redirectUri, scope, codeChallenge, codeChallengeMethod, t + CODE_TTL_MS, grantId, new Date(t).toISOString());
    return { code: rawCode, grantId };
  }

  function issueTokenPairInTx({ grantId, clientId, uid, scope }) {
    const t = now();
    const iso = new Date(t).toISOString();
    const accessToken = "lra_" + crypto.randomBytes(32).toString("base64url");
    const refreshToken = "lrr_" + crypto.randomBytes(32).toString("base64url");
    db.prepare(
      "INSERT INTO oauth_tokens (token_hash, grant_id, client_id, uid, scope, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)"
    ).run(sha256Hex(accessToken), grantId, clientId, uid, scope, t + ACCESS_TOKEN_TTL_SEC * 1000, iso);
    db.prepare(
      "INSERT INTO oauth_refresh_tokens (token_hash, grant_id, client_id, uid, scope, expires_at, used_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)"
    ).run(sha256Hex(refreshToken), grantId, clientId, uid, scope, t + REFRESH_TOKEN_TTL_MS, iso);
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

  function createReceiptLink(uid, targetHash = "#progress") {
    const safeHash = ALLOWED_RECEIPT_HASHES.has(targetHash) ? targetHash : "#progress";
    const rawToken = crypto.randomBytes(24).toString("base64url");
    const t = now();
    db.prepare(
      "INSERT INTO receipt_links (token_hash, uid, target_hash, expires_at, used_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)"
    ).run(sha256Hex(rawToken), uid, safeHash, t + RECEIPT_TTL_MS, new Date(t).toISOString());
    return `${origin}/r/${rawToken}`;
  }

  function mergeDayDocs(targetDay, shadowDay, date) {
    if (!targetDay) return { ...shadowDay, date };
    const out = JSON.parse(JSON.stringify(targetDay));
    out.date = out.date || date;

    // Merge checkin fields without clobbering existing non-empty target fields
    if (shadowDay.checkin && typeof shadowDay.checkin === "object") {
      out.checkin = { ...(out.checkin || {}) };
      for (const [k, v] of Object.entries(shadowDay.checkin)) {
        if ((out.checkin[k] === undefined || out.checkin[k] === null || out.checkin[k] === "") && v !== undefined && v !== null && v !== "") {
          out.checkin[k] = v;
        }
      }
    }

    // Merge meals deduped by id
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

    // Merge cardio deduped by id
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

    // Copy shadow workout if target has no completed workout that day
    if (shadowDay.workout?.done && !out.workout?.done) {
      out.workout = JSON.parse(JSON.stringify(shadowDay.workout));
    }

    if (out.mealsComplete === undefined && typeof shadowDay.mealsComplete === "boolean" && Array.isArray(out.meals) && out.meals.length > 0) {
      out.mealsComplete = shadowDay.mealsComplete;
    }
    return out;
  }

  function mergeProfileDocs(targetProfile, shadowProfile) {
    if (!targetProfile) return JSON.parse(JSON.stringify(shadowProfile));
    const out = JSON.parse(JSON.stringify(targetProfile));
    // Preserve target profile settings; merge exNotes without overwriting existing notes
    if (shadowProfile?.exNotes && typeof shadowProfile.exNotes === "object") {
      out.exNotes = { ...(out.exNotes || {}) };
      for (const [k, v] of Object.entries(shadowProfile.exNotes)) {
        if (!Object.prototype.hasOwnProperty.call(out.exNotes, k)) {
          out.exNotes[k] = v;
        }
      }
    }
    return out;
  }

  function mergeShadowIntoUser(shadowUid, targetUid) {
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

    const nowIso = new Date(now()).toISOString();
    let mergedDocs = 0;
    let repointedTokens = 0;

    db.exec("BEGIN IMMEDIATE");
    try {
      const shadowDocs = db.prepare("SELECT path, data, updated FROM docs WHERE uid = ?").all(shadowUid);
      const prefix = `data/users/${shadowUid}/`;
      const targetPrefix = `data/users/${targetUid}/`;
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
          nextData = prepareProfileDocForWrite(destPath, existingData, mergeProfileDocs(existingData, shadowData), {});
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

      // Re-point feedback rows
      const hasFeedback = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'feedback'").get();
      if (hasFeedback) {
        db.prepare("UPDATE feedback SET uid = ? WHERE uid = ?").run(targetUid, shadowUid);
      }

      // Re-point active OAuth grants & tokens so live Claude/ChatGPT connectors continue working uninterrupted!
      const tUpd = db.prepare("UPDATE oauth_tokens SET uid = ? WHERE uid = ?").run(targetUid, shadowUid);
      db.prepare("UPDATE oauth_refresh_tokens SET uid = ? WHERE uid = ?").run(targetUid, shadowUid);
      db.prepare("UPDATE oauth_codes SET uid = ? WHERE uid = ?").run(targetUid, shadowUid);
      repointedTokens = tUpd.changes || 0;

      // Merge connector_milestones if table exists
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
      for (const tbl of ["user_credits", "credit_ledger", "ai_free_daily_usage", "ai_usage", "feedback_usage"]) {
        const hasTbl = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tbl);
        if (hasTbl) db.prepare(`DELETE FROM ${tbl} WHERE uid = ?`).run(shadowUid);
      }
      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }

    // Retire the merged shadow user in auth.sqlite
    auth.deleteShadowUser(shadowUid);
    return { ok: true, mergedFrom: shadowUid, targetUid, mergedDocs, repointedTokens };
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
    return { user, tokenRow: row, scope: row.scope };
  }

  function wwwAuthenticateHeader() {
    return `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
  }

  function renderAuthorizeError(res, lang, msg) {
    const title = lang === "en" ? "Authorization Error · Lean Ritual" : "授权错误 · 薄肌日课";
    const heading = lang === "en" ? "Lean Ritual" : "薄肌日课";
    const html = renderNocturneShell({
      lang,
      title,
      heading,
      subtitle: lang === "en" ? "Connector authorization could not be completed." : "无法完成连接器授权。",
      bodyHtml: `<p class="err" role="alert">${escHtml(msg)}</p><a class="btn-link" href="/">${lang === "en" ? "Back to Lean Ritual" : "返回薄肌日课"}</a>`,
    });
    sendHtml(res, 400, html);
  }

  function renderAuthorizePage(res, { req, url, lang, client, redirectUri, scope, state, codeChallenge, codeChallengeMethod, sessionUser, csrfToken }) {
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
    ].map(([k, v]) => `<input type="hidden" name="${escHtml(k)}" value="${escHtml(v)}">`).join("");

    const scopesHtml = `<ul class="scope-list">
      <li>${isEn ? "Log body weight, steps, meals, workouts, and cardio" : "记录每日体重、步数、饮食宏量、力量训练与有氧"}</li>
      <li>${isEn ? "Read today's workout targets, 7-day trends, and 14-day review context" : "读取今日训练计划、7 日均重趋势与 14 天复盘数据"}</li>
      <li>${isEn ? "Submit product feedback ($0 extra server AI cost)" : "提交产品意见反馈（不消耗服务器 AI 额度）"}</li>
    </ul>`;

    let bodyHtml = "";
    if (sessionUser) {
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
    });
    // Allow OAuth 302 form redirect to validated external https:// or loopback redirect_uris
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
      const scope = sanitizeScope(body.scope);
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
        const scope = sanitizeScope(url.searchParams.get("scope"));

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
        const sessionUser = await auth.sessionUser(req);
        const csrfToken = crypto.randomBytes(24).toString("base64url");
        return renderAuthorizePage(res, {
          req, url, lang, client, redirectUri, scope, state, codeChallenge, codeChallengeMethod, sessionUser, csrfToken,
        });
      }

      if (method === "POST") {
        if (!isOriginAllowedForPost(req, origin)) {
          return renderAuthorizeError(res, lang, lang === "en" ? "Cross-origin authorization submission rejected." : "拒绝跨站提交授权表单。");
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
        const scope = sanitizeScope(body.scope);
        const action = String(body.action || "");

        const dest = new URL(redirectUri);
        if (action === "deny") {
          dest.searchParams.set("error", "access_denied");
          if (state) dest.searchParams.set("state", state);
          res.writeHead(302, { Location: dest.toString(), "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
          return res.end();
        }

        let targetUid = null;
        if (action === "shadow") {
          const existingSession = await auth.sessionUser(req);
          if (existingSession) {
            accountData.ensureActive(existingSession.id);
            targetUid = existingSession.id;
          } else {
            const created = await auth.createShadowUser({ name: "Guest" });
            targetUid = created.user.id;
            appendSetCookie(res, created.setCookie);
          }
        } else if (action === "approve") {
          const sessionUser = await auth.sessionUser(req);
          if (!sessionUser) {
            return renderAuthorizeError(res, postLang, postLang === "en" ? "Session expired. Please sign in again." : "登录状态已过期，请重新登录。");
          }
          accountData.ensureActive(sessionUser.id);
          targetUid = sessionUser.id;
        } else {
          return renderAuthorizeError(res, postLang, postLang === "en" ? "Unsupported authorization action." : "无效的授权操作。");
        }

        const { code } = createAuthCode({
          clientId: client.client_id,
          uid: targetUid,
          redirectUri,
          scope,
          codeChallenge,
          codeChallengeMethod,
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
            // OAuth 2.1 replay protection: revoke all tokens issued for this authorization grant!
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
              result = issueTokenPairInTx({ grantId: row.grant_id, clientId: row.client_id, uid: row.uid, scope: row.scope });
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
            result = issueTokenPairInTx({ grantId: row.grant_id, clientId: row.client_id, uid: row.uid, scope: row.scope });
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

    // 5. Revocation Endpoint (POST /oauth/revoke)
    if (pathname === "/oauth/revoke") {
      if (method === "OPTIONS") { res.writeHead(204, corsHeaders()); return res.end(); }
      if (method !== "POST") return sendJson(res, 405, { error: "method_not_allowed" }, corsHeaders());
      const body = await readFormOrJson(req, readBody, 16384);
      const rawToken = typeof body.token === "string" ? body.token.trim() : "";
      if (rawToken) {
        const h = sha256Hex(rawToken);
        const t = now();
        const rRow = db.prepare("SELECT grant_id FROM oauth_refresh_tokens WHERE token_hash = ?").get(h);
        if (rRow) {
          revokeGrant(rRow.grant_id);
        } else {
          db.prepare("UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE token_hash = ?").run(t, h);
        }
      }
      return sendJson(res, 200, { ok: true }, corsHeaders());
    }

    // 6. Receipt Deep-Links (/r/<token> & POST /r/<token>/merge)
    const rm = pathname.match(/^\/r\/([A-Za-z0-9_-]{16,128})(\/merge)?$/);
    if (rm) {
      const rawToken = rm[1];
      const isMergePost = Boolean(rm[2]);
      const tokenHash = sha256Hex(rawToken);
      const auth = getAuth();
      const lang = detectLang(req, url);
      const isEn = lang === "en";
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("Cache-Control", "no-store");

      if (!isMergePost && method === "GET") {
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

        // Case 2: Browser already holds a DIFFERENT verified (non-shadow) account & link belongs to a shadow account -> safe 1-tap merge confirmation!
        if (sessionUser && !sessionUser.isShadow && sessionUser.id !== link.uid && linkUser.isShadow) {
          const csrfToken = crypto.randomBytes(24).toString("base64url");
          appendSetCookie(res, buildCookieHeader("lr_receipt_csrf", csrfToken, { maxAge: 900, secure: cookieSecure, path: "/" }));
          const who = sessionUser.email || sessionUser.phoneNumber || sessionUser.username;
          const html = renderNocturneShell({
            lang,
            title: isEn ? "Merge Connector Logs · Lean Ritual" : "合并连接器记录 · 薄肌日课",
            heading: isEn ? "Lean Ritual" : "薄肌日课",
            subtitle: isEn ? "You are already signed into a verified Lean Ritual account." : "你当前已登录薄肌日课正式账号。",
            bodyHtml: `
              <div class="acct-pill">
                <span>${isEn ? "Current account" : "当前已登录账号"}</span>
                <strong>${escHtml(who)}</strong>
              </div>
              <p class="info-box">${isEn
                ? "This receipt link comes from a 1-tap guest Connector session. Merge those chat logs into your current account and re-link your AI assistant here?"
                : "这条链接来自临时一键访客连接器会话。是否把里面的训练/饮食/体重记录合并到当前账号，并让 AI 助手直接续连到此账号？"}</p>
              <form method="POST" action="/r/${escHtml(rawToken)}/merge" class="action-stack">
                <input type="hidden" name="csrf_token" value="${escHtml(csrfToken)}">
                <input type="hidden" name="lang" value="${escHtml(lang)}">
                <button type="submit" name="action" value="merge" class="primary" id="receipt-merge-btn">${isEn ? "Merge Connector logs into my current account" : "合并记录到当前账号"}</button>
                <button type="submit" name="action" value="cancel" id="receipt-cancel-btn">${isEn ? "Keep separate & open my account" : "暂不合并，直接打开我的账号"}</button>
              </form>
            `,
          });
          return sendHtml(res, 200, html, { "Referrer-Policy": "no-referrer" });
        }

        // Case 3: Signed into a different non-shadow account and link is for another non-shadow account
        if (sessionUser && !sessionUser.isShadow && sessionUser.id !== link.uid && !linkUser.isShadow) {
          const html = renderNocturneShell({
            lang,
            title: isEn ? "Different Account Signed In · Lean Ritual" : "当前已登录其他账号 · 薄肌日课",
            heading: isEn ? "Lean Ritual" : "薄肌日课",
            subtitle: isEn ? "This receipt belongs to another Lean Ritual account." : "这条直达链接属于另一个薄肌日课账号。",
            bodyHtml: `<p class="info-box">${isEn
              ? "To protect your active session, we did not switch accounts automatically. Open your current dashboard or sign out first."
              : "为保护当前登录状态，未自动切换账号。你可以直接打开当前账号主页，或先退出登录再打开新链接。"}</p>
              <a class="btn-link" href="/${escHtml(link.target_hash)}">${isEn ? "Open my current account" : "打开当前账号主页"}</a>`,
          });
          return sendHtml(res, 200, html, { "Referrer-Policy": "no-referrer" });
        }

        // Case 1 & 4: Consume atomically and set session cookie if needed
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
        if (!sessionUser || sessionUser.id !== link.uid) {
          const { setCookie } = await auth.createSessionCookieForUser(link.uid);
          appendSetCookie(res, setCookie);
        }
        res.writeHead(303, {
          Location: `/${link.target_hash}`,
          "Referrer-Policy": "no-referrer",
          "Cache-Control": "no-store",
        });
        return res.end();
      }

      if (isMergePost && method === "POST") {
        if (!isOriginAllowedForPost(req, origin)) {
          return sendJson(res, 403, { error: "csrf", message: "Cross-origin merge rejected" });
        }
        const body = await readFormOrJson(req, readBody, 16384);
        const cookies = parseCookies(req);
        if (!cookies.lr_receipt_csrf || !timingSafeEqualStr(cookies.lr_receipt_csrf, String(body.csrf_token || ""))) {
          return sendJson(res, 403, { error: "csrf", message: "Invalid CSRF token" });
        }
        const sessionUser = await auth.sessionUser(req);
        if (!sessionUser || sessionUser.isShadow) {
          return sendJson(res, 401, { error: "unauthorized", message: "Must be signed into a verified account" });
        }
        let linkRow = null;
        db.exec("BEGIN IMMEDIATE");
        try {
          const found = db.prepare("SELECT * FROM receipt_links WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?").get(tokenHash, now());
          if (found) {
            db.prepare("UPDATE receipt_links SET used_at = ? WHERE token_hash = ?").run(now(), tokenHash);
            linkRow = found;
          }
          db.exec("COMMIT");
        } catch (err) {
          try { db.exec("ROLLBACK"); } catch {}
          throw err;
        }
        if (!linkRow) {
          return sendJson(res, 410, { error: "link_expired", message: "Receipt link expired or already used" });
        }
        appendSetCookie(res, buildCookieHeader("lr_receipt_csrf", "", { maxAge: 0, secure: cookieSecure, path: "/" }));
        let merged = false;
        if (body.action === "merge" && linkRow.uid !== sessionUser.id) {
          mergeShadowIntoUser(linkRow.uid, sessionUser.id);
          merged = true;
        }
        res.writeHead(303, {
          Location: merged ? `/?merged=1${linkRow.target_hash}` : `/${linkRow.target_hash}`,
          "Referrer-Policy": "no-referrer",
          "Cache-Control": "no-store",
        });
        return res.end();
      }
      return sendJson(res, 405, { error: "method_not_allowed" });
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
    validateRedirectUri,
    corsHeaders,
  };
}

module.exports = {
  createOAuth,
  validateRedirectUri,
  sha256Hex,
  sha256Base64Url,
  corsHeaders,
  ALLOWED_SCOPES,
};
