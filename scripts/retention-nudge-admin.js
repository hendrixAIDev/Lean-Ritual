#!/usr/bin/env node
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createMailer } = require("../lib/mail");
const { loadEnvFile } = require("../lib/invite-requests");
const {
  DEFAULT_TRIAL_START,
  MIN_INACTIVE_DAYS,
  DEFAULT_INACTIVE_DAYS,
  MAX_INACTIVE_DAYS,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  parseTimestampMs,
  parseTrialStart,
  parseEmailList,
  getRetentionNudgeStatus,
  sendPendingRetentionNudges
} = require("../lib/retention-nudge");

const USAGE = [
  "Usage: node scripts/retention-nudge-admin.js",
  "  send-pending [--env-file <path>] [--data-dir <dir>] [--inactive-days N>=3] [--limit N] [--trial-start YYYY-MM-DD] [--exclude-email <email>] [--dry-run [--now <ISO>]] [--json]",
  "  | status [--env-file <path>] [--snapshot <dir> | --data-dir <dir>] [--inactive-days N>=3] [--trial-start YYYY-MM-DD] [--exclude-email <email>] [--now <ISO>] [--json]"
].join(" ");

const COMMANDS = new Set(["send-pending", "status"]);
const TERMINAL_UNSAFE_RE = /[\x00-\x1f\x7f-\x9f\u061C\u200E\u200F\u2028-\u202E\u2066-\u2069]/g;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const DEFAULT_STAGE_MAX_ATTEMPTS = 5;

function escapeTerminalText(value) {
  return String(value ?? "")
    .replace(/\r\n?/g, " ")
    .replace(TERMINAL_UNSAFE_RE, ch => {
      const code = ch.charCodeAt(0);
      return code < 0x100
        ? `\\x${code.toString(16).padStart(2, "0")}`
        : `\\u${code.toString(16).padStart(4, "0")}`;
    });
}

