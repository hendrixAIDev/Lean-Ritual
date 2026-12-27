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

const { normalizeWeightUnit, prepareProfileDocForWrite } = require('../lib/exercise-notes');

const ROOT = path.resolve(__dirname, '..');
const AXE_PATH = path.join(ROOT, 'tests/fixtures/axe-core/axe.min.js');
const APP_HTML = fs.readFileSync(path.join(ROOT, 'app/index.html'), 'utf8');
const GUIDE_HTML = fs.readFileSync(path.join(ROOT, 'public/guide.html'), 'utf8');

const CJK_RE = /[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/;
function visibleTextOf(html) {
  const withoutLangChip = String(html || '').replace(/<button[^>]*data-act="lang"[^>]*data-v="zh"[^>]*>中文<\/button>/g, '');
  const text = withoutLangChip.replace(/<[^>]+>/g, ' ');
  const attrs = [...withoutLangChip.matchAll(/\b(?:aria-label|placeholder|title|alt)="([^"]*)"/g)].map(m => m[1]).join(' ');
  return `${text} ${attrs}`;
}

function extractInlineScript(html) {
  const matches = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)];
  const inline = matches.find(m => !/\bsrc\s*=/i.test(m[1]));
  assert.ok(inline, 'expected inline <script> block');
  return inline[2];
}

const PAGE_SCRIPT = extractInlineScript(APP_HTML).split('/* ============ 启动 ============ */')[0];

function mountUnitApp({ lang = 'en', fixedIso = '2026-12-14T12:00:00Z', profile = undefined, days = {}, feedback = [] } = {}) {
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
  if (profile !== null) {
    const baseProfile = profile || {
      sex: 'm', age: 28, height: 175, weight: 81.6466, weightUnit: 'lb', bf: 15, steps: 9500,
      exp: 'mid', stage: 'cut', trainDays: [1, 3, 5], slot: 'am', equipment: 'gym',
      startDate: '2026-11-20', injuries: [], supps: ['caffeine', 'creatine'], guideDismissed: true
    };
    docs.set('app/profile', JSON.parse(JSON.stringify(baseProfile)));
  }
  for (const [d, val] of Object.entries(days)) {
    docs.set(`days/${d}`, JSON.parse(JSON.stringify(val)));
  }
  for (const f of feedback) {
    docs.set(`feedback/${f.id}`, JSON.parse(JSON.stringify(f)));
  }

  let failNextProfileWrite = false;
  let holdProfileWrite = null;
  const store = {
    async get(p) { return docs.has(p) ? JSON.parse(JSON.stringify(docs.get(p))) : null; },
    async set(p, v) {
      if (holdProfileWrite && p === 'app/profile') {
        const fn = holdProfileWrite;
        holdProfileWrite = null;
        await fn();
      }
      if (failNextProfileWrite && p === 'app/profile') {
        failNextProfileWrite = false;
        throw { code: 'network', message: 'offline' };
      }
      docs.set(p, JSON.parse(JSON.stringify(v)));
    },
    async del(p) { docs.delete(p); },
    async commit(changes) {
      for (const ch of changes) {
        if (holdProfileWrite && ch.path === 'app/profile') {
          const fn = holdProfileWrite;
          holdProfileWrite = null;
          await fn();
        }
        if (failNextProfileWrite && ch.path === 'app/profile') {
          failNextProfileWrite = false;
          throw { code: 'network', message: 'offline' };
        }
      }
      for (const ch of changes) {
        if (ch.after === null) docs.delete(ch.path);
        else if (ch.after !== undefined) docs.set(ch.path, JSON.parse(JSON.stringify(ch.after)));
      }
      return { ok: true, docs: Object.fromEntries(changes.filter(c => c.after !== undefined).map(c => [c.path, JSON.parse(JSON.stringify(c.after))])) };
    },
    async list(col) {
      const out = [];
      for (const [k, v] of docs.entries()) {
        if (k.startsWith(col + '/')) out.push({ id: k.slice(col.length + 1), data: JSON.parse(JSON.stringify(v)) });
      }
      return out;
    }
  };

  const listeners = {};
  const lsMap = new Map([['bj-lang', lang]]);
  const localStorage = {
    get length() { return lsMap.size; },
    key(i) { return [...lsMap.keys()][i] ?? null; },
    getItem(k) { return lsMap.has(k) ? lsMap.get(k) : null; },
    setItem(k, v) { lsMap.set(k, String(v)); },
    removeItem(k) { lsMap.delete(k); }
  };

  const makeEl = id => ({
    id,
    innerHTML: '',
    textContent: '',
    hidden: false,
    disabled: false,
    value: '',
    defaultValue: '',
    dataset: {},
    style: { setProperty() {} },
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); },
      remove(c) { this._set.delete(c); },
      toggle(c, force) {
        if (force === undefined) { this._set.has(c) ? this._set.delete(c) : this._set.add(c); }
        else if (force) this._set.add(c);
        else this._set.delete(c);
      },
      contains(c) { return this._set.has(c); }
    },
    attrs: {},
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k] ?? null; },
    removeAttribute(k) { delete this.attrs[k]; },
    focus() { document.activeElement = this; },
    scrollIntoView() {},
    contains() { return false; }
  });

  const appEl = makeEl('app');
  const tabsEl = makeEl('tabs');
  const toastEl = makeEl('toast');
  const srEl = makeEl('sr-status');
  const dynEls = new Map();
  const byId = id => {
    if (id === 'app') return appEl;
    if (id === 'tabs') return tabsEl;
    if (id === 'toast') return toastEl;
    if (id === 'sr-status') return srEl;
    return dynEls.get(id) || null;
  };
  const document = {
    documentElement: { lang: lang === 'en' ? 'en' : 'zh-CN' },
    body: { classList: makeEl('body').classList },
    title: '',
    activeElement: null,
    addEventListener(type, fn) { listeners[type] = fn; },
    querySelector(sel) {
      if (sel.startsWith('#')) return byId(sel.slice(1));
      return null;
    },
    querySelectorAll(sel) {
      if (sel === 'input[data-set]') return [...dynEls.values()].filter(e => e.dataset?.set);
      return [];
    },
    getElementById: byId
  };

  const windowObj = {
    location: { search: '', href: 'http://127.0.0.1:8080/', pathname: '/' },
    scrollTo() {},
    addEventListener() {},
    matchMedia: () => ({ matches: false }),
    ritual: { hosted: true }
  };

  class FakeFormData {
    constructor(form) {
      this._data = form?._data || {};
    }
    get(k) {
      const v = this._data[k];
      return Array.isArray(v) ? (v[0] ?? null) : (v ?? null);
    }
    getAll(k) {
      const v = this._data[k];
      return Array.isArray(v) ? v : (v != null && v !== '' ? [v] : []);
    }
  }

  const ctx = vm.createContext({
    window: windowObj,
    document,
    localStorage,
    FormData: FakeFormData,
    navigator: { userAgent: 'node-test', languages: [lang === 'en' ? 'en-US' : 'zh-CN'] },
    location: windowObj.location,
    URL, Date: MockDate, Math, JSON, Object, Array, Set, Map, RegExp, Number, String, Boolean, Error, Promise,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    AbortController,
    console
  });
  ctx.window.document = document;
  ctx.window.localStorage = localStorage;

  vm.runInContext(PAGE_SCRIPT, ctx);
  ctx.__store = store;
  vm.runInContext(`
    storageUser = "u_unit_test";
    S.uid = "u_unit_test";
    S.cloud = true;
    S.store = __store;
    S.sample = { json: async () => ({}) };
    S.ready = true;
    S.date = todayStr();
    S.tab = "today";
  `, ctx);

  async function init() {
    await vm.runInContext('loadAll().then(() => { S.ready = true; render(); })', ctx);
  }
  function setEl(id, props = {}) {
    const el = dynEls.get(id) || makeEl(id);
    Object.assign(el, props);
    dynEls.set(id, el);
    return el;
  }
  async function clickAct(act, v = '', dataset = {}) {
    const btn = { dataset: { act, v: String(v), ...dataset }, disabled: false, closest(sel) { return sel === '[data-act]' ? btn : null; } };
    await listeners.click({ target: btn, preventDefault() {} });
  }
  function fireInput(id, value, dataset = {}) {
    const el = setEl(id, { value: String(value), dataset: { ...(dynEls.get(id)?.dataset || {}), ...dataset } });
    listeners.input({ target: el });
    return el;
  }

  return {
    ctx, docs, appEl, toastEl, dynEls,
    init, setEl, clickAct, fireInput,
    setFailNextProfileWrite(flag) { failNextProfileWrite = !!flag; },
    setHoldNextProfileWrite(fn) { holdProfileWrite = fn; }
  };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
}

