'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf8');
const fullScript = source.match(/<script>([\s\S]*?)<\/script>/)[1];
const pageScript = fullScript.split('/* ============ 启动 ============ */')[0];

function extractFunction(src, signature) {
  const start = src.indexOf(signature);
  assert.notEqual(start, -1, `missing ${signature}`);
  let depth = 0, opened = false;
  for (let i = start; i < src.length; i++) {
    if (src[i] === '{') { depth++; opened = true; }
    else if (src[i] === '}') {
      depth--;
      if (opened && depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`unclosed ${signature}`);
}

function makeStorage(initial = {}, events = null) {
  const map = new Map(Object.entries(initial));
  const storage = {
    get length() { return map.size; },
    key(i) { return Array.from(map.keys())[i] ?? null; },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) {
      if (events) events.push(`remove:${k}`);
      map.delete(k);
    }
  };
  return new Proxy(storage, {
    ownKeys() { return Array.from(map.keys()); },
    getOwnPropertyDescriptor(_, prop) {
      if (map.has(prop)) return {enumerable: true, configurable: true, value: map.get(prop)};
      return undefined;
    }
  });
}

function createPage({storage = {}, confirmImpl, logoutImpl, deleteAccountImpl, storeImpl, elements = {}} = {}) {
  const events = [];
  const localStorage = makeStorage(storage, events);
  const listeners = {};
  const location = {
    href: '/',
    replaced: null,
    replace(url) { location.replaced = url; location.href = url; }
  };
  const prompts = [];
  const window = {
    location,
    scrollTo() {},
    ritual: {
      hosted: true,
      logout: logoutImpl || (async () => { events.push('signout'); }),
      deleteAccount: deleteAccountImpl || (async pw => { events.push(`delete:${pw}`); })
    }
  };
  const toastEl = {innerHTML: '', hidden: true, textContent: ''};
  const ctx = vm.createContext({
    window,
    location,
    document: {
      addEventListener(type, fn) { listeners[type] = fn; },
      querySelector(sel) { return elements[sel] || toastEl; },
      getElementById(id) { return elements['#' + id] || null; }
    },
    localStorage,
    confirm: confirmImpl === undefined ? undefined : (msg => { prompts.push(msg); return confirmImpl(msg); }),
    console,
    URL,
    Date,
    setTimeout,
    clearTimeout
  });
  vm.runInContext(pageScript, ctx);
  vm.runInContext(`
    storageUser = "u1";
    S.uid = "u1";
    S.cloud = true;
    S.profile = {sex:"m",age:28,height:175,weight:72.5,trainDays:[1,3,5],slot:"pm",stage:"maintain",exp:"new",equipment:"gym",startDate:"2026-11-01",injuries:[],supps:[]};
    S.drafts = lsGet("bj-drafts", {});
  `, ctx);
  if (storeImpl) ctx.SStore = storeImpl;
  vm.runInContext('S.store = typeof SStore !== "undefined" ? SStore : null;', ctx);
  const clickAct = act => {
    const btn = {dataset: {act}, disabled: false, closest(sel) { return sel === '[data-act]' ? btn : null; }};
    return listeners.click({target: btn}).then(() => btn);
  };
  return {ctx, localStorage, location, events, prompts, listeners, clickLogout: () => clickAct('logout'), clickAct};
}

test('syncDraft and rescueDrafts persist per-session cloud drafts cleanly', () => {
  const syncSrc = extractFunction(fullScript, 'function syncDraft(');
  const rescueSrc = extractFunction(fullScript, 'function rescueDrafts(');
  assert.match(syncSrc, /syncDraft\.timers/);
  assert.match(syncSrc, /setSessionDraft\(x, key, \{\.\.\.clone\(syncedCopy\), key, updatedAt:nowIso\}\)/);
  assert.match(syncSrc, /recordSyncedDraft\(date, key, syncedCopy\)/);
  assert.match(rescueSrc, /getSessionDraft\(x, sk\)/);
  assert.match(rescueSrc, /setSessionDraft\(x, sk,/);
});

test('normal logout with blank drafts clears only current user bj-user:<uid>:* keys with zero store calls', async () => {
  let storeCalls = 0;
  const {ctx, localStorage, location, events, prompts, clickLogout} = createPage({
    storage: {
      'bj-user:u1:bj-drafts': '{}',
      'bj-user:u1:bj-draft-baselines': '{"2026-11-16|A":{"sig":"s1","draft":{"exercises":[]}}}',
      'bj-user:u1:bj-draft-recovery-sessions': '{"2026-11-16|rt_local_a1":{"date":"2026-11-16","sessionKey":"rt_local_a1"}}',
      'bj-user:u1:bj-wbackup': '{"2026-11-15":{"done":true}}',
      'bj-user:u1:bj-mtext': '"鸡胸肉沙拉"',
      'bj-user:u1:bj-fbtext': '"膝盖轻微不适"',
      'bj-user:u1:bj-tab': '"today"',
      'bj-user:u2:bj-drafts': '{"2026-11-16|A":{"key":"A"}}',
      'bj-user:u2:bj-draft-baselines': '{"2026-11-16|A":{"sig":"s2","draft":{"exercises":[]}}}',
      'bj-user:u2:bj-draft-recovery-sessions': '{"2026-11-16|rt_local_b2":{"date":"2026-11-16","sessionKey":"rt_local_b2"}}',
      'bj-user:u2:bj-wbackup': '{"2026-11-15":{"done":true}}',
      'bj-user:u10:bj-mtext': '"不应被前缀误删"',
      'theme': 'dark',
      'bj-drafts': '{"legacy":true}'
    },
    confirmImpl: () => { throw new Error('confirm should not run when nothing is unsynced'); },
    storeImpl: {
      async get() { storeCalls++; return null; },
      async set() { storeCalls++; }
    }
  });
  assert.equal(vm.runInContext('logoutSyncMs', ctx), 5000);
  vm.runInContext('S.date = "2026-11-16"; S.todayAiByDate["2026-11-16"] = { date: "2026-11-16", open: true, text: "bench", busy: false, committing: false, err: null, confirmReplace: false, pending: null }; S.todayAiCommitLocks["2026-11-16"] = 1; viewToday();', ctx);

  await clickLogout();

  assert.equal(storeCalls, 0);
  assert.equal(prompts.length, 0);
  assert.equal(localStorage.getItem('bj-user:u1:bj-drafts'), null);
  assert.equal(localStorage.getItem('bj-user:u1:bj-draft-baselines'), null);
  assert.equal(localStorage.getItem('bj-user:u1:bj-draft-recovery-sessions'), null);
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(S.lastSyncedDrafts)', ctx)), {});
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(S.localRecoverySessions)', ctx)), {});
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(S.todayAiByDate)', ctx)), {});
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(S.todayAiCommitLocks)', ctx)), {});
  assert.equal(localStorage.getItem('bj-user:u1:bj-wbackup'), null);
  assert.equal(localStorage.getItem('bj-user:u1:bj-mtext'), null);
  assert.equal(localStorage.getItem('bj-user:u1:bj-fbtext'), null);
  assert.equal(localStorage.getItem('bj-user:u1:bj-tab'), null);
  assert.equal(localStorage.getItem('bj-user:u2:bj-drafts'), '{"2026-11-16|A":{"key":"A"}}');
  assert.equal(localStorage.getItem('bj-user:u2:bj-draft-baselines'), '{"2026-11-16|A":{"sig":"s2","draft":{"exercises":[]}}}');
  assert.equal(localStorage.getItem('bj-user:u2:bj-draft-recovery-sessions'), '{"2026-11-16|rt_local_b2":{"date":"2026-11-16","sessionKey":"rt_local_b2"}}');
  assert.equal(localStorage.getItem('bj-user:u2:bj-wbackup'), '{"2026-11-15":{"done":true}}');
  assert.equal(localStorage.getItem('bj-user:u10:bj-mtext'), '"不应被前缀误删"');
  assert.equal(localStorage.getItem('theme'), 'dark');
  assert.equal(localStorage.getItem('bj-drafts'), '{"legacy":true}');
  assert.equal(events.at(-1), 'signout');
  assert.equal(location.href, '/login.html');
});

test('all-synced drafts (matching cloud saved workout or cloud workoutDraft) clear silently without writes', async () => {
  let setCalls = 0;
  const cloudDocs = new Map([
    ['days/2026-11-14', {
      date: '2026-11-14',
      meals: [],
      workout: {done: true, key: 'A', exercises: [{name: '平板杠铃卧推', sets: [{w: '60', r: '8'}]}], feel: 4, pain: 'none', painArea: '', note: ''}
    }],
    ['days/2026-11-16', {
      date: '2026-11-16',
      meals: [],
      workoutDraft: {key: 'B', exercises: [{name: '引体向上', sets: [{w: '0', r: '8'}]}], feel: 3, pain: 'none', painArea: '', note: '已同步'}
    }]
  ]);
  const {localStorage, location, prompts, clickLogout} = createPage({
    storage: {
      'bj-user:u1:bj-drafts': JSON.stringify({
        '2026-11-14|A': {key: 'A', exercises: [{name: '平板杠铃卧推', sets: [{w: '60', r: '8'}]}], feel: 4, pain: 'none', painArea: '', note: ''},
        '2026-11-16|B': {key: 'B', exercises: [{name: '引体向上', sets: [{w: '0', r: '8'}]}], feel: 3, pain: 'none', painArea: '', note: '已同步'}
      }),
      'bj-user:u2:bj-drafts': '{"keep":true}'
    },
    confirmImpl: () => { throw new Error('confirm should not run when all drafts match cloud'); },
    storeImpl: {
      async get(p) { return cloudDocs.get(p) || null; },
      async set() { setCalls++; }
    }
  });

  await clickLogout();

  assert.equal(setCalls, 0);
  assert.equal(prompts.length, 0);
  assert.equal(localStorage.getItem('bj-user:u1:bj-drafts'), null);
  assert.equal(localStorage.getItem('bj-user:u2:bj-drafts'), '{"keep":true}');
  assert.equal(location.href, '/login.html');
});

test('single representable unsynced workout draft syncs before clearing local keys and signing out', async () => {
  const savedDocs = new Map();
  const {localStorage, location, events, clickLogout} = createPage({
    storage: {
      'bj-user:u1:bj-drafts': JSON.stringify({
        '2026-11-16|A': {
          key: 'A',
          exercises: [{name: '平板杠铃卧推', sets: [{w: '62.5', r: '8'}]}],
          feel: 4,
          pain: 'none',
          painArea: '',
          note: '状态不错'
        }
      }),
      'bj-user:u1:bj-wbackup': '{"2026-11-14":{"done":true}}',
      'bj-user:u2:bj-mtext': '"保留其他账号"'
    },
    confirmImpl: () => { throw new Error('confirm should not run when single draft sync succeeds'); },
    storeImpl: {
      async get(docPath) {
        events.push(`get:${docPath}`);
        return savedDocs.get(docPath) || null;
      },
      async set(docPath, data) {
        assert.ok(localStorage.getItem('bj-user:u1:bj-drafts'));
        assert.ok(!events.includes('signout'));
        events.push(`set:${docPath}`);
        savedDocs.set(docPath, data);
      }
    }
  });

  await clickLogout();

  const syncedDay = savedDocs.get('days/2026-11-16');
  assert.ok(syncedDay?.workoutDraft);
  assert.equal(syncedDay.workoutDraft.key, 'A');
  assert.equal(syncedDay.workoutDraft.exercises[0].sets[0].w, '62.5');
  assert.equal(syncedDay.workoutDraft.note, '状态不错');
  assert.equal(localStorage.getItem('bj-user:u1:bj-drafts'), null);
  assert.equal(localStorage.getItem('bj-user:u1:bj-wbackup'), null);
  assert.equal(localStorage.getItem('bj-user:u2:bj-mtext'), '"保留其他账号"');
  assert.ok(events.indexOf('set:days/2026-11-16') < events.indexOf('remove:bj-user:u1:bj-drafts'));
  assert.ok(events.indexOf('remove:bj-user:u1:bj-drafts') < events.indexOf('signout'));
  assert.equal(location.href, '/login.html');
});

test('completed workout A plus unsaved workout B on the same day prompts and cancel preserves everything', async () => {
  let setCalls = 0, logoutCalled = 0;
  const savedDay = {
    date: '2026-11-16',
    meals: [],
    workout: {done: true, key: 'A', exercises: [{name: '平板杠铃卧推', sets: [{w: '60', r: '8'}]}]}
  };
  const draftsRaw = JSON.stringify({
    '2026-11-16|A': {key: 'A', exercises: [{name: '平板杠铃卧推', sets: [{w: '60', r: '8'}]}]},
    '2026-11-16|B': {key: 'B', exercises: [{name: '引体向上', sets: [{w: '0', r: '10'}]}]}
  });
  const {ctx, localStorage, location, prompts, clickLogout} = createPage({
    storage: {'bj-user:u1:bj-drafts': draftsRaw, 'bj-user:u1:bj-wbackup': '{"2026-11-16":{"done":true}}'},
    confirmImpl: () => false,
    logoutImpl: async () => { logoutCalled++; },
    storeImpl: {
      async get(p) { return p === 'days/2026-11-16' ? savedDay : null; },
      async set() { setCalls++; }
    }
  });
  vm.runInContext(`S.days["2026-11-16"] = ${JSON.stringify(savedDay)};`, ctx);

  const btn = await clickLogout();

  assert.equal(setCalls, 0);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /训练草稿.*丢失/);
  assert.equal(logoutCalled, 0);
  assert.equal(location.href, '/');
  assert.equal(btn.disabled, false);
  assert.equal(vm.runInContext('S.busy.logout', ctx), false);
  assert.equal(vm.runInContext('storageUser', ctx), 'u1');
  assert.equal(localStorage.getItem('bj-user:u1:bj-drafts'), draftsRaw);
  assert.equal(localStorage.getItem('bj-user:u1:bj-wbackup'), '{"2026-11-16":{"done":true}}');
});

test('edited-but-unsaved completed workout prompts instead of silently discarding edits', async () => {
  let setCalls = 0, logoutCalled = 0;
  const savedDay = {
    date: '2026-11-16',
    meals: [],
    workout: {done: true, key: 'A', exercises: [{name: '平板杠铃卧推', sets: [{w: '60', r: '8'}]}], note: ''}
  };
  const editedDraftRaw = JSON.stringify({
    '2026-11-16|A': {key: 'A', exercises: [{name: '平板杠铃卧推', sets: [{w: '65', r: '8'}]}], note: '加了 5kg 未点保存'}
  });
  const {ctx, localStorage, location, prompts, clickLogout} = createPage({
    storage: {'bj-user:u1:bj-drafts': editedDraftRaw},
    confirmImpl: () => false,
    logoutImpl: async () => { logoutCalled++; },
    storeImpl: {
      async get(p) { return p === 'days/2026-11-16' ? savedDay : null; },
      async set() { setCalls++; }
    }
  });
  vm.runInContext(`S.days["2026-11-16"] = ${JSON.stringify(savedDay)};`, ctx);

  await clickLogout();

  assert.equal(setCalls, 0);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /训练草稿.*丢失/);
  assert.equal(logoutCalled, 0);
  assert.equal(location.href, '/');
  assert.equal(localStorage.getItem('bj-user:u1:bj-drafts'), editedDraftRaw);
});

