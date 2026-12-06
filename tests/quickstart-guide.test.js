'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const CJK_RE = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/;

function extractInlineScript(html) {
  const matches = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)];
  const inline = matches.find(m => !/\bsrc\s*=/i.test(m[1]));
  assert.ok(inline, 'expected inline <script> block');
  return inline[2];
}

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial).map(([k, v]) => [k, String(v)]));
  const storage = {
    get length() { return map.size; },
    key(i) { return Array.from(map.keys())[i] ?? null; },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    dump() { return Object.fromEntries(map.entries()); }
  };
  return new Proxy(storage, {
    ownKeys() { return Array.from(map.keys()); },
    getOwnPropertyDescriptor(_, prop) {
      if (map.has(prop)) return { enumerable: true, configurable: true, value: map.get(prop) };
      return undefined;
    }
  });
}

function makeMemoryStore(initialDocs = {}) {
  const docs = new Map(Object.entries(initialDocs).map(([k, v]) => [k, JSON.parse(JSON.stringify(v))]));
  const clone = v => (v == null ? v : JSON.parse(JSON.stringify(v)));
  const writes = [];
  const store = {
    docs,
    writes,
    failProfileWrites: false,
    onProfileCommit: null,
    onDayCommit: null,
    async get(p) { return docs.has(p) ? clone(docs.get(p)) : null; },
    async set(p, d) {
      if (store.failProfileWrites && p === 'app/profile') {
        const err = new Error('network');
        err.code = 'network';
        throw err;
      }
      writes.push({ op: 'set', path: p });
      docs.set(p, clone(d));
    },
    async del(p) { writes.push({ op: 'del', path: p }); docs.delete(p); },
    async commit(changes) {
      const hasProfileWrite = changes.some(ch => ch.path === 'app/profile' && ch.after !== undefined);
      if (hasProfileWrite && typeof store.onProfileCommit === 'function') {
        await store.onProfileCommit(changes);
      }
      const hasDayWrite = changes.some(ch => ch.path.startsWith('days/') && ch.after !== undefined);
      if (hasDayWrite && typeof store.onDayCommit === 'function') {
        await store.onDayCommit(changes);
      }
      if (store.failProfileWrites && hasProfileWrite) {
        const err = new Error('network');
        err.code = 'network';
        throw err;
      }
      for (const ch of changes) {
        const cur = docs.has(ch.path) ? docs.get(ch.path) : null;
        if (JSON.stringify(cur) !== JSON.stringify(ch.before ?? null)) {
          const err = new Error('conflict');
          err.code = 'doc_conflict';
          throw err;
        }
      }
      for (const ch of changes) {
        if (ch.after !== undefined) {
          writes.push({ op: 'commit', path: ch.path });
          docs.set(ch.path, clone(ch.after));
        }
      }
    },
    async list(col) {
      const prefix = col + '/';
      const out = [];
      for (const [k, v] of docs.entries()) {
        if (k.startsWith(prefix)) out.push({ id: k.slice(prefix.length), data: clone(v) });
      }
      return out;
    }
  };
  return store;
}

function mountEnv({
  lang = 'zh',
  uid = 'u1',
  fixedIso = '2026-11-20T12:00:00Z', // 2026-11-20 is Friday (day 5: workout day on [1,3,5]; 2026-11-21 Saturday: rest day)
  store = null,
  initialDocs = {},
  localStorage = null,
  standaloneMatchMedia = false,
  navigatorStandalone = false
} = {}) {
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

  const memStore = store || makeMemoryStore(initialDocs);
  const ls = localStorage || makeStorage({ 'bj-lang': lang });
  const ss = makeStorage({});
  const docListeners = {};
  const toasts = [];
  const announcements = [];
  const focused = [];
  const scrolled = [];
  const scrollToCalls = [];
  const liveInputs = new Map();

  const appEl = { id: 'app', innerHTML: '', contains: () => false };
  const tabsEl = { id: 'tabs', innerHTML: '', hidden: true, setAttribute() {} };
  const toastEl = {
    id: 'toast',
    _text: '',
    hidden: true,
    get textContent() { return this._text; },
    set textContent(v) { this._text = String(v); if (this._text) toasts.push(this._text); }
  };
  const srEl = {
    id: 'sr-status',
    _text: '',
    get textContent() { return this._text; },
    set textContent(v) { this._text = String(v); if (this._text) announcements.push(this._text); }
  };
  const setupErrEl = { id: 'setup-err', hidden: true, textContent: '' };

  function makeMockNode(id) {
    const existing = liveInputs.get(id);
    if (existing) return existing;
    const escId = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const tagMatch = appEl.innerHTML.match(new RegExp(`<[^>]+\\bid="${escId}"[^>]*>`));
    const valMatch = tagMatch ? tagMatch[0].match(/\bvalue="([^"]*)"/) : null;
    const initVal = valMatch ? valMatch[1] : '';
    const node = {
      id,
      value: initVal,
      defaultValue: initVal,
      dataset: {},
      disabled: false,
      focus() { focused.push('#' + id); },
      scrollIntoView(opts) { scrolled.push({ id: '#' + id, opts }); }
    };
    return node;
  }

  function hasIdInHtml(id) {
    return new RegExp(`\\bid="${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`).test(appEl.innerHTML);
  }

  function querySelector(sel) {
    if (sel === '#app') return appEl;
    if (sel === '#tabs') return tabsEl;
    if (sel === '#toast') return toastEl;
    if (sel === '#sr-status') return srEl;
    if (sel === '#setup-err') return setupErrEl;
    if (sel.startsWith('#')) {
      const id = sel.slice(1);
      if (liveInputs.has(id) && hasIdInHtml(id)) return liveInputs.get(id);
      if (hasIdInHtml(id)) return makeMockNode(id);
      return null;
    }
    if (sel === 'input[name="mtype"]:checked') {
      const m = appEl.innerHTML.match(/name="mtype"\s+value="([^"]+)"\s+checked/);
      return m ? { value: m[1] } : null;
    }
    const actMatch = sel.match(/^\[data-act="([^"]+)"\](?:\[data-v="([^"]+)"\])?$/);
    if (actMatch) {
      const [, act, dv] = actMatch;
      const re = dv != null
        ? new RegExp(`data-act="${act}"[^>]*data-v="${dv}"|data-v="${dv}"[^>]*data-act="${act}"`)
        : new RegExp(`data-act="${act}"`);
      if (re.test(appEl.innerHTML)) {
        return {
          focus() { focused.push(sel); },
          scrollIntoView(opts) { scrolled.push({ id: sel, opts }); }
        };
      }
    }
    return null;
  }

  const document = {
    documentElement: { lang: lang === 'en' ? 'en' : 'zh-CN' },
    title: '',
    activeElement: null,
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
    querySelector,
    querySelectorAll() { return []; },
    getElementById: id => querySelector('#' + id),
    createElement(tag) { return { tagName: tag.toUpperCase(), className: '', textContent: '' }; }
  };

  const window = {
    location: { href: `http://127.0.0.1/?lang=${lang}`, search: `?lang=${lang}`, hostname: '127.0.0.1', reload() {}, replace() {} },
    scrollTo(x, y) { scrollToCalls.push([x, y]); },
    matchMedia(q) {
      if (q === '(display-mode: standalone)') return { matches: !!standaloneMatchMedia };
      return { matches: false };
    },
    addEventListener() {},
    ritual: { hosted: true, logout: async () => {} }
  };

  const navigator = {
    userAgent: 'node-test',
    languages: [lang === 'en' ? 'en-US' : 'zh-CN'],
    standalone: !!navigatorStandalone
  };

  const ctx = vm.createContext({
    window,
    document,
    location: window.location,
    localStorage: ls,
    sessionStorage: ss,
    navigator,
    FormData: class {
      constructor(form) { this._data = form._data || {}; }
      get(k) { const v = this._data[k]; return Array.isArray(v) ? v[0] : (v ?? null); }
      getAll(k) { const v = this._data[k]; return Array.isArray(v) ? v : (v != null ? [v] : []); }
    },
    URL,
    Date: MockDate,
    Math,
    JSON,
    Object,
    Array,
    Set,
    Map,
    Promise,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    AbortController,
    encodeURIComponent,
    decodeURIComponent,
    isNaN,
    parseFloat,
    parseInt,
    console: { ...console, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  });

  vm.runInContext(script, ctx);
  ctx.__store = memStore;
  vm.runInContext(`
    storageUser = ${JSON.stringify(uid)};
    S.uid = ${JSON.stringify(uid)};
    S.cloud = true;
    S.store = __store;
    S.ready = true;
  `, ctx);

  async function click(act, v) {
    const btn = {
      dataset: { act, ...(v !== undefined ? { v: String(v) } : {}) },
      disabled: false,
      closest(sel) { return sel === '[data-act]' ? btn : null; }
    };
    for (const fn of docListeners.click || []) await fn({ target: btn });
    return btn;
  }

  function setInput(id, value, dataset = {}) {
    const node = {
      id,
      value: String(value),
      dataset,
      disabled: false,
      focus() { focused.push('#' + id); },
      scrollIntoView(opts) { scrolled.push({ id: '#' + id, opts }); }
    };
    liveInputs.set(id, node);
    for (const fn of docListeners.input || []) fn({ target: node });
    return node;
  }

  async function submitForm(data) {
    const btn = { disabled: false };
    await vm.runInContext('submitSetup', ctx)({
      _data: data,
      querySelector: () => btn
    });
  }

  return {
    ctx,
    store: memStore,
    localStorage: ls,
    appEl,
    tabsEl,
    toasts,
    announcements,
    focused,
    scrolled,
    scrollToCalls,
    click,
    setInput,
    submitForm,
    async loadAndRender() {
      await vm.runInContext('loadAll()', ctx);
      vm.runInContext('render()', ctx);
    }
  };
}

const BASE_SETUP_DATA = {
  sex: 'm',
  age: '28',
  height: '176',
  weight: '72',
  bf: '15',
  steps: '9500',
  exp: 'new',
  stage: 'cut',
  trainDays: ['1', '3', '5'],
  slot: 'eve',
  equipment: 'gym',
  injuries: [],
  injNote: '',
  supps: ['creatine', 'protein']
};

