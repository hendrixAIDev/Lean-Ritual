"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const addressparser = require("nodemailer/lib/addressparser");

const DEFAULT_REPLY_TO = "hendrix.ai.dev@gmail.com";
const DEFAULT_DOMAIN = "leanritual.app";
const DEFAULT_ORIGIN = `https://${DEFAULT_DOMAIN}`;
const OPERATOR_ZH = "杰瑞智能技术服务部";
const OPERATOR_EN = "Jierui Intelligent Technology Service Department";

const LOCALHOST_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const LOCAL_PART_RE = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const SAFE_DISPLAY_ATOM_RE = /^[A-Za-z0-9 ._-]+$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const INVITE_NAME_CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u061C\u200E\u200F\u2028-\u202E\u2066-\u2069]+/g;
const MAX_INVITE_NAME_LEN = 60;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const GENERATED_MESSAGE_ID_RE = /^<[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*>$/i;
const SAFE_ERROR_CODE_RE = /^[A-Z0-9_]{1,32}$/;

function normalizeMailLang(lang) {
  return typeof lang === "string" && lang.trim().toLowerCase() === "en" ? "en" : "zh";
}

function sanitizeInviteName(raw) {
  if (typeof raw !== "string") return "";
  const cleaned = raw
    .replace(/[\r\n\t\v\f]+/g, " ")
    .replace(INVITE_NAME_CONTROL_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  return Array.from(cleaned).slice(0, MAX_INVITE_NAME_LEN).join("").trim();
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizeHostname(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 253 || /[\s\x00-\x1f\x7f/?#\\:@]/.test(trimmed)) return null;
  try {
    const host = new URL(`http://${trimmed}`).hostname.toLowerCase();
    return host.length <= 253 && DOMAIN_RE.test(host) ? host : null;
  } catch {
    return null;
  }
}

function validateAddrSpec(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 254 || CONTROL_CHAR_RE.test(trimmed) || /\s/.test(trimmed)) return null;
  const parts = trimmed.split("@");
  if (parts.length !== 2) return null;
  const [local, rawDomain] = parts;
  if (!local || local.length > 64 || !LOCAL_PART_RE.test(local)) return null;
  const host = normalizeHostname(rawDomain);
  if (!host || !host.includes(".") || IPV4_RE.test(host)) return null;
  return `${local}@${host}`;
}

function parseDisplayName(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let unquoted = trimmed;
  if (trimmed.startsWith('"') || trimmed.endsWith('"')) {
    if (trimmed.length < 2 || !trimmed.startsWith('"') || !trimmed.endsWith('"')) return null;
    const inner = trimmed.slice(1, -1);
    let out = "";
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (ch === "\\") {
        if (i + 1 >= inner.length) return null;
        out += inner[++i];
      } else if (ch === '"') {
        return null;
      } else {
        out += ch;
      }
    }
    unquoted = out.trim();
  } else {
    // Reject unquoted RFC 5322 specials, comments, multiple addresses, and group syntax.
    if (/[,;<>()@"\\:]/.test(trimmed)) return null;
  }
  if (!unquoted || unquoted.length > 100 || CONTROL_CHAR_RE.test(unquoted) || /[<>@]/.test(unquoted)) return null;
  return unquoted;
}

function serializeMailbox(name, address) {
  if (!name) return address;
  if (SAFE_DISPLAY_ATOM_RE.test(name)) return `${name} <${address}>`;
  const escaped = name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}" <${address}>`;
}

function parseSingleMailbox(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 320 || CONTROL_CHAR_RE.test(trimmed)) return null;

  if (!trimmed.includes("<") && !trimmed.includes(">")) {
    const address = validateAddrSpec(trimmed);
    if (!address) return null;
    return { name: "", address, header: address };
  }

  const angleMatch = trimmed.match(/^(.*?)\s*<([^<>]+)>$/);
  if (!angleMatch) return null;
  const [, rawName, rawAddr] = angleMatch;
  const address = validateAddrSpec(rawAddr);
  if (!address) return null;
  const name = parseDisplayName(rawName);
  if (name === null) return null;
  return { name, address, header: serializeMailbox(name, address) };
}

function extractRecipientAddress(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
  const parsed = addressparser(trimmed);
  if (!Array.isArray(parsed) || parsed.length !== 1 || parsed[0]?.group) return null;
  const addr = typeof parsed[0]?.address === "string" ? parsed[0].address.trim() : "";
  const at = addr.lastIndexOf("@");
  if (at <= 0 || at === addr.length - 1) return null;
  const host = normalizeHostname(addr.slice(at + 1));
  if (!host) return null;
  return `${addr.slice(0, at)}@${host}`;
}

function extractDomain(address) {
  const addr = extractRecipientAddress(address);
  if (!addr) return "unknown";
  return addr.slice(addr.lastIndexOf("@") + 1);
}

function resolveReplyTo(env = {}, { warn = console.warn } = {}) {
  const raw = env?.MAIL_REPLY_TO;
  if (raw === undefined || raw === null) return DEFAULT_REPLY_TO;
  if (typeof raw === "string" && !raw.trim()) return DEFAULT_REPLY_TO;
  const parsed = parseSingleMailbox(raw);
  if (!parsed) {
    warn("mail: invalid MAIL_REPLY_TO; falling back to default Reply-To");
    return DEFAULT_REPLY_TO;
  }
  return parsed.header;
}

function resolveAllowedOrigin(baseURL, mode) {
  if (mode === "file") {
    let parsed;
    try {
      parsed = new URL(baseURL);
    } catch {
      throw new Error("Invalid baseURL");
    }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
      throw new Error("Invalid baseURL");
    }
    if (!LOCALHOST_HOSTS.has(parsed.hostname)) {
      throw new Error("File mail is only available for localhost development");
    }
    return parsed.origin;
  }

  if (baseURL === undefined || baseURL === null || (typeof baseURL === "string" && !baseURL.trim())) {
    return DEFAULT_ORIGIN;
  }
  let parsed;
  try {
    parsed = new URL(baseURL);
  } catch {
    throw new Error("Invalid baseURL");
  }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new Error("Invalid baseURL");
  }
  if (parsed.protocol !== "https:" && !LOCALHOST_HOSTS.has(parsed.hostname)) {
    throw new Error("Public mail links require an HTTPS origin");
  }
  return parsed.origin;
}

