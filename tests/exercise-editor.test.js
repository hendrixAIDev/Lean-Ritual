'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'app/index.html'), 'utf8');
const fullScript = source.match(/<script>([\s\S]*?)<\/script>/)[1];
const pageScript = fullScript.split('/* ============ 启动 ============ */')[0];

const OHP_ORIG = '站姿杠铃推举';
const SEATED_DB_OHP = '坐姿哑铃推举';

function decodeAttr(s) {
  return String(s || '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseInputValue(html, id) {
  const re = new RegExp(`<input\\b[^>]*\\bid="${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*>`, 'i');
  const m = String(html || '').match(re);
  if (!m) return null;
  const vmMatch = m[0].match(/\bvalue="([^"]*)"/i);
  return vmMatch ? decodeAttr(vmMatch[1]) : '';
}

function countRenderedSets(html, exIdx) {
  const re = new RegExp(`data-set="${exIdx}\\.(\\d+)\\.w"`, 'g');
  const idxs = new Set();
  for (const m of String(html || '').matchAll(re)) idxs.add(Number(m[1]));
  return idxs.size;
}

function getPrescText(html, exIdx) {
  const re = new RegExp(`id="ex-h-${exIdx}"[^>]*>([^<]*)</b><span class="presc">([^<]*)</span>`);
  const m = String(html || '').match(re);
  return m ? { name: decodeAttr(m[1]), presc: decodeAttr(m[2]) } : null;
}

function createApp({ lang = 'zh', today = '2026-12-01', profileOverrides = {}, days = {} } = {}) {
  const docs = new Map();
  const store = {
    async get(p) { return docs.has(p) ? JSON.parse(JSON.stringify(docs.get(p))) : null; },
    set(p, d) { docs.set(p, JSON.parse(JSON.stringify(d))); },
    async commit(changes) {
      for (const { path: p, before } of changes) {
        if (JSON.stringify(docs.get(p) ?? null) !== JSON.stringify(before)) {
          throw Object.assign(new Error('stale snapshot'), { code: 'doc_conflict' });
        }
      }
      for (const { path: p, after } of changes) {
        if (after !== undefined) store.set(p, after);
      }
    },
    del(p) { docs.delete(p); },
    async list(col) {
      const prefix = col + '/';
      return [...docs.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .map(([k, v]) => ({ id: k.slice(prefix.length), data: JSON.parse(JSON.stringify(v)) }));
    }
  };

  const listeners = {};
  const liveInputs = new Map();
  let appHtml = '';
  const appEl = {
    get innerHTML() { return appHtml; },
    set innerHTML(v) {
      appHtml = String(v);
      liveInputs.clear();
      for (const id of ['ed-name', 'ed-sets', 'ed-lo', 'ed-hi', 'ed-why']) {
        const val = parseInputValue(appHtml, id);
        if (val !== null) {
          liveInputs.set('#' + id, {
            id,
            value: val,
            dataset: { ed: id.slice(3) },
            focus() {}
          });
        }
      }
    },
    contains() { return false; }
  };
  const tabsEl = { innerHTML: '', hidden: false, setAttribute() {} };
  const toastEl = { textContent: '', hidden: true };
  const srEl = { textContent: '' };
  const lsData = new Map();
  const ls = {
    getItem: k => (lsData.has(k) ? lsData.get(k) : null),
    setItem: (k, v) => { lsData.set(k, String(v)); },
    removeItem: k => { lsData.delete(k); }
  };

  const fixedNowMs = new Date(`${today}T12:00:00`).getTime();
  class FixedDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(fixedNowMs);
      else super(...args);
    }
    static now() { return fixedNowMs; }
  }

  const ctx = vm.createContext({
    console,
    Math, Date: FixedDate, JSON, Object, Array, Set, Map, Number, String, Boolean, RegExp, Error, Promise,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
    setTimeout, clearTimeout,
    localStorage: ls,
    navigator: { onLine: true, userAgent: 'node-test' },
    location: { search: '', href: 'http://localhost/' },
    window: { scrollTo() {}, ritual: {} },
    document: {
      documentElement: { lang: 'zh-CN' },
      title: '',
      activeElement: null,
      addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
      querySelector(sel) {
        if (sel === '#app') return appEl;
        if (sel === '#tabs') return tabsEl;
        if (sel === '#toast') return toastEl;
        if (sel === '#sr-status') return srEl;
        if (liveInputs.has(sel)) return liveInputs.get(sel);
        return null;
      },
      querySelectorAll() { return []; },
      getElementById(id) { return this.querySelector('#' + id); }
    }
  });
  ctx.window.document = ctx.document;
  ctx.window.localStorage = ls;
  vm.runInContext(pageScript, ctx);

  const profile = {
    sex: 'm', age: 30, height: 176, weight: 74, bf: 16, steps: 9500,
    exp: 'mid', stage: 'cut', trainDays: [2, 4, 6], slot: 'eve', equipment: 'gym',
    injuries: ['lowback'], injNote: '', supps: ['creatine'],
    startDate: '2026-10-01', kcalAdjust: 0, deloadEvery: 9,
    swaps: {}, exEdits: {}, adjustLog: [], schema: 2,
    lang,
    ...profileOverrides
  };
  docs.set('app/profile', profile);
  for (const [d, doc] of Object.entries(days)) docs.set('days/' + d, doc);

  ctx.__store = store;
  vm.runInContext(`
    storageUser = "u_ed_test";
    S.uid = "u_ed_test";
    S.store = __store;
    S.cloud = true;
    S.ready = true;
    S.tab = "today";
    S.date = ${JSON.stringify(today)};
    S.explicitLang = ${JSON.stringify(lang)};
    S.profile = migrateProfile(${JSON.stringify(profile)});
    S.days = {};
    ${Object.entries(days).map(([d, doc]) => `S.days[${JSON.stringify(d)}] = migrateDay(${JSON.stringify(doc)});`).join('\n')}
    render();
  `, ctx);

  async function click(act, v = '') {
    const btn = { dataset: { act, v: String(v) }, disabled: false, closest: sel => (sel === '[data-act]' ? btn : null) };
    for (const fn of (listeners.click || [])) await fn({ target: btn });
  }

  function input(sel, value) {
    const el = liveInputs.get(sel);
    assert.ok(el, `input ${sel} should exist in rendered DOM`);
    el.value = String(value);
    for (const fn of (listeners.input || [])) fn({ target: el });
  }

  async function change(sel, value) {
    const el = liveInputs.get(sel);
    assert.ok(el, `input ${sel} should exist in rendered DOM`);
    el.value = String(value);
    for (const fn of (listeners.change || [])) await fn({ target: el });
  }

  function setDomValueWithoutEvent(sel, value) {
    const el = liveInputs.get(sel);
    assert.ok(el, `input ${sel} should exist in rendered DOM`);
    el.value = String(value);
  }

  async function reload(date = today) {
    vm.runInContext(`S.ed = null; S.drafts = lsGet("bj-drafts", {});`, ctx);
    await vm.runInContext('loadAll()', ctx);
    vm.runInContext(`S.date = ${JSON.stringify(date)}; render();`, ctx);
  }

  return { ctx, docs, appEl, toastEl, liveInputs, click, input, change, setDomValueWithoutEvent, reload };
}

test('screenshot repro (deload week + 只改今天): changing sets to 3 applies immediately as 3×4–6 with 3 set rows and persists across reload', async () => {
  const date = '2026-12-01'; // Tuesday
  const app = createApp({
    today: date,
    profileOverrides: { deloadFrom: '2026-11-30', injuries: ['lowback'], stage: 'cut' },
    days: { [date]: { date, override: 'push', meals: [] } }
  });

  // Before edit: deload halves 3 sets -> 2 sets for 坐姿哑铃推举 (slot 2 = 站姿杠铃推举)
  assert.equal(vm.runInContext(`isDeload(${JSON.stringify(date)})`, app.ctx), 'manual');
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: SEATED_DB_OHP, presc: '2组 × 4–6次' });
  assert.equal(countRenderedSets(app.appEl.innerHTML, 2), 2);

  // Open editor on slot 2 -> starts at 2 sets; tap 坐姿哑铃推举 chip (keeps deload 2 sets), then edit 组数 to 3 and save 只改今天
  await app.click('ed-open', '2');
  assert.equal(app.liveInputs.get('#ed-sets').value, '2');
  await app.click('ed-pick', SEATED_DB_OHP);
  assert.equal(app.liveInputs.get('#ed-sets').value, '2');
  app.input('#ed-sets', '3');
  await app.click('ed-save');

  // Immediately renders 3×4–6 and 3 set input rows
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: SEATED_DB_OHP, presc: '3组 × 4–6次' });
  assert.equal(countRenderedSets(app.appEl.innerHTML, 2), 3);
  assert.equal(app.docs.get('days/' + date).exEdits[OHP_ORIG].sets, 3);
  assert.equal(app.docs.get('days/' + date).exEdits[OHP_ORIG].exactSets, true);
  assert.equal(app.docs.get('app/profile').exEdits[OHP_ORIG], undefined);

  // Other deload push day without day override still keeps deloaded 2 sets
  const nextDeloadDay = '2026-12-04';
  const otherDeloadPlan = vm.runInContext(`planFor(${JSON.stringify(nextDeloadDay)})`, app.ctx);
  assert.equal(otherDeloadPlan.deload, 'manual');
  // Reloading persists the 3 sets on 2026-12-01
  await app.reload(date);
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: SEATED_DB_OHP, presc: '3组 × 4–6次' });
  assert.equal(countRenderedSets(app.appEl.innerHTML, 2), 3);
});