test('two unsaved plan keys on the same day sync into separate per-session cloud drafts without overwriting each other', async () => {
  const twoKeysRaw = JSON.stringify({
    '2026-11-16|A': {key: 'A', exercises: [{name: '平板杠铃卧推', sets: [{w: '60', r: '8'}]}]},
    '2026-11-16|B': {key: 'B', exercises: [{name: '深蹲', sets: [{w: '80', r: '5'}]}]}
  });
  // Case 1: cloud is empty; both A and B sync into day.sessions without overwriting each other.
  const cloud1 = new Map();
  let logoutCalled1 = 0;
  const emptyCloud = createPage({
    storage: {'bj-user:u1:bj-drafts': twoKeysRaw},
    confirmImpl: () => { throw new Error('confirm should not run when per-session drafts sync cleanly'); },
    logoutImpl: async () => { logoutCalled1++; },
    storeImpl: {
      async get(p) { return cloud1.get(p) || null; },
      async set(p, data) { cloud1.set(p, data); }
    }
  });
  await emptyCloud.clickLogout();
  const saved1 = cloud1.get('days/2026-11-16');
  assert.equal(saved1?.sessions?.A?.workoutDraft?.exercises?.[0]?.sets?.[0]?.w, '60');
  assert.equal(saved1?.sessions?.B?.workoutDraft?.exercises?.[0]?.sets?.[0]?.w, '80');
  assert.equal(logoutCalled1, 1);
  assert.equal(emptyCloud.localStorage.getItem('bj-user:u1:bj-drafts'), null);

  // Case 2: cloud already has legacy workoutDraft for A; local pending B syncs to sessions.B without overwriting legacy workoutDraft A.
  const cloud2 = new Map([
    ['days/2026-11-16', {
      date: '2026-11-16',
      meals: [],
      workoutDraft: {key: 'A', exercises: [{name: '平板杠铃卧推', sets: [{w: '60', r: '8'}]}]}
    }]
  ]);
  let logoutCalled2 = 0;
  const existingCloud = createPage({
    storage: {'bj-user:u1:bj-drafts': twoKeysRaw},
    confirmImpl: () => { throw new Error('confirm should not run when B syncs alongside cloud A'); },
    logoutImpl: async () => { logoutCalled2++; },
    storeImpl: {
      async get(p) { return cloud2.get(p) || null; },
      async set(p, data) { cloud2.set(p, data); }
    }
  });
  await existingCloud.clickLogout();
  const saved2 = cloud2.get('days/2026-11-16');
  assert.equal(saved2?.workoutDraft?.key, 'A', 'legacy workoutDraft A must remain untouched');
  assert.equal(saved2?.workoutDraft?.exercises?.[0]?.sets?.[0]?.w, '60');
  assert.equal(saved2?.sessions?.B?.workoutDraft?.exercises?.[0]?.sets?.[0]?.w, '80');
  assert.equal(logoutCalled2, 1);
  assert.equal(existingCloud.localStorage.getItem('bj-user:u1:bj-drafts'), null);
});

