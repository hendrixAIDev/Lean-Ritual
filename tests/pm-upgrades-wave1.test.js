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

const {
  VIDEO_LINKS_MAX_PER_EX,
  VIDEO_LABEL_MAX_LEN,
  cleanVideoLabel,
  cleanVideoUrl,
  sanitizeExerciseVideoList,
  sanitizeLibraryLinks,
  prepareLibraryDocForWrite
} = require('../lib/library-links');
const { prepareDayDocForWrite } = require('../lib/day-doc');

const ROOT = path.resolve(__dirname, '..');
const AXE_PATH = path.join(ROOT, 'tests/fixtures/axe-core/axe.min.js');
const APP_HTML = fs.readFileSync(path.join(ROOT, 'app/index.html'), 'utf8');

function extractInlineScript(html) {
  const matches = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)];
  const inline = matches.find(m => !/\bsrc\s*=/i.test(m[1]));
  assert.ok(inline, 'expected inline <script> block');
  return inline[2];
}

const PAGE_SCRIPT = extractInlineScript(APP_HTML).split('/* ============ 启动 ============ */')[0];

function mountUnitApp({ lang = 'zh', fixedIso = '2026-11-20T12:00:00Z', profile = undefined, days = {}, library = null, querySelectorAll = null } = {}) {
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
      exp: 'new', stage: 'cut', trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-11-10', injuries: [], supps: [], guideDismissed: true
    };
    docs.set('app/profile', JSON.parse(JSON.stringify(baseProfile)));
  }
  if (library) docs.set('app/library', JSON.parse(JSON.stringify(library)));
  for (const [d, val] of Object.entries(days)) {
    docs.set(`days/${d}`, JSON.parse(JSON.stringify(val)));
  }

  const store = {
    async get(p) { return docs.has(p) ? JSON.parse(JSON.stringify(docs.get(p))) : null; },
    async set(p, v) { docs.set(p, JSON.parse(JSON.stringify(v))); },
    async del(p) { docs.delete(p); },
    async commit(changes) {
      for (const ch of changes) if (ch.after !== undefined) docs.set(ch.path, JSON.parse(JSON.stringify(ch.after)));
      return { ok: true };
    },
    async list(col) {
      const out = [];
      for (const [k, v] of docs.entries()) if (k.startsWith(col + '/')) out.push({ id: k.slice(col.length + 1), data: JSON.parse(JSON.stringify(v)) });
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
      toggle(c, force) { if (force === undefined) { this._set.has(c) ? this._set.delete(c) : this._set.add(c); } else if (force) this._set.add(c); else this._set.delete(c); },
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
  const draftBarWrap = makeEl('draft-bar-wrap');
  const draftBarText = makeEl('draft-bar-text');
  const customEls = new Map();
  const bodyEl = makeEl('body');

  const document = {
    documentElement: { lang: lang === 'en' ? 'en' : 'zh-CN', setAttribute() {} },
    body: bodyEl,
    title: '',
    activeElement: null,
    addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
    getElementById(id) {
      if (id === 'app') return appEl;
      if (id === 'tabs') return tabsEl;
      if (id === 'toast') return toastEl;
      if (id === 'sr-status') return srEl;
      if (id === 'draft-bar-wrap') return draftBarWrap;
      if (id === 'draft-bar-text') return draftBarText;
      if (customEls.has(id)) return customEls.get(id);
      return null;
    },
    querySelector(sel) {
      if (sel.startsWith('#')) return this.getElementById(sel.slice(1));
      return null;
    },
    querySelectorAll(sel) { return typeof querySelectorAll === 'function' ? querySelectorAll(sel) : []; }
  };

  const windowObj = {
    location: { search: '', href: 'http://127.0.0.1/' },
    scrollTo() {},
    addEventListener() {},
    matchMedia: () => ({ matches: false })
  };

  const ctx = vm.createContext({
    Date: MockDate,
    console,
    Math, JSON, Object, Array, Set, Map, Number, String, Boolean, RegExp, Error, Promise, URL, encodeURIComponent,
    setTimeout, clearTimeout,
    document,
    window: windowObj,
    localStorage,
    navigator: { language: lang === 'en' ? 'en-US' : 'zh-CN', languages: [lang === 'en' ? 'en-US' : 'zh-CN'], onLine: true },
    location: windowObj.location
  });

  ctx.__store = store;
  vm.runInContext(PAGE_SCRIPT, ctx);
  vm.runInContext('S.ready = true; S.cloud = true; S.store = __store; S.uid = "u-test"; storageUser = "u-test";', ctx);

  return {
    ctx, docs, appEl, toastEl, bodyEl, customEls,
    async boot() { await vm.runInContext('loadAll().then(() => render())', ctx); },
    async click(act, v = '', extraDataset = {}, targetOverride = null) {
      const btn = targetOverride || {
        dataset: { act, v: String(v), ...extraDataset },
        disabled: false,
        closest(sel) { return sel === '[data-act]' ? btn : null; }
      };
      for (const fn of listeners.click || []) await fn({ target: btn, preventDefault() {} });
    },
    async keydown(key) {
      for (const fn of listeners.keydown || []) await fn({ key, preventDefault() {} });
    }
  };
}

// =========================================================================
// 1. Backend sanitization tests: lib/library-links.js & lib/day-doc.js
// =========================================================================
test('backend lib/library-links.js: legacy migration, 3-link cap, label truncation, URL allowlist, prototype-key safety', () => {
  const dp = 'data/users/u1/app/app/library';

  // Legacy single-string URL migrates cleanly to array of { url, label }
  const migrated = prepareLibraryDocForWrite(dp, null, {
    links: { '高位下拉': 'https://example.com/lat' }
  });
  assert.deepEqual(migrated.links['高位下拉'], [{ url: 'https://example.com/lat', label: '' }]);

  // Up to 3 links with labels, deduplicating identical URL while updating label, allowing http: and https:
  const multi = prepareLibraryDocForWrite(dp, null, {
    links: {
      '深蹲': [
        { url: 'https://example.com/1', label: '  私教侧拍  ' },
        { url: 'http://example.com/2', label: '站距特写' },
        { url: 'https://example.com/1', label: '私教侧拍更新' },
        { url: 'https://example.com/3', label: 'a'.repeat(40) }
      ]
    }
  });
  assert.equal(multi.links['深蹲'].length, 3);
  assert.equal(multi.links['深蹲'][0].label, '私教侧拍更新');
  assert.equal(multi.links['深蹲'][1].url, 'http://example.com/2');
  assert.equal(Array.from(multi.links['深蹲'][2].label).length, VIDEO_LABEL_MAX_LEN);

  // Rejects >3 unique links in strict mode
  assert.throws(
    () => prepareLibraryDocForWrite(dp, null, {
      links: {
        '深蹲': [
          { url: 'https://example.com/1' },
          { url: 'https://example.com/2' },
          { url: 'https://example.com/3' },
          { url: 'https://example.com/4' }
        ]
      }
    }),
    err => err.status === 400 && err.code === 'invalid_library_links'
  );

  // Rejects javascript:, data:, ftp:, whitespace URLs in strict mode, strips them in permissive mode
  for (const bad of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'ftp://example.com/a', 'https://ex ample.com/a']) {
    assert.throws(
      () => prepareLibraryDocForWrite(dp, null, { links: { '深蹲': [{ url: bad }] } }),
      err => err.status === 400 && err.code === 'invalid_library_links',
      `expected strict rejection for ${bad}`
    );
    assert.deepEqual(sanitizeExerciseVideoList([{ url: bad }], { strict: false }), []);
  }

  // Prototype-key safety (constructor, toString, __proto__)
  const rawProto = Object.create(null);
  rawProto.constructor = 'https://example.com/c';
  rawProto.toString = [{ url: 'https://example.com/t', label: 'ok' }];
  rawProto.__proto__ = [{ url: 'https://example.com/p', label: 'safe' }];
  const clean = sanitizeLibraryLinks(rawProto, { strict: true });
  assert.equal(Object.getPrototypeOf(clean), null);
  assert.deepEqual(clean.constructor, [{ url: 'https://example.com/c', label: '' }]);
  assert.deepEqual(clean.toString, [{ url: 'https://example.com/t', label: 'ok' }]);
  assert.deepEqual(clean.__proto__, [{ url: 'https://example.com/p', label: 'safe' }]);
  assert.equal(({}).polluted, undefined);

  // Emoji surrogate boundary truncation safety
  const longEmoji = '🎬'.repeat(30);
  const cleanedLabel = cleanVideoLabel(longEmoji);
  assert.equal(Array.from(cleanedLabel).length, VIDEO_LABEL_MAX_LEN);
  assert.equal(cleanVideoUrl('https://example.com/v'), 'https://example.com/v');
  assert.equal(VIDEO_LINKS_MAX_PER_EX, 3);
});