function validateActionUrl(url, allowedOrigin) {
  if (typeof url !== "string") {
    throw Object.assign(new Error("Invalid email action URL"), { code: "INVALID_ACTION_URL" });
  }
  const trimmed = url.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || /\s/.test(trimmed)) {
    throw Object.assign(new Error("Invalid email action URL"), { code: "INVALID_ACTION_URL" });
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw Object.assign(new Error("Invalid email action URL"), { code: "INVALID_ACTION_URL" });
  }
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) {
    throw Object.assign(new Error("Invalid email action URL"), { code: "INVALID_ACTION_URL" });
  }

  if (allowedOrigin !== undefined && allowedOrigin !== null) {
    let expected;
    try {
      expected = new URL(allowedOrigin);
    } catch {
      throw Object.assign(new Error("Invalid email action URL"), { code: "INVALID_ACTION_URL" });
    }
    if (expected.protocol !== "https:" && !LOCALHOST_HOSTS.has(expected.hostname)) {
      throw Object.assign(new Error("Invalid email action URL"), { code: "INVALID_ACTION_URL" });
    }
    if (parsed.origin !== expected.origin) {
      throw Object.assign(new Error("Invalid email action URL"), { code: "INVALID_ACTION_URL" });
    }
    return parsed.href;
  }

  if (LOCALHOST_HOSTS.has(parsed.hostname)) {
    return parsed.href;
  }
  if (parsed.origin !== DEFAULT_ORIGIN) {
    throw Object.assign(new Error("Invalid email action URL"), { code: "INVALID_ACTION_URL" });
  }
  return parsed.href;
}

function resolveMessageIdDomain(from, baseURL) {
  const fromDomain = extractDomain(from);
  if (fromDomain !== "unknown" && fromDomain !== "localhost") return fromDomain;
  if (typeof baseURL === "string" && baseURL.trim()) {
    try {
      const host = normalizeHostname(new URL(baseURL).hostname);
      if (host && host !== "localhost" && !IPV4_RE.test(host)) return host;
    } catch {}
  }
  return DEFAULT_DOMAIN;
}

function generateMessageId(domain) {
  const safeDomain = normalizeHostname(domain) || DEFAULT_DOMAIN;
  return `<${crypto.randomUUID()}@${safeDomain}>`;
}