test('sync timeout defaults to cancel when confirm is absent, keeps everything on cancel, and clears on confirm', async () => {
  let logoutCalled = 0;
  const draftRaw = JSON.stringify({
    '2026-11-16|A': {key: 'A', exercises: [{name: '深蹲', sets: [{w: '80', r: '5'}]}]}
  });
  const prompts = [];
  const page = createPage({
    storage: {'bj-user:u1:bj-drafts': draftRaw, 'bj-user:u2:bj-drafts': '{"keep":true}', 'theme': 'light'},
    logoutImpl: async () => { logoutCalled++; },
    storeImpl: {
      get() { return new Promise(() => {}); },
      set() { return new Promise(() => {}); }
    }
  });
  vm.runInContext('logoutSyncMs = 20;', page.ctx);

  // Missing confirm defaults to cancel.
  await page.clickLogout();
  assert.equal(logoutCalled, 0);
  assert.equal(page.location.href, '/');
  assert.equal(page.localStorage.getItem('bj-user:u1:bj-drafts'), draftRaw);

  // Explicit cancel keeps everything and leaves nothing destructive armed.
  page.ctx.confirm = msg => { prompts.push(msg); return false; };
  await page.clickLogout();
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /训练草稿.*丢失/);
  assert.equal(logoutCalled, 0);
  assert.equal(page.location.href, '/');
  assert.equal(page.localStorage.getItem('bj-user:u1:bj-drafts'), draftRaw);
  assert.equal(vm.runInContext('storageUser', page.ctx), 'u1');

  // Explicit confirm clears current user's keys only and signs out.
  page.ctx.confirm = msg => { prompts.push(msg); return true; };
  await page.clickLogout();
  assert.equal(prompts.length, 2);
  assert.equal(logoutCalled, 1);
  assert.equal(page.localStorage.getItem('bj-user:u1:bj-drafts'), null);
  assert.equal(page.localStorage.getItem('bj-user:u2:bj-drafts'), '{"keep":true}');
  assert.equal(page.localStorage.getItem('theme'), 'light');
  assert.equal(page.location.href, '/login.html');
});