async function waitForHealth(baseUrl, child, getStderr, timeoutMs = 10000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (child.exitCode !== null) throw new Error(`server exited early: ${getStderr()}`);
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error(`server health timeout: ${getStderr()}`);
}

function makeCookieJar() {
  const jar = new Map();
  return {
    capture(res) {
      const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      for (const raw of list) {
        const pair = raw.split(';')[0];
        const eq = pair.indexOf('=');
        if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
    },
    header() { return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '); }
  };
}

function loadPlaywright() {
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

/* ========================================================================= */
/* 1. Backend validation & canonical storage in prepareProfileDocForWrite    */
/* ========================================================================= */
test('1. Backend lib/exercise-notes.js validates and normalizes profile.weightUnit', () => {
  const pPath = 'data/users/u1/app/profile';
  const pPathLegacy = 'data/users/u1/app/app/profile';

  assert.equal(normalizeWeightUnit('kg'), 'kg');
  assert.equal(normalizeWeightUnit('lb'), 'lb');
  assert.equal(normalizeWeightUnit(' LB '), 'lb');
  assert.equal(normalizeWeightUnit(undefined), undefined);
  assert.equal(normalizeWeightUnit(null), undefined);

  // Accepts valid weightUnit and normalizes casing/whitespace
  const outLb = prepareProfileDocForWrite(pPath, null, { weight: 81.6466, weightUnit: ' LB ' });
  assert.equal(outLb.weightUnit, 'lb');
  assert.equal(outLb.weight, 81.6466);

  const outKg = prepareProfileDocForWrite(pPathLegacy, null, { weight: 70, weightUnit: 'kg' });
  assert.equal(outKg.weightUnit, 'kg');

  // Legacy profile without weightUnit passes through untouched
  const outLegacy = prepareProfileDocForWrite(pPath, null, { weight: 70 });
  assert.equal(Object.prototype.hasOwnProperty.call(outLegacy, 'weightUnit'), false);

  // Explicit null weightUnit is cleanly stripped
  const outNull = prepareProfileDocForWrite(pPath, { weight: 70, weightUnit: 'lb' }, { weight: 70, weightUnit: null });
  assert.equal(Object.prototype.hasOwnProperty.call(outNull, 'weightUnit'), false);

  // Rejects invalid values with 400 invalid_weight_unit
  for (const bad of ['lbs', 'stone', 'oz', '', '   ', 123, true, {}, ['lb']]) {
    assert.throws(
      () => prepareProfileDocForWrite(pPath, null, { weight: 70, weightUnit: bad }),
      err => err.status === 400 && err.code === 'invalid_weight_unit',
      `expected 400 invalid_weight_unit for ${JSON.stringify(bad)}`
    );
  }

  // Non-profile docs are unaffected
  const dayOut = prepareProfileDocForWrite('data/users/u1/app/days/2026-12-14', null, { weightUnit: 'anything' });
  assert.equal(dayOut.weightUnit, 'anything');
});

/* ========================================================================= */
/* 2. Conversion precision, zero round-trip drift, progression & BLS math    */
/* ========================================================================= */
test('2. Lossless lb <-> canonical kg round-trip precision, progression increments, and BLS/cardio math preservation', async () => {
  const app = mountUnitApp({ lang: 'en' });
  await app.init();

  // Body weight round-trip sweep (exact 0- and 1-decimal lb values)
  for (const lb of [95, 118.4, 155, 179.2, 180, 180.5, 205.8, 310]) {
    const kg = vm.runInContext(`inputBodyWeightToKg(${lb}, "lb")`, app.ctx);
    const back = vm.runInContext(`fmtBodyWtInput(${kg}, "lb")`, app.ctx);
    assert.equal(back, String(lb), `body weight ${lb} lb -> ${kg} kg must round-trip to ${lb} lb (got ${back})`);
  }

  // Workout load round-trip sweep (integers, halves, quarters — zero 134.9 drift!)
  for (const lb of [2.5, 5, 12.5, 45, 95, 132.5, 135, 135.25, 135.5, 185, 225, 315, 405]) {
    const canonStr = vm.runInContext(`inputLoadStrToCanon(${JSON.stringify(String(lb))}, "lb")`, app.ctx);
    const backInput = vm.runInContext(`fmtLoadInput(${JSON.stringify(canonStr)}, "lb")`, app.ctx);
    const backDisplay = vm.runInContext(`fmtLoadNum(${Number(canonStr)}, "lb")`, app.ctx);
    assert.equal(backInput, String(lb), `load ${lb} lb -> ${canonStr} kg must round-trip input to ${lb}`);
    assert.equal(backDisplay, String(lb), `load ${lb} lb -> ${canonStr} kg must round-trip display to ${lb}`);
  }

  // Cross-unit display: 40 kg -> 40 in kg mode, 88.2 in lb mode; 135 lb (61.235 kg) -> 135 in lb, 61.2 in kg
  assert.equal(vm.runInContext('fmtLoadNum(40, "kg")', app.ctx), '40');
  assert.equal(vm.runInContext('fmtLoadNum(40, "lb")', app.ctx), '88.2');
  assert.equal(vm.runInContext('fmtLoadNum(61.235, "lb")', app.ctx), '135');
  assert.equal(vm.runInContext('fmtLoadNum(61.235, "kg")', app.ctx), '61.2');

  // Unit-aware progression increments and warm-up / deload rounding
  const benchNextKg = vm.runInContext('nextLoadKg(lbToKg(135), 2.5, "lb")', app.ctx);
  assert.equal(vm.runInContext(`fmtLoadNum(${benchNextKg}, "lb")`, app.ctx), '140', '135 lb + 2.5kg-tier inc -> 140 lb (+5 lb)');
  const squatNextKg = vm.runInContext('nextLoadKg(lbToKg(225), 5, "lb")', app.ctx);
  assert.equal(vm.runInContext(`fmtLoadNum(${squatNextKg}, "lb")`, app.ctx), '235', '225 lb + 5kg-tier inc -> 235 lb (+10 lb)');
  const latNextKg = vm.runInContext('nextLoadKg(lbToKg(20), 1, "lb")', app.ctx);
  assert.equal(vm.runInContext(`fmtLoadNum(${latNextKg}, "lb")`, app.ctx), '22.5', '20 lb + 1kg-tier inc -> 22.5 lb (+2.5 lb)');
  assert.equal(vm.runInContext('fmtWarmupNum(lbToKg(135) * 0.5, "lb")', app.ctx), '70');
  assert.equal(vm.runInContext('fmtWarmupNum(lbToKg(135) * 0.7, "lb")', app.ctx), '95');
  assert.equal(vm.runInContext('fmtWarmupNum(lbToKg(135) * 0.9, "lb")', app.ctx), '120');
  assert.equal(vm.runInContext('fmtLoadNum(roundPlateKg(lbToKg(135) * 0.6, "lb"), "lb")', app.ctx), '80');

  // BLS calorie/protein/macro & cardio METs invariance across kg vs lb mode
  const tgLb = vm.runInContext('targets()', app.ctx);
  const cardioLb = vm.runInContext('cardioSessionKcal({ type: "bike", minutes: 30, intensity: "mod" }, "2026-12-14")', app.ctx);
  vm.runInContext('S.profile.weightUnit = "kg"', app.ctx);
  const tgKg = vm.runInContext('targets()', app.ctx);
  const cardioKg = vm.runInContext('cardioSessionKcal({ type: "bike", minutes: 30, intensity: "mod" }, "2026-12-14")', app.ctx);
  assert.deepEqual(tgLb, tgKg, 'BLS targets (BMR, TDEE, kcal, protein, carbs, fat) must be 100% invariant to weightUnit');
  assert.equal(cardioLb, cardioKg, 'Cardio net METs kcal must be 100% invariant to weightUnit');
  // Expected: 5.8 * 81.6466 * 0.5 = 236.775 -> 237 kcal
  assert.equal(cardioLb, Math.round(5.8 * 81.6466 * 0.5));
});

/* ========================================================================= */
/* 3. Legacy default ('kg'), Setup toggle, Me 1-tap toggle & error rollback  */
/* ========================================================================= */
test('3. Existing profiles without weightUnit default to kg; Setup & Me toggles convert cleanly and roll back on failure', async () => {
  // Legacy user with NO weightUnit field -> MUST default to kg
  const legacy = mountUnitApp({
    lang: 'en',
    profile: {
      sex: 'm', age: 28, height: 175, weight: 70, bf: 15, steps: 9500,
      exp: 'mid', stage: 'cut', trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-11-20', injuries: [], supps: [], guideDismissed: true
    }
  });
  await legacy.init();
  assert.equal(vm.runInContext('getWeightUnit()', legacy.ctx), 'kg');
  assert.match(legacy.appEl.innerHTML, /Weight kg/);

  // Switch to Me tab and verify 1-tap toggle works and persists to cloud profile
  await legacy.clickAct('tab', 'me');
  assert.match(legacy.appEl.innerHTML, /id="me-unit-kg"[^>]*aria-pressed="true"/);
  assert.match(legacy.appEl.innerHTML, /70 kg/);

  await legacy.clickAct('weight-unit', 'lb');
  assert.equal(legacy.docs.get('app/profile').weightUnit, 'lb');
  assert.equal(legacy.docs.get('app/profile').weight, 70, 'canonical kg weight must remain untouched on unit toggle');
  assert.match(legacy.appEl.innerHTML, /id="me-unit-lb"[^>]*aria-pressed="true"/);
  assert.match(legacy.appEl.innerHTML, /154\.3 lb/);

  // Failed cloud save rolls back weightUnit cleanly
  legacy.setFailNextProfileWrite(true);
  await legacy.clickAct('weight-unit', 'kg');
  assert.equal(vm.runInContext('getWeightUnit()', legacy.ctx), 'lb', 'failed cloud write must roll back optimistic unit');
  assert.match(legacy.appEl.innerHTML, /id="me-unit-lb"[^>]*aria-pressed="true"/);

  // Edit profile in lb mode WITHOUT modifying weight (still "154.3") -> preserves exact canonical 70 kg
  await legacy.clickAct('edit');
  assert.match(legacy.appEl.innerHTML, /id="setup-unit-lb"[^>]*aria-pressed="true"/);
  assert.match(legacy.appEl.innerHTML, /id="f-weight"[^>]*value="154\.3"/);
  await vm.runInContext(`submitSetup({ _data: {
    sex: "m", age: "28", height: "175", weight: "154.3", weightUnit: "lb", bf: "15",
    steps: "12000", exp: "mid", stage: "cut", trainDays: ["1","3","5"], slot: "eve",
    equipment: "gym", injuries: [], injNote: "", supps: []
  } })`, legacy.ctx);
  assert.equal(legacy.docs.get('app/profile').weight, 70, 'unchanged displayed weight in lb edit must preserve exact canonical 70 kg');
  assert.equal(legacy.docs.get('app/profile').weightUnit, 'lb');

  // Fresh Setup choosing lb and typing 180 -> stores canonical 81.6466 kg + weightUnit:'lb'
  const fresh = mountUnitApp({ lang: 'en', profile: null });
  await fresh.init();
  assert.match(fresh.appEl.innerHTML, /id="setup-unit-kg"[^>]*aria-pressed="true"/);
  await fresh.clickAct('setup-unit', 'lb');
  assert.match(fresh.appEl.innerHTML, /id="setup-unit-lb"[^>]*aria-pressed="true"/);
  assert.match(fresh.appEl.innerHTML, /Weight lb/);
  assert.match(fresh.appEl.innerHTML, /id="f-weight"[^>]*placeholder="155"/);
  await vm.runInContext(`submitSetup({ _data: {
    sex: "m", age: "30", height: "180", weight: "180", weightUnit: "lb", bf: "14",
    steps: "9500", exp: "mid", stage: "cut", trainDays: ["1","3","5"], slot: "am",
    equipment: "gym", injuries: [], injNote: "", supps: ["creatine"]
  } })`, fresh.ctx);
  assert.equal(fresh.docs.get('app/profile').weightUnit, 'lb');
  assert.equal(fresh.docs.get('app/profile').weight, 81.6466);
  // Quick Start step 1 pre-fills exact 180 lb (no 179.9 drift!)
  assert.match(fresh.appEl.innerHTML, /id="qs-weight"[^>]*value="180"/);
  assert.match(fresh.appEl.innerHTML, /<span class="qs-unit" aria-hidden="true">lb<\/span>/);
  // Out-of-bounds validation in lb (44-770 lb)
  fresh.fireInput('qs-weight', '30');
  await fresh.clickAct('qs-save-weight');
  assert.match(fresh.toastEl.textContent, /44–770 lb/);
  // Valid 180.5 lb quick-start weight check-in saves canonical kg and round-trips to 180.5 in #c-weight
  fresh.fireInput('qs-weight', '180.5');
  await fresh.clickAct('qs-save-weight');
  assert.equal(fresh.docs.get('days/2026-12-14').checkin.weight, 81.8734);
  assert.match(fresh.appEl.innerHTML, /id="c-weight"[^>]*value="180\.5"/);
});

/* ========================================================================= */
/* 4. Today workout flows, Progress charts, Review & AI prompts in lb mode   */
/* ========================================================================= */
test('4. Full lb mode across Today (last-weight, Use, Same, modal, breakthroughs), Progress, Review, AI prompt & zh/en parity', async () => {
  const days = {
    '2026-11-30': {
      date: '2026-11-30',
      checkin: { weight: 82.5538, steps: 9500, sleep: 7.5 }, // 182 lb
      meals: [{ id: 'm0', type: '早餐', text: 'oats', est: { kcal: 500, protein: 40, carbs: 60, fat: 10 } }, { id: 'm0b', type: '晚餐', text: 'chicken', est: { kcal: 1200, protein: 120, carbs: 100, fat: 30 } }]
    },
    '2026-12-03': { date: '2026-12-03', checkin: { weight: 82.327, steps: 9200, sleep: 7.5 } },  // 181.5 lb
    '2026-12-05': { date: '2026-12-05', checkin: { weight: 82.1002, steps: 9800, sleep: 7.5 } }, // 181 lb
    '2026-12-07': {
      date: '2026-12-07',
      checkin: { weight: 81.8734, steps: 9500, sleep: 7.5 }, // 180.5 lb
      workout: {
        key: 'push', done: true, feel: 2, pain: 'none', deload: false,
        plan: [{ name: '上斜杠铃卧推', sets: 3, lo: 4, hi: 6, rest: '3 分钟', inc: 2.5, orig: '上斜杠铃卧推' }],
        exercises: [{ name: '上斜杠铃卧推', orig: '上斜杠铃卧推', sets: [{ w: '61.235', r: '6' }, { w: '61.235', r: '5' }, { w: '61.235', r: '5' }] }] // 135 lb!
      }
    },
    '2026-12-10': { date: '2026-12-10', checkin: { weight: 81.6466, steps: 9500, sleep: 7.5 } }, // 180 lb
    '2026-12-12': {
      date: '2026-12-12',
      checkin: { weight: 81.4198, steps: 9600, sleep: 7.5 }, // 179.5 lb
      meals: [
        { id: 'm1', type: '早餐', text: 'eggs', est: { kcal: 600, protein: 50, carbs: 50, fat: 20 } },
        { id: 'm2', type: '晚餐', text: 'steak', est: { kcal: 1200, protein: 120, carbs: 110, fat: 30 } }
      ]
    },
    '2026-12-13': {
      date: '2026-12-13',
      checkin: { weight: 81.193, steps: 9400, sleep: 7.5 }, // 179 lb
      meals: [
        { id: 'm3', type: '早餐', text: 'yogurt', est: { kcal: 600, protein: 50, carbs: 50, fat: 20 } },
        { id: 'm4', type: '晚餐', text: 'salmon', est: { kcal: 1200, protein: 120, carbs: 110, fat: 30 } }
      ]
    }
  };

  const app = mountUnitApp({ lang: 'en', days });
  await app.init();

  // Lock today to Push so ex 0 (Incline Barbell Bench Press) has prior 135 lb history
  await app.clickAct('override', 'push');
  const todayHtml = app.appEl.innerHTML;

  // Verify Today workout card in lb (English, zero CJK leakage)
  assert.equal(CJK_RE.test(visibleTextOf(todayHtml)), false, 'English Today in lb mode must have zero CJK');
  assert.match(todayHtml, /Last 135 lb/, 'external last-weight ref must display exact 135 lb');
  assert.match(todayHtml, /Use 135 lb/, '1-tap reuse button must display exact 135 lb');
  assert.match(todayHtml, /move up to 140 lb today/, 'double progression must suggest +5 lb -> 140 lb');
  assert.match(todayHtml, /Weight lb/, 'set weight header must show Weight lb');
  assert.match(todayHtml, /id="w-0-0-w"[^>]*placeholder="lb"/, 'weighted input placeholder must be lb');
  assert.match(todayHtml, /Warm-up: 70 lb × 10 reps, 100 lb × 4 reps, 125 lb × 1 rep/, 'warm-up for 140 lb must round to 5 lb plates');

  // 1-tap "Use 135 lb" fills Set 1 canonically as 61.235 kg and renders "135" in #w-0-0-w
  await app.clickAct('use-last-w', '0', { w: '61.235' });
  assert.match(app.appEl.innerHTML, /id="w-0-0-w"[^>]*value="135"/);
  assert.equal(vm.runInContext('S.drafts["2026-12-14|push"].exercises[0].sets[0].w', app.ctx), '61.235');

  // Type 140 lb x 6 reps on Set 1 -> Same button on Set 2 carries aria-label "140 lb × 6 reps"
  app.fireInput('w-0-0-w', '140', { set: '0.0.w' });
  app.fireInput('w-0-0-r', '6', { set: '0.0.r' });
  vm.runInContext('render()', app.ctx);
  assert.match(app.appEl.innerHTML, /id="set-same-0-1"[^>]*aria-label="Same as previous set \([^"]+ Set 2: 140 lb × 6 reps\)"/);

  // Click Same on Set 2 -> fills DOM #w-0-1-w with "140" and canonical draft with "63.5029"
  const w01 = app.setEl('w-0-1-w', { value: '', dataset: { set: '0.1.w' } });
  const r01 = app.setEl('w-0-1-r', { value: '', dataset: { set: '0.1.r' } });
  await app.clickAct('copy-prev-w', '0.1');
  assert.equal(w01.value, '140');
  assert.equal(r01.value, '6');
  assert.equal(vm.runInContext('S.drafts["2026-12-14|push"].exercises[0].sets[1].w', app.ctx), '63.5029');

  // Leave Set 3 weight blank with 6 reps -> triggers Missing Weight modal showing "Save using 140 lb"
  app.fireInput('w-0-2-r', '6', { set: '0.2.r' });
  await app.clickAct('save-workout');
  assert.match(app.appEl.innerHTML, /id="missing-weight-dialog"/);
  assert.match(app.appEl.innerHTML, /use 140 lb from this card/);
  assert.match(app.appEl.innerHTML, /Save using 140 lb/);

  // Confirm "Save using 140 lb" -> saves workout & shows "+5 lb vs last (140 lb × 6 reps)" breakthrough!
  await app.clickAct('mw-fill-save');
  assert.equal(app.docs.get('days/2026-12-14').workout.exercises[0].sets[2].w, '63.5029');
  assert.match(app.appEl.innerHTML, /Incline Barbell Bench Press: \+5 lb vs last \(140 lb × 6 reps\)/);

  // Switch to Progress (Log) tab -> verify KPI, weight chart, lift chart, 3-session history, balance & daily rows in lb
  await app.clickAct('tab', 'log');
  const logHtml = app.appEl.innerHTML;
  assert.equal(CJK_RE.test(visibleTextOf(logHtml)), false, 'English Progress in lb mode must have zero CJK');
  assert.match(logHtml, /7-day avg lb/);
  assert.match(logHtml, /179\.5 lb/);
  assert.match(logHtml, /140 lb × 6 reps · 140 lb × 6 reps · 140 lb × 6 reps/);
  assert.match(logHtml, /135 lb × 6 reps · 135 lb × 5 reps · 135 lb × 5 reps/);
  assert.match(logHtml, /Chart plots Est\. 1RM \(~168 lb\)/);
  assert.match(logHtml, /lb\/wk expected/);

  // Switch to Review (Feedback) tab -> verify auto-check in lb + 14-day AI coach prompt instructs lb
  await app.clickAct('tab', 'fb');
  const fbHtml = app.appEl.innerHTML;
  assert.equal(CJK_RE.test(visibleTextOf(fbHtml)), false, 'English Review in lb mode must have zero CJK');
  assert.match(fbHtml, /7-day avg 179\.5 lb/);

  const promptEn = vm.runInContext('buildFeedbackPrompt("bench feels solid", "en")', app.ctx);
  assert.match(promptEn, /preferred unit: lb/);
  assert.match(promptEn, /express all weights, load increments, and weight-change numbers in lb/);
  assert.match(promptEn, /140lb×6/);
  assert.match(promptEn, /weight 179\.5lb/);

  const promptZh = vm.runInContext('buildFeedbackPrompt("卧推很稳", "zh")', app.ctx);
  assert.match(promptZh, /使用单位：lb/);
  assert.match(promptZh, /请统一使用 lb，不要混用 kg/);
  assert.match(promptZh, /140lb×6/);

  // Switch to Chinese UI while staying in lb mode -> verify localized zh labels use lb
  await app.clickAct('lang', 'zh');
  await app.clickAct('tab', 'today');
  assert.match(app.appEl.innerHTML, /上斜杠铃卧推：比上次 \+5 lb（140 lb × 6次）/);
  assert.match(app.appEl.innerHTML, /体重 lb/);
  await app.clickAct('tab', 'me');
  assert.match(app.appEl.innerHTML, /180 lb/);
  assert.match(app.appEl.innerHTML, /体重与负重单位/);

  // Guide mentions kg / lb switching in both zh and en
  assert.match(GUIDE_HTML, /kg \/ lb/);
  assert.match(GUIDE_HTML, /switch kg \/ lb anytime in Setup or Me/);
});

/* ========================================================================= */
/* 5. Real HTTP Server + Cloud Sync + Export + Chromium Playwright + axe-core*/
/* ========================================================================= */
test('5. HTTP API validation/export + 390x844 Chromium Playwright & axe-core E2E for kg/lb toggle (en & zh, light & dark)', async (t) => {
  const pw = loadPlaywright();
  if (!pw) { t.skip('playwright not available'); return; }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lr-unit-toggle-'));
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const secret = crypto.randomBytes(32).toString('hex');
  const srvEnv = {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    DATA_DIR: tmpDir,
    AUTH_BASE_URL: baseUrl,
    AUTH_SECRET: secret,
    COOKIE_SECURE: '0',
    TRUST_PROXY: '0',
    MAIL_MODE: 'file',
    OPENROUTER_API_KEY: '',
    GEMINI_API_KEY: ''
  };

  let stderr = '';
  const server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: srvEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stderr.on('data', d => { stderr += d.toString(); });
  t.after(async () => {
    if (server.exitCode === null) {
      const stopped = new Promise(r => server.once('exit', r));
      server.kill('SIGTERM');
      await stopped;
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });
  await waitForHealth(baseUrl, server, () => stderr);

  const email = 'us.lifter@example.com';
  const password = 'StrongPassword123!';
  const invRes = spawnSync(process.execPath, ['scripts/auth-admin.js', 'invite', email], {
    cwd: ROOT, env: srvEnv, encoding: 'utf8', timeout: 5000
  });
  assert.equal(invRes.status, 0, invRes.stderr);
  const invite = JSON.parse(invRes.stdout);

  const browser = await pw.chromium.launch({ headless: true, executablePath: pw.executablePath, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const axeSrc = fs.readFileSync(AXE_PATH, 'utf8');

  const runAxe = async (page, label) => {
    const res = await page.evaluate(async src => {
      if (!window.axe) (0, eval)(src);
      return window.axe.run(document, {
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
        rules: { 'nested-interactive': { enabled: true } }
      });
    }, axeSrc);
    const bad = res.violations.filter(v => v.impact === 'serious' || v.impact === 'critical' || v.id === 'nested-interactive');
    assert.deepEqual(bad.map(v => ({ id: v.id, impact: v.impact })), [], `axe violations on ${label}`);
  };

  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'en-US', reducedMotion: 'reduce', colorScheme: 'light' });
  const page = await context.newPage();

  const cspErrors = [];
  const pageErrors = [];
  page.on('console', m => { if (m.type() === 'error' && /content security policy/i.test(m.text())) cspErrors.push(m.text()); });
  page.on('pageerror', e => pageErrors.push(e.message));

  // Sign up, verify email, sign in
  await page.goto(`${baseUrl}/login.html?lang=en&invite=${encodeURIComponent(invite.token)}&email=${encodeURIComponent(invite.email)}`);
  await page.fill('#n', 'USLifter');
  await page.fill('#p', password);
  await page.check('#c-terms');
  await page.check('#c-sensitive');
  await page.click('#go');
  const mailDir = path.join(tmpDir, 'mail');
  let verifyMail = null;
  for (let i = 0; i < 60 && !verifyMail; i++) {
    if (fs.existsSync(mailDir)) {
      verifyMail = fs.readdirSync(mailDir)
        .map(f => JSON.parse(fs.readFileSync(path.join(mailDir, f), 'utf8')))
        .find(m => m.kind === 'verify');
    }
    if (!verifyMail) await new Promise(r => setTimeout(r, 100));
  }
  assert.ok(verifyMail?.url, 'expected verification email');
  const verifyUrl = new URL(verifyMail.url);
  await page.goto(`${baseUrl}${verifyUrl.pathname}${verifyUrl.search}`);
  await page.getByText('Email verified. Please sign in.', { exact: true }).waitFor({ timeout: 8000 });
  await page.fill('#e', email);
  await page.fill('#p', password);
  await page.click('#go');
  await page.waitForURL(u => u.pathname === '/' || u.pathname === '/index.html', { timeout: 10000 });
  await page.locator('#setup').waitFor({ state: 'visible', timeout: 8000 });

  // Server validation: invalid weightUnit rejected with 400 invalid_weight_unit
  const apiCheck = await page.evaluate(async () => {
    const me = await (await fetch('/api/me', { credentials: 'same-origin' })).json();
    const profilePath = `data/users/${me.id}/app/app/profile`;
    const r = await fetch(`/api/doc?path=${encodeURIComponent(profilePath)}`, {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Bojin': '1' },
      body: JSON.stringify({ data: { weight: 81.6466, weightUnit: 'stones' } })
    });
    return { status: r.status, body: await r.json() };
  });
  assert.equal(apiCheck.status, 400);
  assert.equal(apiCheck.body.error, 'invalid_weight_unit');

  // Select lb in Setup, enter 180 lb, build plan
  await page.locator('#setup-unit-lb').click();
  assert.equal(await page.locator('#setup-unit-lb').getAttribute('aria-pressed'), 'true');
  await runAxe(page, 'Setup (en, lb, light)');
  await page.locator('#f-age').fill('29');
  await page.locator('#f-height').fill('178');
  await page.locator('#f-weight').fill('180');
  await page.locator('#setup button[type="submit"]').click();
  await page.locator('#quickstart-card').waitFor();

  // Quick Start pre-fills exact 180 lb
  assert.equal(await page.locator('#qs-weight').inputValue(), '180');
  await page.locator('[data-act="qs-save-weight"]').click();
  await page.locator('[data-qs-next="meal"]').waitFor({ state: 'visible', timeout: 8000 });
  assert.equal(await page.locator('#c-weight').inputValue(), '180');

  // Switch today to Push, log 135 lb x 6 reps, save workout
  await page.locator('#today-switcher [data-v="push"]').click();
  await page.locator('#w-0-0-w').waitFor();
  assert.equal(await page.locator('#w-0-0-w').getAttribute('placeholder'), 'lb');
  await page.locator('#w-0-0-w').fill('135');
  await page.locator('#w-0-0-r').fill('6');
  await page.locator('#save-workout-btn').click();
  await page.locator('#workout-done-summary').waitFor();

  // Reload page -> verify 180 lb body weight and 135 lb workout set round-trip with ZERO drift!
  await page.reload({ waitUntil: 'networkidle' });
  await page.locator('#c-weight').waitFor();
  assert.equal(await page.locator('#c-weight').inputValue(), '180');
  assert.equal(await page.locator('#w-0-0-w').inputValue(), '135');

  // Check Progress tab in lb
  await page.locator('#tabs [data-v="log"]').click();
  await page.locator('#log-lift-card').waitFor();
  assert.match(await page.locator('#app').textContent(), /135 lb × 6 reps/);
  assert.match(await page.locator('#app').textContent(), /180 lb/);

  // Check Me tab: toggle lb -> kg -> lb and verify live updates + zero overflow + axe-core clean (light & dark)
  await page.locator('#tabs [data-v="me"]').click();
  await page.locator('#me-unit-lb').waitFor();
  assert.equal(await page.locator('#me-unit-lb').getAttribute('aria-pressed'), 'true');
  assert.match(await page.locator('#app').textContent(), /180 lb/);

  const overflowLb = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflowLb <= 1, `unexpected horizontal overflow on Me (lb): ${overflowLb}`);
  await runAxe(page, 'Me (en, lb, light)');

  await page.emulateMedia({ colorScheme: 'dark' });
  await runAxe(page, 'Me (en, lb, dark)');

  // Toggle to kg -> 180 lb displays as 81.6 kg, then toggle back to lb -> exact 180 lb!
  await page.locator('#me-unit-kg').click();
  await page.waitForFunction(() => document.querySelector('#me-unit-kg')?.getAttribute('aria-pressed') === 'true');
  assert.match(await page.locator('#app').textContent(), /81\.6 kg/);

  await page.locator('#me-unit-lb').click();
  await page.waitForFunction(() => document.querySelector('#me-unit-lb')?.getAttribute('aria-pressed') === 'true');
  assert.match(await page.locator('#app').textContent(), /180 lb/);

  // Real-browser regression for #2: Edit Profile repeated lb -> kg -> lb toggle has zero 179.9 drift!
  await page.locator('[data-act="edit"]').click();
  await page.locator('#setup').waitFor();
  assert.equal(await page.locator('#f-weight').inputValue(), '180');
  await page.locator('#setup-unit-kg').click();
  assert.equal(await page.locator('#f-weight').inputValue(), '81.6');
  await page.locator('#setup-unit-lb').click();
  assert.equal(await page.locator('#f-weight').inputValue(), '180');
  await page.locator('#setup button[type="submit"]').click();
  await page.locator('#c-weight').waitFor();
  assert.equal(await page.locator('#c-weight').inputValue(), '180');
  await page.locator('#tabs [data-v="me"]').click();
  await page.locator('#me-unit-lb').waitFor();

  // Wait for final lb toggle commit to settle, then verify NDJSON export preserves weightUnit:'lb' & canonical kg values
  await page.waitForTimeout(200);
  const expObj = await page.evaluate(async () => {
    const r = await fetch('/api/account/export', { credentials: 'same-origin' });
    return { status: r.status, text: await r.text() };
  });
  assert.equal(expObj.status, 200);
  const rows = expObj.text.split('\n').filter(Boolean).map(l => JSON.parse(l));
  const profileLine = rows.find(r => r.kind === 'document' && r.path.endsWith('/profile'));
  assert.ok(profileLine, 'expected profile doc in account export');
  assert.equal(profileLine.data.weightUnit, 'lb');
  assert.equal(profileLine.data.weight, 81.6466);
  const dayLine = rows.find(r => r.kind === 'document' && /\/days\/\d{4}-\d{2}-\d{2}$/.test(r.path));
  assert.ok(dayLine, 'expected day doc in account export');
  assert.equal(dayLine.data.checkin.weight, 81.6466);
  assert.equal(dayLine.data.workout.exercises[0].sets[0].w, '61.235');

  // Sign out and sign back in -> verify weightUnit:'lb' and exact 180 lb / 135 lb persist across auth sessions
  await page.locator('[data-act="logout"]').click();
  await page.waitForURL(u => u.pathname === '/login.html', { timeout: 8000 });
  await page.fill('#e', email);
  await page.fill('#p', password);
  await page.click('#go');
  await page.waitForURL(u => u.pathname === '/' || u.pathname === '/index.html', { timeout: 10000 });
  await page.locator('#c-weight').waitFor({ state: 'visible', timeout: 8000 });
  assert.equal(await page.locator('#c-weight').inputValue(), '180');
  assert.equal(await page.locator('#w-0-0-w').inputValue(), '135');

  // Verify NDJSON export preserves weightUnit:'lb' & canonical kg values
  assert.deepEqual(cspErrors, [], `unexpected CSP errors: ${cspErrors.join('; ')}`);
  assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('; ')}`);
});

/* ========================================================================= */
/* 6. Codex Round 1 Review Regressions (#1 through #7)                       */
/* ========================================================================= */
test('6. Codex Round 1 regressions (#1-#7): Edit Profile draft sync, lossless repeated toggle, JS bounds, offline rollback, AI lb increments, >5kg scaling & warm-up/deload snap', async () => {
  const app = mountUnitApp({ lang: 'en' });
  await app.init();

  // --- #1: submitSetup unit switch converts unsaved Today S.cfill body-weight drafts ---
  app.fireInput('c-weight', '180');
  assert.equal(vm.runInContext('S.cfill["2026-12-14"].weight', app.ctx), '180');
  await app.clickAct('tab', 'me');
  await app.clickAct('edit');
  await app.clickAct('setup-unit', 'kg');
  await vm.runInContext(`submitSetup({ _data: {
    sex: "m", age: "28", height: "175", weight: "81.6", weightUnit: "kg", bf: "15",
    steps: "9500", exp: "mid", stage: "cut", trainDays: ["1","3","5"], slot: "am",
    equipment: "gym", injuries: [], injNote: "", supps: ["creatine"]
  } })`, app.ctx);
  assert.equal(vm.runInContext('getWeightUnit()', app.ctx), 'kg');
  assert.equal(vm.runInContext('S.cfill["2026-12-14"].weight', app.ctx), '81.6', '#1: unsaved #c-weight draft must convert 180 lb -> 81.6 kg');
  app.setEl('c-weight', { value: '81.6' });
  await app.clickAct('save-checkin');
  assert.equal(app.docs.get('days/2026-12-14').checkin.weight, 81.6466, '#1: saving converted draft must preserve exact canonical 81.6466 kg (180 lb), NOT 180 kg!');

  // --- #2: Repeated unit toggling (lb -> kg -> lb -> kg -> lb) has ZERO 0.1 lb rounding drift ---
  await app.clickAct('tab', 'me');
  await app.clickAct('weight-unit', 'lb');
  await app.clickAct('edit');
  // Simulate DOM form for syncSetupFormIntoUi (mirrors browser form values across re-renders)
  const setupForm = app.setEl('setup', { _data: {} });
  const setSetupFormWeight = wStr => {
    setupForm._data = {
      sex: 'm', age: '28', height: '175', weight: wStr,
      weightUnit: vm.runInContext('S.setupUi.weightUnit', app.ctx),
      bf: '15', steps: '9500', exp: 'mid', stage: 'cut',
      trainDays: ['1', '3', '5'], slot: 'am', equipment: 'gym',
      injuries: [], injNote: '', supps: ['creatine']
    };
  };
  setSetupFormWeight('180');
  await app.clickAct('setup-unit', 'kg');
  let setupWeightVal = vm.runInContext('S.setupUi.draft.weight', app.ctx);
  assert.equal(setupWeightVal, '81.6');
  setSetupFormWeight(setupWeightVal);
  await app.clickAct('setup-unit', 'lb');
  setupWeightVal = vm.runInContext('S.setupUi.draft.weight', app.ctx);
  assert.equal(setupWeightVal, '180', '#2: Edit Profile lb -> kg -> lb must stay exact 180, never 179.9!');
  setSetupFormWeight(setupWeightVal);
  await app.clickAct('setup-unit', 'kg');
  setupWeightVal = vm.runInContext('S.setupUi.draft.weight', app.ctx);
  assert.equal(setupWeightVal, '81.6');
  setSetupFormWeight(setupWeightVal);
  await app.clickAct('setup-unit', 'lb');
  setupWeightVal = vm.runInContext('S.setupUi.draft.weight', app.ctx);
  assert.equal(setupWeightVal, '180');
  await vm.runInContext(`submitSetup({ _data: {
    sex: "m", age: "28", height: "175", weight: "180", weightUnit: "lb", bf: "15",
    steps: "9500", exp: "mid", stage: "cut", trainDays: ["1","3","5"], slot: "am",
    equipment: "gym", injuries: [], injNote: "", supps: ["creatine"]
  } })`, app.ctx);
  assert.equal(app.docs.get('app/profile').weight, 81.6466, '#2: submitting after repeated toggles saves exact 81.6466 kg');

  // Same lossless repeated toggle on S.cfill[date].weight via Me setWeightUnit
  await app.clickAct('tab', 'today');
  app.fireInput('c-weight', '180');
  await app.clickAct('tab', 'me');
  await app.clickAct('weight-unit', 'kg');
  assert.equal(vm.runInContext('S.cfill["2026-12-14"].weight', app.ctx), '81.6');
  await app.clickAct('weight-unit', 'lb');
  assert.equal(vm.runInContext('S.cfill["2026-12-14"].weight', app.ctx), '180', '#2: S.cfill lb -> kg -> lb must stay exact 180, never 179.9!');
  await app.clickAct('tab', 'today');
  app.setEl('c-weight', { value: '180' });
  await app.clickAct('save-checkin');
  assert.equal(app.docs.get('days/2026-12-14').checkin.weight, 81.6466);

  // --- #3: JS WEIGHT_BOUNDS[u] enforcement in BOTH submitSetup AND save-checkin ---
  // save-checkin rejects out-of-bounds values in lb (44..770) and kg (20..350)
  for (const badLb of ['-10', '0', '30', '800']) {
    app.setEl('c-weight', { value: badLb });
    await app.clickAct('save-checkin');
    assert.match(app.toastEl.textContent, /44–770 lb/, `#3: save-checkin must reject ${badLb} lb`);
    assert.equal(app.docs.get('days/2026-12-14').checkin.weight, 81.6466, `#3: rejected ${badLb} lb must not overwrite saved checkin`);
  }
  // submitSetup rejects 30 lb (below 44 lb) and 800 lb (above 770 lb)
  const errEl = app.setEl('setup-err', { hidden: true, textContent: '' });
  app.setEl('f-weight', { value: '30' });
  await vm.runInContext(`submitSetup({ _data: {
    sex: "m", age: "28", height: "175", weight: "30", weightUnit: "lb", bf: "15",
    steps: "9500", exp: "mid", stage: "cut", trainDays: ["1","3","5"], slot: "am",
    equipment: "gym", injuries: [], injNote: "", supps: []
  } })`, app.ctx);
  assert.equal(errEl.hidden, false, '#3: submitSetup must surface bounds error for 30 lb');
  assert.match(errEl.textContent, /44–770 lb/);
  assert.equal(app.docs.get('app/profile').weight, 81.6466, '#3: 30 lb must not overwrite profile');

  // --- #4: setWeightUnit failed-write rollback converts newly-typed Today draft from optimistic unit back to prev ---
  await app.clickAct('tab', 'me');
  let releaseWrite;
  const writeGate = new Promise(resolve => { releaseWrite = resolve; });
  app.setHoldNextProfileWrite(() => writeGate);
  app.setFailNextProfileWrite(true);
  const switchPromise = app.clickAct('weight-unit', 'kg');
  // Optimistic unit is now kg; user navigates to Today and types "81" (81 kg) BEFORE write rejects
  assert.equal(vm.runInContext('getWeightUnit()', app.ctx), 'kg');
  await app.clickAct('tab', 'today');
  app.fireInput('c-weight', '81');
  // Now let the cloud write fail -> triggers rollback to lb
  releaseWrite();
  await switchPromise;
  assert.equal(vm.runInContext('getWeightUnit()', app.ctx), 'lb', '#4: unit rolled back to lb');
  assert.equal(vm.runInContext('S.cfill["2026-12-14"].weight', app.ctx), '178.6', '#4: newly-typed 81 kg converted to 178.6 lb on rollback');
  app.setEl('c-weight', { value: '178.6' });
  await app.clickAct('save-checkin');
  assert.equal(app.docs.get('days/2026-12-14').checkin.weight, 81, '#4: saving after rollback persists exact 81 kg, never 81 lb (36.741 kg)!');

  // --- #5: buildFeedbackPrompt renders unit-aware lb double-progression increments (no mixed kg instructions) ---
  const pEnLb = vm.runInContext('buildFeedbackPrompt("", "en")', app.ctx);
  assert.match(pEnLb, /\+10 lb for lower body\/deadlift, \+5 lb for bench\/press\/row, \+2\.5–5 lb per dumbbell/);
  assert.doesNotMatch(pEnLb, /\+5 kg for lower body/);
  const pZhLb = vm.runInContext('buildFeedbackPrompt("", "zh")', app.ctx);
  assert.match(pZhLb, /下肢和硬拉 \+10 lb，卧推推举划船 \+5 lb，哑铃每只 \+2\.5–5 lb/);
  assert.doesNotMatch(pZhLb, /下肢和硬拉 \+5 kg/);
  // In kg mode, original metric increments remain intact
  vm.runInContext('S.profile.weightUnit = "kg"', app.ctx);
  assert.match(vm.runInContext('buildFeedbackPrompt("", "en")', app.ctx), /\+5 kg for lower body\/deadlift, \+2\.5 kg for bench\/press\/row, \+1–2 kg per dumbbell/);
  assert.match(vm.runInContext('buildFeedbackPrompt("", "zh")', app.ctx), /下肢和硬拉 \+5 kg，卧推推举划船 \+2\.5 kg，哑铃每只 \+1–2 kg/);
  vm.runInContext('S.profile.weightUnit = "lb"', app.ctx);

  // --- #6: incKgToDisplay & nextLoadKg scale cleanly for custom increments > 5 kg ---
  assert.equal(vm.runInContext('incKgToDisplay(1, "lb")', app.ctx), 2.5);
  assert.equal(vm.runInContext('incKgToDisplay(2.5, "lb")', app.ctx), 5);
  assert.equal(vm.runInContext('incKgToDisplay(5, "lb")', app.ctx), 10);
  assert.equal(vm.runInContext('incKgToDisplay(7.5, "lb")', app.ctx), 15);
  assert.equal(vm.runInContext('incKgToDisplay(10, "lb")', app.ctx), 20);
  assert.equal(vm.runInContext('incKgToDisplay(20, "lb")', app.ctx), 45);
  const nextCustomKg = vm.runInContext('nextLoadKg(lbToKg(200), 10, "lb")', app.ctx);
  assert.equal(vm.runInContext(`fmtLoadNum(${nextCustomKg}, "lb")`, app.ctx), '220', '#6: 200 lb + 10kg-tier inc -> 220 lb (+20 lb)');

  // --- #7: Warm-up & deload snap canonical kg -> display lb BEFORE multiplying percentage ---
  for (const [workLb, exp50] of [[25, '15'], [35, '20'], [65, '35'], [75, '40'], [115, '60'], [125, '65'], [155, '80']]) {
    assert.equal(
      vm.runInContext(`fmtWarmupNum(lbToKg(${workLb}), 0.5, "lb")`, app.ctx),
      exp50,
      `#7: ${workLb} lb × 0.5 must round UP from ${workLb * 0.5} to ${exp50} lb (no xx.49998 downward bias)`
    );
  }
  assert.equal(vm.runInContext('fmtWarmupNum(lbToKg(155), 0.7, "lb")', app.ctx), '110');
  assert.equal(vm.runInContext('fmtWarmupNum(lbToKg(155), 0.9, "lb")', app.ctx), '140');
  assert.equal(vm.runInContext('fmtLoadNum(roundPlateKg(lbToKg(155), 0.6, "lb"), "lb")', app.ctx), '95');
});