test('scheduled deload week + 以后都改 (scope=always): changing sets to 3 applies immediately today, updates long-term plan, and reverts cleanly on del-exedit', async () => {
  // startDate 2026-09-29 -> 9 full weeks later is weekIndex 9 -> (9+1) % (9+1) === 0 => scheduled deload!
  const date = '2026-12-01';
  const normalFuture = '2026-12-10';
  const app = createApp({
    today: date,
    profileOverrides: { startDate: '2026-09-29', deloadEvery: 9, injuries: ['lowback'], stage: 'cut' },
    days: {
      [date]: { date, override: 'push', meals: [] },
      [normalFuture]: { date: normalFuture, override: 'push', meals: [] }
    }
  });

  assert.equal(vm.runInContext(`isDeload(${JSON.stringify(date)})`, app.ctx), 'scheduled');
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: SEATED_DB_OHP, presc: '2组 × 4–6次' });

  // Open editor, manually type 3 sets, pick 以后每次推都改, save
  await app.click('ed-open', '2');
  app.input('#ed-sets', '3');
  await app.click('ed-scope', 'always');
  await app.click('ed-save');

  // Today immediately shows 3×4–6 and 3 set rows (NOT snapped back to 2!)
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: SEATED_DB_OHP, presc: '3组 × 4–6次' });
  assert.equal(countRenderedSets(app.appEl.innerHTML, 2), 3);
  assert.equal(vm.runInContext(`planFor(${JSON.stringify(date)}).ex[2].why`, app.ctx), '你设定的长期调整');
  assert.equal(app.docs.get('app/profile').exEdits[OHP_ORIG].sets, 3);

  // Future non-deload Push day also uses the long-term 3×4–6
  const futureEx = vm.runInContext(`planFor(${JSON.stringify(normalFuture)}).ex[2]`, app.ctx);
  assert.equal(futureEx.sets, 3);
  assert.equal(futureEx.name, SEATED_DB_OHP);

  // Reloading preserves 3 sets on today
  await app.reload(date);
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: SEATED_DB_OHP, presc: '3组 × 4–6次' });
  assert.equal(countRenderedSets(app.appEl.innerHTML, 2), 3);

  // Reverting the long-term edit in 我的 tab (`del-exedit`) cleanly clears today's companion override too
  await app.click('del-exedit', OHP_ORIG);
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: SEATED_DB_OHP, presc: '2组 × 4–6次' });
  assert.equal(countRenderedSets(app.appEl.innerHTML, 2), 2);
});

test('deload week name-only long-term swap preserves 3-set baseline (no double-halving to 1 set); AI pick with always keeps exact picked sets', async () => {
  const date = '2026-12-01';
  const normalFuture = '2026-12-10';
  const app = createApp({
    today: date,
    profileOverrides: { deloadFrom: '2026-11-30', injuries: ['lowback'] },
    days: {
      [date]: { date, override: 'push', meals: [] },
      [normalFuture]: { date: normalFuture, override: 'push', meals: [] }
    }
  });

  // 1. Name-only swap with scope="always" during deload (user did NOT touch #ed-sets)
  await app.click('ed-open', '2');
  app.input('#ed-name', '器械坐姿推肩');
  await app.click('ed-scope', 'always');
  await app.click('ed-save');

  // Long-term program keeps 3 sets (not silently downgraded to 2); today stays 2 sets (not double-halved to 1!)
  assert.equal(app.docs.get('app/profile').exEdits[OHP_ORIG].sets, 3);
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: '器械坐姿推肩', presc: '2组 × 4–6次' });
  assert.equal(countRenderedSets(app.appEl.innerHTML, 2), 2);
  assert.equal(vm.runInContext(`planFor(${JSON.stringify(normalFuture)}).ex[2].sets`, app.ctx), 3);

  // 2. Picking an AI suggestion (e.g. 上斜哑铃推肩 · 2×6–8) and saving "always" keeps 2 sets today (NOT halved to 1!)
  await app.click('ed-open', '2');
  vm.runInContext(`S.ed.ai = [{name:"上斜哑铃推肩", sets:2, lo:6, hi:8, why:"护腰"}]; render();`, app.ctx);
  await app.click('ed-ai-pick', '0');
  await app.click('ed-scope', 'always');
  await app.click('ed-save');

  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: '上斜哑铃推肩', presc: '2组 × 6–8次' });
  assert.equal(countRenderedSets(app.appEl.innerHTML, 2), 2);
  assert.equal(app.docs.get('app/profile').exEdits[OHP_ORIG].sets, 2);
});

test('DOM sync without input event, change-only sync, and ed-pick preserving user-typed sets', async () => {
  const date = '2026-12-01';
  const app = createApp({
    today: date,
    profileOverrides: { deloadFrom: '2026-11-30', injuries: ['lowback'] },
    days: { [date]: { date, override: 'push', meals: [] } }
  });

  // 1. Mutate #ed-sets.value in DOM without firing `input`, tap ed-scope -> value survives re-render -> save applies it
  await app.click('ed-open', '2');
  app.setDomValueWithoutEvent('#ed-sets', '3');
  await app.click('ed-scope', 'always');
  assert.equal(app.liveInputs.get('#ed-sets').value, '3');
  app.setDomValueWithoutEvent('#ed-sets', '4');
  await app.click('ed-save');

  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: SEATED_DB_OHP, presc: '4组 × 4–6次' });
  assert.equal(countRenderedSets(app.appEl.innerHTML, 2), 4);

  // 2. User types sets=5 via change event, then clicks ed-pick chip -> user-typed 5 sets is NOT clobbered back to 3!
  await app.click('ed-open', '2');
  await app.change('#ed-sets', '5');
  await app.click('ed-pick', '地雷架单臂推举');
  assert.equal(app.liveInputs.get('#ed-sets').value, '5');
  await app.click('ed-save');
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: '地雷架单臂推举', presc: '5组 × 4–6次' });
  assert.equal(countRenderedSets(app.appEl.innerHTML, 2), 5);
});

test('unsaved draft with logged sets preserves typed data when increasing/decreasing sets, and saved workout record edits apply cleanly', async () => {
  const date = '2026-12-01';
  const app = createApp({
    today: date,
    profileOverrides: { deloadFrom: '2026-11-30', injuries: ['lowback'] },
    days: { [date]: { date, override: 'push', meals: [] } }
  });

  // Type Set 1 and Set 2 into draft before editing sets 2 -> 3 and swapping name
  vm.runInContext(`{
    const pl = planFor(${JSON.stringify(date)});
    const d = getDraft(${JSON.stringify(date)}, pl);
    d.exercises[2].sets[0] = { w: "16", r: "6" };
    d.exercises[2].sets[1] = { w: "16", r: "5" };
    persistDrafts();
    render();
  }`, app.ctx);

  await app.click('ed-open', '2');
  app.input('#ed-name', '地雷架单臂推举');
  app.input('#ed-sets', '3');
  await app.click('ed-save');

  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: '地雷架单臂推举', presc: '3组 × 4–6次' });
  assert.equal(countRenderedSets(app.appEl.innerHTML, 2), 3);
  const draftSets = vm.runInContext(`getDraft(${JSON.stringify(date)}, planFor(${JSON.stringify(date)})).exercises[2].sets`, app.ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(draftSets)), [
    { w: '16', r: '6' },
    { w: '16', r: '5' },
    { w: '', r: '' }
  ]);

  // Increasing to 4 then reducing to 3 trims empty Set 4
  await app.click('ed-open', '2');
  app.input('#ed-sets', '4');
  await app.click('ed-save');
  assert.equal(countRenderedSets(app.appEl.innerHTML, 2), 4);

  await app.click('ed-open', '2');
  app.input('#ed-sets', '3');
  await app.click('ed-save');
  assert.equal(countRenderedSets(app.appEl.innerHTML, 2), 3);

  // If Set 3 has logged data and user reduces planned sets to 2, header becomes 2×4–6 without destroying Set 3
  vm.runInContext(`{
    const pl = planFor(${JSON.stringify(date)});
    const d = getDraft(${JSON.stringify(date)}, pl);
    d.exercises[2].sets[2] = { w: "16", r: "4" };
    persistDrafts();
  }`, app.ctx);
  await app.click('ed-open', '2');
  app.input('#ed-sets', '2');
  await app.click('ed-save');
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: '地雷架单臂推举', presc: '2组 × 4–6次' });
  assert.equal(countRenderedSets(app.appEl.innerHTML, 2), 3);

  // Save workout, then edit the saved record sets 2 -> 4 via saveRecordEdit (with DOM sync)
  await app.click('save-workout');
  assert.equal(app.docs.get('days/' + date).workout.done, true);
  await app.click('ed-open', '2');
  app.setDomValueWithoutEvent('#ed-sets', '4');
  await app.click('ed-save');

  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: '地雷架单臂推举', presc: '4组 × 4–6次' });
  assert.equal(countRenderedSets(app.appEl.innerHTML, 2), 4);
  assert.equal(app.docs.get('days/' + date).workout.plan[2].sets, 4);
  assert.equal(app.docs.get('days/' + date).workout.exercises[2].sets.length, 4);
  assert.deepEqual(app.docs.get('days/' + date).workout.exercises[2].sets[0], { w: '16', r: '6' });

  await app.reload(date);
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: '地雷架单臂推举', presc: '4组 × 4–6次' });
  assert.equal(countRenderedSets(app.appEl.innerHTML, 2), 4);
});

test('Codex P1 #1: today-only name swap after superseded fromLong edit uses active deload sets (not revived 4 sets) and Undo restores cleanly', async () => {
  const date = '2026-12-01';
  const app = createApp({
    today: date,
    profileOverrides: { deloadFrom: '2026-11-30', injuries: ['lowback'], stage: 'cut' },
    days: { [date]: { date, override: 'push', meals: [] } }
  });
  // Seed a feedback document so applyAction/undoAdjust can operate on it
  const fb = {
    id: 'fb_deload_1',
    createdAt: '2026-12-01T08:00:00.000Z',
    ai: {
      summary: '建议调整',
      actions: [
        { kind: 'edit', from: OHP_ORIG, to: SEATED_DB_OHP, sets: 6, lo: 6, hi: 8, text: '长期改为6组' },
        { kind: 'swap', from: OHP_ORIG, to: '地雷架单臂推举', text: '今天换成地雷架单臂推举' }
      ]
    }
  };
  app.docs.set('feedback/fb_deload_1', fb);
  vm.runInContext(`S.feedback = [${JSON.stringify(fb)}];`, app.ctx);

  // 1. Save 4 sets with 以后都改 on deload day -> writes p.exEdits (4) + day.exEdits (fromLong:true, exactSets:true, sets:4)
  await app.click('ed-open', '2');
  app.input('#ed-sets', '4');
  await app.click('ed-scope', 'always');
  await app.click('ed-save');
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: SEATED_DB_OHP, presc: '4组 × 4–6次' });
  const rawSuperseded = JSON.parse(JSON.stringify(app.docs.get('days/' + date).exEdits[OHP_ORIG]));
  assert.deepEqual(rawSuperseded.fromLong, { name: SEATED_DB_OHP, sets: 4, lo: 4, hi: 6 });
  assert.equal(rawSuperseded.sets, 4);

  // 2. Adopt long-term AI prescription of 6 sets -> fromLong record becomes inactive; deload card now shows ceil(6/2) = 3 sets
  await vm.runInContext(
    `applyAction({ fid: "fb_deload_1", idx: 0, scope: "long", a: { kind: "edit", from: ${JSON.stringify(OHP_ORIG)}, to: ${JSON.stringify(SEATED_DB_OHP)}, sets: 6, lo: 6, hi: 8, hasNums: true } })`,
    app.ctx
  );
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: SEATED_DB_OHP, presc: '3组 × 6–8次' });
  assert.equal(countRenderedSets(app.appEl.innerHTML, 2), 3);

  // 3. Adopt name-only today AI swap -> must keep 3 sets (NOT revive 4 sets from inactive fromLong record!)
  await vm.runInContext(
    `applyAction({ fid: "fb_deload_1", idx: 1, scope: "today", dayDate: ${JSON.stringify(date)}, a: { kind: "swap", from: ${JSON.stringify(OHP_ORIG)}, to: "地雷架单臂推举", hasNums: false } })`,
    app.ctx
  );
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: '地雷架单臂推举', presc: '3组 × 6–8次' });
  assert.equal(countRenderedSets(app.appEl.innerHTML, 2), 3);
  assert.equal(app.docs.get('days/' + date).exEdits[OHP_ORIG].sets, 3);
  assert.equal(app.docs.get('days/' + date).exEdits[OHP_ORIG].exactSets, true);

  // 4. Undo today-only AI swap -> zero conflict, restores exact raw snapshot, card stays at 3 sets (active 6-set deload)
  const swapEntry = app.docs.get('app/profile').adjustLog.at(-1);
  assert.equal(swapEntry.scope, 'today');
  assert.equal(vm.runInContext(`isTodayConflict(S.days[${JSON.stringify(date)}], S.profile.adjustLog.at(-1))`, app.ctx), false);
  await vm.runInContext(`undoAdjust(${JSON.stringify(swapEntry.id)})`, app.ctx);
  assert.deepEqual(app.docs.get('days/' + date).exEdits[OHP_ORIG], rawSuperseded);
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: SEATED_DB_OHP, presc: '3组 × 6–8次' });
});

