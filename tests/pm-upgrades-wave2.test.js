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
const APP_HTML = fs.readFileSync(path.join(ROOT, 'app/index.html'), 'utf8');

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

function mountUnitApp({ lang = 'zh', fixedIso = '2026-12-14T12:00:00Z', profile = undefined, days = {}, feedback = [] } = {}) {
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
      sex: 'm', age: 28, height: 175, weight: 72, bf: 15, steps: 9000,
      exp: 'mid', stage: 'cut', trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-11-20', injuries: [], supps: [], guideDismissed: true
    };
    docs.set('app/profile', JSON.parse(JSON.stringify(baseProfile)));
  }
  for (const [d, val] of Object.entries(days)) {
    docs.set(`days/${d}`, JSON.parse(JSON.stringify(val)));
  }
  for (const f of feedback) {
    docs.set(`feedback/${f.id}`, JSON.parse(JSON.stringify(f)));
  }

  const store = {
    async get(p) { return docs.has(p) ? JSON.parse(JSON.stringify(docs.get(p))) : null; },
    async set(p, v) { docs.set(p, JSON.parse(JSON.stringify(v))); },
    async del(p) { docs.delete(p); },
    async commit(changes) {
      for (const ch of changes) {
        if (ch.after === null) docs.delete(ch.path);
        else if (ch.after !== undefined) docs.set(ch.path, JSON.parse(JSON.stringify(ch.after)));
      }
      return { ok: true };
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
    setAttribute() {},
    removeAttribute() {},
    focus() { document.activeElement = this; },
    scrollIntoView() {},
    contains() { return false; }
  });

  const appEl = makeEl('app');
  const tabsEl = makeEl('tabs');
  const toastEl = makeEl('toast');
  const srEl = makeEl('sr-status');
  const bodyEl = makeEl('body');
  const customEls = new Map();

  function queryById(id) {
    if (id === 'app') return appEl;
    if (id === 'tabs') return tabsEl;
    if (id === 'toast') return toastEl;
    if (id === 'sr-status') return srEl;
    if (customEls.has(id)) return customEls.get(id);
    if (new RegExp(`\\bid="${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`).test(appEl.innerHTML)) {
      const el = makeEl(id);
      el.value = undefined;
      return el;
    }
    return null;
  }

  const document = {
    documentElement: { lang: lang === 'en' ? 'en' : 'zh-CN' },
    body: bodyEl,
    title: '',
    activeElement: null,
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    removeEventListener() {},
    querySelector(sel) {
      if (sel.startsWith('#')) return queryById(sel.slice(1));
      return null;
    },
    querySelectorAll() { return []; },
    getElementById(id) { return queryById(id); },
    createElement(tag) { return makeEl(tag); }
  };

  let scrollYCalls = 0;
  const window = {
    location: { search: '', href: 'http://127.0.0.1/', origin: 'http://127.0.0.1', pathname: '/' },
    navigator: { languages: [lang === 'en' ? 'en-US' : 'zh-CN'], onLine: true },
    history: { replaceState() {} },
    scrollTo() { scrollYCalls++; },
    scrollY: 0,
    innerHeight: 844,
    innerWidth: 390,
    addEventListener() {},
    matchMedia: () => ({ matches: true }),
    ritual: { hosted: true }
  };

  const sandbox = {
    window, document, localStorage, navigator: window.navigator, location: window.location,
    Date: MockDate, setTimeout, clearTimeout, setInterval, clearInterval,
    console, URL, URLSearchParams, FormData, AbortController,
    Element: function Element() {},
    HTMLImageElement: function HTMLImageElement() {},
    requestAnimationFrame: fn => fn()
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(PAGE_SCRIPT, ctx);

  vm.runInContext(`
    S.store = __store;
    S.ready = true;
    S.cloud = true;
    S.uid = 'u-wave2';
    S.sample = { json: async () => ({}) };
    S.serverSample = S.sample;
  `, Object.assign(ctx, { __store: store }));

  async function init() {
    await vm.runInContext('loadAll()', ctx);
    vm.runInContext('render()', ctx);
  }

  async function click(act, v = '', extraDataset = {}) {
    const btn = {
      dataset: { act, v: String(v), ...extraDataset },
      disabled: false,
      closest(sel) {
        if (sel === '[data-act]') return btn;
        return null;
      }
    };
    const ev = { target: btn, preventDefault() {}, stopPropagation() {} };
    for (const fn of (listeners.click || [])) await fn(ev);
  }

  async function input(elObj) {
    const ev = { target: elObj };
    for (const fn of (listeners.input || [])) await fn(ev);
  }

  async function change(elObj) {
    const ev = { target: elObj };
    for (const fn of (listeners.change || [])) await fn(ev);
  }

  return {
    ctx, docs, store, appEl, tabsEl, toastEl, customEls,
    init, click, input, change,
    getScrollCalls: () => scrollYCalls
  };
}

