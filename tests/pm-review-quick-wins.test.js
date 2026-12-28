'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const AXE_PATH = path.join(ROOT, 'tests/fixtures/axe-core/axe.min.js');

function extractInlineScript(html) {
  const matches = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)];
  const inline = matches.find(m => !/\bsrc\s*=/i.test(m[1]));
  assert.ok(inline, 'expected inline <script> block');
  return inline[2];
}

function mountUnitApp({ lang = 'zh', fixedIso = '2026-11-20T12:00:00Z', profile = null, days = {} } = {}) {
  const html = fs.readFileSync(path.join(ROOT, 'app/index.html'), 'utf8');
  const script = extractInlineScript(html).split('/* ============ 启动 ============ */')[0];

  const RealDate = Date;
  const fixedMs = RealDate.parse(fixedIso);
  class MockDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(fixedMs);
      else super(...args);
    }
    static now() { return fixedMs; }
    static parse(s) { return RealDate.parse(s); }
    static UTC(...args) { return RealDate.UTC(...args); }
  }

  const docs = new Map();
  const baseProfile = profile || {
    sex: 'm', age: 28, height: 175, weight: 72, bf: 15, steps: 9000,
    exp: 'new', stage: 'cut', trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
    startDate: '2026-11-18', injuries: [], supps: [], guideDismissed: false
  };
  docs.set('app/profile', JSON.parse(JSON.stringify(baseProfile)));
  for (const [d, val] of Object.entries(days)) {
    docs.set(`days/${d}`, JSON.parse(JSON.stringify(val)));
  }

  const store = {
    async get(p) { return docs.has(p) ? JSON.parse(JSON.stringify(docs.get(p))) : null; },
    async set(p, v) { docs.set(p, JSON.parse(JSON.stringify(v))); },
    async del(p) { docs.delete(p); },
    async commit(changes) {
      for (const ch of changes) if (ch.after !== undefined) docs.set(ch.path, JSON.parse(JSON.stringify(ch.after)));
    },
    async list(col) {
      const out = [];
      for (const [k, v] of docs.entries()) if (k.startsWith(col + '/')) out.push({ id: k.slice(col.length + 1), data: JSON.parse(JSON.stringify(v)) });
      return out;
    }
  };

  const storage = new Map([['bj-lang', lang]]);
  const localStorage = {
    getItem: k => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)); },
    removeItem: k => { storage.delete(k); },
    get length() { return storage.size; },
    key: i => [...storage.keys()][i] ?? null
  };

  const listeners = {};
  const appEl = { id: 'app', innerHTML: '', contains: () => false };
  const tabsEl = { id: 'tabs', innerHTML: '', hidden: false, setAttribute() {} };
  const toastEl = { id: 'toast', textContent: '', hidden: true };
  const srEl = { id: 'sr-status', textContent: '' };
  const scrolled = [];
  const focused = [];

  const mockById = id => {
    const esc = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!new RegExp(`\\bid="${esc}"`).test(appEl.innerHTML)) return null;
    return {
      id,
      scrollIntoView(opts) { scrolled.push({ id: '#' + id, opts }); },
      focus() { focused.push('#' + id); },
      classList: { toggle() {} },
      setAttribute() {},
      removeAttribute() {}
    };
  };

  const document = {
    documentElement: { lang: lang === 'en' ? 'en' : 'zh-CN', setAttribute() {} },
    title: '',
    activeElement: null,
    getElementById(id) {
      if (id === 'app') return appEl;
      if (id === 'tabs') return tabsEl;
      if (id === 'toast') return toastEl;
      if (id === 'sr-status') return srEl;
      return mockById(id);
    },
    querySelector(sel) {
      if (sel.startsWith('#')) return this.getElementById(sel.slice(1));
      if (sel === 'meta[name="apple-mobile-web-app-title"]') return { content: '' };
      return null;
    },
    querySelectorAll() { return []; },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); }
  };

  const windowObj = {
    localStorage,
    sessionStorage: localStorage,
    document,
    location: { search: '', pathname: '/', hash: '', hostname: 'leanritual.app' },
    navigator: { languages: [lang === 'en' ? 'en-US' : 'zh-CN'] },
    matchMedia: () => ({ matches: false }),
    scrollTo() {},
    addEventListener() {},
    ritual: null,
    crypto: { randomUUID: () => crypto.randomUUID() }
  };

  const ctx = vm.createContext({
    console,
    Date: MockDate,
    Math, JSON, Object, Array, Map, Set, Number, String, Boolean, RegExp, Error, Promise,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
    setTimeout: (fn) => { const id = { unref() {} }; return id; },
    clearTimeout() {},
    window: windowObj,
    document,
    localStorage,
    sessionStorage: localStorage,
    location: windowObj.location,
    navigator: windowObj.navigator,
    crypto: windowObj.crypto
  });

  vm.runInContext(script, ctx);
  vm.runInContext('S.store = null; S.cloud = true; S.uid = "u1"; S.ready = true; S.hostUser = { username: "tester", created: "2026-11-18T00:00:00Z" };', ctx);
  ctx.__store = store;
  vm.runInContext('S.store = __store;', ctx);

  return {
    ctx,
    docs,
    appEl,
    scrolled,
    focused,
    listeners,
    async loadAndRender(tab = 'today') {
      await vm.runInContext(`(async () => { await loadAll(); S.tab = ${JSON.stringify(tab)}; render(); })()`, ctx);
    },
    async click(act, v) {
      const btn = { dataset: { act, ...(v !== undefined ? { v: String(v) } : {}) }, disabled: false, closest: s => (s === '[data-act]' ? btn : null) };
      for (const fn of listeners.click || []) await fn({ target: btn });
    }
  };
}