test('Codex P1 #2: renaming a saved deload workout with 以后都改 preserves full-volume baseline sets while keeping historical snapshot at 2 sets', async () => {
  const date = '2026-12-01';
  const normalFuture = '2026-12-10';
  const app = createApp({
    today: date,
    profileOverrides: { deloadFrom: '2026-11-30', injuries: ['lowback'], stage: 'cut' },
    days: {
      [date]: { date, override: 'push', meals: [] },
      [normalFuture]: { date: normalFuture, override: 'push', meals: [] }
    }
  });

  // Finish deload workout at 2 sets (from 3-set base)
  vm.runInContext(`{
    const pl = planFor(${JSON.stringify(date)});
    const d = getDraft(${JSON.stringify(date)}, pl);
    d.exercises[2].sets[0] = { w: "14", r: "6" };
    d.exercises[2].sets[1] = { w: "14", r: "6" };
    persistDrafts();
  }`, app.ctx);
  await app.click('save-workout');
  assert.equal(app.docs.get('days/' + date).workout.deload, true);
  assert.equal(app.docs.get('days/' + date).workout.plan[2].sets, 2);

  // Reopen saved workout editor, rename via ed-pick without touching sets, save with 以后都改
  await app.click('ed-open', '2');
  await app.click('ed-pick', '地雷架单臂推举');
  assert.equal(app.liveInputs.get('#ed-sets').value, '2');
  await app.click('ed-scope', 'always');
  await app.click('ed-save');

  // Historical saved deload workout stays at 2 sets
  assert.equal(app.docs.get('days/' + date).workout.plan[2].name, '地雷架单臂推举');
  assert.equal(app.docs.get('days/' + date).workout.plan[2].sets, 2);
  assert.equal(app.docs.get('days/' + date).workout.exercises[2].sets.length, 2);
  // Long-term profile preserves full-volume 3-set baseline (NOT lowered to 2!)
  assert.equal(app.docs.get('app/profile').exEdits[OHP_ORIG].name, '地雷架单臂推举');
  assert.equal(app.docs.get('app/profile').exEdits[OHP_ORIG].sets, 3);
  const futureEx = vm.runInContext(`planFor(${JSON.stringify(normalFuture)}).ex[2]`, app.ctx);
  assert.equal(futureEx.name, '地雷架单臂推举');
  assert.equal(futureEx.sets, 3);

  // If user explicitly edits sets to 4 on the saved deload workout + 以后都改, both update to 4
  await app.click('ed-open', '2');
  app.input('#ed-sets', '4');
  await app.click('ed-scope', 'always');
  await app.click('ed-save');
  assert.equal(app.docs.get('days/' + date).workout.plan[2].sets, 4);
  assert.equal(app.docs.get('app/profile').exEdits[OHP_ORIG].sets, 4);
});

test('Codex P2 #3: ed-pick preserves DOM-typed lo/hi without input events, and chip-only swap on deload preserves 4-set long-term baseline', async () => {
  const date = '2026-12-01';
  const normalFuture = '2026-12-10';
  const app = createApp({
    today: date,
    profileOverrides: {
      deloadFrom: '2026-11-30',
      injuries: ['lowback'],
      exEdits: { [OHP_ORIG]: { name: SEATED_DB_OHP, sets: 4, lo: 4, hi: 6, inc: 2.5, rest: '3 分钟' } }
    },
    days: {
      [date]: { date, override: 'push', meals: [] },
      [normalFuture]: { date: normalFuture, override: 'push', meals: [] }
    }
  });

  // Deload halves 4-set baseline -> 2 sets displayed
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: SEATED_DB_OHP, presc: '2组 × 4–6次' });

  // 1. Mutate #ed-lo = "9" and #ed-hi = "13" directly in DOM without dispatching input/change, then click 地雷架单臂推举 chip
  await app.click('ed-open', '2');
  assert.equal(app.liveInputs.get('#ed-sets').value, '2');
  app.setDomValueWithoutEvent('#ed-lo', '9');
  app.setDomValueWithoutEvent('#ed-hi', '13');
  await app.click('ed-pick', '地雷架单臂推举');

  // Typed 9–13 rep range is preserved; sets stays 2 (deload of 4-set baseline) and setsTouched stays false
  assert.equal(app.liveInputs.get('#ed-lo').value, '9');
  assert.equal(app.liveInputs.get('#ed-hi').value, '13');
  assert.equal(app.liveInputs.get('#ed-sets').value, '2');
  assert.equal(vm.runInContext('S.ed.setsTouched', app.ctx), false);

  // Save with 以后都改 (pre-selected because longTerm=true) -> preserves 4-set baseline in p.exEdits, keeps 9–13, today stays 2 sets
  await app.click('ed-save');
  assert.equal(app.docs.get('app/profile').exEdits[OHP_ORIG].name, '地雷架单臂推举');
  assert.equal(app.docs.get('app/profile').exEdits[OHP_ORIG].sets, 4);
  assert.equal(app.docs.get('app/profile').exEdits[OHP_ORIG].lo, 9);
  assert.equal(app.docs.get('app/profile').exEdits[OHP_ORIG].hi, 13);
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: '地雷架单臂推举', presc: '2组 × 9–13次' });
  const futureEx = vm.runInContext(`planFor(${JSON.stringify(normalFuture)}).ex[2]`, app.ctx);
  assert.equal(futureEx.sets, 4);
  assert.equal(futureEx.lo, 9);
  assert.equal(futureEx.hi, 13);
});

test('Codex P2 #4: legacy day.exEdits without exactSets still halves on deload dates (including after Undo), while editor-saved exactSets renders exact count', async () => {
  const date = '2026-12-01';
  const legacyDayEdit = { name: SEATED_DB_OHP, sets: 3, lo: 8, hi: 12, inc: 1, rest: '1–2 分钟' };
  const app = createApp({
    today: date,
    profileOverrides: { deloadFrom: '2026-11-30', injuries: ['lowback'] },
    days: {
      [date]: {
        date,
        override: 'push',
        meals: [],
        exEdits: { [OHP_ORIG]: legacyDayEdit }
      }
    }
  });

  // Legacy day.exEdits (no exactSets:true) halves 3 -> 2 on a deload date
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: SEATED_DB_OHP, presc: '2组 × 8–12次' });
  assert.equal(countRenderedSets(app.appEl.innerHTML, 2), 2);

  // Adopt a today-only AI edit (4×8–12 -> exactSets:true -> renders 4), then Undo -> restores legacy entry -> halves back to 2!
  const fb = {
    id: 'fb_legacy_1',
    createdAt: '2026-12-01T08:00:00.000Z',
    ai: { summary: 'test', actions: [{ kind: 'edit', from: OHP_ORIG, to: '地雷架单臂推举', sets: 4, lo: 8, hi: 12, text: '改4组' }] }
  };
  app.docs.set('feedback/fb_legacy_1', fb);
  vm.runInContext(`S.feedback = [${JSON.stringify(fb)}];`, app.ctx);

  await vm.runInContext(
    `applyAction({ fid: "fb_legacy_1", idx: 0, scope: "today", dayDate: ${JSON.stringify(date)}, a: { kind: "edit", from: ${JSON.stringify(OHP_ORIG)}, to: "地雷架单臂推举", sets: 4, lo: 8, hi: 12, hasNums: true } })`,
    app.ctx
  );
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: '地雷架单臂推举', presc: '4组 × 8–12次' });

  const entryId = app.docs.get('app/profile').adjustLog.at(-1).id;
  await vm.runInContext(`undoAdjust(${JSON.stringify(entryId)})`, app.ctx);
  assert.deepEqual(app.docs.get('days/' + date).exEdits[OHP_ORIG], legacyDayEdit);
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: SEATED_DB_OHP, presc: '2组 × 8–12次' });

  // Saving sets = 3 in the inline editor stamps exactSets:true and renders 3 sets
  await app.click('ed-open', '2');
  app.input('#ed-sets', '3');
  await app.click('ed-save');
  assert.equal(app.docs.get('days/' + date).exEdits[OHP_ORIG].exactSets, true);
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: SEATED_DB_OHP, presc: '3组 × 8–12次' });
  assert.equal(countRenderedSets(app.appEl.innerHTML, 2), 3);
});