// =========================================================================
// 1. Feature #7: Inline Edit Exercises, Reordering, exId Draft Preservation & Override Integrity
// =========================================================================
test('unit #7: inline routine exercise editor, up/down reorder, exId draft survival, exEdits override/tombstone safety & Setup reorder', async () => {
  const profile = {
    sex: 'm', age: 29, height: 176, weight: 73, steps: 9000,
    exp: 'mid', stage: 'cut', scheduleMode: 'flexible', daysPerWeek: 3, planSource: 'custom',
    trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym', startDate: '2026-11-20',
    injuries: [], supps: [], guideDismissed: true,
    customRoutines: [
      {
        id: 'rt_pull',
        name: '拉背日',
        exercises: [
          { exId: 'ex_lat', name: '高位下拉', sets: 3, lo: 8, hi: 12, timed: false, restSec: 90, inc: 2.5, bw: false },
          { exId: 'ex_row', name: '杠铃划船', sets: 3, lo: 8, hi: 12, timed: false, restSec: 120, inc: 2.5, bw: false },
          { exId: 'ex_curl', name: '哑铃弯举', sets: 3, lo: 10, hi: 15, timed: false, restSec: 60, inc: 1, bw: false }
        ]
      },
      {
        id: 'rt_other',
        name: '全身日',
        exercises: [
          { exId: 'ex_lat2', name: '高位下拉', sets: 3, lo: 8, hi: 12, timed: false, restSec: 90, inc: 2.5, bw: false }
        ]
      }
    ],
    // Stale scoped override on ex_lat + legacy name-keyed override on 杠铃划船 + legacy override on 高位下拉
    exEdits: {
      'id:rt_pull:ex_lat': { name: '高位下拉', sets: 5, lo: 12, hi: 15, timed: false, inc: 2.5, rest: '1–2 分钟' },
      '杠铃划船': { name: '坐姿划船', sets: 4, lo: 10, hi: 12, timed: false, inc: 2.5, rest: '2 分钟' },
      '高位下拉': { name: '反手下拉', sets: 4, lo: 8, hi: 10, timed: false, inc: 2.5, rest: '2 分钟' }
    }
  };
  const pastWorkoutDay = {
    date: '2026-12-10',
    meals: [],
    workout: {
      key: 'rt_pull', routineId: 'rt_pull', routineName: '拉背日', done: true,
      exercises: [
        { exId: 'ex_lat', name: '高位下拉', sets: [{ w: '40', r: '10' }] },
        { exId: 'ex_row', name: '杠铃划船', sets: [{ w: '55', r: '8' }] }
      ],
      plan: [
        { exId: 'ex_lat', name: '高位下拉', sets: 3, lo: 8, hi: 12, timed: false, inc: 2.5 },
        { exId: 'ex_row', name: '杠铃划船', sets: 3, lo: 8, hi: 12, timed: false, inc: 2.5 }
      ]
    }
  };

  const app = mountUnitApp({ lang: 'zh', fixedIso: '2026-12-14T12:00:00Z', profile, days: { '2026-12-10': pastWorkoutDay } });
  await app.init();

  // Seed active Today unlogged set drafts keyed by exId BEFORE editing the routine
  vm.runInContext(`
    S.days['2026-12-14'] = { date: '2026-12-14', override: 'rt_pull', meals: [] };
    const pl = planFor('2026-12-14');
    const dr = getDraft('2026-12-14', pl);
    const latEntry = dr.exercises.find(x => x.exId === 'ex_lat');
    const rowEntry = dr.exercises.find(x => x.exId === 'ex_row');
    latEntry.sets[0] = { w: '42.5', r: '10' };
    rowEntry.sets[0] = { w: '60', r: '8' };
    persistDrafts();
  `, app.ctx);

  // Switch to Me -> open 编辑动作 on rt_pull
  await app.click('tab', 'me');
  assert.match(app.appEl.innerHTML, /data-act="me-rt-ex-open" data-v="rt_pull"/);
  assert.match(app.appEl.innerHTML, />编辑动作</);

  await app.click('me-rt-ex-open', 'rt_pull');
  assert.match(app.appEl.innerHTML, /id="me-rt-ex-editor"/);
  assert.match(app.appEl.innerHTML, /修改从下次训练生效，已保存的历史记录不会改变/);
  // Top row Move Up is disabled, bottom row Move Down is disabled
  assert.match(app.appEl.innerHTML, /id="me-rt-ex-0-up"[^>]*disabled/);
  assert.match(app.appEl.innerHTML, /id="me-rt-ex-2-down"[^>]*disabled/);

  // Move row 1 (ex_row) UP to slot 0, edit its name back to 杠铃划船 and prescription 4x6-8
  await app.click('me-rt-ex-move', '1:-1');
  assert.equal(vm.runInContext('S.meEditRtEx.exercises[0].exId', app.ctx), 'ex_row');
  assert.equal(vm.runInContext('S.meEditRtEx.exercises[1].exId', app.ctx), 'ex_lat');

  // Edit slot 0 (ex_row) -> 杠铃划船 4x6-8, edit slot 1 (ex_lat) -> 高位下拉 3x8-10
  await app.input({ dataset: { meRtex: '0', meRtexField: 'name' }, value: '杠铃划船' });
  await app.input({ dataset: { meRtex: '0', meRtexField: 'sets' }, value: '4' });
  await app.input({ dataset: { meRtex: '0', meRtexField: 'reps' }, value: '6-8' });
  await app.input({ dataset: { meRtex: '1', meRtexField: 'sets' }, value: '3' });
  await app.input({ dataset: { meRtex: '1', meRtexField: 'reps' }, value: '8-10' });

  // Remove slot 2 (ex_curl) and add a static hold -> auto-timed detection!
  await app.click('me-rt-ex-del', '2');
  assert.equal(vm.runInContext('S.meEditRtEx.exercises.length', app.ctx), 2);
  await app.click('me-rt-ex-add');
  assert.equal(vm.runInContext('S.meEditRtEx.exercises.length', app.ctx), 3);
  await app.input({ dataset: { meRtex: '2', meRtexField: 'name' }, value: '平板支撑' });
  assert.equal(vm.runInContext('S.meEditRtEx.exercises[2].timed', app.ctx), true, 'Plank triggers auto-timed detection');
  assert.equal(vm.runInContext('S.meEditRtEx.exercises[2].reps', app.ctx), '30-60', 'auto-timed updates default reps to 30-60');

  // Verify saving 0 exercises is blocked cleanly with validation toast
  vm.runInContext('const backup = clone(S.meEditRtEx.exercises); S.meEditRtEx.exercises = []; globalThis.__bk = backup;', app.ctx);
  await app.click('me-rt-ex-save');
  assert.match(app.toastEl.textContent, /至少保留 1 个有效动作/);
  assert.ok(vm.runInContext('S.meEditRtEx !== null', app.ctx), 'editor stays open on empty save validation error');
  vm.runInContext('S.meEditRtEx.exercises = globalThis.__bk; delete globalThis.__bk;', app.ctx);

  // Save routine exercises
  await app.click('me-rt-ex-save');
  assert.equal(vm.runInContext('S.meEditRtEx', app.ctx), null, 'editor closes on save');

  // Verify persisted profile: order, preserved exIds, fresh exId for added exercise, cleared scoped override, pinned tombstones!
  const savedProf = app.docs.get('app/profile');
  const rtPull = savedProf.customRoutines.find(r => r.id === 'rt_pull');
  assert.deepEqual(rtPull.exercises.map(e => e.name), ['杠铃划船', '高位下拉', '平板支撑']);
  assert.equal(rtPull.exercises[0].exId, 'ex_row', 'surviving ex_row exId preserved');
  assert.equal(rtPull.exercises[1].exId, 'ex_lat', 'surviving ex_lat exId preserved');
  assert.ok(rtPull.exercises[2].exId && rtPull.exercises[2].exId !== 'ex_row' && rtPull.exercises[2].exId !== 'ex_lat', 'added exercise gets fresh exId');
  assert.equal(rtPull.exercises[0].sets, 4);
  assert.equal(rtPull.exercises[0].lo, 6);
  assert.equal(rtPull.exercises[0].hi, 8);
  assert.equal(rtPull.exercises[1].sets, 3);
  assert.equal(rtPull.exercises[1].lo, 8);
  assert.equal(rtPull.exercises[1].hi, 10);
  assert.equal(rtPull.exercises[2].timed, true);

  // Stale scoped override on ex_lat was replaced by tombstone (because legacy 高位下拉 exists), and tombstone pinned on ex_row (because legacy 杠铃划船 exists)
  assert.deepEqual(savedProf.exEdits['id:rt_pull:ex_lat'], { __reset: true });
  assert.deepEqual(savedProf.exEdits['id:rt_pull:ex_row'], { __reset: true });
  // Other routine's legacy override remains intact!
  assert.equal(savedProf.exEdits['高位下拉'].name, '反手下拉');

  // Today plan reflects the newly edited & reordered exercises immediately (NOT shadowed by stale exEdits!)
  const todayPlan = JSON.parse(vm.runInContext('JSON.stringify(planFor("2026-12-14"))', app.ctx));
  assert.deepEqual(todayPlan.ex.map(e => `${e.name}:${e.sets}x${e.lo}-${e.hi}`), [
    '杠铃划船:4x6-8',
    '高位下拉:3x8-10',
    '平板支撑:3x30-60'
  ]);

  // Active Today unlogged drafts survived reordering via exId!
  const draftAfter = JSON.parse(vm.runInContext('JSON.stringify(getDraft("2026-12-14", planFor("2026-12-14")))', app.ctx));
  assert.equal(draftAfter.exercises[0].exId, 'ex_row');
  assert.equal(draftAfter.exercises[0].sets[0].w, '60');
  assert.equal(draftAfter.exercises[0].sets[0].r, '8');
  assert.equal(draftAfter.exercises[0].sets.length, 4, 'sets extended to new target 4');
  assert.equal(draftAfter.exercises[1].exId, 'ex_lat');
  assert.equal(draftAfter.exercises[1].sets[0].w, '42.5');
  assert.equal(draftAfter.exercises[1].sets[0].r, '10');

  // Past logged workout is completely unchanged!
  assert.deepEqual(app.docs.get('days/2026-12-10').workout.exercises.map(e => e.name), ['高位下拉', '杠铃划船']);

  // Setup custom routine builder also supports up/down exercise reordering via rt-prev-ex-move
  vm.runInContext('S.editing = true; S.setupUi = null; ensureSetupUi(); S.setupUi.planSource = "custom"; render();', app.ctx);
  assert.match(app.appEl.innerHTML, /data-act="rt-prev-ex-move"/);
  await app.click('rt-prev-ex-move', '0:1:-1', { ctx: 'setup' });
  assert.equal(vm.runInContext('S.setupUi.routines[0].exercises[0].name', app.ctx), '高位下拉');

  // Sign-out clears transient S.meEditRtEx cleanly
  await app.click('me-rt-ex-open', 'rt_pull');
  assert.ok(vm.runInContext('S.meEditRtEx !== null', app.ctx));
  vm.runInContext('clearUserLocal("u-wave2")', app.ctx);
  assert.equal(vm.runInContext('S.meEditRtEx', app.ctx), null);
});