test('unit #1, #7, #8: Quick Start weight-only copy, workout/empty/rest scroll targets, zero PM jargon, singular 1 exercise, export note', async () => {
  const td = '2026-11-20'; // Friday (training day on [1,3,5])
  const zh = mountUnitApp({
    lang: 'zh',
    fixedIso: '2026-11-20T12:00:00Z',
    days: { [td]: { date: td, checkin: { weight: 71.5 }, meals: [] } }
  });
  await zh.loadAndRender('today');
  assert.match(zh.appEl.innerHTML, /已记录今日体重（步数可稍后补）/);
  assert.doesNotMatch(zh.appEl.innerHTML, /记一次今日打卡（体重 \+ 步数）/);

  // Adding steps restores full check-in text
  vm.runInContext(`S.days["${td}"].checkin.steps = 9200; render();`, zh.ctx);
  assert.match(zh.appEl.innerHTML, /记一次今日打卡（体重 \+ 步数）/);

  // Empty custom workout day aligns qs-go-workout to #today-add-ex-btn
  vm.runInContext(`S.days["${td}"].override = "custom"; S.days["${td}"].custom = { ex: [] }; render();`, zh.ctx);
  zh.scrolled.length = 0; zh.focused.length = 0;
  await zh.click('qs-go-workout');
  assert.ok(zh.scrolled.some(s => s.id === '#today-add-ex-btn'), `expected #today-add-ex-btn scroll, got ${JSON.stringify(zh.scrolled)}`);
  assert.ok(zh.focused.includes('#today-add-ex-btn'));

  // Rest day aligns qs-go-workout to #cardio-card
  vm.runInContext(`S.days["${td}"].override = "rest"; render();`, zh.ctx);
  zh.scrolled.length = 0; zh.focused.length = 0;
  await zh.click('qs-go-workout');
  assert.ok(zh.scrolled.some(s => s.id === '#cardio-card'), `expected #cardio-card scroll, got ${JSON.stringify(zh.scrolled)}`);

  // Me tab export note in zh
  await zh.click('tab', 'me');
  assert.match(zh.appEl.innerHTML, /id="account-export-note"/);
  assert.match(zh.appEl.innerHTML, /换手机或换浏览器直接登录账号即可自动同步/);
  assert.match(zh.appEl.innerHTML, /勿随意转发/);

  // English checks: weight-only copy, 1 exercise singular, polished 14-day review note, export note
  const en = mountUnitApp({
    lang: 'en',
    fixedIso: '2026-11-20T12:00:00Z',
    profile: {
      sex: 'm', age: 28, height: 175, weight: 72, bf: 15, steps: 9000,
      exp: 'new', stage: 'cut', trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-11-18', injuries: [], supps: [], guideDismissed: false,
      customRoutines: [
        { id: 'rt_one', name: 'Quick Core', exercises: [{ exId: 'ex_p1', name: '平板支撑', sets: 3, lo: 30, hi: 60, timed: true, restSec: 60, bw: true, inc: 0 }] },
        { id: 'rt_two', name: 'Upper', exercises: [
          { exId: 'ex_u1', name: '平板杠铃卧推', sets: 3, lo: 6, hi: 8, timed: false, restSec: 150, bw: false, inc: 2.5 },
          { exId: 'ex_u2', name: '杠铃划船', sets: 3, lo: 6, hi: 8, timed: false, restSec: 150, bw: false, inc: 2.5 }
        ] }
      ]
    },
    days: { [td]: { date: td, checkin: { weight: 71.5 }, meals: [] } }
  });
  await en.loadAndRender('today');
  assert.match(en.appEl.innerHTML, /Weight logged today \(steps optional later\)/);

  // Completed 4/4 Quick Start uses polished English coaching check-in copy
  vm.runInContext(`S.days["${td}"].meals = [{ id:"m1", type:"午餐", text:"Chicken", est:{ kcal:500, protein:40, carbs:null, fat:null } }]; S.days["${td}"].cardio = [{ id:"c1", type:"incline_walk", minutes:30 }]; render();`, en.ctx);
  assert.match(en.appEl.innerHTML, /After two weeks, open Review for a 14-day coaching check-in\./);
  assert.doesNotMatch(en.appEl.innerHTML, /run a 14-day AI Coach Review in Review/);

  // Singular "1 exercise" vs plural "2 exercises" in Me + Save as Routine prompt
  await en.click('tab', 'me');
  assert.match(en.appEl.innerHTML, />1 exercise</);
  assert.match(en.appEl.innerHTML, />2 exercises</);
  assert.doesNotMatch(en.appEl.innerHTML, /\b1 exercises\b/);
  assert.match(en.appEl.innerHTML, /Switching devices\? Just sign in — your data syncs automatically\./);

  // Zero internal PM jargon in app/index.html
  const appSrc = fs.readFileSync(path.join(ROOT, 'app/index.html'), 'utf8');
  assert.doesNotMatch(appSrc, /跑通闭环/);
  assert.doesNotMatch(appSrc, /你已跑通全部核心流程/);
});

