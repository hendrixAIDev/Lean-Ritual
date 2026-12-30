#!/usr/bin/env node
"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { spawn } = require("node:child_process");

const VERSION = require("../package.json").version || "1.0.0";
const DEFAULT_BASE_URL = "https://leanritual.app";

const HELP_TEXT = `leanritual v${VERSION} — Lightweight CLI & stdio MCP bridge for Lean Ritual

Usage:
  leanritual <command> [options]

Commands:
  auth login [--token <tok> | --token-stdin] [--no-open]   Sign in via OAuth 2.1 PKCE (127.0.0.1 loopback) or save token
  auth status                                              Show current authentication & config path
  auth logout                                              Revoke token and delete local credentials
  checkin <weight> [--unit kg|lb] [--steps N] [--bf N] [--sleep N] [--date YYYY-MM-DD] [--timezone IANA] [--note TEXT]
  meal --slot <breakfast|lunch|dinner|snack> --name <text> --kcal <n> --protein <n> [--carbs <n>] [--fat <n>] [--date YYYY-MM-DD] [--timezone IANA]
  today [--date YYYY-MM-DD] [--timezone IANA] [--unit kg|lb]   Show today's workout & double-progression targets
  log <exercise> <set_spec...> [--unit kg|lb] [--date YYYY-MM-DD] [--timezone IANA] [--note TEXT]
  log --json <json_payload> [--timezone IANA]              Log multi-exercise workout or cardio from JSON
  progress [--days N] [--unit kg|lb] [--timezone IANA]     Show 7-day weight trend, macro adherence & PRs
  feedback <message> [--kind bug|ux|feature|praise|error_report] [--page TEXT]
  mcp                                                      Run stdio JSON-RPC 2.0 proxy to remote /mcp

Global options:
  --base-url <url>   Server base URL (env: LEANRITUAL_BASE_URL, default: ${DEFAULT_BASE_URL})
  --token <token>    Override Bearer token (prefer LEANRITUAL_TOKEN env var to avoid argv exposure)
  --config <path>    Credentials file path (env: LEANRITUAL_CONFIG, default: ~/.config/leanritual/credentials.json)
  --json             Print raw JSON output
  -v, --version      Show version
  -h, --help         Show this help

Timezone:
  When --date and --timezone are omitted, your local IANA timezone is auto-detected from
  LEANRITUAL_TIMEZONE or your OS clock so "today" matches your local calendar date.
`;

function defaultConfigPath(env = process.env) {
  if (env.LEANRITUAL_CONFIG && env.LEANRITUAL_CONFIG.trim()) {
    return path.resolve(env.LEANRITUAL_CONFIG.trim());
  }
  const xdg = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim()
    ? env.XDG_CONFIG_HOME.trim()
    : path.join(os.homedir(), ".config");
  return path.join(xdg, "leanritual", "credentials.json");
}

function assertNoSymlinkPath(cfgPath) {
  const dir = path.dirname(cfgPath);
  for (const target of [dir, cfgPath]) {
    try {
      const st = fs.lstatSync(target);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to use symlinked credentials path: ${target}`);
      }
    } catch (err) {
      if (err && err.code === "ENOENT") continue;
      throw err;
    }
  }
}

function readCredentials(cfgPath) {
  assertNoSymlinkPath(cfgPath);
  let fd;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    fd = fs.openSync(cfgPath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`Credentials path is not a regular file: ${cfgPath}`);
    const raw = fs.readFileSync(fd, "utf8");
    const data = JSON.parse(raw);
    return data && typeof data === "object" ? data : null;
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    if (err && (err.code === "ELOOP" || /symlink/i.test(err.message))) {
      throw new Error(`Refusing to read symlinked credentials file: ${cfgPath}`);
    }
    throw err;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function writeCredentials(cfgPath, data) {
  assertNoSymlinkPath(cfgPath);
  const dir = path.dirname(cfgPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertNoSymlinkPath(cfgPath);
  try { fs.chmodSync(dir, 0o700); } catch {}
  const tmp = `${cfgPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  const openFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(tmp, openFlags, 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2) + "\n", "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try { fs.chmodSync(tmp, 0o600); } catch {}
  assertNoSymlinkPath(cfgPath);
  fs.renameSync(tmp, cfgPath);
  try { fs.chmodSync(cfgPath, 0o600); } catch {}
}

const BOOLEAN_FLAGS = new Set(["help", "version", "no-open", "token-stdin", "force-stdio"]);

function parseArgv(argv) {
  const flags = Object.create(null);
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (a === "-h" || a === "--help") {
      flags.help = true;
    } else if (a === "-v" || a === "--version") {
      flags.version = true;
    } else if (a === "--no-open") {
      flags.noOpen = true;
    } else if (a === "--token-stdin") {
      flags.tokenStdin = true;
    } else if (a === "--force-stdio") {
      flags["force-stdio"] = true;
    } else if (a === "--json") {
      const next = argv[i + 1];
      // Distinguish `log --json '{"exercises":...}'` from global output `--json` regardless of flag order.
      if (positionals[0] === "log" && typeof next === "string" && next.trim().startsWith("{")) {
        flags.logPayloadJson = next;
        i++;
      } else {
        flags.jsonOut = true;
      }
    } else if (a.startsWith("--json=")) {
      const val = a.slice("--json=".length);
      if (!val.trim()) {
        throw new Error("Flag --json requires a non-empty JSON payload when using '='.");
      }
      if (positionals[0] === "log") {
        flags.logPayloadJson = val;
      } else {
        throw new Error("Global --json flag does not accept a value.");
      }
    } else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 2) {
        const key = a.slice(2, eq);
        const val = a.slice(eq + 1);
        if (BOOLEAN_FLAGS.has(key)) {
          throw new Error(`Flag --${key} does not accept a value.`);
        }
        if (!val.trim()) {
          throw new Error(`Flag --${key} requires a non-empty value.`);
        }
        flags[key] = val;
      } else {
        const key = a.slice(2);
        if (!key) throw new Error("Invalid empty flag.");
        const next = argv[i + 1];
        if (next === undefined) {
          throw new Error(`Flag --${key} requires a value.`);
        }
        if (!next.trim()) {
          throw new Error(`Flag --${key} requires a non-empty value.`);
        }
        if (next.startsWith("--") || next === "-h" || next === "-v") {
          throw new Error(`Flag --${key} requires a value.`);
        }
        flags[key] = next;
        i++;
      }
    } else {
      positionals.push(a);
    }
  }
  return { flags, positionals };
}

function openBrowser(url) {
  try {
    if (process.platform === "win32") {
      // Avoid cmd.exe '&' metacharacter splitting on OAuth query strings.
      const child = spawn("rundll32", ["url.dll,FileProtocolHandler", url], { stdio: "ignore", detached: true, shell: false });
      child.unref();
      return;
    }
    const cmd = process.platform === "darwin" ? "open" : "xdg-open";
    const child = spawn(cmd, [url], { stdio: "ignore", detached: true, shell: false });
    child.unref();
  } catch {}
}

