// Landing page behaviour: zh/en copy swap without reload, the intro video when the
// server includes it (fetched only on play), scroll reveals and count-ups, the
// scroll story, and the on-page invite-request modal. Navigation links are left
// alone, and everything reads fine without this file.
// boot.js has already chosen the language and set html.js.
(() => {
  "use strict";
  const CONTACT = "hendrix.ai.dev@gmail.com";   // same contact as privacy.html
  const MEDIA = "/media/intro-";                 // stable paths; the files live in MEDIA_DIR on the host
  const I18N = {
    zh: {
      title: "薄肌日课 · 一个 App，助你更瘦、更强、更好", brand: "薄肌日课", "lang.aria": "语言",
      "nav.signin": "登录", beta: "核心永久免费 · 赠 100 次 AI 额度", "h.full": "一个 App，助你更瘦、更强、更好", "h.pre": "一个 App，助你",
      "h.l2": "更瘦、更强、更好",
      lede: "核心训练·饮食·7日均线体重永久免费，验证账号即赠 100 次永久有效 AI 额度。",
      "cta.register": "免费注册", "cta.signin": "登录", "cta.ask": "联系我们",
      "st1.k": "今天建议", "st2.k": "7 天平均", "st3.k": "AI 估算",
      "video.t": "看看薄肌日课怎么用", "video.d": "从建档到复盘，一次看完一天怎么用。", "video.play": "播放介绍视频", "video.meta": "中文配音",
      "video.error": "视频暂时无法播放，请稍后再试。",
      "setup.unit": "分钟", "setup.t1": "1 分钟，填好目标和身体状况", "setup.t2": "为你定制，需要时问 AI 教练",
      "setup.d": "训练计划和热量目标按你的资料用公式算出，伤病也会考虑。想调整时，让 AI 教练看看记录，要不要采纳由你决定。",
      "board.note": "界面和数值为示例。", "board.t": "每天的数字，替你说话",
      "f1.unit": "天", "f1.t": "每天快速打卡", "f1.d": "记下体重、步数和睡眠。看 7 天平均，不被每天的起伏干扰。", "f1.chip": "7 天平均 72.7 kg",
      "f2.t": "告诉你今天练多重", "f2.d": "练过的动作，会按上次的记录建议今天的重量。", "f2.chip": "今天建议 60 kg",
      "f3.t": "拍张照，AI 帮你估热量", "f3.d": "吃饭不用称重。拍照或写几句，AI 估算热量和蛋白质，有照片一般 1 分钟左右，结果可以改。", "f3.chip": "540 kcal · 蛋白质 46.5 g",
      "f4.unit": "天", "f4.t": "AI 教练帮你复盘", "f4.d": "卡住了？写一句感受，让 AI 教练看最近 14 天的记录，给你调整建议。", "f4.chip": "可采纳，也可撤销",
      "f5.unit": "类图表", "f5.t": "进步一目了然", "f5.d": "体重、热量和力量的变化，都画成图表。", "f5.chip": "体重 · 热量 · 力量",
      "x1.t": "你的数据，随时带走", "x1.d": "记录和照片，都能导出。", "x2.t": "像 App 一样放在主屏幕", "x2.d": "不用下载安装，浏览器打开就能用。", "x3.d": "中英文随时切换。",
      "ai.t": "AI 帮你做三件事", "ai.1t": "估算一餐", "ai.1d": "看餐食照片或文字，估算热量和蛋白质，结果可以改。", "ai.2t": "推荐替代动作", "ai.2d": "想换动作时，最多推荐 3 个替代，用不用由你定。", "ai.3t": "帮你复盘", "ai.3d": "你提出时，它看最近 14 天的记录给建议，可采纳，也可撤销。",
      "ai.note": "起始的训练计划和热量目标由公式计算，不用 AI。AI 结果仅供参考，不构成医疗建议。",
      "price.t": "免费开始，按需加量",
      "price.sub": "先免费用起来；只有需要额外 AI 次数时才按需买断或升级 Pro，无隐藏订阅陷阱。",
      "price.c1.k": "核心永久免费",
      "price.c1.d": "全部训练、饮食宏量、7 日体重均线、分享卡与数据导出永久免费；验证账号即赠 100 次永久有效 AI 额度（未付费每日最多 12 次防刷量限速）。",
      "price.c2.k": "永久有效额度包（推荐）",
      "price.c2.or": "/ $4.90",
      "price.c2.d": "$1 买 100 次，或 $4.90 买 600 次永久有效 AI 额度（额外多赠 20%）。永不过期，购买后立即解除每日 12 次限速。",
      "price.c3.k": "无限 Pro 订阅",
      "price.c3.mo": "/月",
      "price.c3.d": "月付 $4.99 或年付 $39 畅享无限应用内 AI；Stripe 客户门户随时取消，已购永久额度包完整保留。",
      "conn.eyebrow": "MCP · OpenAPI · CLI（$0 额外服务器 AI 额度）",
      "conn.t": "用 Claude 与 ChatGPT 记训练与饮食 (/mcp)",
      "conn.d": "支持 OAuth 2.1 免邮箱访客开记，直接用你自己的 Claude、ChatGPT 或终端调用 8 个确定性记录工具并打开 7 日均线回执链接。",
      "conn.tablistAria": "选择 AI 助手或终端接入方式",
      "conn.copy": "复制",
      "conn.copied": "已复制",
      "conn.copyFailedBtn": "已选中",
      "conn.copyFailedHint": "已选中内容，请按 ⌘C / Ctrl+C 复制",
      "conn.web.s1": "第 1 步 — 免终端直连",
      "conn.web.mcpNote": "在 Claude → 设置 → Connectors 添加自定义连接器，OAuth 2.1 免邮箱访客开记，随时可绑定账号",
      "conn.web.oaNote": "在 Custom GPT / Actions 导入 OpenAPI 规范",
      "conn.s2": "第 2 步 — 复制一句话直接开记",
      "conn.p1": "帮我在薄肌日课记录午餐：鸡胸肉饭 520 千卡、蛋白质 42g，并发我回执链接。",
      "conn.p2": "帮我在薄肌日课记录上斜哑铃卧推 3 组（24kg×8、24kg×8、22kg×9），并发我回执链接。",
      "conn.p3": "查看我在薄肌日课最近 7 天的移动平均体重趋势和蛋白质达标情况。",
      "conn.code.s1": "第 1 步 — 添加远程 MCP",
      "conn.code.note": "首次调用工具会自动打开浏览器 OAuth 2.1 授权（支持免邮箱访客开记或登录）；任意 Streamable HTTP MCP 客户端均可直接连接 https://leanritual.app/mcp。",
      "conn.cli.s1": "全局安装并登录（推荐）",
      "conn.cli.npmLbl": "安装后立即可用 leanritual 命令",
      "conn.cli.s2": "或免安装直接用 npx 运行",
      "end.t": "更瘦、更强、更好，\n从这里开始", "end.d": "支持 Google、邮箱或手机号即刻注册。核心训练、饮食与 7 日均线体重永久免费，验证账号即赠 100 次永久有效 AI 额度。",
      "foot.aria": "页脚", "foot.privacy": "隐私说明", "foot.terms": "使用条款", "foot.guide": "训练与饮食纲领", "foot.contact": "联系我们", "foot.op": "© 2026 杰瑞智能技术服务部",
      mailSubject: "薄肌日课咨询与联系", mailBody: "你好，我想咨询薄肌日课相关事宜：\n\n",
      "alt.workout": "训练页：按上次记录建议今天的重量",
      "apply.title": "申请内测", "apply.close": "关闭",
      "apply.intro": "留下联系方式和目标，内测名额分批开放，有名额时我们会联系你。",
      "apply.name": "称呼", "apply.namePh": "怎么称呼你",
      "apply.contact": "联系方式", "apply.phone": "手机号", "apply.email": "邮箱",
      "apply.ccAria": "国家或地区代码", "apply.ccCommon": "常用", "apply.ccAll": "全部国家和地区",
      "apply.phoneFallbackPh": "手机号（含国家代码）", "apply.phoneNationalPh": "手机号（不含国家代码）",
      "apply.emailPh": "name@example.com",
      "apply.goal": "想达成的目标", "apply.goalPh": "例如：减脂、增肌或保持规律训练",
      "apply.note": "补充说明（选填）", "apply.notePh": "选填：微信号、方便联系的时间或其他说明",
      "apply.submit": "提交申请", "apply.submitting": "提交中…",
      "apply.privPre": "提交即同意按", "apply.privLink": "《隐私说明》", "apply.privPost": "处理申请信息",
      "apply.doneTitle": "收到申请",
      "apply.doneMsg": "已收到你的内测申请！内测名额分批开放，有名额时会通过你留下的联系方式联系你。",
      "apply.doneBtn": "完成",
      "apply.err.name_required": "请填写你的称呼",
      "apply.err.name_too_long": "称呼最多 80 字",
      "apply.err.invalid_contact_kind": "请选择手机号或邮箱",
      "apply.err.invalid_phone": "请填写有效的手机号（中国大陆 11 位或含国家代码）",
      "apply.err.invalid_email": "请填写有效的邮箱地址",
      "apply.err.goal_required": "请填写你想达成的目标",
      "apply.err.goal_too_long": "目标最多 500 字",
      "apply.err.note_too_long": "补充说明最多 500 字",
      "apply.err.rate_limited": "提交太频繁了，请稍后再试",
      "apply.err.network": "网络暂时无法连接，请稍后重试",
      "apply.err.fallback": "提交失败，请稍后再试"
    },
    en: {
      title: "Lean Ritual · One app to get leaner, stronger, better", brand: "Lean Ritual", "lang.aria": "Language",
      "nav.signin": "Sign in", beta: "Core free forever · 100 AI credits", "h.full": "One app to get leaner, stronger, better", "h.pre": "One app to get",
      "h.l2": "leaner, stronger, better",
      lede: "Core workout, macro & 7-day weight tracking free forever — 100 non-expiring AI credits included on verified accounts.",
      "cta.register": "Start Free", "cta.signin": "Sign in", "cta.ask": "Contact",
      "st1.k": "Today", "st2.k": "7-day avg", "st3.k": "AI estimate",
      "video.t": "See Lean Ritual in action", "video.d": "From setup to coach review: one day with the app.", "video.play": "Play the intro video", "video.meta": "English voiceover",
      "video.error": "The video can't play right now. Please try again later.",
      "setup.unit": "min", "setup.t1": "1 minute: your goal and body", "setup.t2": "Made for you. Ask the AI coach when you need it.",
      "setup.d": "Formulas set your workouts and calorie target from your details, injuries included. Want a change? Ask the AI coach to look at your logs, then decide what to apply.",
      "board.note": "Screens and numbers are examples.", "board.t": "Your day, by the numbers",
      "f1.unit": "days", "f1.t": "Quick daily check-in", "f1.d": "Log weight, steps and sleep. Watch the 7-day average, not the daily ups and downs.", "f1.chip": "7-day avg 72.7 kg",
      "f2.t": "Know what weight to lift", "f2.d": "For lifts you've logged, it suggests today's weight from your last session.", "f2.chip": "Today: 60 kg",
      "f3.t": "Snap a photo, AI estimates it", "f3.d": "No scales. From a photo or a few words, AI estimates calories and protein. Photos usually take about a minute, and you can edit the result.", "f3.chip": "540 kcal · 46.5 g protein",
      "f4.unit": "days", "f4.t": "Ask your AI coach", "f4.d": "Stuck? Write one line and ask your AI coach to review your last 14 days and suggest changes.", "f4.chip": "Apply or undo",
      "f5.unit": "charts", "f5.t": "See your progress", "f5.d": "Weight, calories and strength, all in clear charts.", "f5.chip": "Weight · Calories · Strength",
      "x1.t": "Your data, yours to keep", "x1.d": "Export your records and photos.", "x2.t": "On your home screen", "x2.d": "Nothing to install. It opens right in your browser.", "x3.d": "Switch languages anytime.",
      "ai.t": "Three things AI helps with", "ai.1t": "Estimates a meal", "ai.1d": "Calories and protein from a photo or a few words. You can edit the result.", "ai.2t": "Suggests exercise swaps", "ai.2d": "Want a different exercise? Get up to 3 options and pick one, or none.", "ai.3t": "Reviews your last 14 days", "ai.3d": "When you ask, it suggests changes you can apply or undo.",
      "ai.note": "Your starting workouts and calorie target come from formulas, not AI. AI results are for reference only, not medical advice.",
      "price.t": "Simple pricing, core free forever",
      "price.sub": "Start free with zero card required. Add non-expiring AI credits or Unlimited Pro only when you want extra in-app AI.",
      "price.c1.k": "Free Forever Core",
      "price.c1.d": "All workout, macro, 7-day trend, share-card, and export features stay free forever — plus 100 non-expiring starter AI credits on verified accounts (12/day free pacing cap).",
      "price.c2.k": "Non-Expiring Packs (Recommended)",
      "price.c2.or": "/ $4.90",
      "price.c2.d": "$1 for 100 credits or $4.90 for 600 never-expiring AI credits (+20% bonus). Immediately lifts the 12/day free pacing cap.",
      "price.c3.k": "Unlimited Pro",
      "price.c3.mo": "/mo",
      "price.c3.d": "$4.99/mo or $39/yr for unlimited in-app AI. Cancel anytime via Stripe Billing Portal while keeping stacked credit packs intact.",
      "conn.eyebrow": "MCP · OpenAPI · CLI ($0 Extra Server AI Cost)",
      "conn.t": "Works with Claude & ChatGPT (/mcp)",
      "conn.d": "Connect with OAuth 2.1 guest start to log check-ins, meals, and workouts from Claude, ChatGPT, or your terminal with single-use 7-day curve receipts.",
      "conn.tablistAria": "Choose AI assistant or CLI setup",
      "conn.copy": "Copy",
      "conn.copied": "Copied",
      "conn.copyFailedBtn": "Selected",
      "conn.copyFailedHint": "Selected — press ⌘C / Ctrl+C to copy",
      "conn.web.s1": "Step 1 — Connect without a terminal",
      "conn.web.mcpNote": "In Claude → Settings → Connectors, add custom connector with OAuth 2.1 guest start — no prior signup needed, claim anytime",
      "conn.web.oaNote": "Import OpenAPI schema in Custom GPT / Actions",
      "conn.s2": "Step 2 — Try a prompt",
      "conn.p1": "Log a 520 kcal chicken rice bowl with 42g protein for lunch in Lean Ritual and give me the receipt link.",
      "conn.p2": "Log 3 sets of incline dumbbell press (24kg x 8, 24kg x 8, 22kg x 9) in Lean Ritual and send the receipt link.",
      "conn.p3": "Check my 7-day moving-average weight trend and protein adherence in Lean Ritual.",
      "conn.code.s1": "Step 1 — Add Remote MCP",
      "conn.code.note": "First tool use opens browser OAuth 2.1 (guest start or sign in). Any Streamable HTTP MCP client can connect directly to https://leanritual.app/mcp.",
      "conn.cli.s1": "Install globally & sign in (recommended)",
      "conn.cli.npmLbl": "Runs bare leanritual commands right away",
      "conn.cli.s2": "Or run zero-install via npx",
      "end.t": "Leaner, stronger, better\nstarts here", "end.d": "Sign up right away with Google, email, or phone. Core workout, macro & 7-day weight tracking stay free forever, plus 100 non-expiring AI credits on verified accounts.",
      "foot.aria": "Footer", "foot.privacy": "Privacy", "foot.terms": "Terms", "foot.guide": "Training guide", "foot.contact": "Contact", "foot.op": "© 2026 Jierui Intelligent Technology Service Department",
      mailSubject: "Lean Ritual inquiry", mailBody: "Hi, I have a question about Lean Ritual:\n\n",
      "alt.workout": "Workout screen suggesting today's weight from the last session",
      "apply.title": "Request an invite", "apply.close": "Close",
      "apply.intro": "Share your contact and goal — beta spots open in small batches, and we'll reach out when a spot opens up.",
      "apply.name": "Name or nickname", "apply.namePh": "What should we call you?",
      "apply.contact": "Contact", "apply.phone": "Phone", "apply.email": "Email",
      "apply.ccAria": "Country or region code", "apply.ccCommon": "Common", "apply.ccAll": "All countries and regions",
      "apply.phoneFallbackPh": "Phone number with country code", "apply.phoneNationalPh": "Phone number",
      "apply.emailPh": "name@example.com",
      "apply.goal": "Your goal", "apply.goalPh": "e.g. lose fat, build muscle, or stay consistent",
      "apply.note": "Note (optional)", "apply.notePh": "Optional: WeChat ID, preferred time, or extra context",
      "apply.submit": "Submit request", "apply.submitting": "Sending…",
      "apply.privPre": "Submitting agrees to processing your request under our ", "apply.privLink": "Privacy Notice", "apply.privPost": ".",
      "apply.doneTitle": "Request received",
      "apply.doneMsg": "Request received! Beta spots open in small batches — we'll reach out via your contact info when a spot opens up.",
      "apply.doneBtn": "Done",
      "apply.err.name_required": "Please enter your name or nickname.",
      "apply.err.name_too_long": "Name must be 80 characters or fewer.",
      "apply.err.invalid_contact_kind": "Please choose phone or email.",
      "apply.err.invalid_phone": "Please enter a valid phone number.",
      "apply.err.invalid_email": "Please enter a valid email address.",
      "apply.err.goal_required": "Please tell us your goal.",
      "apply.err.goal_too_long": "Goal must be 500 characters or fewer.",
      "apply.err.note_too_long": "Note must be 500 characters or fewer.",
      "apply.err.rate_limited": "Too many requests. Please try again later.",
      "apply.err.network": "Cannot reach the server. Please try again.",
      "apply.err.fallback": "Could not submit your request. Please try again."
    }
  };
  const root = document.documentElement;
  const write = (k, v) => { try { localStorage.setItem(k, v); } catch { /* storage blocked: the choice lasts this visit only */ } };
  let lang = root.getAttribute("data-lang") === "en" ? "en" : "zh";

  const film = document.getElementById("film");
  const play = document.getElementById("play");
  const note = document.getElementById("film-note");
  const wide = matchMedia("(min-width: 768px)");
  const filmBase = () => MEDIA + lang + (wide.matches ? "-16x9" : "-9x16");
  // Only the poster loads up front; the MP4 is attached when someone presses play.
  function setPoster() {
    if (!film || film.getAttribute("src")) return;
    film.poster = filmBase() + ".jpg";
  }
  function resetFilm() {
    if (!film) return;
    film.pause();
    film.removeAttribute("src");
    film.controls = false;
    film.load();
    if (play) play.hidden = false;
    setPoster();
  }
  function startFilm() {
    if (!film || !play) return;
    note.textContent = "";
    film.src = filmBase() + ".mp4";
    film.controls = true;
    play.hidden = true;
    film.play().catch(() => { /* autoplay refusal: native controls stay visible */ });
    film.focus();
  }
  if (film && play) {
    play.addEventListener("click", startFilm);
    film.addEventListener("error", () => { if (film.getAttribute("src")) { note.textContent = I18N[lang]["video.error"]; resetFilm(); } });
    film.addEventListener("ended", () => { film.controls = false; play.hidden = false; });
    wide.addEventListener("change", () => { if (film.paused) resetFilm(); });
  }

  /* ---------- Invite-request modal ---------- */
  const PC = window.ritualPhone || null;
  const applyModal = document.getElementById("apply-modal");
  const applyDialog = applyModal ? applyModal.querySelector(".apply-dialog") : null;
  const applyForm = document.getElementById("apply-form");
  const applyFields = document.getElementById("apply-fields");
  const applyDone = document.getElementById("apply-done");
  const applyDoneTitle = document.getElementById("apply-done-title");
  const applyName = document.getElementById("apply-name");
  const applyMethod = document.getElementById("apply-method");
  const applyPhoneWrap = document.getElementById("apply-phone-wrap");
  const applyEmailWrap = document.getElementById("apply-email-wrap");
  const applyCcWrap = document.getElementById("apply-cc-wrap");
  const applyCc = document.getElementById("apply-cc");
  const applyPhone = document.getElementById("apply-phone");
  const applyEmail = document.getElementById("apply-email");
  const applyGoal = document.getElementById("apply-goal");
  const applyNote = document.getElementById("apply-note");
  const applyWebsite = document.getElementById("apply-website");
  const applyErr = document.getElementById("apply-err");
  const applySubmit = document.getElementById("apply-submit");

  function defaultContactModeForLang(code) {
    return code === "en" ? "email" : "phone";
  }

  function hasActiveContactInput() {
    const activeInput = contactKind === "phone" ? applyPhone : applyEmail;
    return Boolean(activeInput && activeInput.value.trim());
  }

  let contactKind = defaultContactModeForLang(lang);
  let contactModeTouched = false;
  let resettingApplyForm = false;
  let countryManuallySelected = false;
  let manualCountry = null;
  let phoneDraftCountry = null;
  let applyErrKey = null;
  let applySubmitting = false;
  let applySubmitted = false;
  let lastTrigger = null;

  function applyPhonePlaceholder() {
    const d = I18N[lang];
    return PC && applyCc ? (PC.example(applyCc.value) || d["apply.phoneNationalPh"]) : d["apply.phoneFallbackPh"];
  }

  function effectiveApplyCountry(code) {
    if (!PC) return null;
    if (countryManuallySelected && manualCountry) return manualCountry;
    if (applyPhone && applyPhone.value.trim()) {
      return phoneDraftCountry || (applyCc && applyCc.value) || PC.defaultFor(code);
    }
    return PC.defaultFor(code);
  }

  function renderApplyCountryCodes() {
    if (!PC || !applyCc || !applyCcWrap) return;
    const d = I18N[lang];
    const groups = PC.options(lang);
    const makeGroup = (label, items) => {
      const g = document.createElement("optgroup");
      g.label = label;
      for (const o of items) g.appendChild(new Option(o.label, o.iso));
      return g;
    };
    const nextCountry = effectiveApplyCountry(lang);
    applyCc.replaceChildren(
      makeGroup(d["apply.ccCommon"], groups.common),
      makeGroup(d["apply.ccAll"], groups.rest)
    );
    applyCc.value = nextCountry;
    applyCcWrap.hidden = contactKind !== "phone";
    if (applyPhone) {
      applyPhone.autocomplete = "tel-national";
      applyPhone.placeholder = applyPhonePlaceholder();
    }
  }

  function syncContactKind() {
    const isPhone = contactKind === "phone";
    if (applyPhoneWrap) applyPhoneWrap.hidden = !isPhone;
    if (applyEmailWrap) applyEmailWrap.hidden = isPhone;
    if (applyCcWrap) applyCcWrap.hidden = !(isPhone && Boolean(PC && applyCc));
    if (applyPhone) applyPhone.required = isPhone;
    if (applyEmail) applyEmail.required = !isPhone;
    if (applyMethod) {
      for (const btn of applyMethod.querySelectorAll("button[data-kind]")) {
        btn.setAttribute("aria-pressed", String(btn.dataset.kind === contactKind));
      }
    }
    if (applyPhone) applyPhone.placeholder = applyPhonePlaceholder();
    if (applyEmail) applyEmail.placeholder = I18N[lang]["apply.emailPh"];
  }

  function clearInvalidMarks() {
    for (const el of [applyName, applyPhone, applyEmail, applyGoal, applyNote]) {
      if (el) el.removeAttribute("aria-invalid");
    }
  }

  function setApplyError(key, fieldEl) {
    applyErrKey = key || null;
    if (applyErr) applyErr.textContent = applyErrKey ? (I18N[lang][applyErrKey] || I18N[lang]["apply.err.fallback"]) : "";
    clearInvalidMarks();
    if (fieldEl) {
      fieldEl.setAttribute("aria-invalid", "true");
      fieldEl.focus();
    }
  }

  function resetApplyContactState() {
    contactModeTouched = false;
    contactKind = defaultContactModeForLang(lang);
    countryManuallySelected = false;
    manualCountry = null;
    phoneDraftCountry = null;
    renderApplyCountryCodes();
    syncContactKind();
  }

  function resetApplyFormValues() {
    if (!applyForm) return;
    resettingApplyForm = true;
    try {
      applyForm.reset();
    } finally {
      resettingApplyForm = false;
    }
  }

  function resetApplyAfterSuccess() {
    if (!applyForm) return;
    resetApplyFormValues();
    applySubmitted = false;
    applyErrKey = null;
    if (applyErr) applyErr.textContent = "";
    clearInvalidMarks();
    if (applyFields) applyFields.hidden = false;
    if (applyDone) applyDone.hidden = true;
    resetApplyContactState();
  }

  function openApply(triggerEl) {
    if (!applyModal) return;
    if (applyModal.hidden) lastTrigger = triggerEl || document.activeElement;
    if (applySubmitted) resetApplyAfterSuccess();
    applyModal.hidden = false;
    document.body.classList.add("apply-open");
    if (applyName) applyName.focus();
  }

  function closeApply() {
    if (!applyModal || applyModal.hidden) return;
    applyModal.hidden = true;
    document.body.classList.remove("apply-open");
    const target = lastTrigger;
    lastTrigger = null;
    if (target && typeof target.focus === "function" && document.contains(target)) {
      target.focus();
    }
  }

  function applyFocusable() {
    if (!applyDialog) return [];
    return [...applyDialog.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]):not([tabindex="-1"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
      .filter(el => !el.closest("[hidden]") && !el.closest('[aria-hidden="true"]'));
  }

  if (applyModal && applyForm) {
    for (const btn of document.querySelectorAll("[data-open-apply]")) {
      btn.addEventListener("click", () => openApply(btn));
    }
    for (const el of applyModal.querySelectorAll("[data-close-apply]")) {
      el.addEventListener("click", closeApply);
    }
    if (applyMethod) {
      applyMethod.addEventListener("click", e => {
        const btn = e.target.closest("button[data-kind]");
        if (!btn) return;
        const nextKind = btn.dataset.kind === "email" ? "email" : "phone";
        contactModeTouched = true;
        if (nextKind !== contactKind) {
          contactKind = nextKind;
          syncContactKind();
          setApplyError(null);
        }
      });
    }
    if (PC && applyCc) {
      applyCc.addEventListener("change", () => {
        countryManuallySelected = true;
        manualCountry = applyCc.value;
        phoneDraftCountry = null;
        contactModeTouched = true;
        if (applyPhone) applyPhone.placeholder = applyPhonePlaceholder();
      });
    }
    if (applyPhone) {
      applyPhone.addEventListener("input", () => {
        if (!PC || !applyCc || countryManuallySelected) return;
        const raw = applyPhone.value.trim();
        if (!raw) {
          phoneDraftCountry = null;
          const fallbackIso = PC.defaultFor(lang);
          if (applyCc.value !== fallbackIso) {
            applyCc.value = fallbackIso;
            applyPhone.placeholder = applyPhonePlaceholder();
          }
          return;
        }
        const parts = PC.split(applyPhone.value, applyCc.value);
        if (parts) {
          phoneDraftCountry = parts.iso;
          if (parts.iso !== applyCc.value) {
            applyCc.value = parts.iso;
            applyPhone.placeholder = applyPhonePlaceholder();
          }
        } else if (!phoneDraftCountry) {
          phoneDraftCountry = applyCc.value || PC.defaultFor(lang);
        }
      });
    }
    applyForm.addEventListener("reset", () => {
      if (resettingApplyForm) return;
      setApplyError(null);
      resetApplyContactState();
      queueMicrotask(() => {
        if (!countryManuallySelected && !phoneDraftCountry && PC && applyCc) {
          applyCc.value = PC.defaultFor(lang);
          if (applyPhone) applyPhone.placeholder = applyPhonePlaceholder();
        }
      });
    });

    document.addEventListener("keydown", e => {
      if (applyModal.hidden) return;
      if (e.key === "Escape") {
        e.preventDefault();
        closeApply();
        return;
      }
      if (e.key === "Tab") {
        const items = applyFocusable();
        if (!items.length) return;
        const first = items[0], last = items[items.length - 1];
        if (e.shiftKey && (document.activeElement === first || !applyDialog.contains(document.activeElement))) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    });

    const CODE_TO_ERR = {
      name_required: "apply.err.name_required",
      name_too_long: "apply.err.name_too_long",
      invalid_contact_kind: "apply.err.invalid_contact_kind",
      invalid_phone: "apply.err.invalid_phone",
      invalid_email: "apply.err.invalid_email",
      goal_required: "apply.err.goal_required",
      goal_too_long: "apply.err.goal_too_long",
      note_too_long: "apply.err.note_too_long",
      rate_limited: "apply.err.rate_limited"
    };

    applyForm.addEventListener("submit", async e => {
      e.preventDefault();
      if (applySubmitting) return;
      setApplyError(null);

      const nameVal = applyName ? applyName.value.trim() : "";
      const goalVal = applyGoal ? applyGoal.value.trim() : "";
      const noteVal = applyNote ? applyNote.value.trim() : "";
      const websiteVal = applyWebsite ? applyWebsite.value : "";

      if (!nameVal) { setApplyError("apply.err.name_required", applyName); return; }
      if (Array.from(nameVal).length > 80) { setApplyError("apply.err.name_too_long", applyName); return; }

      let contactVal = "";
      if (contactKind === "phone") {
        const rawPhone = applyPhone ? applyPhone.value.trim() : "";
        contactVal = PC && applyCc ? PC.toE164(applyCc.value, rawPhone) : rawPhone;
        const validPhone = PC ? Boolean(PC.normalizePhone(contactVal)) : /^\+?[0-9\s\-().]{7,20}$/.test(contactVal);
        if (!contactVal || !validPhone) { setApplyError("apply.err.invalid_phone", applyPhone); return; }
      } else {
        contactVal = applyEmail ? applyEmail.value.trim().toLowerCase() : "";
        if (!contactVal || contactVal.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactVal)) {
          setApplyError("apply.err.invalid_email", applyEmail);
          return;
        }
      }

      if (!goalVal) { setApplyError("apply.err.goal_required", applyGoal); return; }
      if (Array.from(goalVal).length > 500) { setApplyError("apply.err.goal_too_long", applyGoal); return; }
      if (Array.from(noteVal).length > 500) { setApplyError("apply.err.note_too_long", applyNote); return; }

      applySubmitting = true;
      if (applySubmit) {
        applySubmit.disabled = true;
        applySubmit.textContent = I18N[lang]["apply.submitting"];
      }
      try {
        let res;
        try {
          res = await fetch("/api/invite-requests", {
            method: "POST",
            credentials: "same-origin",
            headers: {
              "Content-Type": "application/json",
              "X-Bojin": "1",
              "X-Ritual-Lang": lang
            },
            body: JSON.stringify({
              name: nameVal,
              contactKind,
              contactValue: contactVal,
              goal: goalVal,
              note: noteVal,
              website: websiteVal,
              lang
            })
          });
        } catch {
          setApplyError("apply.err.network");
          return;
        }
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          if (res.status === 429) { setApplyError("apply.err.rate_limited"); return; }
          const mapped = data && typeof data.error === "string" && Object.prototype.hasOwnProperty.call(CODE_TO_ERR, data.error)
            ? CODE_TO_ERR[data.error]
            : "apply.err.fallback";
          setApplyError(mapped);
          return;
        }
        resetApplyFormValues();
        applySubmitted = true;
        setApplyError(null);
        resetApplyContactState();
        if (applyFields) applyFields.hidden = true;
        if (applyDone) applyDone.hidden = false;
        if (applyDoneTitle) applyDoneTitle.focus();
      } catch {
        setApplyError("apply.err.fallback");
      } finally {
        applySubmitting = false;
        if (applySubmit) {
          applySubmit.disabled = false;
          applySubmit.textContent = I18N[lang]["apply.submit"];
        }
      }
    });
  }

  let copySeq = 0;

  function resetCopiedButtons() {
    copySeq += 1;
    for (const btn of document.querySelectorAll(".conn-copy[data-copied], .conn-copy[data-copy-error]")) {
      btn.removeAttribute("data-copied");
      btn.removeAttribute("data-copy-error");
      btn.textContent = I18N[lang]["conn.copy"];
    }
    for (const status of document.querySelectorAll(".conn-copy-status")) {
      status.textContent = "";
      status.hidden = true;
    }
  }

  function selectSourceNode(src) {
    if (!src || typeof document.createRange !== "function" || typeof window.getSelection !== "function") return;
    try {
      const range = document.createRange();
      range.selectNodeContents(src);
      const sel = window.getSelection();
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } catch { /* selection unavailable */ }
  }

  for (const shell of document.querySelectorAll("[data-conn-tabs]")) {
    const tablist = shell.querySelector('[role="tablist"]');
    const tabs = [...shell.querySelectorAll('[role="tab"]')];
    const panels = [...shell.querySelectorAll('[role="tabpanel"]')];
    const statusEl = shell.querySelector(".conn-copy-status");
    const activateTab = (tab, moveFocus) => {
      if (!tab) return;
      const targetId = tab.getAttribute("aria-controls");
      for (const t of tabs) {
        const on = t === tab;
        t.setAttribute("aria-selected", String(on));
        t.setAttribute("tabindex", on ? "0" : "-1");
      }
      for (const p of panels) {
        p.hidden = p.id !== targetId;
      }
      resetCopiedButtons();
      if (moveFocus) tab.focus();
    };
    if (tablist && tabs.length) {
      tablist.addEventListener("click", e => {
        const tab = e.target.closest('[role="tab"]');
        if (tab && tabs.includes(tab)) activateTab(tab, false);
      });
      tablist.addEventListener("keydown", e => {
        const idx = tabs.indexOf(document.activeElement);
        if (idx < 0) return;
        let nextIdx = -1;
        if (e.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
        else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
        else if (e.key === "Home") nextIdx = 0;
        else if (e.key === "End") nextIdx = tabs.length - 1;
        if (nextIdx >= 0) {
          e.preventDefault();
          activateTab(tabs[nextIdx], true);
        }
      });
    }
    shell.addEventListener("click", async e => {
      const btn = e.target.closest(".conn-copy");
      if (!btn) return;
      const row = btn.closest("[data-copy-row]");
      const src = row ? row.querySelector("[data-copy-src]") : null;
      const value = src ? src.textContent.trim() : "";
      if (!value) return;
      resetCopiedButtons();
      const seq = copySeq;
      let ok = false;
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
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
        btn.textContent = I18N[lang]["conn.copied"];
        return;
      }
      selectSourceNode(src);
      btn.setAttribute("data-copy-error", "1");
      btn.textContent = I18N[lang]["conn.copyFailedBtn"];
      if (statusEl) {
        statusEl.textContent = I18N[lang]["conn.copyFailedHint"];
        statusEl.hidden = false;
      }
    });
    shell.addEventListener("focusout", e => {
      if (e.target && e.target.matches && e.target.matches('.conn-copy[data-copied="1"]')) {
        e.target.removeAttribute("data-copied");
        e.target.textContent = I18N[lang]["conn.copy"];
      }
    });
  }

  function apply(next) {
    const prevLang = lang;
    if (PC && !countryManuallySelected) {
      if (applyPhone && applyPhone.value.trim()) {
        if (!phoneDraftCountry) phoneDraftCountry = (applyCc && applyCc.value) || PC.defaultFor(prevLang);
      } else {
        phoneDraftCountry = null;
      }
    }
    lang = next;
    const d = I18N[next];
    root.lang = next === "zh" ? "zh-CN" : "en";
    root.setAttribute("data-lang", next);
    document.title = d.title;
    for (const el of document.querySelectorAll("[data-i]")) { const v = d[el.dataset.i]; if (v != null) el.textContent = v; }
    resetCopiedButtons();
    for (const el of document.querySelectorAll("[data-i-aria]")) { const v = d[el.dataset.iAria]; if (v) el.setAttribute("aria-label", v); }
    for (const el of document.querySelectorAll("[data-i-placeholder]")) { const v = d[el.dataset.iPlaceholder]; if (v != null) el.placeholder = v; }
    for (const img of document.querySelectorAll("img[data-shot]")) {
      img.src = "/landing/img/" + next + "-" + img.dataset.shot + ".webp";
      if (img.hasAttribute("data-alt")) img.alt = d["alt." + img.dataset.shot];
    }
    const mailto = "mailto:" + CONTACT + "?subject=" + encodeURIComponent(d.mailSubject) + "&body=" + encodeURIComponent(d.mailBody);
    for (const a of document.querySelectorAll("a[data-ask]")) a.href = mailto;
    for (const b of document.querySelectorAll("button[data-lang]")) b.setAttribute("aria-pressed", String(b.dataset.lang === next));
    const prevKind = contactKind;
    if (!contactModeTouched && !hasActiveContactInput()) contactKind = defaultContactModeForLang(next);
    renderApplyCountryCodes();
    syncContactKind();
    if (contactKind !== prevKind && (applyErrKey === "apply.err.invalid_phone" || applyErrKey === "apply.err.invalid_email")) {
      setApplyError(null);
    }
    if (applySubmit && applySubmitting) applySubmit.textContent = d["apply.submitting"];
    if (applyErrKey && applyErr) applyErr.textContent = d[applyErrKey] || d["apply.err.fallback"];
    if (film && film.getAttribute("src") && !film.paused) film.pause();
    resetFilm();
    if (note) note.textContent = "";
    root.removeAttribute("data-i18n-pending");
  }
  for (const b of document.querySelectorAll("button[data-lang]")) {
    b.addEventListener("click", () => {
      const next = b.dataset.lang === "en" ? "en" : "zh";
      // Same keys login.html writes, so the choice carries into sign-in and the app.
      write("bj-lang", next); write("bj-lang-set-at", String(Date.now())); write("bj-lang-pending", next);
      if (next !== lang) apply(next);
    });
  }
  apply(lang);

  // Auto-open the invite-request modal when linked via #apply or ?apply=1.
  function wantsApply() {
    try {
      return window.location.hash === "#apply" || new URLSearchParams(window.location.search).get("apply") === "1";
    } catch { return false; }
  }
  if (wantsApply()) openApply();
  window.addEventListener("hashchange", () => { if (window.location.hash === "#apply") openApply(); });

  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  function countUp(el) {
    const end = Number(el.dataset.count);
    if (!Number.isFinite(end)) return;
    if (reduce) { el.textContent = String(end); return; }
    const start = performance.now(), duration = 1100;
    const step = now => {
      const p = Math.min(1, (now - start) / duration);
      el.textContent = String(Math.round(end * (1 - Math.pow(1 - p, 4))));
      if (p < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
  // From here on CSS may hide things below the fold, because this script will show them again.
  root.classList.add("live");
  const seen = "IntersectionObserver" in window;
  const reveals = document.querySelectorAll(".reveal");
  const show = el => { el.classList.add("in"); for (const n of el.querySelectorAll("[data-count]")) countUp(n); };
  if (reduce || !seen) { for (const el of reveals) el.classList.add("in"); }
  else {
    const io = new IntersectionObserver(entries => {
      for (const e of entries) if (e.isIntersecting) { show(e.target); io.unobserve(e.target); }
    }, { rootMargin: "0px 0px -8% 0px", threshold: 0.05 });
    for (const el of reveals) io.observe(el);
  }

  // Scroll story: the step at mid-screen picks what the pinned phone shows. Scrolling itself is never taken over.
  const steps = [...document.querySelectorAll(".step")];
  const screens = [...document.querySelectorAll("#pin img")];
  const activate = id => {
    for (const el of steps) el.classList.toggle("active", el.dataset.step === id);
    for (const el of screens) el.classList.toggle("on", el.dataset.step === id);
  };
  activate("0");
  const top = document.getElementById("top"), hero = document.getElementById("hero");
  if (seen) {
    const story = new IntersectionObserver(entries => {
      for (const e of entries) if (e.isIntersecting) activate(e.target.dataset.step);
    }, { rootMargin: "-48% 0px -48% 0px" });
    for (const el of steps) story.observe(el);
    // With the story observed, wide and tall enough windows may pin one phone instead of showing five (see nocturne.css).
    root.classList.add("pins");
    // Ambient animation rests while its section is off screen; the header is see-through only at the very top.
    const ambient = new IntersectionObserver(entries => { for (const e of entries) e.target.classList.toggle("asleep", !e.isIntersecting); });
    for (const el of [hero, document.getElementById("finale")]) ambient.observe(el);
    const mark = document.createElement("div");
    mark.className = "top-mark";
    hero.prepend(mark);
    new IntersectionObserver(([e]) => top.classList.toggle("clear", e.isIntersecting)).observe(mark);
  }

  // The hero phone leans toward a mouse.
  const rig = document.getElementById("rig");
  if (!reduce && matchMedia("(hover: hover) and (pointer: fine)").matches) {
    let frame = 0;
    const lean = (x, y) => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => { rig.style.transform = "rotateY(" + (x * 10).toFixed(2) + "deg) rotateX(" + (-y * 8).toFixed(2) + "deg)"; }); };
    hero.addEventListener("pointermove", e => lean(e.clientX / innerWidth - 0.5, e.clientY / innerHeight - 0.5));
    hero.addEventListener("pointerleave", () => lean(0, 0));
  }
})();