function parseArgs(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    return { help: true };
  }
  if (!argv[0] || !COMMANDS.has(argv[0])) {
    throw new Error(USAGE);
  }
  const command = argv[0];
  let envFile = null;
  let snapshotDir = null;
  let dataDir = null;
  let inactiveDays = DEFAULT_INACTIVE_DAYS;
  let limit = DEFAULT_LIMIT;
  let trialStart = null;
  let dryRun = false;
  let json = false;
  let nowMs = null;
  const excludeEmails = [];

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--dry-run") {
      if (command !== "send-pending") throw new Error(USAGE);
      dryRun = true;
    } else if (arg === "--env-file" || arg.startsWith("--env-file=")) {
      const raw = arg === "--env-file" ? argv[++i] : arg.slice("--env-file=".length);
      if (typeof raw !== "string" || !raw.trim()) {
        throw new Error("--env-file requires a file path");
      }
      envFile = raw;
    } else if (arg === "--snapshot" || arg.startsWith("--snapshot=")) {
      if (command !== "status") throw new Error("--snapshot is only supported with status");
      const raw = arg === "--snapshot" ? argv[++i] : arg.slice("--snapshot=".length);
      if (typeof raw !== "string" || !raw.trim()) {
        throw new Error("--snapshot requires a directory path");
      }
      snapshotDir = raw;
    } else if (arg === "--data-dir" || arg.startsWith("--data-dir=")) {
      const raw = arg === "--data-dir" ? argv[++i] : arg.slice("--data-dir=".length);
      if (typeof raw !== "string" || !raw.trim()) {
        throw new Error("--data-dir requires a directory path");
      }
      dataDir = raw;
    } else if (arg === "--inactive-days" || arg.startsWith("--inactive-days=")) {
      const raw = arg === "--inactive-days" ? argv[++i] : arg.slice("--inactive-days=".length);
      const n = Number(raw);
      if (!Number.isSafeInteger(n) || n < MIN_INACTIVE_DAYS || n > MAX_INACTIVE_DAYS) {
        throw new Error(`--inactive-days must be an integer between ${MIN_INACTIVE_DAYS} and ${MAX_INACTIVE_DAYS}`);
      }
      inactiveDays = n;
    } else if (arg === "--limit" || arg.startsWith("--limit=")) {
      if (command !== "send-pending") throw new Error(USAGE);
      const raw = arg === "--limit" ? argv[++i] : arg.slice("--limit=".length);
      const n = Number(raw);
      if (!Number.isSafeInteger(n) || n < 1 || n > MAX_LIMIT) {
        throw new Error(`--limit must be an integer between 1 and ${MAX_LIMIT}`);
      }
      limit = n;
    } else if (arg === "--trial-start" || arg.startsWith("--trial-start=")) {
      const raw = arg === "--trial-start" ? argv[++i] : arg.slice("--trial-start=".length);
      if (typeof raw !== "string" || !raw.trim()) {
        throw new Error("--trial-start requires a YYYY-MM-DD or ISO-8601 value");
      }
      parseTrialStart(raw);
      trialStart = raw.trim();
    } else if (arg === "--exclude-email" || arg.startsWith("--exclude-email=")) {
      const raw = arg === "--exclude-email" ? argv[++i] : arg.slice("--exclude-email=".length);
      if (typeof raw !== "string" || !raw.trim()) {
        throw new Error("--exclude-email requires a value");
      }
      const parsed = parseEmailList(raw);
      if (!parsed.length) {
        throw new Error(`Invalid --exclude-email value: ${raw}`);
      }
      excludeEmails.push(...parsed);
    } else if (arg === "--now" || arg.startsWith("--now=")) {
      const raw = arg === "--now" ? argv[++i] : arg.slice("--now=".length);
      const parsed = parseTimestampMs(raw);
      if (parsed === null) {
        throw new Error(`Invalid --now timestamp: ${raw}`);
      }
      nowMs = parsed;
    } else {
      throw new Error(USAGE);
    }
  }

  if (snapshotDir && dataDir) {
    throw new Error("--snapshot and --data-dir cannot be used together");
  }
  if (command === "send-pending" && !dryRun && nowMs !== null) {
    throw new Error("--now is only allowed with status or send-pending --dry-run");
  }

  return {
    help: false,
    command,
    envFile,
    snapshotDir,
    dataDir,
    inactiveDays,
    limit,
    trialStart,
    excludeEmails,
    dryRun,
    nowMs,
    json
  };
}

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function verifySnapshotManifestIfPresent(dirPath) {
  const manifestPath = path.join(dirPath, "manifest.json");
  if (!fs.existsSync(manifestPath)) return;
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (err) {
    throw new Error(`Invalid snapshot manifest.json: ${err.message}`);
  }
  const files = Array.isArray(manifest?.files) ? manifest.files : [];
  for (const dbName of ["bojin.db", "auth.sqlite"]) {
    const entry = files.find(f => f && f.name === dbName);
    if (!entry) continue;
    const full = path.join(dirPath, dbName);
    if (!fs.existsSync(full)) {
      throw new Error(`Snapshot missing manifest file: ${dbName}`);
    }
    const stat = fs.statSync(full);
    if (typeof entry.size === "number" && stat.size !== entry.size) {
      throw new Error(`Snapshot size mismatch for ${dbName}`);
    }
    if (typeof entry.sha256 === "string" && SHA256_HEX_RE.test(entry.sha256)) {
      if (sha256File(full) !== entry.sha256) {
        throw new Error(`Snapshot checksum mismatch for ${dbName}`);
      }
    }
  }
}

// Live mutating send-pending MUST open live auth.sqlite directly so concurrent commits
// (e.g. emailVerified=0 or user deletion mid-batch) remain immediately visible at claim time.
// Never fall back to a temp copy or immutable=1 URI on the live send path.
function openLiveAuthSqlite(authDbPath) {
  const db = new DatabaseSync(authDbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    return db;
  } catch (err) {
    try { db.close(); } catch {}
    throw err;
  }
}

function hashFileOptional(filePath) {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
}