test('unit #2 & #3: calorie+protein-only frequent meals, same-name deduplication with latest macros, and remaining budget headline', async () => {
  const td = '2026-11-20';
  const app = mountUnitApp({
    lang: 'zh',
    fixedIso: '2026-11-20T12:00:00Z',
    days: {
      '2026-11-18': {
        date: '2026-11-18',
        meals: [
          { id: 'c1', type: '早餐', text: '  Daily   Coffee ', time: '08:00', est: { kcal: 120, protein: 6, carbs: null, fat: null, by: 'manual' } },
          { id: 'p1', type: '午餐', text: '鸡胸肉蛋白餐', time: '12:00', est: { kcal: 420, protein: 48, carbs: null, fat: null, by: 'manual' } }
        ]
      },
      '2026-11-19': {
        date: '2026-11-19',
        meals: [
          { id: 'c2', type: '早餐', text: 'daily coffee', time: '08:15', est: { kcal: 130, protein: 7, carbs: null, fat: null, by: 'manual' } }
        ]
      },
      [td]: { date: td, meals: [] }
    }
  });
  await app.loadAndRender('food');

  const shortcuts = JSON.parse(vm.runInContext('JSON.stringify(recentMealShortcuts("早餐", 6))', app.ctx));
  assert.equal(shortcuts.length, 2, 'dedupes same-name coffee and includes kcal+protein-only meals');
  const coffee = shortcuts.find(s => s.key === 'daily coffee');
  assert.ok(coffee, 'Daily Coffee included');
  assert.equal(coffee.count, 2, 'aggregates frequency across same-name entries');
  assert.equal(coffee.kcal, 130, 'uses most recently logged kcal');
  assert.equal(coffee.protein, 7, 'uses most recently logged protein');
  assert.equal(coffee.carbs, null, 'preserves blank carbs as null');
  assert.equal(coffee.fat, null, 'preserves blank fat as null');

  // 1-tap reuse preserves blank carbs/fat as null and updates daily totals without NaN
  const coffeeIdx = shortcuts.indexOf(coffee);
  vm.runInContext(`S.mealShortcuts = recentMealShortcuts("早餐", 6);`, app.ctx);
  await vm.runInContext(`quickAddMeal(${coffeeIdx})`, app.ctx);
  const added = JSON.parse(vm.runInContext(`JSON.stringify(S.days["${td}"].meals[0])`, app.ctx));
  assert.equal(added.est.kcal, 130);
  assert.equal(added.est.protein, 7);
  assert.equal(added.est.carbs, null);
  assert.equal(added.est.fat, null);
  const macros = JSON.parse(vm.runInContext(`JSON.stringify(dayMacros("${td}"))`, app.ctx));
  assert.equal(macros.kcal, 130);
  assert.equal(macros.protein, 7);
  assert.equal(macros.carbs, 0);
  assert.equal(macros.fat, 0);

  // Remaining budget states in zh & en
  const zhUnder = vm.runInContext('foodRemainingHtml({ kcal: 2200, protein: 140 }, { kcal: 300, protein: 36 })', app.ctx);
  assert.match(zhUnder, /还可摄入 1900 kcal · 蛋白还差 104 g/);
  const zhProtMet = vm.runInContext('foodRemainingHtml({ kcal: 2200, protein: 137 }, { kcal: 1800, protein: 142 })', app.ctx);
  assert.match(zhProtMet, /还可摄入 400 kcal · 蛋白已达标（142 \/ 137 g）/);
  const zhOver = vm.runInContext('foodRemainingHtml({ kcal: 2000, protein: 137 }, { kcal: 2180, protein: 142 })', app.ctx);
  assert.match(zhOver, /热量已超出 180 kcal · 蛋白已达标（142 \/ 137 g）/);

  await vm.runInContext('setLang("en")', app.ctx);
  const enUnder = vm.runInContext('foodRemainingHtml({ kcal: 2200, protein: 140 }, { kcal: 300, protein: 36 })', app.ctx);
  assert.match(enUnder, /1,900 kcal left · 104 g protein to go/);
  const enProtMet = vm.runInContext('foodRemainingHtml({ kcal: 2200, protein: 137 }, { kcal: 1800, protein: 142 })', app.ctx);
  assert.match(enProtMet, /400 kcal left · Protein goal met \(142 \/ 137 g\)/);
  const enOver = vm.runInContext('foodRemainingHtml({ kcal: 2000, protein: 137 }, { kcal: 2180, protein: 120 })', app.ctx);
  assert.match(enOver, /180 kcal over target · 17 g protein to go/);
});