test('backend lib/day-doc.js: mealsComplete validation & empty-meals cleanup', () => {
  const dp = 'data/users/u1/app/days/2026-11-20';
  const withMeals = prepareDayDocForWrite(dp, null, {
    date: '2026-11-20',
    meals: [{ id: 'm1', type: '早餐', text: 'Eggs' }],
    mealsComplete: true
  });
  assert.equal(withMeals.mealsComplete, true);

  const manualFalse = prepareDayDocForWrite(dp, null, {
    date: '2026-11-20',
    meals: [{ id: 'm1', type: '早餐' }, { id: 'm2', type: '午餐' }],
    mealsComplete: false
  });
  assert.equal(manualFalse.mealsComplete, false);

  // Empty meals strips mealsComplete
  const emptyMeals = prepareDayDocForWrite(dp, null, {
    date: '2026-11-20',
    meals: [],
    mealsComplete: true
  });
  assert.equal('mealsComplete' in emptyMeals, false);

  // Null mealsComplete omitted
  const autoDoc = prepareDayDocForWrite(dp, null, {
    date: '2026-11-20',
    meals: [{ id: 'm1', type: '早餐' }],
    mealsComplete: null
  });
  assert.equal('mealsComplete' in autoDoc, false);

  // Non-boolean throws 400 in strict mode
  assert.throws(
    () => prepareDayDocForWrite(dp, null, { date: '2026-11-20', meals: [{ id: 'm1' }], mealsComplete: 'yes' }),
    err => err.status === 400 && err.code === 'invalid_day_doc'
  );
});

// =========================================================================
// 2. Unit VM tests: Feature #1 (Weight reference, 1-tap reuse, modal)
// =========================================================================
test('unit #1: external last-weight reference, 1-tap reuse, Same-set copy, and missing-weight modal', async () => {
  // Friday 2026-11-20 is Pull day (trainDays [1,3,5], startDate 2026-11-10, 1 prior workout -> Pull)
  const app = mountUnitApp({
    lang: 'zh',
    fixedIso: '2026-11-20T12:00:00Z',
    days: {
      '2026-11-13': {
        date: '2026-11-13',
        meals: [],
        workout: {
          key: 'push',
          done: true,
          exercises: [
            { name: '上斜杠铃卧推', sets: [{ w: '40', r: '6' }, { w: '40', r: '6' }, { w: '40', r: '6' }] }
          ],
          plan: [{ name: '上斜杠铃卧推', sets: 3, lo: 4, hi: 6, inc: 2.5, orig: '上斜杠铃卧推' }]
        }
      },
      '2026-11-16': {
        date: '2026-11-16',
        meals: [],
        workout: {
          key: 'pull',
          done: true,
          exercises: [
            { name: '高位下拉', sets: [{ w: '40', r: '10' }, { w: '40', r: '10' }, { w: '40', r: '10' }] }
          ],
          plan: [{ name: '高位下拉', sets: 3, lo: 8, hi: 12, inc: 2.5, orig: '高位下拉' }]
        }
      },
      '2026-11-18': {
        date: '2026-11-18',
        meals: [],
        workout: {
          key: 'legs',
          done: true,
          exercises: [
            { name: '深蹲', sets: [{ w: '60', r: '6' }] }
          ],
          plan: [{ name: '深蹲', sets: 3, lo: 4, hi: 6, inc: 5, orig: '深蹲' }]
        }
      }
    }
  });
  await app.boot();
  // Switch today to pull so 高位下拉 (index 1 for beginner gym pull) has lastW = 40
  vm.runInContext('S.days["2026-11-20"] = { date: "2026-11-20", meals: [], override: "pull" }; render();', app.ctx);

  const html = app.appEl.innerHTML;
  // Weighted input placeholder must be "kg", NOT bare "40"
  assert.match(html, /id="w-1-0-w"[^>]*placeholder="kg"/);
  assert.doesNotMatch(html, /id="w-1-0-w"[^>]*placeholder="40"/);
  // External last-weight reference & 1-tap button
  assert.match(html, /上次 40 kg/);
  assert.match(html, /沿用 40 kg/);

  // Clicking "沿用 40 kg" when no reps are entered fills ONLY Set 1 weight, leaving reps empty and Set 2-3 empty
  await app.click('use-last-w', '1', { w: '40' });
  let draftSets = JSON.parse(vm.runInContext('JSON.stringify(getDraft("2026-11-20", planFor("2026-11-20")).exercises[1].sets)', app.ctx));
  assert.deepEqual(draftSets, [{ w: '40', r: '' }, { w: '', r: '' }, { w: '', r: '' }]);

  // Set 2 "同上组" pill is now visible because Set 1 has 40 and Set 2 is empty
  assert.match(app.appEl.innerHTML, /id="set-same-row-1-1"(?! hidden)/);
  await app.click('copy-prev-w', '1.1', { w: '40' });
  draftSets = JSON.parse(vm.runInContext('JSON.stringify(getDraft("2026-11-20", planFor("2026-11-20")).exercises[1].sets)', app.ctx));
  assert.deepEqual(draftSets, [{ w: '40', r: '' }, { w: '40', r: '' }, { w: '', r: '' }]);

  // Reset weights to empty, type reps on Set 1 and Set 2 ONLY, leave Set 3 empty
  vm.runInContext(`(() => {
    const d = getDraft("2026-11-20", planFor("2026-11-20"));
    d.exercises[1].sets = [{ w: "", r: "11" }, { w: "", r: "10" }, { w: "", r: "" }];
    render();
  })()`, app.ctx);
  // Clicking "沿用 40 kg" fills ONLY sets with reps > 0 (Set 1 & Set 2), NEVER Set 3
  await app.click('use-last-w', '1', { w: '40' });
  draftSets = JSON.parse(vm.runInContext('JSON.stringify(getDraft("2026-11-20", planFor("2026-11-20")).exercises[1].sets)', app.ctx));
  assert.deepEqual(draftSets, [{ w: '40', r: '11' }, { w: '40', r: '10' }, { w: '', r: '' }]);

  // Now clear weights again and click save-workout -> triggers missing-weight confirmation modal!
  vm.runInContext(`(() => {
    const d = getDraft("2026-11-20", planFor("2026-11-20"));
    d.exercises[1].sets = [{ w: "", r: "11" }, { w: "", r: "" }, { w: "", r: "" }];
    render();
  })()`, app.ctx);
  await app.click('save-workout');
  assert.equal(vm.runInContext('!!S.days["2026-11-20"]?.workout?.done', app.ctx), false, 'save paused by modal');
  assert.match(app.appEl.innerHTML, /role="dialog"/);
  assert.match(app.appEl.innerHTML, /aria-modal="true"/);
  assert.match(app.appEl.innerHTML, /按上次 40 kg 保存/);
  assert.match(app.appEl.innerHTML, /返回手填重量/);
  assert.match(app.appEl.innerHTML, /仅记次数（不计入负重进步曲线）/);

  // Escape closes modal without saving
  await app.keydown('Escape');
  assert.equal(vm.runInContext('S.missingWeightModal', app.ctx), null);

  // Re-trigger and click "按上次 40 kg 保存" -> fills Set 1 ONLY (not Set 2/3) and updates strength chart!
  await app.click('save-workout');
  await app.click('mw-fill-save');
  assert.equal(vm.runInContext('!!S.days["2026-11-20"]?.workout?.done', app.ctx), true);
  const savedSets = JSON.parse(vm.runInContext('JSON.stringify(S.days["2026-11-20"].workout.exercises[1].sets)', app.ctx));
  assert.deepEqual(savedSets, [{ w: '40', r: '11' }, { w: '', r: '' }, { w: '', r: '' }]);
  const liftPts = JSON.parse(vm.runInContext('JSON.stringify(liftSeries()["高位下拉"])', app.ctx));
  assert.equal(liftPts.length, 2);
  assert.equal(liftPts[1].w, 40);
  assert.equal(liftPts[1].r, 11);

  // Bodyweight (inc: 0) & timed exercises NEVER trigger the missing-weight modal
  const bwApp = mountUnitApp({
    lang: 'en',
    fixedIso: '2026-11-20T12:00:00Z',
    days: {
      '2026-11-20': {
        date: '2026-11-20',
        meals: [],
        override: 'custom',
        custom: {
          ex: [
            { name: '俯卧撑', sets: 2, lo: 10, hi: 15, bw: true, inc: 0, timed: false },
            { name: '平板支撑（秒）', sets: 2, lo: 30, hi: 60, bw: true, inc: 0, timed: true }
          ]
        }
      }
    }
  });
  await bwApp.boot();
  vm.runInContext(`
    const d = getDraft("2026-11-20", planFor("2026-11-20"));
    d.exercises[0].sets[0] = { w: "", r: "15" };
    d.exercises[1].sets[0] = { w: "", r: "45" };
  `, bwApp.ctx);
  await bwApp.click('save-workout');
  assert.equal(vm.runInContext('S.missingWeightModal', bwApp.ctx), null, 'bw & timed must not open missing-weight modal');
  assert.equal(vm.runInContext('!!S.days["2026-11-20"]?.workout?.done', bwApp.ctx), true);

  // "Save reps only" saves without weight and liftSeries/viewLog never crash
  const repsOnlyApp = mountUnitApp({ lang: 'en', fixedIso: '2026-11-20T12:00:00Z' });
  await repsOnlyApp.boot();
  vm.runInContext(`
    const d = getDraft("2026-11-20", planFor("2026-11-20"));
    d.exercises[0].sets[0] = { w: "", r: "12" };
  `, repsOnlyApp.ctx);
  await repsOnlyApp.click('save-workout');
  assert.ok(vm.runInContext('!!S.missingWeightModal', repsOnlyApp.ctx));
  assert.match(repsOnlyApp.appEl.innerHTML, /Go back &amp; enter weight/);
  assert.match(repsOnlyApp.appEl.innerHTML, /Save reps only \(excluded from strength chart\)/);
  await repsOnlyApp.click('mw-reps-only');
  assert.equal(vm.runInContext('!!S.days["2026-11-20"]?.workout?.done', repsOnlyApp.ctx), true);
  assert.equal(vm.runInContext('S.days["2026-11-20"].workout.exercises[0].sets[0].w', repsOnlyApp.ctx), '');
  assert.doesNotThrow(() => vm.runInContext('S.tab = "log"; render();', repsOnlyApp.ctx));
});