test('divergent in-memory S.drafts and localStorage payloads for the same date|key prompt instead of silent clear', async () => {
  let setCalls = 0, logoutCalled = 0;
  const draftX = {key: 'A', exercises: [{name: '平板杠铃卧推', sets: [{w: '60', r: '8'}]}], feel: 3, pain: 'none', painArea: '', note: ''};
  const draftYRaw = JSON.stringify({
    '2026-11-16|A': {key: 'A', exercises: [{name: '平板杠铃卧推', sets: [{w: '65', r: '10'}]}], feel: 4, pain: 'none', painArea: '', note: '另一标签页新改'}
  });
  const cloudWithX = {date: '2026-11-16', meals: [], workoutDraft: draftX};
  const page = createPage({
    storage: {'bj-user:u1:bj-drafts': JSON.stringify({'2026-11-16|A': draftX})},
    confirmImpl: () => false,
    logoutImpl: async () => { logoutCalled++; },
    storeImpl: {
      async get(p) { return p === 'days/2026-11-16' ? cloudWithX : null; },
      async set() { setCalls++; }
    }
  });
  // Simulate Tab B persisting newer unsynced payload Y to localStorage while Tab A still holds X in memory.
  page.localStorage.setItem('bj-user:u1:bj-drafts', draftYRaw);

  await page.clickLogout();

  assert.equal(setCalls, 0);
  assert.equal(page.prompts.length, 1);
  assert.match(page.prompts[0], /训练草稿.*丢失/);
  assert.equal(logoutCalled, 0);
  assert.equal(page.location.href, '/');
  assert.equal(page.localStorage.getItem('bj-user:u1:bj-drafts'), draftYRaw);
});

