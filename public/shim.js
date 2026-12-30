// 独立部署版的"平台层"：给页面提供和 Claude 页面版同样的 window.ritual.use(...) 接口，
// 背后改成调用自己服务器的 /api。页面主体代码两边共用一份。
(function () {
  "use strict";
  const H = { "X-Bojin": "1" };
  const browserHistory = typeof window !== "undefined" ? window.history : null;
  // Server restarts/deploys take a few seconds. Requests that are safe to repeat
  // (reads, whole-document PUT, top-level PATCH merge, DELETE) wait and retry
  // instead of failing; POSTs (photo upload, AI) are never repeated automatically.
  const RETRY_METHODS = new Set(["GET", "HEAD", "PUT", "PATCH", "DELETE"]);
  const RETRY_STATUS = new Set([502, 503, 504]);
  const RETRY_DELAYS = [500, 1000, 2000, 4000, 8000];
  const wait = (ms, signal) => new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    if (signal) signal.addEventListener("abort", () => { clearTimeout(t); reject({ code: "cancelled" }); }, { once: true });
  });
  let aiBudget = null;
  let aiCredits = null;
  const aiBudgetListeners = new Set();
  const aiCreditsListeners = new Set();
  function setAiBudget(next) {
    if (!next || typeof next !== "object") return;
    aiBudget = next;
    for (const fn of aiBudgetListeners) { try { fn(aiBudget); } catch {} }
  }
  function setAiCredits(next) {
    if (!next || typeof next !== "object") return;
    aiCredits = next;
    for (const fn of aiCreditsListeners) { try { fn(aiCredits); } catch {} }
  }
  async function api(method, url, body, rawType, signal, extraHeaders) {
    let r, rateRetries = 0;
    const retry = RETRY_METHODS.has(method) && !url.startsWith("/api/auth/") && !url.startsWith("/api/ai");
    for (let attempt = 0; ; attempt++) {
      let failed = null;
      try {
        r = await fetch(url, { method, credentials: "same-origin", signal,
          headers: rawType ? { ...H, ...extraHeaders, "Content-Type": rawType } : body !== undefined ? { ...H, ...extraHeaders, "Content-Type": "application/json" } : extraHeaders ? { ...H, ...extraHeaders } : H,
          body: rawType ? body : body !== undefined ? JSON.stringify(body) : undefined });
      } catch (e) { if (e && e.name === "AbortError") throw { code: "cancelled" }; failed = { code: "network", message: "连不上服务器" }; }
      if (!failed && r.status === 429 && retry && rateRetries < 2) {
        if (signal && signal.aborted) throw { code: "cancelled" };
        const header = r.headers.get("Retry-After");
        const seconds = header && header.trim() !== "" ? Number(header) : NaN;
        rateRetries++;
        await wait(Math.min(65, Math.max(1, Number.isFinite(seconds) ? seconds : 5)) * 1000, signal);
        continue;
      }
      const transient = failed || RETRY_STATUS.has(r.status);
      if (!transient || !retry || attempt >= RETRY_DELAYS.length) { if (failed) throw failed; break; }
      if (signal && signal.aborted) throw { code: "cancelled" };
      await wait(RETRY_DELAYS[attempt], signal);
    }
    const bh = r.headers && typeof r.headers.get === "function" ? r.headers.get("x-bojin-ai-budget") : null;
    if (bh) { try { setAiBudget(JSON.parse(bh)); } catch {} }
    const ch = r.headers && typeof r.headers.get === "function" ? r.headers.get("x-bojin-ai-credits") : null;
    if (ch) { try { setAiCredits(JSON.parse(ch)); } catch {} }
    let j = null; try { j = await r.json(); } catch {}
    if (r.status === 401 && !url.startsWith("/api/auth/")) { location.href = "/login.html"; throw { code: "session_expired" }; }
    if (!r.ok) throw { code: (j && j.error) || "http_" + r.status, message: (j && j.message) || "" };
    return j;
  }
  const enc = encodeURIComponent;
  const isProfilePath = p => typeof p === "string" && (p === "app/profile" || p.endsWith("/app/profile"));
  function detectBrowserTimezoneHeader() {
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (typeof tz === "string" && tz.length >= 1 && tz.length <= 64 && /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/.test(tz)) {
        return { "X-Browser-Timezone": tz };
      }
    } catch {}
    return undefined;
  }
  const doc = p => ({
    id: p.split("/").pop(),
    async get() { const j = await api("GET", "/api/doc?path=" + enc(p)); return { exists: !!j.exists, id: p.split("/").pop(), data: () => j.data }; },
    set: d => api("PUT", "/api/doc?path=" + enc(p), { data: d }, null, undefined, isProfilePath(p) ? detectBrowserTimezoneHeader() : undefined),
    update: d => api("PATCH", "/api/doc?path=" + enc(p), { data: d }, null, undefined, isProfilePath(p) ? detectBrowserTimezoneHeader() : undefined),
    delete: () => api("DELETE", "/api/doc?path=" + enc(p)),
  });
  const collection = (p, o = {}) => ({
    orderBy: (field, dir) => collection(p, { ...o, order: field, dir: dir || "asc" }),
    limit: n => collection(p, { ...o, limit: n }),
    doc: id => doc(p + "/" + id),
    async get() {
      const q = new URLSearchParams({ col: p }); if (o.order) { q.set("order", o.order); q.set("dir", o.dir); } if (o.limit) q.set("limit", o.limit);
      const j = await api("GET", "/api/list?" + q);
      return { docs: j.docs.map(d => ({ id: d.id, data: () => d.data })), empty: !j.docs.length };
    },
  });
  const db = {
    doc,
    collection,
    commit: changes => api(
      "POST",
      "/api/doc-commit",
      { changes },
      null,
      undefined,
      Array.isArray(changes) && changes.some(ch => ch && isProfilePath(ch.path)) ? detectBrowserTimezoneHeader() : undefined
    ),
  };

  const blobToDataURL = b => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(b); });
  async function shrink(blob, max = 1280) {
    try {
      const bmp = await createImageBitmap(blob), k = Math.min(1, max / Math.max(bmp.width, bmp.height));
      const c = document.createElement("canvas"); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
      c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
      return await new Promise(r => c.toBlob(b => r(b || blob), "image/jpeg", 0.85));
    } catch { return blob; }
  }
  function parseJSONText(t) {
    t = String(t || "").replace(/^[\uFEFF\s]+|[\uFEFF\s]+$/g, "");
    try { return JSON.parse(t); } catch {}
    const fence = t.match(/```(?:[a-zA-Z0-9_-]+)?\s*([\s\S]*?)```/);
    if (fence) {
      const inner = fence[1].replace(/^[\uFEFF\s]+|[\uFEFF\s]+$/g, "");
      try { return JSON.parse(inner); } catch {}
    }
    const stripped = t.replace(/^\s*```(?:[a-zA-Z0-9_-]+)?/i, "").replace(/```\s*$/, "").trim();
    if (stripped !== t) { try { return JSON.parse(stripped); } catch {} }
    let tries = 0;
    for (let start = 0; start < stripped.length && tries < 32; start++) {
      const open = stripped[start];
      if (open !== "{" && open !== "[") continue;
      tries++;
      const stack = [open === "{" ? "}" : "]"];
      let inStr = false, esc = false;
      for (let k = start + 1; k < stripped.length; k++) {
        const ch = stripped[k];
        if (inStr) {
          if (esc) esc = false;
          else if (ch === "\\") esc = true;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') inStr = true;
        else if (ch === "{" || ch === "[") stack.push(ch === "{" ? "}" : "]");
        else if (ch === "}" || ch === "]") {
          if (ch !== stack.pop()) break;
          if (!stack.length) {
            try { return JSON.parse(stripped.slice(start, k + 1)); } catch { break; }
          }
        }
      }
    }
    throw { code: "invalid_json", message: "回答不是 JSON" };
  }
  const sample = async (input, opts = {}) => {
    const messages = typeof input === "string" ? [{ role: "user", content: input }] : input.map(t => ({ role: t.role, content: String(t.content ?? "") }));
    const images = [];
    for (const b of opts.images || []) if (b) images.push(await blobToDataURL(await shrink(b)));
    const body = opts.json === true ? { messages, images, json: true } : { messages, images };
    if (typeof opts.purpose === "string" && opts.purpose) body.purpose = opts.purpose;
    const r = await api("POST", "/api/ai", body, null, opts.signal);
    if (opts.onText) { try { opts.onText({ text: r.text, delta: r.text }); } catch {} }
    return r;
  };
  sample.json = async (input, opts) => {
    const r = await sample(input, { ...opts, json: true });
    if (r.truncated) throw { code: "truncated", message: "回答被截断" };
    return parseJSONText(r.text);
  };
  sample.limits = async () => ({ images: { max: 4, mediaTypes: ["image/jpeg", "image/png", "image/webp"] } });

  const assets = {
    async upload(blob, opts = {}) {
      const type = blob.type || opts.type || "image/jpeg";
      const extra = opts.key ? { "Idempotency-Key": String(opts.key) } : undefined;
      return api("POST", "/api/assets", blob, type, opts.signal, extra);
    },
    delete: id => api("DELETE", "/api/assets/" + enc(id)),
    async list() { return { assets: [], usage: null }; },
  };

  let meP = api("GET", "/api/me").catch(() => null);
  function bindMePromise(p) {
    p.then(m => {
      if (m && m.aiBudget) setAiBudget(m.aiBudget);
      if (m && m.aiCredits) setAiCredits(m.aiCredits);
    });
    return p;
  }
  bindMePromise(meP);
  const user = {
    async me() { const m = await meP; return m ? { ...m, isOwner: false, canEdit: false } : null; },
    async id() { return (await meP)?.id || null; },
    isOwner: () => false, canEdit: () => false, can: () => null,
  };

  window.ritual = {
    hosted: true,
    async use(name) {
      const m = await meP;
      if (!m) return null;
      if (name === "db") return db;
      if (name === "user") return user;
      if (name === "assets") return assets;
      if (name === "sample") return m.ai ? sample : null;
      return null;   // comments 等 Claude 专属能力在独立部署版里没有
    },
    getAiBudget: () => aiBudget,
    onAiBudget: fn => { if (typeof fn === "function") aiBudgetListeners.add(fn); return () => aiBudgetListeners.delete(fn); },
    getAiCredits: () => aiCredits,
    onAiCredits: fn => { if (typeof fn === "function") aiCreditsListeners.add(fn); return () => aiCreditsListeners.delete(fn); },
    async refreshMe() {
      meP = bindMePromise(api("GET", "/api/me").catch(() => null));
      return meP;
    },
    bindEmail: (email, lang) => api("POST", "/api/account/bind-email", { email, lang }),
    mergeShadow: payload => api("POST", "/api/account/merge-shadow", payload),
    resendVerification: lang => api("POST", "/api/account/resend-verification", { lang }),
    async linkGoogle() {
      const r = await api("POST", "/api/auth/link-social", {
        provider: "google",
        callbackURL: "/?google_linked=1",
        errorCallbackURL: "/?google_error=1",
      });
      if (r && r.url) location.assign(r.url);
      return r;
    },
    changePassword: (oldPw, newPw) => api("POST", "/api/auth/change-password", { currentPassword: oldPw, newPassword: newPw, revokeOtherSessions: true }),
    deleteAccount: password => api("POST", "/api/auth/delete-user", password ? { password } : {}),
    acceptConsent: payload => api("POST", "/api/account/consent", payload),
    logout: () => api("POST", "/api/auth/sign-out", {}),
    sendFeedback: payload => api("POST", "/api/feedback", payload),
    importRoutine: (payload, opts = {}) => api("POST", "/api/ai/import-routine", payload, null, opts.signal),
    getBillingConfig: () => api("GET", "/api/billing/config"),
    startBillingCheckout: (plan, opts = {}) => api("POST", "/api/billing/checkout", { plan, ...opts }),
    openBillingPortal: (opts = {}) => api("POST", "/api/billing/portal", opts),
    reconcileBillingSession: sessionId => api("POST", "/api/billing/reconcile", { sessionId }),
    replaceUrl: url => { try { browserHistory?.replaceState?.(null, "", url); } catch {} },
  };
})();