test('unit #1b: Same-set copy (同上组 / Same) flushes live DOM, copies weight + reps/seconds, preserves partial pre-fills, and works on bodyweight & timed exercises', async () => {
  // 1. Live DOM flush before copy: Set 1 draft has w="10", r="" while live DOM input[data-set="0.0.r"] holds "15"
  let liveSetEls = [
    { dataset: { set: '0.0.w' }, value: '10' },
    { dataset: { set: '0.0.r' }, value: '15' },
    { dataset: { set: '0.1.w' }, value: '' },
    { dataset: { set: '0.1.r' }, value: '' },
    { dataset: { set: '0.2.w' }, value: '' },
    { dataset: { set: '0.2.r' }, value: '' }
  ];
  const app = mountUnitApp({
    lang: 'zh',
    fixedIso: '2026-11-20T12:00:00Z',
    querySelectorAll: sel => (sel === 'input[data-set]' ? liveSetEls : []),
    days: {
      '2026-11-20': {
        date: '2026-11-20',
        meals: [],
        override: 'custom',
        custom: {
          ex: [
            { name: '哑铃卧推', sets: 3, lo: 10, hi: 15, bw: false, inc: 2.5, timed: false },
            { name: '俯卧撑', sets: 3, lo: 10, hi: 15, bw: true, inc: 0, timed: false },
            { name: '平板支撑（秒）', sets: 2, lo: 30, hi: 60, bw: true, inc: 0, timed: true }
          ]
        }
      }
    }
  });
  await app.boot();
  vm.runInContext(`(() => {
    const d = getDraft("2026-11-20", planFor("2026-11-20"));
    d.exercises[0].sets = [{ w: "10", r: "" }, { w: "", r: "" }, { w: "", r: "" }];
    render();
  })()`, app.ctx);

  // Clicking Same on Set 2 flushes live DOM "15" into Set 1 first and copies BOTH "10" and "15" to Set 2!
  await app.click('copy-prev-w', '0.1');
  let sets0 = JSON.parse(vm.runInContext('JSON.stringify(getDraft("2026-11-20", planFor("2026-11-20")).exercises[0].sets)', app.ctx));
  assert.deepEqual(sets0, [{ w: '10', r: '15' }, { w: '10', r: '15' }, { w: '', r: '' }]);
  liveSetEls = [];

  // Re-render to verify Set 2 Same pill is hidden and Set 3 Same pill is visible with updated aria-label
  vm.runInContext('render();', app.ctx);
  assert.match(app.appEl.innerHTML, /id="set-same-row-0-1" hidden/);
  assert.match(app.appEl.innerHTML, /id="set-same-row-0-2"(?! hidden)/);
  assert.match(app.appEl.innerHTML, /id="set-same-0-2"[^>]*aria-label="同上组（哑铃卧推 第3组，10 kg × 15 次）"/);

  // Clicking Same on Set 3 copies both 10 & 15 to Set 3
  await app.click('copy-prev-w', '0.2');
  sets0 = JSON.parse(vm.runInContext('JSON.stringify(getDraft("2026-11-20", planFor("2026-11-20")).exercises[0].sets)', app.ctx));
  assert.deepEqual(sets0, [{ w: '10', r: '15' }, { w: '10', r: '15' }, { w: '10', r: '15' }]);

  // 2. Partial pre-fill preservation: Set 2 has reps=12, weight empty -> fills weight=10, keeps reps=12
  vm.runInContext(`(() => {
    const d = getDraft("2026-11-20", planFor("2026-11-20"));
    d.exercises[0].sets = [{ w: "10", r: "15" }, { w: "", r: "12" }, { w: "", r: "" }];
    render();
  })()`, app.ctx);
  assert.match(app.appEl.innerHTML, /id="set-same-row-0-1"(?! hidden)/);
  assert.match(app.appEl.innerHTML, /id="set-same-0-1"[^>]*aria-label="同上组（哑铃卧推 第2组，10 kg）"/);
  await app.click('copy-prev-w', '0.1');
  sets0 = JSON.parse(vm.runInContext('JSON.stringify(getDraft("2026-11-20", planFor("2026-11-20")).exercises[0].sets)', app.ctx));
  assert.deepEqual(sets0, [{ w: '10', r: '15' }, { w: '10', r: '12' }, { w: '', r: '' }]);

  // 3. Partial pre-fill preservation (reverse): Set 2 has weight=12.5, reps empty -> fills reps=15, keeps weight=12.5
  vm.runInContext(`(() => {
    const d = getDraft("2026-11-20", planFor("2026-11-20"));
    d.exercises[0].sets = [{ w: "10", r: "15" }, { w: "12.5", r: "" }, { w: "", r: "" }];
    render();
  })()`, app.ctx);
  assert.match(app.appEl.innerHTML, /id="set-same-row-0-1"(?! hidden)/);
  assert.match(app.appEl.innerHTML, /id="set-same-0-1"[^>]*aria-label="同上组（哑铃卧推 第2组，15 次）"/);
  await app.click('copy-prev-w', '0.1');
  sets0 = JSON.parse(vm.runInContext('JSON.stringify(getDraft("2026-11-20", planFor("2026-11-20")).exercises[0].sets)', app.ctx));
  assert.deepEqual(sets0, [{ w: '10', r: '15' }, { w: '12.5', r: '15' }, { w: '', r: '' }]);

  // 4. Weight-only Set 1 (10 kg, empty reps) -> copies 10 kg and leaves Set 2 reps empty
  vm.runInContext(`(() => {
    const d = getDraft("2026-11-20", planFor("2026-11-20"));
    d.exercises[0].sets = [{ w: "10", r: "" }, { w: "", r: "" }, { w: "", r: "" }];
    render();
  })()`, app.ctx);
  assert.match(app.appEl.innerHTML, /id="set-same-row-0-1"(?! hidden)/);
  await app.click('copy-prev-w', '0.1');
  sets0 = JSON.parse(vm.runInContext('JSON.stringify(getDraft("2026-11-20", planFor("2026-11-20")).exercises[0].sets)', app.ctx));
  assert.deepEqual(sets0, [{ w: '10', r: '' }, { w: '10', r: '' }, { w: '', r: '' }]);

  // 5. Bodyweight exercise (12 reps, blank weight) & Timed exercise (45 sec, blank weight) in zh & en
  vm.runInContext(`(() => {
    const d = getDraft("2026-11-20", planFor("2026-11-20"));
    d.exercises[1].sets = [{ w: "", r: "12" }, { w: "", r: "" }, { w: "", r: "" }];
    d.exercises[2].sets = [{ w: "", r: "45" }, { w: "", r: "" }];
    render();
  })()`, app.ctx);
  assert.match(app.appEl.innerHTML, /id="set-same-row-1-1"(?! hidden)/);
  assert.match(app.appEl.innerHTML, /id="set-same-1-1"[^>]*aria-label="同上组（俯卧撑 第2组，12 次）"/);
  assert.match(app.appEl.innerHTML, /id="set-same-row-2-1"(?! hidden)/);
  assert.match(app.appEl.innerHTML, /id="set-same-2-1"[^>]*aria-label="同上组（平板支撑（秒） 第2组，45 秒）"/);

  await app.click('copy-prev-w', '1.1');
  await app.click('copy-prev-w', '2.1');
  const sets1 = JSON.parse(vm.runInContext('JSON.stringify(getDraft("2026-11-20", planFor("2026-11-20")).exercises[1].sets)', app.ctx));
  const sets2 = JSON.parse(vm.runInContext('JSON.stringify(getDraft("2026-11-20", planFor("2026-11-20")).exercises[2].sets)', app.ctx));
  assert.deepEqual(sets1, [{ w: '', r: '12' }, { w: '', r: '12' }, { w: '', r: '' }]);
  assert.deepEqual(sets2, [{ w: '', r: '45' }, { w: '', r: '45' }]);

  // Bodyweight with added weight (+5 kg × 10 reps) copies both added weight and reps
  vm.runInContext(`(() => {
    const d = getDraft("2026-11-20", planFor("2026-11-20"));
    d.exercises[1].sets = [{ w: "5", r: "10" }, { w: "", r: "" }, { w: "", r: "" }];
    render();
  })()`, app.ctx);
  await app.click('copy-prev-w', '1.1');
  const sets1Weighted = JSON.parse(vm.runInContext('JSON.stringify(getDraft("2026-11-20", planFor("2026-11-20")).exercises[1].sets)', app.ctx));
  assert.deepEqual(sets1Weighted, [{ w: '5', r: '10' }, { w: '5', r: '10' }, { w: '', r: '' }]);

  // English aria-labels for weighted, bodyweight, and timed cards
  const enApp = mountUnitApp({
    lang: 'en',
    fixedIso: '2026-11-20T12:00:00Z',
    days: {
      '2026-11-20': {
        date: '2026-11-20',
        meals: [],
        override: 'custom',
        custom: {
          ex: [
            { name: '哑铃卧推', sets: 2, lo: 10, hi: 15, bw: false, inc: 2.5, timed: false },
            { name: '俯卧撑', sets: 2, lo: 10, hi: 15, bw: true, inc: 0, timed: false },
            { name: '平板支撑（秒）', sets: 2, lo: 30, hi: 60, bw: true, inc: 0, timed: true }
          ]
        }
      }
    }
  });
  await enApp.boot();
  vm.runInContext(`(() => {
    const d = getDraft("2026-11-20", planFor("2026-11-20"));
    d.exercises[0].sets = [{ w: "10", r: "15" }, { w: "", r: "" }];
    d.exercises[1].sets = [{ w: "", r: "12" }, { w: "", r: "" }];
    d.exercises[2].sets = [{ w: "", r: "45" }, { w: "", r: "" }];
    render();
  })()`, enApp.ctx);
  assert.match(enApp.appEl.innerHTML, /id="set-same-0-1"[^>]*aria-label="Same as previous set \([^"]+ Set 2: 10 kg × 15 reps\)"/);
  assert.match(enApp.appEl.innerHTML, /id="set-same-1-1"[^>]*aria-label="Same as previous set \([^"]+ Set 2: 12 reps\)"/);
  assert.match(enApp.appEl.innerHTML, /id="set-same-2-1"[^>]*aria-label="Same as previous set \([^"]+ Set 2: 45s\)"/);
});