test('Codex Round 2 P1 (deload day): name-only 以后都改 after 只改今天 keeps 6-set long-term baseline and keeps 4-set day override scoped to today', async () => {
  const date = '2026-12-01';
  const normalFuture = '2026-12-10';
  const app = createApp({
    today: date,
    profileOverrides: {
      deloadFrom: '2026-11-30',
      injuries: ['lowback'],
      exEdits: { [OHP_ORIG]: { name: SEATED_DB_OHP, sets: 6, lo: 4, hi: 6, inc: 2.5, rest: '3 分钟' } }
    },
    days: {
      [date]: { date, override: 'push', meals: [] },
      [normalFuture]: { date: normalFuture, override: 'push', meals: [] }
    }
  });

  // Deload halves 6 -> 3 initially
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: SEATED_DB_OHP, presc: '3组 × 4–6次' });

  // 1. Save 4 sets with 只改今天
  await app.click('ed-open', '2');
  app.input('#ed-sets', '4');
  await app.click('ed-scope', 'once');
  await app.click('ed-save');
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: SEATED_DB_OHP, presc: '4组 × 4–6次' });
  assert.equal(app.docs.get('app/profile').exEdits[OHP_ORIG].sets, 6);

  // 2. Reopen editor (displays 4 sets), pick 地雷架单臂推举 chip, switch to 以后都改, save WITHOUT touching #ed-sets
  await app.click('ed-open', '2');
  assert.equal(app.liveInputs.get('#ed-sets').value, '4');
  await app.click('ed-pick', '地雷架单臂推举');
  assert.equal(app.liveInputs.get('#ed-sets').value, '4');
  await app.click('ed-scope', 'always');
  await app.click('ed-save');

  // Normal weeks STILL prescribe 6 sets of 地雷架单臂推举 (NOT overwritten with 4!)
  assert.equal(app.docs.get('app/profile').exEdits[OHP_ORIG].name, '地雷架单臂推举');
  assert.equal(app.docs.get('app/profile').exEdits[OHP_ORIG].sets, 6);
  const futureEx = vm.runInContext(`planFor(${JSON.stringify(normalFuture)}).ex[2]`, app.ctx);
  assert.equal(futureEx.name, '地雷架单臂推举');
  assert.equal(futureEx.sets, 6);

  // Today keeps its day-scoped 4 sets of 地雷架单臂推举
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: '地雷架单臂推举', presc: '4组 × 4–6次' });
  assert.equal(countRenderedSets(app.appEl.innerHTML, 2), 4);

  // Reloading preserves both today's 4 sets and normal future's 6 sets
  await app.reload(date);
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: '地雷架单臂推举', presc: '4组 × 4–6次' });
  assert.equal(vm.runInContext(`planFor(${JSON.stringify(normalFuture)}).ex[2].sets`, app.ctx), 6);

  // Reverting long-term edit in 我的 tab supersedes the fromLong companion cleanly -> today returns to deload default 2
  await app.click('del-exedit', OHP_ORIG);
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: SEATED_DB_OHP, presc: '2组 × 4–6次' });
});

test('Codex Round 2 P1 (normal day): name-only 以后都改 after 只改今天 preserves 6-set long-term baseline while keeping 4-set override on today', async () => {
  const date = '2026-12-01';
  const normalFuture = '2026-12-10';
  const app = createApp({
    today: date,
    profileOverrides: {
      injuries: ['lowback'],
      exEdits: { [OHP_ORIG]: { name: SEATED_DB_OHP, sets: 6, lo: 4, hi: 6, inc: 2.5, rest: '3 分钟' } }
    },
    days: {
      [date]: { date, override: 'push', meals: [] },
      [normalFuture]: { date: normalFuture, override: 'push', meals: [] }
    }
  });

  assert.equal(vm.runInContext(`isDeload(${JSON.stringify(date)})`, app.ctx), false);
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: SEATED_DB_OHP, presc: '6组 × 4–6次' });

  // Save 4 sets with 只改今天
  await app.click('ed-open', '2');
  app.input('#ed-sets', '4');
  await app.click('ed-scope', 'once');
  await app.click('ed-save');
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: SEATED_DB_OHP, presc: '4组 × 4–6次' });

  // Reopen editor (4 sets), pick 地雷架单臂推举, save 以后都改 without touching sets
  await app.click('ed-open', '2');
  await app.click('ed-pick', '地雷架单臂推举');
  await app.click('ed-scope', 'always');
  await app.click('ed-save');

  // Today keeps 4 sets; future weeks keep 6 sets
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: '地雷架单臂推举', presc: '4组 × 4–6次' });
  assert.equal(countRenderedSets(app.appEl.innerHTML, 2), 4);
  assert.equal(app.docs.get('app/profile').exEdits[OHP_ORIG].sets, 6);
  const futureEx = vm.runInContext(`planFor(${JSON.stringify(normalFuture)}).ex[2]`, app.ctx);
  assert.equal(futureEx.name, '地雷架单臂推举');
  assert.equal(futureEx.sets, 6);
});

test('Codex Round 2 P1 (PROGRAM slot vs chip catalog): ed-pick without touching sets preserves base PROGRAM slot sets on both deload and normal days', async () => {
  const date = '2026-12-01';
  const normalFuture = '2026-12-10';
  const app = createApp({
    today: date,
    profileOverrides: { deloadFrom: '2026-11-30', injuries: ['lowback'], exEdits: {} },
    days: {
      [date]: { date, override: 'push', meals: [] },
      [normalFuture]: { date: normalFuture, override: 'push', meals: [] }
    }
  });

  // Simulate a base PROGRAM slot whose full-volume sets (4) differs from a picked chip's catalog sets (3, e.g. from another slot/variation)
  vm.runInContext(`
    PROGRAM.push.ex[2].sets = 4;
    // Give 地雷架单臂推举 an explicit 3-set catalog meta via legs[2] (which stays sets:3) while push[2] is 4 sets
    PROGRAM.push.ex[2].subs.shoulder = { name: "地雷架单臂推举", sets: 3, lo: 4, hi: 6 };
    render();
  `, app.ctx);

  // Deload halves base 4 -> 2; verify exMeta("地雷架单臂推举").sets === 3 !== base 4
  assert.equal(vm.runInContext('exMeta("地雷架单臂推举").sets', app.ctx), 3);
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: SEATED_DB_OHP, presc: '2组 × 4–6次' });

  // Open editor, pick 地雷架单臂推举 (meta.sets=3), save 以后都改 WITHOUT touching #ed-sets
  await app.click('ed-open', '2');
  await app.click('ed-pick', '地雷架单臂推举');
  assert.equal(app.liveInputs.get('#ed-sets').value, '2');
  assert.equal(vm.runInContext('S.ed.setsTouched', app.ctx), false);
  await app.click('ed-scope', 'always');
  await app.click('ed-save');

  // Base PROGRAM slot's 4 sets is preserved in p.exEdits (NOT replaced with chip's catalog 3 sets!)
  assert.equal(app.docs.get('app/profile').exEdits[OHP_ORIG].name, '地雷架单臂推举');
  assert.equal(app.docs.get('app/profile').exEdits[OHP_ORIG].sets, 4);
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: '地雷架单臂推举', presc: '2组 × 4–6次' });
  assert.equal(vm.runInContext(`planFor(${JSON.stringify(normalFuture)}).ex[2].sets`, app.ctx), 4);

  // Same check on normal day with no p.exEdits: picking 3-set chip preserves 4-set PROGRAM slot
  vm.runInContext(`S.profile.exEdits = {}; S.profile.deloadFrom = null; S.days[${JSON.stringify(date)}].exEdits = {}; render();`, app.ctx);
  app.docs.set('app/profile', vm.runInContext('clone(S.profile)', app.ctx));
  app.docs.set('days/' + date, vm.runInContext(`clone(S.days[${JSON.stringify(date)}])`, app.ctx));
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: SEATED_DB_OHP, presc: '4组 × 4–6次' });

  await app.click('ed-open', '2');
  await app.click('ed-pick', '地雷架单臂推举');
  assert.equal(app.liveInputs.get('#ed-sets').value, '4');
  await app.click('ed-scope', 'always');
  await app.click('ed-save');
  assert.equal(app.docs.get('app/profile').exEdits[OHP_ORIG].sets, 4);
  assert.deepEqual(getPrescText(app.appEl.innerHTML, 2), { name: '地雷架单臂推举', presc: '4组 × 4–6次' });
});

function resolvePlaywright() {
  const candidates = ['playwright'];
  const home = os.homedir();
  for (const rel of [
    '.claude/skills/gstack/node_modules/playwright',
    '.agents/skills/gstack/node_modules/playwright'
  ]) {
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
      if (execPath && fs.existsSync(execPath)) {
        return { chromium: pw.chromium, executablePath: execPath };
      }
    } catch {}
  }
  return null;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function startTestServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ritual-ed-sets-test-'));
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    DATA_DIR: dir,
    PORT: String(port),
    HOST: '127.0.0.1',
    AUTH_BASE_URL: base,
    AUTH_SECRET: crypto.randomBytes(32).toString('hex'),
    COOKIE_SECURE: '0',
    TRUST_PROXY: '0',
    MAIL_MODE: 'file',
    OPENROUTER_API_KEY: ''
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

test('headless Chromium E2E: editing sets during deload week applies immediately (只改今天 & 以后都改) and persists across reload', async t => {
  const pw = resolvePlaywright();
  if (!pw) {
    t.skip('Playwright/Chromium not installed in this environment');
    return;
  }

  const srv = await startTestServer(t);
  const issued = spawnSync(process.execPath, ['scripts/auth-admin.js', 'invite', 'edsets@example.com'], {
    cwd: ROOT, env: srv.env, encoding: 'utf8', timeout: 5000
  });
  assert.equal(issued.status, 0, issued.stderr);
  const invite = JSON.parse(issued.stdout);
  const pwStr = 'edsets-strong-password-123';

  const browser = await pw.chromium.launch({
    executablePath: pw.executablePath,
    headless: true,
    args: ['--no-sandbox']
  });
  t.after(async () => { await browser.close(); });

  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-CN' });
  const page = await ctx.newPage();

  await page.goto(`${srv.base}/login.html?invite=${encodeURIComponent(invite.token)}&email=${encodeURIComponent(invite.email)}`);
  await page.locator('#n').fill('Editor Tester');
  await page.locator('#p').fill(pwStr);
  await page.locator('#c-terms').check();
  await page.locator('#c-sensitive').check();
  await page.locator('#go').click();
  await page.getByText('请查收验证邮件，验证后再登录。', { exact: true }).waitFor();

  const mail = fs.readdirSync(path.join(srv.dir, 'mail'))
    .map(f => JSON.parse(fs.readFileSync(path.join(srv.dir, 'mail', f), 'utf8')))
    .find(m => m.kind === 'verify');
  const u = new URL(mail.url);
  await page.goto(`${srv.base}${u.pathname}${u.search}`);
  await page.getByText('邮箱已验证，请登录。', { exact: true }).waitFor();

  await page.locator('#e').fill(invite.email);
  await page.locator('#p').fill(pwStr);
  await page.locator('#go').click();
  await page.locator('#setup').waitFor({ state: 'visible' });
  await page.locator('#f-age').fill('30');
  await page.locator('#f-height').fill('176');
  await page.locator('#f-weight').fill('74');
  await page.locator('#f-bf').fill('16');
  await page.locator('input[name="injuries"][value="lowback"]').check();
  await page.locator('button[type="submit"]').click();
  await page.locator('nav#tabs').waitFor({ state: 'visible' });

  // Activate deload week and force today to Push day
  await page.evaluate(async () => {
    const td = todayStr();
    await updateProfile(p => { p.deloadFrom = td; p.stage = 'cut'; });
    await updateDay(td, d => { d.override = 'push'; });
  });

  const exCard2 = page.locator('[aria-labelledby="ex-h-2"]');
  await exCard2.locator('#ex-h-2').waitFor({ state: 'visible' });
  assert.equal(await exCard2.locator('#ex-h-2').textContent(), SEATED_DB_OHP);
  assert.equal(await exCard2.locator('.presc').textContent(), '2组 × 4–6次');
  assert.equal(await exCard2.locator('input[data-set^="2."][data-set$=".w"]').count(), 2);

  // 1. Open editor, change 组数 -> 3, save 只改今天 -> immediately renders 3 × 4–6 and 3 set rows
  await exCard2.locator('button[data-act="ed-open"]').click();
  await page.locator('#ed-sets').fill('3');
  await page.locator('button[data-act="ed-save"]').click();

  await page.waitForFunction(() => document.querySelector('[aria-labelledby="ex-h-2"] .presc')?.textContent === '3组 × 4–6次');
  assert.equal(await exCard2.locator('input[data-set^="2."][data-set$=".w"]').count(), 3);

  // Reload and verify persistence
  await page.reload();
  await exCard2.locator('#ex-h-2').waitFor({ state: 'visible' });
  assert.equal(await exCard2.locator('.presc').textContent(), '3组 × 4–6次');
  assert.equal(await exCard2.locator('input[data-set^="2."][data-set$=".w"]').count(), 3);

  // 2. Open editor, change 组数 -> 4, pick 以后每次推都改 (always), save -> immediately renders 4 × 4–6 and 4 set rows
  await exCard2.locator('button[data-act="ed-open"]').click();
  await page.locator('#ed-sets').fill('4');
  await page.locator('button[data-act="ed-scope"][data-v="always"]').click();
  await page.locator('button[data-act="ed-save"]').click();

  await page.waitForFunction(() => document.querySelector('[aria-labelledby="ex-h-2"] .presc')?.textContent === '4组 × 4–6次');
  assert.equal(await exCard2.locator('input[data-set^="2."][data-set$=".w"]').count(), 4);

  // Reload and verify persistence
  await page.reload();
  await exCard2.locator('#ex-h-2').waitFor({ state: 'visible' });
  assert.equal(await exCard2.locator('.presc').textContent(), '4组 × 4–6次');
  assert.equal(await exCard2.locator('input[data-set^="2."][data-set$=".w"]').count(), 4);
});