test('1. Brand-new setup sets guideDismissed=false and renders Quick Start at 1/4 in zh and en', async () => {
  for (const lang of ['zh', 'en']) {
    const env = mountEnv({ lang });
    await env.loadAndRender();
    assert.equal(vm.runInContext('S.profile', env.ctx), null);

    await env.submitForm(BASE_SETUP_DATA);

    const profile = await env.store.get('app/profile');
    assert.equal(profile.guideDismissed, false, `brand-new setup should set guideDismissed=false (${lang})`);
    assert.equal(vm.runInContext('S.tab', env.ctx), 'today');
    assert.equal(vm.runInContext('isQuickstartVisible()', env.ctx), true);
    assert.equal(vm.runInContext('quickstartDoneCount()', env.ctx), 1);

    const html = env.appEl.innerHTML;
    assert.match(html, /id="quickstart-card"/);
    assert.match(html, /role="progressbar"[^>]*aria-valuemin="0"[^>]*aria-valuemax="4"[^>]*aria-valuenow="1"/);
    assert.match(html, /1 \/ 4/);
    assert.match(html, /class="qs-next"[^>]*data-qs-next="checkin"/);
    assert.match(html, /id="qs-weight"[^>]*value="72"/);
    assert.match(html, /data-act="qs-save-weight"/);
    assert.match(html, /data-act="qs-go-checkin"/);
    assert.doesNotMatch(html, /data-act="qs-go-meal"/, 'only the active spotlight step renders a CTA');
    assert.doesNotMatch(html, /data-act="qs-go-workout"/, 'future steps render compact preview lines without competing buttons');
    assert.match(html, /class="qs-mini-steps"/);
    assert.match(html, /id="qs-tip-feedback"/);
    assert.match(html, /id="qs-tip-a2hs"/);
    // Roadmap icons must be non-interactive status indicators, not buttons/checkboxes
    assert.doesNotMatch(html, /<input[^>]*class="qs-mini-icon"|<button[^>]*class="qs-mini-icon"/);

    if (lang === 'zh') {
      assert.match(html, /新手快速上手/);
      assert.match(html, /今日开张：先打个卡，记下起始体重/);
      assert.match(html, /确认打卡/);
      assert.match(html, /去填完整打卡（步数 \/ 睡眠）↓/);
      assert.match(html, /生成专属训练与饮食计划/);
      assert.match(html, /记第一顿饮食/);
      assert.match(html, /记一次训练或有氧/);
    } else {
      assert.match(html, /Quick Start/);
      assert.match(html, /Start today: log your starting weight/);
      assert.match(html, /Log weight/);
      assert.match(html, /Full check-in \(steps \/ sleep\) ↓/);
      assert.match(html, /Build your baseline plan/);
      assert.match(html, /Log your first meal/);
      assert.match(html, /Log a workout or cardio session/);
      // Zero CJK leakage in rendered Quick Start card in English mode
      const qsHtml = html.match(/<section[^>]*id="quickstart-card"[\s\S]*?<\/section>/)?.[0] || '';
      assert.ok(qsHtml.length > 0);
      assert.doesNotMatch(qsHtml, CJK_RE, 'English Quick Start card must not leak Chinese');
    }
  }
});

test('2. Persistence across reload, cloud+local dismissal, and Me reopen flow', async () => {
  const sharedStore = makeMemoryStore();
  const sharedLs = makeStorage({ 'bj-lang': 'zh' });

  // First session: complete setup, verify visible
  const s1 = mountEnv({ store: sharedStore, localStorage: sharedLs });
  await s1.submitForm(BASE_SETUP_DATA);
  assert.match(s1.appEl.innerHTML, /id="quickstart-card"/);

  // Reload without dismissing: must remain visible
  const s2 = mountEnv({ store: sharedStore, localStorage: sharedLs });
  await s2.loadAndRender();
  assert.equal(vm.runInContext('isQuickstartVisible()', s2.ctx), true);
  assert.match(s2.appEl.innerHTML, /id="quickstart-card"/);

  // Go to Me while visible: reopen button must NOT appear
  await s2.click('tab', 'me');
  assert.doesNotMatch(s2.appEl.innerHTML, /data-act="qs-reopen"/);

  // Return to Today and dismiss
  await s2.click('tab', 'today');
  await s2.click('qs-dismiss');
  assert.equal(vm.runInContext('isQuickstartVisible()', s2.ctx), false);
  assert.doesNotMatch(s2.appEl.innerHTML, /id="quickstart-card"/);
  assert.equal((await sharedStore.get('app/profile')).guideDismissed, true);
  assert.equal(sharedLs.getItem('bj-user:u1:bj-guide-pending'), null, 'pending intent cleared after successful cloud sync');
  assert.ok(s2.toasts.some(m => m.includes('已收起新手指引')), 'dismiss toast should be shown');
  assert.ok(s2.announcements.some(m => m.includes('已收起新手指引')), 'dismiss announcement should be spoken');

  // Reload after dismiss: must stay hidden even on a fresh browser (empty localStorage)
  const s3 = mountEnv({ store: sharedStore, localStorage: makeStorage({ 'bj-lang': 'zh' }) });
  await s3.loadAndRender();
  assert.equal(vm.runInContext('isQuickstartVisible()', s3.ctx), false);
  assert.doesNotMatch(s3.appEl.innerHTML, /id="quickstart-card"/);

  // Open Me: reopen button IS visible under 纲领与帮助
  await s3.click('tab', 'me');
  assert.match(s3.appEl.innerHTML, /纲领与帮助/);
  assert.match(s3.appEl.innerHTML, /data-act="qs-reopen"/);
  assert.match(s3.appEl.innerHTML, /重新打开新手指引/);

  // Click reopen: sets guideDismissed=false in cloud, clears pending after sync, jumps to Today, focuses #qs-heading
  s3.focused.length = 0;
  await s3.click('qs-reopen');
  assert.equal(vm.runInContext('S.tab', s3.ctx), 'today');
  assert.equal(vm.runInContext('isQuickstartVisible()', s3.ctx), true);
  assert.equal((await sharedStore.get('app/profile')).guideDismissed, false);
  assert.equal(s3.localStorage.getItem('bj-user:u1:bj-guide-pending'), null);
  assert.match(s3.appEl.innerHTML, /id="quickstart-card"/);
  assert.ok(s3.focused.includes('#qs-heading'), `expected focus on #qs-heading, got ${JSON.stringify(s3.focused)}`);
  assert.ok(s3.scrollToCalls.some(([x, y]) => x === 0 && y === 0), 'reopen should scroll to top');

  // Reload after reopen: remains visible
  const s4 = mountEnv({ store: sharedStore, localStorage: makeStorage({ 'bj-lang': 'zh' }) });
  await s4.loadAndRender();
  assert.equal(vm.runInContext('isQuickstartVisible()', s4.ctx), true);
  assert.match(s4.appEl.innerHTML, /id="quickstart-card"/);
});

test('3a. Live auto-progression 1/4 -> 2/4 (checkin) -> 3/4 (meal) -> 4/4 celebration (strength workout)', async () => {
  const env = mountEnv({ lang: 'zh', fixedIso: '2026-11-20T12:00:00Z' }); // Friday workout day
  await env.submitForm(BASE_SETUP_DATA);
  assert.equal(vm.runInContext('quickstartDoneCount()', env.ctx), 1);
  assert.match(env.appEl.innerHTML, /1 \/ 4/);

  // Step 2: Save check-in -> 2/4
  env.setInput('c-weight', '71.8');
  env.setInput('c-steps', '9200');
  await env.click('save-checkin');
  assert.equal(vm.runInContext('quickstartDoneCount()', env.ctx), 2);
  assert.match(env.appEl.innerHTML, /2 \/ 4/);
  assert.doesNotMatch(env.appEl.innerHTML, /data-act="qs-go-checkin"/);
  assert.match(env.appEl.innerHTML, /data-act="qs-go-meal"/);

  // Step 3: Add a meal -> 3/4
  await env.click('tab', 'food');
  env.setInput('m-text', '鸡胸肉糙米饭');
  env.setInput('mf-kcal', '550', { mf: 'kcal' });
  env.setInput('mf-protein', '45', { mf: 'protein' });
  await env.click('add-meal', 'manual');
  await env.click('tab', 'today');
  assert.equal(vm.runInContext('quickstartDoneCount()', env.ctx), 3);
  assert.match(env.appEl.innerHTML, /3 \/ 4/);
  assert.doesNotMatch(env.appEl.innerHTML, /data-act="qs-go-meal"/);
  assert.match(env.appEl.innerHTML, /data-act="qs-go-workout"/);

  // Step 4: Save a strength workout -> 4/4 celebration state
  vm.runInContext(`
    const pl = planFor(S.date), dr = getDraft(S.date, pl);
    dr.exercises[0].sets[0] = { w: "60", r: "6" };
    persistDrafts();
  `, env.ctx);
  await env.click('save-workout');
  assert.equal(vm.runInContext('quickstartDoneCount()', env.ctx), 4);
  assert.equal(vm.runInContext('isQuickstartVisible()', env.ctx), true, 'celebration state stays visible until dismissed');
  assert.match(env.appEl.innerHTML, /4 \/ 4/);
  assert.match(env.appEl.innerHTML, /qs-celebrate/);
  assert.match(env.appEl.innerHTML, /上手完成！你已跑通全部核心流程/);
  assert.match(env.appEl.innerHTML, /知道了，关闭指引/);
  assert.doesNotMatch(env.appEl.innerHTML, /qs-mini-steps/, 'celebration state replaces compact roadmap');
  assert.doesNotMatch(env.appEl.innerHTML, /qs-next/, 'celebration state replaces next-step spotlight');
});