test('edits made during awaited verification are caught before clearing (re-verified once or prompted)', async () => {
  // Part 1: user edits a completed workout day while cloud parity read is in flight -> cannot safely sync, must prompt.
  let logoutCalled = 0;
  const completedDay = {
    date: '2026-11-16',
    meals: [],
    workout: {done: true, key: 'push', exercises: [{name: '平板杠铃卧推', sets: [{w: '60', r: '8'}]}]}
  };
  let editedRaw = '';
  const unverifiedEdit = createPage({
    storage: {
      'bj-user:u1:bj-drafts': JSON.stringify({
        '2026-11-16|push': {key: 'push', exercises: [{name: '平板杠铃卧推', sets: [{w: '60', r: '8'}]}]}
      })
    },
    confirmImpl: () => false,
    logoutImpl: async () => { logoutCalled++; },
    storeImpl: {
      async get() {
        await new Promise(r => setTimeout(r, 5));
        vm.runInContext(`
          S.drafts["2026-11-16|push"].exercises[0].sets[0].w = "65";
          persistDrafts();
        `, unverifiedEdit.ctx);
        editedRaw = unverifiedEdit.localStorage.getItem('bj-user:u1:bj-drafts');
        return completedDay;
      },
      async set() { throw new Error('must not overwrite completed workout day'); }
    }
  });
  vm.runInContext(`S.days["2026-11-16"] = ${JSON.stringify(completedDay)};`, unverifiedEdit.ctx);

  await unverifiedEdit.clickLogout();

  assert.equal(unverifiedEdit.prompts.length, 1);
  assert.match(unverifiedEdit.prompts[0], /训练草稿.*丢失/);
  assert.equal(logoutCalled, 0);
  assert.equal(unverifiedEdit.location.href, '/');
  assert.equal(unverifiedEdit.localStorage.getItem('bj-user:u1:bj-drafts'), editedRaw);
  assert.match(editedRaw, /"65"/);

  // Part 2: user types into an active draft via real input handler during initial cloud parity read -> re-verifies once and syncs 65kg before clearing.
  const cloudDocs = new Map([
    ['days/2026-11-16', {
      date: '2026-11-16',
      meals: [],
      workoutDraft: {key: 'push', exercises: [{name: '平板杠铃卧推', sets: [{w: '60', r: '8'}, {w: '', r: ''}, {w: '', r: ''}]}]}
    }]
  ]);
  let getCount = 0;
  const syncableEdit = createPage({
    storage: {},
    confirmImpl: () => { throw new Error('confirm should not run when single re-verify syncs new edit'); },
    storeImpl: {
      async get(p) {
        getCount++;
        if (getCount === 1) {
          await new Promise(r => setTimeout(r, 5));
          // Fire real DOM input event on set 0 weight during the awaited initial verification.
          syncableEdit.listeners.input({target: {dataset: {set: '0.0.w'}, value: '65'}});
        }
        return cloudDocs.get(p) || null;
      },
      async set(p, data) { cloudDocs.set(p, data); }
    }
  });
  vm.runInContext(`
    S.date = "2026-11-16";
    S.days["2026-11-16"] = ${JSON.stringify(cloudDocs.get('days/2026-11-16'))};
    getDraft("2026-11-16", planFor("2026-11-16"));
    S.drafts["2026-11-16|push"].exercises[0].sets[0] = {w: "60", r: "8"};
    persistDrafts();
  `, syncableEdit.ctx);

  await syncableEdit.clickLogout();

  assert.equal(cloudDocs.get('days/2026-11-16').workoutDraft.exercises[0].sets[0].w, '65');
  assert.equal(syncableEdit.localStorage.getItem('bj-user:u1:bj-drafts'), null);
  assert.equal(syncableEdit.location.href, '/login.html');
});