// =========================================================================
// 2. Feature #8: Post-Save Breakthroughs, 3-Session Lift History, Collapsible Formula & Direct Daily Nav
// =========================================================================
test('unit #8: Today breakthroughs (weight/reps/timed/1RM), 1-tap jump to Lift card, 3-session history formats, collapsible balance details & daily nav page preservation', async () => {
  const days = {
    '2026-12-01': {
      date: '2026-12-01', checkin: { weight: 73.0 },
      meals: [{ id: 'm1', type: '早餐', text: 'A', est: { kcal: 500, protein: 30, carbs: 50, fat: 15 } }, { id: 'm2', type: '午餐', text: 'B', est: { kcal: 700, protein: 50, carbs: 70, fat: 20 } }],
      workout: {
        key: 'push', done: true,
        exercises: [
          { name: '上斜杠铃卧推', sets: [{ w: '32.5', r: '6' }, { w: '32.5', r: '6' }] },
          { name: '高位下拉', sets: [{ w: '40', r: '10' }, { w: '37.5', r: '10' }] },
          { name: '平板支撑（秒）', sets: [{ w: '', r: '35' }] },
          { name: '引体向上', sets: [{ w: '0', r: '8' }, { w: '0', r: '7' }] }
        ],
        plan: [
          { name: '上斜杠铃卧推', sets: 2, lo: 6, hi: 8, timed: false, inc: 2.5 },
          { name: '高位下拉', sets: 2, lo: 8, hi: 12, timed: false, inc: 2.5 },
          { name: '平板支撑（秒）', sets: 1, lo: 30, hi: 60, timed: true, inc: 0, bw: true },
          { name: '引体向上', sets: 2, lo: 6, hi: 10, timed: false, inc: 0, bw: true }
        ]
      }
    },
    '2026-12-08': {
      date: '2026-12-08', checkin: { weight: 72.5 },
      meals: [{ id: 'm3', type: '早餐', text: 'A', est: { kcal: 500, protein: 30, carbs: 50, fat: 15 } }, { id: 'm4', type: '晚餐', text: 'C', est: { kcal: 800, protein: 55, carbs: 70, fat: 22 } }],
      workout: {
        key: 'push', done: true,
        exercises: [
          { name: '上斜杠铃卧推', sets: [{ w: '37.5', r: '6' }, { w: '', r: '8' }] }, // includes a reps-only set!
          { name: '高位下拉', sets: [{ w: '40', r: '10' }, { w: '40', r: '9' }] },
          { name: '平板支撑（秒）', sets: [{ w: '', r: '45' }] },
          { name: '引体向上', sets: [{ w: '0', r: '10' }] }
        ],
        plan: [
          { name: '上斜杠铃卧推', sets: 2, lo: 6, hi: 8, timed: false, inc: 2.5 },
          { name: '高位下拉', sets: 2, lo: 8, hi: 12, timed: false, inc: 2.5 },
          { name: '平板支撑（秒）', sets: 1, lo: 30, hi: 60, timed: true, inc: 0, bw: true },
          { name: '引体向上', sets: 1, lo: 6, hi: 10, timed: false, inc: 0, bw: true }
        ]
      }
    },
    '2026-12-14': {
      date: '2026-12-14', checkin: { weight: 72.1 },
      meals: [{ id: 'm5', type: '早餐', text: 'A', est: { kcal: 500, protein: 30, carbs: 50, fat: 15 } }, { id: 'm6', type: '午餐', text: 'B', est: { kcal: 750, protein: 52, carbs: 70, fat: 20 } }],
      workout: {
        key: 'push', done: true, feel: '2',
        exercises: [
          { name: '上斜杠铃卧推', sets: [{ w: '40', r: '6' }, { w: '37.5', r: '8' }] },
          { name: '高位下拉', sets: [{ w: '40', r: '11' }, { w: '40', r: '10' }, { w: '37.5', r: '10' }] },
          { name: '平板支撑（秒）', sets: [{ w: '', r: '60' }, { w: '', r: '50' }] },
          { name: '引体向上', sets: [{ w: '0', r: '12' }, { w: '0', r: '10' }] }
        ],
        plan: [
          { name: '上斜杠铃卧推', sets: 2, lo: 6, hi: 8, timed: false, inc: 2.5 },
          { name: '高位下拉', sets: 3, lo: 8, hi: 12, timed: false, inc: 2.5 },
          { name: '平板支撑（秒）', sets: 2, lo: 30, hi: 60, timed: true, inc: 0, bw: true },
          { name: '引体向上', sets: 2, lo: 6, hi: 10, timed: false, inc: 0, bw: true }
        ]
      }
    }
  };
  // Add 10 extra days so 每日明细 has 2 pages (> 10 items)
  for (let i = 1; i <= 10; i++) {
    const dt = `2026-11-${String(10 + i).padStart(2, '0')}`;
    days[dt] = {
      date: dt,
      checkin: { weight: 73.5 },
      meals: [{ id: `mx-${i}`, type: '午餐', text: 'Chicken rice', est: { kcal: 650, protein: 45, carbs: 65, fat: 15 } }],
      workout: i === 2 ? { key: 'pull', done: true, exercises: [{ name: '高位下拉', sets: [{ w: '35', r: '10' }] }] } : undefined
    };
  }

  const app = mountUnitApp({ lang: 'zh', fixedIso: '2026-12-14T12:00:00Z', days });
  await app.init();

  // Today completion summary shows up to 3 breakthrough pills (weight, reps, timed)
  assert.match(app.appEl.innerHTML, /id="workout-breakthroughs"/);
  const btButtons = [...app.appEl.innerHTML.matchAll(/class="done-bt-pill"[^>]*data-act="open-lift" data-v="([^"]+)"/g)];
  assert.equal(btButtons.length, 3, 'capped at 3 breakthroughs');
  assert.match(app.appEl.innerHTML, /上斜杠铃卧推：比上次 \+2\.5 kg（40 kg × 6次） · 比首次 \+7\.5 kg/);
  assert.match(app.appEl.innerHTML, /高位下拉：40 kg 多做 1 次（11次）/);
  assert.match(app.appEl.innerHTML, /平板支撑（秒）：最长一组 \+15 秒（60秒）/);

  // Clicking breakthrough pill jumps to Progress -> Strength progress with that exact lift selected!
  await app.click('open-lift', '高位下拉');
  assert.equal(vm.runInContext('S.tab', app.ctx), 'log');
  assert.equal(vm.runInContext('S.liftSel', app.ctx), '高位下拉');
  assert.match(app.appEl.innerHTML, /id="log-jump-lift"[^>]*>看力量进步 ↓</);
  assert.match(app.appEl.innerHTML, /<details class="bal-details" id="log-bal-details"><summary>怎么算？<\/summary>|<details class="bal-details" id="log-bal-details">\s*<summary>怎么算？<\/summary>/);
  assert.doesNotMatch(app.appEl.innerHTML, /<details[^>]*id="log-bal-details"[^>]*open/);
  assert.match(app.appEl.innerHTML, /id="lift-recent-sessions"/);
  assert.match(app.appEl.innerHTML, /最近 3 次记录/);
  assert.match(app.appEl.innerHTML, /实练每组（非估算 1RM）/);
  assert.match(app.appEl.innerHTML, /12-14<\/span><span aria-hidden="true">·<\/span><span class="lift-recent-sets">40 kg × 11次 · 40 kg × 10次 · 37\.5 kg × 10次/);
  assert.match(app.appEl.innerHTML, /12-08<\/span><span aria-hidden="true">·<\/span><span class="lift-recent-sets">40 kg × 10次 · 40 kg × 9次/);
  assert.match(app.appEl.innerHTML, /12-01<\/span><span aria-hidden="true">·<\/span><span class="lift-recent-sets">40 kg × 10次 · 37\.5 kg × 10次/);

  // Verify reps-only set formatting on 上斜杠铃卧推, timed on 平板支撑（秒）, bodyweight on 引体向上
  await app.change({ id: 'lift-sel', value: '上斜杠铃卧推' });
  assert.match(app.appEl.innerHTML, /37\.5 kg × 6次 · 8次（未填重量）/);
  await app.change({ id: 'lift-sel', value: '平板支撑（秒）' });
  assert.match(app.appEl.innerHTML, /60\s*秒 · 50\s*秒/);
  await app.change({ id: 'lift-sel', value: '引体向上' });
  assert.match(app.appEl.innerHTML, /自重 × 12次 · 自重 × 10次/);

  // Daily breakdown pagination: go to page 2 -> tap meal chip -> opens Meals on that date -> back to Progress -> STILL page 2!
  await app.click('page', 'daily:2');
  assert.equal(vm.runInContext('S.pages.daily', app.ctx), 2);
  assert.match(app.appEl.innerHTML, /data-act="goto-meals" data-v="2026-11-12"/);
  await app.click('goto-meals', '2026-11-12');
  assert.equal(vm.runInContext('S.tab', app.ctx), 'food');
  assert.equal(vm.runInContext('S.date', app.ctx), '2026-11-12');
  await app.click('tab', 'log');
  assert.equal(vm.runInContext('S.pages.daily', app.ctx), 2, 'daily pagination page preserved across meal jump');

  // Tap workout chip on page 2 -> opens Today on that date -> back to Progress -> STILL page 2!
  await app.click('goto', '2026-11-12');
  assert.equal(vm.runInContext('S.tab', app.ctx), 'today');
  assert.equal(vm.runInContext('S.date', app.ctx), '2026-11-12');
  await app.click('tab', 'log');
  assert.equal(vm.runInContext('S.pages.daily', app.ctx), 2, 'daily pagination page preserved across workout jump');

  // Verify English mode has zero CJK on Progress and Today breakthroughs
  const enApp = mountUnitApp({ lang: 'en', fixedIso: '2026-12-14T12:00:00Z', days });
  await enApp.init();
  assert.equal(CJK_RE.test(visibleTextOf(enApp.appEl.innerHTML)), false, 'EN Today breakthroughs must have zero CJK');
  assert.match(enApp.appEl.innerHTML, /Incline Barbell Bench Press: \+2\.5 kg vs last \(40 kg × 6 reps\) · \+7\.5 kg vs first/);
  await enApp.click('open-lift', '上斜杠铃卧推');
  assert.equal(CJK_RE.test(visibleTextOf(enApp.appEl.innerHTML)), false, 'EN Progress must have zero CJK');
  assert.match(enApp.appEl.innerHTML, /Last 3 sessions/);
  assert.match(enApp.appEl.innerHTML, /How is this calculated\?/);
  assert.match(enApp.appEl.innerHTML, /37\.5 kg × 6 reps · 8 reps \(no wt\)/);
});