// =========================================================================
// 3. Unit VM tests: Feature #2 (2-meal completeness & smart switch)
// =========================================================================
test('unit #2: 2-main-meal completeness rule, breakfast-3-items grouping, switch default, manual overrides & Review consistency', async () => {
  const app = mountUnitApp({
    lang: 'zh',
    fixedIso: '2026-11-20T12:00:00Z',
    days: {
      '2026-11-19': {
        date: '2026-11-19',
        targets: { kcal: 1900, protein: 145, carbs: 200, fat: 55, st: 'cut', w: 72, tdee: 2400 },
        meals: [
          { id: 'b1', type: '早餐', text: '燕麦', est: { kcal: 300, protein: 12, carbs: 50, fat: 6, by: 'manual' } },
          { id: 'b2', type: '早餐', text: '水煮蛋', est: { kcal: 280, protein: 24, carbs: 2, fat: 18, by: 'manual' } },
          { id: 'b3', type: '早餐', text: '无糖豆浆', est: { kcal: 300, protein: 20, carbs: 25, fat: 10, by: 'manual' } }
        ]
      }
    }
  });
  await app.boot();
  vm.runInContext('S.date = "2026-11-19"; S.tab = "food"; render();', app.ctx);

  // 3 items all in 早餐 -> grouped as 早餐 · 3 项 · 880 kcal, NOT "已记 3 餐"
  assert.match(app.appEl.innerHTML, /已记 1 个餐次（共 3 项，其中 3 项有估算）/);
  assert.match(app.appEl.innerHTML, /早餐<\/b><span[^>]*>3 项 · 880 kcal/);
  assert.equal(vm.runInContext('isMealDayComplete(S.days["2026-11-19"])', app.ctx), false);
  assert.match(app.appEl.innerHTML, /id="meals-complete-toggle"[^>]*aria-checked="false"/);

  // Adding a Snack (加餐) does NOT count as a 2nd main meal -> still OFF
  vm.runInContext('S.days["2026-11-19"].meals.push({ id: "s1", type: "加餐", text: "苹果", est: { kcal: 90, protein: 0, carbs: 22, fat: 0, by: "manual" } }); render();', app.ctx);
  assert.equal(vm.runInContext('isMealDayComplete(S.days["2026-11-19"])', app.ctx), false);

  // Calorie balance excludes 2026-11-19 from 7-day average
  const serBefore = JSON.parse(vm.runInContext('JSON.stringify(balanceSeries(14).find(d => d.date === "2026-11-19"))', app.ctx));
  assert.equal(serBefore.complete, false);
  assert.equal(serBefore.partial, true);
  vm.runInContext('S.tab = "log"; render();', app.ctx);
  assert.match(app.appEl.innerHTML, />0\/7<\/span>/);

  // Adding a 2nd distinct main meal (午餐) auto-flips default to ON!
  vm.runInContext('S.days["2026-11-19"].meals.push({ id: "l1", type: "午餐", text: "鸡胸饭", est: { kcal: 700, protein: 50, carbs: 80, fat: 15, by: "manual" } }); S.tab = "food"; render();', app.ctx);
  assert.equal(vm.runInContext('isMealDayComplete(S.days["2026-11-19"])', app.ctx), true);
  assert.match(app.appEl.innerHTML, /id="meals-complete-toggle"[^>]*aria-checked="true"/);

  // Calorie balance now includes 2026-11-19 (1/7) and Review balanceText matches
  vm.runInContext('S.tab = "log"; render();', app.ctx);
  assert.match(app.appEl.innerHTML, />1\/7<\/span>/);
  assert.match(vm.runInContext('balanceText("zh")', app.ctx), /记全的 1 天/);

  // Manual toggle OFF (waiting for dinner) overrides auto ON
  vm.runInContext('S.tab = "food"; render();', app.ctx);
  await app.click('toggle-meals-complete');
  assert.equal(vm.runInContext('S.days["2026-11-19"].mealsComplete', app.ctx), false);
  assert.equal(vm.runInContext('isMealDayComplete(S.days["2026-11-19"])', app.ctx), false);
  assert.match(vm.runInContext('balanceText("zh")', app.ctx), /没有记全饮食的日子/);

  // Manual toggle ON on 1-meal IF day works and deleting all meals clears mealsComplete
  await vm.runInContext('updateDay("2026-11-19", d => { d.meals = [d.meals[0]]; delete d.mealsComplete; })', app.ctx);
  assert.equal(vm.runInContext('isMealDayComplete(S.days["2026-11-19"])', app.ctx), false);
  await app.click('toggle-meals-complete');
  assert.equal(vm.runInContext('S.days["2026-11-19"].mealsComplete', app.ctx), true);
  assert.equal(vm.runInContext('isMealDayComplete(S.days["2026-11-19"])', app.ctx), true);

  // Delete last meal -> resets mealsComplete
  await app.click('del-meal', 'b1'); // arm confirm
  await app.click('del-meal', 'b1'); // confirm delete
  assert.equal(vm.runInContext('S.days["2026-11-19"].meals.length', app.ctx), 0);
  assert.equal(vm.runInContext('"mealsComplete" in S.days["2026-11-19"]', app.ctx), false);
  assert.equal(vm.runInContext('isMealDayComplete(S.days["2026-11-19"])', app.ctx), false);
});