test('account deletion still clears only deleted user localStorage keys', async () => {
  const {localStorage, location, events, clickAct} = createPage({
    storage: {
      'bj-user:u1:bj-drafts': '{"2026-11-16|A":{"key":"A"}}',
      'bj-user:u1:bj-wbackup': '{"2026-11-15":{"done":true}}',
      'bj-user:u2:bj-drafts': '{"other":true}',
      'theme': 'dark'
    },
    elements: {
      '#delete-password': {value: 'correct-horse-battery-staple'},
      '#delete-confirm': {checked: true}
    }
  });

  await clickAct('delete-account');

  assert.deepEqual(events.filter(e => e.startsWith('delete:')), ['delete:correct-horse-battery-staple']);
  assert.equal(localStorage.getItem('bj-user:u1:bj-drafts'), null);
  assert.equal(localStorage.getItem('bj-user:u1:bj-wbackup'), null);
  assert.equal(localStorage.getItem('bj-user:u2:bj-drafts'), '{"other":true}');
  assert.equal(localStorage.getItem('theme'), 'dark');
  assert.equal(location.replaced, '/login.html?deleted=1');
});

test('privacy page documents logout draft sync, local cleanup and shared-device advice', () => {
  const privacy = fs.readFileSync(path.join(__dirname, '../public/privacy.html'), 'utf8');
  assert.doesNotMatch(privacy, /退出登录目前不会清除/);
  assert.match(privacy, /退出登录时会先尝试同步未同步的训练草稿，再清除本设备浏览器中该账号的本地草稿与训练备份/);
  assert.match(privacy, /在共享设备上仍请使用无痕\/隐私窗口/);
});

test('explicit clear before logout flushes server clear when unchanged and preserves newer server edits on conflict', async () => {
  // Part 1: user synced 40x5, clears both inputs, and clicks logout before 2s debounce -> server draft cleared!
  const cloudDocs1 = new Map([
    ['days/2026-11-16', {
      date: '2026-11-16',
      meals: [],
      sessions: {
        push: {
          workoutDraft: {
            key: 'push',
            updatedAt: '2026-11-16T10:00:00.000Z',
            exercises: [{name: '上斜杠铃卧推', orig: '上斜杠铃卧推', sets: [{w: '40', r: '5'}, {w: '', r: ''}, {w: '', r: ''}]}],
            feel: '', pain: 'none', painArea: '', note: ''
          }
        }
      }
    }]
  ]);
  const p1 = createPage({
    storage: {},
    confirmImpl: () => { throw new Error('confirm should not run when clear flushes cleanly'); },
    storeImpl: {
      async get(p) { return cloudDocs1.get(p) || null; },
      async set(p, data) { cloudDocs1.set(p, data); }
    }
  });
  vm.runInContext(`
    S.date = "2026-11-16";
    S.days["2026-11-16"] = ${JSON.stringify(cloudDocs1.get('days/2026-11-16'))};
    const synced = S.days["2026-11-16"].sessions.push.workoutDraft;
    S.drafts["2026-11-16|push"] = clone(synced);
    recordSyncedDraft("2026-11-16", "push", synced);
    persistDrafts();
  `, p1.ctx);
  p1.listeners.input({target: {dataset: {set: '0.0.w'}, value: ''}});
  p1.listeners.input({target: {dataset: {set: '0.0.r'}, value: ''}});

  await p1.clickLogout();

  assert.equal(cloudDocs1.get('days/2026-11-16')?.sessions?.push?.workoutDraft, undefined, 'Part 1: server push draft cleared before logout');
  assert.equal(cloudDocs1.get('days/2026-11-16')?.workoutDraft, undefined, 'Part 1: legacy workoutDraft cleared');
  assert.equal(p1.localStorage.getItem('bj-user:u1:bj-drafts'), null);
  assert.equal(p1.location.href, '/login.html');

  // Part 2: user synced 40x5, Device 2 updated server to 60x8 (both pre-get AND mid-mutate race), user clears and logs out -> server 60x8 preserved!
  for (const raceMode of ['pre-get', 'mid-mutate']) {
    const initialDoc = {
      date: '2026-11-16',
      meals: [],
      sessions: {
        push: {
          workoutDraft: {
            key: 'push',
            updatedAt: '2026-11-16T10:00:00.000Z',
            exercises: [{name: '上斜杠铃卧推', orig: '上斜杠铃卧推', sets: [{w: '40', r: '5'}, {w: '', r: ''}, {w: '', r: ''}]}],
            feel: '', pain: 'none', painArea: '', note: ''
          }
        }
      }
    };
    const newerDoc = {
      date: '2026-11-16',
      meals: [],
      sessions: {
        push: {
          workoutDraft: {
            key: 'push',
            updatedAt: '2026-11-16T10:05:00.000Z',
            exercises: [{name: '上斜杠铃卧推', orig: '上斜杠铃卧推', sets: [{w: '60', r: '8'}, {w: '', r: ''}, {w: '', r: ''}]}],
            feel: '', pain: 'none', painArea: '', note: ''
          }
        }
      }
    };
    let gets = 0;
    const cloudDocs2 = new Map([['days/2026-11-16', raceMode === 'pre-get' ? newerDoc : initialDoc]]);
    const p2 = createPage({
      storage: {},
      confirmImpl: () => { throw new Error(`confirm should not run on ${raceMode} conflict retain`); },
      storeImpl: {
        async get(p) {
          gets++;
          if (raceMode === 'mid-mutate' && gets >= 2) cloudDocs2.set('days/2026-11-16', newerDoc);
          return cloudDocs2.get(p) || null;
        },
        async set(p, data) { cloudDocs2.set(p, data); }
      }
    });
    vm.runInContext(`
      S.date = "2026-11-16";
      S.days["2026-11-16"] = ${JSON.stringify(initialDoc)};
      const synced = S.days["2026-11-16"].sessions.push.workoutDraft;
      S.drafts["2026-11-16|push"] = clone(synced);
      recordSyncedDraft("2026-11-16", "push", synced);
      persistDrafts();
    `, p2.ctx);
    p2.listeners.input({target: {dataset: {set: '0.0.w'}, value: ''}});
    p2.listeners.input({target: {dataset: {set: '0.0.r'}, value: ''}});

    await p2.clickLogout();

    assert.equal(cloudDocs2.get('days/2026-11-16')?.sessions?.push?.workoutDraft?.exercises?.[0]?.sets?.[0]?.w, '60', `${raceMode}: newer server 60 kg preserved`);
    assert.equal(cloudDocs2.get('days/2026-11-16')?.sessions?.push?.workoutDraft?.exercises?.[0]?.sets?.[0]?.r, '8', `${raceMode}: newer server 8 reps preserved`);
    assert.equal(p2.localStorage.getItem('bj-user:u1:bj-drafts'), null);
    assert.equal(p2.location.href, '/login.html');
  }
});