function extractSmtpResponseCode(value) {
  if (typeof value?.responseCode === "number" && Number.isInteger(value.responseCode) && value.responseCode >= 100 && value.responseCode <= 599) {
    return String(value.responseCode);
  }
  if (typeof value?.response === "string") {
    const m = value.response.match(/^\s*(\d{3})\b/);
    if (m) return m[1];
  }
  return "none";
}

function normalizeErrorCode(code) {
  return typeof code === "string" && SAFE_ERROR_CODE_RE.test(code) ? code : "MAIL_SEND_FAILED";
}

function sanitizeMessageId(rawId) {
  if (typeof rawId !== "string") return "none";
  const trimmed = rawId.trim();
  if (!trimmed) return "none";
  return GENERATED_MESSAGE_ID_RE.test(trimmed) ? trimmed : "redacted";
}

function normalizeMailKind(kind) {
  if (kind === "verify" || kind === "reset" || kind === "invite" || kind === "retention_nudge") return kind;
  return "unknown";
}

function formatMailLog({ status, kind, to, messageId, responseCode, errorCode }) {
  const parts = [
    "mail",
    `status=${status === "error" ? "error" : "sent"}`,
    `type=${normalizeMailKind(kind)}`,
    `recipient_domain=${extractDomain(to)}`,
    `message_id=${sanitizeMessageId(messageId)}`,
    `smtp_code=${typeof responseCode === "string" && /^\d{3}$/.test(responseCode) ? responseCode : "none"}`,
  ];
  if (status === "error") {
    parts.push(`error_code=${normalizeErrorCode(errorCode)}`);
  }
  return parts.join(" ");
}

function createSanitizedSendError(errorCode, smtpCode) {
  const safeCode = normalizeErrorCode(errorCode);
  const hasSmtp = typeof smtpCode === "string" && /^\d{3}$/.test(smtpCode);
  const err = new Error(
    hasSmtp
      ? `Mail delivery failed (${safeCode}, smtp=${smtpCode})`
      : `Mail delivery failed (${safeCode})`
  );
  err.code = safeCode;
  if (hasSmtp) err.responseCode = Number(smtpCode);
  return err;
}

function buildHtmlEmail({
  htmlLang,
  title,
  brandHeader,
  heading,
  intro,
  buttonLabel,
  fallbackLabel,
  url,
  bodyParagraphs,
  reason,
  signoffLines,
  footerBrand,
  footerOperator,
  contactLabel,
  contactEmail
}) {
  const safeUrl = escapeHtml(url);
  const safeContact = escapeHtml(contactEmail);
  const extraBodyBlocks = Array.isArray(bodyParagraphs) && bodyParagraphs.length > 0
    ? bodyParagraphs.map(p => `<p style="margin:0 0 16px;font-size:15px;line-height:1.65;color:#1F1D1A;">${escapeHtml(p)}</p>`)
    : [];
  const signoffBlock = Array.isArray(signoffLines) && signoffLines.length > 0
    ? [
        `<p style="margin:16px 0 0;font-size:15px;line-height:1.65;color:#1F1D1A;">${signoffLines.map(line => escapeHtml(line)).join("<br>")}</p>`,
      ]
    : [];
  return [
    "<!doctype html>",
    `<html lang="${htmlLang}">`,
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    "</head>",
    '<body style="margin:0;padding:0;background-color:#F4F1EA;color:#1F1D1A;font-family:-apple-system,BlinkMacSystemFont,\'PingFang SC\',\'Hiragino Sans GB\',\'Microsoft YaHei\',\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;">',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#F4F1EA;width:100%;">',
    '<tr><td align="center" style="padding:32px 16px;">',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;width:100%;background-color:#FFFDF8;border:1px solid #DDD6C8;border-radius:10px;text-align:left;">',
    `<tr><td align="left" style="padding:24px 28px 16px;border-bottom:1px solid #DDD6C8;font-size:16px;font-weight:700;color:#1F1D1A;letter-spacing:0.01em;text-align:left;">${escapeHtml(brandHeader)}</td></tr>`,
    '<tr><td align="left" style="padding:24px 28px;text-align:left;">',
    `<h1 style="margin:0 0 12px;font-size:20px;line-height:1.35;font-weight:700;color:#1F1D1A;">${escapeHtml(heading)}</h1>`,
    `<p style="margin:0 0 20px;font-size:15px;line-height:1.65;color:#1F1D1A;">${escapeHtml(intro)}</p>`,
    '<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 22px;">',
    `<tr><td align="center" bgcolor="#B5462F" style="background-color:#B5462F;border-radius:8px;"><a href="${safeUrl}" style="display:inline-block;padding:12px 24px;font-size:15px;font-weight:700;line-height:1.2;color:#FFFFFF;text-decoration:none;border-radius:8px;">${escapeHtml(buttonLabel)}</a></td></tr>`,
    "</table>",
    `<p style="margin:0 0 8px;font-size:13px;line-height:1.55;color:#6B655C;">${escapeHtml(fallbackLabel)}</p>`,
    `<p style="margin:0 0 20px;padding:10px 12px;background-color:#F4F1EA;border:1px solid #DDD6C8;border-radius:6px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:1.5;color:#1F1D1A;word-break:break-all;overflow-wrap:anywhere;">${safeUrl}</p>`,
    ...extraBodyBlocks,
    `<p style="margin:0;font-size:13px;line-height:1.6;color:#6B655C;">${escapeHtml(reason)}</p>`,
    ...signoffBlock,
    "</td></tr>",
    '<tr><td align="left" style="padding:16px 28px 22px;border-top:1px solid #DDD6C8;font-size:12px;line-height:1.6;color:#6B655C;text-align:left;">',
    `<p style="margin:0 0 4px;">${escapeHtml(footerBrand)}</p>`,
    `<p style="margin:0;">${escapeHtml(footerOperator)} · ${escapeHtml(contactLabel)}<a href="mailto:${safeContact}" style="color:#6B655C;text-decoration:underline;">${safeContact}</a></p>`,
    "</td></tr>",
    "</table>",
    "</td></tr>",
    "</table>",
    "</body>",
    "</html>",
  ].join("\n");
}

