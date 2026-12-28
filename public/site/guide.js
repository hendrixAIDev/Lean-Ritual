(function(){
  const validLang = v => typeof v === "string" && (v.trim().toLowerCase() === "zh" || v.trim().toLowerCase() === "en") ? v.trim().toLowerCase() : null;
  const lsRead = k => { try { return typeof localStorage !== "undefined" ? localStorage.getItem(k) : null; } catch { return null; } };
  const lsWrite = (k, v) => { try { if (typeof localStorage !== "undefined") localStorage.setItem(k, v); } catch {} };
  function markExplicitLang(l){
    lsWrite("bj-lang", l);
    lsWrite("bj-lang-set-at", String(Date.now()));
    lsWrite("bj-lang-pending", l);
  }
  function detectBrowserLang(nav){
    const list = Array.isArray(nav?.languages) && nav.languages.length ? nav.languages : (typeof nav?.language === "string" && nav.language.trim() ? [nav.language] : []);
    if (!list.length) return "zh";
    return list.some(l => String(l || "").trim().toLowerCase().startsWith("zh")) ? "zh" : "en";
  }
  function queryLang(search){
    const s = String(search || "").replace(/^\?/, "");
    if (!s) return null;
    for (const part of s.split("&")) {
      const eq = part.indexOf("=");
      const k = eq < 0 ? part : part.slice(0, eq);
      if (k === "lang") {
        try { return validLang(decodeURIComponent(eq < 0 ? "" : part.slice(eq + 1))); } catch { return null; }
      }
    }
    return null;
  }
  function resolveLang({ search = "", savedLang = null, nav = null } = {}){
    const q = queryLang(search);
    if (q) return q;
    return validLang(savedLang) || detectBrowserLang(nav);
  }
  const META = {
    zh: { title: "薄肌训练与饮食纲领", back: "‹ 回到薄肌日课", aria: "语言" },
    en: { title: "Lean Ritual Training & Nutrition Guide", back: "‹ Back to Lean Ritual", aria: "Language" }
  };
  const root = document.querySelector("#doc-root"), zhDoc = document.querySelector("#doc-zh"), enDoc = document.querySelector("#doc-en");
  const backLink = document.querySelector("#back-link"), lsw = document.querySelector("#lang-switch");
  const qLang = queryLang(location.search || "");
  if (qLang) markExplicitLang(qLang);
  let curLang = resolveLang({ search: location.search || "", savedLang: lsRead("bj-lang"), nav: typeof navigator !== "undefined" ? navigator : null });
  function applyLangUI(){
    const m = META[curLang] || META.zh;
    if (document.documentElement) document.documentElement.lang = curLang === "en" ? "en" : "zh-CN";
    if ("title" in document) document.title = m.title;
    const appTitleMeta = document.querySelector('meta[name="apple-mobile-web-app-title"]');
    if (appTitleMeta) appTitleMeta.content = curLang === "en" ? "Lean Ritual" : "薄肌日课";
    if (backLink) backLink.textContent = m.back;
    if (lsw && lsw.setAttribute) lsw.setAttribute("aria-label", m.aria);
    if (document.querySelectorAll) document.querySelectorAll("#lang-switch button").forEach(b => b.classList.toggle("on", b.dataset.lang === curLang));
    const active = curLang === "en" ? enDoc : zhDoc, inactive = curLang === "en" ? zhDoc : enDoc;
    if (inactive) { inactive.hidden = true; if (inactive.parentNode) inactive.parentNode.removeChild(inactive); }
    if (active) { active.hidden = false; if (!active.parentNode && root) root.appendChild(active); }
  }
  let copySeq = 0;
  function resetCopiedIn(container){
    copySeq += 1;
    if (!container || typeof container.querySelectorAll !== "function") return;
    container.querySelectorAll(".conn-copy[data-copied], .conn-copy[data-copy-error]").forEach(btn => {
      btn.removeAttribute("data-copied");
      btn.removeAttribute("data-copy-error");
      btn.textContent = btn.dataset.copyLabel || "Copy";
    });
    container.querySelectorAll(".conn-copy-status").forEach(status => {
      status.textContent = "";
      status.hidden = true;
    });
  }
  function selectSourceNode(src){
    if (!src || typeof document.createRange !== "function" || typeof window === "undefined" || typeof window.getSelection !== "function") return;
    try {
      const range = document.createRange();
      range.selectNodeContents(src);
      const sel = window.getSelection();
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } catch {}
  }
  function activateGuideTab(shell, tab, moveFocus){
    if (!shell || !tab) return;
    const targetId = tab.getAttribute("aria-controls");
    shell.querySelectorAll('[role="tab"]').forEach(t => {
      const on = t === tab;
      t.setAttribute("aria-selected", String(on));
      t.setAttribute("tabindex", on ? "0" : "-1");
    });
    shell.querySelectorAll('[role="tabpanel"]').forEach(p => {
      p.hidden = p.id !== targetId;
    });
    resetCopiedIn(shell);
    if (moveFocus && typeof tab.focus === "function") tab.focus();
  }
  if (root && typeof root.addEventListener === "function") {
    root.addEventListener("click", async e => {
      const tab = e.target && e.target.closest ? e.target.closest('[data-conn-tabs] [role="tab"]') : null;
      if (tab) {
        activateGuideTab(tab.closest("[data-conn-tabs]"), tab, false);
        return;
      }
      const btn = e.target && e.target.closest ? e.target.closest("[data-conn-tabs] .conn-copy") : null;
      if (btn) {
        const shell = btn.closest("[data-conn-tabs]");
        const row = btn.closest("[data-copy-row]");
        const src = row ? row.querySelector("[data-copy-src]") : null;
        const value = src ? src.textContent.trim() : "";
        if (!value) return;
        resetCopiedIn(shell);
        const seq = copySeq;
        let ok = false;
        if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          try {
            await navigator.clipboard.writeText(value);
            ok = true;
          } catch {
            ok = false;
          }
        }
        if (seq !== copySeq) return;
        if (ok) {
          btn.setAttribute("data-copied", "1");
          btn.textContent = btn.dataset.copiedLabel || "Copied";
          return;
        }
        selectSourceNode(src);
        btn.setAttribute("data-copy-error", "1");
        btn.textContent = btn.dataset.copyFailedLabel || (curLang === "zh" ? "已选中" : "Selected");
        const statusEl = shell ? shell.querySelector(".conn-copy-status") : null;
        if (statusEl) {
          statusEl.textContent = statusEl.dataset.copyFailedHint || (curLang === "zh" ? "已选中内容，请按 ⌘C / Ctrl+C 复制" : "Selected — press ⌘C / Ctrl+C to copy");
          statusEl.hidden = false;
        }
      }
    });
    root.addEventListener("keydown", e => {
      const tab = e.target && e.target.closest ? e.target.closest('[data-conn-tabs] [role="tab"]') : null;
      if (!tab) return;
      const shell = tab.closest("[data-conn-tabs]");
      const tabs = shell ? [...shell.querySelectorAll('[role="tab"]')] : [];
      const idx = tabs.indexOf(tab);
      if (idx < 0) return;
      let nextIdx = -1;
      if (e.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
      else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
      else if (e.key === "Home") nextIdx = 0;
      else if (e.key === "End") nextIdx = tabs.length - 1;
      if (nextIdx >= 0) {
        e.preventDefault();
        activateGuideTab(shell, tabs[nextIdx], true);
      }
    });
    root.addEventListener("focusout", e => {
      const el = e.target;
      if (el && el.matches && el.matches('.conn-copy[data-copied="1"]')) {
        el.removeAttribute("data-copied");
        el.textContent = el.dataset.copyLabel || "Copy";
      }
    });
  }
  function setLang(next){
    const l = validLang(next);
    if (!l) return;
    curLang = l;
    markExplicitLang(l);
    applyLangUI();
    resetCopiedIn(root);
  }
  if (lsw) lsw.onclick = e => { const b = e.target.closest("button"); if (b && b.dataset.lang) setLang(b.dataset.lang); };
  applyLangUI();
  if (typeof window !== "undefined") window.ritualPageI18n = { getLang: () => curLang, setLang, resolveLang, detectBrowserLang };
})();