function parseSetSpec(spec) {
  const s = String(spec || "").trim().toLowerCase();
  const timed = s.match(/^(\d+(?:\.\d+)?)s$/);
  if (timed) {
    const seconds = Number(timed[1]);
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) {
      throw new Error(`Invalid set specification "${spec}": seconds must be an integer between 1 and 3600.`);
    }
    return { weight: 0, seconds };
  }
  const bw = s.match(/^(?:bw|0)\s*[x×]\s*(\d+(?:\.\d+)?)$/);
  if (bw) {
    const reps = Number(bw[1]);
    if (!Number.isInteger(reps) || reps < 1 || reps > 3600) {
      throw new Error(`Invalid set specification "${spec}": reps must be an integer between 1 and 3600.`);
    }
    return { weight: 0, reps };
  }
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(?:kg|lb|lbs)?\s*[x×]\s*(\d+(?:\.\d+)?)$/);
  if (!m) throw new Error(`Invalid set specification "${spec}". Examples: 80x6, 175x5, bwx10, 60s`);
  const weight = Number(m[1]);
  const reps = Number(m[2]);
  if (!Number.isFinite(weight) || weight < 0 || weight > 2000) {
    throw new Error(`Invalid set specification "${spec}": weight must be between 0 and 2000.`);
  }
  if (!Number.isInteger(reps) || reps < 1 || reps > 3600) {
    throw new Error(`Invalid set specification "${spec}": reps must be an integer between 1 and 3600.`);
  }
  return { weight, reps };
}

async function refreshStoredCredentials(cfgPath, creds, effectiveBase) {
  if (!creds?.refreshToken || !creds?.clientId) return null;
  const resp = await fetch(`${effectiveBase.replace(/\/$/, "")}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-LeanRitual-Client": "cli" },
    body: JSON.stringify({
      grant_type: "refresh_token",
      client_id: creds.clientId,
      refresh_token: creds.refreshToken,
    }),
  });
  if (!resp.ok) return null;
  const refreshed = await resp.json().catch(() => null);
  if (!refreshed?.access_token) return null;
  const updated = {
    ...creds,
    baseUrl: effectiveBase,
    accessToken: refreshed.access_token,
    refreshToken: refreshed.refresh_token || creds.refreshToken,
    expiresAt: Date.now() + (Number(refreshed.expires_in) || 3600) * 1000,
    refreshedAt: new Date().toISOString(),
  };
  writeCredentials(cfgPath, updated);
  return updated;
}

async function resolveAuth({ flags, cfgPath, baseUrl, forceRefresh = false }) {
  if (typeof flags.token === "string" && flags.token.trim()) {
    return { token: flags.token.trim(), baseUrl, canRefresh: false };
  }
  if (process.env.LEANRITUAL_TOKEN && process.env.LEANRITUAL_TOKEN.trim()) {
    return { token: process.env.LEANRITUAL_TOKEN.trim(), baseUrl, canRefresh: false };
  }
  const creds = readCredentials(cfgPath);
  if (!creds || !creds.accessToken) {
    throw new Error(`Not authenticated. Run "leanritual auth login" or pass LEANRITUAL_TOKEN / --token.`);
  }
  const effectiveBase = baseUrl || creds.baseUrl || DEFAULT_BASE_URL;
  const canRefresh = Boolean(creds.refreshToken && creds.clientId);
  const expired = Boolean(creds.expiresAt && Date.now() >= creds.expiresAt - 60000);
  if (canRefresh && (forceRefresh || expired)) {
    const updated = await refreshStoredCredentials(cfgPath, creds, effectiveBase);
    if (updated) {
      return { token: updated.accessToken, baseUrl: effectiveBase, canRefresh: true };
    }
    if (forceRefresh) {
      throw new Error("Failed to refresh expired access token. Run \"leanritual auth login\" again.");
    }
  }
  return { token: creds.accessToken, baseUrl: effectiveBase, canRefresh };
}

async function apiRequest({ flags, cfgPath, baseUrl, method, apiPath, body, query }) {
  let auth = await resolveAuth({ flags, cfgPath, baseUrl });
  for (let attempt = 0; attempt < 2; attempt++) {
    const url = new URL(apiPath, auth.baseUrl.replace(/\/$/, "") + "/");
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
      }
    }
    const headers = {
      Authorization: `Bearer ${auth.token}`,
      "X-LeanRitual-Client": "cli",
      Accept: "application/json",
    };
    let payload;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(url, { method, headers, body: payload });
    if (res.status === 401 && attempt === 0 && auth.canRefresh) {
      auth = await resolveAuth({ flags, cfgPath, baseUrl: auth.baseUrl, forceRefresh: true });
      continue;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.message || data.error_description || data.error || `HTTP ${res.status}`);
    }
    return data;
  }
  throw new Error("Authentication failed after token refresh");
}

async function readTokenFromStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function runAuthLogin({ flags, cfgPath, baseUrl }) {
  let directToken = typeof flags.token === "string" && flags.token.trim() ? flags.token.trim() : "";
  if (!directToken && flags.tokenStdin) {
    directToken = await readTokenFromStdin();
    if (!directToken) throw new Error("No token received on stdin");
  }
  if (directToken) {
    writeCredentials(cfgPath, {
      baseUrl,
      accessToken: directToken,
      savedAt: new Date().toISOString(),
    });
    const out = { ok: true, configPath: cfgPath, baseUrl, mode: "token" };
    if (flags.jsonOut) console.log(JSON.stringify(out, null, 2));
    else console.log(`Saved credentials (0600) to ${cfgPath}`);
    return;
  }

  let callbackResolver;
  const callbackPromise = new Promise((resolve, reject) => {
    callbackResolver = { resolve, reject };
  });

  const expectedState = crypto.randomBytes(16).toString("base64url");
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname !== "/callback") {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const err = u.searchParams.get("error");
    const code = u.searchParams.get("code");
    const state = u.searchParams.get("state");
    if (err) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`Authorization failed: ${err}`);
      callbackResolver.reject(new Error(`Authorization failed: ${err}`));
      return;
    }
    if (!code || state !== expectedState) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Invalid state or missing code.");
      callbackResolver.reject(new Error("Invalid OAuth state or missing authorization code"));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html><body style=\"background:#050A08;color:#ECEFE9;font-family:system-ui;padding:40px;text-align:center\"><h1>Lean Ritual CLI Authorized</h1><p>You can close this tab and return to your terminal.</p></body></html>");
    callbackResolver.resolve({ code });
  });

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const redirectUri = `http://127.0.0.1:${port}/callback`;

  try {
    const regRes = await fetch(`${baseUrl.replace(/\/$/, "")}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-LeanRitual-Client": "cli" },
      body: JSON.stringify({
        client_name: "Lean Ritual CLI",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
      }),
    });
    const client = await regRes.json().catch(() => ({}));
    if (!regRes.ok || !client.client_id) {
      throw new Error(client.error_description || client.error || `DCR failed (${regRes.status})`);
    }

    const codeVerifier = crypto.randomBytes(32).toString("base64url");
    const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");

    const authUrl = new URL("/oauth/authorize", baseUrl.replace(/\/$/, "") + "/");
    authUrl.searchParams.set("client_id", client.client_id);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("scope", "fitness:read fitness:write feedback:write");
    authUrl.searchParams.set("state", expectedState);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    console.error(`Authorize Lean Ritual CLI at:\n  ${authUrl.toString()}`);
    if (!flags.noOpen) openBrowser(authUrl.toString());

    const timer = setTimeout(() => callbackResolver.reject(new Error("Timed out waiting for OAuth callback (180s)")), 180000);
    timer.unref();
    const { code } = await callbackPromise;
    clearTimeout(timer);

    const tokRes = await fetch(`${baseUrl.replace(/\/$/, "")}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-LeanRitual-Client": "cli" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        client_id: client.client_id,
        code,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      }),
    });
    const tokens = await tokRes.json().catch(() => ({}));
    if (!tokRes.ok || !tokens.access_token) {
      throw new Error(tokens.error_description || tokens.error || `Token exchange failed (${tokRes.status})`);
    }

    writeCredentials(cfgPath, {
      baseUrl,
      clientId: client.client_id,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || null,
      scope: tokens.scope || "",
      expiresAt: Date.now() + (Number(tokens.expires_in) || 3600) * 1000,
      savedAt: new Date().toISOString(),
    });
    if (flags.jsonOut) {
      console.log(JSON.stringify({ ok: true, configPath: cfgPath, baseUrl }, null, 2));
    } else {
      console.log(`Authenticated! Credentials saved (0600) to ${cfgPath}`);
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

const KG_PER_LB = 0.45359237;
const VALID_UNITS = new Set(["kg", "lb"]);
const VALID_SLOTS = new Set(["breakfast", "lunch", "dinner", "snack", "pre-workout", "post-workout"]);
const VALID_FEEDBACK_KINDS = new Set(["bug", "ux", "feature", "praise", "error_report"]);
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIMEZONE_MAX_LEN = 64;
const TIMEZONE_RE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;
const TIMEZONE_CONTROL_RE = /[\x00-\x1f\x7f]/;
const TIMEZONE_FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FEEDBACK_RAW_MAX_UNITS = 4096;
const FEEDBACK_MAX_UNITS = 2000;
const FEEDBACK_META_LIMITS = {
  kind: 32,
  page: 256,
  context: 512
};
const FEEDBACK_ASCII_CONTROL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;
const FEEDBACK_MESSAGE_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u2028-\u202F\u2060-\u206F\uFEFF\uFFF9-\uFFFB]/g;
const FEEDBACK_INLINE_CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u2028-\u202F\u2060-\u206F\uFEFF\uFFF9-\uFFFB]+/g;
const FEEDBACK_CJK_RE = /[\u4e00-\u9fff]/g;
const FEEDBACK_ALPHA_CJK_RE = /[A-Za-z\u4e00-\u9fff]/g;
const FEEDBACK_REPEATED_10_RE = /(.)\1{9,}/su;
const FEEDBACK_BARE_LITERALS = new Set([
  "0", "1", "-1", "true", "false", "null", "undefined", "nan",
  "[]", "{}", "[object object]",
  "test", "testing", "ping", "pong", "probe", "fuzz", "fuzzer", "health", "healthcheck",
  "hello", "asdf"
]);
const FEEDBACK_PROBE_MARKERS = [
  "/tmp/pp-fuzz",
  "pp-fuzz",
  "__proto__",
  "constructor.prototype",
  "${jndi:",
  "<script",
  "javascript:",
  "../../etc/",
  "/etc/passwd",
  "wp-admin",
  "sqlmap",
  "[smoke-test]",
  "stage7-smoke",
  "solodesk-smoke",
  "[e2e-smoke]",
  "e2e-smoke-probe"
];