test('3b. Cardio session on a rest day also completes step 4 and triggers 4/4 celebration (including pre-existing <4 user)', async () => {
  const initialDocs = {
    'app/profile': {
      sex: 'm', age: 28, height: 176, weight: 72, bf: 15, steps: 9500,
      exp: 'new', stage: 'cut', trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-11-18', injuries: [], supps: []
      // guideDismissed omitted (pre-existing recent sign-up with < 4 steps)
    },
    'days/2026-11-20': {
      date: '2026-11-20',
      checkin: { weight: 71.9, steps: 8800 },
      meals: [{ id: 'm1', type: '午餐', text: 'Chicken bowl', est: { kcal: 600, protein: 45, carbs: 60, fat: 15 } }]
    }
  };
  // 2026-11-21 is Saturday -> rest day
  const env = mountEnv({ lang: 'en', fixedIso: '2026-11-21T12:00:00Z', initialDocs });
  await env.loadAndRender();

  assert.equal(vm.runInContext('S.guideVeteranAutoHide', env.ctx), false);
  assert.equal(vm.runInContext('isQuickstartVisible()', env.ctx), true);
  assert.equal(vm.runInContext('quickstartDoneCount()', env.ctx), 3);
  assert.match(env.appEl.innerHTML, /No Lifting Today/);

  // Log a cardio session on rest day
  await env.click('cardio-open');
  await env.click('cardio-type', 'incline_walk');
  await env.click('cardio-min', '30');
  await env.click('cardio-save');

  assert.equal(vm.runInContext('quickstartDoneCount()', env.ctx), 4);
  assert.equal(vm.runInContext('S.guideVeteranAutoHide', env.ctx), false, 'completing 4th step live must NOT retroactively auto-hide');
  assert.equal(vm.runInContext('isQuickstartVisible()', env.ctx), true);
  assert.match(env.appEl.innerHTML, /4 \/ 4/);
  assert.match(env.appEl.innerHTML, /All set! You&#39;ve got the daily loop down|All set! You've got the daily loop down/);
  assert.match(env.appEl.innerHTML, /Got it, dismiss/);
});

test('4. Quick-jump CTAs switch date/tab & focus target; temporary collapse saves no cloud write and preserves live drafts', async () => {
  const env = mountEnv({ lang: 'zh', fixedIso: '2026-11-20T12:00:00Z' });
  await env.submitForm(BASE_SETUP_DATA);

  // Navigate to a past date first
  await env.click('date', '-1');
  assert.equal(vm.runInContext('S.date', env.ctx), '2026-11-19');

  // 4a. qs-go-checkin resets to today, scrolls and focuses #c-weight
  env.focused.length = 0;
  env.scrolled.length = 0;
  await env.click('qs-go-checkin');
  assert.equal(vm.runInContext('S.date', env.ctx), '2026-11-20');
  assert.ok(env.focused.includes('#c-weight'), `expected #c-weight focus, got ${JSON.stringify(env.focused)}`);
  assert.ok(env.scrolled.some(s => s.id === '#c-weight'), 'expected scrollIntoView on #c-weight');

  // 4b. qs-go-workout on another date resets to today, scrolls to #today-plan-card and focuses #today-plan-heading
  await env.click('date', '-1');
  env.focused.length = 0;
  env.scrolled.length = 0;
  await env.click('qs-go-workout');
  assert.equal(vm.runInContext('S.date', env.ctx), '2026-11-20');
  assert.ok(env.scrolled.some(s => s.id === '#today-plan-card'), 'expected scrollIntoView on #today-plan-card');
  assert.ok(env.focused.includes('#today-plan-heading'), `expected #today-plan-heading focus, got ${JSON.stringify(env.focused)}`);

  // 4c. Temporary collapse preserves live cardio & checkin drafts and performs ZERO cloud writes
  await env.click('cardio-open');
  env.setInput('cardio-minutes', '35', { cardio: 'minutes' });
  env.setInput('cardio-note', '坡度12', { cardio: 'note' });
  env.setInput('c-weight', '71.4');
  const writesBeforeCollapse = env.store.writes.length;

  await env.click('qs-toggle');
  assert.equal(vm.runInContext('S.guideCollapsed', env.ctx), true);
  assert.equal(env.store.writes.length, writesBeforeCollapse, 'collapsing Quick Start must not write to cloud');
  assert.match(env.appEl.innerHTML, /id="qs-toggle"[^>]*aria-expanded="false"/);
  assert.doesNotMatch(env.appEl.innerHTML, /id="qs-body"/);
  // Live drafts still preserved
  assert.equal(vm.runInContext('S.cardioDraft[S.date].minutes', env.ctx), '35');
  assert.equal(vm.runInContext('S.cardioDraft[S.date].note', env.ctx), '坡度12');
  assert.equal(vm.runInContext('S.cfill[S.date].weight', env.ctx), '71.4');

  // Expand back
  await env.click('qs-toggle');
  assert.equal(vm.runInContext('S.guideCollapsed', env.ctx), false);
  assert.match(env.appEl.innerHTML, /id="qs-toggle"[^>]*aria-expanded="true"/);
  assert.match(env.appEl.innerHTML, /id="qs-body"/);

  // 4d. qs-go-meal syncs live cardio inputs, resets empty past date to today, switches to food tab & focuses #m-text
  env.setInput('cardio-minutes', '42', { cardio: 'minutes' });
  await env.click('date', '-1'); // 2026-11-19 has no meals
  env.focused.length = 0;
  await env.click('qs-go-meal');
  assert.equal(vm.runInContext('S.tab', env.ctx), 'food');
  assert.equal(vm.runInContext('S.date', env.ctx), '2026-11-20');
  assert.ok(env.focused.includes('#m-text'), `expected #m-text focus, got ${JSON.stringify(env.focused)}`);
  assert.equal(vm.runInContext('S.cardioDraft["2026-11-20"].minutes', env.ctx), '42');
});

test('5. Pre-existing veteran user auto-hides at loadAll(), while Me reopen explicitly shows it across reloads', async () => {
  const sharedStore = makeMemoryStore({
    'app/profile': {
      sex: 'm', age: 30, height: 178, weight: 74, bf: 14, steps: 9500,
      exp: 'mid', stage: 'cut', trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-10-01', injuries: [], supps: []
      // guideDismissed omitted (pre-existing veteran account)
    },
    'days/2026-11-18': {
      date: '2026-11-18',
      checkin: { weight: 73.5, steps: 9500 },
      meals: [{ id: 'm1', type: '午餐', text: '鸡腿饭', est: { kcal: 700, protein: 45, carbs: 70, fat: 20 } }],
      workout: { key: 'push', slot: 'eve', done: true, exercises: [] }
    }
  });

  const s1 = mountEnv({ lang: 'zh', store: sharedStore });
  await s1.loadAndRender();
  assert.equal(vm.runInContext('S.profile.guideDismissed', s1.ctx), undefined);
  assert.equal(vm.runInContext('quickstartDoneCount()', s1.ctx), 4);
  assert.equal(vm.runInContext('S.guideVeteranAutoHide', s1.ctx), true);
  assert.equal(vm.runInContext('isQuickstartVisible()', s1.ctx), false);
  assert.doesNotMatch(s1.appEl.innerHTML, /id="quickstart-card"/);

  // Veteran sees reopen button in Me
  await s1.click('tab', 'me');
  assert.match(s1.appEl.innerHTML, /data-act="qs-reopen"/);

  // Clicking reopen shows Quick Start and persists guideDismissed=false
  await s1.click('qs-reopen');
  assert.equal(vm.runInContext('S.tab', s1.ctx), 'today');
  assert.equal(vm.runInContext('S.guideVeteranAutoHide', s1.ctx), false);
  assert.equal(vm.runInContext('isQuickstartVisible()', s1.ctx), true);
  assert.equal((await sharedStore.get('app/profile')).guideDismissed, false);
  assert.match(s1.appEl.innerHTML, /id="quickstart-card"/);

  // Reload: now stays visible because guideDismissed is explicitly false
  const s2 = mountEnv({ lang: 'zh', store: sharedStore });
  await s2.loadAndRender();
  assert.equal(vm.runInContext('S.guideVeteranAutoHide', s2.ctx), false);
  assert.equal(vm.runInContext('isQuickstartVisible()', s2.ctx), true);
  assert.match(s2.appEl.innerHTML, /id="quickstart-card"/);
});

test('6. Standalone PWA mode hides Add-to-Home-Screen tip while keeping Feedback tip', async () => {
  // Normal browser: shows both tips
  const webEnv = mountEnv({ lang: 'zh' });
  await webEnv.submitForm(BASE_SETUP_DATA);
  assert.match(webEnv.appEl.innerHTML, /id="qs-tip-feedback"/);
  assert.match(webEnv.appEl.innerHTML, /id="qs-tip-a2hs"/);

  // display-mode: standalone via matchMedia
  const pwaMatch = mountEnv({ lang: 'zh', standaloneMatchMedia: true });
  await pwaMatch.submitForm(BASE_SETUP_DATA);
  assert.match(pwaMatch.appEl.innerHTML, /id="qs-tip-feedback"/);
  assert.doesNotMatch(pwaMatch.appEl.innerHTML, /id="qs-tip-a2hs"/);

  // iOS navigator.standalone === true
  const iosPwa = mountEnv({ lang: 'en', navigatorStandalone: true });
  await iosPwa.submitForm(BASE_SETUP_DATA);
  assert.match(iosPwa.appEl.innerHTML, /id="qs-tip-feedback"/);
  assert.doesNotMatch(iosPwa.appEl.innerHTML, /id="qs-tip-a2hs"/);
});

test('7. Editing profile preserves guideDismissed; dismiss/reopen never pollutes profileHistory or adjustLog; migrateProfile sanitizes tri-state', async () => {
  const env = mountEnv({ lang: 'zh' });
  await env.submitForm(BASE_SETUP_DATA);

  // Dismiss Quick Start
  await env.click('qs-dismiss');
  assert.equal((await env.store.get('app/profile')).guideDismissed, true);
  assert.equal((await env.store.list('profileHistory')).length, 0, 'dismissing must not create profileHistory');
  assert.deepEqual((await env.store.get('app/profile')).adjustLog, [], 'dismissing must not create adjustLog');

  // Edit profile via submitSetup: must preserve guideDismissed=true and NOT mention guideDismissed in profileHistory
  await env.click('tab', 'me');
  await env.click('edit');
  await env.submitForm({ ...BASE_SETUP_DATA, weight: '71' });
  const afterEdit = await env.store.get('app/profile');
  assert.equal(afterEdit.guideDismissed, true, 'editing profile must preserve guideDismissed=true');
  assert.equal(afterEdit.weight, 71);
  const ph = await env.store.list('profileHistory');
  assert.equal(ph.length, 1);
  assert.ok(!ph[0].data.changes.some(c => /guide|指引/i.test(c)), 'profileDiff must ignore guideDismissed');

  // Reopen and verify no profileHistory / adjustLog pollution
  await env.click('tab', 'me');
  await env.click('qs-reopen');
  assert.equal((await env.store.get('app/profile')).guideDismissed, false);
  assert.equal((await env.store.list('profileHistory')).length, 1, 'reopening must not create profileHistory');
  assert.deepEqual((await env.store.get('app/profile')).adjustLog, [], 'reopening must not create adjustLog');

  // Edit profile while guideDismissed=false: preserves false
  await env.click('tab', 'me');
  await env.click('edit');
  await env.submitForm({ ...BASE_SETUP_DATA, weight: '70.5' });
  assert.equal((await env.store.get('app/profile')).guideDismissed, false, 'editing profile must preserve guideDismissed=false');

  // migrateProfile tri-state sanitization
  const tri = vm.runInContext(`({
    t: migrateProfile({ guideDismissed: true }).guideDismissed,
    f: migrateProfile({ guideDismissed: false }).guideDismissed,
    u: migrateProfile({}).guideDismissed,
    badStr: migrateProfile({ guideDismissed: "yes" }).guideDismissed,
    badNull: migrateProfile({ guideDismissed: null }).guideDismissed,
    hasBadKey: "guideDismissed" in migrateProfile({ guideDismissed: 1 })
  })`, env.ctx);
  assert.equal(tri.t, true);
  assert.equal(tri.f, false);
  assert.equal(tri.u, undefined);
  assert.equal(tri.badStr, undefined);
  assert.equal(tri.badNull, undefined);
  assert.equal(tri.hasBadKey, false);

  // Logout clears user-scoped pending localStorage intent & memory flags
  env.store.failProfileWrites = true;
  await env.click('qs-dismiss');
  env.store.failProfileWrites = false;
  vm.runInContext('S.guideCollapsed = true; S.guideVeteranAutoHide = true;', env.ctx);
  const pendingBeforeLogout = JSON.parse(env.localStorage.getItem('bj-user:u1:bj-guide-pending'));
  assert.equal(pendingBeforeLogout.state, 'dismissed');
  assert.ok(typeof pendingBeforeLogout.id === 'string' && pendingBeforeLogout.id.length > 0);
  await env.click('logout');
  assert.equal(env.localStorage.getItem('bj-user:u1:bj-guide-pending'), null, 'logout must clear user-scoped guide pending intent');
  assert.equal(vm.runInContext('S.guideCollapsed', env.ctx), false);
  assert.equal(vm.runInContext('S.guideVeteranAutoHide', env.ctx), false);
});

test('8. Failed cloud writes preserve pending dismiss and reopen choices across reloads and flush when writes recover', async () => {
  const sharedStore = makeMemoryStore();
  const sharedLs = makeStorage({ 'bj-lang': 'zh' });
  const readLsPending = () => {
    const raw = sharedLs.getItem('bj-user:u1:bj-guide-pending');
    return raw ? JSON.parse(raw) : null;
  };

  // 8a. Brand-new account (cloud guideDismissed: false) -> failed qs-dismiss -> reload keeps hidden -> recovery flushes to cloud
  const s1 = mountEnv({ store: sharedStore, localStorage: sharedLs });
  await s1.submitForm(BASE_SETUP_DATA);
  assert.equal((await sharedStore.get('app/profile')).guideDismissed, false);

  sharedStore.failProfileWrites = true;
  await s1.click('qs-dismiss');
  assert.equal(vm.runInContext('isQuickstartVisible()', s1.ctx), false, 'UI stays dismissed despite failed write');
  assert.doesNotMatch(s1.appEl.innerHTML, /id="quickstart-card"/);
  assert.equal((await sharedStore.get('app/profile')).guideDismissed, false, 'cloud still has stale false');
  assert.equal(readLsPending()?.state, 'dismissed');
  assert.ok(typeof readLsPending()?.id === 'string' && readLsPending().id.length > 0);

  // Reload while cloud still has guideDismissed: false AND writes still fail
  const s2 = mountEnv({ store: sharedStore, localStorage: sharedLs });
  await s2.loadAndRender();
  await new Promise(r => setImmediate(r));
  assert.equal(vm.runInContext('isQuickstartVisible()', s2.ctx), false, 'pending dismiss must override explicit cloud guideDismissed=false on reload');
  assert.doesNotMatch(s2.appEl.innerHTML, /id="quickstart-card"/);
  assert.equal(readLsPending()?.state, 'dismissed', 'pending flag stays until cloud write succeeds');

  // Writes recover -> reload flushes guideDismissed: true to cloud and clears pending key
  sharedStore.failProfileWrites = false;
  const s3 = mountEnv({ store: sharedStore, localStorage: sharedLs });
  await s3.loadAndRender();
  await new Promise(r => setImmediate(r));
  assert.equal(vm.runInContext('isQuickstartVisible()', s3.ctx), false);
  assert.equal((await sharedStore.get('app/profile')).guideDismissed, true, 'background flush persisted dismiss to cloud');
  assert.equal(sharedLs.getItem('bj-user:u1:bj-guide-pending'), null, 'pending flag cleared once flush succeeded');

  // Fresh device (empty localStorage) now sees cloud guideDismissed: true
  const s3Fresh = mountEnv({ store: sharedStore, localStorage: makeStorage({ 'bj-lang': 'zh' }) });
  await s3Fresh.loadAndRender();
  assert.equal(vm.runInContext('isQuickstartVisible()', s3Fresh.ctx), false);

  // 8b. Dismissed account (cloud guideDismissed: true) -> failed qs-reopen -> reload keeps open -> recovery flushes to cloud
  sharedStore.failProfileWrites = true;
  await s3.click('tab', 'me');
  assert.match(s3.appEl.innerHTML, /data-act="qs-reopen"/);
  await s3.click('qs-reopen');
  assert.equal(vm.runInContext('S.tab', s3.ctx), 'today');
  assert.equal(vm.runInContext('isQuickstartVisible()', s3.ctx), true, 'UI stays open despite failed reopen write');
  assert.match(s3.appEl.innerHTML, /id="quickstart-card"/);
  assert.equal((await sharedStore.get('app/profile')).guideDismissed, true, 'cloud still has stale true');
  assert.equal(readLsPending()?.state, 'open');

  // Reload while cloud still has guideDismissed: true AND writes still fail
  const s4 = mountEnv({ store: sharedStore, localStorage: sharedLs });
  await s4.loadAndRender();
  await new Promise(r => setImmediate(r));
  assert.equal(vm.runInContext('isQuickstartVisible()', s4.ctx), true, 'pending open must override explicit cloud guideDismissed=true on reload');
  assert.match(s4.appEl.innerHTML, /id="quickstart-card"/);
  assert.equal(readLsPending()?.state, 'open');

  // Writes recover -> reload flushes guideDismissed: false to cloud and clears pending key
  sharedStore.failProfileWrites = false;
  const s5 = mountEnv({ store: sharedStore, localStorage: sharedLs });
  await s5.loadAndRender();
  await new Promise(r => setImmediate(r));
  assert.equal(vm.runInContext('isQuickstartVisible()', s5.ctx), true);
  assert.equal((await sharedStore.get('app/profile')).guideDismissed, false, 'background flush persisted reopen to cloud');
  assert.equal(sharedLs.getItem('bj-user:u1:bj-guide-pending'), null, 'pending flag cleared once reopen flush succeeded');

  // Fresh device now sees cloud guideDismissed: false
  const s5Fresh = mountEnv({ store: sharedStore, localStorage: makeStorage({ 'bj-lang': 'zh' }) });
  await s5Fresh.loadAndRender();
  assert.equal(vm.runInContext('isQuickstartVisible()', s5Fresh.ctx), true);
  assert.match(s5Fresh.appEl.innerHTML, /id="quickstart-card"/);

  // 8c. Legacy bare string pending intent is normalized cleanly and cleared with zero extra writes if cloud already matches
  sharedLs.setItem('bj-user:u1:bj-guide-pending', '"open"');
  const writesBefore = sharedStore.writes.length;
  const s6 = mountEnv({ store: sharedStore, localStorage: sharedLs });
  await s6.loadAndRender();
  await new Promise(r => setImmediate(r));
  assert.equal(sharedLs.getItem('bj-user:u1:bj-guide-pending'), null);
  assert.equal(sharedStore.writes.length, writesBefore, 'no redundant write when cloud already matches pending intent');
});

test('9. Strict record validation ignores empty/malformed checkin, meal, workout, and cardio entries while supporting valid partial records', async () => {
  // Unmarked pre-existing account with empty/malformed records must stay at 1/4 and NOT auto-hide
  const malformedDocs = {
    'app/profile': {
      sex: 'm', age: 29, height: 176, weight: 72, bf: 15, steps: 9500,
      exp: 'new', stage: 'cut', trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-11-01', injuries: [], supps: []
    },
    'days/2026-11-18': {
      date: '2026-11-18',
      checkin: {},
      meals: [{}],
      workout: { done: 'false' },
      cardio: [{}]
    },
    'days/2026-11-19': {
      date: '2026-11-19',
      checkin: { weight: '', steps: null, sleep: '   ', bf: true, waist: NaN, foo: 'bar' },
      meals: [null, 'bad', [], { name: '   ', text: '' }, { photo: '../evil', thumb: 'javascript:alert(1)', est: {} }],
      workout: { done: 1 },
      cardio: [{ type: 'unknown', minutes: 20 }, { type: 'other', minutes: 15, customName: '   ' }]
    }
  };
  const env = mountEnv({ lang: 'zh', initialDocs: malformedDocs });
  await env.loadAndRender();

  assert.equal(vm.runInContext('quickstartDoneCount()', env.ctx), 1, 'empty/malformed records must not increment onboarding completion');
  assert.equal(vm.runInContext('S.guideVeteranAutoHide', env.ctx), false, 'malformed records must not trigger veteran auto-hide');
  assert.equal(vm.runInContext('isQuickstartVisible()', env.ctx), true);
  assert.match(env.appEl.innerHTML, /1 \/ 4/);

  // Unit-check each validator predicate directly across valid & invalid cases
  const checks = vm.runInContext(`({
    // Check-in: reject invalid, accept partial valid (sleep-only, steps-only, waist-only, bf-only, weight-only)
    cEmpty: hasSavedCheckin({ checkin: {} }),
    cArr: hasSavedCheckin({ checkin: [] }),
    cNull: hasSavedCheckin({ checkin: null }),
    cJunk: hasSavedCheckin({ checkin: { weight: "", steps: null, foo: "bar" } }),
    cBoolInf: hasSavedCheckin({ checkin: { weight: true, steps: Infinity } }),
    cSleepOnly: hasSavedCheckin({ checkin: { sleep: 7.5 } }),
    cStepsOnly: hasSavedCheckin({ checkin: { steps: 8000 } }),
    cWaistOnly: hasSavedCheckin({ checkin: { waist: 79.5 } }),
    cBfOnly: hasSavedCheckin({ checkin: { bf: 14.2 } }),
    cWeightStr: hasSavedCheckin({ checkin: { weight: "71.4" } }),

    // Meals: reject empty/malformed, accept text, name, est macros, top-level macros, safe photo/thumb
    mEmptyObj: hasSavedMeal({ meals: [{}] }),
    mNullBad: hasSavedMeal({ meals: [null, "bad", []] }),
    mBlank: hasSavedMeal({ meals: [{ name: "   ", text: "" }] }),
    mBadMedia: hasSavedMeal({ meals: [{ photo: "../bad", thumb: "javascript:alert(1)", est: { kcal: "" } }] }),
    mText: hasSavedMeal({ meals: [{ id: "m1", text: "鸡胸肉" }] }),
    mName: hasSavedMeal({ meals: [{ name: "Oats" }] }),
    mEstMacro: hasSavedMeal({ meals: [{ text: "", est: { kcal: 500 } }] }),
    mTopMacro: hasSavedMeal({ meals: [{ protein: 35 }] }),
    mPhotoOnly: hasSavedMeal({ meals: [{ text: "", photo: "blob_abc123" }] }),
    mThumbOnly: hasSavedMeal({ meals: [{ text: "", thumb: "data:image/jpeg;base64,AA==" }] }),

    // Workout / Cardio: strict boolean done === true OR valid sanitized cardio
    wStrFalse: hasSavedWorkoutOrCardio({ workout: { done: "false" } }),
    wStrTrue: hasSavedWorkoutOrCardio({ workout: { done: "true" } }),
    wNum1: hasSavedWorkoutOrCardio({ workout: { done: 1 } }),
    wZero: hasSavedWorkoutOrCardio({ workout: { done: 0 } }),
    wEmpty: hasSavedWorkoutOrCardio({ workout: {} }),
    wBadCardio: hasSavedWorkoutOrCardio({ cardio: [{ type: "bad", minutes: 30 }] }),
    wTrue: hasSavedWorkoutOrCardio({ workout: { done: true, exercises: [] } }),
    wValidCardio: hasSavedWorkoutOrCardio({ cardio: [{ type: "run", minutes: 20, intensity: "mod" }] })
  })`, env.ctx);

  assert.equal(checks.cEmpty, false);
  assert.equal(checks.cArr, false);
  assert.equal(checks.cNull, false);
  assert.equal(checks.cJunk, false);
  assert.equal(checks.cBoolInf, false);
  assert.equal(checks.cSleepOnly, true);
  assert.equal(checks.cStepsOnly, true);
  assert.equal(checks.cWaistOnly, true);
  assert.equal(checks.cBfOnly, true);
  assert.equal(checks.cWeightStr, true);

  assert.equal(checks.mEmptyObj, false);
  assert.equal(checks.mNullBad, false);
  assert.equal(checks.mBlank, false);
  assert.equal(checks.mBadMedia, false);
  assert.equal(checks.mText, true);
  assert.equal(checks.mName, true);
  assert.equal(checks.mEstMacro, true);
  assert.equal(checks.mTopMacro, true);
  assert.equal(checks.mPhotoOnly, true);
  assert.equal(checks.mThumbOnly, true);

  assert.equal(checks.wStrFalse, false);
  assert.equal(checks.wStrTrue, false);
  assert.equal(checks.wNum1, false);
  assert.equal(checks.wZero, false);
  assert.equal(checks.wEmpty, false);
  assert.equal(checks.wBadCardio, false);
  assert.equal(checks.wTrue, true);
  assert.equal(checks.wValidCardio, true);

  // Step-by-step live progression using valid partial check-in (sleep-only), photo-only meal, and boolean workout.done=true
  vm.runInContext(`S.days["2026-11-20"] = { date: "2026-11-20", checkin: { sleep: 7.5 }, meals: [] }; render();`, env.ctx);
  assert.equal(vm.runInContext('quickstartDoneCount()', env.ctx), 2);
  vm.runInContext(`S.days["2026-11-20"].meals.push({ id: "m-photo", text: "", photo: "blob_xyz99" }); render();`, env.ctx);
  assert.equal(vm.runInContext('quickstartDoneCount()', env.ctx), 3);
  vm.runInContext(`S.days["2026-11-20"].workout = { key: "push", done: true, exercises: [] }; render();`, env.ctx);
  assert.equal(vm.runInContext('quickstartDoneCount()', env.ctx), 4);
  assert.match(env.appEl.innerHTML, /4 \/ 4/);
});

test('10. Linearizable operation IDs prevent ABA races across rapid dismiss/reopen sequences and background flushes', async () => {
  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r));
  };
  const readPending = ctx => {
    const p = vm.runInContext('readGuidePending()', ctx);
    return p ? { state: p.state, id: p.id } : null;
  };

  // 10a. Exact 3-step ABA race (dismiss #1 -> reopen #2 -> dismiss #3):
  //      Sub-case 1: All 3 clicks happen before #1 resolves; #1 succeeds while #2 is superseded and #3 fails (network read/write outage).
  {
    const store = makeMemoryStore();
    const ls = makeStorage({ 'bj-lang': 'zh' });
    const env = mountEnv({ store, localStorage: ls });
    await env.submitForm(BASE_SETUP_DATA);

    let releaseFirst;
    let commitCall = 0;
    let failGetAfterFirst = false;
    const origGet = store.get.bind(store);
    store.get = async p => {
      if (failGetAfterFirst && p === 'app/profile') {
        const err = new Error('network');
        err.code = 'network';
        throw err;
      }
      return origGet(p);
    };
    store.onProfileCommit = () => {
      commitCall++;
      if (commitCall === 1) return new Promise(res => { releaseFirst = res; });
      const err = new Error('network');
      err.code = 'network';
      return Promise.reject(err);
    };

    const p1 = env.click('qs-dismiss');
    await flushMicrotasks();
    assert.equal(commitCall, 1, 'dismiss #1 commit is held in flight');
    const id1 = vm.runInContext('readGuidePending()?.id', env.ctx);

    await env.click('tab', 'me');
    const p2 = env.click('qs-reopen');
    const id2 = vm.runInContext('readGuidePending()?.id', env.ctx);
    assert.notEqual(id2, id1);

    const p3 = env.click('qs-dismiss');
    const id3 = vm.runInContext('readGuidePending()?.id', env.ctx);
    assert.notEqual(id3, id1);
    assert.notEqual(id3, id2);

    // Release #1 to succeed while network drops for subsequent #2/#3 operations
    failGetAfterFirst = true;
    releaseFirst();
    await Promise.all([p1, p2, p3]);
    await flushMicrotasks();

    const pendingAfter = readPending(env.ctx);
    assert.deepEqual(pendingAfter, { state: 'dismissed', id: id3 }, 'dismiss #1 ACK must NOT clear dismiss #3 pending marker');
    assert.equal(vm.runInContext('isQuickstartVisible()', env.ctx), false);
    assert.doesNotMatch(env.appEl.innerHTML, /id="quickstart-card"/);
  }

  //      Sub-case 2: #1 succeeds (cloud=true), #2 is held in commit -> #3 clicked -> #2 succeeds (cloud=false!) -> #3 fails!
  {
    const store = makeMemoryStore();
    const ls = makeStorage({ 'bj-lang': 'zh' });
    const env = mountEnv({ store, localStorage: ls });
    await env.submitForm(BASE_SETUP_DATA);

    // Dismiss #1 succeeds -> cloud guideDismissed = true
    await env.click('qs-dismiss');
    assert.equal((await store.get('app/profile')).guideDismissed, true);

    // Hold Reopen #2 commit open inside store.commit, then fail Dismiss #3
    let releaseSecond;
    let commitSeq = 0;
    store.onProfileCommit = () => {
      commitSeq++;
      if (commitSeq === 1) return new Promise(res => { releaseSecond = res; });
      const err = new Error('network');
      err.code = 'network';
      return Promise.reject(err);
    };

    await env.click('tab', 'me');
    const p2 = env.click('qs-reopen');
    await flushMicrotasks();
    assert.equal(commitSeq, 1, 'reopen #2 commit is held in flight');

    // Before #2 resolves, user clicks Dismiss #3
    const p3 = env.click('qs-dismiss');
    const id3 = vm.runInContext('readGuidePending()?.id', env.ctx);

    // Let #2 commit succeed (cloud becomes guideDismissed: false!) while #3 fails
    releaseSecond();
    await Promise.all([p2, p3]);
    await flushMicrotasks();

    assert.equal((await store.get('app/profile')).guideDismissed, false, 'cloud reflects #2 (false) since #3 failed');
    assert.deepEqual(readPending(env.ctx), { state: 'dismissed', id: id3 }, '#2 ACK must not clear #3 pending marker');
    assert.equal(vm.runInContext('isQuickstartVisible()', env.ctx), false, 'UI stays dismissed');
    assert.doesNotMatch(env.appEl.innerHTML, /id="quickstart-card"/);

    // Reload while cloud still has guideDismissed=false and writes still fail -> Quick Start stays dismissed!
    store.onProfileCommit = null;
    store.failProfileWrites = true;
    const reloadedFail = mountEnv({ store, localStorage: ls });
    await reloadedFail.loadAndRender();
    await flushMicrotasks();
    assert.equal(vm.runInContext('isQuickstartVisible()', reloadedFail.ctx), false, 'reload must keep Quick Start dismissed');
    assert.doesNotMatch(reloadedFail.appEl.innerHTML, /id="quickstart-card"/);
    assert.deepEqual(readPending(reloadedFail.ctx), { state: 'dismissed', id: id3 });

    // Recovery reload -> flushes guideDismissed=true to cloud and clears bj-guide-pending
    store.failProfileWrites = false;
    const reloadedOk = mountEnv({ store, localStorage: ls });
    await reloadedOk.loadAndRender();
    await flushMicrotasks();
    assert.equal((await store.get('app/profile')).guideDismissed, true, 'recovery reload flushes dismiss to cloud');
    assert.equal(ls.getItem('bj-user:u1:bj-guide-pending'), null);
    assert.equal(vm.runInContext('isQuickstartVisible()', reloadedOk.ctx), false);
  }

  // 10b. Inverse 3-step race (reopen #1 -> dismiss #2 -> reopen #3 where #1 & #2 succeed leaving cloud=true, and #3 fails)
  {
    const store = makeMemoryStore();
    const ls = makeStorage({ 'bj-lang': 'zh' });
    const env = mountEnv({ store, localStorage: ls });
    await env.submitForm(BASE_SETUP_DATA);
    await env.click('qs-dismiss');
    assert.equal((await store.get('app/profile')).guideDismissed, true);

    // Reopen #1 succeeds -> cloud guideDismissed = false
    await env.click('tab', 'me');
    await env.click('qs-reopen');
    assert.equal((await store.get('app/profile')).guideDismissed, false);

    // Hold Dismiss #2 commit open, click Reopen #3 from Me, release #2 (cloud=true), fail #3
    let releaseDismiss2;
    let commitSeq = 0;
    store.onProfileCommit = () => {
      commitSeq++;
      if (commitSeq === 1) return new Promise(res => { releaseDismiss2 = res; });
      const err = new Error('network');
      err.code = 'network';
      return Promise.reject(err);
    };

    const p2 = env.click('qs-dismiss');
    await flushMicrotasks();
    assert.equal(commitSeq, 1);

    await env.click('tab', 'me');
    const p3 = env.click('qs-reopen');
    const id3 = vm.runInContext('readGuidePending()?.id', env.ctx);

    releaseDismiss2();
    await Promise.all([p2, p3]);
    await flushMicrotasks();

    assert.equal((await store.get('app/profile')).guideDismissed, true);
    assert.deepEqual(readPending(env.ctx), { state: 'open', id: id3 });
    assert.equal(vm.runInContext('isQuickstartVisible()', env.ctx), true);
    assert.match(env.appEl.innerHTML, /id="quickstart-card"/);

    // Reload while cloud=true and writes still fail -> stays open
    store.onProfileCommit = null;
    store.failProfileWrites = true;
    const rFail = mountEnv({ store, localStorage: ls });
    await rFail.loadAndRender();
    await flushMicrotasks();
    assert.equal(vm.runInContext('isQuickstartVisible()', rFail.ctx), true);
    assert.match(rFail.appEl.innerHTML, /id="quickstart-card"/);
    assert.deepEqual(readPending(rFail.ctx), { state: 'open', id: id3 });

    // Recovery reload -> flushes guideDismissed=false and clears bj-guide-pending
    store.failProfileWrites = false;
    const rOk = mountEnv({ store, localStorage: ls });
    await rOk.loadAndRender();
    await flushMicrotasks();
    assert.equal((await store.get('app/profile')).guideDismissed, false);
    assert.equal(ls.getItem('bj-user:u1:bj-guide-pending'), null);
    assert.equal(vm.runInContext('isQuickstartVisible()', rOk.ctx), true);
  }

  // 10c. User action racing with loadAll() background flush preserves the newer user action
  {
    const store = makeMemoryStore({
      'app/profile': {
        sex: 'm', age: 28, height: 176, weight: 72, bf: 15, steps: 9500,
        exp: 'new', stage: 'cut', trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
        startDate: '2026-11-18', injuries: [], supps: [], lang: 'zh', guideDismissed: false
      }
    });
    const ls = makeStorage({
      'bj-lang': 'zh',
      'bj-user:u1:bj-guide-pending': JSON.stringify({ state: 'dismissed', id: 'old-op-1' })
    });

    let releaseBgFlush;
    let commitSeq = 0;
    store.onProfileCommit = () => {
      commitSeq++;
      if (commitSeq === 1) return new Promise(res => { releaseBgFlush = res; });
      const err = new Error('network');
      err.code = 'network';
      return Promise.reject(err);
    };

    const env = mountEnv({ store, localStorage: ls });
    await env.loadAndRender();
    await flushMicrotasks();
    assert.equal(commitSeq, 1, 'loadAll() background flush commit is in flight');
    assert.equal(vm.runInContext('isQuickstartVisible()', env.ctx), false);

    // While background flush ("dismissed", old-op-1) is in flight, user goes to Me and clicks Reopen (fails)
    await env.click('tab', 'me');
    const pReopen = env.click('qs-reopen');
    const newId = vm.runInContext('readGuidePending()?.id', env.ctx);
    assert.notEqual(newId, 'old-op-1');

    // Release background flush (succeeds writing cloud=true), while user's newer reopen fails
    releaseBgFlush();
    await pReopen;
    await flushMicrotasks();

    assert.equal((await store.get('app/profile')).guideDismissed, true, 'background flush committed old dismiss');
    assert.deepEqual(readPending(env.ctx), { state: 'open', id: newId }, 'background flush ACK must NOT clear newer user reopen opId');
    assert.equal(vm.runInContext('isQuickstartVisible()', env.ctx), true, 'UI stays open for newer user action');
    assert.match(env.appEl.innerHTML, /id="quickstart-card"/);

    // Reload when writes recover -> flushes newer reopen (guideDismissed=false) and clears bj-guide-pending
    store.onProfileCommit = null;
    const rOk = mountEnv({ store, localStorage: ls });
    await rOk.loadAndRender();
    await flushMicrotasks();
    assert.equal((await store.get('app/profile')).guideDismissed, false, 'recovery flush persists newer user reopen');
    assert.equal(ls.getItem('bj-user:u1:bj-guide-pending'), null);
    assert.equal(vm.runInContext('isQuickstartVisible()', rOk.ctx), true);
  }
});