function stageConsistentDbFiles(dbPaths, stageDir, { maxAttempts = DEFAULT_STAGE_MAX_ATTEMPTS, onAfterMainCopy = null } = {}) {
  const attempts = Number.isSafeInteger(maxAttempts) && maxAttempts >= 1 ? maxAttempts : DEFAULT_STAGE_MAX_ATTEMPTS;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const attemptDir = path.join(stageDir, `a${attempt}`);
    fs.mkdirSync(attemptDir, { mode: 0o700 });
    fs.chmodSync(attemptDir, 0o700);

    try {
      // 1. Snapshot pre-copy SHA-256 digests across all source DBs and optional WAL sidecars.
      const pre = dbPaths.map(dbPath => ({
        dbPath,
        walPath: `${dbPath}-wal`,
        preDbHash: sha256File(dbPath),
        preWalHash: hashFileOptional(`${dbPath}-wal`)
      }));

      // 2. Copy each source DB and optional WAL into the private attempt dir and digest copied bytes.
      const copied = [];
      for (const item of pre) {
        const baseName = path.basename(item.dbPath);
        const stagedDbPath = path.join(attemptDir, baseName);
        fs.copyFileSync(item.dbPath, stagedDbPath);
        fs.chmodSync(stagedDbPath, 0o600);
        const copiedDbHash = sha256File(stagedDbPath);

        if (typeof onAfterMainCopy === "function") {
          onAfterMainCopy({ attempt, dbPath: item.dbPath, stagedDbPath });
        }

        const stagedWalPath = `${stagedDbPath}-wal`;
        let copiedWalHash = null;
        try {
          fs.copyFileSync(item.walPath, stagedWalPath);
          fs.chmodSync(stagedWalPath, 0o600);
          copiedWalHash = sha256File(stagedWalPath);
        } catch (err) {
          if (!err || err.code !== "ENOENT") throw err;
          try { fs.rmSync(stagedWalPath, { force: true }); } catch {}
        }

        copied.push({
          ...item,
          stagedDbPath,
          copiedDbHash,
          copiedWalHash
        });
      }

      // 3. Re-hash all source DBs and optional WAL sidecars after copying to detect any concurrent checkpoint/write.
      const allConsistent = copied.every(item => {
        const postDbHash = sha256File(item.dbPath);
        const postWalHash = hashFileOptional(item.walPath);
        return (
          item.preDbHash === item.copiedDbHash &&
          item.copiedDbHash === postDbHash &&
          item.preWalHash === item.copiedWalHash &&
          item.copiedWalHash === postWalHash
        );
      });

      if (allConsistent) {
        return {
          attempt,
          stagedPaths: Object.fromEntries(copied.map(item => [item.dbPath, item.stagedDbPath]))
        };
      }
    } catch (err) {
      try { fs.rmSync(attemptDir, { recursive: true, force: true }); } catch {}
      throw err;
    }

    // Source changed mid-copy (e.g., concurrent WAL checkpoint or write): discard attempt and retry.
    try { fs.rmSync(attemptDir, { recursive: true, force: true }); } catch {}
  }

  throw new Error("Concurrent database modification detected while staging read-only snapshot; please retry");
}

// Strictly zero-write, generation-consistent reader for status and send-pending --dry-run ONLY.
// Stages <db> (and <db>-wal if present) into a private 0700 temp directory with pre/copied/post
// SHA-256 verification so concurrent WAL checkpoints or writes never produce a torn (main, WAL) pair
// and zero -wal, -shm, or .access files are ever created in the source directory.
function openStagedReadOnlySqlite(dbPath, tempDirs = [], options = {}) {
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "bojin-ro-"));
  let db = null;
  try {
    fs.chmodSync(stageDir, 0o700);
    const { stagedPaths } = stageConsistentDbFiles([dbPath], stageDir, options);
    db = new DatabaseSync(stagedPaths[dbPath], { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    if (Array.isArray(tempDirs)) tempDirs.push(stageDir);
    return db;
  } catch (err) {
    if (db) {
      try { db.close(); } catch {}
    }
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
    throw err;
  }
}

function openConsistentStagedReadOnlyPair({ authDbPath = null, bojinDbPath = null, tempDirs = [], maxAttempts = DEFAULT_STAGE_MAX_ATTEMPTS, onAfterMainCopy = null } = {}) {
  const existingPaths = [];
  if (bojinDbPath && fs.existsSync(bojinDbPath)) existingPaths.push(bojinDbPath);
  if (authDbPath && fs.existsSync(authDbPath)) existingPaths.push(authDbPath);
  if (existingPaths.length === 0) {
    return { bojinDb: null, authDb: null, attempt: 0 };
  }

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "bojin-ro-"));
  let bojinDb = null;
  let authDb = null;
  try {
    fs.chmodSync(stageDir, 0o700);
    const { attempt, stagedPaths } = stageConsistentDbFiles(existingPaths, stageDir, { maxAttempts, onAfterMainCopy });
    if (stagedPaths[bojinDbPath]) {
      bojinDb = new DatabaseSync(stagedPaths[bojinDbPath], { readOnly: true });
      bojinDb.exec("PRAGMA busy_timeout = 5000");
      bojinDb.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    }
    if (stagedPaths[authDbPath]) {
      authDb = new DatabaseSync(stagedPaths[authDbPath], { readOnly: true });
      authDb.exec("PRAGMA busy_timeout = 5000");
      authDb.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    }
    if (Array.isArray(tempDirs)) tempDirs.push(stageDir);
    return { bojinDb, authDb, attempt };
  } catch (err) {
    if (authDb) {
      try { authDb.close(); } catch {}
    }
    if (bojinDb) {
      try { bojinDb.close(); } catch {}
    }
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
    throw err;
  }
}