// =========================================================================
// 4. Unit VM tests: Feature #3, #11, #12
// =========================================================================
test('unit #3, #11, #12: draft progress bar, 3-link videos with legacy migration, and clean Setup defaults', async () => {
  // #12 Fresh user Setup: supplements unchecked by default; trial custom routine discarded on switch back to program
  const fresh = mountUnitApp({ lang: 'zh', profile: null });
  await fresh.boot();
  assert.doesNotMatch(fresh.appEl.innerHTML, /name="supps" value="protein" checked/);
  assert.doesNotMatch(fresh.appEl.innerHTML, /name="supps" value="creatine" checked/);

  // Click custom -> add trial routine -> switch back to program -> scheduleMode restores to fixed
  await fresh.click('setup-plan-mode', 'custom');
  await fresh.click('rt-prev-add', '', { ctx: 'setup' });
  assert.equal(vm.runInContext('S.setupUi.routines.length', fresh.ctx), 1);
  assert.equal(vm.runInContext('S.setupUi.scheduleMode', fresh.ctx), 'flexible');
  await fresh.click('setup-plan-mode', 'program');
  assert.equal(vm.runInContext('S.setupUi.scheduleMode', fresh.ctx), 'fixed');

  // Submit Setup on default program -> trial "我的常练 1" MUST NOT be saved into profile.customRoutines
  vm.runInContext(`
    globalThis.FormData = class {
      get(k) { return { sex:'m', age:'28', height:'175', weight:'72', bf:'', steps:'9500', exp:'new', stage:'auto', planSource:'program', scheduleMode:'fixed', daysPerWeek:'3', slot:'eve', equipment:'gym', injNote:'' }[k] ?? null; }
      getAll(k) { return k === 'trainDays' ? ['1','3','5'] : []; }
    };
  `, fresh.ctx);
  await vm.runInContext('submitSetup({})', fresh.ctx);
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(S.profile.supps || [])', fresh.ctx)), []);
  assert.equal(vm.runInContext('(S.profile.customRoutines || []).length', fresh.ctx), 0);
  assert.doesNotMatch(fresh.appEl.innerHTML, /我的常练 1/);

  // Existing user with saved custom routines & supplements keeps them when editing profile metrics
  const existing = mountUnitApp({
    lang: 'zh',
    profile: {
      sex: 'm', age: 28, height: 175, weight: 72, bf: 15, steps: 9000,
      exp: 'mid', stage: 'cut', trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-11-01', injuries: [], supps: ['creatine'],
      planSource: 'program', scheduleMode: 'fixed',
      customRoutines: [{ id: 'rt_keep', name: '上肢A', exercises: [{ name: '平板杠铃卧推', sets: 3, lo: 6, hi: 8, timed: false, restSec: 120, inc: 2.5, bw: false }] }],
      guideDismissed: true
    }
  });
  await existing.boot();
  vm.runInContext('S.editing = true; S.setupUi = null; render();', existing.ctx);
  assert.match(existing.appEl.innerHTML, /name="supps" value="creatine" checked/);
  vm.runInContext(`
    globalThis.FormData = class {
      get(k) { return { sex:'m', age:'28', height:'175', weight:'71', bf:'14.5', steps:'9500', exp:'mid', stage:'cut', planSource:'program', scheduleMode:'fixed', daysPerWeek:'3', slot:'eve', equipment:'gym', injNote:'' }[k] ?? null; }
      getAll(k) { return k === 'trainDays' ? ['1','3','5'] : (k === 'supps' ? ['creatine'] : []); }
    };
  `, existing.ctx);
  await vm.runInContext('submitSetup({})', existing.ctx);
  assert.equal(vm.runInContext('S.profile.customRoutines.length', existing.ctx), 1);
  assert.equal(vm.runInContext('S.profile.customRoutines[0].name', existing.ctx), '上肢A');
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(S.profile.supps)', existing.ctx)), ['creatine']);

  // #3 Sticky draft bar hidden when empty, appears with counts when set filled
  const app = mountUnitApp({
    lang: 'zh',
    fixedIso: '2026-11-20T12:00:00Z',
    library: { links: { '上斜杠铃卧推': 'https://example.com/legacy-incline' } }
  });
  await app.boot();
  assert.equal(vm.runInContext('workoutDraftProgress()', app.ctx), null);

  // #11 Legacy single-string video migrated & collapsed quick-open pill rendered OUTSIDE <summary>
  const pillsHtml = vm.runInContext('howTo("上斜杠铃卧推", { idx: 0, exLabel: "上斜杠铃卧推" })', app.ctx);
  assert.ok(pillsHtml.indexOf('ex-vid-pill') < pillsHtml.indexOf('<details'), 'collapsed quick-open pill must be sibling outside <details>/<summary>');
  assert.match(pillsHtml, /https:\/\/example\.com\/legacy-incline/);
  assert.match(pillsHtml, /rel="noopener noreferrer"/);

  // Add 2nd & 3rd video links with labels, reject javascript:, preserve live unsaved draft
  vm.runInContext(`
    const d = getDraft("2026-11-20", planFor("2026-11-20"));
    d.exercises[0].sets[0] = { w: "50", r: "6" };
    S.libDrafts["上斜杠铃卧推"] = "javascript:alert(1)";
  `, app.ctx);
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(workoutDraftProgress())', app.ctx)), { doneEx: 1, totalEx: 5, filledSets: 1, editing: false });
  await app.click('save-lib', '上斜杠铃卧推');
  assert.equal(vm.runInContext('getExerciseVideos("上斜杠铃卧推").length', app.ctx), 1, 'javascript: URL must be rejected');

  vm.runInContext('S.libDrafts["上斜杠铃卧推"] = "https://bilibili.com/v2"; S.libLabelDrafts["上斜杠铃卧推"] = "私教侧拍";', app.ctx);
  await app.click('save-lib', '上斜杠铃卧推');
  vm.runInContext('S.libDrafts["上斜杠铃卧推"] = "https://youtu.be/v3"; S.libLabelDrafts["上斜杠铃卧推"] = "握距特写";', app.ctx);
  await app.click('save-lib', '上斜杠铃卧推');
  const vids = JSON.parse(vm.runInContext('JSON.stringify(getExerciseVideos("上斜杠铃卧推"))', app.ctx));
  assert.equal(vids.length, 3);
  assert.equal(vids[1].label, '私教侧拍');
  assert.equal(vids[2].label, '握距特写');
  assert.match(app.appEl.innerHTML, /已存满 3 条视频/);
  // Live unsaved set draft preserved!
  assert.equal(vm.runInContext('getDraft("2026-11-20", planFor("2026-11-20")).exercises[0].sets[0].w', app.ctx), '50');

  // Remove 2nd video cleanly -> 2 remain and form reappears
  await app.click('del-lib', '上斜杠铃卧推', { url: 'https://bilibili.com/v2' });
  const afterDel = JSON.parse(vm.runInContext('JSON.stringify(getExerciseVideos("上斜杠铃卧推"))', app.ctx));
  assert.equal(afterDel.length, 2);
  assert.equal(afterDel.some(v => v.url === 'https://bilibili.com/v2'), false);
});

// =========================================================================
// 5. Live HTTP Server + Cookie-Only Fresh Hydration + Export + 390x844 Chromium Playwright + axe-core E2E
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ritual-wave1-'));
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