test('unit #4: static hold auto-recognition, Reps/Seconds toggle override, catalog selection, and timed persistence', async () => {
  const td = '2026-11-20';
  const app = mountUnitApp({ lang: 'zh', fixedIso: '2026-11-20T12:00:00Z' });
  await app.loadAndRender('today');

  // Auto-recognize static hold names in zh and en
  for (const name of ['平板支撑', '侧平板', '侧桥', '靠墙静蹲', '死虫保持', '悬垂保持', 'L支撑', '真空腹', 'Plank', 'Side Plank', 'Wall Sit', 'Dead Hang', 'L-Sit', 'Hollow Hold']) {
    assert.equal(vm.runInContext(`isLikelyTimedName(${JSON.stringify(name)})`, app.ctx), true, `should recognize ${name}`);
  }
  for (const name of ['平板杠铃卧推', '深蹲', '死虫', 'Barbell Bench Press', 'Pull-Up']) {
    assert.equal(vm.runInContext(`isLikelyTimedName(${JSON.stringify(name)})`, app.ctx), false, `should NOT flag ${name} as timed`);
  }

  // Open Add Exercise, type "平板支撑" manually -> auto-switches to Seconds + 30-60
  await app.click('addex-open');
  vm.runInContext('S.addEx.name = "平板支撑"; applyAutoTimedState(S.addEx); render();', app.ctx);
  assert.equal(vm.runInContext('S.addEx.timed', app.ctx), true);
  assert.equal(vm.runInContext('S.addEx.lo', app.ctx), 30);
  assert.equal(vm.runInContext('S.addEx.hi', app.ctx), 60);
  assert.match(app.appEl.innerHTML, /id="addex-timed-sec"[^>]*aria-pressed="true"/);
  assert.match(app.appEl.innerHTML, /最少秒数/);

  // Save as today-only extra -> renders as timed (秒) with timed coaching copy
  await app.click('addex-save');
  assert.match(app.appEl.innerHTML, /3组 × 30–60秒/);
  assert.match(app.appEl.innerHTML, /目标 30–60 秒/);

  // Explicitly clicking Reps ("按次数") overrides auto-recognition
  await app.click('addex-open');
  await app.click('addex-timed', 'reps');
  assert.equal(vm.runInContext('S.addEx.timedTouched', app.ctx), true);
  vm.runInContext('S.addEx.name = "Plank"; applyAutoTimedState(S.addEx);', app.ctx);
  assert.equal(vm.runInContext('S.addEx.timed', app.ctx), false, 'explicit Reps click prevents auto-override');
  await app.click('addex-save');
  const extras = JSON.parse(vm.runInContext(`JSON.stringify(planFor("${td}").ex.filter(x => x.extra))`, app.ctx));
  assert.equal(extras.length, 2);
  assert.equal(extras[0].timed, true);
  assert.equal(extras[1].timed, false, 'explicit timed:false persisted');

  // Swap / Edit (只今天 and 长期) persists timed flag cleanly, and Save as Routine preserves timed:true
  await app.click('ed-open', '0');
  vm.runInContext('S.ed.name = "Wall Sit"; applyAutoTimedState(S.ed); render();', app.ctx);
  assert.equal(vm.runInContext('S.ed.timed', app.ctx), true);
  await app.click('ed-scope', 'always');
  await app.click('ed-save');
  const swapped = JSON.parse(vm.runInContext(`JSON.stringify(planFor("${td}").ex[0])`, app.ctx));
  assert.equal(swapped.name, 'Wall Sit');
  assert.equal(swapped.timed, true);
  assert.equal(vm.runInContext('S.profile.exEdits[S.ed?.orig || "上斜杠铃卧推"]?.timed', app.ctx), true);

  // Save as Routine preserves timed:true on custom routine
  vm.runInContext(`
    S.saveRoutinePrompt = { date: "${td}", name: "Timed Routine", exercises: [planFor("${td}").ex[0]] };
  `, app.ctx);
  await app.click('srp-save');
  const savedRt = JSON.parse(vm.runInContext('JSON.stringify((S.profile.customRoutines || []).find(r => r.name === "Timed Routine"))', app.ctx));
  assert.ok(savedRt, 'saved routine exists');
  assert.equal(savedRt.exercises[0].timed, true, 'Save as Routine preserves timed:true');
});