test('searchable combobox catalog: full browsable list when unfiltered/empty, hip search (髋 & hip), custom exercise fallback, deduped user history, and en localization', async () => {
  const date = '2026-12-01';
  const app = createApp({
    today: date,
    profileOverrides: {
      swaps: { '二头弯举': '自创绳索弯举' },
      exEdits: {}
    },
    days: {
      [date]: { date, override: 'push', meals: [] },
      '2026-11-28': {
        date: '2026-11-28',
        meals: [],
        workout: {
          key: 'legs',
          done: true,
          exercises: [{ name: '单臂壶铃风车', sets: [{ w: '12', r: '10' }] }]
        }
      }
    }
  });

  // Open editor for slot 3 (侧平举)
  await app.click('ed-open', '3');
  const html = app.appEl.innerHTML;
  const inputTag = html.match(/<input\b[^>]*\bid="ed-name"[^>]*>/i)?.[0] || '';
  assert.ok(inputTag, '#ed-name input must render');
  assert.doesNotMatch(inputTag, /\blist=/i, '#ed-name must not use native <datalist>');
  assert.match(inputTag, /\brole="combobox"/);
  assert.match(inputTag, /\bautocomplete="off"/);
  assert.match(inputTag, /\bautocorrect="off"/);
  assert.match(inputTag, /\bautocapitalize="off"/);
  assert.match(inputTag, /\bspellcheck="false"/);
  assert.match(inputTag, /\benterkeyhint="done"/);
  assert.match(inputTag, /\baria-autocomplete="list"/);
  assert.match(inputTag, /\baria-controls="ed-listbox"/);
  assert.match(inputTag, /\bname="exercise-search"/);

  // 1. Unfiltered full catalog (initial pre-filled "侧平举" with ddFilter=false)
  const fullOpts = vm.runInContext('edDropdownOptions("侧平举", { name: "侧平举", ddFilter: false })', app.ctx);
  assert.ok(fullOpts.length >= 60, `expected rich browsable catalog (>=60), got ${fullOpts.length}`);
  assert.equal(fullOpts[0].value, '侧平举', 'current slot alts are prioritized first');
  assert.equal(fullOpts[0].isAlt, true);
  assert.equal(fullOpts[0].isSelected, true);
  assert.equal(new Set(fullOpts.map(o => o.value)).size, fullOpts.length, 'catalog options must be deduplicated');
  assert.ok(fullOpts.some(o => o.value === '坐姿髋外展'), 'catalog includes 坐姿髋外展');
  assert.ok(fullOpts.some(o => o.value === '坐姿髋内收'), 'catalog includes 坐姿髋内收');
  assert.ok(fullOpts.some(o => o.value === '自创绳索弯举' && o.isUserSaved), 'includes custom exercise from swaps');
  assert.ok(fullOpts.some(o => o.value === '单臂壶铃风车' && o.isUserSaved), 'includes custom exercise from past workouts');

  // 2. Empty input ("") with ddFilter=false also shows full browsable list
  const emptyOpts = vm.runInContext('edDropdownOptions("侧平举", { name: "", ddFilter: false })', app.ctx);
  assert.equal(emptyOpts.length, fullOpts.length);

  // 3. Searching "髋" surfaces direct 髋 machines first plus related hip/glute exercises + custom fallback
  const hipOpts = vm.runInContext('edDropdownOptions("侧平举", { name: "髋", ddFilter: true })', app.ctx);
  const hipValues = hipOpts.map(o => o.value);
  assert.ok(hipValues.includes('坐姿髋外展'), 'searching 髋 includes 坐姿髋外展');
  assert.ok(hipValues.includes('坐姿髋内收'), 'searching 髋 includes 坐姿髋内收');
  assert.ok(hipValues.includes('杠铃臀推'), 'searching 髋 includes 杠铃臀推 via hip keyword');
  assert.ok(hipValues.includes('臀桥'), 'searching 髋 includes 臀桥 via hip keyword');
  assert.ok(hipValues.indexOf('坐姿髋外展') < hipValues.indexOf('杠铃臀推'), 'direct 髋 name matches rank before keyword matches');
  assert.equal(hipOpts.at(-1).kind, 'custom', 'non-exact query offers custom exercise row at bottom');
  assert.equal(hipOpts.at(-1).label, '使用自定义动作：「髋」');

  // 4. Completely custom query shows single custom confirmation row
  const customOpts = vm.runInContext('edDropdownOptions("侧平举", { name: "单臂壶铃风车进阶版", ddFilter: true })', app.ctx);
  assert.equal(customOpts.length, 1);
  assert.equal(customOpts[0].kind, 'custom');
  assert.equal(customOpts[0].value, '单臂壶铃风车进阶版');
  assert.equal(customOpts[0].label, '使用自定义动作：「单臂壶铃风车进阶版」');

  // 5. English mode: zero CJK in built-in options, English search works
  const enApp = createApp({ lang: 'en', today: date, days: { [date]: { date, override: 'push', meals: [] } } });
  const enHip = vm.runInContext('edDropdownOptions("侧平举", { name: "hip", ddFilter: true })', enApp.ctx);
  assert.ok(enHip.some(o => o.label === 'Seated Hip Abduction'), 'EN search "hip" finds Seated Hip Abduction');
  assert.ok(enHip.some(o => o.label === 'Seated Hip Adduction'), 'EN search "hip" finds Seated Hip Adduction');
  assert.ok(enHip.some(o => o.label === 'Barbell Hip Thrust'), 'EN search "hip" finds Barbell Hip Thrust');
  const enCustom = vm.runInContext('edDropdownOptions("侧平举", { name: "Kettlebell Windmill", ddFilter: true })', enApp.ctx);
  assert.equal(enCustom.length, 1);
  assert.equal(enCustom[0].label, 'Use custom exercise: "Kettlebell Windmill"');
  const enFull = vm.runInContext('edDropdownOptions("侧平举", { name: "", ddFilter: false })', enApp.ctx);
  for (const o of enFull) {
    assert.doesNotMatch(o.label, /[\u3400-\u9fff]/, `EN built-in option must not leak CJK: ${o.label}`);
  }
});