test('HTTP API + cookie-only hydration + 390x844 Chromium Playwright + axe-core E2E across all 5 Wave-1 features (zh & en, light & dark)', async t => {
  const pw = resolvePlaywright();
  if (!pw) { t.skip('Playwright/Chromium not installed'); return; }

  const axeSource = fs.readFileSync(AXE_PATH, 'utf8');
  const srv = await startTestServer(t);
  const email = 'wave1@example.com';
  const pwStr = 'wave1-strong-pass-123';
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

  // Sign up & verify & accept consent via real browser flow
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce', colorScheme: 'light' });
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', e => pageErrors.push(String(e)));

  await page.goto(`${srv.base}/login.html?lang=zh&invite=${encodeURIComponent(invite.token)}&email=${encodeURIComponent(invite.email)}`);
  await page.fill('#n', 'WaveOne');
  await page.fill('#p', pwStr);
  await page.check('#c-terms');
  await page.check('#c-sensitive');
  await page.click('#go');
  await page.getByText('请查收验证邮件，验证后再登录。', { exact: true }).waitFor({ timeout: 8000 });

  // Read verification email written by MAIL_MODE=file
  const mailDir = path.join(srv.dir, 'mail');
  const mail = fs.readdirSync(mailDir)
    .map(f => JSON.parse(fs.readFileSync(path.join(mailDir, f), 'utf8')))
    .find(m => m.kind === 'verify');
  assert.ok(mail?.url, 'verify-email link found');
  const verifyUrl = new URL(mail.url);
  await page.goto(`${srv.base}${verifyUrl.pathname}${verifyUrl.search}`);
  await page.getByText('邮箱已验证，请登录。', { exact: true }).waitFor({ timeout: 8000 });
  await page.fill('#e', email);
  await page.fill('#p', pwStr);
  await page.click('#go');
  await page.waitForURL(u => u.pathname === '/' || u.pathname === '/index.html', { timeout: 10000 });
  await page.locator('#setup').waitFor({ state: 'visible', timeout: 8000 });

  // --- Feature #12: Fresh Setup defaults unchecked + trial custom template cleanup ---
  const suppStates = await page.evaluate(() => ({
    protein: document.querySelector('input[name="supps"][value="protein"]').checked,
    creatine: document.querySelector('input[name="supps"][value="creatine"]').checked
  }));
  assert.deepEqual(suppStates, { protein: false, creatine: false }, 'fresh Setup defaults protein & creatine unchecked');
  await runAxe(page, 'setup zh light 390x844');
  await assertNoOverflow(page, 'setup zh light');

  await page.fill('#f-age', '28');
  await page.fill('#f-height', '175');
  await page.fill('#f-weight', '72');
  // Click into custom mode, create trial "我的常练 1", then switch back to default program
  await page.click('[data-act="setup-plan-mode"][data-v="custom"]');
  await page.click('[data-act="rt-prev-add"]');
  await page.waitForSelector('#setup-rt-preview');
  await page.click('[data-act="setup-plan-mode"][data-v="program"]');
  // Check all 7 days so Today is guaranteed a workout day regardless of wall-clock weekday
  for (const d of ['0', '1', '2', '3', '4', '5', '6']) {
    const chk = page.locator(`input[name="trainDays"][value="${d}"]`);
    if (!(await chk.isChecked())) await chk.evaluate(el => el.click());
  }
  await page.click('#setup button[type="submit"]');
  await page.locator('#today-plan-card').waitFor({ state: 'visible', timeout: 8000 });
  const afterSetupText = await page.locator('#app').textContent();
  assert.equal(afterSetupText.includes('我的常练 1'), false, 'trial custom template must not leak onto Today');

  // --- Server security checks via authenticated session ---
  const badUrlStatus = await page.evaluate(async () => {
    const r = await fetch(`/api/doc?path=${encodeURIComponent(`data/users/${S.uid}/app/app/library`)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Bojin': '1' },
      body: JSON.stringify({ data: { links: { '深蹲': [{ url: 'javascript:alert(1)' }] } } })
    });
    return { status: r.status, body: await r.json() };
  });
  assert.equal(badUrlStatus.status, 400);
  assert.equal(badUrlStatus.body.error, 'invalid_library_links');

  const badMealCompleteStatus = await page.evaluate(async () => {
    const r = await fetch(`/api/doc?path=${encodeURIComponent(`data/users/${S.uid}/app/days/2026-11-20`)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Bojin': '1' },
      body: JSON.stringify({ data: { date: '2026-11-20', meals: [{ id: 'm1' }], mealsComplete: 'invalid' } })
    });
    return { status: r.status, body: await r.json() };
  });
  assert.equal(badMealCompleteStatus.status, 400);
  assert.equal(badMealCompleteStatus.body.error, 'invalid_day_doc');

  // Seed a prior workout 3 days ago with 40 kg × 10 on the first exercise of Today's plan AND a legacy single-string video link
  const firstExName = await page.evaluate(async () => {
    const td = todayStr();
    const prev = addDays(td, -3);
    const pl = planFor(td);
    const ex0 = pl.ex[0];
    await S.store.set(`days/${prev}`, {
      date: prev,
      meals: [],
      workout: {
        key: pl.key,
        done: true,
        exercises: [{ name: ex0.name, sets: [{ w: '40', r: '10' }, { w: '40', r: '10' }, { w: '40', r: '10' }] }],
        plan: [{ name: ex0.name, sets: 3, lo: ex0.lo, hi: ex0.hi, inc: ex0.inc, orig: ex0.orig }]
      }
    });
    // Lock today to the same split (pl.key) so ex0 has prior 40 kg history right on Today
    await S.store.set(`days/${td}`, { date: td, meals: [], override: pl.key });
    await S.store.set('app/library', { links: { [baseName(ex0.name)]: 'https://example.com/legacy-guide' } });
    await loadAll();
    render();
    return ex0.name;
  });

  // --- Feature #1 & #3: External last-weight, kg placeholder, Same pill, sticky draft bar, modal & post-save scroll ---
  assert.equal(await page.locator('#w-0-0-w').getAttribute('placeholder'), 'kg');
  await page.locator('#ex-wref-0').waitFor({ state: 'visible' });
  assert.match(await page.locator('#ex-wref-0').textContent(), /上次 40 kg/);

  // Draft bar starts hidden
  assert.equal(await page.locator('#draft-bar-wrap').isHidden(), true);

  // Type reps into Set 1 (leaving weight blank) -> sticky draft bar appears immediately!
  await page.fill('#w-0-0-r', '11');
  await page.locator('#draft-bar-wrap').waitFor({ state: 'visible' });
  assert.match(await page.locator('#draft-bar-text').textContent(), /草稿 · 已记 1\/\d+ 个动作（1 组）/);

  // Verify sticky draft bar sits above #tabs with zero overlap and zero horizontal overflow
  const barLayout = await page.evaluate(() => {
    const bar = document.getElementById('draft-bar-wrap').querySelector('.draft-bar').getBoundingClientRect();
    const tabs = document.getElementById('tabs').getBoundingClientRect();
    return { barBottom: bar.bottom, tabsTop: tabs.top, barWidth: bar.width };
  });
  assert.ok(barLayout.barBottom <= barLayout.tabsTop + 1, `draft bar must not overlap tabs: ${JSON.stringify(barLayout)}`);
  await assertNoOverflow(page, 'today with draft bar zh light');
  await runAxe(page, 'today with draft bar & legacy collapsed video pill zh light 390x844');

  // --- Feature #11: Add 2 more videos with labels (total 3) while preserving live unsaved Set 1 draft ("11" reps) ---
  await page.locator('.ex').first().locator('details.how summary').click();
  await page.locator('.ex').first().locator('input[data-lib]').fill('https://www.bilibili.com/video/BV1test2');
  await page.locator('.ex').first().locator('input[data-lib-lbl]').fill('私教侧拍');
  await page.locator('.ex').first().locator('[data-act="save-lib"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.ex .ex-vid-pill').length === 2);
  await page.locator('.ex').first().locator('input[data-lib]').fill('https://youtu.be/test3');
  await page.locator('.ex').first().locator('input[data-lib-lbl]').fill('握距特写');
  await page.locator('.ex').first().locator('[data-act="save-lib"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.ex .ex-vid-pill').length === 3);
  assert.match(await page.locator('.ex').first().locator('.ex-vid-full').textContent(), /已存满 3 条视频/);
  // Live set draft preserved!
  assert.equal(await page.locator('#w-0-0-r').inputValue(), '11');
  // Collapse form cues -> verify all 3 quick-open pills remain visible OUTSIDE <summary>
  await page.locator('.ex').first().locator('details.how summary').click();
  const collapsedCheck = await page.evaluate(() => {
    const ex = document.querySelector('.ex');
    const det = ex.querySelector('details.how');
    const pills = [...ex.querySelectorAll('.ex-vid-pill')];
    const nestedInSummary = ex.querySelectorAll('details.how summary a, details.how summary button').length;
    return {
      isOpen: det.open,
      pillTexts: pills.map(p => p.textContent.trim()),
      nestedInSummary
    };
  });
  assert.equal(collapsedCheck.isOpen, false);
  assert.equal(collapsedCheck.nestedInSummary, 0, 'zero interactive elements inside <summary>');
  assert.ok(collapsedCheck.pillTexts.some(x => x.includes('私教侧拍')));
  assert.ok(collapsedCheck.pillTexts.some(x => x.includes('握距特写')));
  await runAxe(page, 'today 3 collapsed video pills zh light 390x844');

  // Tap sticky draft bar CTA "去保存 ↓" -> jumps to save section; tap Save -> opens missing-weight modal
  await page.click('#draft-bar-cta');
  await page.click('#save-workout-btn');
  await page.locator('#missing-weight-dialog').waitFor({ state: 'visible' });
  await runAxe(page, 'missing weight modal zh light 390x844');

  // Click "返回手填重量" -> closes modal and focuses #w-0-0-w
  await page.click('#mw-go-back');
  await page.waitForFunction(() => !document.getElementById('missing-weight-dialog'));
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'w-0-0-w');

  // Re-open modal and click "按上次 40 kg 保存" -> saves & scrolls back to #workout-done-summary!
  await page.click('#save-workout-btn');
  await page.locator('#mw-fill-save').waitFor({ state: 'visible' });
  await page.click('#mw-fill-save');
  await page.locator('#workout-done-summary').waitFor({ state: 'visible', timeout: 8000 });
  const summaryTop = await page.evaluate(() => {
    const r = document.getElementById('workout-done-summary').getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, vh: window.innerHeight };
  });
  assert.ok(summaryTop.top >= 0 && summaryTop.top < summaryTop.vh, `post-save scroll must bring completion summary into view: ${JSON.stringify(summaryTop)}`);

  // Verify Progress -> Strength chart now includes today's 40 kg × 11 set
  await page.click('[data-act="tab"][data-v="log"]');
  await page.waitForSelector('#lift-sel');
  assert.match(await page.locator('#app').textContent(), /40kg × 11/);

  // --- Feature #2: 3 Breakfast items -> OFF -> add Lunch -> ON -> manual toggle OFF -> cookie-only reload ---
  await page.click('[data-act="tab"][data-v="food"]');
  await page.locator('#food-targets-card').waitFor({ state: 'visible' });
  await page.click('[data-act="mmode"][data-v="manual"]');

  const logManualMeal = async (slot, text, kcal, p) => {
    await page.locator(`input[name="mtype"][value="${slot}"]`).evaluate(el => { el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); });
    await page.fill('#m-text', text);
    await page.fill('#mf-kcal', String(kcal));
    await page.fill('#mf-protein', String(p));
    await page.fill('#mf-carbs', '40');
    await page.fill('#mf-fat', '10');
    await page.click('[data-act="add-meal"]');
    await page.waitForFunction(txt => (document.getElementById('food-eaten-card')?.textContent || '').includes(txt), text);
  };

  await logManualMeal('早餐', '燕麦杯', 300, 12);
  await logManualMeal('早餐', '水煮蛋两颗', 280, 24);
  await logManualMeal('早餐', '无糖豆浆', 300, 20);

  assert.match(await page.locator('#food-eaten-card').textContent(), /早餐3 项 · 880 kcal|早餐\s*3 项 · 880 kcal/);
  assert.equal(await page.locator('#meals-complete-toggle').getAttribute('aria-checked'), 'false');
  await runAxe(page, 'meals 3 breakfast items switch OFF zh light 390x844');

  // Verify excluded from Calorie Balance 7-day average
  await page.click('[data-act="tab"][data-v="log"]');
  assert.match(await page.locator('#app').textContent(), /0\/7记全天数|0\/7\s*记全天数/);

  // Add Lunch -> switch auto-flips ON
  await page.click('[data-act="tab"][data-v="food"]');
  await logManualMeal('午餐', '鸡胸糙米饭', 700, 50);
  assert.equal(await page.locator('#meals-complete-toggle').getAttribute('aria-checked'), 'true');
  await page.click('[data-act="tab"][data-v="log"]');
  assert.match(await page.locator('#app').textContent(), /1\/7记全天数|1\/7\s*记全天数/);

  // Manually toggle OFF on Meals -> persists across cookie-only fresh HTTP context!
  await page.click('[data-act="tab"][data-v="food"]');
  await page.click('#meals-complete-toggle');
  await page.waitForFunction(() => document.getElementById('meals-complete-toggle')?.getAttribute('aria-checked') === 'false');

  // Export account check preserves mealsComplete and 3 video links
  const exportNdjson = await page.evaluate(async () => (await fetch('/api/account/export')).text());
  assert.match(exportNdjson, /"mealsComplete":false/);
  assert.match(exportNdjson, /私教侧拍/);
  assert.match(exportNdjson, /握距特写/);

  // Cookie-only fresh HTTP context (zero localStorage!) in DARK mode + English to verify full hydration, i18n, and dark-mode axe!
  const cookies = await ctx.cookies();
  await ctx.close();

  const freshDarkCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce', colorScheme: 'dark' });
  await freshDarkCtx.addCookies(cookies);
  const darkPage = await freshDarkCtx.newPage();
  darkPage.on('pageerror', e => pageErrors.push(String(e)));

  await darkPage.goto(`${srv.base}/?lang=en`);
  await darkPage.locator('#today-plan-card').waitFor({ state: 'visible', timeout: 8000 });

  // Collapsed 3 video pills hydrated cleanly from server on cookie-only fresh context!
  const hydratedPills = await darkPage.locator('.ex').first().locator('.ex-vid-pill').count();
  assert.equal(hydratedPills, 3, 'all 3 video pills must survive cookie-only fresh HTTP hydration');
  await runAxe(darkPage, 'today hydrated en dark 390x844');
  await assertNoOverflow(darkPage, 'today hydrated en dark');

  // Meals tab in English dark mode: manual mealsComplete: false survived cookie-only HTTP reload!
  await darkPage.click('[data-act="tab"][data-v="food"]');
  await darkPage.locator('#meals-complete-toggle').waitFor({ state: 'visible' });
  assert.equal(await darkPage.locator('#meals-complete-toggle').getAttribute('aria-checked'), 'false');
  assert.match(await darkPage.locator('#meals-complete-toggle').textContent(), /All meals logged today/);
  assert.match(await darkPage.locator('#food-eaten-card').textContent(), /Breakfast.*3 items · 880 kcal/);
  await runAxe(darkPage, 'meals hydrated en dark 390x844');
  await assertNoOverflow(darkPage, 'meals hydrated en dark');

  // Toggle ON in English dark mode and verify Progress + Review consistency
  await darkPage.click('#meals-complete-toggle');
  await darkPage.waitForFunction(() => document.getElementById('meals-complete-toggle')?.getAttribute('aria-checked') === 'true');
  await darkPage.click('[data-act="tab"][data-v="log"]');
  assert.match(await darkPage.locator('#app').textContent(), /1\/7\s*Full days/);
  await runAxe(darkPage, 'log en dark 390x844');

  // Remove 1 video link on Today and verify clean deletion persists across reload
  await darkPage.click('[data-act="tab"][data-v="today"]');
  await darkPage.locator('.ex').first().locator('details.how summary').click();
  await darkPage.locator('.ex').first().locator('[data-act="del-lib"]').first().click();
  await darkPage.waitForFunction(() => document.querySelectorAll('.ex .ex-vid-pill').length === 2);
  await darkPage.reload();
  await darkPage.locator('#today-plan-card').waitFor({ state: 'visible', timeout: 8000 });
  assert.equal(await darkPage.locator('.ex').first().locator('.ex-vid-pill').count(), 2, 'deleted video must not resurrect on reload');

  assert.deepEqual(pageErrors, [], 'zero uncaught page errors');
  assert.ok(firstExName.length > 0);
  await freshDarkCtx.close();
});