test('11. Inline 1-tap #qs-weight pre-fill, draft preservation, validation bounds, save flow, and logout cleanup', async () => {
  // 11a. Pre-fill from profile.weight, live draft preservation across collapse/lang switch, validation bounds, and 1-tap save
  const env = mountEnv({ lang: 'zh', fixedIso: '2026-11-20T12:00:00Z' });
  await env.submitForm({ ...BASE_SETUP_DATA, weight: '70.5' });
  assert.match(env.appEl.innerHTML, /id="qs-weight"[^>]*value="70\.5"/);

  // Live input draft survives collapse/expand & language switch
  env.setInput('qs-weight', '69.8');
  await env.click('qs-toggle');
  await env.click('qs-toggle');
  assert.match(env.appEl.innerHTML, /id="qs-weight"[^>]*value="69\.8"/);
  await env.click('lang', 'en');
  assert.match(env.appEl.innerHTML, /id="qs-weight"[^>]*value="69\.8"/);
  await env.click('lang', 'zh');
  assert.match(env.appEl.innerHTML, /id="qs-weight"[^>]*value="69\.8"/);

  // Validation rejects empty, whitespace, non-numeric, < 20, > 350 without writing to store
  const writesBeforeBad = env.store.writes.length;
  for (const badVal of ['', '   ', 'abc', '19.9', '350.1', '-5']) {
    env.focused.length = 0;
    env.toasts.length = 0;
    env.setInput('qs-weight', badVal);
    await env.click('qs-save-weight');
    assert.equal(env.store.writes.length, writesBeforeBad, `invalid weight "${badVal}" must not write`);
    assert.ok(env.toasts.some(m => m.includes('20–350')), `expected range validation toast for "${badVal}"`);
    assert.ok(env.focused.includes('#qs-weight'), `expected focus back on #qs-weight for "${badVal}"`);
  }

  // Navigate to yesterday, also seed cfill[today].weight to verify it gets cleared after qs-save-weight
  await env.click('date', '-1');
  assert.equal(vm.runInContext('S.date', env.ctx), '2026-11-19');
  vm.runInContext('S.cfill = { "2026-11-20": { weight: "71.1", steps: "8000" } };', env.ctx);

  // Valid decimal weight (rounded to 1 decimal place) logs to today, clears drafts, advances to Step 3 (meal) at 2/4, focuses qs-go-meal
  env.setInput('qs-weight', '70.56');
  env.focused.length = 0;
  env.toasts.length = 0;
  await env.click('qs-save-weight');

  const todayDoc = await env.store.get('days/2026-11-20');
  assert.equal(todayDoc.checkin.weight, 70.6, 'weight should round to 1 decimal place');
  assert.ok(todayDoc.targets && todayDoc.targets.kcal > 0, 'qs-save-weight should stamp day targets');
  assert.equal(vm.runInContext('S.date', env.ctx), '2026-11-20', 'qs-save-weight should switch S.date to today');
  assert.equal(vm.runInContext('S.qsWeightDraft', env.ctx), undefined, 'qsWeightDraft cleared on save');
  assert.equal(vm.runInContext('S.cfill["2026-11-20"]?.weight', env.ctx), undefined, 'cfill[today].weight cleared on save');
  assert.equal(vm.runInContext('S.cfill["2026-11-20"]?.steps', env.ctx), '8000', 'unrelated cfill fields preserved');
  assert.equal(vm.runInContext('quickstartDoneCount()', env.ctx), 2);
  assert.match(env.appEl.innerHTML, /2 \/ 4/);
  assert.match(env.appEl.innerHTML, /data-qs-next="meal"/);
  assert.match(env.appEl.innerHTML, /下一步：拍张餐盘照（或写一句话）记第一顿饭/);
  assert.match(env.appEl.innerHTML, /data-act="qs-go-meal"/);
  assert.match(env.appEl.innerHTML, /id="c-weight"[^>]*value="70\.6"/);
  assert.ok(env.toasts.some(m => m.includes('已打上第一张卡！下一步：去记今天第一顿饭')));
  assert.ok(env.focused.includes('[data-act="qs-go-meal"]'), `expected focus on qs-go-meal, got ${JSON.stringify(env.focused)}`);

  // 11b. qs-save-weight preserves existing checkin fields (steps/sleep/bf) without clobbering, and accepts exact bounds 20 & 350
  const env2 = mountEnv({
    lang: 'en',
    fixedIso: '2026-11-20T12:00:00Z',
    initialDocs: {
      'app/profile': {
        sex: 'm', age: 28, height: 175, weight: 70, bf: 15, steps: 9500,
        exp: 'new', stage: 'cut', trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
        startDate: '2026-11-20', injuries: [], supps: [], guideDismissed: false
      },
      'days/2026-11-20': {
        date: '2026-11-20',
        checkin: { steps: 9200, sleep: 7.5 },
        meals: []
      }
    }
  });
  await env2.loadAndRender();
  env2.setInput('qs-weight', '20');
  await env2.click('qs-save-weight');
  let d2 = await env2.store.get('days/2026-11-20');
  assert.equal(d2.checkin.weight, 20);
  assert.equal(d2.checkin.steps, 9200, 'existing steps must not be clobbered');
  assert.equal(d2.checkin.sleep, 7.5, 'existing sleep must not be clobbered');

  env2.setInput('qs-weight', '350');
  await env2.click('qs-save-weight');
  d2 = await env2.store.get('days/2026-11-20');
  assert.equal(d2.checkin.weight, 350);
  assert.equal(d2.checkin.steps, 9200);

  // 11c. cfill[today].weight fallback when qsWeightDraft is undefined, and logout clears S.qsWeightDraft
  const env3 = mountEnv({ lang: 'en', fixedIso: '2026-11-20T12:00:00Z' });
  await env3.submitForm({ ...BASE_SETUP_DATA, weight: '70' });
  env3.setInput('c-weight', '68.4');
  vm.runInContext('render()', env3.ctx);
  assert.match(env3.appEl.innerHTML, /id="qs-weight"[^>]*value="68\.4"/);
  env3.setInput('qs-weight', '67.9');
  assert.equal(vm.runInContext('S.qsWeightDraft', env3.ctx), '67.9');
  await env3.click('logout');
  assert.equal(vm.runInContext('S.qsWeightDraft', env3.ctx), undefined, 'logout must clear S.qsWeightDraft');
});

