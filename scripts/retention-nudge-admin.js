#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createMailer } = require("../lib/mail");
const { loadEnvFile } = require("../lib/invite-requests");
const {
  DEFAULT_TRIAL_START,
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
  "  send-pending [--env-file <path>] [--inactive-days N] [--limit N] [--trial-start YYYY-MM-DD] [--exclude-email <email>] [--dry-run] [--now <ISO>] [--json]",
  "  | status [--env-file <path>] [--inactive-days N] [--trial-start YYYY-MM-DD] [--exclude-email <email>] [--now <ISO>] [--json]"
].join(" ");

const COMMANDS = new Set(["send-pending", "status"]);
const TERMINAL_UNSAFE_RE = /[\x00-\x1f\x7f-\x9f\u061C\u200E\u200F\u2028-\u202E\u2066-\u2069]/g;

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
    } else if (arg === "--inactive-days" || arg.startsWith("--inactive-days=")) {
      const raw = arg === "--inactive-days" ? argv[++i] : arg.slice("--inactive-days=".length);
      const n = Number(raw);
      if (!Number.isSafeInteger(n) || n < 1 || n > MAX_INACTIVE_DAYS) {
        throw new Error(`--inactive-days must be an integer between 1 and ${MAX_INACTIVE_DAYS}`);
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

  return {
    help: false,
    command,
    envFile,
    inactiveDays,
    limit,
    trialStart,
    excludeEmails,
    dryRun,
    nowMs,
    json
  };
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
    `Skipped:             no_verified_email=${res.skippedNoVerifiedEmailCount}, too_new=${res.skippedTooNewCount}, recently_active=${res.skippedRecentlyActiveCount}`,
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
  const dataDir = path.resolve(env.DATA_DIR || path.join(__dirname, "..", "data"));
  const bojinDbPath = path.join(dataDir, "bojin.db");
  const authDbPath = path.join(dataDir, "auth.sqlite");
  const nowFn = opts.nowMs !== null ? () => opts.nowMs : Date.now;

  const isMutating = opts.command === "send-pending" && !opts.dryRun;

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

  fs.mkdirSync(dataDir, { recursive: true });
  const releaseDataAccess = require("../lib/data-access").shared(dataDir);
  process.once("exit", releaseDataAccess);

  let bojinDb = null;
  let authDb = null;
  try {
    if (fs.existsSync(bojinDbPath)) {
      bojinDb = new DatabaseSync(bojinDbPath, { readOnly: !isMutating });
      bojinDb.exec("PRAGMA busy_timeout = 5000");
    } else if (isMutating) {
      bojinDb = new DatabaseSync(bojinDbPath);
      bojinDb.exec("PRAGMA busy_timeout = 5000");
    }
    if (fs.existsSync(authDbPath)) {
      authDb = new DatabaseSync(authDbPath, { readOnly: true });
      authDb.exec("PRAGMA busy_timeout = 5000");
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
        dataDir,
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
    releaseDataAccess();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, formatStatusText, formatSendText };