test('390x844 Chromium Playwright + axe-core: Same-set copy (同上组 / Same) live focus-to-click, multi-digit typing, partial pre-fill, bodyweight & timed cards (zh/en light & dark)', async t => {
  const pw = resolvePlaywright();
  if (!pw) { t.skip('Playwright/Chromium not installed'); return; }

  const axeSource = fs.readFileSync(AXE_PATH, 'utf8');
  const srv = await startTestServer(t);
  const email = 'sameset@example.com';
  const pwStr = 'sameset-strong-pass-123';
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

  await page.goto(`${srv.base}/login.html?lang=zh&invite=${encodeURIComponent(invite.token)}&email=${encodeURIComponent(invite.email)}`);
  await page.fill('#n', 'SameSet');
  await page.fill('#p', pwStr);
  await page.check('#c-terms');
  await page.check('#c-sensitive');
  await page.click('#go');
  await page.getByText('请查收验证邮件，验证后再登录。', { exact: true }).waitFor({ timeout: 8000 });

  const mailDir = path.join(srv.dir, 'mail');
  const mail = fs.readdirSync(mailDir)
    .map(f => JSON.parse(fs.readFileSync(path.join(mailDir, f), 'utf8')))
    .find(m => m.kind === 'verify');
  assert.ok(mail?.url, 'verify-email link found');
  const verifyUrl = new URL(mail.url);
  await page.goto(`${srv.base}${verifyUrl.pathname}${verifyUrl.search}`);
  await page.getByText('邮箱已验证，请登录。', { exact: true }).waitFor({ timeout: 8000 });
  await page.fill('#e', email);
  await page.fill('#p', pwStr);
  await page.click('#go');
  await page.waitForURL(u => u.pathname === '/' || u.pathname === '/index.html', { timeout: 10000 });
  await page.locator('#setup').waitFor({ state: 'visible', timeout: 8000 });

  await page.fill('#f-age', '28');
  await page.fill('#f-height', '175');
  await page.fill('#f-weight', '72');
  for (const d of ['0', '1', '2', '3', '4', '5', '6']) {
    const chk = page.locator(`input[name="trainDays"][value="${d}"]`);
    if (!(await chk.isChecked())) await chk.evaluate(el => el.click());
  }
  await page.click('#setup button[type="submit"]');
  await page.locator('#today-plan-card').waitFor({ state: 'visible', timeout: 8000 });

  // Seed Today with 1 weighted (3 sets), 1 bodyweight (3 sets), and 1 timed (2 sets) exercise
  await page.evaluate(async () => {
    const td = todayStr();
    await S.store.set(`days/${td}`, {
      date: td,
      meals: [],
      override: 'custom',
      custom: {
        ex: [
          { name: '哑铃卧推', sets: 3, lo: 10, hi: 15, bw: false, inc: 2.5, timed: false },
          { name: '俯卧撑', sets: 3, lo: 10, hi: 15, bw: true, inc: 0, timed: false },
          { name: '平板支撑（秒）', sets: 2, lo: 30, hi: 60, bw: true, inc: 0, timed: true }
        ]
      }
    });
    await loadAll();
    render();
  });
  await page.locator('#w-0-0-w').waitFor({ state: 'visible' });

  // 1. Real focus-to-click gesture: click Set 1 weight -> type "10" -> click Set 1 reps -> type "1" then "5" (multi-digit typing keeps focus!) -> immediately click 同上组 without blurring!
  await page.click('#w-0-0-w');
  await page.keyboard.type('10');
  assert.equal(await page.locator('#w-0-0-w').inputValue(), '10');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'w-0-0-w');
  assert.equal(await page.locator('#set-same-row-0-1').isVisible(), true);

  await page.click('#w-0-0-r');
  await page.keyboard.type('1');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'w-0-0-r', 'focus must stay on reps after 1st digit');
  assert.equal(await page.locator('#w-0-0-r').inputValue(), '1');
  await page.keyboard.type('5');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'w-0-0-r', 'focus must stay on reps after 2nd digit');
  assert.equal(await page.locator('#w-0-0-r').inputValue(), '15', 'multi-digit typing must produce "15", never drop "1"');
  assert.match(await page.locator('#set-same-0-1').getAttribute('aria-label'), /10 kg × 15 次/);

  // Axe + overflow check in zh Light while 同上组 is visible on weighted card
  await runAxe(page, 'same-set zh light 390x844');
  await assertNoOverflow(page, 'same-set zh light');

  // Immediately click 同上组 on Set 2 while Set 1 reps is still focused!
  await page.click('#set-same-0-1');
  assert.equal(await page.locator('#w-0-1-w').inputValue(), '10', 'Set 2 weight copied');
  assert.equal(await page.locator('#w-0-1-r').inputValue(), '15', 'Set 2 reps copied');
  assert.equal(await page.locator('#set-same-row-0-1').isHidden(), true, 'Set 2 同上组 hides once Set 2 is filled');
  assert.equal(await page.locator('#set-same-row-0-2').isVisible(), true, 'Set 3 同上组 immediately appears');

  // Click 同上组 on Set 3 -> fills both 10 & 15 on Set 3
  await page.click('#set-same-0-2');
  assert.equal(await page.locator('#w-0-2-w').inputValue(), '10');
  assert.equal(await page.locator('#w-0-2-r').inputValue(), '15');
  assert.equal(await page.locator('#set-same-row-0-2').isHidden(), true);

  // 2. Partial pre-fill preservation: Set 2 has 12 reps pre-typed and weight empty -> fills 10 kg, keeps 12 reps
  await page.fill('#w-0-1-w', '');
  await page.fill('#w-0-1-r', '12');
  assert.equal(await page.locator('#set-same-row-0-1').isVisible(), true);
  assert.match(await page.locator('#set-same-0-1').getAttribute('aria-label'), /10 kg/);
  await page.click('#set-same-0-1');
  assert.equal(await page.locator('#w-0-1-w').inputValue(), '10');
  assert.equal(await page.locator('#w-0-1-r').inputValue(), '12');

  // Reverse partial pre-fill: Set 2 has 12.5 kg pre-typed and reps empty -> fills 15 reps, keeps 12.5 kg
  await page.fill('#w-0-1-w', '12.5');
  await page.fill('#w-0-1-r', '');
  assert.equal(await page.locator('#set-same-row-0-1').isVisible(), true);
  assert.match(await page.locator('#set-same-0-1').getAttribute('aria-label'), /15 次/);
  await page.click('#set-same-0-1');
  assert.equal(await page.locator('#w-0-1-w').inputValue(), '12.5');
  assert.equal(await page.locator('#w-0-1-r').inputValue(), '15');

  // 3. Weight-only Set 1 (10 kg, empty reps) -> copies 10 kg and leaves Set 2 reps empty
  await page.fill('#w-0-0-r', '');
  await page.fill('#w-0-1-w', '');
  await page.fill('#w-0-1-r', '');
  assert.equal(await page.locator('#set-same-row-0-1').isVisible(), true);
  await page.click('#set-same-0-1');
  assert.equal(await page.locator('#w-0-1-w').inputValue(), '10');
  assert.equal(await page.locator('#w-0-1-r').inputValue(), '');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'w-0-1-r', 'focus moves to empty reps after weight-only copy');

  // 4. Bodyweight card (12 reps) & Timed card (45 sec) -> 1-tap Same-set copy without blurring first
  await page.click('#w-1-0-r');
  await page.keyboard.type('12');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'w-1-0-r');
  assert.equal(await page.locator('#set-same-row-1-1').isVisible(), true);
  await page.click('#set-same-1-1');
  assert.equal(await page.locator('#w-1-1-w').inputValue(), '');
  assert.equal(await page.locator('#w-1-1-r').inputValue(), '12');
  assert.equal(await page.locator('#set-same-row-1-1').isHidden(), true);
  assert.equal(await page.locator('#set-same-row-1-2').isVisible(), true);

  await page.click('#w-2-0-r');
  await page.keyboard.type('45');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'w-2-0-r');
  assert.equal(await page.locator('#set-same-row-2-1').isVisible(), true);
  assert.match(await page.locator('#set-same-2-1').getAttribute('aria-label'), /45 秒/);
  await page.click('#set-same-2-1');
  assert.equal(await page.locator('#w-2-1-w').inputValue(), '');
  assert.equal(await page.locator('#w-2-1-r').inputValue(), '45');
  assert.equal(await page.locator('#set-same-row-2-1').isHidden(), true);

  // 5. Axe checks in zh Dark, en Light, and en Dark with Same pills actively visible across all 3 cards!
  await page.fill('#w-0-0-r', '15');
  await page.fill('#w-0-1-w', '');
  await page.fill('#w-0-1-r', '');
  await page.fill('#w-1-1-r', '');
  await page.fill('#w-2-1-r', '');
  assert.equal(await page.locator('#set-same-row-0-1').isVisible(), true);
  assert.equal(await page.locator('#set-same-row-1-1').isVisible(), true);
  assert.equal(await page.locator('#set-same-row-2-1').isVisible(), true);

  await page.emulateMedia({ colorScheme: 'dark' });
  await runAxe(page, 'same-set zh dark 390x844');
  await assertNoOverflow(page, 'same-set zh dark');

  const cookies = await ctx.cookies();
  await ctx.close();

  const enCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce', colorScheme: 'light' });
  await enCtx.addCookies(cookies);
  const enPage = await enCtx.newPage();
  enPage.on('pageerror', e => pageErrors.push(String(e)));

  await enPage.goto(`${srv.base}/?lang=en`);
  await enPage.locator('#w-0-0-w').waitFor({ state: 'visible', timeout: 8000 });
  await enPage.fill('#w-0-0-w', '10');
  await enPage.fill('#w-0-0-r', '15');
  await enPage.fill('#w-1-0-r', '12');
  await enPage.fill('#w-2-0-r', '45');
  assert.equal(await enPage.locator('#set-same-row-0-1').isVisible(), true);
  assert.equal(await enPage.locator('#set-same-row-1-1').isVisible(), true);
  assert.equal(await enPage.locator('#set-same-row-2-1').isVisible(), true);
  assert.equal((await enPage.locator('#set-same-0-1').textContent()).trim(), 'Same');
  assert.match(await enPage.locator('#set-same-0-1').getAttribute('aria-label'), /Same as previous set \(.*10 kg × 15 reps\)/);
  assert.match(await enPage.locator('#set-same-1-1').getAttribute('aria-label'), /Same as previous set \(.*12 reps\)/);
  assert.match(await enPage.locator('#set-same-2-1').getAttribute('aria-label'), /Same as previous set \(.*45s\)/);

  await runAxe(enPage, 'same-set en light 390x844');
  await assertNoOverflow(enPage, 'same-set en light');

  await enPage.emulateMedia({ colorScheme: 'dark' });
  await runAxe(enPage, 'same-set en dark 390x844');
  await assertNoOverflow(enPage, 'same-set en dark');

  await enPage.click('#set-same-0-1');
  assert.equal(await enPage.locator('#w-0-1-w').inputValue(), '10');
  assert.equal(await enPage.locator('#w-0-1-r').inputValue(), '15');

  assert.deepEqual(pageErrors, [], 'zero uncaught page errors');
  await enCtx.close();
});