test('headless Chromium E2E (390×844): custom searchable exercise dropdown works when empty, pre-filled, searching 髋, custom names, keyboard nav, outside click, and EN mode', async t => {
  const pw = resolvePlaywright();
  if (!pw) {
    t.skip('Playwright/Chromium not installed in this environment');
    return;
  }

  const srv = await startTestServer(t);
  const issued = spawnSync(process.execPath, ['scripts/auth-admin.js', 'invite', 'edcombo@example.com'], {
    cwd: ROOT, env: srv.env, encoding: 'utf8', timeout: 5000
  });
  assert.equal(issued.status, 0, issued.stderr);
  const invite = JSON.parse(issued.stdout);
  const pwStr = 'edcombo-strong-password-123';

  const browser = await pw.chromium.launch({
    executablePath: pw.executablePath,
    headless: true,
    args: ['--no-sandbox']
  });
  t.after(async () => { await browser.close(); });

  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-CN' });
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', e => pageErrors.push(e.message));

  await page.goto(`${srv.base}/login.html?invite=${encodeURIComponent(invite.token)}&email=${encodeURIComponent(invite.email)}`);
  await page.locator('#n').fill('Combo Tester');
  await page.locator('#p').fill(pwStr);
  await page.locator('#c-terms').check();
  await page.locator('#c-sensitive').check();
  await page.locator('#go').click();
  await page.getByText('请查收验证邮件，验证后再登录。', { exact: true }).waitFor();

  const mail = fs.readdirSync(path.join(srv.dir, 'mail'))
    .map(f => JSON.parse(fs.readFileSync(path.join(srv.dir, 'mail', f), 'utf8')))
    .find(m => m.kind === 'verify');
  const u = new URL(mail.url);
  await page.goto(`${srv.base}${u.pathname}${u.search}`);
  await page.getByText('邮箱已验证，请登录。', { exact: true }).waitFor();

  await page.locator('#e').fill(invite.email);
  await page.locator('#p').fill(pwStr);
  await page.locator('#go').click();
  await page.locator('#setup').waitFor({ state: 'visible' });
  await page.locator('#f-age').fill('30');
  await page.locator('#f-height').fill('176');
  await page.locator('#f-weight').fill('74');
  await page.locator('#f-bf').fill('16');
  await page.locator('button[type="submit"]').click();
  await page.locator('nav#tabs').waitFor({ state: 'visible' });

  await page.evaluate(async () => {
    const td = todayStr();
    await updateDay(td, d => { d.override = 'push'; });
  });

  // Slot 3 is 侧平举 (exact card from user screenshot!)
  const exCard3 = page.locator('[aria-labelledby="ex-h-3"]');
  await exCard3.locator('#ex-h-3').waitFor({ state: 'visible' });
  assert.equal(await exCard3.locator('#ex-h-3').textContent(), '侧平举');

  // Open 调整「侧平举」这一项 and scroll editor header cleanly into upper viewport for normal downward-open checks
  await exCard3.locator('button[data-act="ed-open"]').click();
  const inp = page.locator('#ed-name');
  const listbox = page.locator('#ed-listbox');
  await inp.waitFor({ state: 'visible' });
  await page.evaluate(() => {
    const h = document.getElementById('ed-heading');
    if (h) window.scrollBy(0, h.getBoundingClientRect().top - 80);
  });

  // Verify input attributes suppress iOS Contact AutoFill & native datalist
  const attrs = await inp.evaluate(el => ({
    list: el.getAttribute('list'),
    autocomplete: el.getAttribute('autocomplete'),
    autocorrect: el.getAttribute('autocorrect'),
    autocapitalize: el.getAttribute('autocapitalize'),
    spellcheck: el.getAttribute('spellcheck'),
    enterkeyhint: el.getAttribute('enterkeyhint'),
    role: el.getAttribute('role'),
    ariaExpanded: el.getAttribute('aria-expanded'),
    ariaControls: el.getAttribute('aria-controls'),
    ariaAutocomplete: el.getAttribute('aria-autocomplete'),
    name: el.getAttribute('name')
  }));
  assert.equal(attrs.list, null);
  assert.equal(attrs.autocomplete, 'off');
  assert.equal(attrs.autocorrect, 'off');
  assert.equal(attrs.autocapitalize, 'off');
  assert.equal(attrs.spellcheck, 'false');
  assert.equal(attrs.enterkeyhint, 'done');
  assert.equal(attrs.role, 'combobox');
  assert.equal(attrs.ariaExpanded, 'false');
  assert.equal(attrs.ariaControls, 'ed-listbox');
  assert.equal(attrs.ariaAutocomplete, 'list');
  assert.equal(attrs.name.includes('name'), false);

  // 1. Tapping/focusing #ed-name while pre-filled with "侧平举" opens full browsable dropdown unclipped in 390×844
  await inp.click();
  await listbox.waitFor({ state: 'visible' });
  assert.equal(await inp.getAttribute('aria-expanded'), 'true');
  const fullBox = await listbox.boundingBox();
  assert.ok(fullBox && fullBox.height >= 120, `dropdown should have visible height, got ${JSON.stringify(fullBox)}`);
  assert.ok(fullBox.x >= 0 && fullBox.x + fullBox.width <= 390, `dropdown must not clip horizontally in 390px viewport: ${JSON.stringify(fullBox)}`);
  const fullCount = await listbox.locator('[role="option"]').count();
  assert.ok(fullCount >= 60, `expected full catalog (>=60 options) on initial focus, got ${fullCount}`);
  assert.equal(await listbox.locator('[role="option"][aria-selected="true"]').first().locator('.ex-opt-name').textContent(), '侧平举');
  // Verify no ancestor clips overflow:hidden around #ed-listbox
  const clippingAncestor = await listbox.evaluate(el => {
    let p = el.parentElement;
    while (p && p !== document.body) {
      const ov = getComputedStyle(p).overflowY;
      if (ov === 'hidden' || ov === 'clip') return p.className || p.tagName;
      p = p.parentElement;
    }
    return null;
  });
  assert.equal(clippingAncestor, null, 'no ancestor should clip #ed-listbox with overflow:hidden');

  // 2. Tapping Clear (×) empties input AND keeps dropdown OPEN with full list
  await page.locator('#ed-clear').click();
  assert.equal(await inp.inputValue(), '');
  assert.equal(await listbox.isVisible(), true);
  assert.equal(await listbox.locator('[role="option"]').count(), fullCount);

  // 3. Outside click closes dropdown; focusing empty input re-opens full list
  await page.locator('#ed-heading').click();
  assert.equal(await listbox.isVisible(), false);
  assert.equal(await inp.getAttribute('aria-expanded'), 'false');
  await inp.focus();
  await listbox.waitFor({ state: 'visible' });
  assert.equal(await listbox.locator('[role="option"]').count(), fullCount);

  // 4. Typing "髋" filters live and surfaces 坐姿髋外展 / 坐姿髋内收
  await inp.fill('髋');
  await listbox.waitFor({ state: 'visible' });
  const hipTexts = await listbox.locator('[role="option"] .ex-opt-name').allTextContents();
  assert.ok(hipTexts.includes('坐姿髋外展'), `expected 坐姿髋外展 in ${JSON.stringify(hipTexts)}`);
  assert.ok(hipTexts.includes('坐姿髋内收'), `expected 坐姿髋内收 in ${JSON.stringify(hipTexts)}`);
  assert.ok(hipTexts.some(txt => txt.includes('使用自定义动作：「髋」')), 'custom fallback row present');

  // 5. Clearing back to empty via fill('') keeps dropdown OPEN showing full list
  await inp.fill('');
  assert.equal(await listbox.isVisible(), true);
  assert.equal(await listbox.locator('[role="option"]').count(), fullCount);

  // 6. Search "髋", click 坐姿髋外展 -> populates input, closes dropdown, save 只换今天
  await inp.fill('髋');
  await listbox.locator('[role="option"][data-ed-val="坐姿髋外展"]').click();
  assert.equal(await inp.inputValue(), '坐姿髋外展');
  assert.equal(await listbox.isVisible(), false);
  await page.locator('button[data-act="ed-save"]').click();
  await page.waitForFunction(() => document.querySelector('#ex-h-3')?.textContent === '坐姿髋外展');

  // 7. Re-open, type "髋", select 坐姿髋内收 with keyboard (ArrowDown + Enter), save 以后每次推日都换 (always) & verify reload
  await exCard3.locator('button[data-act="ed-open"]').click();
  await page.locator('#ed-name').fill('髋');
  await listbox.waitFor({ state: 'visible' });
  await page.locator('#ed-name').press('ArrowDown');
  const firstActiveId = await page.locator('#ed-name').getAttribute('aria-activedescendant');
  assert.equal(firstActiveId, 'ed-opt-0');
  await page.locator('#ed-name').press('ArrowDown');
  assert.equal(await page.locator('#ed-name').getAttribute('aria-activedescendant'), 'ed-opt-1');
  await page.locator('#ed-name').press('ArrowUp');
  assert.equal(await page.locator('#ed-name').getAttribute('aria-activedescendant'), 'ed-opt-0');
  // Move to 坐姿髋内收 (index 1) and press Enter
  await page.locator('#ed-name').press('ArrowDown');
  await page.locator('#ed-name').press('Enter');
  assert.equal(await page.locator('#ed-name').inputValue(), '坐姿髋内收');
  assert.equal(await listbox.isVisible(), false);
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'ed-name');
  await page.locator('button[data-act="ed-scope"][data-v="always"]').click();
  await page.locator('button[data-act="ed-save"]').click();
  await page.waitForFunction(() => document.querySelector('#ex-h-3')?.textContent === '坐姿髋内收');

  await page.reload();
  await exCard3.locator('#ex-h-3').waitFor({ state: 'visible' });
  assert.equal(await exCard3.locator('#ex-h-3').textContent(), '坐姿髋内收');

  // 8. Custom exercise name ("单臂壶铃风车"): shows custom confirmation row, saves cleanly, appears in future dropdown
  await exCard3.locator('button[data-act="ed-open"]').click();
  await page.locator('#ed-name').fill('单臂壶铃风车');
  await listbox.waitFor({ state: 'visible' });
  const customRow = listbox.locator('[role="option"][data-ed-kind="custom"]');
  await customRow.waitFor({ state: 'visible' });
  assert.match(await customRow.textContent(), /使用自定义动作：「单臂壶铃风车」/);
  await customRow.click();
  assert.equal(await page.locator('#ed-name').inputValue(), '单臂壶铃风车');
  assert.equal(await listbox.isVisible(), false);
  await page.locator('button[data-act="ed-save"]').click();
  await page.waitForFunction(() => document.querySelector('#ex-h-3')?.textContent === '单臂壶铃风车');

  // 9. Toggle chevron + Escape closes dropdown first, second Escape closes editor
  await exCard3.locator('button[data-act="ed-open"]').click();
  await page.locator('#ed-toggle').click();
  await listbox.waitFor({ state: 'visible' });
  assert.ok(await listbox.locator('[role="option"][data-ed-val="单臂壶铃风车"]').count() === 1, 'saved custom exercise appears in dropdown');
  await page.keyboard.press('Escape');
  assert.equal(await listbox.isVisible(), false, 'first Escape closes dropdown');
  assert.equal(await page.locator('#ed-name').isVisible(), true, 'editor remains open after first Escape');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#ed-name').count(), 0, 'second Escape closes editor');

  // 10. English localization check
  await page.evaluate(async () => { await setLang('en', { persistProfile: false }); });
  await exCard3.locator('button[data-act="ed-open"]').click();
  assert.equal(await page.locator('#ed-toggle').getAttribute('aria-label'), 'Toggle exercise list');
  assert.equal(await page.locator('#ed-clear').getAttribute('aria-label'), 'Clear exercise name');
  await page.locator('#ed-name').fill('hip');
  await listbox.waitFor({ state: 'visible' });
  const enListText = await listbox.textContent();
  assert.match(enListText, /Seated Hip Abduction/);
  assert.match(enListText, /Seated Hip Adduction/);
  assert.doesNotMatch(enListText, /[\u3400-\u9fff]/, `EN dropdown should not leak CJK: ${enListText}`);
  await listbox.locator('[role="option"][data-ed-val="坐姿髋外展"]').click();
  assert.equal(await page.locator('#ed-name').inputValue(), 'Seated Hip Abduction');
  await page.locator('button[data-act="ed-save"]').click();
  await page.waitForFunction(() => document.querySelector('#ex-h-3')?.textContent === 'Seated Hip Abduction');

  // 11. Codex P1 regression: at 390×844 with #ed-name positioned right above fixed bottom nav (y ≈ 730-750), popup flips ABOVE #ed-name and >= 3 options hit .ex-combo-opt (never nav)
  await page.evaluate(async () => { await setLang('zh', { persistProfile: false }); });
  await exCard3.locator('button[data-act="ed-open"]').click();
  await page.locator('#ed-name').waitFor({ state: 'visible' });
  const positioned = await page.evaluate(() => {
    const combo = document.getElementById('ed-combo');
    const nav = document.getElementById('tabs');
    const navRect = nav.getBoundingClientRect();
    const curRect = combo.getBoundingClientRect();
    // Scroll so combo bottom sits near y ≈ 740 (just above fixed bottom nav at ~782)
    const targetBottom = Math.min(744, navRect.top - 36);
    const delta = curRect.bottom - targetBottom;
    window.scrollBy(0, delta);
    const afterRect = combo.getBoundingClientRect();
    return { comboTop: afterRect.top, comboBottom: afterRect.bottom, navTop: navRect.top };
  });
  assert.ok(positioned.comboBottom >= 710 && positioned.comboBottom < positioned.navTop, `expected #ed-name near bottom nav, got ${JSON.stringify(positioned)}`);
  await page.locator('#ed-name').click();
  await listbox.waitFor({ state: 'visible' });
  const flipCheck = await page.evaluate(() => {
    const combo = document.getElementById('ed-combo');
    const list = document.getElementById('ed-listbox');
    const nav = document.getElementById('tabs');
    const comboRect = combo.getBoundingClientRect();
    const listRect = list.getBoundingClientRect();
    const navRect = nav.getBoundingClientRect();
    const opts = [...list.querySelectorAll('.ex-combo-opt')];
    const hitOpts = [];
    for (const opt of opts) {
      const r = opt.getBoundingClientRect();
      if (r.top >= listRect.top + 1 && r.bottom <= listRect.bottom - 1 && r.height > 0) {
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        hitOpts.push({
          val: opt.dataset.edVal,
          hitIsOpt: !!hit?.closest('.ex-combo-opt'),
          hitIsNav: !!hit?.closest('nav#tabs')
        });
      }
    }
    return {
      isFlipped: combo.classList.contains('is-flipped'),
      comboTop: comboRect.top,
      listTop: listRect.top,
      listBottom: listRect.bottom,
      navTop: navRect.top,
      hitOpts
    };
  });
  assert.equal(flipCheck.isFlipped, true, `dropdown must flip above #ed-name near bottom nav: ${JSON.stringify(flipCheck)}`);
  assert.ok(flipCheck.listBottom <= flipCheck.comboTop, `flipped listbox bottom (${flipCheck.listBottom}) must be <= combo top (${flipCheck.comboTop})`);
  assert.ok(flipCheck.listBottom <= flipCheck.navTop, `flipped listbox bottom (${flipCheck.listBottom}) must stay above bottom nav (${flipCheck.navTop})`);
  assert.ok(flipCheck.listTop >= 0, `flipped listbox top (${flipCheck.listTop}) must stay on screen`);
  assert.ok(flipCheck.hitOpts.length >= 3, `at least 3 visible options must be clickable, got ${JSON.stringify(flipCheck.hitOpts)}`);
  for (const h of flipCheck.hitOpts) {
    assert.equal(h.hitIsOpt, true, `option ${h.val} center must hit .ex-combo-opt, not occluded`);
    assert.equal(h.hitIsNav, false, `option ${h.val} center must never hit bottom nav`);
  }

  // 12. Codex P2 regression: Escape during IME composition (isComposing=true, keyCode=229, compositionstart) must NOT close open dropdown or editor
  const imeResults = await page.evaluate(() => {
    const inp = document.getElementById('ed-name');
    const list = document.getElementById('ed-listbox');
    inp.focus();

    const dispatchEsc = (opts = {}) => {
      const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: !!opts.isComposing });
      if (opts.keyCode != null) Object.defineProperty(ev, 'keyCode', { value: opts.keyCode });
      inp.dispatchEvent(ev);
      return ev.defaultPrevented;
    };

    // Open dropdown: composing Escape (isComposing=true)
    const prev1 = dispatchEsc({ isComposing: true });
    const openAfterIsComposing = !list.hidden && !!S.ed;

    // Open dropdown: composing Escape (keyCode=229)
    const prev2 = dispatchEsc({ keyCode: 229 });
    const openAfterKeyCode229 = !list.hidden && !!S.ed;

    // Open dropdown: compositionstart -> Escape -> compositionend
    inp.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    const prev3 = dispatchEsc({});
    const openDuringComp = !list.hidden && !!S.ed;
    inp.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));

    // Non-composing Escape #1 closes dropdown, keeps editor open
    const prev4 = dispatchEsc({});
    const closedListKeptEditor = list.hidden && !!S.ed && !!document.getElementById('ed-name');

    // Closed dropdown: composing Escape (isComposing=true & keyCode=229) must NOT close editor
    const prev5 = dispatchEsc({ isComposing: true });
    const editorKeptIsComposing = !!S.ed && !!document.getElementById('ed-name');
    const prev6 = dispatchEsc({ keyCode: 229 });
    const editorKeptKeyCode229 = !!S.ed && !!document.getElementById('ed-name');

    // Non-composing Escape #2 closes editor
    const prev7 = dispatchEsc({});
    const editorClosed = !S.ed && !document.getElementById('ed-name');

    return {
      prev1, openAfterIsComposing,
      prev2, openAfterKeyCode229,
      prev3, openDuringComp,
      prev4, closedListKeptEditor,
      prev5, editorKeptIsComposing,
      prev6, editorKeptKeyCode229,
      prev7, editorClosed
    };
  });
  assert.equal(imeResults.prev1, false);
  assert.equal(imeResults.openAfterIsComposing, true);
  assert.equal(imeResults.prev2, false);
  assert.equal(imeResults.openAfterKeyCode229, true);
  assert.equal(imeResults.prev3, false);
  assert.equal(imeResults.openDuringComp, true);
  assert.equal(imeResults.prev4, true);
  assert.equal(imeResults.closedListKeptEditor, true);
  assert.equal(imeResults.prev5, false);
  assert.equal(imeResults.editorKeptIsComposing, true);
  assert.equal(imeResults.prev6, false);
  assert.equal(imeResults.editorKeptKeyCode229, true);
  assert.equal(imeResults.prev7, true);
  assert.equal(imeResults.editorClosed, true);

  // 13. Codex Round 2 P1 regression: post-open viewport shrink (390×844 -> 390×275), tight manual scroll (<110px both sides), and simulated visualViewport offset (offsetTop=120, height=210)
  await exCard3.locator('button[data-act="ed-open"]').click();
  await page.locator('#ed-name').waitFor({ state: 'visible' });
  await page.evaluate(() => {
    const combo = document.getElementById('ed-combo');
    window.scrollBy(0, combo.getBoundingClientRect().top - 87);
  });
  await page.locator('#ed-name').click();
  await listbox.waitFor({ state: 'visible' });

  // (a) Resize viewport from 390×844 to 390×275 while popup is open -> resize repositions cleanly with >= 2 visible options hitting .ex-combo-opt and popupRect strictly above nav & >= vvTop
  await page.setViewportSize({ width: 390, height: 275 });
  await page.waitForTimeout(80);
  const shrunkCheck = await page.evaluate(() => {
    const list = document.getElementById('ed-listbox');
    const nav = document.getElementById('tabs');
    const listRect = list.getBoundingClientRect();
    const navRect = nav.getBoundingClientRect();
    const hitOpts = [];
    for (const opt of list.querySelectorAll('.ex-combo-opt')) {
      const r = opt.getBoundingClientRect();
      const visTop = Math.max(r.top, listRect.top + 1);
      const visBottom = Math.min(r.bottom, listRect.bottom - 1);
      if (visBottom - visTop >= 20) {
        const cx = r.left + r.width / 2;
        const cy = (visTop + visBottom) / 2;
        const hit = document.elementFromPoint(cx, cy);
        hitOpts.push({
          val: opt.dataset.edVal,
          hitIsOpt: !!hit?.closest('.ex-combo-opt'),
          hitIsNav: !!hit?.closest('nav#tabs')
        });
      }
    }
    return {
      listTop: listRect.top,
      listBottom: listRect.bottom,
      navTop: navRect.top,
      hitOpts
    };
  });
  assert.ok(shrunkCheck.listTop >= 0, `390×275 resized popup top (${shrunkCheck.listTop}) must be >= 0`);
  assert.ok(shrunkCheck.listBottom <= shrunkCheck.navTop, `390×275 resized popup bottom (${shrunkCheck.listBottom}) must be <= navTop (${shrunkCheck.navTop})`);
  assert.ok(shrunkCheck.hitOpts.length >= 2, `390×275 resized popup must keep >= 2 hit-testable options, got ${JSON.stringify(shrunkCheck)}`);
  for (const h of shrunkCheck.hitOpts) {
    assert.equal(h.hitIsOpt, true, `option ${h.val} must hit .ex-combo-opt`);
    assert.equal(h.hitIsNav, false, `option ${h.val} must not hit nav`);
  }

  // (b) Manual passive scroll putting #ed-name at y ≈ 87..133 on 390×275 (both sides < 110px) -> hard clamp strictly prevents nav/top overlap
  const tightManual = await page.evaluate(() => {
    const combo = document.getElementById('ed-combo');
    window.scrollBy(0, combo.getBoundingClientRect().top - 87);
    positionExComboList({ allowScroll: false });
    const listRect = document.getElementById('ed-listbox').getBoundingClientRect();
    const navRect = document.getElementById('tabs').getBoundingClientRect();
    return { listTop: listRect.top, listBottom: listRect.bottom, listHeight: listRect.height, navTop: navRect.top };
  });
  assert.ok(tightManual.listTop >= 0, `tight manual scroll popup top (${tightManual.listTop}) must stay >= 0`);
  assert.ok(tightManual.listBottom <= tightManual.navTop, `tight manual scroll popup bottom (${tightManual.listBottom}) must stay <= navTop (${tightManual.navTop})`);
  assert.ok(tightManual.listHeight < 110, `hard clamp must NOT force 110px floor when available space < 110px, got ${tightManual.listHeight}`);

  // (c) Simulated visualViewport (offsetTop=120, height=210 -> vvTop=120..330) with flipped popup having < 110px space above -> never clips above vvTop=120!
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(50);
  const vvCheck = await page.evaluate(() => {
    const combo = document.getElementById('ed-combo');
    // Position combo at y ≈ 215..261 inside vv 120..330 so spaceBelow (~63) < spaceAbove (~85) < 110 -> flips upward!
    window.scrollBy(0, combo.getBoundingClientRect().top - 215);
    const origVV = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      get: () => ({ offsetTop: 120, height: 210, width: 390, addEventListener() {}, removeEventListener() {} })
    });
    try {
      positionExComboList({ allowScroll: false });
      const listRect = document.getElementById('ed-listbox').getBoundingClientRect();
      return {
        isFlipped: combo.classList.contains('is-flipped'),
        listTop: listRect.top,
        listBottom: listRect.bottom,
        listHeight: listRect.height
      };
    } finally {
      if (origVV) Object.defineProperty(window, 'visualViewport', origVV);
      else delete window.visualViewport;
    }
  });
  assert.equal(vvCheck.isFlipped, true, `expected upward flip inside simulated visualViewport: ${JSON.stringify(vvCheck)}`);
  assert.ok(vvCheck.listTop >= 120, `flipped popup top (${vvCheck.listTop}) must stay >= visualViewport.offsetTop (120)`);
  assert.ok(vvCheck.listBottom <= 330, `flipped popup bottom (${vvCheck.listBottom}) must stay <= visualViewport bottom (330)`);

  // 14. Codex Round 2 P2 regression: compositionstart -> render() detaches old input -> compositionend on detached old input -> ordinary Escape on new #ed-name still closes popup cleanly!
  const midComp = await page.evaluate(() => {
    const oldInp = document.getElementById('ed-name');
    oldInp.focus();
    oldInp.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    const setToOld = S.exComboComposingEl === oldInp;
    render();
    const newInp = document.getElementById('ed-name');
    const oldDetached = !oldInp.isConnected && newInp && newInp !== oldInp;
    // Detached node's compositionend does not bubble to document
    oldInp.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    newInp.focus();
    const openBeforeEsc = !document.getElementById('ed-listbox').hidden;
    const escEv = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: false });
    newInp.dispatchEvent(escEv);
    const closedAfterEsc = document.getElementById('ed-listbox').hidden && !!S.ed;
    const clearedRef = S.exComboComposingEl === null;
    // Second Escape closes editor cleanly
    newInp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: false }));
    const editorClosed = !S.ed;
    return { setToOld, oldDetached, openBeforeEsc, escPrevented: escEv.defaultPrevented, closedAfterEsc, clearedRef, editorClosed };
  });
  assert.equal(midComp.setToOld, true);
  assert.equal(midComp.oldDetached, true);
  assert.equal(midComp.openBeforeEsc, true);
  assert.equal(midComp.escPrevented, true);
  assert.equal(midComp.closedAfterEsc, true);
  assert.equal(midComp.clearedRef, true);
  assert.equal(midComp.editorClosed, true);

  // 15. Codex Round 3 P2 regression: cramped popup suppresses aria-expanded, AT listbox, aria-activedescendant, and keyboard selection (390×844 -> 390×275 -> 390×150 and simulated 140px visualViewport)
  await exCard3.locator('button[data-act="ed-open"]').click();
  await page.locator('button[data-act="ed-reset"]').click();
  await page.waitForFunction(() => document.querySelector('#ex-h-3')?.textContent === '侧平举');
  await exCard3.locator('button[data-act="ed-open"]').click();
  await page.locator('#ed-name').waitFor({ state: 'visible' });
  await page.evaluate(() => {
    const combo = document.getElementById('ed-combo');
    window.scrollBy(0, combo.getBoundingClientRect().top - 90);
  });
  await page.locator('#ed-name').click();
  await listbox.waitFor({ state: 'visible' });
  assert.equal(await page.locator('#ed-name').inputValue(), '侧平举');

  await page.setViewportSize({ width: 390, height: 275 });
  await page.waitForTimeout(80);
  await page.setViewportSize({ width: 390, height: 150 });
  await page.waitForTimeout(80);

  const crampedState = await page.evaluate(() => {
    const inp = document.getElementById('ed-name');
    const list = document.getElementById('ed-listbox');
    return {
      expanded: inp.getAttribute('aria-expanded'),
      activeDesc: inp.getAttribute('aria-activedescendant'),
      listCramped: list.classList.contains('is-cramped'),
      listAriaHidden: list.getAttribute('aria-hidden'),
      listDisplay: getComputedStyle(list).display,
      ddActive: S.ed?.ddActive
    };
  });
  assert.equal(crampedState.expanded, 'false', `cramped input must report aria-expanded="false": ${JSON.stringify(crampedState)}`);
  assert.equal(crampedState.activeDesc, null);
  assert.equal(crampedState.listCramped, true);
  assert.equal(crampedState.listAriaHidden, 'true');
  assert.equal(crampedState.listDisplay, 'none');
  assert.equal(crampedState.ddActive, -1);

  // Two real ArrowDown presses + Enter while cramped must NOT select invisible option
  await page.locator('#ed-name').press('ArrowDown');
  await page.locator('#ed-name').press('ArrowDown');
  assert.equal(await page.locator('#ed-name').getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('#ed-name').getAttribute('aria-activedescendant'), null);
  await page.locator('#ed-name').press('Enter');
  assert.equal(await page.locator('#ed-name').inputValue(), '侧平举', 'Enter while cramped must not pick invisible option');
  assert.equal(await page.locator('#ed-name').getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('#ed-name').getAttribute('aria-activedescendant'), null);

  // Resize back to 390×844 while open -> recovers aria-expanded="true" and ArrowDown×2 + Enter selects 弹力带侧平举
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(80);
  assert.equal(await page.locator('#ed-name').getAttribute('aria-expanded'), 'true');
  assert.equal(await listbox.isVisible(), true);
  await page.locator('#ed-name').press('ArrowDown');
  await page.locator('#ed-name').press('ArrowDown');
  assert.equal(await page.locator('#ed-name').getAttribute('aria-activedescendant'), 'ed-opt-1');
  await page.locator('#ed-name').press('Enter');
  assert.equal(await page.locator('#ed-name').inputValue(), '弹力带侧平举');
  assert.equal(await listbox.isVisible(), false);

  // Simulated reduced visualViewport (140px tall cramped before scroll, plus 90px tall permanently cramped)
  await page.locator('#ed-name').click();
  await listbox.waitFor({ state: 'visible' });
  const simVV = await page.evaluate(() => {
    const combo = document.getElementById('ed-combo');
    const inp = document.getElementById('ed-name');
    const list = document.getElementById('ed-listbox');
    const origVV = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    let simHeight = 140;
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      get: () => ({ offsetTop: 0, height: simHeight, width: 390, addEventListener() {}, removeEventListener() {} })
    });
    try {
      // (a) 140px-tall visualViewport with #ed-combo centered at y=48..94 -> both sides < 48px -> cramped; Enter does not select
      window.scrollBy(0, combo.getBoundingClientRect().top - 48);
      positionExComboList({ allowScroll: false });
      const beforeVal = inp.value;
      const crampedAt140 = list.classList.contains('is-cramped');
      const expandedAt140 = inp.getAttribute('aria-expanded');
      const hiddenAt140 = list.getAttribute('aria-hidden');
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      const valAfterEnterCramped140 = inp.value;

      // (b) 90px-tall visualViewport (even scrolling to y=10 leaves < 48px) -> ArrowDown×2 + Enter keeps cramped & selects nothing
      simHeight = 90;
      positionExComboList({ allowScroll: true });
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
      const activeAt90 = inp.getAttribute('aria-activedescendant');
      const expandedAt90 = inp.getAttribute('aria-expanded');
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      const valAfter90 = inp.value;

      // (c) Back to 140px-tall visualViewport at y=48..94 -> ArrowDown repositions (scrolls to y=10) to reveal list, then moves active row
      simHeight = 140;
      window.scrollBy(0, combo.getBoundingClientRect().top - 48);
      positionExComboList({ allowScroll: false });
      const crampedBeforeReveal = list.classList.contains('is-cramped');
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
      const expandedAfterReveal = inp.getAttribute('aria-expanded');
      const activeAfterReveal = inp.getAttribute('aria-activedescendant');
      return {
        beforeVal, crampedAt140, expandedAt140, hiddenAt140, valAfterEnterCramped140,
        activeAt90, expandedAt90, valAfter90,
        crampedBeforeReveal, expandedAfterReveal, activeAfterReveal
      };
    } finally {
      if (origVV) Object.defineProperty(window, 'visualViewport', origVV);
      else delete window.visualViewport;
    }
  });
  assert.equal(simVV.crampedAt140, true);
  assert.equal(simVV.expandedAt140, 'false');
  assert.equal(simVV.hiddenAt140, 'true');
  assert.equal(simVV.valAfterEnterCramped140, simVV.beforeVal);
  assert.equal(simVV.expandedAt90, 'false');
  assert.equal(simVV.activeAt90, null);
  assert.equal(simVV.valAfter90, simVV.beforeVal);
  assert.equal(simVV.crampedBeforeReveal, true);
  assert.equal(simVV.expandedAfterReveal, 'true');
  assert.equal(simVV.activeAfterReveal, 'ed-opt-0');

  assert.deepEqual(pageErrors, [], `unexpected page errors: ${JSON.stringify(pageErrors)}`);
});

