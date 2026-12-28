"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createInvitations, normalizeEmail } = require("./invitations");
const { normalizePhone, syntheticPhoneEmail, isSyntheticPhoneEmail, syntheticShadowEmail, isSyntheticShadowEmail, isSyntheticAccountEmail } = require("./phone");

const CONSENT_VERSION = "2026-11-25";
const GRANDFATHERED_EMAIL_CONSENT_VERSIONS = new Set(["2026-11-24"]);
const CONSENT_REQUIRED_MESSAGE = "Consent to terms, privacy notice, sensitive data processing, and cross-border transfer is required";
const CONSENT_VERSION_MISMATCH_MESSAGE = "Terms or privacy notice updated; refresh the page to review and accept the latest version";
const PHONE_INVITE_INVALID_MESSAGE = "Invitation is invalid, expired, used, or belongs to another phone number";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isConsentSatisfied(user) {
  if (!user || typeof user.consentVersion !== "string") return false;
  if (user.consentVersion === CONSENT_VERSION) return true;
  // Existing email-only accounts that accepted 2026-11-24 have unchanged processing
  // (no phone number collected or operator phone recovery), so keep their recorded
  // 2026-11-24 acceptance valid without forcing re-consent while requiring 2026-11-25
  // for all new sign-ups and phone accounts.
  const hasPhone = Boolean(typeof user.phoneNumber === "string" && user.phoneNumber.trim());
  return !hasPhone && GRANDFATHERED_EMAIL_CONSENT_VERSIONS.has(user.consentVersion);
}

function validateSignupConsent(body, APIError) {
  if (body?.consentTerms !== true || body?.consentSensitiveCrossBorder !== true) {
    throw new APIError("BAD_REQUEST", { message: CONSENT_REQUIRED_MESSAGE });
  }
  if (typeof body?.agreedConsentVersion !== "string" || body.agreedConsentVersion.trim() !== CONSENT_VERSION) {
    throw new APIError("CONFLICT", { message: CONSENT_VERSION_MISMATCH_MESSAGE });
  }
  return body.agreedConsentVersion.trim();
}

function createAccountRateLimiter(secret) {
  const store = new Map();
  const MAX_ENTRIES = 100000;
  function prune(now) {
    for (const [k, entry] of store) {
      if (now >= entry.expiresAt) store.delete(k);
    }
    if (store.size <= MAX_ENTRIES) return;
    let remove = store.size - MAX_ENTRIES;
    for (const k of store.keys()) {
      store.delete(k);
      if (--remove <= 0) break;
    }
  }
  return {
    consume(bucket, identifier, { window, max }) {
      const now = Date.now();
      prune(now);
      const windowMs = window * 1000;
      const key = crypto.createHmac("sha256", secret).update(`${bucket}:${identifier}`).digest("hex");
      const entry = store.get(key);
      if (!entry || now - entry.lastRequest >= windowMs) {
        store.set(key, { count: 1, lastRequest: now, expiresAt: now + windowMs });
        return { allowed: true };
      }
      if (entry.count >= max) {
        return { allowed: false, retryAfter: Math.ceil((entry.lastRequest + windowMs - now) / 1000) };
      }
      entry.count += 1;
      entry.lastRequest = now;
      entry.expiresAt = now + windowMs;
      return { allowed: true };
    },
  };
}

function isPhoneAccount(user) {
  return Boolean(
    user &&
    typeof user.phoneNumber === "string" &&
    user.phoneNumber.trim().length > 0 &&
    isSyntheticPhoneEmail(user.email)
  );
}

function validLang(value) {
  if (typeof value !== "string") return null;
  const norm = value.trim().toLowerCase();
  return norm === "zh" || norm === "en" ? norm : null;
}

function getHeader(request, name) {
  if (!request?.headers) return null;
  if (typeof request.headers.get === "function") return request.headers.get(name);
  const v = request.headers[name] ?? request.headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : (v ?? null);
}

function requestLang(request) {
  const explicit = getHeader(request, "x-ritual-lang");
  if (explicit !== null && explicit !== undefined) return validLang(explicit) || "zh";
  const accept = getHeader(request, "accept-language");
  if (typeof accept !== "string" || !accept.trim()) return "zh";
  const tags = accept.split(",")
    .map(part => part.split(";")[0].trim().toLowerCase())
    .filter(tag => /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(tag));
  if (!tags.length) return "zh";
  return tags.some(tag => tag === "zh" || tag.startsWith("zh-")) ? "zh" : "en";
}

function decodeJwtPayloadUnsafe(jwt) {
  if (typeof jwt !== "string") return null;
  const parts = jwt.split(".");
  if (parts.length < 2) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function isLocalHostname(hostname) {
  return ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
}

function parseLocalMockBase(raw, originHostname) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  if (!isLocalHostname(originHostname)) return null;
  let parsed;
  try { parsed = new URL(raw.trim()); } catch { return null; }
  if (parsed.protocol !== "http:" || !isLocalHostname(parsed.hostname)) return null;
  return parsed.origin;
}