test('static #6: guide.html has zero raw LaTeX backslashes/braces and includes bilingual quick-jump TOC', () => {
  const guide = fs.readFileSync(path.join(ROOT, 'public/guide.html'), 'utf8');
  const guideWithoutJsonLd = guide.replace(/<script\s+type="application\/ld\+json">[\s\S]*?<\/script>/gi, '');
  assert.doesNotMatch(guideWithoutJsonLd, /\\/, 'guide.html must contain zero LaTeX backslashes');
  assert.doesNotMatch(guideWithoutJsonLd, /[{}]/, 'guide.html must contain zero raw LaTeX braces');
  assert.doesNotMatch(guide, /language-latex/, 'guide.html must not contain raw latex code blocks');
  assert.match(guide, /<nav class="guide-toc" aria-label="章节快速跳转">[\s\S]*href="#训练"[\s\S]*href="#饮食"[\s\S]*href="#周期化与进度追踪"/);
  assert.match(guide, /<nav class="guide-toc" aria-label="Jump to section">[\s\S]*href="#training"[\s\S]*href="#nutrition"[\s\S]*href="#periodization"/);
});

function resolvePlaywright() {
  const candidates = ['playwright'];
  const home = os.homedir();
  for (const rel of ['.claude/skills/gstack/node_modules/playwright', '.agents/skills/gstack/node_modules/playwright']) {
    candidates.push(path.join(home, rel));
  }
  const npxDir = path.join(home, '.npm', '_npx');
  if (fs.existsSync(npxDir)) {
    for (const entry of fs.readdirSync(npxDir)) {
      candidates.push(path.join(npxDir, entry, 'node_modules', 'playwright'));
    }
  }
  for (const spec of candidates) {
    try {
      const pw = require(spec);
      const execPath = process.env.CHROMIUM_PATH
        || (fs.existsSync('/usr/bin/chromium') ? '/usr/bin/chromium'
          : fs.existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome'
            : pw.chromium.executablePath());
      if (execPath && fs.existsSync(execPath)) return { chromium: pw.chromium, executablePath: execPath };
    } catch {}
  }
  return null;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
    srv.on('error', reject);
  });
}

async function startTestServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ritual-pm-qw-'));
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    DATA_DIR: dir, PORT: String(port), HOST: '127.0.0.1', AUTH_BASE_URL: base,
    AUTH_SECRET: crypto.randomBytes(32).toString('hex'), COOKIE_SECURE: '0',
    TRUST_PROXY: '0', MAIL_MODE: 'file', OPENROUTER_API_KEY: '', GEMINI_API_KEY: ''
  };
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString(); });
  t.after(async () => {
    if (child.exitCode === null) {
      const stopped = new Promise(r => child.once('exit', r));
      child.kill();
      await stopped;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server startup timeout: ' + stderr)), 8000);
    child.stdout.once('data', () => { clearTimeout(timer); resolve(); });
    child.once('error', err => { clearTimeout(timer); reject(err); });
    child.once('exit', () => { clearTimeout(timer); reject(new Error('server exited early: ' + stderr)); });
  });
  return { dir, base, env };
}