function normalizeExpiresInDays(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 90) return 7;
  return n;
}

function renderEmail({ kind, url, lang, name, segment, replyTo, allowedOrigin, expiresInDays = 7 } = {}) {
  const resolved = normalizeMailLang(lang);
  const validatedUrl = validateActionUrl(url, allowedOrigin);
  const contactEmail = parseSingleMailbox(replyTo)?.address || DEFAULT_REPLY_TO;

  if (kind === "retention_nudge") {
    const safeName = sanitizeInviteName(name);
    const seg = segment === "lapsed" ? "lapsed" : "never_logged";
    if (resolved === "en") {
      const subject = "Quick check-in from Lean Ritual — no backfill needed, jump back in anytime";
      const greeting = safeName ? `Hi ${safeName},` : "Hi there,";
      const intro = seg === "lapsed"
        ? "I'm Jay from Lean Ritual. I noticed you logged a bit earlier and haven't had a chance to log for a few days — zero pressure, and there's never any need to backfill missed days. Just jump back in whenever you're ready."
        : "I'm Jay from Lean Ritual. I noticed you signed up a few days ago and haven't logged your first entry yet — zero pressure, and there's never any need to backfill missed days. Just start fresh today whenever you're ready.";
      const featureNote = "Next time you open Today, the top spotlight lets you confirm your weight in 1 tap, or snap a quick meal photo / type a one-line note for an AI calorie & protein estimate.";
      const feedbackNote = "If anything felt confusing, buggy, or got in your way, just hit Reply on this email or tap Me -> Feedback in the app — I read every message.";
      const reason = "This is a one-time gentle check-in for beta testers — we won't send repeat reminder emails.";
      const closing = "Happy training!";
      const signoff = "Jay · Lean Ritual";
      const text = [
        greeting,
        "",
        intro,
        "",
        validatedUrl,
        "",
        featureNote,
        "",
        feedbackNote,
        "",
        reason,
        "",
        closing,
        signoff,
        "",
        "--",
        `Lean Ritual · ${DEFAULT_DOMAIN}`,
        `Operated by ${OPERATOR_EN}`,
        `Contact: ${contactEmail}`,
      ].join("\n");

      const html = buildHtmlEmail({
        htmlLang: "en",
        title: subject,
        brandHeader: "Lean Ritual",
        heading: greeting,
        intro,
        buttonLabel: "Open Lean Ritual & start today",
        fallbackLabel: "If the button does not work, copy and paste this link into your browser:",
        url: validatedUrl,
        bodyParagraphs: [featureNote, feedbackNote],
        reason,
        signoffLines: [closing, signoff],
        footerBrand: `Lean Ritual · ${DEFAULT_DOMAIN}`,
        footerOperator: `Operated by ${OPERATOR_EN}`,
        contactLabel: "Contact: ",
        contactEmail,
      });

      return { lang: "en", subject, text, html };
    }

    const subject = "薄肌日课小问候：不用补账，随时从今天重新开始";
    const greeting = safeName ? `你好 ${safeName}，` : "你好！";
    const intro = seg === "lapsed"
      ? "我是薄肌日课的 Jay。看你前几天已经记录过，最近几天忙起来没顾上——完全没压力，也完全不用补前几天的账，随时从今天重新开始就行。"
      : "我是薄肌日课的 Jay。看你前几天刚建好账号，一直还没来得及记下第一笔——完全没压力，也完全不用补前几天的账，随时从今天开始就行。";
    const featureNote = "打开「今天」顶部卡片，1 秒就能一键确认体重打卡；饮食也不用查热量表，拍张餐盘照或写一句话，AI 会自动估算热量和蛋白质。";
    const feedbackNote = "如果哪里用着不顺手、遇到 Bug，或有什么卡住的地方，直接回复这封邮件告诉我，或者在 App 里点「我的 → 意见反馈」，每条我都会认真看。";
    const reason = "这是一封面向内测用户的一次性轻提醒邮件（仅发送一次），之后不会重复打扰。";
    const closing = "祝训练顺利！";
    const signoff = "Jay · 薄肌日课";
    const text = [
      greeting,
      "",
      intro,
      "",
      validatedUrl,
      "",
      featureNote,
      "",
      feedbackNote,
      "",
      reason,
      "",
      closing,
      signoff,
      "",
      "--",
      `Lean Ritual（薄肌日课）· ${DEFAULT_DOMAIN}`,
      `运营者：${OPERATOR_ZH}`,
      `联系邮箱：${contactEmail}`,
    ].join("\n");

    const html = buildHtmlEmail({
      htmlLang: "zh-CN",
      title: subject,
      brandHeader: "Lean Ritual · 薄肌日课",
      heading: greeting,
      intro,
      buttonLabel: "打开薄肌日课，从今天开始",
      fallbackLabel: "如果按钮无法打开，请将以下链接复制到浏览器地址栏打开：",
      url: validatedUrl,
      bodyParagraphs: [featureNote, feedbackNote],
      reason,
      signoffLines: [closing, signoff],
      footerBrand: `Lean Ritual（薄肌日课）· ${DEFAULT_DOMAIN}`,
      footerOperator: `运营者：${OPERATOR_ZH}`,
      contactLabel: "联系邮箱：",
      contactEmail,
    });

    return { lang: "zh", subject, text, html };
  }

  if (kind === "invite") {
    const days = normalizeExpiresInDays(expiresInDays);
    const safeName = sanitizeInviteName(name);
    if (resolved === "en") {
      const subject = "Your Lean Ritual beta invite";
      const greeting = safeName ? `Hi ${safeName},` : "Hi,";
      const intro = `Thanks for requesting an invite to the Lean Ritual beta! Here's your personal invite link (valid for ${days} ${days === 1 ? "day" : "days"}, single use):`;
      const bodyNote = "Open it to sign up. If anything breaks or you'd like a feature, send feedback right in the app; we read every message.";
      const medicalNote = "Plans and AI suggestions are for reference only, not medical advice. If you have an injury or a medical condition, check with your doctor first.";
      const closing = "Happy training!";
      const signoff = "Jay · Lean Ritual";
      const text = [
        greeting,
        intro,
        validatedUrl,
        bodyNote,
        medicalNote,
        closing,
        signoff,
      ].join("\n");

      const html = buildHtmlEmail({
        htmlLang: "en",
        title: subject,
        brandHeader: "Lean Ritual",
        heading: greeting,
        intro,
        buttonLabel: "Accept invite & sign up",
        fallbackLabel: "If the button does not work, copy and paste this link into your browser:",
        url: validatedUrl,
        bodyParagraphs: [bodyNote],
        reason: medicalNote,
        signoffLines: [closing, signoff],
        footerBrand: `Lean Ritual · ${DEFAULT_DOMAIN}`,
        footerOperator: `Operated by ${OPERATOR_EN}`,
        contactLabel: "Contact: ",
        contactEmail,
      });

      return { lang: "en", subject, text, html };
    }

    const subject = "你的薄肌日课内测邀请";
    const greeting = safeName ? `你好 ${safeName}，` : "你好，";
    const intro = `感谢申请薄肌日课内测！这是你的专属邀请链接（${days} 天内有效，只能使用一次）：`;
    const bodyNote = "打开链接即可注册。用的时候遇到问题或有想要的功能，App 里可以直接反馈，每条我们都会看。";
    const medicalNote = "温馨提示：计划和 AI 建议仅供参考，不是医疗建议；有伤病或慢性病请先咨询医生。";
    const closing = "祝训练顺利！";
    const signoff = "Jay · 薄肌日课";
    const text = [
      greeting,
      intro,
      validatedUrl,
      bodyNote,
      medicalNote,
      closing,
      signoff,
    ].join("\n");

    const html = buildHtmlEmail({
      htmlLang: "zh-CN",
      title: subject,
      brandHeader: "Lean Ritual · 薄肌日课",
      heading: greeting,
      intro,
      buttonLabel: "打开专属邀请链接",
      fallbackLabel: "如果按钮无法打开，请将以下链接复制到浏览器地址栏打开：",
      url: validatedUrl,
      bodyParagraphs: [bodyNote],
      reason: medicalNote,
      signoffLines: [closing, signoff],
      footerBrand: `Lean Ritual（薄肌日课）· ${DEFAULT_DOMAIN}`,
      footerOperator: `运营者：${OPERATOR_ZH}`,
      contactLabel: "联系邮箱：",
      contactEmail,
    });

    return { lang: "zh", subject, text, html };
  }

  const reset = kind === "reset";

  if (resolved === "en") {
    const subject = reset ? "Lean Ritual · Reset your password" : "Lean Ritual · Verify your email";
    const text = [
      `${reset ? "Click the link below to reset your password" : "Click the link below to verify your email address"}:`,
      "",
      validatedUrl,
      "",
      reset
        ? "This link expires in 1 hour. Resetting your password will sign out existing sessions."
        : "This link expires in 1 hour. Once verified, you can sign in to Lean Ritual.",
      "",
      reset
        ? "You received this email because a password reset was requested for the Lean Ritual account associated with this address. If you did not request this, you can safely ignore this email and your password will remain unchanged. Do not forward this link."
        : "You received this email because this address was used to sign up for Lean Ritual or to request a verification email. If you did not request this, you can safely ignore this email and do not forward this link.",
      "",
      "--",
      `Lean Ritual · ${DEFAULT_DOMAIN}`,
      `Operated by ${OPERATOR_EN}`,
      `Contact: ${contactEmail}`,
    ].join("\n");

    const html = buildHtmlEmail({
      htmlLang: "en",
      title: subject,
      brandHeader: "Lean Ritual",
      heading: reset ? "Reset your password" : "Verify your email address",
      intro: reset
        ? "Click the button below to set a new password for your Lean Ritual account. This link expires in 1 hour, and resetting your password will sign out existing sessions."
        : "Click the button below to verify your email address and sign in to Lean Ritual. This link expires in 1 hour.",
      buttonLabel: reset ? "Reset password" : "Verify email",
      fallbackLabel: "If the button does not work, copy and paste this link into your browser:",
      url: validatedUrl,
      reason: reset
        ? "You received this email because a password reset was requested for the Lean Ritual account associated with this address. If you did not request this, you can safely ignore this email and your password will remain unchanged. Do not forward this link."
        : "You received this email because this address was used to sign up for Lean Ritual or to request a verification email. If you did not request this, you can safely ignore this email and do not forward this link.",
      footerBrand: `Lean Ritual · ${DEFAULT_DOMAIN}`,
      footerOperator: `Operated by ${OPERATOR_EN}`,
      contactLabel: "Contact: ",
      contactEmail,
    });

    return { lang: "en", subject, text, html };
  }

  const subject = reset ? "Lean Ritual · 重置密码" : "Lean Ritual · 验证邮箱";
  const text = [
    `${reset ? "请点击链接重置密码" : "请点击链接验证邮箱"}：`,
    "",
    validatedUrl,
    "",
    reset
      ? "此链接 1 小时内有效。重置密码后，其他设备的登录会话将被退出。"
      : "此链接 1 小时内有效。验证完成后即可登录 Lean Ritual（薄肌日课）。",
    "",
    reset
      ? "你收到这封邮件，是因为有人为关联此邮箱的 Lean Ritual 账号发起了密码重置请求。如果你没有发起此请求，请忽略这封邮件，你的密码不会被修改，也请勿转发此链接。"
      : "你收到这封邮件，是因为有人使用此邮箱注册了 Lean Ritual 账号或请求重发验证邮件。如果你没有发起此请求，请忽略这封邮件，也请勿转发此链接。",
    "",
    "--",
    `Lean Ritual（薄肌日课）· ${DEFAULT_DOMAIN}`,
    `运营者：${OPERATOR_ZH}`,
    `联系邮箱：${contactEmail}`,
  ].join("\n");

  const html = buildHtmlEmail({
    htmlLang: "zh-CN",
    title: subject,
    brandHeader: "Lean Ritual · 薄肌日课",
    heading: reset ? "重置你的密码" : "验证你的邮箱",
    intro: reset
      ? "请点击下方按钮为你的 Lean Ritual（薄肌日课）账号设置新密码。此链接 1 小时内有效；重置后，其他设备的登录会话将被退出。"
      : "请点击下方按钮完成邮箱验证，验证后即可登录 Lean Ritual（薄肌日课）。此链接 1 小时内有效。",
    buttonLabel: reset ? "重置密码" : "验证邮箱",
    fallbackLabel: "如果按钮无法打开，请将以下链接复制到浏览器地址栏打开：",
    url: validatedUrl,
    reason: reset
      ? "你收到这封邮件，是因为有人为关联此邮箱的 Lean Ritual（薄肌日课）账号发起了密码重置请求。如果你没有发起此请求，请直接忽略这封邮件，你的密码不会被修改，也请勿转发此链接。"
      : "你收到这封邮件，是因为有人使用此邮箱注册了 Lean Ritual（薄肌日课）账号或请求重发验证邮件。如果你没有发起此请求，请直接忽略这封邮件，请勿转发此链接。",
    footerBrand: `Lean Ritual（薄肌日课）· ${DEFAULT_DOMAIN}`,
    footerOperator: `运营者：${OPERATOR_ZH}`,
    contactLabel: "联系邮箱：",
    contactEmail,
  });

  return { lang: "zh", subject, text, html };
}