const GLOBAL_FLAGS = new Set(["help", "version", "jsonOut", "base-url", "token", "config"]);

function assertAllowedFlags(cmd, flags, allowedList) {
  const allowed = new Set([...GLOBAL_FLAGS, ...allowedList]);
  for (const key of Object.keys(flags)) {
    if (!allowed.has(key)) {
      throw new Error(`Unsupported flag --${key} for "${cmd}". Run "leanritual --help" for usage.`);
    }
  }
}

function isWellFormedUnicode(str) {
  if (typeof str !== "string") return false;
  if (typeof str.isWellFormed === "function") return str.isWellFormed();
  return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(str);
}

function hasPrintfProbeLocal(str) {
  if (typeof str !== "string" || !str.includes("%")) return false;
  const len = str.length;
  let i = 0;
  let consec = 0;
  while (i < len) {
    if (str.charCodeAt(i) !== 37) {
      consec = 0;
      i++;
      continue;
    }
    let j = i + 1;
    let onlyDigitsDollar = true;
    while (j < len) {
      const ch = str.charCodeAt(j);
      if ((ch >= 48 && ch <= 57) || ch === 36) {
        j++;
      } else if (ch === 46 || ch === 42 || ch === 45) {
        onlyDigitsDollar = false;
        j++;
      } else {
        break;
      }
    }
    if (j < len) {
      const spec = str[j];
      if (spec === "n" && onlyDigitsDollar) {
        const next = j + 1 < len ? str.charCodeAt(j + 1) : 0;
        const isWord =
          (next >= 48 && next <= 57) ||
          (next >= 65 && next <= 90) ||
          (next >= 97 && next <= 122) ||
          next === 95;
        if (!isWord) return true;
      }
      if ("sdnxXpu".includes(spec)) {
        consec++;
        if (consec >= 2) return true;
        i = j + 1;
        continue;
      }
    }
    consec = 0;
    i = j;
  }

  i = 0;
  let specCount = 0;
  while (i < len) {
    if (str.charCodeAt(i) !== 37) {
      i++;
      continue;
    }
    const prevIsDigit = i > 0 && str.charCodeAt(i - 1) >= 48 && str.charCodeAt(i - 1) <= 57;
    let j = i + 1;
    const posStart = j;
    if (j < len && str.charCodeAt(j) >= 49 && str.charCodeAt(j) <= 57) {
      let p = j + 1;
      while (p < len && str.charCodeAt(p) >= 48 && str.charCodeAt(p) <= 57) p++;
      if (p < len && str.charCodeAt(p) === 36) j = p + 1;
    }
    while (j < len && "-+0#'".includes(str[j])) j++;
    if (j < len && str.charCodeAt(j) === 42) {
      j++;
      if (j < len && str.charCodeAt(j) >= 49 && str.charCodeAt(j) <= 57) {
        let p = j + 1;
        while (p < len && str.charCodeAt(p) >= 48 && str.charCodeAt(p) <= 57) p++;
        if (p < len && str.charCodeAt(p) === 36) j = p + 1;
      }
    } else {
      while (j < len && str.charCodeAt(j) >= 48 && str.charCodeAt(j) <= 57) j++;
    }
    if (j < len && str.charCodeAt(j) === 46) {
      j++;
      if (j < len && str.charCodeAt(j) === 42) {
        j++;
        if (j < len && str.charCodeAt(j) >= 49 && str.charCodeAt(j) <= 57) {
          let p = j + 1;
          while (p < len && str.charCodeAt(p) >= 48 && str.charCodeAt(p) <= 57) p++;
          if (p < len && str.charCodeAt(p) === 36) j = p + 1;
        }
      } else {
        while (j < len && str.charCodeAt(j) >= 48 && str.charCodeAt(j) <= 57) j++;
      }
    }
    if (j + 1 < len && ((str[j] === "h" && str[j + 1] === "h") || (str[j] === "l" && str[j + 1] === "l"))) {
      j += 2;
    } else if (j < len && "hlLqjzt".includes(str[j])) {
      j += 1;
    }
    if (j < len) {
      const conv = str[j];
      const nextCh = j + 1 < len ? str.charCodeAt(j + 1) : 0;
      const nextIsAlpha = (nextCh >= 65 && nextCh <= 90) || (nextCh >= 97 && nextCh <= 122);
      if (conv === "n" && !prevIsDigit && !nextIsAlpha) return true;
      if ("diouxXeEfFgGaAcspCS".includes(conv)) {
        const nextIsPct = j + 1 < len && str.charCodeAt(j + 1) === 37;
        if ((!prevIsDigit || nextIsPct) && (!nextIsAlpha || nextIsPct)) {
          specCount++;
          if (specCount >= 2) return true;
        }
        i = j + 1;
        continue;
      }
    }
    i = j > posStart ? j : i + 1;
  }
  return false;
}