test('Codex P2 regression: prototype property names ("constructor", "toString", "__proto__", "hasOwnProperty", "valueOf") in custom exercise history never crash filtering or card rendering', async () => {
  const date = '2026-12-01';
  const app = createApp({
    today: date,
    profileOverrides: {
      swaps: { '二头弯举': 'toString' },
      exEdits: {}
    },
    days: {
      [date]: { date, override: 'push', meals: [] },
      '2026-11-28': {
        date: '2026-11-28',
        meals: [],
        workout: {
          key: 'legs',
          done: true,
          exercises: [
            { name: 'constructor', sets: [{ w: '20', r: '10' }] },
            { name: '__proto__', sets: [{ w: '10', r: '10' }] },
            { name: 'hasOwnProperty', sets: [{ w: '10', r: '10' }] },
            { name: 'valueOf', sets: [{ w: '10', r: '10' }] }
          ]
        }
      }
    }
  });

  // 1. Empty open succeeds without throwing and contains saved prototype-named exercises
  const emptyOpts = vm.runInContext('edDropdownOptions("侧平举", { name: "", ddFilter: false })', app.ctx);
  const emptyVals = emptyOpts.map(o => o.value);
  assert.ok(emptyVals.includes('constructor'));
  assert.ok(emptyVals.includes('toString'));
  assert.ok(emptyVals.includes('hasOwnProperty'));
  assert.ok(emptyVals.includes('valueOf'));

  // 2. Searching "髋" succeeds without throwing TypeError
  const hipOpts = vm.runInContext('edDropdownOptions("侧平举", { name: "髋", ddFilter: true })', app.ctx);
  assert.ok(hipOpts.some(o => o.value === '坐姿髋外展'));

  // 3. Searching "con" succeeds without throwing and includes "constructor"
  const conOpts = vm.runInContext('edDropdownOptions("侧平举", { name: "con", ddFilter: true })', app.ctx);
  assert.ok(conOpts.some(o => o.kind === 'catalog' && o.value === 'constructor'), 'searching "con" must include saved custom exercise "constructor"');

  // 4. Saving "constructor" as today's exercise renders howTo("constructor") cleanly without crashing
  await app.click('ed-open', '3');
  app.input('#ed-name', 'constructor');
  await app.click('ed-save');
  assert.equal(getPrescText(app.appEl.innerHTML, 3)?.name, 'constructor');
});