function createMailer(env = process.env, { dataDir, baseURL, transport: customTransport, log = console.log, warn = console.warn } = {}) {
  const mode = env.MAIL_MODE;
  if (mode === "file") {
    const allowedOrigin = resolveAllowedOrigin(baseURL, "file");
    const replyTo = resolveReplyTo(env, { warn });
    const dir = path.join(dataDir, "mail");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const send = async message => {
      const validatedUrl = validateActionUrl(message?.url, allowedOrigin);
      const payload = message && message.lang !== undefined
        ? { ...renderEmail({ ...message, url: validatedUrl, replyTo, allowedOrigin }), ...message, url: validatedUrl, lang: normalizeMailLang(message.lang), replyTo }
        : { ...message, url: validatedUrl };
      fs.writeFileSync(path.join(dir, `${Date.now()}-${crypto.randomBytes(8).toString("hex")}.json`), JSON.stringify(payload) + "\n", { mode: 0o600, flag: "wx" });
    };
    send.sendInvitationEmail = async ({ to, url, lang, name, expiresInDays = 7 } = {}) => {
      if (!extractRecipientAddress(to)) {
        throw createSanitizedSendError("INVALID_RECIPIENT", "none");
      }
      return send({ to, kind: "invite", url, lang: normalizeMailLang(lang), name: sanitizeInviteName(name), expiresInDays });
    };
    send.sendRetentionNudgeEmail = async ({ to, url, lang, name, segment } = {}) => {
      if (!extractRecipientAddress(to)) {
        throw createSanitizedSendError("INVALID_RECIPIENT", "none");
      }
      const seg = segment === "lapsed" ? "lapsed" : "never_logged";
      return send({ to, kind: "retention_nudge", url, lang: normalizeMailLang(lang), name: sanitizeInviteName(name), segment: seg });
    };
    return send;
  }
  if (mode !== "smtp") throw new Error("Set MAIL_MODE=smtp (or file for explicit localhost development)");
  for (const key of ["SMTP_HOST", "SMTP_USER", "SMTP_PASS", "MAIL_FROM"]) if (!env[key]) throw new Error(`${key} is required`);
  const port = Number(env.SMTP_PORT || 587);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid SMTP_PORT");
  const allowedOrigin = resolveAllowedOrigin(baseURL, "smtp");
  const replyTo = resolveReplyTo(env, { warn });
  const messageIdDomain = resolveMessageIdDomain(env.MAIL_FROM, baseURL);
  const transport = customTransport || require("nodemailer").createTransport({
    host: env.SMTP_HOST, port, secure: port === 465, requireTLS: true,
    auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
    connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000,
    tls: { minVersion: "TLSv1.2", rejectUnauthorized: true },
  });
  const send = async ({ to, kind, url, lang, name, segment, expiresInDays } = {}) => {
    const messageId = generateMessageId(messageIdDomain);
    let validatedUrl;
    try {
      validatedUrl = validateActionUrl(url, allowedOrigin);
    } catch {
      log(formatMailLog({
        status: "error",
        kind,
        to,
        messageId,
        responseCode: "none",
        errorCode: "INVALID_ACTION_URL",
      }));
      throw createSanitizedSendError("INVALID_ACTION_URL", "none");
    }
    const { subject, text, html } = renderEmail({ kind, url: validatedUrl, lang, name, segment, replyTo, allowedOrigin, expiresInDays });
    // Transactional mail (verify/reset/invite) intentionally omits List-Unsubscribe
    // so inbox providers do not classify user-requested transactional mail as bulk/promotional.
    try {
      const info = await transport.sendMail({
        from: env.MAIL_FROM,
        replyTo,
        to,
        subject,
        text,
        html,
        messageId,
      });
      log(formatMailLog({
        status: "sent",
        kind,
        to,
        messageId,
        responseCode: extractSmtpResponseCode(info),
      }));
      return info;
    } catch (err) {
      const smtpCode = extractSmtpResponseCode(err);
      const errorCode = normalizeErrorCode(err?.code);
      log(formatMailLog({
        status: "error",
        kind,
        to,
        messageId,
        responseCode: smtpCode,
        errorCode,
      }));
      // Throw a sanitized error without cause so Better Auth's background-task logger
      // can never emit raw SMTP errors containing recipient addresses or server replies.
      throw createSanitizedSendError(errorCode, smtpCode);
    }
  };
  send.sendInvitationEmail = async ({ to, url, lang, name, expiresInDays = 7 } = {}) => {
    if (!extractRecipientAddress(to)) {
      const messageId = generateMessageId(messageIdDomain);
      log(formatMailLog({
        status: "error",
        kind: "invite",
        to,
        messageId,
        responseCode: "none",
        errorCode: "INVALID_RECIPIENT",
      }));
      throw createSanitizedSendError("INVALID_RECIPIENT", "none");
    }
    return send({ to, kind: "invite", url, lang: normalizeMailLang(lang), name, expiresInDays });
  };
  send.sendRetentionNudgeEmail = async ({ to, url, lang, name, segment } = {}) => {
    if (!extractRecipientAddress(to)) {
      const messageId = generateMessageId(messageIdDomain);
      log(formatMailLog({
        status: "error",
        kind: "retention_nudge",
        to,
        messageId,
        responseCode: "none",
        errorCode: "INVALID_RECIPIENT",
      }));
      throw createSanitizedSendError("INVALID_RECIPIENT", "none");
    }
    const seg = segment === "lapsed" ? "lapsed" : "never_logged";
    return send({ to, kind: "retention_nudge", url, lang: normalizeMailLang(lang), name, segment: seg });
  };
  return send;
}

module.exports = {
  createMailer,
  renderEmail,
  normalizeMailLang,
  sanitizeInviteName,
  parseSingleMailbox,
  extractRecipientAddress,
  resolveReplyTo,
  resolveAllowedOrigin,
  validateActionUrl,
  extractDomain,
  generateMessageId,
  formatMailLog,
  DEFAULT_REPLY_TO,
  DEFAULT_ORIGIN,
};