function stripMatchingQuotes(raw) {
  let s = String(raw || "").trim();
  while (
    s.length >= 2 &&
    ((s.startsWith("\"") && s.endsWith("\"")) || (s.startsWith("'") && s.endsWith("'")))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function validateFeedbackAntiFuzzLocal(rawMessage, metadata = {}) {
  for (const [key, val] of Object.entries(metadata)) {
    if (typeof val !== "string" || !val) continue;
    const limit = Object.prototype.hasOwnProperty.call(FEEDBACK_META_LIMITS, key)
      ? FEEDBACK_META_LIMITS[key]
      : 256;
    if (val.length > limit) {
      throw new Error(`Invalid feedback metadata --${key}: exceeds maximum length (${limit}).`);
    }
    if (!isWellFormedUnicode(val)) {
      throw new Error("Invalid feedback message: malformed Unicode.");
    }
    if (FEEDBACK_ASCII_CONTROL_RE.test(val)) {
      throw new Error("Invalid feedback message: disallowed control characters.");
    }
    const canonicalVal = val.replace(FEEDBACK_INLINE_CONTROL_RE, " ").trim();
    const lowerVal = val.toLowerCase();
    const lowerCanon = canonicalVal.toLowerCase();
    if (
      FEEDBACK_PROBE_MARKERS.some(m => lowerVal.includes(m) || lowerCanon.includes(m)) ||
      hasPrintfProbeLocal(val) ||
      hasPrintfProbeLocal(canonicalVal)
    ) {
      throw new Error("Invalid feedback message: rejected probe or synthetic marker.");
    }
  }
  if (rawMessage.length > FEEDBACK_RAW_MAX_UNITS) {
    throw new Error("Invalid feedback message: maximum 2000 characters.");
  }
  if (!isWellFormedUnicode(rawMessage)) {
    throw new Error("Invalid feedback message: malformed Unicode.");
  }
  if (FEEDBACK_ASCII_CONTROL_RE.test(rawMessage)) {
    throw new Error("Invalid feedback message: disallowed control characters.");
  }
  const cleaned = rawMessage.replace(/\r\n?/g, "\n").replace(FEEDBACK_MESSAGE_CONTROL_RE, "").trim();
  if (!cleaned) {
    throw new Error("Invalid feedback message: message is empty.");
  }
  if (cleaned.length > FEEDBACK_MAX_UNITS) {
    throw new Error("Invalid feedback message: maximum 2000 characters.");
  }
  const lowerRaw = rawMessage.toLowerCase();
  const lowerClean = cleaned.toLowerCase();
  if (FEEDBACK_PROBE_MARKERS.some(m => lowerRaw.includes(m) || lowerClean.includes(m))) {
    throw new Error("Invalid feedback message: rejected probe or synthetic marker.");
  }
  const unquoted = stripMatchingQuotes(cleaned).toLowerCase();
  if (FEEDBACK_BARE_LITERALS.has(unquoted)) {
    throw new Error("Invalid feedback message: please provide descriptive feedback.");
  }
  const cjkCount = (cleaned.match(FEEDBACK_CJK_RE) || []).length;
  if (Array.from(cleaned).length < 8 && cjkCount < 4) {
    throw new Error("Invalid feedback message: message is too short (need at least 8 characters or 4 CJK characters).");
  }
  const alphaCjkCount = (cleaned.match(FEEDBACK_ALPHA_CJK_RE) || []).length;
  if (alphaCjkCount < 2) {
    throw new Error("Invalid feedback message: must include at least 2 letters or CJK characters.");
  }
  if (FEEDBACK_REPEATED_10_RE.test(cleaned)) {
    throw new Error("Invalid feedback message: excessive repeated characters.");
  }
  if (hasPrintfProbeLocal(cleaned)) {
    throw new Error("Invalid feedback message: disallowed format-string probe.");
  }
  return cleaned;
}

function toKg4(val, unit) {
  const n = Number(val);
  if (!Number.isFinite(n)) return NaN;
  if (unit === "lb") return Math.round(n * KG_PER_LB * 10000) / 10000;
  return Math.round(n * 10000) / 10000;
}

function parseStrictNum(raw, label) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(`Invalid ${label}: expected a finite number.`);
  }
  const n = Number(raw.trim());
  if (!Number.isFinite(n)) {
    throw new Error(`Invalid ${label} "${raw}": expected a finite number.`);
  }
  return n;
}

function assertValidUnit(unit) {
  if (unit === undefined || unit === null) return;
  const u = String(unit).trim().toLowerCase();
  if (!VALID_UNITS.has(u)) {
    throw new Error(`Invalid --unit "${unit}". Use --unit kg or --unit lb.`);
  }
}