test('late Today AI response arriving while sign-out request is pending neither recreates todayAiByDate nor writes day doc', async () => {
  const date = '2026-11-16';
  let resolveAi;
  let capturedSignal = null;
  let resolveSignOut;
  let signOutStarted = false;
  let dayWrites = 0;

  const {ctx, location, clickLogout} = createPage({
    storage: {},
    confirmImpl: () => { throw new Error('confirm should not run when no unsynced drafts'); },
    logoutImpl: () => {
      signOutStarted = true;
      return new Promise(resolve => { resolveSignOut = resolve; });
    },
    storeImpl: {
      async get() { return null; },
      async set(docPath) {
        if (String(docPath).startsWith('days/')) dayWrites++;
      }
    }
  });
  ctx.AbortController = AbortController;
  ctx.window.ritual.importRoutine = (_payload, opts) => {
    capturedSignal = opts?.signal || null;
    return new Promise(resolve => { resolveAi = resolve; });
  };
  vm.runInContext(`
    S.sample = { json: async () => ({}) };
    S.date = ${JSON.stringify(date)};
    S.days[${JSON.stringify(date)}] = { date: ${JSON.stringify(date)}, override: "custom", custom: { ex: [] }, meals: [] };
    const st = ensureTodayAiState(${JSON.stringify(date)});
    st.open = true;
    st.text = "练背 高位下拉";
  `, ctx);

  // 1. Start Today AI Generate (in flight)
  const aiPromise = vm.runInContext('runTodayAiGenerate("replace")', ctx);
  assert.ok(resolveAi, 'AI request should be in flight');
  assert.equal(vm.runInContext(`S.todayAiByDate[${JSON.stringify(date)}].busy`, ctx), true);

  // 2. Start logout() and pause while /api/auth/sign-out is pending (after todayAiByDate was cleared!)
  const logoutPromise = clickLogout();
  for (let i = 0; i < 20 && !signOutStarted; i++) await new Promise(r => setImmediate(r));
  assert.equal(signOutStarted, true, 'sign-out request should be in flight');
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(S.todayAiByDate)', ctx)), {});
  assert.equal(capturedSignal?.aborted, true, 'in-flight Today AI AbortController should be aborted on logout');

  // 3. Resolve late AI response while sign-out is STILL pending!
  resolveAi({
    title: '背部训练',
    exercises: [{ name: '高位下拉', sets: 4, lo: 8, hi: 12, restSec: 120, timed: false, bw: false, inc: 2.5 }]
  });
  await aiPromise;

  // Must NOT recreate S.todayAiByDate and must NOT write to days/!
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(S.todayAiByDate)', ctx)), {});
  assert.equal(dayWrites, 0, 'late AI response during logout must trigger ZERO day-document writes');

  // 4. Finish sign-out
  resolveSignOut();
  await logoutPromise;
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(S.todayAiByDate)', ctx)), {});
  assert.equal(dayWrites, 0);
  assert.equal(location.href, '/login.html');
});