function formatStatusText(res) {
  const lc = res.ledgerCounts || { sent: 0, sending: 0, failed: 0, uncertain: 0 };
  const seg = res.eligibleBySegment || { never_logged: 0, lapsed: 0 };
  return [
    `Retention Nudge Status (trialStart=${escapeTerminalText(res.trialStart)}, inactiveDays=${res.inactiveDays}, refDate=${escapeTerminalText(res.refDate)})`,
    `Eligible now:        ${res.eligibleCount} (never_logged=${seg.never_logged}, lapsed=${seg.lapsed})${res.eligibleUserIds.length ? ` [${res.eligibleUserIds.map(escapeTerminalText).join(", ")}]` : ""}`,
    `Ledger counts:       sent=${lc.sent}, failed=${lc.failed}, sending=${lc.sending}, uncertain=${lc.uncertain}`,
    `Already nudged:      ${res.alreadyNudgedCount}`,
    `Skipped:             no_verified_email=${res.skippedNoVerifiedEmailCount}, too_new=${res.skippedTooNewCount}, recently_active=${res.skippedRecentlyActiveCount}`,
    `Excluded:            pre_trial=${res.excludedPreTrialCount}, owner_or_test=${res.excludedOwnerOrTestCount}, deleted=${res.excludedDeletedCount}, disabled=${res.excludedDisabledCount}`,
    `Uncertain/in-flight: ${res.uncertainCount}${res.uncertainUserIds.length ? ` [${res.uncertainUserIds.map(escapeTerminalText).join(", ")}]` : ""}`
  ].join("\n");
}