test('390x844 headless Chromium + axe-core E2E: all 8 PM quick wins in zh & en, light & dark', async t => {
  const pw = resolvePlaywright();
  if (!pw) { t.skip('Playwright/Chromium not installed'); return; }

  const axeSource = fs.readFileSync(AXE_PATH, 'utf8');
  const srv = await startTestServer(t);
  const email = 'quickwins@example.com';
  const pwStr = 'quickwins-strong-pass-123';
  const issued = spawnSync(process.execPath, ['scripts/auth-admin.js', 'invite', email], {
    cwd: ROOT, env: srv.env, encoding: 'utf8', timeout: 5000
  });
  assert.equal(issued.status, 0, issued.stderr);
  const invite = JSON.parse(issued.stdout);

  const browser = await pw.chromium.launch({ executablePath: pw.executablePath, headless: true, args: ['--no-sandbox'] });
  t.after(async () => { await browser.close(); });

  const runAxe = async (page, label) => {
    const res = await page.evaluate(async src => {
      if (!window.axe) (0, eval)(src);
      return window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
    }, axeSource);
    assert.deepEqual(res.violations.map(v => ({ id: v.id, impact: v.impact, nodes: v.nodes.map(n => n.html) })), [], `axe violations on ${label}`);
  };

  // --- Part A: Public pages (#5 login inline hints & #apply copy, #6 guide formulas & TOC) ---
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
    const page = await ctx.newPage();

    // #5 login inline hints in zh and en
    await page.goto(`${srv.base}/login.html?lang=zh&invite=${encodeURIComponent(invite.token)}`);
    await page.locator('#pw-hint').waitFor({ state: 'visible' });
    assert.equal((await page.locator('#pw-hint').textContent()).trim(), '至少 8 位');
    const [pBox, hintBox, evhBox, goBox] = await Promise.all([
      page.locator('#p').boundingBox(),
      page.locator('#pw-hint').boundingBox(),
      page.locator('#email-verify-hint').boundingBox(),
      page.locator('#go').boundingBox()
    ]);
    assert.ok(hintBox.y >= pBox.y + pBox.height - 2 && hintBox.y - (pBox.y + pBox.height) < 30, 'pw-hint directly below password input');
    assert.equal((await page.locator('#email-verify-hint').textContent()).trim(), '注册后即可立即使用核心记录功能；点击邮件里的验证链接即赠 100 次永久有效 AI 额度');
    assert.ok(evhBox.y < goBox.y && goBox.y - evhBox.y < 120, 'email-verify-hint directly above submit');
    await runAxe(page, 'login register zh 390x844');

    // Phone signup hides email verification hint; switching to en translates both hints
    await page.click('#method-tabs button[data-method="phone"]');
    assert.equal(await page.locator('#email-verify-hint').isHidden(), true);
    await page.click('#method-tabs button[data-method="email"]');
    await page.click('#lang-switch button[data-lang="en"]');
    assert.equal((await page.locator('#pw-hint').textContent()).trim(), 'At least 8 characters');
    assert.equal((await page.locator('#email-verify-hint').textContent()).trim(), 'Start logging right away after sign-up; click the verification link in your email to unlock 100 non-expiring AI credits');
    await runAxe(page, 'login register en 390x844');

    // #6 guide.html in zh and en: zero LaTeX, working top TOC jump links, axe clean
    await page.goto(`${srv.base}/guide.html?lang=zh`);
    const zhBody = await page.locator('#doc-zh').textContent();
    assert.doesNotMatch(zhBody, /\\times|\\text|\\frac/);
    await page.click('.guide-toc a[href="#饮食"]');
    const zhNutTop = await page.locator('#饮食').evaluate(el => el.getBoundingClientRect().top);
    assert.ok(zhNutTop >= 0 && zhNutTop < 120, `expected #饮食 near top after TOC jump, got ${zhNutTop}`);
    await runAxe(page, 'guide zh 390x844');

    await page.goto(`${srv.base}/guide.html?lang=en`);
    const enBody = await page.locator('#doc-en').textContent();
    assert.doesNotMatch(enBody, /\\times|\\text|\\frac/);
    await page.click('.guide-toc a[href="#nutrition"]');
    const enNutTop = await page.locator('#nutrition').evaluate(el => el.getBoundingClientRect().top);
    assert.ok(enNutTop >= 0 && enNutTop < 120, `expected #nutrition near top after TOC jump, got ${enNutTop}`);
    await runAxe(page, 'guide en 390x844');

    // #5 landing #apply honest confirmation copy in zh & en
    await page.goto(`${srv.base}/?lang=zh#apply`);
    await page.locator('#apply-modal').waitFor({ state: 'visible' });
    await page.fill('#apply-name', '小陈');
    await page.fill('#apply-phone', '13800138000');
    await page.fill('#apply-goal', '减脂增肌');
    await page.click('#apply-submit');
    await page.locator('#apply-done').waitFor({ state: 'visible' });
    assert.match(await page.locator('.apply-done-msg').textContent(), /内测名额分批开放，有名额时会通过你留下的联系方式联系你/);
    await runAxe(page, 'landing apply done zh 390x844');

    await page.goto(`${srv.base}/?lang=en#apply`);
    await page.locator('#apply-modal').waitFor({ state: 'visible' });
    await page.fill('#apply-name', 'Alex');
    await page.fill('#apply-email', 'alex-qw@example.com');
    await page.fill('#apply-goal', 'Cut and track protein');
    await page.click('#apply-submit');
    await page.locator('#apply-done').waitFor({ state: 'visible' });
    assert.equal((await page.locator('.apply-done-msg').textContent()).trim(), "Request received! Beta spots open in small batches — we'll reach out via your contact info when a spot opens up.");
    await runAxe(page, 'landing apply done en 390x844');

    // Sign up & verify user for App E2E below
    await page.goto(`${srv.base}/login.html?lang=zh&invite=${encodeURIComponent(invite.token)}&email=${encodeURIComponent(invite.email)}`);
    await page.fill('#n', 'QuickWin');
    await page.fill('#p', pwStr);
    await page.check('#c-terms');
    await page.check('#c-sensitive');
    await page.click('#go');
    await page.locator('#setup').waitFor({ state: 'visible' });

    // Read verification link from mail file
    const mailDir = path.join(srv.dir, 'mail');
    const mail = fs.readdirSync(mailDir)
      .map(f => JSON.parse(fs.readFileSync(path.join(mailDir, f), 'utf8')))
      .find(m => m.kind === 'verify');
    assert.ok(mail?.url, 'expected verification link in MAIL_MODE=file');
    const u = new URL(mail.url);
    await page.goto(`${srv.base}${u.pathname}${u.search}`);
    await page.locator('#setup').waitFor({ state: 'visible' });
    await ctx.close();
  }

  // --- Part B: Authenticated App at 390x844 in zh & en, Light & Dark ---
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  const page = await ctx.newPage();

  // Sign in
  await page.goto(`${srv.base}/login.html?lang=zh`);
  await page.fill('#e', email);
  await page.fill('#p', pwStr);
  await page.click('#go');
  await page.waitForURL(`${srv.base}/`);

  // Complete 1-minute setup (select all 7 days or today's weekday so today is guaranteed a workout day!)
  await page.locator('#setup').waitFor({ state: 'visible' });
  await page.evaluate(() => {
    const dow = new Date().getDay();
    const days = [dow, (dow + 2) % 7, (dow + 4) % 7];
    document.querySelectorAll('input[name="trainDays"]').forEach(cb => { cb.checked = days.includes(Number(cb.value)); });
  });
  await page.fill('#f-age', '28');
  await page.fill('#f-height', '175');
  await page.fill('#f-weight', '72');
  await page.fill('#f-bf', '15');
  await page.click('#setup button[type="submit"]');
  await page.locator('#quickstart-card').waitFor({ state: 'visible' });

  // #1 Quick Start weight-only check-in copy + scroll alignment below sticky #dateBar
  await page.click('[data-act="qs-save-weight"]');
  await page.locator('[data-qs-step="checkin"]').waitFor({ state: 'visible' });
  assert.match(await page.locator('[data-qs-step="checkin"]').textContent(), /已记录今日体重（步数可稍后补）/);

  // Log a calorie+protein-only manual meal on Food tab to advance Quick Start to Step 4 (#2 & #3)
  await page.click('[data-act="qs-go-meal"]');
  await page.locator('#food-remaining').waitFor({ state: 'visible' });
  const remBefore = await page.locator('#food-remaining').textContent();
  assert.match(remBefore, /还可摄入 \d+ kcal · 蛋白还差 \d+(\.\d+)? g/);

  await page.click('[data-act="mmode"][data-v="manual"]');
  await page.fill('#m-text', '拿铁咖啡');
  await page.fill('#mf-kcal', '120');
  await page.fill('#mf-protein', '6');
  await page.click('[data-act="add-meal"]');
  await page.waitForFunction(() => (document.querySelector('#meal-shortcuts')?.textContent || '').includes('拿铁咖啡'));

  // Log same meal again with updated calories (130 kcal) -> deduplicated into 1 chip with 130 kcal
  await page.fill('#m-text', '  拿铁咖啡  ');
  await page.fill('#mf-kcal', '130');
  await page.fill('#mf-protein', '7');
  await page.click('[data-act="add-meal"]');
  await page.waitForFunction(() => (document.querySelector('#meal-shortcuts')?.textContent || '').includes('130 kcal'));
  assert.equal(await page.locator('#meal-shortcuts .shortcut-chip').count(), 1, 'same-name meal deduplicated into 1 chip');
  assert.match(await page.locator('#meal-shortcuts .shortcut-chip').first().textContent(), /130 kcal/);

  // 1-tap reuse of calorie+protein-only chip preserves blank carbs & fat inputs
  await page.click('#meal-shortcuts .shortcut-chip');
  await page.waitForFunction(() => document.querySelectorAll('.meal').length === 3);
  const thirdMealMacros = await page.locator('.meal').nth(2).evaluate(el => ({
    kcal: el.querySelector('[data-k="kcal"]').value,
    protein: el.querySelector('[data-k="protein"]').value,
    carbs: el.querySelector('[data-k="carbs"]').value,
    fat: el.querySelector('[data-k="fat"]').value
  }));
  assert.deepEqual(thirdMealMacros, { kcal: '130', protein: '7', carbs: '', fat: '' });
  await runAxe(page, 'food tab zh light 390x844');

  // Return to Today -> Step 4 spotlight visible -> click "看今日训练动作 ↓" (#1)
  await page.click('#tabs [data-act="tab"][data-v="today"]');
  await page.locator('[data-act="qs-go-workout"]').waitFor({ state: 'visible' });
  await page.click('[data-act="qs-go-workout"]');
  const geom = await page.evaluate(() => {
    const db = document.querySelector('#dateBar').getBoundingClientRect();
    const ex0 = document.querySelector('#ex-h-0').getBoundingClientRect();
    return { dbBottom: db.bottom, ex0Top: ex0.top, ex0Bottom: ex0.bottom };
  });
  assert.ok(geom.ex0Top >= geom.dbBottom - 1 && geom.ex0Top <= geom.dbBottom + 36,
    `first exercise title must land directly below #dateBar (dbBottom=${geom.dbBottom}, ex0Top=${geom.ex0Top})`);

  // #4 Manual "平板支撑" in Add Exercise modal auto-toggles Seconds and saves timed exercise
  await page.click('#today-add-ex-btn');
  await page.fill('#addex-name', '平板支撑');
  assert.equal(await page.locator('#addex-timed-sec').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#addex-lo').inputValue(), '30');
  assert.equal(await page.locator('#addex-hi').inputValue(), '60');
  await page.click('[data-act="addex-save"]');
  await page.waitForFunction(() => (document.querySelector('#today-plan-card')?.textContent || '').includes('3组 × 30–60秒'));

  // #7 Set input contrast (unfilled vs entered) in BOTH Light and Dark themes + axe-core
  await page.fill('#w-0-0-r', '6');
  for (const theme of ['light', 'dark']) {
    await page.evaluate(th => document.documentElement.setAttribute('data-theme', th), theme);
    const styles = await page.evaluate(() => {
      const filled = getComputedStyle(document.querySelector('#w-0-0-r'));
      const empty = getComputedStyle(document.querySelector('#w-0-1-r'));
      return {
        filledBg: filled.backgroundColor, filledWeight: filled.fontWeight, filledBorder: filled.borderColor,
        emptyBg: empty.backgroundColor, emptyWeight: empty.fontWeight, emptyBorder: empty.borderColor
      };
    });
    assert.notEqual(styles.filledBg, styles.emptyBg, `${theme}: filled and unfilled set inputs must differ in background`);
    assert.notEqual(styles.filledWeight, styles.emptyWeight, `${theme}: filled and unfilled set inputs must differ in weight`);
    assert.equal(styles.filledWeight, '700');
    assert.equal(styles.emptyWeight, '400');
    await runAxe(page, `today workout zh ${theme} 390x844`);
  }

  // #8 Me tab account export note in zh & en + Dark mode axe-core
  await page.click('#tabs [data-act="tab"][data-v="me"]');
  await page.locator('#account-export-note').waitFor({ state: 'visible' });
  assert.match(await page.locator('#account-export-note').textContent(), /换手机或换浏览器直接登录账号即可自动同步/);
  await runAxe(page, 'me tab zh dark 390x844');

  // Switch to EN -> verify #8 export note, #3 remaining headline in EN, and #4 manual "Plank" in EN
  await page.click('[data-act="lang"][data-v="en"]');
  assert.match(await page.locator('#account-export-note').textContent(), /Switching devices\? Just sign in — your data syncs automatically\./);
  await page.click('#tabs [data-act="tab"][data-v="food"]');
  assert.match(await page.locator('#food-remaining').textContent(), /kcal left · .*protein to go/);
  await runAxe(page, 'food tab en dark 390x844');

  await page.click('#tabs [data-act="tab"][data-v="today"]');
  await page.click('#today-add-ex-btn');
  await page.fill('#addex-name', 'Plank');
  assert.equal(await page.locator('#addex-timed-sec').getAttribute('aria-pressed'), 'true');
  await page.click('[data-act="addex-cancel"]');
  await runAxe(page, 'today tab en dark 390x844');

  await ctx.close();
});