test('sign-out while updateDay inner days/${date} read is paused aborts mutate silently with zero day/targets writes for both AI Replace and AI Append', async () => {
  const date = '2026-11-16';
  for (const mode of ['replace', 'append']) {
    let dayGetCount = 0;
    let releaseInnerDayGet = null;
    let resolveSignOut = null;
    let signOutStarted = false;
    let dayWrites = 0;
    const savedDocs = new Map();
    const initialDay = mode === 'append'
      ? { date, override: 'custom', custom: { ex: [{ exId: 'ex_1', name: '平板杠铃卧推', sets: 3, lo: 6, hi: 8 }] }, meals: [] }
      : { date, override: 'custom', custom: { ex: [] }, meals: [] };
    savedDocs.set(`days/${date}`, JSON.parse(JSON.stringify(initialDay)));

    // For replace: 1st get("days/...") is pre-read, 2nd get("days/...") is inside updateDay/mutate.
    // For append: 1st get("days/...") is directly inside updateDay/mutate.
    const pauseOnGetNum = mode === 'replace' ? 2 : 1;

    const {ctx, location, clickLogout} = createPage({
      storage: {},
      confirmImpl: () => { throw new Error('confirm should not run when no unsynced drafts'); },
      logoutImpl: () => {
        signOutStarted = true;
        return new Promise(resolve => { resolveSignOut = resolve; });
      },
      storeImpl: {
        async get(docPath) {
          if (docPath === `days/${date}`) {
            dayGetCount++;
            if (dayGetCount === pauseOnGetNum) {
              await new Promise(resolve => { releaseInnerDayGet = resolve; });
            }
          }
          return savedDocs.get(docPath) ? JSON.parse(JSON.stringify(savedDocs.get(docPath))) : null;
        },
        async set(docPath, data) {
          if (String(docPath).startsWith('days/')) dayWrites++;
          savedDocs.set(docPath, JSON.parse(JSON.stringify(data)));
        },
        async commit(changes) {
          for (const c of changes) {
            if (c.after !== undefined) {
              if (String(c.path).startsWith('days/')) dayWrites++;
              savedDocs.set(c.path, JSON.parse(JSON.stringify(c.after)));
            }
          }
        }
      }
    });
    ctx.AbortController = AbortController;
    ctx.window.ritual.importRoutine = async () => ({
      title: '背部训练',
      exercises: [{ name: '高位下拉', sets: 4, lo: 8, hi: 12, restSec: 120, timed: false, bw: false, inc: 2.5 }]
    });
    vm.runInContext(`
      S.sample = { json: async () => ({}) };
      S.date = ${JSON.stringify(date)};
      S.days[${JSON.stringify(date)}] = ${JSON.stringify(initialDay)};
      const st = ensureTodayAiState(${JSON.stringify(date)});
      st.open = true;
      st.text = "练背 高位下拉";
    `, ctx);

    // 1. Start Today AI Generate; AI resolves immediately and pauses inside updateDay's inner days/${date} read!
    const aiPromise = vm.runInContext(`runTodayAiGenerate(${JSON.stringify(mode)})`, ctx);
    for (let i = 0; i < 40 && !releaseInnerDayGet; i++) await new Promise(r => setImmediate(r));
    assert.ok(releaseInnerDayGet, `${mode}: inner updateDay days/${date} read must be paused`);

    // 2. Start logout() and pause at /api/auth/sign-out (after todayAiByDate was cleared)
    const logoutPromise = clickLogout();
    for (let i = 0; i < 40 && !signOutStarted; i++) await new Promise(r => setImmediate(r));
    assert.equal(signOutStarted, true, `${mode}: sign-out must be in flight`);

    // 3. Release paused inner days/${date} read while sign-out is STILL pending!
    releaseInnerDayGet();
    await aiPromise;

    // ZERO day-document writes (no targets, no AI exercises) and todayAiByDate stays empty!
    assert.equal(dayWrites, 0, `${mode}: stale callback inside updateDay must abort mutate with ZERO day writes`);
    assert.equal(savedDocs.get(`days/${date}`).targets, undefined, `${mode}: day doc must NOT acquire nutrition targets`);
    assert.equal(savedDocs.get(`days/${date}`).custom.ex.length, initialDay.custom.ex.length, `${mode}: day doc exercises unchanged`);
    assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(S.todayAiByDate)', ctx)), {});

    // 4. Finish sign-out
    resolveSignOut();
    await logoutPromise;
    assert.equal(dayWrites, 0);
    assert.equal(location.href, '/login.html');
  }
});

test('queued offline exercise note prompts on failed logout flush; cancel preserves note and confirm wipes cleanly', async () => {
  let failCommit = true;
  let confirmReply = false;
  const pendingPayload = JSON.stringify({ '二头弯举': { text: '离线座椅第4格', updatedAt: Date.now() } });
  const { ctx, localStorage, location, events, prompts, clickLogout } = createPage({
    storage: {
      'bj-user:u1:bj-exnotes-pending': pendingPayload
    },
    confirmImpl: () => confirmReply,
    storeImpl: {
      async get(p) {
        if (p === 'app/profile') return { weight: 72.5 };
        return null;
      },
      async commit() {
        if (failCommit) {
          const err = new Error('network');
          err.code = 'network';
          throw err;
        }
      }
    }
  });
  vm.runInContext('S.profile.exNotes = sanitizeExNotes(lsGet(EX_NOTES_PENDING_KEY, null));', ctx);

  // Cancel sign-out when offline flush fails -> stays signed in with queued note intact
  confirmReply = false;
  await clickLogout();
  assert.equal(prompts.length, 1);
  assert.equal(events.filter(e => e === 'signout').length, 0);
  assert.equal(location.href, '/');
  assert.equal(vm.runInContext('S.signingOut', ctx), false);
  assert.equal(localStorage.getItem('bj-user:u1:bj-exnotes-pending'), pendingPayload);

  // Confirm sign-out -> wipes queued note & signs out cleanly
  confirmReply = true;
  await clickLogout();
  assert.equal(prompts.length, 2);
  assert.equal(events.filter(e => e === 'signout').length, 1);
  assert.equal(location.href, '/login.html');
  assert.equal(localStorage.getItem('bj-user:u1:bj-exnotes-pending'), null);
});