function assertValidDate(date) {
  if (date === undefined || date === null) return;
  const s = String(date).trim();
  const m = s.match(DATE_RE);
  if (!m) {
    throw new Error(`Invalid --date "${date}". Expected YYYY-MM-DD (e.g. 2026-12-27).`);
  }
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    throw new Error(`Invalid calendar --date "${date}".`);
  }
}

function validateTimezoneLocal(raw, label = "--timezone") {
  if (typeof raw !== "string") {
    throw new Error(`Invalid ${label}: expected an IANA timezone string (e.g. America/Los_Angeles).`);
  }
  if (raw.length === 0 || raw.length > TIMEZONE_MAX_LEN || TIMEZONE_CONTROL_RE.test(raw)) {
    throw new Error(`Invalid ${label}: must be 1..64 printable characters (e.g. America/Los_Angeles).`);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > TIMEZONE_MAX_LEN) {
    throw new Error(`Invalid ${label}: must be 1..64 characters (e.g. America/Los_Angeles).`);
  }
  if (TIMEZONE_FORBIDDEN_KEYS.has(trimmed) || trimmed.split("/").some(seg => TIMEZONE_FORBIDDEN_KEYS.has(seg))) {
    throw new Error(`Invalid ${label}: disallowed timezone value.`);
  }
  if (!TIMEZONE_RE.test(trimmed)) {
    throw new Error(`Invalid ${label} "${raw}". Expected an IANA timezone like America/Los_Angeles or UTC.`);
  }
  let resolved;
  try {
    const dtf = new Intl.DateTimeFormat("en-US", {
      timeZone: trimmed,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    resolved = dtf.resolvedOptions().timeZone;
  } catch {
    throw new Error(`Invalid ${label} "${raw}". Expected a valid IANA timezone like America/Los_Angeles or UTC.`);
  }
  if (!resolved || resolved.length > TIMEZONE_MAX_LEN || !TIMEZONE_RE.test(resolved)) {
    throw new Error(`Invalid ${label} "${raw}". Expected a valid IANA timezone like America/Los_Angeles or UTC.`);
  }
  return resolved;
}

function tryDetectLocalTimezone(env = process.env) {
  if (typeof env.LEANRITUAL_TIMEZONE === "string" && env.LEANRITUAL_TIMEZONE !== "") {
    return validateTimezoneLocal(env.LEANRITUAL_TIMEZONE, "LEANRITUAL_TIMEZONE");
  }
  try {
    const osTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof osTz === "string" && osTz.trim()) {
      return validateTimezoneLocal(osTz.trim(), "OS timezone");
    }
  } catch {}
  return undefined;
}

function resolveCliTimezone(explicitFlag, explicitDate, env = process.env) {
  if (explicitFlag !== undefined) {
    return validateTimezoneLocal(explicitFlag, "--timezone");
  }
  if (explicitDate !== undefined) {
    return undefined;
  }
  return tryDetectLocalTimezone(env);
}

function validateLogPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Invalid --json payload: expected a JSON object.");
  }
  if (Object.prototype.hasOwnProperty.call(body, "date")) {
    if (body.date === null || body.date === undefined) {
      delete body.date;
    } else if (typeof body.date !== "string") {
      throw new Error("Invalid --json payload: date must be a YYYY-MM-DD string or null.");
    } else {
      assertValidDate(body.date);
    }
  }
  if (Object.prototype.hasOwnProperty.call(body, "timezone") && body.timezone !== undefined) {
    body.timezone = validateTimezoneLocal(body.timezone, "timezone");
  }
  if (body.unit !== undefined) assertValidUnit(body.unit);
  const hasExercises = Array.isArray(body.exercises) && body.exercises.length > 0;
  const hasCardio = Boolean(body.cardio && typeof body.cardio === "object" && !Array.isArray(body.cardio));
  if (!hasExercises && !hasCardio) {
    throw new Error("Invalid --json payload: provide at least one exercise with sets or a cardio session.");
  }
  if (hasExercises) {
    if (body.exercises.length > 30) throw new Error("Invalid --json payload: maximum 30 exercises per session.");
    for (const ex of body.exercises) {
      if (!ex || typeof ex !== "object" || Array.isArray(ex) || typeof ex.name !== "string" || !ex.name.trim()) {
        throw new Error("Invalid --json payload: every exercise must have a non-empty name.");
      }
      if (!Array.isArray(ex.sets) || !ex.sets.length || ex.sets.length > 30) {
        throw new Error(`Invalid --json payload: exercise "${ex.name}" must include 1-30 sets.`);
      }
      for (const s of ex.sets) {
        if (!s || typeof s !== "object" || Array.isArray(s)) {
          throw new Error(`Invalid --json payload: invalid set in "${ex.name}".`);
        }
        const hasReps = s.reps !== undefined;
        const hasSeconds = s.seconds !== undefined;
        if (!hasReps && !hasSeconds) {
          throw new Error(`Invalid --json payload: set in "${ex.name}" must include integer reps or seconds in 1..3600.`);
        }
        if (hasReps && (typeof s.reps !== "number" || !Number.isInteger(s.reps) || s.reps < 1 || s.reps > 3600)) {
          throw new Error(`Invalid --json payload: set in "${ex.name}" must have integer reps in 1..3600.`);
        }
        if (hasSeconds && (typeof s.seconds !== "number" || !Number.isInteger(s.seconds) || s.seconds < 1 || s.seconds > 3600)) {
          throw new Error(`Invalid --json payload: set in "${ex.name}" must have integer seconds in 1..3600.`);
        }
        if (s.weight !== undefined && (typeof s.weight !== "number" || !Number.isFinite(s.weight) || s.weight < 0 || s.weight > 2000)) {
          throw new Error(`Invalid --json payload: invalid weight in "${ex.name}" (expected 0..2000).`);
        }
      }
    }
  }
  if (hasCardio) {
    const mins = body.cardio.minutes;
    if (typeof mins !== "number" || !Number.isFinite(mins) || Math.round(mins) < 1 || Math.round(mins) > 600) {
      throw new Error("Invalid --json payload: cardio.minutes must be between 1 and 600.");
    }
  }
}