async function createAuth({
  dataDir,
  baseURL,
  secret,
  cookieSecure = true,
  sendEmail,
  getUserLang,
  onDeleteRequested,
  onDeleteCompleted,
  onUserVerified = null,
  getHandoffState = null,
  isHandoffToken = null,
  onShadowClaimed = null,
  googleClientId = "",
  googleClientSecret = "",
  googleMockBase = "",
  clientIP = req => req.socket?.remoteAddress || "127.0.0.1",
}) {
  async function resolveEmailLang(user, request) {
    if (typeof getUserLang === "function" && user?.id) {
      try {
        const profileLang = validLang(await getUserLang(user));
        if (profileLang) return profileLang;
      } catch {}
    }
    return requestLang(request);
  }
  if (!secret || secret.length < 32) throw new Error("AUTH_SECRET must contain at least 32 characters");
  const origin = new URL(baseURL);
  if (!["http:", "https:"].includes(origin.protocol) || origin.pathname !== "/" || origin.search || origin.hash) throw new Error("AUTH_BASE_URL must be an origin");
  if (origin.protocol !== "https:" && !isLocalHostname(origin.hostname)) throw new Error("Public authentication requires HTTPS");
  if (!cookieSecure && !isLocalHostname(origin.hostname)) throw new Error("Public authentication requires secure cookies");
  if (typeof sendEmail !== "function") throw new Error("An email delivery adapter is required");
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, "auth.sqlite"));
  db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
  const invites = createInvitations(db);
  const accountLimiter = createAccountRateLimiter(secret);
  const cleanGoogleId = typeof googleClientId === "string" ? googleClientId.trim() : "";
  const cleanGoogleSecret = typeof googleClientSecret === "string" ? googleClientSecret.trim() : "";
  const googleEnabled = Boolean(cleanGoogleId && cleanGoogleSecret);
  const resolvedMockGoogleOrigin = googleEnabled ? parseLocalMockBase(googleMockBase, origin.hostname) : null;

  const [
    { betterAuth, createAuthorizationURL, validateAuthorizationCode },
    { APIError, createAuthEndpoint, createAuthMiddleware, formCsrfMiddleware },
    { setSessionCookie },
    { getMigrations },
    { toNodeHandler, fromNodeHeaders },
    { runWithTransaction },
    { serializeSignedCookie },
  ] = await Promise.all([
    import("better-auth"),
    import("better-auth/api"),
    import("better-auth/cookies"),
    import("better-auth/db/migration"),
    import("better-auth/node"),
    import("@better-auth/core/context"),
    import("better-call"),
  ]);

  // Precomputed before serving traffic so the first unknown-number login pays the same
  // single verification cost as an existing-account wrong-password attempt.
  let dummyPasswordHash = null;

  const SIGNUP_LIMIT = { window: 3600, max: 5 };
  const SIGNIN_LIMIT = { window: 900, max: 8 };
  const BIND_EMAIL_LIMIT = { window: 3600, max: 5 };
  const enforceAccountRateLimit = (bucket, identifier, rule) => {
    const check = accountLimiter.consume(bucket, identifier, rule);
    if (!check.allowed) {
      throw new APIError("TOO_MANY_REQUESTS", {
        code: "TOO_MANY_REQUESTS",
        message: "Too many requests. Please try again later.",
      });
    }
  };

  function getUserAccountMeta(uid) {
    const rows = db.prepare("SELECT providerId, accountId, password, idToken FROM account WHERE userId = ?").all(uid);
    let hasPassword = false;
    let googleSub = null;
    let googleEmail = null;
    for (const r of rows) {
      if (r.providerId === "credential" && r.password) hasPassword = true;
      if (r.providerId === "google" && r.accountId) {
        googleSub = String(r.accountId);
        const claims = decodeJwtPayloadUnsafe(r.idToken);
        if (claims && claims.email_verified === true && typeof claims.email === "string") {
          const norm = normalizeEmail(claims.email);
          if (norm && !isSyntheticAccountEmail(norm)) googleEmail = norm;
        }
      }
    }
    return { hasPassword, googleLinked: Boolean(googleSub), googleSub, googleEmail };
  }

  function formatPublicUser(u) {
    if (!u) return null;
    const hideEmail = isPhoneAccount(u) || isSyntheticAccountEmail(u.email);
    const meta = getUserAccountMeta(u.id);
    return {
      id: u.id,
      username: u.name,
      email: hideEmail ? null : u.email,
      emailVerified: hideEmail ? false : Boolean(u.emailVerified),
      phoneNumber: typeof u.phoneNumber === "string" && u.phoneNumber ? u.phoneNumber : null,
      phoneNumberVerified: Boolean(u.phoneNumberVerified),
      googleLinked: meta.googleLinked,
      googleSub: meta.googleSub,
      googleEmail: meta.googleEmail,
      hasPassword: meta.hasPassword,
      isShadow: Boolean(u.isShadow),
      created: u.createdAt instanceof Date ? u.createdAt.toISOString() : u.createdAt,
      mustChange: false,
      consentVersion: typeof u.consentVersion === "string" && u.consentVersion ? u.consentVersion : null,
      consentedAt: typeof u.consentedAt === "string" && u.consentedAt ? u.consentedAt : null,
    };
  }

  function loadPublicUserById(uid) {
    const row = db.prepare("SELECT * FROM user WHERE id = ?").get(uid);
    return formatPublicUser(row);
  }

  async function notifyVerified(uid, meta = {}) {
    if (typeof onUserVerified !== "function" || !uid) return;
    try {
      const pub = loadPublicUserById(uid);
      if (pub) await onUserVerified(pub, meta);
    } catch {}
  }

  const HANDOFF_BLOCKED_AUTH_PATHS = new Set([
    "/delete-user",
    "/change-password",
    "/set-password",
    "/change-email",
    "/unlink-account",
    "/list-sessions",
    "/list-accounts",
    "/revoke-session",
    "/revoke-sessions",
    "/revoke-other-sessions",
  ]);
  const HANDOFF_EXPIRED_ALLOW_PATHS = new Set([
    "/sign-in/email",
    "/sign-in/social",
    "/sign-in/phone-number",
    "/sign-up/email",
    "/sign-up/phone-number",
    "/sign-out",
    "/request-password-reset",
    "/reset-password",
    "/verify-email",
    "/send-verification-email",
  ]);

  function handoffStateForToken(token) {
    if (!token) return "none";
    if (typeof getHandoffState === "function") return getHandoffState(token);
    if (typeof isHandoffToken === "function") return isHandoffToken(token) ? "active" : "none";
    return "none";
  }

  function revokeHandoffSessionsForUser(uid) {
    if (typeof uid !== "string" || !uid) return 0;
    const rows = db.prepare("SELECT token FROM session WHERE userId = ?").all(uid);
    let revoked = 0;
    for (const r of rows) {
      if (handoffStateForToken(r.token) !== "none") {
        db.prepare("DELETE FROM session WHERE token = ?").run(r.token);
        revoked++;
      }
    }
    return revoked;
  }

  // Open + legacy-invite phone + password plugin using Better Auth's phoneNumber/phoneNumberVerified
  // user schema so SMS OTP verification can be layered later without schema changes.
  const phonePasswordPlugin = {
    id: "phone-password",
    endpoints: {
      signUpPhoneNumber: createAuthEndpoint("/sign-up/phone-number", {
        method: "POST",
        use: [formCsrfMiddleware],
      }, async ctx => {
        const body = ctx.body;
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          throw new APIError("BAD_REQUEST", { code: "BODY_MUST_BE_AN_OBJECT", message: "Body must be an object" });
        }
        const phone = normalizePhone(body.phoneNumber);
        if (!phone) {
          throw new APIError("BAD_REQUEST", { code: "INVALID_PHONE_NUMBER", message: "Invalid phone number" });
        }
        const password = body.password;
        if (typeof password !== "string" || !password) {
          throw new APIError("BAD_REQUEST", { code: "INVALID_PASSWORD", message: "Invalid password" });
        }
        if (password.length < 8) {
          throw new APIError("BAD_REQUEST", { code: "PASSWORD_TOO_SHORT", message: "Password too short" });
        }
        if (password.length > 200) {
          throw new APIError("BAD_REQUEST", { code: "PASSWORD_TOO_LONG", message: "Password too long" });
        }
        const hasInviteToken = typeof body.invitation === "string" && body.invitation.trim().length > 0;
        const rawName = typeof body.name === "string" ? body.name.trim().slice(0, 80) : "";
        const name = rawName || phone.slice(-4);
        const hash = await ctx.context.password.hash(password);

        const out = await runWithTransaction(ctx.context.adapter, async () => {
          let createdUser;
          try {
            createdUser = await ctx.context.internalAdapter.createUser({
              email: syntheticPhoneEmail("pending-" + crypto.randomBytes(8).toString("hex")),
              name,
              emailVerified: false,
              phoneNumber: phone,
              phoneNumberVerified: false,
              isShadow: false,
            }, { method: "phone-number" });
            if (!createdUser) {
              throw new APIError("BAD_REQUEST", { code: "FAILED_TO_CREATE_USER", message: "Failed to create user" });
            }
          } catch (e) {
            if (e instanceof APIError || (e && typeof e === "object" && e.name === "APIError")) throw e;
            if (e && /UNIQUE constraint failed.*phoneNumber/i.test(String(e.message || ""))) {
              if (hasInviteToken) {
                throw new APIError("BAD_REQUEST", { code: "INVALID_INVITATION", message: PHONE_INVITE_INVALID_MESSAGE });
              }
              throw new APIError("UNPROCESSABLE_ENTITY", { code: "USER_ALREADY_EXISTS", message: "Phone number already registered" });
            }
            throw new APIError("UNPROCESSABLE_ENTITY", { code: "FAILED_TO_CREATE_USER", message: "Failed to create user" });
          }
          await ctx.context.internalAdapter.linkAccount({
            userId: createdUser.id,
            providerId: "credential",
            accountId: createdUser.id,
            password: hash,
          });
          const session = await ctx.context.internalAdapter.createSession(createdUser.id, body.rememberMe === false);
          if (!session) {
            throw new APIError("INTERNAL_SERVER_ERROR", { code: "FAILED_TO_CREATE_SESSION", message: "Failed to create session" });
          }
          await setSessionCookie(ctx, { session, user: createdUser }, body.rememberMe === false);
          return {
            token: session.token,
            user: {
              id: createdUser.id,
              name: createdUser.name,
              phoneNumber: createdUser.phoneNumber,
              phoneNumberVerified: Boolean(createdUser.phoneNumberVerified),
              createdAt: createdUser.createdAt,
              updatedAt: createdUser.updatedAt,
            },
          };
        });
        if (out.user.phoneNumberVerified) {
          await notifyVerified(out.user.id, { method: "phone_invite" });
        }
        return ctx.json(out);
      }),
      signInPhoneNumber: createAuthEndpoint("/sign-in/phone-number", {
        method: "POST",
        use: [formCsrfMiddleware],
      }, async ctx => {
        const body = ctx.body;
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          throw new APIError("BAD_REQUEST", { code: "BODY_MUST_BE_AN_OBJECT", message: "Body must be an object" });
        }
        const phone = normalizePhone(body.phoneNumber);
        if (!phone) {
          throw new APIError("BAD_REQUEST", { code: "INVALID_PHONE_NUMBER", message: "Invalid phone number" });
        }
        const password = body.password;
        if (typeof password !== "string" || !password) {
          throw new APIError("UNAUTHORIZED", { code: "INVALID_PHONE_NUMBER_OR_PASSWORD", message: "Invalid phone number or password" });
        }
        if (password.length > 200) {
          throw new APIError("BAD_REQUEST", { code: "PASSWORD_TOO_LONG", message: "Password too long" });
        }
        const user = await ctx.context.adapter.findOne({
          model: "user",
          where: [{ field: "phoneNumber", value: phone }],
        });
        // Perform equivalent credential lookup and password verification on both found and missing accounts.
        const credentialAccount = await ctx.context.internalAdapter.findCredentialAccount(user ? user.id : "u_nonexistent_lookup");
        const hashToVerify = credentialAccount?.password || dummyPasswordHash;
        const valid = await ctx.context.password.verify({ hash: hashToVerify, password });
        if (!user || !credentialAccount?.password || !valid) {
          throw new APIError("UNAUTHORIZED", { code: "INVALID_PHONE_NUMBER_OR_PASSWORD", message: "Invalid phone number or password" });
        }
        const session = await ctx.context.internalAdapter.createSession(user.id, body.rememberMe === false);
        if (!session) {
          throw new APIError("INTERNAL_SERVER_ERROR", { code: "FAILED_TO_CREATE_SESSION", message: "Failed to create session" });
        }
        await setSessionCookie(ctx, { session, user }, body.rememberMe === false);
        return ctx.json({
          token: session.token,
          user: {
            id: user.id,
            name: user.name,
            phoneNumber: user.phoneNumber,
            phoneNumberVerified: Boolean(user.phoneNumberVerified),
            createdAt: user.createdAt,
            updatedAt: user.updatedAt,
          },
        });
      }),
    },
  };

  let auth;
  const googleOptions = googleEnabled
    ? {
        clientId: cleanGoogleId,
        clientSecret: cleanGoogleSecret,
        prompt: "select_account",
        mapProfileToUser: profile => {
          const normEmail = normalizeEmail(profile?.email);
          const rawName = typeof profile?.name === "string" ? profile.name.trim().slice(0, 80) : "";
          return {
            name: rawName || (normEmail ? normEmail.split("@")[0].slice(0, 80) : "User"),
            email: normEmail,
            emailVerified: profile?.email_verified === true,
          };
        },
      }
    : null;

  const options = {
    appName: "Lean Ritual",
    baseURL: origin.origin,
    basePath: "/api/auth",
    secret,
    database: db,
    trustedOrigins: [origin.origin],
    telemetry: { enabled: false },
    onAPIError: { errorURL: "/login.html" },
    advanced: { useSecureCookies: cookieSecure, ipAddress: { ipAddressHeaders: ["x-ritual-client-ip"] } },
    plugins: [phonePasswordPlugin],
    ...(googleOptions ? { socialProviders: { google: googleOptions } } : {}),
    account: {
      accountLinking: {
        enabled: true,
        trustedProviders: [],
        allowDifferentEmails: true,
        requireLocalEmailVerified: true,
      },
    },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
      autoSignIn: true,
      minPasswordLength: 8,
      maxPasswordLength: 200,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user, url }, request) => {
        if (isSyntheticAccountEmail(user?.email)) return;
        return sendEmail({ to: user.email, kind: "reset", url, lang: await resolveEmailLang(user, request) });
      },
    },
    emailVerification: {
      sendOnSignUp: true,
      sendOnSignIn: false,
      autoSignInAfterVerification: false,
      expiresIn: 3600,
      sendVerificationEmail: async ({ user, url }, request) => {
        if (isSyntheticAccountEmail(user?.email)) return;
        return sendEmail({ to: user.email, kind: "verify", url, lang: await resolveEmailLang(user, request) });
      },
      afterEmailVerification: async user => {
        if (user?.id) await notifyVerified(user.id, { method: "email" });
      },
    },
    hooks: {
      before: createAuthMiddleware(async ctx => {
        const tok = await ctx.getSignedCookie(ctx.context.authCookies.sessionToken.name, ctx.context.secret);
        const hState = handoffStateForToken(tok);
        if (hState === "expired") {
          if (tok) db.prepare("DELETE FROM session WHERE token = ?").run(tok);
          if (ctx.path === "/get-session") return ctx.json(null);
          if (!HANDOFF_EXPIRED_ALLOW_PATHS.has(ctx.path) && !ctx.path.startsWith("/callback/")) {
            throw new APIError("UNAUTHORIZED", {
              code: "SESSION_EXPIRED",
              message: "Handoff session expired. Please sign in again.",
            });
          }
        }
        if (hState === "active") {
          if (ctx.path === "/get-session") {
            const found = await ctx.context.internalAdapter.findSession(tok);
            if (!found?.user || found.session.expiresAt <= new Date()) return ctx.json(null);
            return ctx.json({ session: found.session, user: found.user });
          }
          if (HANDOFF_BLOCKED_AUTH_PATHS.has(ctx.path)) {
            throw new APIError("FORBIDDEN", {
              code: "handoff_session_restricted",
              message: "Please sign in directly before managing sessions, password, or account deletion",
            });
          }
        }
        if (ctx.path === "/delete-user") {
          const sessRow = tok ? db.prepare("SELECT userId FROM session WHERE token = ?").get(tok) : null;
          const uid = sessRow?.userId;
          const hasPw = uid ? getUserAccountMeta(uid).hasPassword : true;
          if (hasPw && !ctx.body?.password) {
            throw new APIError("BAD_REQUEST", { message: "Confirm your password to delete the account" });
          }
        }
        if (ctx.path === "/link-social") {
          const currentSession = ctx.context.session || (auth ? await auth.api.getSession({ headers: ctx.headers }).catch(() => null) : null);
          const uid = currentSession?.user?.id;
          if (uid) {
            const userRow = db.prepare("SELECT id, email, emailVerified, isShadow FROM user WHERE id = ?").get(uid);
            if (!userRow) {
              throw new APIError("UNAUTHORIZED", { code: "SESSION_EXPIRED", message: "Please sign in first" });
            }
            if (!userRow.isShadow && !isSyntheticAccountEmail(userRow.email) && !userRow.emailVerified) {
              throw new APIError("FORBIDDEN", { code: "EMAIL_NOT_VERIFIED", message: "Verify your email before linking a Google account" });
            }
          }
        }
        if (ctx.path === "/sign-up/email") {
          validateSignupConsent(ctx.body, APIError);
          const normEmail = normalizeEmail(ctx.body?.email);
          if (isSyntheticAccountEmail(normEmail)) {
            throw new APIError("BAD_REQUEST", { code: "INVALID_EMAIL", message: "Invalid email" });
          }
          if (normEmail) enforceAccountRateLimit("sign-up/email", normEmail, SIGNUP_LIMIT);
        }
        if (ctx.path === "/sign-in/email") {
          const normEmail = normalizeEmail(ctx.body?.email);
          if (isSyntheticAccountEmail(normEmail)) {
            throw new APIError("UNAUTHORIZED", { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" });
          }
          if (normEmail) enforceAccountRateLimit("sign-in/email", normEmail, SIGNIN_LIMIT);
        }
        if (ctx.path === "/sign-up/phone-number") {
          validateSignupConsent(ctx.body, APIError);
          const normPhone = normalizePhone(ctx.body?.phoneNumber);
          if (!normPhone) {
            throw new APIError("BAD_REQUEST", { code: "INVALID_PHONE_NUMBER", message: "Invalid phone number" });
          }
          enforceAccountRateLimit("sign-up/phone-number", normPhone, SIGNUP_LIMIT);
        }
        if (ctx.path === "/sign-in/phone-number") {
          const normPhone = normalizePhone(ctx.body?.phoneNumber);
          if (!normPhone) {
            throw new APIError("BAD_REQUEST", { code: "INVALID_PHONE_NUMBER", message: "Invalid phone number" });
          }
          enforceAccountRateLimit("sign-in/phone-number", normPhone, SIGNIN_LIMIT);
        }
        if ((ctx.path === "/request-password-reset" || ctx.path === "/send-verification-email") && isSyntheticAccountEmail(ctx.body?.email)) {
          return ctx.json({ status: true });
        }
      }),
    },
    user: {
      additionalFields: {
        consentVersion: { type: "string", required: false, input: false },
        consentedAt: { type: "string", required: false, input: false },
        phoneNumber: { type: "string", required: false, unique: true, input: false },
        phoneNumberVerified: { type: "boolean", required: false, input: false },
        isShadow: { type: "boolean", required: false, defaultValue: false, input: false },
      },
      deleteUser: {
        enabled: typeof onDeleteRequested === "function",
        beforeDelete: async user => onDeleteRequested(user),
        afterDelete: async user => { if (onDeleteCompleted) await onDeleteCompleted(user); },
      },
    },
    session: { expiresIn: 7 * 86400, updateAge: 86400, cookieCache: { enabled: false } },
    rateLimit: {
      enabled: true,
      window: 60,
      max: 30,
      customRules: {
        "/sign-up/email": SIGNUP_LIMIT,
        "/sign-in/email": SIGNIN_LIMIT,
        "/sign-up/phone-number": SIGNUP_LIMIT,
        "/sign-in/phone-number": SIGNIN_LIMIT,
      },
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user, ctx) => {
            if (ctx?.path === "/sign-up/email") {
              const agreedVersion = validateSignupConsent(ctx.body, APIError);
              const rawInvite = typeof ctx.body?.invitation === "string" ? ctx.body.invitation.trim() : "";
              let uid;
              if (rawInvite) {
                uid = invites.claim(rawInvite, user.email);
                if (!uid) throw new APIError("BAD_REQUEST", { message: "Invitation is invalid, expired, used, or belongs to another email" });
              } else {
                uid = "u_" + crypto.randomBytes(16).toString("base64url");
              }
              return {
                data: {
                  ...user,
                  id: uid,
                  phoneNumber: null,
                  phoneNumberVerified: false,
                  isShadow: false,
                  consentVersion: agreedVersion,
                  consentedAt: new Date().toISOString(),
                },
              };
            }
            if (ctx?.path === "/sign-up/phone-number") {
              const agreedVersion = validateSignupConsent(ctx.body, APIError);
              const phone = normalizePhone(ctx.body?.phoneNumber);
              if (!phone) throw new APIError("BAD_REQUEST", { code: "INVALID_PHONE_NUMBER", message: "Invalid phone number" });
              const rawInvite = typeof ctx.body?.invitation === "string" ? ctx.body.invitation.trim() : "";
              let uid;
              let phoneNumberVerified = false;
              if (rawInvite) {
                uid = invites.claimPhone(rawInvite, phone);
                if (!uid) throw new APIError("BAD_REQUEST", { code: "INVALID_INVITATION", message: PHONE_INVITE_INVALID_MESSAGE });
                // Admin-vetted legacy phone invites are pre-verified identities.
                phoneNumberVerified = true;
              } else {
                // Open self-registered phone accounts start unverified (0 AI credits) until email/Google verified.
                uid = "u_" + crypto.randomBytes(16).toString("base64url");
                phoneNumberVerified = false;
              }
              return {
                data: {
                  ...user,
                  id: uid,
                  email: syntheticPhoneEmail(uid),
                  emailVerified: false,
                  phoneNumber: phone,
                  phoneNumberVerified,
                  isShadow: false,
                  consentVersion: agreedVersion,
                  consentedAt: new Date().toISOString(),
                },
              };
            }
            if (ctx?.path === "/callback/:id" && ctx?.params?.id === "google") {
              const normEmail = normalizeEmail(user.email);
              if (!user.emailVerified || !normEmail || isSyntheticAccountEmail(normEmail)) {
                throw new APIError("FORBIDDEN", {
                  code: "GOOGLE_EMAIL_NOT_VERIFIED",
                  message: "Google account email must be verified",
                });
              }
              const uid = "u_" + crypto.randomBytes(16).toString("base64url");
              return {
                data: {
                  ...user,
                  id: uid,
                  email: normEmail,
                  emailVerified: true,
                  phoneNumber: null,
                  phoneNumberVerified: false,
                  isShadow: false,
                  consentVersion: null,
                  consentedAt: null,
                },
              };
            }
            throw new APIError("BAD_REQUEST", { message: "Unsupported signup path" });
          },
        },
        update: {
          before: async user => {
            // Email and phone changes via Better Auth's public endpoints remain disabled;
            // phone-only email binding uses the dedicated verified bind-email endpoint.
            if (user.email !== undefined) throw new APIError("BAD_REQUEST", { message: "Email changes are unavailable" });
            if (user.phoneNumber !== undefined || user.phoneNumberVerified !== undefined) {
              throw new APIError("BAD_REQUEST", { code: "PHONE_NUMBER_CANNOT_BE_UPDATED", message: "Phone number changes are unavailable" });
            }
          },
        },
      },
      account: {
        create: {
          before: async account => {
            if (account?.providerId === "google" && account?.userId) {
              const targetUser = db.prepare("SELECT id, email, emailVerified, isShadow FROM user WHERE id = ?").get(account.userId);
              if (!targetUser) {
                throw new APIError("FORBIDDEN", {
                  code: "UNABLE_TO_LINK_ACCOUNT",
                  message: "Account cannot link Google sign-in",
                });
              }
              if (!targetUser.isShadow && !isSyntheticAccountEmail(targetUser.email) && !targetUser.emailVerified) {
                throw new APIError("FORBIDDEN", {
                  code: "EMAIL_NOT_VERIFIED",
                  message: "Verify your email before linking a Google account",
                });
              }
            }
          },
          after: async (account, ctx) => {
            if (account?.providerId === "google" && account?.userId) {
              const uRow = db.prepare("SELECT id, name, email, isShadow FROM user WHERE id = ?").get(account.userId);
              let wasShadow = false;
              if (uRow && uRow.isShadow) {
                wasShadow = true;
                const claims = decodeJwtPayloadUnsafe(account.idToken);
                const gEmail = claims && claims.email_verified === true && typeof claims.email === "string"
                  ? normalizeEmail(claims.email)
                  : "";
                const gName = typeof claims?.name === "string" ? claims.name.trim().slice(0, 80) : "";
                const nowIso = new Date().toISOString();
                db.exec("BEGIN IMMEDIATE");
                try {
                  let nextEmail = uRow.email;
                  let nextVerified = 0;
                  if (gEmail && !isSyntheticAccountEmail(gEmail)) {
                    const conflict = db.prepare("SELECT id FROM user WHERE lower(trim(email)) = ? AND id != ?").get(gEmail, uRow.id);
                    if (!conflict) {
                      nextEmail = gEmail;
                      nextVerified = 1;
                    }
                  }
                  const nextName = (uRow.name === "Guest" && gName) ? gName : uRow.name;
                  db.prepare("UPDATE user SET isShadow = 0, email = ?, emailVerified = ?, name = ?, updatedAt = ? WHERE id = ?")
                    .run(nextEmail, nextVerified, nextName, nowIso, uRow.id);
                  db.exec("COMMIT");
                } catch (err) {
                  try { db.exec("ROLLBACK"); } catch {}
                  throw err;
                }
              }
              if (wasShadow) {
                revokeHandoffSessionsForUser(account.userId);
                if (typeof onShadowClaimed === "function") {
                  const cookieHeader = ctx?.headers ? (typeof ctx.headers.get === "function" ? ctx.headers.get("cookie") : ctx.headers.cookie) : "";
                  try { await onShadowClaimed(account.userId, { method: "google", cookieHeader: cookieHeader || "" }); } catch {}
                }
              }
              await notifyVerified(account.userId, { method: "google", googleSub: account.accountId });
            }
          },
        },
      },
    },
  };

  await (await getMigrations(options)).runMigrations();
  auth = betterAuth(options);
  const authCtx = await auth.$context;

  // Localhost-only test hook: point Better Auth's Google provider at a local mock OAuth server
  // so HTTP and Playwright E2E suites test real PKCE/state/callback/account-linking flows offline.
  if (resolvedMockGoogleOrigin && Array.isArray(authCtx.socialProviders)) {
    const gp = authCtx.socialProviders.find(p => p.id === "google");
    if (gp) {
      gp.createAuthorizationURL = async ({ state, scopes, codeVerifier, redirectURI, loginHint, display, additionalParams }) => {
        const _scopes = ["email", "profile", "openid", ...(scopes || [])];
        return createAuthorizationURL({
          id: "google",
          options: gp.options,
          authorizationEndpoint: `${resolvedMockGoogleOrigin}/auth`,
          scopes: _scopes,
          state,
          codeVerifier,
          redirectURI,
          prompt: gp.options.prompt,
          display: display || gp.options.display,
          loginHint,
          additionalParams: additionalParams || {},
        });
      };
      gp.validateAuthorizationCode = async ({ code, codeVerifier, redirectURI }) => {
        return validateAuthorizationCode({
          code,
          codeVerifier,
          redirectURI,
          options: gp.options,
          tokenEndpoint: `${resolvedMockGoogleOrigin}/token`,
        });
      };
    }
  }

  dummyPasswordHash = await authCtx.password.hash(crypto.randomBytes(24).toString("base64url"));
  const readRawSessionToken = createAuthMiddleware(async ctx => {
    return (await ctx.getSignedCookie(ctx.context.authCookies.sessionToken.name, ctx.context.secret)) || null;
  });
  const readTelemetrySession = createAuthMiddleware(async ctx => {
    const token = await ctx.getSignedCookie(ctx.context.authCookies.sessionToken.name, ctx.context.secret);
    if (!token || handoffStateForToken(token) === "expired") return null;
    const session = await ctx.context.internalAdapter.findSession(token);
    if (!session?.user || session.session.expiresAt <= new Date()) return null;
    return { id: session.user.id };
  });

  // Drop the old invite-only INSERT trigger and migrate existing admin-invited phone accounts
  // so pre-existing beta users keep verified status and seamlessly receive their 100 free credits.
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("DROP TRIGGER IF EXISTS launch_user_invitation;");
    db.exec(`
      UPDATE user
      SET phoneNumberVerified = 1
      WHERE phoneNumber IS NOT NULL
        AND (phoneNumberVerified IS NULL OR phoneNumberVerified = 0)
        AND EXISTS (
          SELECT 1 FROM launch_invites
          WHERE launch_invites.userId = user.id
            AND launch_invites.phone = user.phoneNumber
            AND launch_invites.consumed IS NOT NULL
            AND launch_invites.revoked = 0
        );
    `);
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }

  return {
    auth,
    invites,
    googleEnabled,
    handle(req, res) {
      req.headers["x-ritual-client-ip"] = clientIP(req);
      return toNodeHandler(auth)(req, res);
    },
    async telemetryUser(req) {
      return readTelemetrySession({ context: await auth.$context, headers: fromNodeHeaders(req.headers) });
    },
    async sessionUser(req) {
      const hdrs = fromNodeHeaders(req.headers);
      const tok = await readRawSessionToken({ context: authCtx, headers: hdrs });
      const hState = handoffStateForToken(tok);
      if (hState === "expired") {
        if (tok) db.prepare("DELETE FROM session WHERE token = ?").run(tok);
        return null;
      }
      if (hState === "active") {
        // Bypass Better Auth getSession refresh path so 24h handoff sessions can NEVER be extended to 7 days.
        const found = await authCtx.internalAdapter.findSession(tok);
        if (!found?.user || found.session.expiresAt <= new Date()) return null;
        return { ...formatPublicUser(found.user), isHandoff: true };
      }
      const session = await auth.api.getSession({ headers: hdrs });
      if (!session?.user) return null;
      return { ...formatPublicUser(session.user), isHandoff: false };
    },
    async requestBindEmail(uid, rawEmail, { lang = "zh" } = {}) {
      const normEmail = normalizeEmail(rawEmail);
      if (!normEmail || normEmail.length > 254 || !EMAIL_RE.test(normEmail) || isSyntheticAccountEmail(normEmail)) {
        throw Object.assign(new Error(lang === "en" ? "Please enter a valid email address." : "请输入有效的邮箱地址。"), { status: 400, code: "INVALID_EMAIL" });
      }
      const uCheck = accountLimiter.consume("bind-email:uid", uid, BIND_EMAIL_LIMIT);
      const eCheck = accountLimiter.consume("bind-email:addr", normEmail, BIND_EMAIL_LIMIT);
      if (!uCheck.allowed || !eCheck.allowed) {
        throw Object.assign(new Error(lang === "en" ? "Too many requests. Please try again later." : "操作过于频繁，请稍后再试。"), { status: 429, code: "TOO_MANY_REQUESTS" });
      }
      const userRow = db.prepare("SELECT id, email, emailVerified, isShadow FROM user WHERE id = ?").get(uid);
      if (!userRow) throw Object.assign(new Error("Account not found"), { status: 404, code: "USER_NOT_FOUND" });
      if (!isSyntheticAccountEmail(userRow.email)) {
        throw Object.assign(
          new Error(
            userRow.emailVerified
              ? (lang === "en" ? "This account already has a verified email." : "该账号已完成邮箱验证。")
              : (lang === "en" ? "This account already has an email address. Resend verification to your registered email instead." : "该账号已绑定邮箱，请直接向原注册邮箱重发验证邮件。")
          ),
          { status: 400, code: userRow.emailVerified ? "EMAIL_ALREADY_VERIFIED" : "EMAIL_ALREADY_SET" }
        );
      }
      const owner = db.prepare("SELECT id FROM user WHERE lower(trim(email)) = ?").get(normEmail);
      if (owner && owner.id !== uid) {
        throw Object.assign(new Error(lang === "en" ? "This email is already linked to another account." : "该邮箱已被其他账号使用。"), { status: 409, code: "USER_ALREADY_EXISTS" });
      }
      const token = crypto.randomBytes(32).toString("base64url");
      const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
      const now = Date.now();
      const expiresAt = now + 3600 * 1000;
      const vid = "be_" + crypto.randomBytes(12).toString("base64url");
      db.prepare(
        "INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)"
      ).run(vid, "bind-email:" + tokenHash, JSON.stringify({ uid, email: normEmail }), expiresAt, now, now);
      const verifyUrl = `${origin.origin}/api/auth/verify-bind-email?token=${encodeURIComponent(token)}`;
      await sendEmail({ to: normEmail, kind: "verify", url: verifyUrl, lang: validLang(lang) || "zh" });
      return { ok: true, email: normEmail };
    },
    async verifyBindEmail(rawToken, req = null) {
      if (typeof rawToken !== "string" || !rawToken.trim() || rawToken.length > 256) {
        return { ok: false, error: "INVALID_TOKEN" };
      }
      const tokenHash = crypto.createHash("sha256").update(rawToken.trim()).digest("hex");
      const identifier = "bind-email:" + tokenHash;
      let boundUid = null;
      let boundEmail = null;
      let wasShadow = false;
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = db.prepare("SELECT id, value, expiresAt FROM verification WHERE identifier = ?").get(identifier);
        if (!row) {
          db.exec("COMMIT");
          return { ok: false, error: "INVALID_TOKEN" };
        }
        db.prepare("DELETE FROM verification WHERE id = ?").run(row.id);
        const expMs = typeof row.expiresAt === "number" ? row.expiresAt : Date.parse(row.expiresAt);
        if (!Number.isFinite(expMs) || expMs <= Date.now()) {
          db.exec("COMMIT");
          return { ok: false, error: "TOKEN_EXPIRED" };
        }
        let parsed;
        try { parsed = JSON.parse(row.value); } catch { parsed = null; }
        const uid = parsed?.uid;
        const email = normalizeEmail(parsed?.email);
        if (!uid || !email || isSyntheticAccountEmail(email)) {
          db.exec("COMMIT");
          return { ok: false, error: "INVALID_TOKEN" };
        }
        const userRow = db.prepare("SELECT id, name, email, emailVerified, isShadow FROM user WHERE id = ?").get(uid);
        if (!userRow) {
          db.exec("COMMIT");
          return { ok: false, error: "INVALID_TOKEN" };
        }
        if (!isSyntheticAccountEmail(userRow.email) && normalizeEmail(userRow.email) !== email) {
          db.exec("COMMIT");
          return { ok: false, error: "EMAIL_MISMATCH" };
        }
        const conflict = db.prepare("SELECT id FROM user WHERE lower(trim(email)) = ? AND id != ?").get(email, uid);
        if (conflict) {
          db.exec("COMMIT");
          return { ok: false, error: "USER_ALREADY_EXISTS" };
        }
        const now = new Date().toISOString();
        wasShadow = Boolean(userRow.isShadow);
        const nextName = userRow.isShadow && userRow.name === "Guest" ? email.split("@")[0].slice(0, 80) : userRow.name;
        db.prepare("UPDATE user SET email = ?, emailVerified = 1, isShadow = 0, name = ?, updatedAt = ? WHERE id = ?").run(email, nextName, now, uid);
        boundUid = uid;
        boundEmail = email;
        db.exec("COMMIT");
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch {}
        throw err;
      }
      if (wasShadow) {
        revokeHandoffSessionsForUser(boundUid);
        if (typeof onShadowClaimed === "function") {
          const cookieHeader = req?.headers?.cookie || "";
          try { await onShadowClaimed(boundUid, { method: "bind_email", cookieHeader }); } catch {}
        }
      }
      await notifyVerified(boundUid, { method: "bind_email", email: boundEmail });
      return { ok: true, uid: boundUid, email: boundEmail };
    },
    async resendVerificationForUser(user, { lang = "zh" } = {}) {
      if (!user || !user.email || isSyntheticPhoneEmail(user.email)) {
        throw Object.assign(new Error(lang === "en" ? "No email address on this account." : "当前账号尚未绑定邮箱。"), { status: 400, code: "INVALID_EMAIL" });
      }
      if (user.emailVerified) {
        throw Object.assign(new Error(lang === "en" ? "Email is already verified." : "邮箱已完成验证。"), { status: 400, code: "EMAIL_ALREADY_VERIFIED" });
      }
      const check = accountLimiter.consume("resend-verify:uid", user.id, BIND_EMAIL_LIMIT);
      if (!check.allowed) {
        throw Object.assign(new Error(lang === "en" ? "Too many requests. Please try again later." : "操作过于频繁，请稍后再试。"), { status: 429, code: "TOO_MANY_REQUESTS" });
      }
      const res = await auth.handler(new Request(`${origin.origin}/api/auth/send-verification-email`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: origin.origin,
          "x-ritual-lang": validLang(lang) || "zh",
          "x-ritual-client-ip": "127.0.0.1",
        },
        body: JSON.stringify({ email: user.email, callbackURL: "/?verified=1" }),
      }));
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw Object.assign(new Error(j?.message || "Failed to send verification email"), { status: res.status, code: j?.code || "FAILED_TO_CREATE_VERIFICATION" });
      }
      return { ok: true };
    },
    recordConsent(uid, expectedVersion) {
      const agreedVersion = typeof expectedVersion === "string" ? expectedVersion.trim() : "";
      if (agreedVersion !== CONSENT_VERSION) {
        throw Object.assign(new Error("使用条款或隐私说明已更新，请刷新页面重新阅读后再同意"), { status: 409, code: "consent_version_mismatch" });
      }
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = db.prepare("SELECT consentVersion, consentedAt FROM user WHERE id = ?").get(uid);
        if (!row) throw Object.assign(new Error("Account not found"), { status: 404, code: "not_found" });
        if (row.consentVersion === agreedVersion && row.consentedAt) {
          db.exec("COMMIT");
          return { consentVersion: row.consentVersion, consentedAt: row.consentedAt };
        }
        const now = new Date().toISOString();
        db.prepare("UPDATE user SET consentVersion = ?, consentedAt = ?, updatedAt = ? WHERE id = ?")
          .run(agreedVersion, now, now, uid);
        db.exec("COMMIT");
        return { consentVersion: agreedVersion, consentedAt: now };
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch {}
        throw error;
      }
    },
    isUserPresent(uid) { return !!db.prepare("SELECT 1 FROM user WHERE id=?").get(uid); },
    getUserById(uid) {
      if (typeof uid !== "string" || !uid) return null;
      return loadPublicUserById(uid);
    },
    async createSessionCookieForUser(uid, { maxAgeSec = null } = {}) {
      if (typeof uid !== "string" || !uid) throw new Error("uid is required");
      const session = await authCtx.internalAdapter.createSession(uid, false);
      if (!session?.token) throw new Error("Failed to create session");
      const effectiveMaxAge = Number.isSafeInteger(maxAgeSec) && maxAgeSec >= 60
        ? maxAgeSec
        : authCtx.sessionConfig.expiresIn;
      if (Number.isSafeInteger(maxAgeSec) && maxAgeSec >= 60) {
        const expIso = new Date(Date.now() + effectiveMaxAge * 1000).toISOString();
        db.prepare("UPDATE session SET expiresAt = ? WHERE token = ?").run(expIso, session.token);
      }
      const setCookie = await serializeSignedCookie(
        authCtx.authCookies.sessionToken.name,
        session.token,
        authCtx.secret,
        {
          ...authCtx.authCookies.sessionToken.attributes,
          maxAge: effectiveMaxAge,
        }
      );
      return { session, setCookie };
    },
    async createShadowUser({ name = "Guest" } = {}) {
      const uid = "u_" + crypto.randomBytes(16).toString("base64url");
      const nowIso = new Date().toISOString();
      const safeName = typeof name === "string" && name.trim() ? name.trim().slice(0, 80) : "Guest";
      const email = syntheticShadowEmail(uid);
      db.prepare(
        "INSERT INTO user (id, name, email, emailVerified, image, createdAt, updatedAt, consentVersion, consentedAt, phoneNumber, phoneNumberVerified, isShadow) VALUES (?, ?, ?, 0, NULL, ?, ?, ?, ?, NULL, 0, 1)"
      ).run(uid, safeName, email, nowIso, nowIso, CONSENT_VERSION, nowIso);
      const { session, setCookie } = await this.createSessionCookieForUser(uid);
      const user = loadPublicUserById(uid);
      return { user, session, setCookie };
    },
    async verifyExistingCredentials({ email = "", phoneNumber = "", password = "", ip = "127.0.0.1" } = {}) {
      if (typeof password !== "string" || !password || password.length > 200) {
        throw Object.assign(new Error("Invalid credentials"), { status: 401, code: "INVALID_EMAIL_OR_PASSWORD" });
      }
      const normEmail = typeof email === "string" && email.trim() ? normalizeEmail(email) : "";
      const normPhone = typeof phoneNumber === "string" && phoneNumber.trim() ? normalizePhone(phoneNumber) : "";
      if (!normEmail && !normPhone) {
        throw Object.assign(new Error("Email or phone is required"), { status: 400, code: "MISSING_FIELD" });
      }
      if (normEmail && isSyntheticAccountEmail(normEmail)) {
        throw Object.assign(new Error("Invalid email or password"), { status: 401, code: "INVALID_EMAIL_OR_PASSWORD" });
      }
      const rateKey = normEmail ? `merge-email:${normEmail}` : `merge-phone:${normPhone}`;
      const rl = accountLimiter.consume("merge-shadow", `${ip}:${rateKey}`, SIGNIN_LIMIT);
      if (!rl.allowed) {
        throw Object.assign(new Error("Too many requests. Please try again later."), { status: 429, code: "TOO_MANY_REQUESTS" });
      }
      const userRow = normEmail
        ? db.prepare("SELECT * FROM user WHERE lower(trim(email)) = ?").get(normEmail)
        : db.prepare("SELECT * FROM user WHERE phoneNumber = ?").get(normPhone);
      const cred = userRow
        ? db.prepare("SELECT password FROM account WHERE userId = ? AND providerId = 'credential'").get(userRow.id)
        : null;
      const hashToVerify = cred?.password || dummyPasswordHash;
      const valid = await authCtx.password.verify({ hash: hashToVerify, password });
      if (!userRow || userRow.isShadow || !cred?.password || !valid) {
        throw Object.assign(
          new Error(normPhone ? "Invalid phone number or password" : "Invalid email or password"),
          { status: 401, code: normPhone ? "INVALID_PHONE_NUMBER_OR_PASSWORD" : "INVALID_EMAIL_OR_PASSWORD" }
        );
      }
      return formatPublicUser(userRow);
    },
    deleteShadowUser(shadowUid) {
      if (typeof shadowUid !== "string" || !shadowUid) return false;
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = db.prepare("SELECT id, isShadow FROM user WHERE id = ?").get(shadowUid);
        if (!row || !row.isShadow) {
          db.exec("COMMIT");
          return false;
        }
        db.prepare("DELETE FROM session WHERE userId = ?").run(shadowUid);
        db.prepare("DELETE FROM account WHERE userId = ?").run(shadowUid);
        db.prepare("DELETE FROM verification WHERE value = ?").run(shadowUid);
        db.prepare("DELETE FROM verification WHERE identifier LIKE 'bind-email:%' AND value LIKE ?").run(`%"uid":"${shadowUid}"%`);
        db.prepare("DELETE FROM user WHERE id = ? AND isShadow = 1").run(shadowUid);
        db.exec("COMMIT");
        return true;
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch {}
        throw err;
      }
    },
    purgeDeletedArtifacts(uid) {
      if (db.prepare("SELECT 1 FROM user WHERE id=?").get(uid)) throw new Error("Cannot purge a registered user");
      // The consumed invitation survives auth-user deletion and supplies the email or
      // phone on startup retries. Purge it and older reissues atomically so a failed
      // cleanup never loses this lookup before removing the older identities.
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("DELETE FROM verification WHERE value=?").run(uid);
        db.prepare("DELETE FROM verification WHERE identifier LIKE 'bind-email:%' AND value LIKE ?").run(`%"uid":"${uid}"%`);
        db.prepare(`DELETE FROM launch_invites WHERE userId=?
          OR (email != '' AND email IN (SELECT email FROM launch_invites WHERE userId=? AND email != ''))
          OR (phone IS NOT NULL AND phone IN (SELECT phone FROM launch_invites WHERE userId=? AND phone IS NOT NULL))`).run(uid, uid, uid);
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    },
    close() { db.close(); },
  };
}
module.exports = { createAuth, CONSENT_VERSION, GRANDFATHERED_EMAIL_CONSENT_VERSIONS, isConsentSatisfied, CONSENT_REQUIRED_MESSAGE, CONSENT_VERSION_MISMATCH_MESSAGE, PHONE_INVITE_INVALID_MESSAGE };