test('12. Step 4 spotlight adapts to strength workout day vs rest day in zh and en', async () => {
  const baseDocs = {
    'app/profile': {
      sex: 'm', age: 28, height: 175, weight: 70, bf: 15, steps: 9500,
      exp: 'new', stage: 'cut', trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-11-18', injuries: [], supps: [], guideDismissed: false
    },
    'days/2026-11-20': {
      date: '2026-11-20',
      checkin: { weight: 70 },
      meals: [{ id: 'm1', type: '午餐', text: 'Beef noodles', est: { kcal: 620, protein: 35, carbs: 70, fat: 18 } }]
    }
  };

  // Friday 2026-11-20 -> strength workout day (Day 1 · 推 / Push)
  for (const lang of ['zh', 'en']) {
    const env = mountEnv({ lang, fixedIso: '2026-11-20T12:00:00Z', initialDocs: baseDocs });
    await env.loadAndRender();
    assert.equal(vm.runInContext('quickstartDoneCount()', env.ctx), 3);
    const qsHtml = env.appEl.innerHTML.match(/<section[^>]*id="quickstart-card"[\s\S]*?<\/section>/)?.[0] || '';
    assert.match(qsHtml, /data-qs-next="workout"/);
    assert.match(qsHtml, /data-act="qs-go-workout"/);
    if (lang === 'zh') {
      assert.match(qsHtml, /最后一步：看看今天的「Day 1 · 推」，练完记一组就算开张/);
      assert.match(qsHtml, /看今日训练动作 ↓/);
    } else {
      assert.match(qsHtml, /Final step: check today(?:&#39;|')s Day 1 · Push and log your sets/);
      assert.match(qsHtml, /View today(?:&#39;|')s workout ↓/);
      assert.doesNotMatch(qsHtml, CJK_RE, 'English Step 4 workout spotlight must not leak Chinese');
    }
  }

  // Saturday 2026-11-21 -> rest day
  for (const lang of ['zh', 'en']) {
    const env = mountEnv({ lang, fixedIso: '2026-11-21T12:00:00Z', initialDocs: baseDocs });
    await env.loadAndRender();
    assert.equal(vm.runInContext('quickstartDoneCount()', env.ctx), 3);
    const qsHtml = env.appEl.innerHTML.match(/<section[^>]*id="quickstart-card"[\s\S]*?<\/section>/)?.[0] || '';
    assert.match(qsHtml, /data-qs-next="workout"/);
    assert.match(qsHtml, /data-act="qs-go-workout"/);
    if (lang === 'zh') {
      assert.match(qsHtml, /最后一步：今天是休息日，散步或运动后可记一次有氧/);
      assert.match(qsHtml, /看休息日安排 \/ 记有氧 ↓/);
    } else {
      assert.match(qsHtml, /Final step: rest day today — log a walk or cardio session/);
      assert.match(qsHtml, /View rest day \/ log cardio ↓/);
      assert.doesNotMatch(qsHtml, CJK_RE, 'English Step 4 rest-day spotlight must not leak Chinese');
    }
  }
});

test('13. Return welcome-back card (#return-nudge-card) gating, auto-hide on log, dismiss persistence, and logout isolation', async () => {
  const baseProfile = {
    sex: 'm', age: 28, height: 175, weight: 70, bf: 15, steps: 9500,
    exp: 'new', stage: 'cut', trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
    startDate: '2026-11-01', injuries: [], supps: [], guideDismissed: true
  };

  // 13a. NEVER stacks with Quick Start even when last log is >= 2 days ago
  {
    const env = mountEnv({
      lang: 'zh',
      fixedIso: '2026-11-20T12:00:00Z',
      initialDocs: {
        'app/profile': { ...baseProfile, guideDismissed: false },
        'days/2026-11-18': { date: '2026-11-18', checkin: { weight: 70.2 }, meals: [] }
      }
    });
    await env.loadAndRender();
    assert.equal(vm.runInContext('isQuickstartVisible()', env.ctx), true);
    assert.equal(vm.runInContext('isReturnBannerVisible()', env.ctx), false);
    assert.doesNotMatch(env.appEl.innerHTML, /id="return-nudge-card"/);
  }

  // 13b. Hidden when never logged (empty or malformed only) or logged yesterday / today
  for (const [label, extraDays] of [
    ['empty days', {}],
    ['malformed only', { 'days/2026-11-15': { date: '2026-11-15', checkin: {}, meals: [{}], workout: { done: 'false' } } }],
    ['logged yesterday', { 'days/2026-11-19': { date: '2026-11-19', checkin: { weight: 70.1 }, meals: [] } }],
    ['logged today', { 'days/2026-11-20': { date: '2026-11-20', meals: [{ id: 'm1', text: 'Oats' }] } }]
  ]) {
    const env = mountEnv({
      lang: 'zh',
      fixedIso: '2026-11-20T12:00:00Z',
      initialDocs: { 'app/profile': baseProfile, ...extraDays }
    });
    await env.loadAndRender();
    assert.equal(vm.runInContext('isReturnBannerVisible()', env.ctx), false, `should stay hidden for ${label}`);
    assert.doesNotMatch(env.appEl.innerHTML, /id="return-nudge-card"/);
  }

  // 13c. Visible when !isQuickstartVisible(), S.date === todayStr(), and lastLoggedDate <= today - 2d (ignoring future entries)
  for (const lang of ['zh', 'en']) {
    const sharedStore = makeMemoryStore({
      'app/profile': baseProfile,
      'days/2026-11-18': { date: '2026-11-18', checkin: { weight: 70.0 }, meals: [] },
      'days/2026-11-25': { date: '2026-11-25', checkin: { weight: 69.5 }, meals: [] } // future date ignored
    });
    const sharedLs = makeStorage({ 'bj-lang': lang });
    const env = mountEnv({ lang, fixedIso: '2026-11-20T12:00:00Z', store: sharedStore, localStorage: sharedLs });
    await env.loadAndRender();
    assert.equal(vm.runInContext('isQuickstartVisible()', env.ctx), false);
    assert.equal(vm.runInContext('isReturnBannerVisible()', env.ctx), true);
    const retHtml = env.appEl.innerHTML.match(/<section[^>]*id="return-nudge-card"[\s\S]*?<\/section>/)?.[0] || '';
    assert.ok(retHtml.length > 0, `expected #return-nudge-card (${lang})`);
    assert.match(retHtml, /data-act="qs-go-checkin"/);
    assert.match(retHtml, /data-act="qs-go-meal"/);
    assert.match(retHtml, /data-act="ret-dismiss"/);
    if (lang === 'zh') {
      assert.match(retHtml, /欢迎回来/);
      assert.match(retHtml, /不用补记前几天，从今天直接开始就行/);
      assert.match(retHtml, /记今日体重 ↓/);
      assert.match(retHtml, /去记饮食 →/);
    } else {
      assert.match(retHtml, /WELCOME BACK/);
      assert.match(retHtml, /No need to backfill — just start fresh today/);
      assert.match(retHtml, /Log weight ↓/);
      assert.match(retHtml, /Log a meal →/);
      assert.doesNotMatch(retHtml, CJK_RE, 'English return card must not leak Chinese');
    }

    // Hidden when navigating to another date
    await env.click('date', '-1');
    assert.equal(vm.runInContext('isReturnBannerVisible()', env.ctx), false);
    assert.doesNotMatch(env.appEl.innerHTML, /id="return-nudge-card"/);
    await env.click('date', '0');
    assert.match(env.appEl.innerHTML, /id="return-nudge-card"/);

    // Dismissing hides for today across reload, and shows again tomorrow if still unlogged
    await env.click('ret-dismiss');
    assert.equal(vm.runInContext('isReturnBannerVisible()', env.ctx), false);
    assert.doesNotMatch(env.appEl.innerHTML, /id="return-nudge-card"/);
    assert.equal(sharedLs.getItem('bj-user:u1:bj-ret-dismissed'), '"2026-11-20"');

    const reloadedSameDay = mountEnv({ lang, fixedIso: '2026-11-20T18:00:00Z', store: sharedStore, localStorage: sharedLs });
    await reloadedSameDay.loadAndRender();
    assert.equal(vm.runInContext('isReturnBannerVisible()', reloadedSameDay.ctx), false);

    const nextDay = mountEnv({ lang, fixedIso: '2026-11-21T09:00:00Z', store: sharedStore, localStorage: sharedLs });
    await nextDay.loadAndRender();
    assert.equal(vm.runInContext('isReturnBannerVisible()', nextDay.ctx), true);
    assert.match(nextDay.appEl.innerHTML, /id="return-nudge-card"/);
  }

  // 13d. Auto-hides immediately when user logs today (check-in / cardio) and logout clears dismiss state
  {
    const env = mountEnv({
      lang: 'zh',
      fixedIso: '2026-11-20T12:00:00Z',
      initialDocs: {
        'app/profile': baseProfile,
        'days/2026-11-17': { date: '2026-11-17', meals: [{ id: 'm1', text: 'Chicken rice' }] }
      }
    });
    await env.loadAndRender();
    assert.match(env.appEl.innerHTML, /id="return-nudge-card"/);
    env.setInput('c-weight', '70.3');
    await env.click('save-checkin');
    assert.equal(vm.runInContext('isReturnBannerVisible()', env.ctx), false);
    assert.doesNotMatch(env.appEl.innerHTML, /id="return-nudge-card"/);
  }
  {
    const sharedLs = makeStorage({ 'bj-lang': 'zh' });
    const env = mountEnv({
      lang: 'zh',
      fixedIso: '2026-11-20T12:00:00Z',
      localStorage: sharedLs,
      initialDocs: {
        'app/profile': baseProfile,
        'days/2026-11-17': { date: '2026-11-17', cardio: [{ id: 'c1', type: 'run', minutes: 20, intensity: 'mod' }] }
      }
    });
    await env.loadAndRender();
    await env.click('ret-dismiss');
    assert.equal(sharedLs.getItem('bj-user:u1:bj-ret-dismissed'), '"2026-11-20"');
    assert.equal(vm.runInContext('S.returnDismissedDate', env.ctx), '2026-11-20');
    await env.click('logout');
    assert.equal(sharedLs.getItem('bj-user:u1:bj-ret-dismissed'), null, 'logout must clear bj-ret-dismissed');
    assert.equal(vm.runInContext('S.returnDismissedDate', env.ctx), null, 'logout must clear S.returnDismissedDate');
  }
});

test('14. Concurrent full check-in preserves in-flight inline weight save while intentional clear still clears saved weight', async () => {
  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r));
  };

  const store = makeMemoryStore();
  const env = mountEnv({ lang: 'zh', fixedIso: '2026-11-20T12:00:00Z', store });
  await env.submitForm({ ...BASE_SETUP_DATA, weight: '70' });

  // Hold the inline qs-save-weight commit (71.5 kg) in flight
  let releaseFirst;
  let dayCommitSeq = 0;
  store.onDayCommit = () => {
    dayCommitSeq++;
    if (dayCommitSeq === 1) return new Promise(res => { releaseFirst = res; });
    return Promise.resolve();
  };

  env.setInput('qs-weight', '71.5');
  const pInline = env.click('qs-save-weight');
  await flushMicrotasks();
  assert.equal(dayCommitSeq, 1, 'inline qs-save-weight commit should be held in flight');
  assert.equal(vm.runInContext('S.busy.qsCheckin', env.ctx), true);
  assert.match(env.appEl.innerHTML, /data-act="save-checkin"[^>]*disabled/, 'full check-in button disabled in UI while qs-save-weight is busy');

  // Submit 8000 steps via full check-in while #c-weight is still untouched & blank ("")
  env.setInput('c-steps', '8000');
  const pFull = env.click('save-checkin');
  await flushMicrotasks();

  // Release held inline write and wait for both writes to finish
  releaseFirst();
  await Promise.all([pInline, pFull]);
  await flushMicrotasks();

  const savedDoc = await store.get('days/2026-11-20');
  assert.equal(savedDoc.checkin.weight, 71.5, 'concurrent full check-in must preserve inline weight 71.5');
  assert.equal(savedDoc.checkin.steps, 8000, 'full check-in must also persist steps 8000');
  assert.equal(vm.runInContext('S.days["2026-11-20"].checkin.weight', env.ctx), 71.5);
  assert.equal(vm.runInContext('S.days["2026-11-20"].checkin.steps', env.ctx), 8000);

  // Intentionally clearing an existing saved weight in #c-weight and saving still clears weight
  store.onDayCommit = null;
  env.setInput('c-weight', '');
  env.setInput('c-steps', '8000');
  await env.click('save-checkin');

  const clearedDoc = await store.get('days/2026-11-20');
  assert.equal(clearedDoc.checkin.weight, null, 'explicitly clearing #c-weight must clear saved weight');
  assert.equal(clearedDoc.checkin.steps, 8000, 'steps must remain 8000 when clearing weight');
});

test('15. Untouched #qs-weight stays synced with #c-weight draft and inline save preserves newer in-flight #c-weight drafts', async () => {
  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r));
  };

  // 15a. Typing 68.4 into #c-weight without an intervening render -> clicking qs-save-weight saves 68.4 (not stale 70)
  {
    const store = makeMemoryStore();
    const env = mountEnv({ lang: 'en', fixedIso: '2026-11-20T12:00:00Z', store });
    await env.submitForm({ ...BASE_SETUP_DATA, weight: '70' });
    assert.match(env.appEl.innerHTML, /id="qs-weight"[^>]*value="70"/);
    assert.equal(vm.runInContext('S.qsWeightTouched', env.ctx), false);

    // Type 68.4 into #c-weight WITHOUT calling render(); #qs-weight HTML still has value="70"
    env.setInput('c-weight', '68.4');
    assert.equal(vm.runInContext('S.qsWeightTouched', env.ctx), false);
    assert.equal(vm.runInContext('S.cfill["2026-11-20"].weight', env.ctx), '68.4');

    await env.click('qs-save-weight');
    const saved = await store.get('days/2026-11-20');
    assert.equal(saved.checkin.weight, 68.4, 'untouched inline save must consume #c-weight draft 68.4 instead of stale 70');
    assert.equal(vm.runInContext('S.cfill["2026-11-20"]?.weight', env.ctx), undefined, 'consumed #c-weight draft cleared after save');
  }

  // 15b. Flow A: Live DOM sync updates untouched #qs-weight when typing in #c-weight; once #qs-weight is explicitly edited (69.1)
  //      and then #c-weight is independently edited (67.5), clicking qs-save-weight saves 69.1, advances to meal step,
  //      and preserves the newer independent #c-weight draft (67.5) in both S.cfill and rendered #c-weight; logout resets seq/flags.
  {
    const store = makeMemoryStore();
    const env = mountEnv({ lang: 'zh', fixedIso: '2026-11-20T12:00:00Z', store });
    await env.submitForm({ ...BASE_SETUP_DATA, weight: '70' });
    // Register a persistent #qs-weight node in DOM matching initial rendered value="70"
    const qsNode = env.setInput('qs-weight', '70');
    qsNode.defaultValue = '70';
    vm.runInContext('S.qsWeightTouched = false; S.qsWeightDraftSeq = 0; delete S.qsWeightDraft;', env.ctx);

    env.setInput('c-weight', '68.4');
    assert.equal(qsNode.value, '68.4', 'untouched #qs-weight DOM value should mirror #c-weight live');
    assert.equal(qsNode.defaultValue, '68.4', 'untouched #qs-weight defaultValue should mirror #c-weight live');

    // Explicitly edit #qs-weight (69.1), then independently edit #c-weight (67.5)
    env.setInput('qs-weight', '69.1');
    assert.equal(vm.runInContext('S.qsWeightTouched', env.ctx), true);
    env.setInput('c-weight', '67.5');
    assert.equal(vm.runInContext('S.qsWeightDraft', env.ctx), '69.1');
    assert.equal(vm.runInContext('qsDefaultWeightVal()', env.ctx), '69.1');

    // Click inline Save: must save 69.1, advance to meal spotlight, and preserve newer independent #c-weight draft 67.5
    await env.click('qs-save-weight');
    assert.equal((await store.get('days/2026-11-20')).checkin.weight, 69.1, 'Flow A: inline save must persist edited inline weight 69.1');
    assert.equal(vm.runInContext('S.days["2026-11-20"].checkin.weight', env.ctx), 69.1);
    assert.match(env.appEl.innerHTML, /data-qs-next="meal"/, 'Flow A: Quick Start must advance to meal step');
    assert.equal(vm.runInContext('S.cfill["2026-11-20"]?.weight', env.ctx), '67.5', 'Flow A: newer independent #c-weight draft 67.5 must be preserved');
    assert.match(env.appEl.innerHTML, /id="c-weight"[^>]*value="67\.5"/, 'Flow A: rendered #c-weight must retain 67.5');
    assert.equal(vm.runInContext('S.qsWeightTouched', env.ctx), false);
    assert.equal(vm.runInContext('S.qsWeightDraftSeq', env.ctx), 0);

    await env.click('logout');
    assert.equal(vm.runInContext('S.qsWeightTouched', env.ctx), false, 'logout must reset S.qsWeightTouched');
    assert.equal(vm.runInContext('S.qsWeightDraft', env.ctx), undefined, 'logout must clear S.qsWeightDraft');
    assert.equal(vm.runInContext('S.qsWeightDraftSeq', env.ctx), 0, 'logout must reset S.qsWeightDraftSeq');
    assert.equal(vm.runInContext('Object.keys(S.cWeightDraftSeq || {}).length', env.ctx), 0, 'logout must clear S.cWeightDraftSeq');
  }

  // 15b-2. Flow B: #c-weight edited first (67.5), mirrored into #qs-weight, then #qs-weight supersedes it (69.1) ->
  //        inline Save persists 69.1, clears superseded S.cfill[today].weight, and renders #c-weight value="69.1"
  {
    const store = makeMemoryStore();
    const env = mountEnv({ lang: 'en', fixedIso: '2026-11-20T12:00:00Z', store });
    await env.submitForm({ ...BASE_SETUP_DATA, weight: '70' });
    const qsNode = env.setInput('qs-weight', '70');
    qsNode.defaultValue = '70';
    vm.runInContext('S.qsWeightTouched = false; S.qsWeightDraftSeq = 0; delete S.qsWeightDraft;', env.ctx);

    env.setInput('c-weight', '67.5');
    assert.equal(qsNode.value, '67.5', 'Flow B: untouched #qs-weight mirrors #c-weight 67.5');
    env.setInput('qs-weight', '69.1');
    await env.click('qs-save-weight');

    assert.equal((await store.get('days/2026-11-20')).checkin.weight, 69.1, 'Flow B: saves superseding inline weight 69.1');
    assert.equal(vm.runInContext('S.cfill["2026-11-20"]?.weight', env.ctx), undefined, 'Flow B: clears superseded #c-weight draft');
    assert.match(env.appEl.innerHTML, /id="c-weight"[^>]*value="69\.1"/, 'Flow B: rendered #c-weight updates to 69.1');
  }

  // 15b-3. Flow C: #c-weight edited (67.5) and mirrored into untouched #qs-weight -> inline Save persists 67.5 and clears draft
  {
    const store = makeMemoryStore();
    const env = mountEnv({ lang: 'en', fixedIso: '2026-11-20T12:00:00Z', store });
    await env.submitForm({ ...BASE_SETUP_DATA, weight: '70' });
    const qsNode = env.setInput('qs-weight', '70');
    qsNode.defaultValue = '70';
    vm.runInContext('S.qsWeightTouched = false; S.qsWeightDraftSeq = 0; delete S.qsWeightDraft;', env.ctx);

    env.setInput('c-weight', '67.5');
    assert.equal(qsNode.value, '67.5', 'Flow C: untouched #qs-weight mirrors #c-weight 67.5');
    assert.equal(vm.runInContext('S.qsWeightTouched', env.ctx), false);
    await env.click('qs-save-weight');

    assert.equal((await store.get('days/2026-11-20')).checkin.weight, 67.5, 'Flow C: saves mirrored #c-weight draft 67.5');
    assert.equal(vm.runInContext('S.cfill["2026-11-20"]?.weight', env.ctx), undefined, 'Flow C: clears consumed #c-weight draft');
    assert.match(env.appEl.innerHTML, /id="c-weight"[^>]*value="67\.5"/, 'Flow C: rendered #c-weight displays saved 67.5');
  }

  // 15c. Typing a newer #c-weight draft while qs-save-weight is in flight preserves the newer draft
  {
    const store = makeMemoryStore();
    const env = mountEnv({ lang: 'en', fixedIso: '2026-11-20T12:00:00Z', store });
    await env.submitForm({ ...BASE_SETUP_DATA, weight: '70' });

    let releaseSave;
    store.onDayCommit = () => new Promise(res => { releaseSave = res; });

    env.setInput('c-weight', '68.4');
    const pSave = env.click('qs-save-weight');
    await flushMicrotasks();

    // User types a newer draft 67.9 into #c-weight while the 68.4 inline save is still in flight
    env.setInput('c-weight', '67.9');

    releaseSave();
    await pSave;
    await flushMicrotasks();

    assert.equal((await store.get('days/2026-11-20')).checkin.weight, 68.4, 'in-flight save committed 68.4');
    assert.equal(vm.runInContext('S.cfill["2026-11-20"]?.weight', env.ctx), '67.9', 'newer #c-weight draft typed during save must be preserved');
    assert.match(env.appEl.innerHTML, /id="c-weight"[^>]*value="67\.9"/, 'rendered #c-weight must retain newer draft 67.9');
  }

  // 15d. Typing a brand-new #c-weight draft while qs-save-weight (from empty cfill) is in flight preserves the new draft
  {
    const store = makeMemoryStore();
    const env = mountEnv({ lang: 'en', fixedIso: '2026-11-20T12:00:00Z', store });
    await env.submitForm({ ...BASE_SETUP_DATA, weight: '70' });

    let releaseSave;
    store.onDayCommit = () => new Promise(res => { releaseSave = res; });

    const pSave = env.click('qs-save-weight');
    await flushMicrotasks();

    // No cfill draft existed at click time; user starts typing 69.2 into #c-weight while save is in flight
    env.setInput('c-weight', '69.2');

    releaseSave();
    await pSave;
    await flushMicrotasks();

    assert.equal((await store.get('days/2026-11-20')).checkin.weight, 70);
    assert.equal(vm.runInContext('S.cfill["2026-11-20"]?.weight', env.ctx), '69.2', 'draft started during save must be preserved');
  }
});