// =========================================================================
// 3. Feature #9: 2-Part Review Tab, Early Counts, 14-Day Readiness, >2 Stalled Overflow & Prototype/XSS Safety
// =========================================================================
test('unit #9: 2-part Review split, early-user counts, 14-day readiness via isMealDayComplete, stalled overflow <details>, and prototype-key/XSS safety', async () => {
  const xssName = '<img src=x onerror=alert(1)>';
  const makeStallWorkout = dt => ({
    date: dt,
    workout: {
      key: 'push', done: true,
      exercises: [
        { name: '平板杠铃卧推', sets: [{ w: '60', r: '6' }] },
        { name: '高位下拉', sets: [{ w: '45', r: '10' }] },
        { name: 'constructor', sets: [{ w: '20', r: '10' }] },
        { name: xssName, sets: [{ w: '15', r: '12' }] }
      ]
    }
  });

  const days = {
    '2026-12-08': {
      ...makeStallWorkout('2026-12-08'),
      checkin: { weight: 72.4 },
      // 3 breakfast items -> NOT complete under 2-main-meal rule!
      meals: [
        { id: 'b1', type: '早餐', text: 'Oats', est: { kcal: 300, protein: 12, carbs: 45, fat: 6 } },
        { id: 'b2', type: '早餐', text: 'Eggs', est: { kcal: 200, protein: 18, carbs: 2, fat: 12 } },
        { id: 'b3', type: '早餐', text: 'Milk', est: { kcal: 150, protein: 8, carbs: 12, fat: 8 } }
      ]
    },
    '2026-12-11': {
      ...makeStallWorkout('2026-12-11'),
      checkin: { weight: 72.2 },
      // 2 distinct main meals -> COMPLETE!
      meals: [
        { id: 'l1', type: '早餐', text: 'Eggs', est: { kcal: 400, protein: 25, carbs: 30, fat: 15 } },
        { id: 'l2', type: '午餐', text: 'Rice', est: { kcal: 700, protein: 45, carbs: 80, fat: 18 } }
      ]
    },
    '2026-12-14': {
      ...makeStallWorkout('2026-12-14'),
      checkin: { weight: 72.0 },
      // 1 snack but manually marked mealsComplete: true -> COMPLETE!
      mealsComplete: true,
      meals: [{ id: 's1', type: '加餐', text: 'Shake', est: { kcal: 250, protein: 30, carbs: 15, fat: 5 } }]
    }
  };

  // Early account (< 14 days, no 2-week weight average yet)
  const app = mountUnitApp({
    lang: 'zh',
    fixedIso: '2026-12-14T12:00:00Z',
    profile: {
      sex: 'm', age: 28, height: 175, weight: 72, steps: 9000,
      exp: 'new', stage: 'cut', trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-12-08', injuries: [], supps: [], guideDismissed: true
    },
    days
  });
  await app.init();
  await app.click('tab', 'fb');

  // Card 1 vs Card 2 split
  assert.match(app.appEl.innerHTML, /id="review-auto-card"[\s\S]*本周自动检查/);
  assert.match(app.appEl.innerHTML, /id="review-ai-card"[\s\S]*请 AI 教练复盘近 14 天/);
  assert.match(app.appEl.innerHTML, />开始 AI 复盘</);

  // Early account live counts & 14-day readiness counts (3 weight days, 3 workouts, 2 complete meal days!)
  assert.match(app.appEl.innerHTML, /id="review-early-counts"[^>]*>已记录 3 天体重 · 3 次训练 · 2 天完整饮食</);
  assert.match(app.appEl.innerHTML, /id="review-ai-readiness"[^>]*>近 14 天可用数据：3 天体重 · 2 天完整饮食 · 3 次训练</);

  // Stalled lifts: exactly 2 inline, 2 inside <details id="review-stall-more">
  const inlineBlock = app.appEl.innerHTML.match(/id="review-stall-inline"[\s\S]*?<\/div><details/)?.[0] || '';
  assert.equal((inlineBlock.match(/data-act="open-lift"/g) || []).length, 2, 'at most 2 stalled exercises inline');
  assert.match(app.appEl.innerHTML, /id="review-stall-more"><summary>展开其余 2 项停滞动作<\/summary>/);
  // XSS payload must be escaped, never rendered raw!
  assert.equal(app.appEl.innerHTML.includes('<img src=x onerror=alert(1)>'), false, 'raw XSS tag must never appear');
  assert.match(app.appEl.innerHTML, /&lt;img src=x onerror=alert\(1\)&gt;/);

  // Clicking 看记录 → on prototype key "constructor" works safely!
  await app.click('open-lift', 'constructor');
  assert.equal(vm.runInContext('S.tab', app.ctx), 'log');
  assert.equal(vm.runInContext('S.liftSel', app.ctx), 'constructor');
  assert.match(app.appEl.innerHTML, /<option value="constructor" selected>constructor（3）<\/option>/);

  // Clicking 看记录 → on custom XSS-probe lift name works safely!
  await app.click('tab', 'fb');
  await app.click('open-lift', xssName);
  assert.equal(vm.runInContext('S.liftSel', app.ctx), xssName);
  assert.equal(app.appEl.innerHTML.includes('<img src=x onerror=alert(1)>'), false, 'raw XSS tag never rendered on Progress');

  // Verify English Review rendering (zero CJK on non-custom UI)
  const enDays = {
    '2026-12-08': { date: '2026-12-08', checkin: { weight: 72.4 }, meals: [{ id: 'a', type: '早餐', text: 'Oats', est: { kcal: 300, protein: 12, carbs: 45, fat: 6 } }], workout: { key: 'push', done: true, exercises: [{ name: '平板杠铃卧推', sets: [{ w: '60', r: '6' }] }] } },
    '2026-12-11': { date: '2026-12-11', checkin: { weight: 72.2 }, meals: [{ id: 'b', type: '早餐', text: 'Eggs', est: { kcal: 400, protein: 25, carbs: 30, fat: 15 } }, { id: 'c', type: '午餐', text: 'Rice', est: { kcal: 700, protein: 45, carbs: 80, fat: 18 } }], workout: { key: 'push', done: true, exercises: [{ name: '平板杠铃卧推', sets: [{ w: '60', r: '6' }] }] } },
    '2026-12-14': { date: '2026-12-14', checkin: { weight: 72.0 }, meals: [{ id: 'd', type: '午餐', text: 'Salad', est: { kcal: 500, protein: 35, carbs: 40, fat: 15 } }, { id: 'e', type: '晚餐', text: 'Beef', est: { kcal: 700, protein: 50, carbs: 50, fat: 20 } }], workout: { key: 'push', done: true, exercises: [{ name: '平板杠铃卧推', sets: [{ w: '60', r: '6' }] }] } }
  };
  const enApp = mountUnitApp({ lang: 'en', fixedIso: '2026-12-14T12:00:00Z', days: enDays });
  await enApp.init();
  await enApp.click('tab', 'fb');
  assert.equal(CJK_RE.test(visibleTextOf(enApp.appEl.innerHTML)), false, 'EN Review must contain zero CJK');
  assert.match(enApp.appEl.innerHTML, />Automatic Check-In</);
  assert.match(enApp.appEl.innerHTML, />14-Day AI Coach Review</);
  assert.match(enApp.appEl.innerHTML, /Logged so far: 3 weight days · 3 workouts · 2 complete meal days/);
  assert.match(enApp.appEl.innerHTML, /Last 14 days available: 3 weights · 2 complete meal days · 3 workouts/);
  assert.match(enApp.appEl.innerHTML, />View lift →</);
});