function formatSendText(res) {
  const lines = [
    `Retention Nudge ${res.dryRun ? "Dry-Run" : "Send"} (trialStart=${escapeTerminalText(res.trialStart)}, inactiveDays=${res.inactiveDays}, refDate=${escapeTerminalText(res.refDate)}, limit=${res.limit})`,
    `Eligible:            ${res.eligibleCount}`,
    res.dryRun
      ? `Would send:          ${res.wouldSendCount}${res.wouldSendUserIds.length ? ` [${res.wouldSendUserIds.map(escapeTerminalText).join(", ")}]` : ""}`
      : `Sent:                ${res.sentCount}${res.sentUserIds.length ? ` [${res.sentUserIds.map(escapeTerminalText).join(", ")}]` : ""}`,
    `Already nudged:      ${res.alreadyNudgedCount}`,
    `Skipped:             no_verified_email=${res.skippedNoVerifiedEmailCount}, too_new=${res.skippedTooNewCount}, recently_active=${res.skippedRecentlyActiveCount}${res.skippedBecameIneligibleCount ? `, became_ineligible=${res.skippedBecameIneligibleCount}` : ""}`,
    `Excluded:            pre_trial=${res.excludedPreTrialCount}, owner_or_test=${res.excludedOwnerOrTestCount}, deleted=${res.excludedDeletedCount}, disabled=${res.excludedDisabledCount}`,
    `Failed:              ${res.failedCount}${res.failedUserIds.length ? ` [${res.failedUserIds.map(f => `${escapeTerminalText(f.userId)}:${escapeTerminalText(f.code)}`).join(", ")}]` : ""}`,
    `Uncertain/in-flight: ${res.uncertainCount}${res.uncertainUserIds.length ? ` [${res.uncertainUserIds.map(escapeTerminalText).join(", ")}]` : ""}`
  ];
  return lines.join("\n");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return;
  }

  const env = opts.envFile ? loadEnvFile(opts.envFile, process.env) : process.env;
  const trialStart = opts.trialStart || (env.TRIAL_START && env.TRIAL_START.trim()) || DEFAULT_TRIAL_START;
  const targetDir = path.resolve(
    opts.snapshotDir || opts.dataDir || env.DATA_DIR || path.join(__dirname, "..", "data")
  );
  const bojinDbPath = path.join(targetDir, "bojin.db");
  const authDbPath = path.join(targetDir, "auth.sqlite");
  const isMutating = opts.command === "send-pending" && !opts.dryRun;
  const nowFn = (!isMutating && opts.nowMs !== null) ? () => opts.nowMs : Date.now;

  if (opts.snapshotDir) {
    if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
      throw new Error(`Snapshot directory not found: ${targetDir}`);
    }
    verifySnapshotManifestIfPresent(targetDir);
  }

  if (!fs.existsSync(authDbPath) && !fs.existsSync(bojinDbPath)) {
    const empty = opts.command === "status"
      ? getRetentionNudgeStatus({
          bojinDb: null,
          authDb: null,
          env,
          excludeEmails: opts.excludeEmails,
          inactiveDays: opts.inactiveDays,
          trialStart,
          nowMs: nowFn()
        })
      : await sendPendingRetentionNudges({
          bojinDb: null,
          authDb: null,
          env,
          excludeEmails: opts.excludeEmails,
          inactiveDays: opts.inactiveDays,
          trialStart,
          limit: opts.limit,
          dryRun: true,
          now: nowFn
        });
    const out = opts.command === "send-pending" ? { ...empty, dryRun: opts.dryRun } : empty;
    console.log(opts.json ? JSON.stringify(out, null, 2) : (opts.command === "status" ? formatStatusText(out) : formatSendText(out)));
    return;
  }

  let releaseDataAccess = null;
  if (isMutating) {
    // Only live mutating send-pending coordinates via .access lease in DATA_DIR.
    fs.mkdirSync(targetDir, { recursive: true });
    releaseDataAccess = require("../lib/data-access").shared(targetDir);
    process.once("exit", releaseDataAccess);
  }

  const tempDirs = [];
  let bojinDb = null;
  let authDb = null;
  try {
    if (isMutating) {
      // Open live auth.sqlite directly first (fail closed if unreadable as a live WAL reader).
      if (fs.existsSync(authDbPath)) {
        authDb = openLiveAuthSqlite(authDbPath);
      }
      bojinDb = new DatabaseSync(bojinDbPath);
      bojinDb.exec("PRAGMA busy_timeout = 5000");
    } else {
      // Strictly zero-write, generation-consistent staged read-only path for status and send-pending --dry-run.
      const staged = openConsistentStagedReadOnlyPair({ authDbPath, bojinDbPath, tempDirs });
      bojinDb = staged.bojinDb;
      authDb = staged.authDb;
    }

    if (opts.command === "status") {
      const result = getRetentionNudgeStatus({
        bojinDb,
        authDb,
        env,
        excludeEmails: opts.excludeEmails,
        inactiveDays: opts.inactiveDays,
        trialStart,
        nowMs: nowFn()
      });
      console.log(opts.json ? JSON.stringify(result, null, 2) : formatStatusText(result));
      return;
    }

    const baseURL = typeof env.AUTH_BASE_URL === "string" ? env.AUTH_BASE_URL.trim() : "";
    const result = await sendPendingRetentionNudges({
      bojinDb,
      authDb,
      env,
      baseURL,
      excludeEmails: opts.excludeEmails,
      inactiveDays: opts.inactiveDays,
      trialStart,
      limit: opts.limit,
      dryRun: opts.dryRun,
      now: nowFn,
      createMailerFn: () => createMailer(env, {
        dataDir: targetDir,
        baseURL,
        log: msg => console.error(msg),
        warn: msg => console.error(msg)
      })
    });
    console.log(opts.json ? JSON.stringify(result, null, 2) : formatSendText(result));
    if (!result.ok) {
      process.exitCode = 1;
    }
  } finally {
    if (authDb) authDb.close();
    if (bojinDb) bojinDb.close();
    if (releaseDataAccess) releaseDataAccess();
    for (const d of tempDirs) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
    }
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  parseArgs,
  formatStatusText,
  formatSendText,
  openLiveAuthSqlite,
  openStagedReadOnlySqlite,
  openConsistentStagedReadOnlyPair
};