test('16. Quick Start embeds custom routines & flexible schedule guidance across program, custom-ready, and custom-empty states + 1-tap jump to Me importer', async () => {
  const baseDocs = (profileOverrides) => ({
    'app/profile': {
      sex: 'm', age: 29, height: 176, weight: 70, steps: 9500, exp: 'new', stage: 'cut',
      trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym', injuries: [], supps: [],
      startDate: '2026-11-20', guideDismissed: false, ...profileOverrides
    },
    'days/2026-11-20': {
      date: '2026-11-20',
      checkin: { weight: 70 },
      meals: [{ id: 'm1', type: '午餐', text: '鸡胸肉饭', est: { kcal: 600, protein: 45, carbs: 65, fat: 14 } }]
    }
  });

  // 16a. Program user in zh: Step 4 explains switching/editing/adding/saving routines + tip bullet + 1-tap link navigates to Me importer
  {
    const store = makeMemoryStore(baseDocs({ planSource: 'program', scheduleMode: 'fixed' }));
    const env = mountEnv({ lang: 'zh', fixedIso: '2026-11-20T12:00:00Z', store });
    await env.loadAndRender();
    const html = env.appEl.innerHTML;
    assert.match(html, /id="qs-tip-custom"/);
    assert.match(html, /弹性轮换/);
    assert.match(html, /data-act="qs-go-routines"/);
    assert.match(html, /已有常练习惯或去馆时间不固定？点此导入常练计划 \/ 开启弹性排期 →/);
    assert.match(html, /换动作 \/ 调整/);
    assert.match(html, /\+ 添加动作/);

    await env.click('qs-go-routines');
    assert.equal(vm.runInContext('S.tab', env.ctx), 'me');
    assert.match(env.appEl.innerHTML, /id="me-routines-card"/);
    assert.match(env.appEl.innerHTML, /id="me-rt-text"/);
  }

  // 16b. Custom plan with imported routines (zh & en): Step 4 names the first custom routine and hides unnecessary import nudge when already flexible+custom
  {
    const customRts = [{
      id: 'rt_push1', name: '胸+三头',
      exercises: [{ name: '平板杠铃卧推', sets: 4, lo: 6, hi: 8, timed: false, restSec: 150, inc: 2.5, bw: false }]
    }];
    const storeZh = makeMemoryStore(baseDocs({ planSource: 'custom', scheduleMode: 'flexible', daysPerWeek: 4, customRoutines: customRts }));
    const envZh = mountEnv({ lang: 'zh', fixedIso: '2026-11-20T12:00:00Z', store: storeZh });
    await envZh.loadAndRender();
    assert.match(envZh.appEl.innerHTML, /第 4 步：开练你的常练模板「胸\+三头」/);
    assert.match(envZh.appEl.innerHTML, /自动记住上次数据/);

    const storeEn = makeMemoryStore(baseDocs({ lang: 'en', planSource: 'custom', scheduleMode: 'flexible', daysPerWeek: 4, customRoutines: [{ ...customRts[0], name: 'Upper Push' }] }));
    const envEn = mountEnv({ lang: 'en', fixedIso: '2026-11-20T12:00:00Z', store: storeEn });
    await envEn.loadAndRender();
    assert.match(envEn.appEl.innerHTML, /Step 4: Start your &quot;Upper Push&quot; routine/);
    assert.match(envEn.appEl.innerHTML, /remember your numbers next time/);
  }

  // 16c. Custom plan with 0 routines (zero-AI build-as-you-go in zh & en): Step 4 guides user to "+ 添加动作" & "存为常练模板"
  {
    const storeZh = makeMemoryStore(baseDocs({ planSource: 'custom', scheduleMode: 'flexible', daysPerWeek: 3, customRoutines: [] }));
    const envZh = mountEnv({ lang: 'zh', fixedIso: '2026-11-20T12:00:00Z', store: storeZh });
    await envZh.loadAndRender();
    assert.match(envZh.appEl.innerHTML, /第 4 步：添加今天想练的动作/);
    assert.match(envZh.appEl.innerHTML, /点训练卡里的「\+ 添加动作」/);
    assert.match(envZh.appEl.innerHTML, /存为常练模板/);

    const storeEn = makeMemoryStore(baseDocs({ lang: 'en', planSource: 'custom', scheduleMode: 'flexible', daysPerWeek: 3, customRoutines: [] }));
    const envEn = mountEnv({ lang: 'en', fixedIso: '2026-11-20T12:00:00Z', store: storeEn });
    await envEn.loadAndRender();
    assert.match(envEn.appEl.innerHTML, /Step 4: Add today&#39;s exercises/);
    assert.match(envEn.appEl.innerHTML, /\+ Add exercise/);
    assert.match(envEn.appEl.innerHTML, /Save routine/);
  }

  // 16d. Step 2/3 user on program mode in English still sees 1-tap qs-go-routines link in tips and jumps cleanly to Me
  {
    const store = makeMemoryStore({
      'app/profile': {
        sex: 'm', age: 29, height: 176, weight: 70, steps: 9500, exp: 'new', stage: 'cut',
        trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym', injuries: [], supps: [],
        startDate: '2026-11-20', guideDismissed: false, lang: 'en'
      }
    });
    const env = mountEnv({ lang: 'en', fixedIso: '2026-11-20T12:00:00Z', store });
    await env.loadAndRender();
    assert.match(env.appEl.innerHTML, /Already have a routine or flexible gym days\? Import routine \/ enable flexible schedule →/);
    await env.click('qs-go-routines');
    assert.equal(vm.runInContext('S.tab', env.ctx), 'me');
    assert.match(env.appEl.innerHTML, /id="me-routines-card"/);
  }
});