// =========================================================================
// 4. Live HTTP Server + Cookie-Only Fresh Hydration + 390x844 Chromium Playwright + axe-core E2E
// =========================================================================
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ritual-wave2-'));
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

test('HTTP API + cookie-only hydration + 390x844 Chromium Playwright + axe-core E2E across all 3 Wave-2 features (zh & en, light & dark)', async t => {
  const pw = resolvePlaywright();
  if (!pw) { t.skip('Playwright/Chromium not installed'); return; }

  const axeSource = fs.readFileSync(AXE_PATH, 'utf8');
  const srv = await startTestServer(t);
  const email = 'wave2@example.com';
  const pwStr = 'wave2-strong-pass-123';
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
      return window.axe.run(document, {
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
        rules: { 'nested-interactive': { enabled: true }, 'target-size': { enabled: true } }
      });
    }, axeSource);
    const bad = res.violations.filter(v => v.impact === 'serious' || v.impact === 'critical' || v.id === 'nested-interactive');
    assert.deepEqual(bad.map(v => ({ id: v.id, impact: v.impact, nodes: v.nodes.map(n => n.html.slice(0, 120)) })), [], `axe violations on ${label}`);
  };

  const assertNoOverflow = async (page, label) => {
    const ov = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(ov <= 1, `horizontal overflow ${ov}px on ${label}`);
  };

  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce', colorScheme: 'light' });
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', e => pageErrors.push(String(e)));

  // Sign up, verify, sign in
  await page.goto(`${srv.base}/login.html?lang=zh&invite=${encodeURIComponent(invite.token)}&email=${encodeURIComponent(invite.email)}`);
  await page.fill('#n', 'WaveTwo');
  await page.fill('#p', pwStr);
  await page.check('#c-terms');
  await page.check('#c-sensitive');
  await page.click('#go');
  await page.getByText('请查收验证邮件，验证后再登录。', { exact: true }).waitFor({ timeout: 8000 });

  const mailDir = path.join(srv.dir, 'mail');
  const mail = fs.readdirSync(mailDir)
    .map(f => JSON.parse(fs.readFileSync(path.join(mailDir, f), 'utf8')))
    .find(m => m.kind === 'verify');
  assert.ok(mail?.url);
  const verifyUrl = new URL(mail.url);
  await page.goto(`${srv.base}${verifyUrl.pathname}${verifyUrl.search}`);
  await page.getByText('邮箱已验证，请登录。', { exact: true }).waitFor({ timeout: 8000 });
  await page.fill('#e', email);
  await page.fill('#p', pwStr);
  await page.click('#go');
  await page.waitForURL(u => u.pathname === '/' || u.pathname === '/index.html', { timeout: 10000 });
  await page.locator('#setup').waitFor({ state: 'visible', timeout: 8000 });

  // Setup with a custom routine + verify Setup up/down reorder buttons work
  await page.fill('#f-age', '29');
  await page.fill('#f-height', '175');
  await page.fill('#f-weight', '72');
  await page.click('[data-act="setup-plan-mode"][data-v="custom"]');
  await page.click('[data-act="rt-prev-add"]');
  await page.click('[data-act="rt-prev-ex-add"]');
  await page.fill('#setup-rt-name-0', '背部力量');
  await page.fill('#setup-rt-0-ex-0-name', '高位下拉');
  await page.fill('#setup-rt-0-ex-1-name', '杠铃划船');
  // Test up/down reorder right inside Setup
  await page.click('[data-act="rt-prev-ex-move"][data-v="0:1:-1"]');
  assert.equal(await page.locator('#setup-rt-0-ex-0-name').inputValue(), '杠铃划船');
  // Move back so 高位下拉 is slot 0 before submitting
  await page.click('[data-act="rt-prev-ex-move"][data-v="0:0:1"]');
  assert.equal(await page.locator('#setup-rt-0-ex-0-name').inputValue(), '高位下拉');
  await page.click('#setup button[type="submit"]');
  await page.locator('#today-plan-card').waitFor({ state: 'visible', timeout: 8000 });

  // Seed a stale scoped exEdit, prior workouts (for breakthroughs + 3-session history + 4 stalled lifts including "constructor"), and 12 days (for 每日明细 pagination)
  const routineInfo = await page.evaluate(async () => {
    const td = todayStr();
    const rt = getCustomRoutines(S.profile)[0];
    const ex0 = rt.exercises[0], ex1 = rt.exercises[1];
    // Add a stale scoped exEdit on ex0 that must NOT mask edits after saving 编辑动作
    await updateProfile(p => {
      p.exEdits = {
        ...(p.exEdits || {}),
        [`id:${rt.id}:${ex0.exId}`]: { name: '高位下拉', sets: 5, lo: 12, hi: 15, timed: false, inc: 2.5, rest: '2 分钟' }
      };
    }, { quiet: true });

    const dPrev1 = addDays(td, -10);
    const dPrev2 = addDays(td, -6);
    const dPrev3 = addDays(td, -3);
    const mkStallEx = () => ([
      { name: '哑铃侧平举', sets: [{ w: '10', r: '12' }] },
      { name: '绳索面拉', sets: [{ w: '25', r: '15' }] },
      { name: 'constructor', sets: [{ w: '20', r: '10' }] },
      { name: '绳索下压', sets: [{ w: '30', r: '12' }] }
    ]);
    await S.store.set(`days/${dPrev1}`, {
      date: dPrev1, checkin: { weight: 73.0 },
      meals: [{ id: 'm1', type: '早餐', text: 'Oats', est: { kcal: 400, protein: 20, carbs: 55, fat: 10 } }, { id: 'm2', type: '午餐', text: 'Chicken', est: { kcal: 700, protein: 50, carbs: 70, fat: 18 } }],
      workout: {
        key: rt.id, routineId: rt.id, routineName: rt.name, done: true,
        exercises: [
          { exId: ex1.exId, name: '杠铃划船', sets: [{ w: '50', r: '8' }, { w: '50', r: '8' }] },
          { exId: ex0.exId, name: '高位下拉', sets: [{ w: '40', r: '10' }, { w: '40', r: '10' }] },
          ...mkStallEx()
        ]
      }
    });
    await S.store.set(`days/${dPrev2}`, {
      date: dPrev2, checkin: { weight: 72.6 },
      meals: [{ id: 'm3', type: '早餐', text: 'Eggs', est: { kcal: 350, protein: 24, carbs: 20, fat: 16 } }], // partial (1 main meal)
      workout: {
        key: rt.id, routineId: rt.id, routineName: rt.name, done: true,
        exercises: [
          { exId: ex1.exId, name: '杠铃划船', sets: [{ w: '55', r: '8' }, { w: '52.5', r: '8' }] },
          { exId: ex0.exId, name: '高位下拉', sets: [{ w: '40', r: '10' }, { w: '37.5', r: '10' }] },
          { name: '平板支撑', sets: [{ w: '', r: '45' }] },
          ...mkStallEx()
        ],
        plan: [
          { name: '杠铃划船', sets: 2, lo: 6, hi: 8, timed: false, inc: 2.5 },
          { name: '高位下拉', sets: 2, lo: 8, hi: 12, timed: false, inc: 2.5 },
          { name: '平板支撑', sets: 1, lo: 30, hi: 60, timed: true, inc: 0, bw: true },
          { name: '哑铃侧平举', sets: 1, lo: 12, hi: 15, timed: false, inc: 1 },
          { name: '绳索面拉', sets: 1, lo: 12, hi: 15, timed: false, inc: 2.5 },
          { name: 'constructor', sets: 1, lo: 8, hi: 12, timed: false, inc: 2.5 },
          { name: '绳索下压', sets: 1, lo: 10, hi: 15, timed: false, inc: 2.5 }
        ]
      }
    });
    await S.store.set(`days/${dPrev3}`, {
      date: dPrev3, checkin: { weight: 72.3 },
      meals: [{ id: 'm4', type: '早餐', text: 'Oats', est: { kcal: 400, protein: 22, carbs: 55, fat: 10 } }, { id: 'm5', type: '晚餐', text: 'Beef', est: { kcal: 800, protein: 55, carbs: 70, fat: 22 } }],
      workout: {
        key: rt.id, routineId: rt.id, routineName: rt.name, done: true,
        exercises: [
          { exId: ex1.exId, name: '杠铃划船', sets: [{ w: '55', r: '8' }, { w: '55', r: '8' }] },
          { exId: ex0.exId, name: '高位下拉', sets: [{ w: '40', r: '10' }, { w: '40', r: '9' }] },
          ...mkStallEx()
        ]
      }
    });
    // Add 9 older days so Daily Breakdown spans 2 pages (> 10 days)
    for (let k = 12; k <= 20; k++) {
      const dk = addDays(td, -k);
      await S.store.set(`days/${dk}`, {
        date: dk, checkin: { weight: 73.2 },
        meals: [{ id: `oldm-${k}`, type: '午餐', text: 'Rice bowl', est: { kcal: 650, protein: 40, carbs: 70, fat: 16 } }],
        workout: k === 19 ? { key: rt.id, routineId: rt.id, routineName: rt.name, done: true, exercises: [{ name: '高位下拉', sets: [{ w: '35', r: '10' }] }] } : undefined
      });
    }
    await loadAll();
    render();
    return { rtId: rt.id, ex0Id: ex0.exId, ex1Id: ex1.exId, page2Date: addDays(td, -19) };
  });

  // Type unlogged Today set drafts for 高位下拉 (slot 0) and 杠铃划船 (slot 1) BEFORE reordering in Me!
  await page.fill('#w-0-0-w', '40');
  await page.fill('#w-0-0-r', '11');
  await page.fill('#w-1-0-w', '60');
  await page.fill('#w-1-0-r', '8');

  // --- Feature #7: Me -> 常练模板 -> 编辑动作 -> move 杠铃划船 to slot 1, edit 高位下拉 sets/reps, add timed 平板支撑, save ---
  await page.click('[data-act="tab"][data-v="me"]');
  await page.locator(`[data-me-rt="${routineInfo.rtId}"] [data-act="me-rt-ex-open"]`).click();
  await page.locator('#me-rt-ex-editor').waitFor({ state: 'visible' });
  await assertNoOverflow(page, 'me routine exercise editor zh light');
  await runAxe(page, 'me routine exercise editor zh light 390x844');

  // Move 杠铃划船 (index 1) up to slot 0
  await page.click('#me-rt-ex-1-up');
  assert.equal(await page.locator('#me-rt-ex-0-name').inputValue(), '杠铃划船');
  assert.equal(await page.locator('#me-rt-ex-1-name').inputValue(), '高位下拉');
  // Edit 高位下拉 from stale 5x12-15 to 3x8-12
  await page.fill('#me-rt-ex-1-sets', '3');
  await page.fill('#me-rt-ex-1-reps', '8-12');
  // Add 平板支撑 -> auto-timed detected!
  await page.click('#me-rt-ex-add-btn');
  await page.fill('#me-rt-ex-2-name', '平板支撑');
  assert.equal(await page.locator('#me-rt-ex-2-timed-sec').getAttribute('aria-pressed'), 'true');
  await page.click('#me-rt-ex-save-btn');
  await page.waitForFunction(() => !document.getElementById('me-rt-ex-editor'));

  // Return to Today -> verify 杠铃划船 is now slot 0 with preserved draft 60x8, 高位下拉 is slot 1 with 3 sets (NOT stale 5!) and preserved draft 40x11!
  await page.click('[data-act="tab"][data-v="today"]');
  await page.locator('#today-plan-card').waitFor({ state: 'visible' });
  const todayState = await page.evaluate(() => ({
    exNames: [...document.querySelectorAll('.ex .ex-h b')].map(el => el.textContent.trim()),
    s0w: document.getElementById('w-0-0-w')?.value,
    s0r: document.getElementById('w-0-0-r')?.value,
    s1w: document.getElementById('w-1-0-w')?.value,
    s1r: document.getElementById('w-1-0-r')?.value,
    s1SetCount: document.querySelectorAll('.ex')[1]?.querySelectorAll('input[data-set$=".r"]').length
  }));
  assert.deepEqual(todayState.exNames.slice(0, 3), ['杠铃划船', '高位下拉', '平板支撑']);
  assert.equal(todayState.s0w, '60');
  assert.equal(todayState.s0r, '8');
  assert.equal(todayState.s1w, '40');
  assert.equal(todayState.s1r, '11');
  assert.equal(todayState.s1SetCount, 3, 'edited 3 sets must override stale 5-set exEdit immediately');

  // --- Feature #8: Log timed hold 60s on 平板支撑 & save workout -> breakthroughs appear -> click breakthrough pill -> jumps to Progress -> Strength ---
  await page.fill('#w-2-0-r', '60');
  await page.click('#save-workout-btn');
  await page.locator('#workout-breakthroughs').waitFor({ state: 'visible', timeout: 8000 });
  const btText = await page.locator('#workout-breakthroughs').textContent();
  assert.match(btText, /杠铃划船：比上次 \+5 kg（60 kg × 8次） · 比首次 \+10 kg/);
  assert.match(btText, /高位下拉：40 kg 多做 1 次（11次）/);
  assert.match(btText, /平板支撑：最长一组 \+15 秒（60秒）/);
  await assertNoOverflow(page, 'today breakthroughs zh light');
  await runAxe(page, 'today breakthroughs zh light 390x844');

  // Click 高位下拉 breakthrough pill -> opens Progress -> Strength progress with 高位下拉 selected & 3-session history!
  await page.locator('#workout-breakthroughs [data-act="open-lift"][data-v="高位下拉"]').click();
  await page.locator('#log-lift-card').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#lift-sel').inputValue(), '高位下拉');
  assert.match(await page.locator('#lift-recent-sessions').textContent(), /40 kg × 11次/);
  assert.equal(await page.locator('#log-bal-details').evaluate(el => el.open), false, 'calorie formula <details> closed by default');
  await page.locator('#log-bal-details summary').click();
  assert.equal(await page.locator('#log-bal-details').evaluate(el => el.open), true, 'calorie formula <details> opens on tap');
  await page.click('#log-jump-lift');
  await assertNoOverflow(page, 'progress zh light');
  await runAxe(page, 'progress zh light 390x844');

  // Daily Breakdown: navigate to page 2 -> click meal chip -> lands on Meals on page2Date -> back to Progress -> STILL page 2!
  await page.click('#pg-daily-next');
  assert.match(await page.locator('#pg-daily-info').textContent(), /^2 \/ /);
  await page.locator(`[data-act="goto-meals"][data-v="${routineInfo.page2Date}"]`).click();
  await page.locator('#food-targets-card').waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => S.date), routineInfo.page2Date);
  await page.click('[data-act="tab"][data-v="log"]');
  await page.locator('#pg-daily-info').waitFor({ state: 'visible' });
  assert.match(await page.locator('#pg-daily-info').textContent(), /^2 \/ /, 'page 2 preserved after visiting Meals');

  // Tap workout chip on page 2 -> lands on Today on page2Date
  await page.locator(`[data-day-row="${routineInfo.page2Date}"] .day-act-chip`).first().click();
  await page.locator('#today-plan-card').waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => S.date), routineInfo.page2Date);

  // --- Feature #9: Review 2-part split, 14-day readiness, >2 stalled overflow & jump to "constructor" ---
  await page.click('[data-act="tab"][data-v="fb"]');
  await page.locator('#review-auto-card').waitFor({ state: 'visible' });
  await page.locator('#review-ai-card').waitFor({ state: 'visible' });
  assert.match(await page.locator('#review-ai-readiness').textContent(), /近 14 天可用数据：5 天体重 · 2 天完整饮食 · 4 次训练/);
  assert.equal(await page.locator('#review-stall-inline [data-act="open-lift"]').count(), 2);
  assert.equal(await page.locator('#review-stall-more').evaluate(el => el.open), false);
  await assertNoOverflow(page, 'review zh light');
  await runAxe(page, 'review zh light 390x844');

  await page.locator('#review-stall-more summary').click();
  await page.locator('#review-stall-more [data-act="open-lift"][data-v="constructor"]').click();
  await page.locator('#log-lift-card').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#lift-sel').inputValue(), 'constructor');

  // --- Cookie-only fresh HTTP context (zero localStorage!) in DARK mode + English ---
  const cookies = await ctx.cookies();
  await ctx.close();

  const darkCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce', colorScheme: 'dark' });
  await darkCtx.addCookies(cookies);
  const darkPage = await darkCtx.newPage();
  darkPage.on('pageerror', e => pageErrors.push(String(e)));

  await darkPage.goto(`${srv.base}/?lang=en`);
  await darkPage.locator('#workout-breakthroughs').waitFor({ state: 'visible', timeout: 8000 });
  // Hydrated edited routine order persisted on server!
  await darkPage.click('[data-act="tab"][data-v="me"]');
  await darkPage.locator(`[data-me-rt="${routineInfo.rtId}"]`).waitFor({ state: 'visible' });
  const meRtText = await darkPage.locator(`[data-me-rt="${routineInfo.rtId}"]`).textContent();
  assert.ok(meRtText.indexOf('Barbell Row') < meRtText.indexOf('Lat Pulldown'), 'reordered routine survived cookie-only fresh HTTP hydration');
  await darkPage.locator(`[data-me-rt="${routineInfo.rtId}"] [data-act="me-rt-ex-open"]`).click();
  await darkPage.locator('#me-rt-ex-editor').waitFor({ state: 'visible' });
  await assertNoOverflow(darkPage, 'me routine editor en dark');
  await runAxe(darkPage, 'me routine editor en dark 390x844');

  await darkPage.click('[data-act="tab"][data-v="log"]');
  await darkPage.locator('#log-lift-card').waitFor({ state: 'visible' });
  assert.match(await darkPage.locator('#lift-recent-sessions').textContent(), /Last 3 sessions/);
  await assertNoOverflow(darkPage, 'progress en dark');
  await runAxe(darkPage, 'progress en dark 390x844');

  await darkPage.click('[data-act="tab"][data-v="fb"]');
  await darkPage.locator('#review-ai-readiness').waitFor({ state: 'visible' });
  assert.match(await darkPage.locator('#review-auto-card').textContent(), /Automatic Check-In/);
  assert.match(await darkPage.locator('#review-ai-card').textContent(), /14-Day AI Coach Review/);
  assert.match(await darkPage.locator('#review-ai-readiness').textContent(), /Last 14 days available: 5 weights · 2 complete meal days · 4 workouts/);
  await assertNoOverflow(darkPage, 'review en dark');
  await runAxe(darkPage, 'review en dark 390x844');

  assert.deepEqual(pageErrors, [], 'zero uncaught page errors');
  await darkCtx.close();
});