async function runStdioMcpProxy({ flags, cfgPath, baseUrl }) {
  if (process.stdin.isTTY && !flags["force-stdio"]) {
    console.error(
      `leanritual mcp runs a stdio JSON-RPC 2.0 MCP server for AI clients (Claude Desktop, Codex, Cursor), not an interactive terminal.\n` +
      `For Claude Web or ChatGPT, connect directly to: ${baseUrl.replace(/\/$/, "")}/mcp\n` +
      `For terminal commands, run: leanritual --help`
    );
    process.exitCode = 1;
    return;
  }
  // Validate credentials upfront; refresh dynamically per message or on 401 so long-lived sessions never expire.
  await resolveAuth({ flags, cfgPath, baseUrl });
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      let auth = await resolveAuth({ flags, cfgPath, baseUrl });
      let res;
      for (let attempt = 0; attempt < 2; attempt++) {
        const mcpUrl = `${auth.baseUrl.replace(/\/$/, "")}/mcp`;
        res = await fetch(mcpUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${auth.token}`,
            "Content-Type": "application/json",
            Accept: "application/json",
            "X-LeanRitual-Client": "cli",
          },
          body: line,
        });
        if (res.status === 401 && attempt === 0 && auth.canRefresh) {
          auth = await resolveAuth({ flags, cfgPath, baseUrl: auth.baseUrl, forceRefresh: true });
          continue;
        }
        break;
      }
      if (res.status === 202) continue;
      const text = await res.text();
      if (text.trim()) process.stdout.write(text.trim() + "\n");
    } catch (err) {
      let id = null;
      try { id = JSON.parse(line)?.id ?? null; } catch {}
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: err.message || "MCP proxy transport error" },
      }) + "\n");
    }
  }
}

function printResult(data, jsonOut, summaryFn) {
  if (jsonOut) {
    console.log(JSON.stringify(data, null, 2));
  } else {
    console.log(summaryFn(data));
  }
}

async function main() {
  const { flags, positionals } = parseArgv(process.argv.slice(2));
  if (flags.version) {
    console.log(`leanritual ${VERSION}`);
    return;
  }
  if (flags.help || !positionals.length) {
    console.log(HELP_TEXT.trimEnd());
    return;
  }

  const cfgPath = typeof flags.config === "string" && flags.config.trim()
    ? path.resolve(flags.config.trim())
    : defaultConfigPath();
  let existingCreds = null;
  try { existingCreds = readCredentials(cfgPath); } catch (err) {
    // Re-throw symlink security errors immediately!
    if (/symlink/i.test(String(err.message))) throw err;
  }
  const baseUrl = (typeof flags["base-url"] === "string" && flags["base-url"].trim())
    || (process.env.LEANRITUAL_BASE_URL && process.env.LEANRITUAL_BASE_URL.trim())
    || (existingCreds?.baseUrl)
    || DEFAULT_BASE_URL;

  const cmd = positionals[0];

  if (cmd === "auth") {
    const sub = positionals[1] || "status";
    if (sub === "login") {
      assertAllowedFlags("auth login", flags, ["noOpen", "tokenStdin"]);
      return runAuthLogin({ flags, cfgPath, baseUrl });
    }
    if (sub === "status") {
      assertAllowedFlags("auth status", flags, []);
      const creds = readCredentials(cfgPath);
      const hasFlagToken = Boolean(typeof flags.token === "string" && flags.token.trim());
      const hasEnvToken = Boolean(process.env.LEANRITUAL_TOKEN && process.env.LEANRITUAL_TOKEN.trim());
      const hasFileToken = Boolean(creds?.accessToken);
      const tokenSource = hasFlagToken ? "flag" : (hasEnvToken ? "env" : (hasFileToken ? "file" : "none"));
      const status = {
        authenticated: tokenSource !== "none",
        tokenSource,
        configPath: cfgPath,
        baseUrl,
        expiresAt: creds?.expiresAt ? new Date(creds.expiresAt).toISOString() : null,
      };
      printResult(status, flags.jsonOut, s => {
        if (!s.authenticated) return `Not authenticated · credentials path: ${s.configPath}`;
        if (s.tokenSource === "env") return `Authenticated via LEANRITUAL_TOKEN env var (${s.baseUrl}) · credentials file: ${s.configPath}`;
        if (s.tokenSource === "flag") return `Authenticated via --token flag (${s.baseUrl}) · credentials file: ${s.configPath}`;
        return `Authenticated (${s.baseUrl}) · credentials: ${s.configPath}`;
      });
      return;
    }
    if (sub === "logout") {
      assertAllowedFlags("auth logout", flags, []);
      assertNoSymlinkPath(cfgPath);
      const hadCredsFile = fs.existsSync(cfgPath);
      const creds = readCredentials(cfgPath);
      const fileToken = String(creds?.refreshToken || creds?.accessToken || "").trim();
      const flagToken = typeof flags.token === "string" ? flags.token.trim() : "";
      const envToken = typeof process.env.LEANRITUAL_TOKEN === "string" ? process.env.LEANRITUAL_TOKEN.trim() : "";
      const envTokenStillSet = Boolean(envToken);
      const tokensToRevoke = [...new Set([fileToken, flagToken, envToken].filter(Boolean))];

      let remoteAttempted = false;
      let remoteRevoked = false;
      let remoteError = "";
      if (tokensToRevoke.length > 0) {
        remoteAttempted = true;
        let allOk = true;
        for (const tok of tokensToRevoke) {
          try {
            const resp = await fetch(`${baseUrl.replace(/\/$/, "")}/oauth/revoke`, {
              method: "POST",
              headers: {
                "Content-Type": "application/x-www-form-urlencoded",
                "X-LeanRitual-Client": "cli",
              },
              body: new URLSearchParams({ token: tok }).toString(),
            });
            if (!resp.ok) {
              allOk = false;
              remoteError = remoteError || `HTTP ${resp.status}`;
            }
          } catch (err) {
            allOk = false;
            remoteError = remoteError || (err && err.message ? err.message : String(err));
          }
        }
        remoteRevoked = allOk;
      }

      let localCleared = false;
      if (hadCredsFile) {
        assertNoSymlinkPath(cfgPath);
        fs.rmSync(cfgPath, { force: true });
        localCleared = true;
      }

      if (!remoteAttempted) {
        const message = localCleared
          ? "Removed empty credentials file; no stored token found, so remote revocation was not attempted."
          : "No stored token found; remote revocation not attempted.";
        printResult(
          { ok: true, localCleared, remoteAttempted: false, remoteRevoked: false, envTokenStillSet: false, message },
          flags.jsonOut,
          () => message
        );
        return;
      }

      if (!remoteRevoked) {
        const prefix = localCleared ? "local credentials were removed, but " : "";
        const suffix = localCleared
          ? " Because local credentials were cleared, revoke any previously issued token directly via POST /oauth/revoke, --token, or account deletion if needed."
          : "";
        console.error(`Warning: ${prefix}remote OAuth token revocation failed (${remoteError}).${suffix}`);
        if (flags.jsonOut) {
          console.log(JSON.stringify({
            ok: false,
            localCleared,
            remoteAttempted: true,
            remoteRevoked: false,
            envTokenStillSet,
            error: remoteError,
          }, null, 2));
        }
        process.exitCode = 1;
        return;
      }

      const envNote = envTokenStillSet
        ? ' Note: LEANRITUAL_TOKEN is still set in your shell environment — run "unset LEANRITUAL_TOKEN" to clear it locally.'
        : "";
      const summary = localCleared
        ? `Logged out, revoked OAuth grant on server, and removed local credentials.${envNote}`
        : `Remote OAuth grant revoked on server.${envNote}`;
      printResult(
        { ok: true, localCleared, remoteAttempted: true, remoteRevoked: true, envTokenStillSet },
        flags.jsonOut,
        () => summary
      );
      return;
    }
    throw new Error(`Unknown auth subcommand: ${sub}`);
  }

  if (cmd === "mcp") {
    assertAllowedFlags("mcp", flags, ["force-stdio"]);
    return runStdioMcpProxy({ flags, cfgPath, baseUrl });
  }

  if (cmd === "checkin") {
    assertAllowedFlags("checkin", flags, ["unit", "steps", "bf", "sleep", "date", "timezone", "note"]);
    if (positionals[1] === undefined) {
      throw new Error("Usage: leanritual checkin <weight> [--unit kg|lb] [--steps N] [--timezone IANA]");
    }
    assertValidUnit(flags.unit);
    assertValidDate(flags.date);
    const timezone = resolveCliTimezone(flags.timezone, flags.date);
    const weight = parseStrictNum(positionals[1], "weight");
    const unit = flags.unit ? String(flags.unit).trim().toLowerCase() : null;
    if (unit === "kg") {
      const wKg = toKg4(weight, "kg");
      if (wKg < 20 || wKg > 350) {
        throw new Error(`Invalid weight "${positionals[1]}" kg (expected 20..350 kg).`);
      }
    } else if (unit === "lb") {
      const wKg = toKg4(weight, "lb");
      if (wKg < 20 || wKg > 350) {
        throw new Error(`Invalid weight "${positionals[1]}" lb (expected 44.1..771.6 lb / 20..350 kg).`);
      }
    } else {
      if (weight < 20 || toKg4(weight, "lb") > 350) {
        throw new Error(`Invalid weight "${positionals[1]}" (expected 20..350 kg or 44.1..771.6 lb).`);
      }
    }
    const body = { weight };
    if (unit) body.unit = unit;
    if (flags.steps !== undefined) {
      const steps = parseStrictNum(flags.steps, "--steps");
      if (steps < 0 || steps > 200000) throw new Error("Invalid --steps value (expected 0..200000).");
      body.steps = Math.round(steps);
    }
    if (flags.bf !== undefined) {
      const bf = parseStrictNum(flags.bf, "--bf");
      if (bf < 3 || bf > 59) throw new Error("Invalid --bf value (expected 3..59).");
      body.bf = bf;
    }
    if (flags.sleep !== undefined) {
      const sleep = parseStrictNum(flags.sleep, "--sleep");
      if (sleep < 0 || sleep > 24) throw new Error("Invalid --sleep value (expected 0..24).");
      body.sleep = sleep;
    }
    if (flags.date) body.date = String(flags.date).trim();
    if (timezone) body.timezone = timezone;
    if (flags.note) body.note = String(flags.note);
    const data = await apiRequest({ flags, cfgPath, baseUrl, method: "POST", apiPath: "/api/connector/v1/checkin", body });
    printResult(data, flags.jsonOut, d =>
      `Check-in ${d.date}${d.timezone ? ` (${d.timezone})` : ""}: ${d.weightDisplay} ${d.unit}${d.steps != null ? ` · ${d.steps} steps` : ""}${d.avg7dDisplay != null ? ` · 7d avg ${d.avg7dDisplay} ${d.unit}` : ""}\n${d.receiptUrl}`
    );
    return;
  }

  if (cmd === "meal") {
    assertAllowedFlags("meal", flags, ["slot", "name", "kcal", "protein", "proteinG", "carbs", "fat", "date", "timezone"]);
    const slot = String(flags.slot || "snack").trim().toLowerCase();
    if (!VALID_SLOTS.has(slot)) {
      throw new Error(`Invalid --slot "${slot}". Use breakfast, lunch, dinner, snack, pre-workout, or post-workout.`);
    }
    assertValidDate(flags.date);
    const timezone = resolveCliTimezone(flags.timezone, flags.date);
    const name = typeof flags.name === "string" ? flags.name.trim() : "";
    if (!name) {
      throw new Error("Usage: leanritual meal --slot <breakfast|lunch|dinner|snack> --name <text> --kcal <n> --protein <n> [--timezone IANA]");
    }
    if (flags.kcal === undefined) {
      throw new Error("Missing required flag --kcal <n> (expected 0..15000).");
    }
    const kcal = parseStrictNum(flags.kcal, "--kcal");
    if (kcal < 0 || kcal > 15000) {
      throw new Error("Invalid --kcal value (expected 0..15000).");
    }
    const proteinRaw = flags.protein !== undefined ? flags.protein : flags.proteinG;
    if (proteinRaw === undefined) {
      throw new Error("Missing required flag --protein <n> (expected 0..1000).");
    }
    const proteinG = parseStrictNum(proteinRaw, "--protein");
    if (proteinG < 0 || proteinG > 1000) {
      throw new Error("Invalid --protein value (expected 0..1000).");
    }
    const body = { slot, name, kcal, proteinG };
    if (flags.carbs !== undefined) {
      const carbsG = parseStrictNum(flags.carbs, "--carbs");
      if (carbsG < 0 || carbsG > 2000) throw new Error("Invalid --carbs value (expected 0..2000).");
      body.carbsG = carbsG;
    }
    if (flags.fat !== undefined) {
      const fatG = parseStrictNum(flags.fat, "--fat");
      if (fatG < 0 || fatG > 1000) throw new Error("Invalid --fat value (expected 0..1000).");
      body.fatG = fatG;
    }
    if (flags.date) body.date = String(flags.date).trim();
    if (timezone) body.timezone = timezone;
    const data = await apiRequest({ flags, cfgPath, baseUrl, method: "POST", apiPath: "/api/connector/v1/meals", body });
    printResult(data, flags.jsonOut, d =>
      `Meal logged (${d.date}${d.timezone ? `, ${d.timezone}` : ""}): ${d.meal.name} — ${d.meal.kcal} kcal, ${d.meal.proteinG}g protein · Day total: ${d.dailyTotals.kcal} kcal, ${d.dailyTotals.proteinG}g P\n${d.receiptUrl}`
    );
    return;
  }

  if (cmd === "today") {
    assertAllowedFlags("today", flags, ["unit", "date", "timezone", "session"]);
    assertValidUnit(flags.unit);
    assertValidDate(flags.date);
    const timezone = resolveCliTimezone(flags.timezone, flags.date);
    const data = await apiRequest({
      flags,
      cfgPath,
      baseUrl,
      method: "GET",
      apiPath: "/api/connector/v1/workout/today",
      query: {
        date: flags.date,
        timezone,
        unit: flags.unit ? String(flags.unit).trim().toLowerCase() : undefined,
        sessionKey: flags.session,
      },
    });
    printResult(data, flags.jsonOut, d => {
      const tzTag = d.timezone ? ` (${d.timezone})` : "";
      if (d.isRestDay) return `${d.date}${tzTag}: Rest day. ${d.note || ""}`;
      const lines = [`${d.date}${tzTag} · ${d.title} (${d.unit})`];
      for (const ex of d.exercises || []) {
        lines.push(`  - ${ex.name}: ${ex.sets}x${ex.repRange}${ex.targetLoadDisplay != null ? ` @ ${ex.targetLoadDisplay} ${d.unit}` : ""}`);
      }
      if (d.receiptUrl) lines.push(d.receiptUrl);
      return lines.join("\n");
    });
    return;
  }

  if (cmd === "log") {
    assertAllowedFlags("log", flags, ["unit", "date", "timezone", "note", "logPayloadJson"]);
    assertValidUnit(flags.unit);
    assertValidDate(flags.date);
    const explicitFlagTz = flags.timezone !== undefined ? validateTimezoneLocal(flags.timezone, "--timezone") : undefined;
    let body;
    if (typeof flags.logPayloadJson === "string") {
      try {
        body = JSON.parse(flags.logPayloadJson);
      } catch (err) {
        throw new Error(`Invalid --json payload: ${err.message}`);
      }
      validateLogPayload(body);
      if (explicitFlagTz) {
        body.timezone = explicitFlagTz;
      } else if (body.date === undefined && body.timezone === undefined && flags.date === undefined) {
        const detected = tryDetectLocalTimezone();
        if (detected) body.timezone = detected;
      }
      if (flags.date && body.date === undefined) body.date = String(flags.date).trim();
    } else {
      const exercise = positionals[1] ? String(positionals[1]).trim() : "";
      const setSpecs = positionals.slice(2);
      if (!exercise || !setSpecs.length) {
        throw new Error("Usage: leanritual log <exercise> <set_spec...> (e.g. leanritual log \"Bench Press\" 80x6 80x6)");
      }
      if (setSpecs.length > 30) {
        throw new Error("Invalid set count: maximum 30 sets per exercise.");
      }
      const timezone = explicitFlagTz || (flags.date === undefined ? tryDetectLocalTimezone() : undefined);
      body = {
        ...(flags.date ? { date: String(flags.date).trim() } : {}),
        ...(timezone ? { timezone } : {}),
        ...(flags.unit ? { unit: String(flags.unit).trim().toLowerCase() } : {}),
        exercises: [{
          name: exercise,
          sets: setSpecs.map(parseSetSpec),
          ...(flags.note ? { note: String(flags.note) } : {}),
        }],
      };
    }
    const data = await apiRequest({ flags, cfgPath, baseUrl, method: "POST", apiPath: "/api/connector/v1/workout/sets", body });
    printResult(data, flags.jsonOut, d => {
      const prTxt = d.prs?.length ? ` · PRs: ${d.prs.map(p => `${p.exercise} (${p.topSet})`).join(", ")}` : "";
      return `Workout logged (${d.date}${d.timezone ? `, ${d.timezone}` : ""}): ${d.exercisesLogged} ex, ${d.totalSets} sets, ${d.totalVolumeDisplay} ${d.unit} volume${prTxt}\n${d.receiptUrl}`;
    });
    return;
  }

  if (cmd === "progress") {
    assertAllowedFlags("progress", flags, ["unit", "days", "date", "end-date", "timezone"]);
    assertValidUnit(flags.unit);
    if (flags.date !== undefined) assertValidDate(flags.date);
    if (flags["end-date"] !== undefined) assertValidDate(flags["end-date"]);
    const endDate = flags["end-date"] || flags.date;
    const timezone = resolveCliTimezone(flags.timezone, endDate);
    if (flags.days !== undefined) {
      const days = parseStrictNum(flags.days, "--days");
      if (!Number.isInteger(days) || days < 7 || days > 90) throw new Error("Invalid --days value (expected integer 7..90).");
    }
    const data = await apiRequest({
      flags,
      cfgPath,
      baseUrl,
      method: "GET",
      apiPath: "/api/connector/v1/progress",
      query: {
        days: flags.days,
        endDate: endDate ? String(endDate).trim() : undefined,
        timezone,
        unit: flags.unit ? String(flags.unit).trim().toLowerCase() : undefined,
      },
    });
    printResult(data, flags.jsonOut, d =>
      `Progress (${d.startDate}..${d.endDate}${d.timezone ? `, ${d.timezone}` : ""}): 7d avg ${d.weight.avg7dDisplay ?? "n/a"} ${d.unit} · ${d.training.workoutDays} workouts · ${d.nutrition.completeMealDays} complete meal days\n${d.receiptUrl}`
    );
    return;
  }

  if (cmd === "feedback") {
    assertAllowedFlags("feedback", flags, ["kind", "page", "context"]);
    const rawMessage = positionals.slice(1).join(" ");
    if (!rawMessage) {
      throw new Error("Usage: leanritual feedback <message> [--kind bug|ux|feature|praise|error_report] [--page TEXT] [--context TEXT]");
    }
    if (flags.kind !== undefined) {
      if (typeof flags.kind !== "string" || flags.kind.length > FEEDBACK_META_LIMITS.kind) {
        throw new Error("Invalid --kind: must be at most 32 characters and one of bug, ux, feature, praise, or error_report.");
      }
      if (!isWellFormedUnicode(flags.kind) || FEEDBACK_ASCII_CONTROL_RE.test(flags.kind)) {
        throw new Error("Invalid --kind: disallowed characters. Use bug, ux, feature, praise, or error_report.");
      }
    }
    const kind = String(flags.kind ?? "feature").trim().toLowerCase();
    if (!VALID_FEEDBACK_KINDS.has(kind)) {
      throw new Error("Invalid --kind: must be one of bug, ux, feature, praise, or error_report.");
    }
    const message = validateFeedbackAntiFuzzLocal(rawMessage, {
      kind: flags.kind,
      page: flags.page,
      context: flags.context
    });
    const body = {
      kind,
      message,
      ...(flags.page ? { page: String(flags.page) } : {}),
      ...(flags.context ? { context: String(flags.context) } : {}),
    };
    const data = await apiRequest({ flags, cfgPath, baseUrl, method: "POST", apiPath: "/api/connector/v1/feedback", body });
    printResult(data, flags.jsonOut, d => `Feedback submitted (#${d.id}, surface=${d.surface}).`);
    return;
  }

  throw new Error(`Unknown command: ${cmd}. Run "leanritual --help" for usage.`);
}

main().catch(err => {
  console.error(err.message || String(err));
  process.exitCode = 1;
});
