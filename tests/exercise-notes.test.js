'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn, spawnSync } = require('node:child_process');

const {
  EX_NOTE_MAX_LEN,
  EX_NOTE_KEY_MAX,
  EX_NOTE_MAX_ENTRIES,
  EX_NOTE_MAX_TOMBSTONES,
  EX_NOTE_MAX_RAW_KEYS,
  cleanExNoteKey,
  cleanExNoteText,
  mergeExNoteEntry,
  sanitizeExNotes,
  sanitizeExNotesState,
  mergeExNotes,
  mergeExNotesState,
  prepareProfileDocForWrite
} = require('../lib/exercise-notes');

const ROOT = path.resolve(__dirname, '..');
const APP_HTML = fs.readFileSync(path.join(ROOT, 'app/index.html'), 'utf8');
const AXE_PATH = path.join(ROOT, 'tests/fixtures/axe-core/axe.min.js');

function extractPageScript(html) {
  const matches = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)];
  const inline = matches.find(m => !/\bsrc\s*=/i.test(m[1]));
  assert.ok(inline, 'expected inline <script>');
  return inline[2].split('/* ============ 启动 ============ */')[0];
}

const PAGE_SCRIPT = extractPageScript(APP_HTML);

function makeStorage(initial = {}, events = null) {
  const map = new Map(Object.entries(initial).map(([k, v]) => [k, String(v)]));
  const storage = {
    get length() { return map.size; },
    key(i) { return Array.from(map.keys())[i] ?? null; },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) {
      if (events) events.push(`set:${k}`);
      map.set(k, String(v));
    },
    removeItem(k) {
      if (events) events.push(`remove:${k}`);
      map.delete(k);
    },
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

function makeMemoryStore(initialDocs = {}, { hooks = {} } = {}) {
  const docs = new Map(Object.entries(initialDocs).map(([k, v]) => [k, JSON.parse(JSON.stringify(v))]));
  const clone = v => (v == null ? v : JSON.parse(JSON.stringify(v)));
  return {
    docs,
    async get(p) {
      if (hooks.get) await hooks.get(p);
      return docs.has(p) ? clone(docs.get(p)) : null;
    },
    async set(p, d) {
      if (hooks.set) await hooks.set(p, d);
      docs.set(p, clone(d));
    },
    async del(p) { docs.delete(p); },
    async commit(changes) {
      if (hooks.commit) await hooks.commit(changes);
      for (const ch of changes) {
        const cur = docs.has(ch.path) ? docs.get(ch.path) : null;
        if (JSON.stringify(cur) !== JSON.stringify(ch.before ?? null)) {
          const err = new Error('doc_conflict');
          err.code = 'doc_conflict';
          throw err;
        }
      }
      for (const ch of changes) {
        if (ch.after !== undefined) {
          const prepared = ch.path === 'app/profile'
            ? prepareProfileDocForWrite('data/users/u1/app/app/profile', ch.before, ch.after)
            : ch.after;
          docs.set(ch.path, clone(prepared));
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
}

function createVmApp({
  uid = 'u1',
  lang = 'zh',
  date = '2026-11-18',
  profile = null,
  days = {},
  storage = {},
  store = null,
  storeHooks = {},
  confirmImpl = undefined,
  logoutImpl = undefined,
  domQueryAll = null
} = {}) {
  const baseProfile = profile || {
    sex: 'm', age: 28, height: 175, weight: 72, bf: 15,
    steps: 8000, exp: 'mid', stage: 'maintain',
    trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
    startDate: '2026-11-01', injuries: [], supps: [],
    guideDismissed: true, lang
  };
  const initialDocs = { 'app/profile': baseProfile };
  for (const [d, v] of Object.entries(days)) initialDocs['days/' + d] = v;
  const memStore = store || makeMemoryStore(initialDocs, { hooks: storeHooks });

  const storageEvents = [];
  const localStorage = makeStorage({ 'bj-lang': lang, ...storage }, storageEvents);
  const listeners = {};
  const winListeners = {};
  const prompts = [];
  let logoutCalls = 0;
  let aiCalls = 0;

  const makeEl = id => ({
    id,
    innerHTML: '',
    textContent: '',
    value: '',
    hidden: id !== 'app',
    disabled: false,
    attributes: {},
    dataset: {},
    setAttribute(k, v) { this.attributes[k] = String(v); },
    contains: () => false,
    focus() {}
  });

  const appEl = makeEl('app');
  const tabsEl = makeEl('tabs');
  const toastEl = makeEl('toast');
  const srEl = makeEl('sr-status');
  const liveInputs = new Map();

  function querySelector(sel) {
    if (sel === '#app') return appEl;
    if (sel === '#tabs') return tabsEl;
    if (sel === '#toast') return toastEl;
    if (sel === '#sr-status') return srEl;
    if (sel.startsWith('#')) {
      const id = sel.slice(1);
      if (liveInputs.has(id)) return liveInputs.get(id);
      if (new RegExp(`\\bid="${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`).test(appEl.innerHTML)) {
        return makeEl(id);
      }
      return null;
    }
    return null;
  }

  const location = {
    href: '/',
    search: '',
    hostname: 'leanritual.app',
    replaced: null,
    replace(u) { location.replaced = u; location.href = u; },
    reload() {}
  };

  const windowObj = {
    location,
    scrollTo() {},
    addEventListener(type, fn) { (winListeners[type] = winListeners[type] || []).push(fn); },
    ritual: {
      hosted: true,
      logout: logoutImpl || (async () => { logoutCalls++; }),
      deleteAccount: async () => {}
    }
  };

  const ctx = vm.createContext({
    window: windowObj,
    location,
    navigator: { onLine: true, languages: [lang === 'en' ? 'en-US' : 'zh-CN'] },
    document: {
      documentElement: { lang: lang === 'en' ? 'en' : 'zh-CN' },
      title: '',
      activeElement: null,
      addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
      querySelector,
      querySelectorAll: sel => (domQueryAll ? domQueryAll(sel) : []),
      getElementById: id => querySelector('#' + id)
    },
    localStorage,
    confirm: confirmImpl === undefined ? undefined : (msg => { prompts.push(msg); return confirmImpl(msg); }),
    console,
    URL,
    Date,
    setTimeout: (fn, ms, ...args) => {
      const h = setTimeout(fn, ms, ...args);
      if (h && typeof h.unref === 'function') h.unref();
      return h;
    },
    clearTimeout,
    setInterval: (fn, ms, ...args) => {
      const h = setInterval(fn, ms, ...args);
      if (h && typeof h.unref === 'function') h.unref();
      return h;
    },
    clearInterval,
    requestAnimationFrame: fn => fn()
  });

  vm.runInContext(PAGE_SCRIPT, ctx);
  ctx.__memStore = memStore;
  ctx.__sampleStub = async () => { aiCalls++; return { text: '{}' }; };
  vm.runInContext(`
    storageUser = ${JSON.stringify(uid)};
    S.uid = ${JSON.stringify(uid)};
    S.cloud = true;
    S.ready = true;
    S.date = ${JSON.stringify(date)};
    S.tab = "today";
    S.store = __memStore;
    S.sample = __sampleStub;
    S.profile = migrateProfile(${JSON.stringify(baseProfile)});
    S.days = {};
    const __initDays = ${JSON.stringify(days)};
    for (const [k, v] of Object.entries(__initDays)) S.days[k] = migrateDay(v);
    render();
  `, ctx);

  async function clickAct(act, v = '') {
    const btn = {
      dataset: { act, v: String(v) },
      disabled: false,
      closest(sel) { return sel === '[data-act]' ? btn : null; }
    };
    for (const fn of listeners.click || []) await fn({ target: btn });
  }

  function fireInput(target) {
    for (const fn of listeners.input || []) fn({ target });
  }

  function fireKeydown(key) {
    let prevented = false;
    for (const fn of listeners.keydown || []) fn({ key, preventDefault() { prevented = true; } });
    return prevented;
  }

  function fireToggle(cue, open) {
    for (const fn of listeners.toggle || []) fn({ target: { dataset: { cue }, open } });
  }

  return {
    ctx, appEl, toastEl, localStorage, storageEvents, store: memStore, location, prompts,
    liveInputs, clickAct, fireInput, fireKeydown, fireToggle, winListeners,
    getAiCalls: () => aiCalls,
    getLogoutCalls: () => logoutCalls
  };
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

async function startTestServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ritual-exnotes-test-'));
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    DATA_DIR: dir,
    PORT: String(port),
    HOST: '127.0.0.1',
    AUTH_BASE_URL: base,
    AUTH_SECRET: 'disposable-test-secret-at-least-32-characters',
    COOKIE_SECURE: '0',
    TRUST_PROXY: '0',
    MAIL_MODE: 'file',
    OPENROUTER_API_KEY: '',
    GEMINI_API_KEY: ''
  };
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d; });
  t.after(async () => {
    if (child.exitCode === null) {
      const stopped = new Promise(r => child.once('exit', r));
      child.kill();
      const killTimer = setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 3000);
      if (typeof killTimer.unref === 'function') killTimer.unref();
      await stopped;
      clearTimeout(killTimer);
    }
    child.stdout?.destroy();
    child.stderr?.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server startup timeout: ' + stderr)), 10000);
    if (typeof timer.unref === 'function') timer.unref();
    child.stdout.once('data', () => { clearTimeout(timer); child.stdout.resume(); resolve(); });
    child.once('error', reject);
    child.once('exit', () => { clearTimeout(timer); reject(new Error('server exited early: ' + stderr)); });
  });
  return { dir, port, base, env };
}

async function registerUser(srv, email, password) {
  const issued = spawnSync(process.execPath, ['scripts/auth-admin.js', 'invite', email], {
    cwd: ROOT, env: srv.env, encoding: 'utf8', timeout: 5000
  });
  assert.equal(issued.status, 0, issued.stderr);
  const invite = JSON.parse(issued.stdout);
  const req = (route, body, cookie, method) => fetch(srv.base + route, {
    method: method || (body ? 'POST' : 'GET'),
    redirect: 'manual',
    headers: {
      origin: srv.base,
      'Content-Type': 'application/json',
      'X-Bojin': '1',
      ...(cookie ? { cookie } : {})
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  const su = await req('/api/auth/sign-up/email', {
    email: invite.email, name: 'Notes Tester', password,
    invitation: invite.token, callbackURL: '/login.html',
    consentTerms: true, consentSensitiveCrossBorder: true, agreedConsentVersion: '2026-11-25'
  });
  assert.equal(su.status, 200, await su.clone().text());
  const mail = fs.readdirSync(path.join(srv.dir, 'mail'))
    .map(f => JSON.parse(fs.readFileSync(path.join(srv.dir, 'mail', f), 'utf8')))
    .find(m => m.to === invite.email && m.kind === 'verify');
  assert.ok(mail, 'expected verification email');
  assert.equal((await fetch(mail.url, { redirect: 'manual' })).status, 302);
  const login = await req('/api/auth/sign-in/email', { email: invite.email, password });
  assert.equal(login.status, 200, await login.clone().text());
  const cookie = login.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  return { userId: invite.userId, email: invite.email, password, cookie, req };
}

/* ============ 1. Server Library Unit Tests ============ */

test('lib/exercise-notes: text/key sanitization, 500-char limit, prototype keys, and caps', () => {
  // CRLF -> LF, tabs -> space, strip control chars, trim outer whitespace
  assert.equal(
    cleanExNoteText('  座椅调第4格\r\n手肘\t贴紧\x00\x07\x1f身体\r第三行  '),
    '座椅调第4格\n手肘 贴紧身体\n第三行'
  );
  // 500-char cap (including emoji surrogate pairs without splitting)
  const longEmoji = '💪'.repeat(520);
  const cleanedEmoji = cleanExNoteText(longEmoji);
  assert.equal(Array.from(cleanedEmoji).length, EX_NOTE_MAX_LEN);
  assert.equal(cleanedEmoji, '💪'.repeat(500));

  // Key length cap & whitespace normalization
  assert.equal(cleanExNoteKey('  Cable   Curl\x00  '), 'Cable Curl');
  assert.equal(Array.from(cleanExNoteKey('x'.repeat(120))).length, EX_NOTE_KEY_MAX);

  // Prototype keys are stored cleanly on null-prototype maps with zero pollution
  const rawProto = JSON.parse('{"__proto__":{"text":"proto note","updatedAt":100},"constructor":{"text":"ctor note","updatedAt":200},"toString":{"text":"str note","updatedAt":300},"valueOf":{"text":"val note","updatedAt":400}}');
  const sanitized = sanitizeExNotes(rawProto, { strict: true });
  assert.equal(Object.getPrototypeOf(sanitized), null);
  assert.equal(sanitized['__proto__'].text, 'proto note');
  assert.equal(sanitized.constructor.text, 'ctor note');
  assert.equal(sanitized.toString.text, 'str note');
  assert.equal(sanitized.valueOf.text, 'val note');
  assert.equal(({}).polluted, undefined);
  assert.equal(({}).text, undefined);

  // Active & tombstone caps keep newest entries deterministically
  const many = Object.create(null);
  for (let i = 1; i <= EX_NOTE_MAX_ENTRIES + 25; i++) {
    many[`ex_${i}`] = { text: `note ${i}`, updatedAt: i * 10 };
  }
  for (let i = 1; i <= EX_NOTE_MAX_TOMBSTONES + 25; i++) {
    many[`del_${i}`] = { text: '', updatedAt: i * 10 };
  }
  const pruned = sanitizeExNotes(many, { strict: false });
  const activeKeys = Object.keys(pruned).filter(k => pruned[k].text !== '');
  const tombKeys = Object.keys(pruned).filter(k => pruned[k].text === '');
  assert.equal(activeKeys.length, EX_NOTE_MAX_ENTRIES);
  assert.equal(tombKeys.length, EX_NOTE_MAX_TOMBSTONES);
  assert.ok(pruned[`ex_${EX_NOTE_MAX_ENTRIES + 25}`], 'newest active entry retained');
  assert.equal(pruned.ex_1, undefined, 'oldest active entry pruned');
  assert.ok(pruned[`del_${EX_NOTE_MAX_TOMBSTONES + 25}`], 'newest tombstone retained');
  assert.equal(pruned.del_1, undefined, 'oldest tombstone pruned');
});

test('lib/exercise-notes: strict validation rejects malformed payloads with 400 invalid_ex_notes', () => {
  for (const bad of ['bad', 123, true, null, [], { '': { text: 'a', updatedAt: 1 } }, { a: 123 }, { a: { text: 42 } }, { a: { text: 'ok', updatedAt: -1 } }, { a: { text: 'ok', updatedAt: 'not-a-date' } }]) {
    assert.throws(
      () => sanitizeExNotes(bad, { strict: true }),
      err => err && err.status === 400 && err.code === 'invalid_ex_notes',
      `expected strict rejection for ${JSON.stringify(bad)}`
    );
  }
  const tooMany = {};
  for (let i = 0; i < EX_NOTE_MAX_RAW_KEYS + 1; i++) tooMany[`k${i}`] = { text: 'hi', updatedAt: i + 1 };
  assert.throws(
    () => sanitizeExNotes(tooMany, { strict: true }),
    err => err && err.status === 400 && err.code === 'invalid_ex_notes'
  );
});

test('lib/exercise-notes: CRDT merge is commutative, associative, idempotent and prevents tombstone resurrection', () => {
  const a = { '二头弯举': { text: '座椅第4格', updatedAt: 1000 }, '深蹲': { text: '脚尖微外展', updatedAt: 1000 } };
  const b = { '二头弯举': { text: '', updatedAt: 2000 } }; // tombstone delete
  const c = { '二头弯举': { text: '旧缓存', updatedAt: 1500 }, '硬拉': { text: '杠铃贴小腿', updatedAt: 1200 } };

  const ab = mergeExNotes(a, b);
  const ba = mergeExNotes(b, a);
  assert.equal(JSON.stringify(ab), JSON.stringify(ba), 'commutativity');
  assert.equal(ab['二头弯举'].text, '', 'newer tombstone beats older note');
  assert.equal(ab['深蹲'].text, '脚尖微外展', 'unrelated note preserved');

  // Associativity: merge(merge(a, b), c) === merge(a, merge(b, c))
  const ab_c = mergeExNotes(ab, c);
  const a_bc = mergeExNotes(a, mergeExNotes(b, c));
  assert.equal(JSON.stringify(ab_c), JSON.stringify(a_bc), 'associativity');
  assert.equal(ab_c['二头弯举'].text, '', 'stale note c (1500) cannot resurrect tombstone b (2000)');
  assert.equal(ab_c['硬拉'].text, '杠铃贴小腿');

  // Idempotence
  assert.equal(JSON.stringify(mergeExNotes(ab_c, ab_c)), JSON.stringify(ab_c), 'idempotence');

  // Re-create at newer timestamp beats older tombstone
  const recreated = mergeExNotes(ab_c, { '二头弯举': { text: '座椅第5格', updatedAt: 3000 } });
  assert.equal(recreated['二头弯举'].text, '座椅第5格');

  // Equal-timestamp tie-breaker is deterministic & commutative
  const t1 = { text: 'A', updatedAt: 5000 };
  const t2 = { text: '', updatedAt: 5000 };
  assert.deepEqual(mergeExNoteEntry(t1, t2), mergeExNoteEntry(t2, t1));
  assert.equal(mergeExNoteEntry(t1, t2).text, '');
});

test('lib/exercise-notes (Codex P1 #1): tombstone compaction watermark blocks stale resurrection after >max newer deletions while preserving untouched active notes', () => {
  // Server has an active untouched Squat (t=500) + Curl deleted at t=2000 + (EX_NOTE_MAX_TOMBSTONES + 10) newer tombstones
  const totalNew = EX_NOTE_MAX_TOMBSTONES + 10;
  const raw = Object.create(null);
  raw.Squat = { text: 'rack pin 6', updatedAt: 500 };
  raw.Curl = { text: '', updatedAt: 2000 };
  for (let i = 1; i <= totalNew; i++) raw[`del_${i}`] = { text: '', updatedAt: 2000 + i };
  const compacted = sanitizeExNotesState(raw, { strict: true });
  assert.equal(compacted.notes.Curl, undefined, 'Curl tombstone was compacted out of tombstone window');
  assert.equal(compacted.notes.Squat.text, 'rack pin 6', 'untouched active note stays alive');
  assert.equal(compacted.prunedThrough, 2010, 'watermark tracks max evicted tombstone timestamp');

  // Stale Session B submits old full snapshot with Curl (t=1000) & Squat (t=500)
  const afterStale = mergeExNotesState(compacted, {
    notes: {
      Curl: { text: 'stale pin 4', updatedAt: 1000 },
      Squat: { text: 'rack pin 6', updatedAt: 500 }
    },
    prunedThrough: 0
  }, { strictIncoming: true });
  assert.equal(afterStale.notes.Curl, undefined, 'stale Curl (1000 <= 2010) must NOT resurrect');
  assert.equal(afterStale.notes.Squat.text, 'rack pin 6', 'active Squat remains intact');
  assert.equal(afterStale.prunedThrough, 2010);

  // Unbacked huge client watermark on existing doc is ignored (no DoS poisoning)
  const poisoned = prepareProfileDocForWrite(
    'data/users/u1/app/app/profile',
    { weight: 72, exNotes: compacted.notes, exNotesPrunedThrough: compacted.prunedThrough },
    { weight: 72, exNotesPrunedThrough: 9999999999999 }
  );
  assert.equal(poisoned.exNotesPrunedThrough, 2010, 'client cannot poison watermark without backed tombstones');

  // Codex R2 P1 #1: incoming tombstone for older active Curl (t=100 -> deleted at t=200)
  // MUST delete Curl BEFORE tombstone window trimming even when base already holds EX_NOTE_MAX_TOMBSTONES +5m tombstones!
  const futureBase = Object.create(null);
  futureBase.Curl = { text: 'old active curl', updatedAt: 100 };
  const futureTs = Date.now() + 5 * 60_000;
  for (let i = 1; i <= EX_NOTE_MAX_TOMBSTONES; i++) {
    futureBase[`fut_${i}`] = { text: '', updatedAt: futureTs + i };
  }
  const afterDelAtCap = mergeExNotesState(
    { notes: futureBase, prunedThrough: 0 },
    { notes: { Curl: { text: '', updatedAt: 200 } }, prunedThrough: 0 },
    { strictIncoming: true }
  );
  assert.equal(afterDelAtCap.notes.Curl, undefined, 'incoming tombstone deletes active Curl before trimming');
  assert.equal(afterDelAtCap.prunedThrough, 200, 'evicted Curl tombstone advances prunedThrough to 200');

  // Genuine new note on Curl after watermark (t=3000 > 2010) succeeds
  const recreated = mergeExNotesState(afterStale, {
    notes: { Curl: { text: 'fresh pin 5', updatedAt: 3000 } }
  }, { strictIncoming: true });
  assert.equal(recreated.notes.Curl.text, 'fresh pin 5');
});

/* ============ 2. Client VM Tests ============ */

test('client VM: canonical zh/en keying, unlogged & already-logged CRUD, future persistence, draft preservation, XSS & prototype keys', async () => {
  // Put 2026-11-18 and next week's 2026-11-25 on Pull day (includes 二头弯举)
  const app = createVmApp({
    lang: 'zh',
    date: '2026-11-18',
    days: {
      '2026-11-18': { date: '2026-11-18', override: 'pull', meals: [] },
      '2026-11-25': { date: '2026-11-25', override: 'pull', meals: [] }
    }
  });

  // Verify canonical keying zh <-> en & custom & prototype keys
  assert.equal(vm.runInContext('exNoteKey("二头弯举")', app.ctx), '二头弯举');
  assert.equal(vm.runInContext('exNoteKey("Bicep Curl")', app.ctx), '二头弯举');
  assert.equal(vm.runInContext('exNoteKey("  bicep curl  ")', app.ctx), '二头弯举');
  assert.equal(vm.runInContext('exNoteKey("My Cable Curl")', app.ctx), 'My Cable Curl');
  assert.equal(vm.runInContext('exNoteKey("constructor")', app.ctx), 'constructor');
  assert.equal(vm.runInContext('exNoteKey("__proto__")', app.ctx), '__proto__');
  assert.equal(vm.runInContext('exNoteKey("toString")', app.ctx), 'toString');

  // Find index of 二头弯举 on today's Pull plan
  const curlIdx = vm.runInContext('planFor(S.date).ex.findIndex(e => e.name === "二头弯举")', app.ctx);
  assert.ok(curlIdx >= 0, 'expected 二头弯举 on Pull day');

  // Unlogged state: + 动作笔记 button is a sibling outside <details> (never inside <summary>)
  assert.match(app.appEl.innerHTML, new RegExp(`id="ex-note-add-${curlIdx}"[^>]*data-act="ex-note-open"`));
  assert.doesNotMatch(app.appEl.innerHTML, /<summary[^>]*>(?:(?!<\/summary>)[\s\S])*?<button/i, 'never nest button inside summary');

  // Simulate unsaved DOM drafts on unlogged page: set weight/reps, expanded 姿势讲解, unsaved video URL, Today AI prompt
  app.fireInput({ dataset: { set: `${curlIdx}.0.w` }, value: '12.5' });
  app.fireInput({ dataset: { set: `${curlIdx}.0.r` }, value: '10' });
  app.fireToggle('二头弯举', true);
  app.fireInput({ dataset: { lib: '二头弯举' }, value: 'https://example.com/curl-video' });
  vm.runInContext('ensureTodayAiState(S.date).text = "今天加练二头和三头";', app.ctx);

  // Open inline note editor on 二头弯举
  await app.clickAct('ex-note-open', curlIdx);
  assert.match(app.appEl.innerHTML, new RegExp(`id="ex-note-input-${curlIdx}"`));
  assert.match(app.appEl.innerHTML, /保存笔记/);
  assert.match(app.appEl.innerHTML, /取消/);
  assert.doesNotMatch(app.appEl.innerHTML, /删除笔记/, 'new note editor should not show Delete note');

  // Verify unsaved set inputs, video URL input, Today AI prompt, and open <details> survived opening note editor
  assert.match(app.appEl.innerHTML, /value="12\.5"/);
  assert.match(app.appEl.innerHTML, /value="10"/);
  assert.match(app.appEl.innerHTML, /value="https:\/\/example\.com\/curl-video"/);
  assert.match(app.appEl.innerHTML, /data-cue="二头弯举" open/);
  assert.equal(vm.runInContext('S.todayAiByDate[S.date].text', app.ctx), '今天加练二头和三头');

  // Type multiline + XSS payload into note editor
  const xssNote = '座椅调第4格\n<img src=x onerror=alert(1)> "quote"';
  app.fireInput({ dataset: { exNoteIdx: String(curlIdx) }, value: xssNote });
  app.liveInputs.set(`ex-note-input-${curlIdx}`, { value: xssNote });

  // Trigger an incidental render() (e.g. rest timer tick) -> typed draft must NOT be lost!
  vm.runInContext('render();', app.ctx);
  assert.match(app.appEl.innerHTML, /座椅调第4格\n&lt;img src=x onerror=alert\(1\)&gt; &quot;quote&quot;/);
  assert.doesNotMatch(app.appEl.innerHTML, /<img src=x/, 'XSS payload must be strictly escaped');

  // Save note
  await app.clickAct('ex-note-save', curlIdx);
  app.liveInputs.delete(`ex-note-input-${curlIdx}`);
  assert.match(app.appEl.innerHTML, /class="ex-note-box"/);
  assert.match(app.appEl.innerHTML, /动作笔记/);
  assert.match(app.appEl.innerHTML, /座椅调第4格\n&lt;img src=x onerror=alert\(1\)&gt; &quot;quote&quot;/);
  assert.doesNotMatch(app.appEl.innerHTML, /<img src=x/);
  // Note box appears ABOVE <details class="how">
  const notePos = app.appEl.innerHTML.indexOf('class="ex-note-box"');
  const howPos = app.appEl.innerHTML.indexOf('data-cue="二头弯举"');
  assert.ok(notePos > 0 && howPos > notePos, 'saved note must appear directly above 姿势讲解');
  // Unsaved set inputs & video URL & open <details> still intact after saving note!
  assert.match(app.appEl.innerHTML, /value="12\.5"/);
  assert.match(app.appEl.innerHTML, /value="https:\/\/example\.com\/curl-video"/);
  assert.match(app.appEl.innerHTML, /data-cue="二头弯举" open/);

  // Collapse 姿势讲解 -> saved note is STILL visible at a glance
  app.fireToggle('二头弯举', false);
  vm.runInContext('render();', app.ctx);
  assert.match(app.appEl.innerHTML, /class="ex-note-box"/);
  assert.doesNotMatch(app.appEl.innerHTML, /data-cue="二头弯举" open/);

  // Switch UI language to English -> note stays linked to "Bicep Curl"
  await vm.runInContext('setLang("en", { persistProfile: false })', app.ctx);
  assert.match(app.appEl.innerHTML, /Bicep Curl/);
  assert.match(app.appEl.innerHTML, /Exercise note/);
  assert.match(app.appEl.innerHTML, /座椅调第4格/);

  // Jump to next week's Pull day (2026-11-25) -> note persists automatically on future workout
  vm.runInContext('S.date = "2026-11-25"; render();', app.ctx);
  assert.match(app.appEl.innerHTML, /座椅调第4格/);

  // Switch back to zh & 2026-11-18, log the workout -> verify ALREADY-LOGGED state!
  await vm.runInContext('setLang("zh", { persistProfile: false })', app.ctx);
  vm.runInContext('S.date = "2026-11-18"; render();', app.ctx);
  await app.clickAct('save-workout');
  const savedWorkoutBefore = JSON.stringify(app.store.docs.get('days/2026-11-18').workout);
  assert.match(app.appEl.innerHTML, /修改已记录动作/);
  assert.match(app.appEl.innerHTML, /座椅调第4格/);

  // Edit note DIRECTLY on already-logged card without opening 修改已记录动作
  await app.clickAct('ex-note-open', curlIdx);
  assert.match(app.appEl.innerHTML, /删除笔记/, 'existing note editor must show Delete note');
  assert.equal(vm.runInContext('S.ed', app.ctx), null, 'must not open 修改已记录动作 editor');

  // Escape cancels and discards unsaved edit
  app.fireInput({ dataset: { exNoteIdx: String(curlIdx) }, value: 'should discard' });
  const prevented = app.fireKeydown('Escape');
  assert.equal(prevented, true);
  assert.match(app.appEl.innerHTML, /座椅调第4格/);
  assert.doesNotMatch(app.appEl.innerHTML, /should discard/);

  // Edit and save new text on already-logged card -> logged workout must remain completely untouched
  await app.clickAct('ex-note-open', curlIdx);
  app.liveInputs.set(`ex-note-input-${curlIdx}`, { value: '座椅调第5格，慢放2秒' });
  await app.clickAct('ex-note-save', curlIdx);
  app.liveInputs.delete(`ex-note-input-${curlIdx}`);
  assert.match(app.appEl.innerHTML, /座椅调第5格，慢放2秒/);
  assert.equal(
    JSON.stringify(app.store.docs.get('days/2026-11-18').workout),
    savedWorkoutBefore,
    'editing exercise note on already-logged card must never mutate logged workout'
  );

  // Saving whitespace-only clears/deletes the note cleanly
  await app.clickAct('ex-note-open', curlIdx);
  app.liveInputs.set(`ex-note-input-${curlIdx}`, { value: '   \n  ' });
  await app.clickAct('ex-note-save', curlIdx);
  app.liveInputs.delete(`ex-note-input-${curlIdx}`);
  assert.doesNotMatch(app.appEl.innerHTML, /class="ex-note-box"/);
  assert.match(app.appEl.innerHTML, new RegExp(`id="ex-note-add-${curlIdx}"`));
  // Stored server profile keeps a tombstone for conflict-safe multi-device delete
  const storedNotes = app.store.docs.get('app/profile').exNotes;
  assert.equal(storedNotes['二头弯举'].text, '');
  assert.ok(storedNotes['二头弯举'].updatedAt > 0);
  assert.equal(app.getAiCalls(), 0, 'exercise notes must make zero AI calls');
});

test('client VM: prototype-named custom exercises (constructor, toString, __proto__) work safely without leaking or polluting', async () => {
  const app = createVmApp({
    lang: 'en',
    date: '2026-11-18',
    profile: {
      sex: 'm', age: 28, height: 175, weight: 72, bf: 15,
      steps: 8000, exp: 'mid', stage: 'maintain',
      trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-11-01', injuries: [], supps: [],
      guideDismissed: true, lang: 'en',
      planSource: 'custom', scheduleMode: 'flexible', daysPerWeek: 3,
      customRoutines: [{
        id: 'rt_proto',
        name: 'Proto Routine',
        exercises: [
          { exId: 'ex_1', name: 'constructor', sets: 3, lo: 8, hi: 12 },
          { exId: 'ex_2', name: 'toString', sets: 3, lo: 8, hi: 12 },
          { exId: 'ex_3', name: '__proto__', sets: 3, lo: 8, hi: 12 }
        ]
      }]
    }
  });

  // Initially none of them should show phantom notes from Object.prototype
  assert.doesNotMatch(app.appEl.innerHTML, /class="ex-note-box"/);
  assert.doesNotMatch(app.appEl.innerHTML, /function Object/);

  for (const [idx, text] of [[0, 'note for ctor'], [1, 'note for toString'], [2, 'note for proto']]) {
    await app.clickAct('ex-note-open', idx);
    app.liveInputs.set(`ex-note-input-${idx}`, { value: text });
    await app.clickAct('ex-note-save', idx);
    app.liveInputs.delete(`ex-note-input-${idx}`);
    assert.ok(app.appEl.innerHTML.includes(text));
  }
  assert.equal(({}).text, undefined);
  assert.equal(Object.prototype.text, undefined);
  const stored = app.store.docs.get('app/profile').exNotes;
  assert.equal(stored.constructor.text, 'note for ctor');
  assert.equal(stored.toString.text, 'note for toString');
  assert.equal(stored['__proto__'].text, 'note for proto');
});

test('client VM: offline edit/delete syncs on reconnect and stale localStorage never resurrects a deleted note', async () => {
  let failCloud = true;
  const app = createVmApp({
    lang: 'zh',
    date: '2026-11-18',
    days: { '2026-11-18': { date: '2026-11-18', override: 'pull', meals: [] } },
    storeHooks: {
      commit: async () => {
        if (failCloud) {
          const err = new Error('offline');
          err.code = 'network';
          throw err;
        }
      }
    }
  });
  const curlIdx = vm.runInContext('planFor(S.date).ex.findIndex(e => e.name === "二头弯举")', app.ctx);

  // Offline save stores pending note in user-scoped localStorage
  await app.clickAct('ex-note-open', curlIdx);
  app.liveInputs.set(`ex-note-input-${curlIdx}`, { value: '离线记下的座椅3格' });
  await app.clickAct('ex-note-save', curlIdx);
  app.liveInputs.delete(`ex-note-input-${curlIdx}`);
  assert.match(app.appEl.innerHTML, /离线记下的座椅3格/);
  const pendingRaw = app.localStorage.getItem('bj-user:u1:bj-exnotes-pending');
  assert.ok(pendingRaw, 'offline note saved to pending localStorage');
  const pendingParsed = JSON.parse(pendingRaw);
  assert.equal(pendingParsed['二头弯举'].text, '离线记下的座椅3格');

  // Another device deleted the note at a NEWER timestamp on the server!
  const newerDeleteTs = pendingParsed['二头弯举'].updatedAt + 5000;
  const srvProfile = app.store.docs.get('app/profile');
  srvProfile.exNotes = { '二头弯举': { text: '', updatedAt: newerDeleteTs } };
  app.store.docs.set('app/profile', srvProfile);

  // Back online + loadAll -> returns immediately without blocking startup, while background
  // flushPendingExNotes resolves server tombstone win, clears stale pending, and preserves conflict draft!
  failCloud = false;
  await vm.runInContext('loadAll()', app.ctx);
  await new Promise(r => setTimeout(r, 30));
  vm.runInContext('render()', app.ctx);
  assert.equal(vm.runInContext('getExNoteText(S.profile, "二头弯举")', app.ctx), '', 'profile note stays deleted');
  assert.doesNotMatch(app.appEl.innerHTML, /class="ex-note-box"/, 'deleted note must not render as saved');
  assert.equal(app.localStorage.getItem('bj-user:u1:bj-exnotes-pending'), null, 'superseded pending entry cleared');
  assert.equal(app.store.docs.get('app/profile').exNotes['二头弯举'].text, '', 'server tombstone not resurrected');
  const conflictAfterLoad = JSON.parse(app.localStorage.getItem('bj-user:u1:bj-exnotes-conflicts'));
  assert.equal(conflictAfterLoad['二头弯举'].text, '离线记下的座椅3格', 'losing offline text preserved for recovery');
  await app.clickAct('ex-note-cancel', curlIdx);
  assert.doesNotMatch(app.appEl.innerHTML, /离线记下的座椅3格/, 'dismissing conflict removes recovered draft cleanly');
  assert.equal(app.localStorage.getItem('bj-user:u1:bj-exnotes-conflicts'), null);
});

test('client VM: logout race guard prevents post-logout state/storage writes and cross-user bleed', async () => {
  let releaseCommit;
  const commitGate = new Promise(resolve => { releaseCommit = resolve; });
  let commitStartedResolve;
  const commitStarted = new Promise(resolve => { commitStartedResolve = resolve; });

  const app = createVmApp({
    uid: 'userA',
    lang: 'zh',
    date: '2026-11-18',
    days: { '2026-11-18': { date: '2026-11-18', override: 'pull', meals: [] } },
    confirmImpl: () => true,
    storeHooks: {
      commit: async () => {
        commitStartedResolve();
        await commitGate;
      }
    }
  });
  vm.runInContext('logoutSyncMs = 30;', app.ctx);
  const curlIdx = vm.runInContext('planFor(S.date).ex.findIndex(e => e.name === "二头弯举")', app.ctx);

  // Start saving a note (will pause inside commit)
  await app.clickAct('ex-note-open', curlIdx);
  app.liveInputs.set(`ex-note-input-${curlIdx}`, { value: 'User A secret cue' });
  const savePromise = app.clickAct('ex-note-save', curlIdx);
  await commitStarted;

  // User A logs out while saveExNote is still in-flight -> times out, prompts confirmation, proceeds on confirm
  await app.clickAct('logout');
  assert.equal(app.prompts.length, 1, 'stalled in-flight note save prompts confirmation before logout');
  const eventsAfterLogout = app.storageEvents.length;
  assert.equal(app.localStorage.getItem('bj-user:userA:bj-exnotes-pending'), null);
  assert.equal(vm.runInContext('S.signingOut', app.ctx), true);
  assert.equal(vm.runInContext('S.exNoteOpen', app.ctx), null);
  assert.equal(vm.runInContext('Object.keys(S.exNoteDrafts).length', app.ctx), 0);

  // Now let the in-flight commit resolve AFTER logout
  releaseCommit();
  await savePromise;

  // Zero post-logout localStorage writes for userA!
  assert.equal(app.storageEvents.length, eventsAfterLogout, 'no post-logout localStorage writes');
  assert.equal(app.localStorage.getItem('bj-user:userA:bj-exnotes-pending'), null);

  // User B boots on the same browser: zero bleed from User A!
  const appB = createVmApp({ uid: 'userB', lang: 'zh', date: '2026-11-18', storage: app.localStorage.dump() });
  assert.doesNotMatch(appB.appEl.innerHTML, /User A secret cue/);
});

test('client VM (Codex P1 #2): legacy custom routine without pre-persisted exId preserves exId and unsynced DOM weight & duration across note save/edit/delete', async () => {
  const domSetEls = [
    { dataset: { set: '0.0.w' }, value: '10' },
    { dataset: { set: '0.0.r' }, value: '45' }
  ];
  const app = createVmApp({
    lang: 'zh',
    date: '2026-11-18',
    profile: {
      sex: 'm', age: 28, height: 175, weight: 72, bf: 15,
      steps: 8000, exp: 'mid', stage: 'maintain',
      trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-11-01', injuries: [], supps: [],
      guideDismissed: true, lang: 'zh',
      planSource: 'custom', scheduleMode: 'flexible', daysPerWeek: 3,
      // Legacy custom routine exercise WITHOUT pre-persisted exId!
      customRoutines: [{
        id: 'rt_legacy',
        name: '核心日',
        exercises: [{ name: '平板支撑（秒）', sets: 3, lo: 30, hi: 60 }]
      }]
    },
    domQueryAll: sel => (sel === 'input[data-set]' ? domSetEls : [])
  });
  const initialExId = vm.runInContext('S.profile.customRoutines[0].exercises[0].exId', app.ctx);
  assert.ok(initialExId, 'initial hydration assigns an exId in memory');
  assert.equal(app.store.docs.get('app/profile').customRoutines[0].exercises[0].exId, undefined, 'server doc still lacks exId before save');

  // Open note editor -> flushes live DOM inputs into draft state before render
  await app.clickAct('ex-note-open', 0);
  app.liveInputs.set('ex-note-input-0', { value: '收紧核心，不塌腰' });
  await app.clickAct('ex-note-save', 0);
  app.liveInputs.delete('ex-note-input-0');

  // Hydrated exId MUST be preserved (not regenerated!) and weight=10 / duration=45 MUST stay intact!
  assert.equal(vm.runInContext('S.profile.customRoutines[0].exercises[0].exId', app.ctx), initialExId);
  assert.equal(app.store.docs.get('app/profile').customRoutines[0].exercises[0].exId, initialExId);
  assert.equal(vm.runInContext('getDraft(S.date, planFor(S.date)).exercises[0].sets[0].w', app.ctx), '10');
  assert.equal(vm.runInContext('getDraft(S.date, planFor(S.date)).exercises[0].sets[0].r', app.ctx), '45');
  assert.match(app.appEl.innerHTML, /value="10"/);
  assert.match(app.appEl.innerHTML, /value="45"/);

  // Edit & delete note -> weight & duration still preserved
  await app.clickAct('ex-note-open', 0);
  app.liveInputs.set('ex-note-input-0', { value: '肘在肩正下方' });
  await app.clickAct('ex-note-save', 0);
  app.liveInputs.delete('ex-note-input-0');
  assert.equal(vm.runInContext('getDraft(S.date, planFor(S.date)).exercises[0].sets[0].w', app.ctx), '10');
  assert.equal(vm.runInContext('getDraft(S.date, planFor(S.date)).exercises[0].sets[0].r', app.ctx), '45');

  await app.clickAct('ex-note-open', 0);
  await app.clickAct('ex-note-del', 0);
  assert.equal(vm.runInContext('getDraft(S.date, planFor(S.date)).exercises[0].sets[0].w', app.ctx), '10');
  assert.equal(vm.runInContext('getDraft(S.date, planFor(S.date)).exercises[0].sets[0].r', app.ctx), '45');
});

test('client VM (Codex P2 #3): clock-skewed +5m note succeeds when already loaded, and unseen concurrent +5m server edit shows honest conflict toast without false success', async () => {
  const futureTs = Date.now() + 5 * 60_000;

  // (a) Already-loaded +5m clock-skewed note: editing and deleting advance monotonic Lamport timestamp & win cleanly
  const appA = createVmApp({
    lang: 'zh',
    date: '2026-11-18',
    days: { '2026-11-18': { date: '2026-11-18', override: 'pull', meals: [] } },
    profile: {
      sex: 'm', age: 28, height: 175, weight: 72, bf: 15,
      steps: 8000, exp: 'mid', stage: 'maintain',
      trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-11-01', injuries: [], supps: [],
      guideDismissed: true, lang: 'zh',
      exNotes: { '二头弯举': { text: '未来时间戳笔记', updatedAt: futureTs } }
    }
  });
  const curlIdxA = vm.runInContext('planFor(S.date).ex.findIndex(e => e.name === "二头弯举")', appA.ctx);
  await appA.clickAct('ex-note-open', curlIdxA);
  appA.liveInputs.set(`ex-note-input-${curlIdxA}`, { value: '编辑后的笔记' });
  await appA.clickAct('ex-note-save', curlIdxA);
  appA.liveInputs.delete(`ex-note-input-${curlIdxA}`);
  assert.equal(appA.toastEl.textContent, '已保存动作笔记');
  assert.equal(appA.store.docs.get('app/profile').exNotes['二头弯举'].text, '编辑后的笔记');
  assert.ok(appA.store.docs.get('app/profile').exNotes['二头弯举'].updatedAt > futureTs);

  await appA.clickAct('ex-note-open', curlIdxA);
  await appA.clickAct('ex-note-del', curlIdxA);
  assert.equal(appA.toastEl.textContent, '已删除动作笔记');
  assert.equal(appA.store.docs.get('app/profile').exNotes['二头弯举'].text, '');
  assert.doesNotMatch(appA.appEl.innerHTML, /编辑后的笔记/);

  // (b) Older local view vs UNSEEN concurrent +5m server edit: delete & save must NOT falsely toast success!
  for (const lang of ['zh', 'en']) {
    const olderTs = Date.now() - 60_000;
    const appB = createVmApp({
      lang,
      date: '2026-11-18',
      days: { '2026-11-18': { date: '2026-11-18', override: 'pull', meals: [] } },
      profile: {
        sex: 'm', age: 28, height: 175, weight: 72, bf: 15,
        steps: 8000, exp: 'mid', stage: 'maintain',
        trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
        startDate: '2026-11-01', injuries: [], supps: [],
        guideDismissed: true, lang,
        exNotes: { '二头弯举': { text: 'stale local note', updatedAt: olderTs } }
      }
    });
    const curlIdxB = vm.runInContext('planFor(S.date).ex.findIndex(e => e.name === "二头弯举")', appB.ctx);

    // Server concurrently receives an unseen +5m edit from another device
    const srvDoc = appB.store.docs.get('app/profile');
    srvDoc.exNotes = { '二头弯举': { text: 'newer remote device note', updatedAt: futureTs } };
    appB.store.docs.set('app/profile', srvDoc);

    // User clicks Delete on their older local view
    await appB.clickAct('ex-note-open', curlIdxB);
    await appB.clickAct('ex-note-del', curlIdxB);

    const expectedConflict = lang === 'en'
      ? 'Note was updated on another device; synced latest version'
      : '笔记已在其他设备更新，已同步最新内容';
    assert.equal(appB.toastEl.textContent, expectedConflict, `${lang}: delete conflict must show honest conflict toast`);
    assert.match(appB.appEl.innerHTML, /newer remote device note/, `${lang}: authoritative server note remains visible`);
    assert.equal(appB.localStorage.getItem('bj-user:u1:bj-exnotes-pending'), null, 'superseded local delete cleared from pending');

    // Now test Save against an unseen +10m remote edit
    const evenNewerTs = futureTs + 300_000;
    const srvDoc2 = appB.store.docs.get('app/profile');
    srvDoc2.exNotes = { '二头弯举': { text: 'even newer remote note', updatedAt: evenNewerTs } };
    appB.store.docs.set('app/profile', srvDoc2);
    // Reset local view's updatedAt back to olderTs so save timestamp loses to unseen remote edit
    vm.runInContext(`S.profile.exNotes["二头弯举"].updatedAt = ${olderTs};`, appB.ctx);

    await appB.clickAct('ex-note-open', curlIdxB);
    appB.liveInputs.set(`ex-note-input-${curlIdxB}`, { value: 'local edit that loses' });
    await appB.clickAct('ex-note-save', curlIdxB);
    appB.liveInputs.delete(`ex-note-input-${curlIdxB}`);
    assert.equal(appB.toastEl.textContent, expectedConflict, `${lang}: save conflict must show honest conflict toast`);
    assert.match(appB.appEl.innerHTML, /even newer remote note/);
    assert.match(appB.appEl.innerHTML, /local edit that loses/, `${lang}: save conflict preserves user draft in open inline editor`);
    assert.match(appB.appEl.innerHTML, new RegExp(`id="ex-note-input-${curlIdxB}"`), `${lang}: inline editor stays open on save conflict`);
  }
});

test('client VM (Codex P2 #4): sign-out prompts when offline exercise note flush fails; cancel preserves queued note and confirm cleans up', async () => {
  let failNetwork = true;
  let confirmReply = false;
  const app = createVmApp({
    uid: 'uOffline',
    lang: 'zh',
    date: '2026-11-18',
    days: { '2026-11-18': { date: '2026-11-18', override: 'pull', meals: [] } },
    confirmImpl: () => confirmReply,
    storeHooks: {
      commit: async () => {
        if (failNetwork) {
          const err = new Error('offline');
          err.code = 'network';
          throw err;
        }
      }
    }
  });
  const curlIdx = vm.runInContext('planFor(S.date).ex.findIndex(e => e.name === "二头弯举")', app.ctx);

  // Save a note while offline -> queued in bj-exnotes-pending
  await app.clickAct('ex-note-open', curlIdx);
  app.liveInputs.set(`ex-note-input-${curlIdx}`, { value: '离线队列笔记' });
  await app.clickAct('ex-note-save', curlIdx);
  app.liveInputs.delete(`ex-note-input-${curlIdx}`);
  assert.ok(app.localStorage.getItem('bj-user:uOffline:bj-exnotes-pending'));

  // 1. Click Sign Out while still offline & user CANCELS confirmation -> stays signed in with queued note intact!
  confirmReply = false;
  await app.clickAct('logout');
  assert.equal(app.prompts.length, 1, 'must prompt user about unsynced offline note');
  assert.equal(app.getLogoutCalls(), 0, 'cancel must not call ritual.logout');
  assert.equal(app.location.href, '/', 'cancel must not redirect');
  assert.equal(vm.runInContext('S.signingOut', app.ctx), false);
  const stillQueued = JSON.parse(app.localStorage.getItem('bj-user:uOffline:bj-exnotes-pending'));
  assert.equal(stillQueued['二头弯举'].text, '离线队列笔记', 'queued note preserved after cancel');
  assert.equal(vm.runInContext('getExNoteText(S.profile, "二头弯举")', app.ctx), '离线队列笔记');

  // 2. Click Sign Out while still offline & user CONFIRMS -> wipes local data and signs out cleanly
  confirmReply = true;
  await app.clickAct('logout');
  assert.equal(app.prompts.length, 2);
  assert.equal(app.getLogoutCalls(), 1);
  assert.equal(app.location.href, '/login.html');
  assert.equal(app.localStorage.getItem('bj-user:uOffline:bj-exnotes-pending'), null);
});

/* ============ 3. Real HTTP Server Integration Tests ============ */

test('HTTP server: cookie-only persistence, validation/sanitization, prototype safety, isolation & two-device convergence', { timeout: 30000 }, async t => {
  const srv = await startTestServer(t);
  const alice = await registerUser(srv, 'notes-alice@example.com', 'alice-strong-pass-123');
  const bob = await registerUser(srv, 'notes-bob@example.com', 'bob-strong-pass-123');
  const profilePath = `/api/doc?path=data/users/${alice.userId}/app/app/profile`;

  // Malformed exNotes payloads rejected with 400 invalid_ex_notes
  for (const badNotes of ['not-an-object', [1, 2], { '二头弯举': 123 }, { '二头弯举': { text: 456 } }, { '二头弯举': { text: 'ok', updatedAt: -10 } }]) {
    const r = await alice.req(profilePath, { data: { weight: 72, exNotes: badNotes } }, alice.cookie, 'PUT');
    assert.equal(r.status, 400, `expected 400 for ${JSON.stringify(badNotes)}`);
    assert.equal((await r.json()).error, 'invalid_ex_notes');
  }

  // Over-length text & CRLF/control chars sanitized safely, and prototype keys round-trip without pollution
  const rawBody = JSON.stringify({
    data: {
      weight: 72,
      exNotes: JSON.parse(JSON.stringify({
        '二头弯举': { text: '  座椅4格\r\n\x00' + 'a'.repeat(550), updatedAt: 1000 }
      }))
    }
  });
  const putSan = await fetch(srv.base + profilePath, {
    method: 'PUT',
    headers: { origin: srv.base, 'Content-Type': 'application/json', 'X-Bojin': '1', cookie: alice.cookie },
    body: rawBody
  });
  assert.equal(putSan.status, 200);
  const got1 = await (await alice.req(profilePath, undefined, alice.cookie, 'GET')).json();
  assert.equal(Array.from(got1.data.exNotes['二头弯举'].text).length, EX_NOTE_MAX_LEN);
  assert.ok(got1.data.exNotes['二头弯举'].text.startsWith('座椅4格\n'));
  assert.ok(!got1.data.exNotes['二头弯举'].text.includes('\r'));
  assert.ok(!got1.data.exNotes['二头弯举'].text.includes('\x00'));

  // Prototype key "__proto__" and "constructor" via raw JSON body
  const protoPut = await fetch(srv.base + profilePath, {
    method: 'PUT',
    headers: { origin: srv.base, 'Content-Type': 'application/json', 'X-Bojin': '1', cookie: alice.cookie },
    body: '{"data":{"weight":72,"exNotes":{"__proto__":{"text":"proto ok","updatedAt":1500},"constructor":{"text":"ctor ok","updatedAt":1500}}}}'
  });
  assert.equal(protoPut.status, 200);
  const gotProto = await (await alice.req(profilePath, undefined, alice.cookie, 'GET')).json();
  assert.equal(gotProto.data.exNotes['__proto__'].text, 'proto ok');
  assert.equal(gotProto.data.exNotes.constructor.text, 'ctor ok');
  // Previous key 二头弯举 is also preserved via server-side merge!
  assert.ok(gotProto.data.exNotes['二头弯举'].text.startsWith('座椅4格\n'));

  // Two-device convergence: Device A deletes 二头弯举 (t=3000), stale Device B PUT (t=2000) MUST NOT resurrect it!
  const delPut = await alice.req(profilePath, {
    data: { weight: 72, exNotes: { '二头弯举': { text: '', updatedAt: 3000 } } }
  }, alice.cookie, 'PUT');
  assert.equal(delPut.status, 200);

  const stalePut = await alice.req(profilePath, {
    data: { weight: 72, exNotes: { '二头弯举': { text: '旧设备复活测试', updatedAt: 2000 }, '深蹲': { text: '深蹲架第6格', updatedAt: 2500 } } }
  }, alice.cookie, 'PUT');
  assert.equal(stalePut.status, 200);

  const afterStale = await (await alice.req(profilePath, undefined, alice.cookie, 'GET')).json();
  assert.equal(afterStale.data.exNotes['二头弯举'].text, '', 'deleted note must not resurrect from stale device PUT');
  assert.equal(afterStale.data.exNotes['二头弯举'].updatedAt, 3000);
  assert.equal(afterStale.data.exNotes['深蹲'].text, '深蹲架第6格', 'concurrent note on another exercise preserved');

  // Re-creating at newer timestamp (t=4000) succeeds
  const recreate = await alice.req(profilePath, {
    data: { weight: 72, exNotes: { '二头弯举': { text: '新座椅5格', updatedAt: 4000 } } }
  }, alice.cookie, 'PUT');
  assert.equal(recreate.status, 200);
  const afterRecreate = await (await alice.req(profilePath, undefined, alice.cookie, 'GET')).json();
  assert.equal(afterRecreate.data.exNotes['二头弯举'].text, '新座椅5格');

  // Cross-user isolation: Bob cannot read or modify Alice's profile notes
  assert.equal((await bob.req(profilePath, undefined, bob.cookie, 'GET')).status, 403);
  assert.equal((await bob.req(profilePath, { data: { exNotes: { '二头弯举': { text: 'hacked', updatedAt: 9999 } } } }, bob.cookie, 'PUT')).status, 403);

  // Codex P1 #1: Exact 2-session HTTP PUT /api/doc reproduction with >200 newer tombstones!
  // Session A saves Curl + untouched Squat; Session B caches that full profile snapshot.
  const loginB = await alice.req('/api/auth/sign-in/email', { email: alice.email, password: alice.password });
  assert.equal(loginB.status, 200);
  const cookieB = loginB.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');

  const seedRes = await alice.req(profilePath, {
    data: {
      weight: 72,
      exNotes: {
        Curl: { text: 'pin 4', updatedAt: 5000 },
        Squat: { text: 'rack 6', updatedAt: 5000 }
      }
    }
  }, alice.cookie, 'PUT');
  assert.equal(seedRes.status, 200);

  // Session B reads and caches the stale full profile snapshot (including Curl at t=5000)
  const staleSnapshotB = (await (await alice.req(profilePath, undefined, cookieB, 'GET')).json()).data;
  assert.equal(staleSnapshotB.exNotes.Curl.text, 'pin 4');

  // Session A deletes Curl (t=6000) and then submits (EX_NOTE_MAX_TOMBSTONES + 10) newer tombstones,
  // pruning Curl out of the tombstone window and advancing exNotesPrunedThrough.
  const delCurl = await alice.req(profilePath, {
    data: { weight: 72, exNotes: { Curl: { text: '', updatedAt: 6000 } } }
  }, alice.cookie, 'PUT');
  assert.equal(delCurl.status, 200);

  const manyTombstones = {};
  for (let i = 1; i <= EX_NOTE_MAX_TOMBSTONES + 10; i++) manyTombstones[`pruned_${i}`] = { text: '', updatedAt: 6000 + i };
  const compactRes = await alice.req(profilePath, {
    data: { weight: 72, exNotes: manyTombstones }
  }, alice.cookie, 'PUT');
  assert.equal(compactRes.status, 200);

  const afterCompact = (await (await alice.req(profilePath, undefined, alice.cookie, 'GET')).json()).data;
  assert.equal(afterCompact.exNotes.Curl, undefined, 'Curl tombstone compacted out');
  assert.equal(afterCompact.exNotes.Squat.text, 'rack 6', 'untouched active Squat stays intact');
  assert.ok(afterCompact.exNotesPrunedThrough >= 6010, 'exNotesPrunedThrough watermark recorded');

  // Stale Session B submits its old full profile snapshot via PUT /api/doc -> Curl MUST NOT resurrect!
  const staleResB = await alice.req(profilePath, { data: staleSnapshotB }, cookieB, 'PUT');
  assert.equal(staleResB.status, 200);

  const afterStaleB = (await (await alice.req(profilePath, undefined, alice.cookie, 'GET')).json()).data;
  assert.equal(afterStaleB.exNotes.Curl, undefined, 'deleted Curl must NOT resurrect after >max newer tombstones');
  assert.equal(afterStaleB.exNotes.Squat.text, 'rack 6', 'untouched active Squat remains intact');

  // Genuine new note on Curl strictly after watermark succeeds
  const freshCurlTs = afterStaleB.exNotesPrunedThrough + 100;
  const freshRes = await alice.req(profilePath, {
    data: { weight: 72, exNotes: { Curl: { text: 'new pin 5', updatedAt: freshCurlTs } } }
  }, alice.cookie, 'PUT');
  assert.equal(freshRes.status, 200);
  const afterFresh = (await (await alice.req(profilePath, undefined, alice.cookie, 'GET')).json()).data;
  assert.equal(afterFresh.exNotes.Curl.text, 'new pin 5');

  // Codex R2 P1 #1: HTTP POST /api/doc-commit regression — older active Curl (t=100) + full cap of +5m tombstones
  // Deleting Curl via client against real HTTP server MUST persist deletion on server & return authoritative docs!
  const carol = await registerUser(srv, 'notes-carol@example.com', 'carol-strong-pass-123');
  const carolProfileFullPath = `data/users/${carol.userId}/app/app/profile`;
  const carolProfileUrl = `/api/doc?path=${encodeURIComponent(carolProfileFullPath)}`;
  const futureTs = Date.now() + 5 * 60_000;
  const fullFutureNotes = { '二头弯举': { text: 'older active curl', updatedAt: 100 } };
  for (let i = 1; i <= EX_NOTE_MAX_TOMBSTONES; i++) {
    fullFutureNotes[`ft_${i}`] = { text: '', updatedAt: futureTs + i };
  }
  const seedCarol = await carol.req(carolProfileUrl, {
    data: {
      sex: 'm', age: 28, height: 175, weight: 72, bf: 15,
      steps: 8000, exp: 'mid', stage: 'maintain',
      trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-11-01', injuries: [], supps: [],
      guideDismissed: true, lang: 'zh',
      exNotes: fullFutureNotes
    }
  }, carol.cookie, 'PUT');
  assert.equal(seedCarol.status, 200);

  // Wire a VM client directly to Carol's real HTTP /api/doc + /api/doc-commit endpoints!
  const httpStore = {
    async get(relPath) {
      const r = await carol.req(`/api/doc?path=${encodeURIComponent(`data/users/${carol.userId}/app/${relPath}`)}`, undefined, carol.cookie, 'GET');
      assert.equal(r.status, 200);
      const j = await r.json();
      return j.exists ? j.data : null;
    },
    async set(relPath, data) {
      const r = await carol.req(`/api/doc?path=${encodeURIComponent(`data/users/${carol.userId}/app/${relPath}`)}`, { data }, carol.cookie, 'PUT');
      assert.equal(r.status, 200);
    },
    async commit(changes) {
      const payload = {
        changes: changes.map(c => ({ ...c, path: `data/users/${carol.userId}/app/${c.path}` }))
      };
      const r = await carol.req('/api/doc-commit', payload, carol.cookie, 'POST');
      const j = await r.json();
      if (!r.ok) { const err = new Error(j.message || j.error); err.code = j.error; throw err; }
      const docs = {};
      if (j.docs) {
        for (const c of changes) {
          const full = `data/users/${carol.userId}/app/${c.path}`;
          if (Object.prototype.hasOwnProperty.call(j.docs, full)) docs[c.path] = j.docs[full];
        }
      }
      return { ...j, docs };
    },
    async list() { return []; }
  };
  const carolProfileInitial = await httpStore.get('app/profile');
  const carolApp = createVmApp({
    uid: carol.userId,
    lang: 'zh',
    date: '2026-11-18',
    profile: carolProfileInitial,
    days: { '2026-11-18': { date: '2026-11-18', override: 'pull', meals: [] } },
    store: httpStore
  });
  const carolCurlIdx = vm.runInContext('planFor(S.date).ex.findIndex(e => e.name === "二头弯举")', carolApp.ctx);
  await carolApp.clickAct('ex-note-open', carolCurlIdx);
  await carolApp.clickAct('ex-note-del', carolCurlIdx);
  assert.equal(carolApp.toastEl.textContent, '已删除动作笔记');

  // Verify directly on server via GET /api/doc that 二头弯举 is ACTUALLY deleted!
  const carolAfterDel = await httpStore.get('app/profile');
  const curlEntryAfter = carolAfterDel.exNotes?.['二头弯举'];
  assert.ok(!curlEntryAfter || curlEntryAfter.text === '', 'server GET /api/doc must confirm 二头弯举 is deleted');

  // Codex R2 P1 #2: 2-device offline flushPendingExNotes() HTTP regression
  // Device B goes offline and creates a brand-new note on unrelated exercise 深蹲 (baseUpdatedAt=0, queued at T1).
  // Device A advances global exNotesPrunedThrough to T2 > T1 via unrelated tombstones.
  // Device B reconnects and flushes -> 深蹲 MUST commit to the server (never silently dropped)!
  const dave = await registerUser(srv, 'notes-dave@example.com', 'dave-strong-pass-123');
  const daveHttpStore = {
    offline: false,
    async get(relPath) {
      if (this.offline) { const e = new Error('offline'); e.code = 'network'; throw e; }
      const r = await dave.req(`/api/doc?path=${encodeURIComponent(`data/users/${dave.userId}/app/${relPath}`)}`, undefined, dave.cookie, 'GET');
      const j = await r.json();
      return j.exists ? j.data : null;
    },
    async commit(changes) {
      if (this.offline) { const e = new Error('offline'); e.code = 'network'; throw e; }
      const r = await dave.req('/api/doc-commit', {
        changes: changes.map(c => ({ ...c, path: `data/users/${dave.userId}/app/${c.path}` }))
      }, dave.cookie, 'POST');
      const j = await r.json();
      if (!r.ok) { const e = new Error(j.message || j.error); e.code = j.error; throw e; }
      const docs = {};
      if (j.docs) {
        for (const c of changes) {
          const full = `data/users/${dave.userId}/app/${c.path}`;
          if (Object.prototype.hasOwnProperty.call(j.docs, full)) docs[c.path] = j.docs[full];
        }
      }
      return { ...j, docs };
    },
    async list() { return []; }
  };
  const daveProfileUrl = `/api/doc?path=${encodeURIComponent(`data/users/${dave.userId}/app/app/profile`)}`;
  const daveBaseProfile = {
    sex: 'm', age: 28, height: 175, weight: 72, bf: 15,
    steps: 8000, exp: 'mid', stage: 'maintain',
    trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
    startDate: '2026-11-01', injuries: [], supps: [],
    guideDismissed: true, lang: 'zh'
  };
  assert.equal((await dave.req(daveProfileUrl, { data: daveBaseProfile }, dave.cookie, 'PUT')).status, 200);

  const daveDeviceB = createVmApp({
    uid: dave.userId,
    lang: 'zh',
    date: '2026-11-18',
    profile: daveBaseProfile,
    days: { '2026-11-18': { date: '2026-11-18', override: 'legs', meals: [] } },
    store: daveHttpStore
  });
  // Disconnect Device B and create brand-new offline note on 深蹲
  daveHttpStore.offline = true;
  const squatIdx = vm.runInContext('planFor(S.date).ex.findIndex(e => e.name === "深蹲")', daveDeviceB.ctx);
  assert.ok(squatIdx >= 0);
  await daveDeviceB.clickAct('ex-note-open', squatIdx);
  daveDeviceB.liveInputs.set(`ex-note-input-${squatIdx}`, { value: '深蹲架第6格，脚尖微外展' });
  await daveDeviceB.clickAct('ex-note-save', squatIdx);
  daveDeviceB.liveInputs.delete(`ex-note-input-${squatIdx}`);
  const queuedPending = JSON.parse(daveDeviceB.localStorage.getItem(`bj-user:${dave.userId}:bj-exnotes-pending`));
  assert.equal(queuedPending['深蹲'].text, '深蹲架第6格，脚尖微外展');
  assert.equal(queuedPending['深蹲'].baseUpdatedAt, 0, 'brand-new offline note records baseUpdatedAt = 0');
  const t1 = queuedPending['深蹲'].updatedAt;

  // Meanwhile Device A advances global exNotesPrunedThrough to T2 > T1 via unrelated tombstones!
  const t2Base = t1 + 60_000;
  const unrelatedTombstones = {};
  for (let i = 1; i <= EX_NOTE_MAX_TOMBSTONES + 20; i++) {
    unrelatedTombstones[`other_del_${i}`] = { text: '', updatedAt: t2Base + i };
  }
  assert.equal((await dave.req(daveProfileUrl, { data: { ...daveBaseProfile, exNotes: unrelatedTombstones } }, dave.cookie, 'PUT')).status, 200);
  const srvBeforeReconnect = (await (await dave.req(daveProfileUrl, undefined, dave.cookie, 'GET')).json()).data;
  assert.ok(srvBeforeReconnect.exNotesPrunedThrough > t1, 'server watermark strictly exceeds offline note T1');

  // Reconnect Device B and flush -> 深蹲 MUST be persisted on server and NOT silently dropped!
  daveHttpStore.offline = false;
  const flushed = await vm.runInContext('flushPendingExNotes({ silent: false })', daveDeviceB.ctx);
  assert.equal(flushed, true, 'flushPendingExNotes succeeds');
  assert.equal(daveDeviceB.localStorage.getItem(`bj-user:${dave.userId}:bj-exnotes-pending`), null);
  const srvAfterReconnect = (await (await dave.req(daveProfileUrl, undefined, dave.cookie, 'GET')).json()).data;
  assert.equal(srvAfterReconnect.exNotes['深蹲']?.text, '深蹲架第6格，脚尖微外展', 'unrelated offline Squat note persisted on server past compaction watermark');
  assert.ok(srvAfterReconnect.exNotes['深蹲'].updatedAt > srvBeforeReconnect.exNotesPrunedThrough);

  // Codex R3 P1 #1: Exact 2-session HTTP POST /api/doc-commit regression
  // Device B loads active Curl (updatedAt=100) BEFORE Device A writes 2,000 unrelated +5m tombstones.
  // Device B then immediately clicks Delete on Curl -> commitStamp is allocated INSIDE the preflight
  // transaction against freshServerProfile (> all 2,000 +5m tombstones), deleting Curl on first click!
  const eve = await registerUser(srv, 'notes-eve@example.com', 'eve-strong-pass-123');
  const eveProfileUrl = `/api/doc?path=${encodeURIComponent(`data/users/${eve.userId}/app/app/profile`)}`;
  const eveBaseProfile = {
    sex: 'm', age: 28, height: 175, weight: 72, bf: 15,
    steps: 8000, exp: 'mid', stage: 'maintain',
    trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
    startDate: '2026-11-01', injuries: [], supps: [],
    guideDismissed: true, lang: 'zh',
    exNotes: { '二头弯举': { text: '初始座椅第4格', updatedAt: 100 } }
  };
  assert.equal((await eve.req(eveProfileUrl, { data: eveBaseProfile }, eve.cookie, 'PUT')).status, 200);

  const eveHttpStore = {
    async get(relPath) {
      const r = await eve.req(`/api/doc?path=${encodeURIComponent(`data/users/${eve.userId}/app/${relPath}`)}`, undefined, eve.cookie, 'GET');
      assert.equal(r.status, 200);
      const j = await r.json();
      return j.exists ? j.data : null;
    },
    async commit(changes) {
      const r = await eve.req('/api/doc-commit', {
        changes: changes.map(c => ({ ...c, path: `data/users/${eve.userId}/app/${c.path}` }))
      }, eve.cookie, 'POST');
      const j = await r.json();
      if (!r.ok) { const e = new Error(j.message || j.error); e.code = j.error; throw e; }
      const docs = {};
      if (j.docs) {
        for (const c of changes) {
          const full = `data/users/${eve.userId}/app/${c.path}`;
          if (Object.prototype.hasOwnProperty.call(j.docs, full)) docs[c.path] = j.docs[full];
        }
      }
      return { ...j, docs };
    },
    async list() { return []; }
  };

  // Device B loads Today while server ONLY has Curl (updatedAt=100)
  const eveDeviceB = createVmApp({
    uid: eve.userId,
    lang: 'zh',
    date: '2026-11-18',
    profile: await eveHttpStore.get('app/profile'),
    days: { '2026-11-18': { date: '2026-11-18', override: 'pull', meals: [] } },
    store: eveHttpStore
  });

  // Now Device A writes EX_NOTE_MAX_TOMBSTONES (2000) unrelated tombstones at +5m WITHOUT touching Curl!
  const eveFutureTs = Date.now() + 5 * 60_000;
  const eveUnrelatedTombs = {};
  for (let i = 1; i <= EX_NOTE_MAX_TOMBSTONES; i++) {
    eveUnrelatedTombs[`unseen_tomb_${i}`] = { text: '', updatedAt: eveFutureTs + i };
  }
  assert.equal((await eve.req(eveProfileUrl, { data: { ...eveBaseProfile, exNotes: eveUnrelatedTombs } }, eve.cookie, 'PUT')).status, 200);

  // Device B (still holding stale local profile without those 2,000 +5m tombstones!) clicks Delete on 二头弯举
  const eveCurlIdx = vm.runInContext('planFor(S.date).ex.findIndex(e => e.name === "二头弯举")', eveDeviceB.ctx);
  await eveDeviceB.clickAct('ex-note-open', eveCurlIdx);
  await eveDeviceB.clickAct('ex-note-del', eveCurlIdx);
  assert.equal(eveDeviceB.toastEl.textContent, '已删除动作笔记', 'delete succeeds honestly against unseen +5m unrelated tombstones');
  const eveSrvAfterDel = await eveHttpStore.get('app/profile');
  const eveCurlAfter = eveSrvAfterDel.exNotes?.['二头弯举'];
  assert.ok(!eveCurlAfter || eveCurlAfter.text === '', 'server GET /api/doc confirms 二头弯举 is deleted');
  assert.ok(eveCurlAfter.updatedAt > eveFutureTs + EX_NOTE_MAX_TOMBSTONES, 'commitStamp allocated inside preflight strictly exceeds all 2000 +5m tombstones');
});

test('client VM (Codex R2 P1 #3): two devices with legacy same-name timed exercises of different prescriptions preserve both DOM set drafts across exId adoption & remapping', async () => {
  // Legacy custom routine WITHOUT pre-persisted exIds containing TWO same-name timed exercises with different prescriptions!
  const legacyProfile = {
    sex: 'm', age: 28, height: 175, weight: 72, bf: 15,
    steps: 8000, exp: 'mid', stage: 'maintain',
    trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
    startDate: '2026-11-01', injuries: [], supps: [],
    guideDismissed: true, lang: 'zh',
    planSource: 'custom', scheduleMode: 'flexible', daysPerWeek: 3,
    customRoutines: [{
      id: 'rt_plank_pair',
      name: '核心双组',
      exercises: [
        { name: '平板支撑（秒）', sets: 2, lo: 30, hi: 30, timed: true, bw: true },
        { name: '平板支撑（秒）', sets: 3, lo: 60, hi: 60, timed: true, bw: true }
      ]
    }]
  };

  // Part A (Layer 1 — deterministic legacy migration IDs): shared server store, Device A & Device B hydrate independently
  const sharedStore = makeMemoryStore({ 'app/profile': legacyProfile });
  const deviceA = createVmApp({ uid: 'uSame', lang: 'zh', date: '2026-11-18', profile: legacyProfile, store: sharedStore });
  const domSetElsB = [
    { dataset: { set: '0.0.w' }, value: '12.5' },
    { dataset: { set: '0.0.r' }, value: '41' },
    { dataset: { set: '1.0.w' }, value: '25' },
    { dataset: { set: '1.0.r' }, value: '52' }
  ];
  const deviceB = createVmApp({
    uid: 'uSame', lang: 'zh', date: '2026-11-18', profile: legacyProfile, store: sharedStore,
    domQueryAll: sel => (sel === 'input[data-set]' ? domSetElsB : [])
  });

  // Both devices derive identical deterministic legacy exIds!
  const aIds = vm.runInContext('S.profile.customRoutines[0].exercises.map(e => e.exId)', deviceA.ctx);
  const bIds = vm.runInContext('S.profile.customRoutines[0].exercises.map(e => e.exId)', deviceB.ctx);
  assert.equal(aIds[0], bIds[0]);
  assert.equal(aIds[1], bIds[1]);
  assert.notEqual(aIds[0], aIds[1], 'same-name slots with different prescriptions get distinct deterministic exIds');

  // Device A saves a note first, persisting A's exIds to server
  await deviceA.clickAct('ex-note-open', 0);
  deviceA.liveInputs.set('ex-note-input-0', { value: 'A设备备注' });
  await deviceA.clickAct('ex-note-save', 0);
  deviceA.liveInputs.delete('ex-note-input-0');

  // Device B has 12.5 kg / 41 s and 25 kg / 52 s in DOM inputs before draft sync, then saves a note
  await deviceB.clickAct('ex-note-open', 0);
  deviceB.liveInputs.set('ex-note-input-0', { value: 'B设备备注' });
  await deviceB.clickAct('ex-note-save', 0);
  deviceB.liveInputs.delete('ex-note-input-0');

  assert.equal(vm.runInContext('getDraft(S.date, planFor(S.date)).exercises[0].sets[0].w', deviceB.ctx), '12.5');
  assert.equal(vm.runInContext('getDraft(S.date, planFor(S.date)).exercises[0].sets[0].r', deviceB.ctx), '41');
  assert.equal(vm.runInContext('getDraft(S.date, planFor(S.date)).exercises[1].sets[0].w', deviceB.ctx), '25');
  assert.equal(vm.runInContext('getDraft(S.date, planFor(S.date)).exercises[1].sets[0].r', deviceB.ctx), '52');

  // Part B (Layer 2 — active draft exId remapping): a fresh deviceB2 hydrates the UNMIGRATED legacyProfile
  // (missing exIds -> runtime synthesized provenance), then an older client persists DIFFERENT random exIds
  // (`ex_older_client_0` / `ex_older_client_1`) to the server before deviceB2 saves a note!
  const sharedStoreB = makeMemoryStore({ 'app/profile': legacyProfile });
  const deviceB2 = createVmApp({
    uid: 'uSameB', lang: 'zh', date: '2026-11-18', profile: legacyProfile, store: sharedStoreB,
    domQueryAll: sel => (sel === 'input[data-set]' ? domSetElsB : [])
  });
  const srvDoc = sharedStoreB.docs.get('app/profile');
  srvDoc.customRoutines[0].exercises[0].exId = 'ex_older_client_0';
  srvDoc.customRoutines[0].exercises[1].exId = 'ex_older_client_1';
  sharedStoreB.docs.set('app/profile', srvDoc);

  // deviceB2 saves a note -> reconciles its unpersisted synthesized exIds to ex_older_client_0 / ex_older_client_1 AND preserves BOTH drafts!
  await deviceB2.clickAct('ex-note-open', 0);
  deviceB2.liveInputs.set('ex-note-input-0', { value: 'B设备二次备注' });
  await deviceB2.clickAct('ex-note-save', 0);
  deviceB2.liveInputs.delete('ex-note-input-0');

  assert.equal(vm.runInContext('S.profile.customRoutines[0].exercises[0].exId', deviceB2.ctx), 'ex_older_client_0');
  assert.equal(vm.runInContext('S.profile.customRoutines[0].exercises[1].exId', deviceB2.ctx), 'ex_older_client_1');
  assert.equal(vm.runInContext('getDraft(S.date, planFor(S.date)).exercises[0].sets[0].w', deviceB2.ctx), '12.5');
  assert.equal(vm.runInContext('getDraft(S.date, planFor(S.date)).exercises[0].sets[0].r', deviceB2.ctx), '41');
  assert.equal(vm.runInContext('getDraft(S.date, planFor(S.date)).exercises[1].sets[0].w', deviceB2.ctx), '25');
  assert.equal(vm.runInContext('getDraft(S.date, planFor(S.date)).exercises[1].sets[0].r', deviceB2.ctx), '52');
  assert.match(deviceB2.appEl.innerHTML, /value="12\.5"/);
  assert.match(deviceB2.appEl.innerHTML, /value="41"/);
  assert.match(deviceB2.appEl.innerHTML, /value="25"/);
  assert.match(deviceB2.appEl.innerHTML, /value="52"/);
});

test('client VM (Codex R3 P1 #2): legacy pending queue without baseUpdatedAt behind exNotesPrunedThrough never resurrects on server and keeps text recoverable locally', async () => {
  const srvProfile = {
    sex: 'm', age: 28, height: 175, weight: 72, bf: 15,
    steps: 8000, exp: 'mid', stage: 'maintain',
    trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
    startDate: '2026-11-01', injuries: [], supps: [],
    guideDismissed: true, lang: 'zh',
    exNotesPrunedThrough: 5000
  };
  let commitCalls = 0;
  const app = createVmApp({
    uid: 'uLegPending',
    lang: 'zh',
    date: '2026-11-18',
    profile: srvProfile,
    days: { '2026-11-18': { date: '2026-11-18', override: 'pull', meals: [] } },
    storage: {
      // Pre-upgrade legacy pending format: NO hasBase, NO baseUpdatedAt!
      'bj-user:uLegPending:bj-exnotes-pending': JSON.stringify({
        '二头弯举': { text: '旧队列离线笔记', updatedAt: 1000 },
        '深蹲': { text: '', updatedAt: 1000 }
      })
    },
    storeHooks: {
      commit: async () => { commitCalls++; }
    }
  });

  // Verify missing baseUpdatedAt is NEVER coerced to 0!
  const parsed = vm.runInContext('readPendingExNotes()', app.ctx);
  assert.equal(parsed['二头弯举'].hasBase, false);
  assert.equal(parsed['二头弯举'].baseUpdatedAt, null);

  // Flush on reconnect -> must NOT write/resurrect compacted note on server!
  const ok = await vm.runInContext('flushPendingExNotes()', app.ctx);
  assert.equal(ok, true);
  assert.equal(commitCalls, 0, 'legacy compacted pending entries must not trigger server resurrection write');
  assert.equal(app.store.docs.get('app/profile').exNotes, undefined, 'server must not have resurrected 二头弯举');
  assert.equal(app.localStorage.getItem('bj-user:uLegPending:bj-exnotes-pending'), null, 'pending queue cleared');

  // Text is preserved locally in conflict store + open editor with visible conflict notice!
  const conflicts = JSON.parse(app.localStorage.getItem('bj-user:uLegPending:bj-exnotes-conflicts'));
  assert.equal(conflicts['二头弯举'].text, '旧队列离线笔记', 'non-empty legacy note preserved in recoverable conflict store');
  assert.equal(conflicts['深蹲'], undefined, 'legacy delete behind watermark dropped without conflict');
  assert.equal(app.toastEl.textContent, '笔记已在其他设备更新，已同步最新内容');
  assert.match(app.appEl.innerHTML, /旧队列离线笔记/);
  assert.match(app.appEl.innerHTML, /已在其他设备删除/);
});

test('client VM (Codex R3 P1 #3): distinct persisted exId replacing same-name slot at same index never inherits old exercise draft on note save', async () => {
  const initialProfile = {
    sex: 'm', age: 28, height: 175, weight: 72, bf: 15,
    steps: 8000, exp: 'mid', stage: 'maintain',
    trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
    startDate: '2026-11-01', injuries: [], supps: [],
    guideDismissed: true, lang: 'zh',
    planSource: 'custom', scheduleMode: 'flexible', daysPerWeek: 3,
    customRoutines: [{
      id: 'rt_plank_persisted',
      name: '核心稳态',
      exercises: [
        { exId: 'ex_persisted_id1', name: '平板支撑（秒）', sets: 2, lo: 30, hi: 30, timed: true, bw: true }
      ]
    }]
  };
  const domSetEls = [
    { dataset: { set: '0.0.w' }, value: '12.5' },
    { dataset: { set: '0.0.r' }, value: '41' }
  ];
  const sharedStore = makeMemoryStore({ 'app/profile': initialProfile });
  const app = createVmApp({
    uid: 'uPersisted',
    lang: 'zh',
    date: '2026-11-18',
    profile: initialProfile,
    store: sharedStore,
    domQueryAll: sel => (sel === 'input[data-set]' ? domSetEls : [])
  });

  // User types 12.5 kg / 41 s into persisted id1
  app.fireInput({ dataset: { set: '0.0.w' }, value: '12.5' });
  app.fireInput({ dataset: { set: '0.0.r' }, value: '41' });
  assert.equal(vm.runInContext('getDraft(S.date, planFor(S.date)).exercises[0].exId', app.ctx), 'ex_persisted_id1');

  // Server replaces slot 0 with a genuinely new persisted exercise id2 (same name & slot 0, different prescription 3x60s)
  const srvDoc = sharedStore.docs.get('app/profile');
  srvDoc.customRoutines[0].exercises = [
    { exId: 'ex_persisted_id2', name: '平板支撑（秒）', sets: 3, lo: 60, hi: 60, timed: true, bw: true }
  ];
  sharedStore.docs.set('app/profile', srvDoc);

  // User saves a note on slot 0 -> reconciles profile to id2 without remapping persisted id1 -> id2!
  await app.clickAct('ex-note-open', 0);
  app.liveInputs.set('ex-note-input-0', { value: '保持呼吸节奏' });
  await app.clickAct('ex-note-save', 0);
  app.liveInputs.delete('ex-note-input-0');

  assert.equal(vm.runInContext('S.profile.customRoutines[0].exercises[0].exId', app.ctx), 'ex_persisted_id2');
  const draftAfter = vm.runInContext('getDraft(S.date, planFor(S.date))', app.ctx);
  assert.equal(draftAfter.exercises[0].exId, 'ex_persisted_id2');
  assert.equal(draftAfter.exercises[0].sets[0].w, '', 'new persisted id2 must start blank (never inherit id1 weight)');
  assert.equal(draftAfter.exercises[0].sets[0].r, '', 'new persisted id2 must start blank (never inherit id1 duration)');
  assert.doesNotMatch(app.appEl.innerHTML, /value="12\.5"/);
  assert.doesNotMatch(app.appEl.innerHTML, /value="41"/);
});

test('client VM (Codex R3 P2 #4): background online flush preserves conflicting offline text with visible notice, honors equal-timestamp tombstone tie-break, and guards logout', async () => {
  // Repro A: offline edit vs newer remote edit on default background `online` flush + logout confirmation
  let failNetwork = true;
  let confirmReply = false;
  const appA = createVmApp({
    uid: 'uConflictA',
    lang: 'zh',
    date: '2026-11-18',
    days: { '2026-11-18': { date: '2026-11-18', override: 'pull', meals: [] } },
    confirmImpl: () => confirmReply,
    storeHooks: {
      commit: async () => {
        if (failNetwork) {
          const e = new Error('offline');
          e.code = 'network';
          throw e;
        }
      }
    }
  });
  const curlIdxA = vm.runInContext('planFor(S.date).ex.findIndex(e => e.name === "二头弯举")', appA.ctx);
  await appA.clickAct('ex-note-open', curlIdxA);
  appA.liveInputs.set(`ex-note-input-${curlIdxA}`, { value: '我的离线动作心得' });
  await appA.clickAct('ex-note-save', curlIdxA);
  appA.liveInputs.delete(`ex-note-input-${curlIdxA}`);
  const pendingA = JSON.parse(appA.localStorage.getItem('bj-user:uConflictA:bj-exnotes-pending'));
  const tLocalA = pendingA['二头弯举'].updatedAt;

  // Server receives a newer remote edit on 二头弯举
  const srvA = appA.store.docs.get('app/profile');
  srvA.exNotes = { '二头弯举': { text: '另一台设备的新笔记', updatedAt: tLocalA + 5000 } };
  appA.store.docs.set('app/profile', srvA);

  // Trigger default background `window` online flush (no explicit options!)
  failNetwork = false;
  for (const fn of appA.winListeners.online || []) fn();
  await new Promise(r => setTimeout(r, 30));

  assert.equal(appA.store.docs.get('app/profile').exNotes['二头弯举'].text, '另一台设备的新笔记', 'newer remote note stays authoritative');
  assert.equal(appA.localStorage.getItem('bj-user:uConflictA:bj-exnotes-pending'), null, 'pending cleared after moving to conflict store');
  const savedConflictA = JSON.parse(appA.localStorage.getItem('bj-user:uConflictA:bj-exnotes-conflicts'));
  assert.equal(savedConflictA['二头弯举'].text, '我的离线动作心得', 'offline text preserved in recoverable conflict store');
  assert.equal(savedConflictA['二头弯举'].serverText, '另一台设备的新笔记');
  assert.equal(appA.toastEl.textContent, '笔记已在其他设备更新，已同步最新内容', 'background online flush must fire visible conflict notice');
  assert.match(appA.appEl.innerHTML, /我的离线动作心得/, 'editor pre-populated with preserved draft');
  assert.match(appA.appEl.innerHTML, /另一台设备的新笔记/, 'conflict banner shows latest server note');

  // Unresolved conflict draft warns on Sign Out!
  confirmReply = false;
  await appA.clickAct('logout');
  assert.equal(appA.prompts.length, 1, 'logout prompts before discarding unresolved conflict draft');
  assert.equal(appA.getLogoutCalls(), 0);
  assert.ok(appA.localStorage.getItem('bj-user:uConflictA:bj-exnotes-conflicts'), 'cancel keeps conflict draft intact');

  // Re-saving from the open conflict editor commits cleanly on top of the synced server base and clears conflict!
  appA.liveInputs.set(`ex-note-input-${curlIdxA}`, { value: '合并后的最终笔记' });
  await appA.clickAct('ex-note-save', curlIdxA);
  appA.liveInputs.delete(`ex-note-input-${curlIdxA}`);
  assert.equal(appA.toastEl.textContent, '已保存动作笔记');
  assert.equal(appA.localStorage.getItem('bj-user:uConflictA:bj-exnotes-conflicts'), null);
  assert.equal(appA.store.docs.get('app/profile').exNotes['二头弯举'].text, '合并后的最终笔记');

  // Repro B: offline non-empty edit at exact timestamp T vs remote tombstone { text: "", updatedAt: T }
  // Equal-timestamp tombstone MUST win without re-stamping, leave server deleted, preserve local draft & notify!
  let commitCallsB = 0;
  const equalT = Date.now() + 10_000;
  const appB = createVmApp({
    uid: 'uConflictB',
    lang: 'en',
    date: '2026-11-18',
    days: { '2026-11-18': { date: '2026-11-18', override: 'pull', meals: [] } },
    profile: {
      sex: 'm', age: 28, height: 175, weight: 72, bf: 15,
      steps: 8000, exp: 'mid', stage: 'maintain',
      trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-11-01', injuries: [], supps: [],
      guideDismissed: true, lang: 'en',
      exNotes: { '二头弯举': { text: '', updatedAt: equalT } }
    },
    storage: {
      'bj-user:uConflictB:bj-exnotes-pending': JSON.stringify({
        '二头弯举': {
          text: 'equal-ts offline edit',
          updatedAt: equalT,
          hasBase: true,
          baseExists: false,
          baseUpdatedAt: 0,
          baseText: ''
        }
      })
    },
    storeHooks: {
      commit: async () => { commitCallsB++; }
    }
  });

  await vm.runInContext('flushPendingExNotes()', appB.ctx);
  assert.equal(commitCallsB, 0, 'equal-timestamp tombstone tie-break must NOT re-stamp or revive on server');
  assert.equal(appB.store.docs.get('app/profile').exNotes['二头弯举'].text, '', 'server note stays deleted');
  assert.equal(appB.store.docs.get('app/profile').exNotes['二头弯举'].updatedAt, equalT);
  const savedConflictB = JSON.parse(appB.localStorage.getItem('bj-user:uConflictB:bj-exnotes-conflicts'));
  assert.equal(savedConflictB['二头弯举'].text, 'equal-ts offline edit', 'losing edit preserved in conflict store');
  assert.equal(appB.toastEl.textContent, 'Note was updated on another device; synced latest version');
  assert.match(appB.appEl.innerHTML, /equal-ts offline edit/);
  assert.match(appB.appEl.innerHTML, /Deleted on another device/);
});

test('client VM (Codex R4 P1 #1): server-rejected Save (doc_quota) preserves revised conflict draft in localStorage & editor and keeps logout unsynced guard active', async () => {
  let rejectQuota = true;
  let confirmReply = false;
  const app = createVmApp({
    uid: 'uQuota',
    lang: 'zh',
    date: '2026-11-18',
    days: { '2026-11-18': { date: '2026-11-18', override: 'pull', meals: [] } },
    profile: {
      sex: 'm', age: 28, height: 175, weight: 72, bf: 15,
      steps: 8000, exp: 'mid', stage: 'maintain',
      trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-11-01', injuries: [], supps: [],
      guideDismissed: true, lang: 'zh',
      exNotes: { '二头弯举': { text: '服务器最新笔记', updatedAt: 5000 } }
    },
    storage: {
      'bj-user:uQuota:bj-exnotes-conflicts': JSON.stringify({
        '二头弯举': { text: '原始离线冲突笔记', serverText: '服务器最新笔记', updatedAt: 4000 }
      })
    },
    confirmImpl: () => confirmReply,
    storeHooks: {
      commit: async () => {
        if (rejectQuota) {
          const err = new Error('doc_quota');
          err.code = 'doc_quota';
          throw err;
        }
      }
    }
  });
  vm.runInContext('S.exNoteConflicts = readExNoteConflicts(); render();', app.ctx);
  const curlIdx = vm.runInContext('planFor(S.date).ex.findIndex(e => e.name === "二头弯举")', app.ctx);
  assert.match(app.appEl.innerHTML, /原始离线冲突笔记/, 'conflict editor opens with original conflict draft');

  // User revises the recovered conflict note and clicks Save -> server rejects with 4xx doc_quota!
  app.fireInput({ dataset: { exNoteIdx: String(curlIdx) }, value: '修改后的重要冲突笔记' });
  app.liveInputs.set(`ex-note-input-${curlIdx}`, { value: '修改后的重要冲突笔记' });
  await app.clickAct('ex-note-save', curlIdx);
  app.liveInputs.delete(`ex-note-input-${curlIdx}`);

  // Revised draft MUST survive in both S.exNoteConflicts, localStorage, and the open inline editor!
  const storedConflicts = JSON.parse(app.localStorage.getItem('bj-user:uQuota:bj-exnotes-conflicts'));
  assert.equal(storedConflicts['二头弯举'].text, '修改后的重要冲突笔记', 'revised conflict text persisted in localStorage after doc_quota rejection');
  assert.equal(vm.runInContext('S.exNoteConflicts["二头弯举"].text', app.ctx), '修改后的重要冲突笔记');
  assert.equal(vm.runInContext('S.exNoteDrafts["二头弯举"]', app.ctx), '修改后的重要冲突笔记');
  assert.equal(vm.runInContext('hasUnsyncedExNotes()', app.ctx), true, 'logout guard still sees unsynced conflict draft');
  assert.match(app.appEl.innerHTML, new RegExp(`id="ex-note-input-${curlIdx}"`), 'inline editor remains open after rejected Save');
  assert.match(app.appEl.innerHTML, /修改后的重要冲突笔记/);
  assert.equal(app.localStorage.getItem('bj-user:uQuota:bj-exnotes-pending'), null, 'non-retryable pending op cleared cleanly');

  // Logout MUST still prompt user before discarding the preserved conflict draft!
  confirmReply = false;
  await app.clickAct('logout');
  assert.equal(app.prompts.length, 1, 'logout prompts when revised conflict draft survived doc_quota');
  assert.equal(app.getLogoutCalls(), 0);
  assert.ok(app.localStorage.getItem('bj-user:uQuota:bj-exnotes-conflicts'), 'canceling logout preserves revised conflict draft');

  // Once server accepts Save, conflict is confirmed and cleared cleanly!
  rejectQuota = false;
  app.liveInputs.set(`ex-note-input-${curlIdx}`, { value: '修改后的重要冲突笔记' });
  await app.clickAct('ex-note-save', curlIdx);
  app.liveInputs.delete(`ex-note-input-${curlIdx}`);
  assert.equal(app.toastEl.textContent, '已保存动作笔记');
  assert.equal(app.localStorage.getItem('bj-user:uQuota:bj-exnotes-conflicts'), null, 'conflict cleared only after server confirms Save');
  assert.equal(vm.runInContext('hasUnsyncedExNotes()', app.ctx), false);
  assert.equal(app.store.docs.get('app/profile').exNotes['二头弯举'].text, '修改后的重要冲突笔记');
});

test('client VM (Codex R4 P1 #2): already-persisted ex_leg_ ID loaded from stored JSON never remaps to distinct replacement exId even with identical slot and full prescription', async () => {
  // Step 1: Migrate a legacy routine to deterministic ex_leg_ ID and persist that normalized profile to server!
  const legacyRaw = {
    sex: 'm', age: 28, height: 175, weight: 72, bf: 15,
    steps: 8000, exp: 'mid', stage: 'maintain',
    trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
    startDate: '2026-11-01', injuries: [], supps: [],
    guideDismissed: true, lang: 'zh',
    planSource: 'custom', scheduleMode: 'flexible', daysPerWeek: 3,
    customRoutines: [{
      id: 'rt_leg_persisted',
      name: '核心稳态',
      exercises: [
        { name: '平板支撑（秒）', sets: 2, lo: 30, hi: 30, timed: true, bw: true, restSec: 60, inc: 0 }
      ]
    }]
  };
  const migratorApp = createVmApp({ uid: 'uMig', lang: 'zh', date: '2026-11-18', profile: legacyRaw });
  const persistedLegProfile = JSON.parse(JSON.stringify(vm.runInContext('S.profile', migratorApp.ctx)));
  const persistedLegId = persistedLegProfile.customRoutines[0].exercises[0].exId;
  assert.match(persistedLegId, /^ex_leg_[a-z0-9]{12}$/, 'migrated profile carries ex_leg_ ID in stored JSON');

  // Step 2: Load a FRESH client directly from that stored JSON (where ex_leg_ was ALREADY persisted!)
  const sharedStore = makeMemoryStore({ 'app/profile': persistedLegProfile });
  const domSetEls = [
    { dataset: { set: '0.0.w' }, value: '12.5' },
    { dataset: { set: '0.0.r' }, value: '41' }
  ];
  const freshClient = createVmApp({
    uid: 'uFreshLeg',
    lang: 'zh',
    date: '2026-11-18',
    profile: persistedLegProfile,
    store: sharedStore,
    domQueryAll: sel => (sel === 'input[data-set]' ? domSetEls : [])
  });
  freshClient.fireInput({ dataset: { set: '0.0.w' }, value: '12.5' });
  freshClient.fireInput({ dataset: { set: '0.0.r' }, value: '41' });
  assert.equal(vm.runInContext('getDraft(S.date, planFor(S.date)).exercises[0].exId', freshClient.ctx), persistedLegId);

  // Step 3: Server replaces slot 0 with a distinct persisted exId having the EXACT SAME slot & full prescription!
  const srvDoc = sharedStore.docs.get('app/profile');
  srvDoc.customRoutines[0].exercises = [
    { exId: 'ex_brand_new_slot0', name: '平板支撑（秒）', sets: 2, lo: 30, hi: 30, timed: true, bw: true, restSec: 60, inc: 0 }
  ];
  sharedStore.docs.set('app/profile', srvDoc);

  // Step 4: Fresh client saves a note -> MUST NOT falsely remap already-persisted ex_leg_ ID onto ex_brand_new_slot0!
  await freshClient.clickAct('ex-note-open', 0);
  freshClient.liveInputs.set('ex-note-input-0', { value: '收紧腹部' });
  await freshClient.clickAct('ex-note-save', 0);
  freshClient.liveInputs.delete('ex-note-input-0');

  assert.equal(vm.runInContext('S.profile.customRoutines[0].exercises[0].exId', freshClient.ctx), 'ex_brand_new_slot0');
  const draftAfter = vm.runInContext('getDraft(S.date, planFor(S.date))', freshClient.ctx);
  assert.equal(draftAfter.exercises[0].exId, 'ex_brand_new_slot0');
  assert.equal(draftAfter.exercises[0].sets[0].w, '', 'replacement exercise must start blank (never inherit retired persisted ex_leg_ weight)');
  assert.equal(draftAfter.exercises[0].sets[0].r, '', 'replacement exercise must start blank (never inherit retired persisted ex_leg_ duration)');
  assert.doesNotMatch(freshClient.appEl.innerHTML, /value="12\.5"/);
  assert.doesNotMatch(freshClient.appEl.innerHTML, /value="41"/);
});

test('client VM (Codex R4 P2 #3): two same-name exercises on Today render at most one note editor per canonical key and synchronize shared draft across card switches and Save', async () => {
  const dupProfile = {
    sex: 'm', age: 28, height: 175, weight: 72, bf: 15,
    steps: 8000, exp: 'mid', stage: 'maintain',
    trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
    startDate: '2026-11-01', injuries: [], supps: [],
    guideDismissed: true, lang: 'zh',
    planSource: 'custom', scheduleMode: 'flexible', daysPerWeek: 3,
    customRoutines: [{
      id: 'rt_dup_plank',
      name: '核心双组',
      exercises: [
        { exId: 'ex_plank_a', name: '平板支撑（秒）', sets: 2, lo: 30, hi: 30, timed: true, bw: true },
        { exId: 'ex_plank_b', name: '平板支撑（秒）', sets: 3, lo: 60, hi: 60, timed: true, bw: true }
      ]
    }],
    exNotes: { '平板支撑（秒）': { text: '服务器旧版笔记', updatedAt: 5000 } }
  };
  const app = createVmApp({
    uid: 'uDupCards',
    lang: 'zh',
    date: '2026-11-18',
    profile: dupProfile,
    storage: {
      'bj-user:uDupCards:bj-exnotes-conflicts': JSON.stringify({
        '平板支撑（秒）': { text: '冲突恢复初始草稿', serverText: '服务器旧版笔记', updatedAt: 4000 }
      })
    }
  });
  vm.runInContext('S.exNoteConflicts = readExNoteConflicts(); render();', app.ctx);

  // At most ONE textarea and ONE Save button render for canonical key '平板支撑（秒）' (defaulting to card 0)!
  const taMatches1 = app.appEl.innerHTML.match(/<textarea\b[^>]*class="ex-note-ta"/g) || [];
  const saveMatches1 = app.appEl.innerHTML.match(/data-act="ex-note-save"/g) || [];
  assert.equal(taMatches1.length, 1, 'must render at most one note textarea per canonical key on conflict');
  assert.equal(saveMatches1.length, 1, 'must render at most one Save button per canonical key on conflict');
  assert.match(app.appEl.innerHTML, /id="ex-note-input-0"/, 'defaults to first matching card');
  assert.doesNotMatch(app.appEl.innerHTML, /id="ex-note-input-1"/, 'second same-name card does not render duplicate textarea');

  // Edit textarea on card 0 -> updates shared S.exNoteDrafts['平板支撑（秒）']
  app.fireInput({ dataset: { exNoteIdx: '0' }, value: '在第一张卡编辑的新笔记' });
  app.liveInputs.set('ex-note-input-0', { value: '在第一张卡编辑的新笔记' });

  // Clicking Edit on card 1 moves the single editor to card 1 WHILE preserving the edited draft!
  await app.clickAct('ex-note-open', 1);
  app.liveInputs.delete('ex-note-input-0');
  const taMatches2 = app.appEl.innerHTML.match(/<textarea\b[^>]*class="ex-note-ta"/g) || [];
  assert.equal(taMatches2.length, 1, 'moving editor to second same-name card keeps exactly one textarea');
  assert.doesNotMatch(app.appEl.innerHTML, /id="ex-note-input-0"/);
  assert.match(app.appEl.innerHTML, /id="ex-note-input-1"/);
  assert.match(app.appEl.innerHTML, /在第一张卡编辑的新笔记/, 'shared edited draft preserved when moving editor to card 1');

  // Clicking Save on card 1 commits the authoritative synchronized draft (NOT stale pre-edit text!)
  await app.clickAct('ex-note-save', 1);
  assert.equal(app.toastEl.textContent, '已保存动作笔记');
  assert.equal(app.store.docs.get('app/profile').exNotes['平板支撑（秒）'].text, '在第一张卡编辑的新笔记');
  assert.equal(app.localStorage.getItem('bj-user:uDupCards:bj-exnotes-conflicts'), null);
});

test('client VM (Codex R5 P1 #1): in-flight Save locks textarea/input and preserves mid-flight draftSeq edits on both delayed success and doc_quota rejection with logout guard', async () => {
  // Part A: delayed Save SUCCESS while mid-flight draft changes programmatically -> newer draft stays open & guards logout!
  let releaseCommitA;
  let commitStartedResolveA;
  const commitStartedA = new Promise(r => { commitStartedResolveA = r; });
  const commitGateA = new Promise(r => { releaseCommitA = r; });
  let confirmReplyA = false;
  const appA = createVmApp({
    uid: 'uFlightOk',
    lang: 'zh',
    date: '2026-11-18',
    days: { '2026-11-18': { date: '2026-11-18', override: 'pull', meals: [] } },
    profile: {
      sex: 'm', age: 28, height: 175, weight: 72, bf: 15,
      steps: 8000, exp: 'mid', stage: 'maintain',
      trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-11-01', injuries: [], supps: [],
      guideDismissed: true, lang: 'zh',
      exNotes: { '二头弯举': { text: '服务器旧笔记', updatedAt: 5000 } }
    },
    storage: {
      'bj-user:uFlightOk:bj-exnotes-conflicts': JSON.stringify({
        '二头弯举': { text: '初始冲突草稿', serverText: '服务器旧笔记', updatedAt: 4000 }
      })
    },
    confirmImpl: () => confirmReplyA,
    storeHooks: {
      commit: async () => {
        commitStartedResolveA();
        await commitGateA;
      }
    }
  });
  vm.runInContext('S.exNoteConflicts = readExNoteConflicts(); render();', appA.ctx);
  const curlIdxA = vm.runInContext('planFor(S.date).ex.findIndex(e => e.name === "二头弯举")', appA.ctx);

  // Start Save on conflict draft -> commit pauses in flight
  appA.liveInputs.set(`ex-note-input-${curlIdxA}`, { value: '提交时的草稿' });
  const savePromiseA = appA.clickAct('ex-note-save', curlIdxA);
  await commitStartedA;

  // Layer A: textarea MUST be disabled + aria-busy="true" while Save is in flight, and input handler ignores busy key!
  assert.match(appA.appEl.innerHTML, new RegExp(`id="ex-note-input-${curlIdxA}"[^>]*disabled[^>]*aria-busy="true"`));
  appA.fireInput({ dataset: { exNoteIdx: String(curlIdxA) }, value: 'should be ignored while busy' });
  assert.equal(vm.runInContext('S.exNoteDrafts["二头弯举"]', appA.ctx), '提交时的草稿', 'input handler ignores events while key is busy');

  // Layer B: simulate a programmatic/pre-lock mid-flight draft change advancing draftSeq
  vm.runInContext('setExNoteDraft("二头弯举", "飞行中追加的新内容");', appA.ctx);

  // Now let Save succeed on the server
  releaseCommitA();
  await savePromiseA;
  appA.liveInputs.delete(`ex-note-input-${curlIdxA}`);

  assert.equal(appA.store.docs.get('app/profile').exNotes['二头弯举'].text, '提交时的草稿', 'server persisted submitted snapshot');
  assert.equal(vm.runInContext('S.exNoteDrafts["二头弯举"]', appA.ctx), '飞行中追加的新内容', 'newer post-submit draft must NOT be wiped on Save success');
  assert.match(appA.appEl.innerHTML, new RegExp(`id="ex-note-input-${curlIdxA}"`), 'editor stays open for newer post-submit draft');
  assert.match(appA.appEl.innerHTML, /飞行中追加的新内容/);
  assert.equal(vm.runInContext('hasUnsyncedExNotes()', appA.ctx), true, 'dirty post-submit open draft keeps logout guard active');
  confirmReplyA = false;
  await appA.clickAct('logout');
  assert.equal(appA.prompts.length, 1, 'logout prompts before discarding dirty post-submit edit');

  // Part B: delayed doc_quota REJECTION while mid-flight draft changes -> conflict store preserves NEWER draft (not older submit snapshot)!
  let releaseCommitB;
  let commitStartedResolveB;
  const commitStartedB = new Promise(r => { commitStartedResolveB = r; });
  const commitGateB = new Promise(r => { releaseCommitB = r; });
  const appB = createVmApp({
    uid: 'uFlightQuota',
    lang: 'zh',
    date: '2026-11-18',
    days: { '2026-11-18': { date: '2026-11-18', override: 'pull', meals: [] } },
    profile: {
      sex: 'm', age: 28, height: 175, weight: 72, bf: 15,
      steps: 8000, exp: 'mid', stage: 'maintain',
      trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-11-01', injuries: [], supps: [],
      guideDismissed: true, lang: 'zh',
      exNotes: { '二头弯举': { text: '服务器旧笔记', updatedAt: 5000 } }
    },
    storage: {
      'bj-user:uFlightQuota:bj-exnotes-conflicts': JSON.stringify({
        '二头弯举': { text: '初始冲突草稿', serverText: '服务器旧笔记', updatedAt: 4000 }
      })
    },
    storeHooks: {
      commit: async () => {
        commitStartedResolveB();
        await commitGateB;
        const err = new Error('doc_quota');
        err.code = 'doc_quota';
        throw err;
      }
    }
  });
  vm.runInContext('S.exNoteConflicts = readExNoteConflicts(); render();', appB.ctx);
  const curlIdxB = vm.runInContext('planFor(S.date).ex.findIndex(e => e.name === "二头弯举")', appB.ctx);

  appB.liveInputs.set(`ex-note-input-${curlIdxB}`, { value: '提交时旧版' });
  const savePromiseB = appB.clickAct('ex-note-save', curlIdxB);
  await commitStartedB;

  vm.runInContext('setExNoteDraft("二头弯举", "配额失败时保留的新版草稿");', appB.ctx);
  releaseCommitB();
  await savePromiseB;
  appB.liveInputs.delete(`ex-note-input-${curlIdxB}`);

  const conflictsB = JSON.parse(appB.localStorage.getItem('bj-user:uFlightQuota:bj-exnotes-conflicts'));
  assert.equal(conflictsB['二头弯举'].text, '配额失败时保留的新版草稿', 'doc_quota rejection preserves newer mid-flight draft in localStorage');
  assert.equal(vm.runInContext('S.exNoteDrafts["二头弯举"]', appB.ctx), '配额失败时保留的新版草稿');
  assert.equal(vm.runInContext('hasUnsyncedExNotes()', appB.ctx), true);
  assert.match(appB.appEl.innerHTML, /配额失败时保留的新版草稿/);
});

test('client VM (Codex R5 P1 #2): paused background flush doc_quota rejection settles only submitted Curl opId and preserves concurrently queued Squat pending note', async () => {
  let commitAttempt = 0;
  let releaseCurlFlush;
  let curlFlushStartedResolve;
  const curlFlushStarted = new Promise(r => { curlFlushStartedResolve = r; });
  const curlFlushGate = new Promise(r => { releaseCurlFlush = r; });

  const app = createVmApp({
    uid: 'uConcurrentQueue',
    lang: 'zh',
    date: '2026-11-18',
    days: { '2026-11-18': { date: '2026-11-18', override: 'legs', meals: [] } },
    storage: {
      'bj-user:uConcurrentQueue:bj-exnotes-pending': JSON.stringify({
        '二头弯举': {
          text: '离线弯举笔记',
          updatedAt: Date.now() - 1000,
          hasBase: true,
          baseExists: false,
          baseUpdatedAt: 0,
          baseText: '',
          opId: 'op_curl_initial'
        }
      })
    },
    storeHooks: {
      commit: async () => {
        commitAttempt++;
        if (commitAttempt === 1) {
          // 1st commit: Curl background flush -> pause, then fail with doc_quota!
          curlFlushStartedResolve();
          await curlFlushGate;
          const err = new Error('doc_quota');
          err.code = 'doc_quota';
          throw err;
        }
        // 2nd commit: Squat direct Save -> transient network error so Squat stays queued in pendingExNotes!
        const err = new Error('offline');
        err.code = 'network';
        throw err;
      }
    }
  });

  // Start background flushPendingExNotes() for queued Curl and pause inside its commit
  const flushPromise = vm.runInContext('flushPendingExNotes()', app.ctx);
  await curlFlushStarted;

  // While Curl flush is paused on the profile lock, user saves a brand-new note on Squat!
  const squatIdx = vm.runInContext('planFor(S.date).ex.findIndex(e => e.name === "深蹲")', app.ctx);
  assert.ok(squatIdx >= 0);
  await app.clickAct('ex-note-open', squatIdx);
  app.liveInputs.set(`ex-note-input-${squatIdx}`, { value: '深蹲架第6格并发队列笔记' });
  const squatSavePromise = app.clickAct('ex-note-save', squatIdx);
  // Squat is immediately written into live pendingExNotes with its own opId while waiting on locks["app/profile"]!
  const midPending = JSON.parse(app.localStorage.getItem('bj-user:uConcurrentQueue:bj-exnotes-pending'));
  assert.ok(midPending['二头弯举'] && midPending['深蹲'], 'both Curl and Squat exist in live pendingExNotes');
  assert.ok(midPending['深蹲'].opId && midPending['深蹲'].opId !== 'op_curl_initial');

  // Release Curl's paused flush (rejects with doc_quota), then await Squat's direct Save (fails with transient network error)
  releaseCurlFlush();
  await flushPromise;
  await squatSavePromise;
  app.liveInputs.delete(`ex-note-input-${squatIdx}`);

  // Curl MUST be preserved in exNoteConflicts, AND Squat MUST remain untouched in pendingExNotes!
  const conflictsAfter = JSON.parse(app.localStorage.getItem('bj-user:uConcurrentQueue:bj-exnotes-conflicts'));
  assert.equal(conflictsAfter['二头弯举']?.text, '离线弯举笔记', 'Curl moved cleanly to recoverable conflict store');
  const pendingAfter = JSON.parse(app.localStorage.getItem('bj-user:uConcurrentQueue:bj-exnotes-pending'));
  assert.equal(pendingAfter['二头弯举'], undefined, 'submitted Curl opId removed from pendingExNotes');
  assert.equal(pendingAfter['深蹲']?.text, '深蹲架第6格并发队列笔记', 'concurrently queued Squat note MUST survive Curl doc_quota rejection');
  assert.equal(pendingAfter['深蹲']?.opId, midPending['深蹲'].opId);
});

test('client VM (Codex R6 P1 #2): direct Save never runs general timestamp pruning on distinct-opId pending Delete, and flush surfaces explicit recoverable delete conflict', async () => {
  const futureTs = Date.now() + 5 * 60_000;
  let releaseSave;
  let saveCommitStartedResolve;
  const saveCommitStarted = new Promise(r => { saveCommitStartedResolve = r; });
  const saveGate = new Promise(r => { releaseSave = r; });
  let commitCount = 0;

  const app = createVmApp({
    uid: 'uDelConflict',
    lang: 'zh',
    date: '2026-11-18',
    days: { '2026-11-18': { date: '2026-11-18', override: 'pull', meals: [] } },
    profile: {
      sex: 'm', age: 28, height: 175, weight: 72, bf: 15,
      steps: 8000, exp: 'mid', stage: 'maintain',
      trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-11-01', injuries: [], supps: [],
      guideDismissed: true, lang: 'zh',
      exNotes: { '二头弯举': { text: '原始笔记', updatedAt: 100 } }
    },
    storeHooks: {
      commit: async () => {
        commitCount++;
        if (commitCount === 1) {
          saveCommitStartedResolve();
          await saveGate;
        }
      }
    }
  });
  // Seed an unseen +5m unrelated tombstone on the server so preflight advances direct Save's commitStamp to now + 5m + 1
  const srvBefore = app.store.docs.get('app/profile');
  srvBefore.exNotes.unrelated_del = { text: '', updatedAt: futureTs };
  app.store.docs.set('app/profile', srvBefore);

  const curlIdx = vm.runInContext('planFor(S.date).ex.findIndex(e => e.name === "二头弯举")', app.ctx);
  await app.clickAct('ex-note-open', curlIdx);
  app.liveInputs.set(`ex-note-input-${curlIdx}`, { value: '标签1更新的笔记' });
  const savePromise = app.clickAct('ex-note-save', curlIdx);
  await saveCommitStarted;

  // While direct Save is paused (commitStamp = now + 5m + 1), another tab writes a newer Curl Delete with distinct opId!
  const tab2DeleteTs = Date.now();
  const tab2Pending = {
    '二头弯举': {
      text: '',
      updatedAt: tab2DeleteTs,
      hasBase: true,
      baseExists: true,
      baseUpdatedAt: 100,
      baseText: '原始笔记',
      opId: 'op_tab2_delete'
    }
  };
  app.localStorage.setItem('bj-user:uDelConflict:bj-exnotes-pending', JSON.stringify(tab2Pending));

  // Release direct Save -> completes cleanly WITHOUT pruning the distinct-opId newer Delete from pendingExNotes!
  releaseSave();
  await savePromise;
  app.liveInputs.delete(`ex-note-input-${curlIdx}`);
  assert.equal(app.store.docs.get('app/profile').exNotes['二头弯举'].text, '标签1更新的笔记');
  assert.ok(app.store.docs.get('app/profile').exNotes['二头弯举'].updatedAt > futureTs);
  const pendingAfterDirectSave = JSON.parse(app.localStorage.getItem('bj-user:uDelConflict:bj-exnotes-pending'));
  assert.equal(pendingAfterDirectSave['二头弯举']?.opId, 'op_tab2_delete', 'direct Save must NOT prune newer distinct-opId pending Delete');

  // Subsequent flushPendingExNotes surfaces an explicit recoverable delete conflict instead of silently dropping it!
  await vm.runInContext('flushPendingExNotes()', app.ctx);
  assert.equal(app.localStorage.getItem('bj-user:uDelConflict:bj-exnotes-pending'), null, 'pending delete settled into conflict store');
  const delConflicts = JSON.parse(app.localStorage.getItem('bj-user:uDelConflict:bj-exnotes-conflicts'));
  assert.equal(delConflicts['二头弯举']?.isDeleteConflict, true, 'explicit delete conflict recorded in localStorage');
  assert.equal(delConflicts['二头弯举']?.serverText, '标签1更新的笔记');
  assert.equal(vm.runInContext('hasUnsyncedExNotes()', app.ctx), true, 'delete conflict guards logout');
  assert.equal(app.toastEl.textContent, '笔记已在其他设备更新，已同步最新内容');
  assert.match(app.appEl.innerHTML, /离线删除与其他设备的更新冲突/);
  assert.match(app.appEl.innerHTML, /data-act="ex-note-del"/);

  // User confirms deletion by tapping Delete note -> deletes cleanly on server and clears delete conflict!
  await app.clickAct('ex-note-del', curlIdx);
  assert.equal(app.toastEl.textContent, '已删除动作笔记');
  assert.equal(app.localStorage.getItem('bj-user:uDelConflict:bj-exnotes-conflicts'), null);
  assert.equal(app.store.docs.get('app/profile').exNotes['二头弯举'].text, '');
  assert.equal(vm.runInContext('hasUnsyncedExNotes()', app.ctx), false, 'confirmed delete conflict closes cleanly with zero leftover dirty draft');
  assert.doesNotMatch(app.appEl.innerHTML, new RegExp(`id="ex-note-input-${curlIdx}"`), 'editor stays closed after confirmed delete');
});

test('client VM (Codex R7 P1 #2): renewed remote edit during delete-conflict confirmation keeps isDeleteConflict with latest serverText instead of converting to stale text-edit conflict', async () => {
  const app = createVmApp({
    uid: 'uRenewDel',
    lang: 'zh',
    date: '2026-11-18',
    days: { '2026-11-18': { date: '2026-11-18', override: 'pull', meals: [] } },
    profile: {
      sex: 'm', age: 28, height: 175, weight: 72, bf: 15,
      steps: 8000, exp: 'mid', stage: 'maintain',
      trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-11-01', injuries: [], supps: [],
      guideDismissed: true, lang: 'zh',
      exNotes: { '二头弯举': { text: '旧版服务器笔记', updatedAt: 5000 } }
    },
    storage: {
      'bj-user:uRenewDel:bj-exnotes-conflicts': JSON.stringify({
        '二头弯举': { text: '', isDeleteConflict: true, serverText: '旧版服务器笔记', updatedAt: 4000 }
      })
    }
  });
  vm.runInContext('S.exNoteConflicts = readExNoteConflicts(); setExNoteDraft("二头弯举", "旧版服务器笔记"); render();', app.ctx);
  const curlIdx = vm.runInContext('planFor(S.date).ex.findIndex(e => e.name === "二头弯举")', app.ctx);

  // Another device updates the note on the server RIGHT BEFORE the user clicks Delete note!
  const srv = app.store.docs.get('app/profile');
  srv.exNotes['二头弯举'] = { text: '另一设备刚写的新笔记', updatedAt: 9000 };
  app.store.docs.set('app/profile', srv);

  // User clicks Delete note to confirm the delete conflict without typing anything
  await app.clickAct('ex-note-del', curlIdx);

  assert.equal(app.store.docs.get('app/profile').exNotes['二头弯举'].text, '另一设备刚写的新笔记', 'newer remote edit preserved on server');
  const storedConflict = JSON.parse(app.localStorage.getItem('bj-user:uRenewDel:bj-exnotes-conflicts'));
  assert.equal(storedConflict['二头弯举']?.isDeleteConflict, true, 'must stay an explicit delete conflict (never convert to stale text-edit conflict)');
  assert.equal(storedConflict['二头弯举']?.text, '', 'delete conflict text stays empty');
  assert.equal(storedConflict['二头弯举']?.serverText, '另一设备刚写的新笔记', 'delete conflict tracks newest authoritative serverText');
  assert.equal(vm.runInContext('S.exNoteDrafts["二头弯举"]', app.ctx), '另一设备刚写的新笔记', 'displayed draft synced to newest serverText');
  assert.equal(vm.runInContext('isDirtyExNoteDraft("二头弯举")', app.ctx), false, 'no false user text-edit dirty flag');
  assert.equal(vm.runInContext('hasUnsyncedExNotes()', app.ctx), true, 'active delete conflict still guards logout');
  assert.equal(app.toastEl.textContent, '笔记已在其他设备更新，已同步最新内容');
  assert.match(app.appEl.innerHTML, /离线删除与其他设备的更新冲突/);
  assert.match(app.appEl.innerHTML, /另一设备刚写的新笔记/);
});

test('client VM (Codex R7 P2 #3): offline Delete rejected with doc_quota on reconnect reconciles authoritative preflight server note and preserves delete conflict', async () => {
  let failMode = 'network';
  const app = createVmApp({
    uid: 'uOfflineDelQuota',
    lang: 'zh',
    date: '2026-11-18',
    days: { '2026-11-18': { date: '2026-11-18', override: 'pull', meals: [] } },
    profile: {
      sex: 'm', age: 28, height: 175, weight: 72, bf: 15,
      steps: 8000, exp: 'mid', stage: 'maintain',
      trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-11-01', injuries: [], supps: [],
      guideDismissed: true, lang: 'zh',
      exNotes: { '二头弯举': { text: '服务器上的有效笔记', updatedAt: 5000 } }
    },
    storeHooks: {
      commit: async () => {
        if (failMode === 'network') {
          const e = new Error('offline');
          e.code = 'network';
          throw e;
        }
        if (failMode === 'doc_quota') {
          const e = new Error('doc_quota');
          e.code = 'doc_quota';
          throw e;
        }
      }
    }
  });
  const curlIdx = vm.runInContext('planFor(S.date).ex.findIndex(e => e.name === "二头弯举")', app.ctx);

  // Step 1: Delete active note while offline -> optimistic S.profile locally clears it while server still holds it!
  await app.clickAct('ex-note-open', curlIdx);
  await app.clickAct('ex-note-del', curlIdx);
  assert.equal(vm.runInContext('getExNoteText(S.profile, "二头弯举")', app.ctx), '', 'optimistic local profile cleared note while offline');
  assert.equal(app.store.docs.get('app/profile').exNotes['二头弯举'].text, '服务器上的有效笔记', 'server still holds active note');
  assert.ok(app.localStorage.getItem('bj-user:uOfflineDelQuota:bj-exnotes-pending'), 'offline delete queued in pendingExNotes');

  // Step 2: Reconnect and inject doc_quota on POST /api/doc-commit during flushPendingExNotes()
  failMode = 'doc_quota';
  const ok = await vm.runInContext('flushPendingExNotes()', app.ctx);
  assert.equal(ok, false);

  // S.profile MUST reconcile back to authoritative preflight server note, and delete conflict MUST be recorded!
  assert.equal(vm.runInContext('getExNoteText(S.profile, "二头弯举")', app.ctx), '服务器上的有效笔记', 'S.profile reconciled from authoritative preflight server state');
  const conflicts = JSON.parse(app.localStorage.getItem('bj-user:uOfflineDelQuota:bj-exnotes-conflicts'));
  assert.equal(conflicts['二头弯举']?.isDeleteConflict, true, 'delete conflict preserved from authoritative server state');
  assert.equal(conflicts['二头弯举']?.serverText, '服务器上的有效笔记');
  assert.equal(app.localStorage.getItem('bj-user:uOfflineDelQuota:bj-exnotes-pending'), null, 'rejected op settled from pendingExNotes after recording conflict');
  assert.equal(vm.runInContext('hasUnsyncedExNotes()', app.ctx), true, 'logout guard stays active for rejected offline delete');
  assert.match(app.appEl.innerHTML, /离线删除与其他设备的更新冲突/);
  assert.match(app.appEl.innerHTML, /服务器上的有效笔记/);
});

test('client VM (Codex R8 P1 #1): background flush doc_quota rejection and remote conflicts never overwrite user-typed S.exNoteDrafts[k] (typed during OR before flush)', async () => {
  // Part A: offline Delete -> paused background flush -> user opens editor & types DURING paused flush -> doc_quota rejection!
  let failModeA = 'network';
  let flushCommitStartedResolveA;
  const flushCommitStartedA = new Promise(r => { flushCommitStartedResolveA = r; });
  let releaseFlushCommitA;
  const flushCommitGateA = new Promise(r => { releaseFlushCommitA = r; });

  const appA = createVmApp({
    uid: 'uBgDraftDuring',
    lang: 'zh',
    date: '2026-11-18',
    days: { '2026-11-18': { date: '2026-11-18', override: 'pull', meals: [] } },
    profile: {
      sex: 'm', age: 28, height: 175, weight: 72, bf: 15,
      steps: 8000, exp: 'mid', stage: 'maintain',
      trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-11-01', injuries: [], supps: [],
      guideDismissed: true, lang: 'zh',
      exNotes: { '二头弯举': { text: '服务器原有笔记', updatedAt: 5000 } }
    },
    storeHooks: {
      commit: async () => {
        if (failModeA === 'network') {
          const e = new Error('offline');
          e.code = 'network';
          throw e;
        }
        flushCommitStartedResolveA();
        await flushCommitGateA;
        const e = new Error('doc_quota');
        e.code = 'doc_quota';
        throw e;
      }
    }
  });
  const curlIdxA = vm.runInContext('planFor(S.date).ex.findIndex(e => e.name === "二头弯举")', appA.ctx);

  // Offline Delete -> card now shows no note, delete queued
  await appA.clickAct('ex-note-open', curlIdxA);
  await appA.clickAct('ex-note-del', curlIdxA);
  assert.equal(vm.runInContext('getExNoteText(S.profile, "二头弯举")', appA.ctx), '');

  // Reconnect & start background flushPendingExNotes(), pause commit after preflight read
  failModeA = 'doc_quota';
  const flushPromiseA = vm.runInContext('flushPendingExNotes()', appA.ctx);
  await flushCommitStartedA;

  // User opens note editor and types brand-new text WHILE background Delete flush is paused!
  await appA.clickAct('ex-note-open', curlIdxA);
  appA.fireInput({ dataset: { exNoteIdx: String(curlIdxA) }, value: '用户刚刚新写的重要草稿' });

  // Background Delete hits doc_quota -> restores server note + stores delete conflict WITHOUT overwriting user's draft!
  releaseFlushCommitA();
  await flushPromiseA;
  vm.runInContext('render();', appA.ctx);

  assert.equal(vm.runInContext('getExNoteText(S.profile, "二头弯举")', appA.ctx), '服务器原有笔记');
  assert.equal(vm.runInContext('S.exNoteConflicts["二头弯举"]?.isDeleteConflict', appA.ctx), true);
  assert.equal(vm.runInContext('S.exNoteDrafts["二头弯举"]', appA.ctx), '用户刚刚新写的重要草稿', 'doc_quota rejection must NOT overwrite newly typed draft during paused flush');
  assert.match(appA.appEl.innerHTML, /用户刚刚新写的重要草稿/, 're-render keeps user draft intact in textarea');
  assert.match(appA.appEl.innerHTML, /服务器原有笔记/, 'conflict banner still displays authoritative server note');

  // Part B: user types unsaved draft BEFORE background flush starts, then normal remote conflict occurs (both delete-conflict & edit-conflict)!
  const appB = createVmApp({
    uid: 'uBgDraftBefore',
    lang: 'zh',
    date: '2026-11-18',
    days: { '2026-11-18': { date: '2026-11-18', override: 'pull', meals: [] } },
    profile: {
      sex: 'm', age: 28, height: 175, weight: 72, bf: 15,
      steps: 8000, exp: 'mid', stage: 'maintain',
      trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-11-01', injuries: [], supps: [],
      guideDismissed: true, lang: 'zh',
      exNotes: { '二头弯举': { text: '其他设备更新的笔记', updatedAt: 9000 } }
    },
    storage: {
      'bj-user:uBgDraftBefore:bj-exnotes-pending': JSON.stringify({
        '二头弯举': {
          text: '',
          updatedAt: 6000,
          hasBase: true,
          baseExists: true,
          baseUpdatedAt: 5000,
          baseText: '旧笔记',
          opId: 'op_old_del_before'
        }
      })
    }
  });
  const curlIdxB = vm.runInContext('planFor(S.date).ex.findIndex(e => e.name === "二头弯举")', appB.ctx);
  await appB.clickAct('ex-note-open', curlIdxB);
  appB.fireInput({ dataset: { exNoteIdx: String(curlIdxB) }, value: '刷新前就写好的未保存草稿' });

  await vm.runInContext('flushPendingExNotes()', appB.ctx);
  vm.runInContext('render();', appB.ctx);

  assert.equal(vm.runInContext('S.exNoteConflicts["二头弯举"]?.isDeleteConflict', appB.ctx), true);
  assert.equal(vm.runInContext('S.exNoteDrafts["二头弯举"]', appB.ctx), '刷新前就写好的未保存草稿', 'remote conflict must NOT overwrite draft typed before flush started');
  assert.match(appB.appEl.innerHTML, /刷新前就写好的未保存草稿/);
});

test('client VM (Codex R9 P1 #1): untouched open editor receives recovered conflict draft, while deliberately typed or cleared input is preserved', async () => {
  // Part A: queued offline edit vs newer remote deletion -> user taps + Add note WITHOUT typing while flush reads profile ->
  // conflict MUST populate the recovered offline note into the open textarea (not leave it blank!), and clicking Save persists it!
  let readStartedResolveA;
  const readStartedA = new Promise(r => { readStartedResolveA = r; });
  let releaseReadA;
  const readGateA = new Promise(r => { releaseReadA = r; });
  let pauseOnceA = true;

  const appA = createVmApp({
    uid: 'uUntouchedAdd',
    lang: 'zh',
    date: '2026-11-18',
    days: { '2026-11-18': { date: '2026-11-18', override: 'pull', meals: [] } },
    profile: {
      sex: 'm', age: 28, height: 175, weight: 72, bf: 15,
      steps: 8000, exp: 'mid', stage: 'maintain',
      trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-11-01', injuries: [], supps: [],
      guideDismissed: true, lang: 'zh',
      exNotes: { '二头弯举': { text: '', updatedAt: 9000 } }
    },
    storage: {
      'bj-user:uUntouchedAdd:bj-exnotes-pending': JSON.stringify({
        '二头弯举': {
          text: '离线保存的重要动作笔记',
          updatedAt: 6000,
          hasBase: true,
          baseExists: true,
          baseUpdatedAt: 5000,
          baseText: '旧笔记',
          opId: 'op_offline_edit_r9a'
        }
      })
    },
    storeHooks: {
      get: async path => {
        if (pauseOnceA && path === 'app/profile') {
          pauseOnceA = false;
          readStartedResolveA();
          await readGateA;
        }
      }
    }
  });
  const curlIdxA = vm.runInContext('planFor(S.date).ex.findIndex(e => e.name === "二头弯举")', appA.ctx);

  const flushPromiseA = vm.runInContext('flushPendingExNotes()', appA.ctx);
  await readStartedA;

  // Tap + Add note without typing anything
  await appA.clickAct('ex-note-open', curlIdxA);
  assert.equal(vm.runInContext('S.exNoteDrafts["二头弯举"]', appA.ctx), '');
  assert.equal(vm.runInContext('S.exNoteDraftTouched["二头弯举"]', appA.ctx), false);

  releaseReadA();
  await flushPromiseA;

  assert.equal(vm.runInContext('S.exNoteConflicts["二头弯举"]?.text', appA.ctx), '离线保存的重要动作笔记');
  assert.equal(vm.runInContext('S.exNoteDrafts["二头弯举"]', appA.ctx), '离线保存的重要动作笔记', 'untouched blank editor MUST receive recovered conflict draft');
  assert.equal(vm.runInContext('S.exNoteDraftTouched["二头弯举"]', appA.ctx), false);
  assert.match(appA.appEl.innerHTML, /离线保存的重要动作笔记/);

  // Clicking Save immediately persists the recovered note instead of erasing it
  await appA.clickAct('ex-note-save', curlIdxA);
  assert.equal(appA.store.docs.get('app/profile')?.exNotes?.['二头弯举']?.text, '离线保存的重要动作笔记');
  assert.equal(vm.runInContext('Boolean(S.exNoteConflicts["二头弯举"])', appA.ctx), false);

  // Part B: untouched pre-filled Edit editor also receives recovered conflict text on background conflict
  const appB = createVmApp({
    uid: 'uUntouchedEdit',
    lang: 'zh',
    date: '2026-11-18',
    days: { '2026-11-18': { date: '2026-11-18', override: 'pull', meals: [] } },
    profile: {
      sex: 'm', age: 28, height: 175, weight: 72, bf: 15,
      steps: 8000, exp: 'mid', stage: 'maintain',
      trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-11-01', injuries: [], supps: [],
      guideDismissed: true, lang: 'zh',
      exNotes: { '二头弯举': { text: '远端最新笔记', updatedAt: 9000 } }
    },
    storage: {
      'bj-user:uUntouchedEdit:bj-exnotes-pending': JSON.stringify({
        '二头弯举': {
          text: '离线修订版本',
          updatedAt: 6000,
          hasBase: true,
          baseExists: true,
          baseUpdatedAt: 5000,
          baseText: '旧笔记',
          opId: 'op_offline_edit_r9b'
        }
      })
    }
  });
  const curlIdxB = vm.runInContext('planFor(S.date).ex.findIndex(e => e.name === "二头弯举")', appB.ctx);
  await appB.clickAct('ex-note-open', curlIdxB);
  assert.equal(vm.runInContext('S.exNoteDrafts["二头弯举"]', appB.ctx), '远端最新笔记');
  assert.equal(vm.runInContext('S.exNoteDraftTouched["二头弯举"]', appB.ctx), false);
  await vm.runInContext('flushPendingExNotes()', appB.ctx);
  assert.equal(vm.runInContext('S.exNoteDrafts["二头弯举"]', appB.ctx), '离线修订版本', 'untouched pre-filled Edit editor receives recovered conflict draft');

  // Part C: deliberately clearing existing text via input (S.exNoteDraftTouched === true) MUST be preserved across background conflict
  const appC = createVmApp({
    uid: 'uTouchedClear',
    lang: 'zh',
    date: '2026-11-18',
    days: { '2026-11-18': { date: '2026-11-18', override: 'pull', meals: [] } },
    profile: {
      sex: 'm', age: 28, height: 175, weight: 72, bf: 15,
      steps: 8000, exp: 'mid', stage: 'maintain',
      trainDays: [1, 3, 5], slot: 'eve', equipment: 'gym',
      startDate: '2026-11-01', injuries: [], supps: [],
      guideDismissed: true, lang: 'zh',
      exNotes: { '二头弯举': { text: '服务器现有笔记', updatedAt: 9000 } }
    },
    storage: {
      'bj-user:uTouchedClear:bj-exnotes-pending': JSON.stringify({
        '二头弯举': {
          text: '离线修订版本',
          updatedAt: 6000,
          hasBase: true,
          baseExists: true,
          baseUpdatedAt: 5000,
          baseText: '旧笔记',
          opId: 'op_offline_edit_r9c'
        }
      })
    }
  });
  const curlIdxC = vm.runInContext('planFor(S.date).ex.findIndex(e => e.name === "二头弯举")', appC.ctx);
  await appC.clickAct('ex-note-open', curlIdxC);
  appC.fireInput({ dataset: { exNoteIdx: String(curlIdxC) }, value: '' });
  assert.equal(vm.runInContext('S.exNoteDraftTouched["二头弯举"]', appC.ctx), true);
  await vm.runInContext('flushPendingExNotes()', appC.ctx);
  assert.equal(vm.runInContext('S.exNoteConflicts["二头弯举"]?.text', appC.ctx), '离线修订版本');
  assert.equal(vm.runInContext('S.exNoteDrafts["二头弯举"]', appC.ctx), '', 'deliberately cleared input MUST be preserved untouched');
});

/* ============ 4. Headless Chromium (390×844) + axe-core E2E Tests ============ */

test('headless Chromium (390×844): unlogged & already-logged exercise notes, cookie-only hydration, two-device convergence, zh/en & light/dark axe-core', { timeout: 120000 }, async t => {
  const pw = resolvePlaywright();
  if (!pw) {
    t.skip('Playwright/Chromium not installed in this environment');
    return;
  }

  const axeSource = fs.readFileSync(AXE_PATH, 'utf8');
  const srv = await startTestServer(t);
  const user = await registerUser(srv, 'e2e-notes@example.com', 'e2e-notes-strong-pass-123');

  const browser = await pw.chromium.launch({
    executablePath: pw.executablePath,
    headless: true,
    args: ['--no-sandbox']
  });
  t.after(async () => { await browser.close(); });

  async function assertCleanMobile(context, page, label) {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, `Horizontal overflow (${overflow}px) on ${label}`);
    const cdp = await context.newCDPSession(page);
    try {
      await cdp.send('Runtime.evaluate', { expression: axeSource, awaitPromise: false });
      const res = await cdp.send('Runtime.evaluate', {
        expression: `window.axe.run(document, {
          runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] },
          rules: { 'target-size': { enabled: true } }
        }).then(r => JSON.stringify(r.violations.map(v => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.map(n => n.target) }))))`,
        awaitPromise: true,
        returnByValue: true
      });
      const violations = JSON.parse(res.result.value);
      assert.deepEqual(violations, [], `Axe violations on ${label}: ${JSON.stringify(violations, null, 2)}`);
    } finally {
      await cdp.detach();
    }
  }

  // Initial profile setup on Pull day (includes 二头弯举 / Bicep Curl)
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-CN' });
    const page = await ctx.newPage();
    await page.goto(`${srv.base}/login.html?lang=zh`);
    await page.locator('#e').fill(user.email);
    await page.locator('#p').fill(user.password);
    await page.locator('#go').click();
    await page.locator('#setup').waitFor({ state: 'visible' });
    await page.locator('#f-age').fill('29');
    await page.locator('#f-height').fill('176');
    await page.locator('#f-weight').fill('72');
    await page.locator('#f-bf').fill('15');
    await page.locator('button[type="submit"]').click();
    await page.locator('nav#tabs').waitFor({ state: 'visible' });
    await page.evaluate(async () => {
      await updateProfile(p => { p.guideDismissed = true; p.trainDays = [1, 3, 5]; p.scheduleMode = 'fixed'; }, { quiet: true });
      await updateDay(todayStr(), d => { d.override = 'pull'; }, { quiet: true });
      render();
    });
    await ctx.close();
  }

  // Run full unlogged -> editor -> saved -> logged -> edit -> delete + axe-core checks in all 4 combinations
  for (const cfg of [
    { lang: 'zh', colorScheme: 'light', name: 'zh-light' },
    { lang: 'zh', colorScheme: 'dark', name: 'zh-dark' },
    { lang: 'en', colorScheme: 'light', name: 'en-light' },
    { lang: 'en', colorScheme: 'dark', name: 'en-dark' }
  ]) {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      locale: cfg.lang === 'en' ? 'en-US' : 'zh-CN',
      colorScheme: cfg.colorScheme
    });
    const page = await context.newPage();
    try {
      await page.goto(`${srv.base}/login.html?lang=${cfg.lang}`);
      await page.locator('#e').fill(user.email);
      await page.locator('#p').fill(user.password);
      await page.locator('#go').click();
      await page.locator('nav#tabs').waitFor({ state: 'visible' });
      await page.evaluate(async l => {
        await setLang(l, { persistProfile: false });
        await updateDay(todayStr(), d => { delete d.workout; d.override = 'pull'; }, { quiet: true });
        await updateProfile(p => {
          if (p.exNotes) {
            const next = Object.create(null);
            const now = Date.now() + 10000;
            for (const k of Object.keys(p.exNotes)) next[k] = { text: '', updatedAt: Math.max(now, (p.exNotes[k]?.updatedAt || 0) + 1) };
            p.exNotes = next;
          }
        }, { quiet: true });
        render();
      }, cfg.lang);

      const curlIdx = await page.evaluate(() => planFor(S.date).ex.findIndex(e => e.name === '二头弯举'));
      assert.ok(curlIdx >= 0);

      // Verify sibling structure (button NOT inside details/summary) & >=44x44 touch target
      const addBtn = page.locator(`#ex-note-add-${curlIdx}`);
      await addBtn.waitFor({ state: 'visible' });
      const siblingCheck = await page.evaluate(idx => {
        const btn = document.getElementById(`ex-note-add-${idx}`);
        const rect = btn.getBoundingClientRect();
        return {
          inDetails: !!btn.closest('details'),
          inSummary: !!btn.closest('summary'),
          w: rect.width,
          h: rect.height
        };
      }, curlIdx);
      assert.equal(siblingCheck.inDetails, false, 'note button must be sibling outside <details>');
      assert.equal(siblingCheck.inSummary, false, 'note button must never be inside <summary>');
      assert.ok(siblingCheck.w >= 44 && siblingCheck.h >= 44, `add button >=44x44 (${siblingCheck.w}x${siblingCheck.h})`);

      await assertCleanMobile(context, page, `${cfg.name} unlogged collapsed`);

      // Expand 姿势讲解 + type unsaved set input + unsaved video URL
      const detailsLoc = page.locator('details[data-cue="二头弯举"]');
      await detailsLoc.locator('summary').click();
      assert.equal(await detailsLoc.evaluate(el => el.open), true);
      await page.locator(`#w-${curlIdx}-0-w`).fill('12.5');
      await page.locator(`#w-${curlIdx}-0-r`).fill('10');
      await page.locator('#lib-二头弯举').fill('https://example.com/my-curl-clip');

      // Clicking + Exercise note opens editor WITHOUT collapsing <details>
      await addBtn.click();
      const ta = page.locator(`#ex-note-input-${curlIdx}`);
      await ta.waitFor({ state: 'visible' });
      assert.equal(await detailsLoc.evaluate(el => el.open), true, 'opening note editor must preserve open <details>');
      await assertCleanMobile(context, page, `${cfg.name} unlogged editor open`);

      // Type multiline note with XSS payload; trigger incidental render() and verify draft survives
      const noteText = cfg.lang === 'zh'
        ? '座椅调第4格\n手肘贴紧 <img src=x onerror=alert(1)>'
        : 'Seat pin 4\nElbows pinned <img src=x onerror=alert(1)>';
      await ta.fill(noteText);
      await page.evaluate(() => render());
      assert.equal(await ta.inputValue(), noteText, 'live note draft must survive incidental render()');

      // Save note
      await page.locator(`[data-act="ex-note-save"][data-v="${curlIdx}"]`).click();
      const noteBox = page.locator(`[data-ex-note-card="${curlIdx}"]`);
      await noteBox.waitFor({ state: 'visible' });
      assert.equal(await noteBox.locator('.ex-note-text').textContent(), noteText);
      assert.equal(await page.locator('img[src="x"]').count(), 0, 'no XSS img injected');
      // Unsaved set inputs, video URL, and open <details> all preserved!
      assert.equal(await page.locator(`#w-${curlIdx}-0-w`).inputValue(), '12.5');
      assert.equal(await page.locator(`#w-${curlIdx}-0-r`).inputValue(), '10');
      assert.equal(await page.locator('#lib-二头弯举').inputValue(), 'https://example.com/my-curl-clip');
      assert.equal(await detailsLoc.evaluate(el => el.open), true);

      await assertCleanMobile(context, page, `${cfg.name} unlogged note saved (details open)`);

      // Collapse 姿势讲解 -> saved note still visible above collapsed details
      await detailsLoc.locator('summary').click();
      assert.equal(await detailsLoc.evaluate(el => el.open), false);
      await noteBox.waitFor({ state: 'visible' });
      await assertCleanMobile(context, page, `${cfg.name} unlogged note saved (details collapsed)`);

      // Log workout -> verify ALREADY-LOGGED state works in 1 tap without unlocking 修改已记录动作!
      await page.locator('[data-act="save-workout"]').click();
      await page.waitForFunction(() => Boolean(S.days[todayStr()]?.workout?.done));
      const editSavedBtn = page.locator(`[data-act="ed-open"][data-v="${curlIdx}"]`);
      await editSavedBtn.waitFor({ state: 'visible' });
      assert.equal(await editSavedBtn.textContent(), cfg.lang === 'zh' ? '修改已记录动作' : 'Edit logged exercise');
      const savedWorkoutBefore = await page.evaluate(() => JSON.stringify(S.days[todayStr()].workout));
      assert.ok(savedWorkoutBefore, 'expected saved workout before editing note');

      await page.locator(`#ex-note-edit-${curlIdx}`).click();
      await ta.waitFor({ state: 'visible' });
      assert.equal(await page.locator('#ed-heading').count(), 0, 'must not open logged exercise editor');
      await assertCleanMobile(context, page, `${cfg.name} already-logged editor open`);

      const updatedNote = cfg.lang === 'zh' ? '座椅第5格，慢放2秒' : 'Seat pin 5, 2s eccentric';
      await ta.fill(updatedNote);
      await page.locator(`[data-act="ex-note-save"][data-v="${curlIdx}"]`).click();
      await noteBox.waitFor({ state: 'visible' });
      await page.waitForFunction(() => !S.exNoteBusy?.['二头弯举']);
      assert.equal(await noteBox.locator('.ex-note-text').textContent(), updatedNote);
      const savedWorkoutAfter = await page.evaluate(() => JSON.stringify(S.days[todayStr()].workout));
      assert.equal(savedWorkoutAfter, savedWorkoutBefore, 'already-logged workout must remain completely untouched');

      // Cookie-only fresh browser context (empty localStorage!) hydrates saved note & switches language
      if (cfg.name === 'zh-light') {
        const cookies = await context.cookies();
        const freshCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'en-US' });
        await freshCtx.addCookies(cookies);
        const freshPage = await freshCtx.newPage();
        try {
          await freshPage.goto(`${srv.base}/?lang=en`);
          await freshPage.locator('nav#tabs').waitFor({ state: 'visible' });
          const lsLen = await freshPage.evaluate(() => {
            // Confirm no exNotes pending key in fresh localStorage
            return Object.keys(localStorage).filter(k => k.includes('exnotes')).length;
          });
          assert.equal(lsLen, 0);
          const freshNote = freshPage.locator(`[data-ex-note-card="${curlIdx}"] .ex-note-text`);
          await freshNote.waitFor({ state: 'visible' });
          assert.equal(await freshNote.textContent(), updatedNote, 'cookie-only hydration in English shows note on Bicep Curl');
        } finally {
          await freshCtx.close();
        }
      }

      // Delete note directly on already-logged card -> + button returns
      await page.locator(`#ex-note-edit-${curlIdx}`).click();
      await page.locator(`[data-act="ex-note-del"][data-v="${curlIdx}"]`).click();
      await page.locator(`#ex-note-add-${curlIdx}`).waitFor({ state: 'visible' });
      assert.equal(await page.locator(`[data-ex-note-card="${curlIdx}"]`).count(), 0);
      await assertCleanMobile(context, page, `${cfg.name} already-logged note deleted`);
    } finally {
      await context.close();
    }
  }

  // Two-device browser convergence: Device A creates -> Device B edits -> Device A deletes -> Device B reloads and never resurrects
  {
    const ctxA = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-CN' });
    const ctxB = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-CN' });
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();
    try {
      for (const p of [pageA, pageB]) {
        await p.goto(`${srv.base}/login.html?lang=zh`);
        await p.locator('#e').fill(user.email);
        await p.locator('#p').fill(user.password);
        await p.locator('#go').click();
        await p.locator('nav#tabs').waitFor({ state: 'visible' });
      }
      const curlIdx = await pageA.evaluate(() => planFor(S.date).ex.findIndex(e => e.name === '二头弯举'));
      // Device A creates
      await pageA.locator(`#ex-note-add-${curlIdx}`).click();
      await pageA.locator(`#ex-note-input-${curlIdx}`).fill('设备A初始笔记');
      await pageA.locator(`[data-act="ex-note-save"][data-v="${curlIdx}"]`).click();
      await pageA.locator(`[data-ex-note-card="${curlIdx}"]`).waitFor({ state: 'visible' });
      await pageA.locator('#toast').waitFor({ state: 'visible' });

      // Device B reloads and sees A's note, then edits it
      await pageB.reload();
      await pageB.locator('nav#tabs').waitFor({ state: 'visible' });
      assert.equal(await pageB.locator(`[data-ex-note-card="${curlIdx}"] .ex-note-text`).textContent(), '设备A初始笔记');
      await pageB.locator(`#ex-note-edit-${curlIdx}`).click();
      await pageB.locator(`#ex-note-input-${curlIdx}`).fill('设备B修改后的笔记');
      await pageB.locator(`[data-act="ex-note-save"][data-v="${curlIdx}"]`).click();
      await pageB.waitForFunction(idx => document.querySelector(`[data-ex-note-card="${idx}"] .ex-note-text`)?.textContent === '设备B修改后的笔记', curlIdx);
      await pageB.waitForTimeout(200);

      // Device A (still holding older view '设备A初始笔记') clicks Delete -> MUST NOT overwrite B's unseen edit!
      // Instead, Device A syncs '设备B修改后的笔记', opens the delete-conflict banner, and shows the honest conflict notice.
      await pageA.locator(`#ex-note-edit-${curlIdx}`).click();
      await pageA.locator(`[data-act="ex-note-del"][data-v="${curlIdx}"]`).click();
      await pageA.waitForFunction(() => document.querySelector('.ex-note-conflict-srv')?.textContent === '设备B修改后的笔记');
      await pageA.waitForFunction(() => document.querySelector('#toast')?.textContent === '笔记已在其他设备更新，已同步最新内容');

      // Now that Device A has observed '设备B修改后的笔记', confirming Delete note deletes cleanly,
      // closes the editor without reopening a stale dirty draft, and converges on both devices!
      await pageA.locator(`[data-act="ex-note-del"][data-v="${curlIdx}"]`).click();
      await pageA.locator(`#ex-note-add-${curlIdx}`).waitFor({ state: 'visible' });
      await pageA.waitForFunction(() => document.querySelector('#toast')?.textContent === '已删除动作笔记');
      assert.equal(await pageA.locator(`#ex-note-input-${curlIdx}`).count(), 0, 'confirmed delete conflict must close editor cleanly');
      assert.equal(await pageA.evaluate(() => hasUnsyncedExNotes()), false, 'confirmed delete conflict leaves zero unsynced state');

      // Device B reloads -> deleted note stays deleted on both devices!
      await pageB.reload();
      await pageB.locator('nav#tabs').waitFor({ state: 'visible' });
      await pageB.locator(`#ex-note-add-${curlIdx}`).waitFor({ state: 'visible' });
      assert.equal(await pageB.locator(`[data-ex-note-card="${curlIdx}"]`).count(), 0);
    } finally {
      await ctxA.close();
      await ctxB.close();
    }
  }

  // Codex P1 #2: Chromium Playwright regression — legacy custom routine exercise without pre-persisted exId
  // preserves unsynced DOM weight & duration inputs across note save, edit, and delete!
  {
    const legacyProfile = (await (await user.req(`/api/doc?path=data/users/${user.userId}/app/app/profile`, undefined, user.cookie, 'GET')).json()).data;
    const legacyPut = await user.req(`/api/doc?path=data/users/${user.userId}/app/app/profile`, {
      data: {
        ...legacyProfile,
        planSource: 'custom',
        scheduleMode: 'flexible',
        daysPerWeek: 3,
        customRoutines: [{
          id: 'rt_legacy_plank',
          name: '核心稳态',
          exercises: [{ name: '平板支撑（秒）', sets: 3, lo: 30, hi: 60, timed: true, bw: true }]
        }]
      }
    }, user.cookie, 'PUT');
    assert.equal(legacyPut.status, 200);

    const ctxL = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-CN' });
    const parsedCookies = user.cookie.split('; ').map(pair => {
      const eq = pair.indexOf('=');
      return { name: pair.slice(0, eq), value: pair.slice(eq + 1), url: srv.base };
    });
    await ctxL.addCookies(parsedCookies);
    const pageL = await ctxL.newPage();
    try {
      await pageL.goto(`${srv.base}/?lang=zh`);
      await pageL.locator('nav#tabs').waitFor({ state: 'visible' });
      await pageL.evaluate(async () => {
        await updateDay(todayStr(), d => { delete d.workout; delete d.sessions; delete d.workoutDraft; d.override = 'rt_legacy_plank'; }, { quiet: true });
        render();
      });

      const hydratedExId = await pageL.evaluate(() => S.profile.customRoutines[0].exercises[0].exId);
      assert.ok(hydratedExId, 'expected hydrated exId on client');

      // Type weight=10 and duration=45 into DOM inputs BEFORE set-draft debounce syncs, then immediately save note!
      await pageL.locator('#w-0-0-w').fill('10');
      await pageL.locator('#w-0-0-r').fill('45');
      await pageL.locator('#ex-note-add-0').click();
      await pageL.locator('#ex-note-input-0').fill('核心收紧，脚跟向后蹬');
      await pageL.locator('[data-act="ex-note-save"][data-v="0"]').click();
      await pageL.locator('[data-ex-note-card="0"]').waitFor({ state: 'visible' });
      await pageL.locator('#toast').waitFor({ state: 'visible' });

      // Weight=10, duration=45, and hydrated exId must ALL stay intact!
      assert.equal(await pageL.evaluate(() => S.profile.customRoutines[0].exercises[0].exId), hydratedExId);
      assert.equal(await pageL.locator('#w-0-0-w').inputValue(), '10');
      assert.equal(await pageL.locator('#w-0-0-r').inputValue(), '45');

      // Edit and delete note -> weight & duration still preserved!
      await pageL.locator('#ex-note-edit-0').click();
      await pageL.locator('#ex-note-input-0').fill('保持呼吸节奏');
      await pageL.locator('[data-act="ex-note-save"][data-v="0"]').click();
      await pageL.waitForFunction(() => document.querySelector('[data-ex-note-card="0"] .ex-note-text')?.textContent === '保持呼吸节奏');
      assert.equal(await pageL.locator('#w-0-0-w').inputValue(), '10');
      assert.equal(await pageL.locator('#w-0-0-r').inputValue(), '45');

      await pageL.locator('#ex-note-edit-0').click();
      await pageL.locator('[data-act="ex-note-del"][data-v="0"]').click();
      await pageL.locator('#ex-note-add-0').waitFor({ state: 'visible' });
      await pageL.waitForFunction(() => !S.exNoteBusy?.['平板支撑（秒）']);
      assert.equal(await pageL.locator('#w-0-0-w').inputValue(), '10');
      assert.equal(await pageL.locator('#w-0-0-r').inputValue(), '45');

      // Codex R5 P1 #1: real 390×844 Chromium test — textarea is disabled & aria-busy="true" during delayed Save
      // on a recovered conflict editor so in-flight typing cannot be swallowed!
      await pageL.evaluate(() => {
        setExNoteConflict('平板支撑（秒）', { text: '冲突草稿待保存', serverText: '远端旧版本', updatedAt: Date.now() });
        render();
      });
      await pageL.locator('#ex-note-input-0').waitFor({ state: 'visible' });
      let releaseRoute;
      const routeHold = new Promise(r => { releaseRoute = r; });
      let commitInterceptedResolve;
      const commitIntercepted = new Promise(r => { commitInterceptedResolve = r; });
      let interceptedOnce = false;
      const docCommitHandler = async route => {
        if (!interceptedOnce) {
          interceptedOnce = true;
          commitInterceptedResolve();
          await routeHold;
        }
        await route.continue();
      };
      await pageL.route('**/api/doc-commit', docCommitHandler);
      await pageL.locator('[data-act="ex-note-save"][data-v="0"]').click();
      await commitIntercepted;
      const taState = await pageL.evaluate(() => {
        const ta = document.getElementById('ex-note-input-0');
        return { disabled: !!ta?.disabled, ariaBusy: ta?.getAttribute('aria-busy') };
      });
      assert.equal(taState.disabled, true, 'textarea must be disabled during in-flight Save');
      assert.equal(taState.ariaBusy, 'true', 'textarea must set aria-busy="true" during in-flight Save');
      releaseRoute();
      await pageL.locator('[data-ex-note-card="0"]').waitFor({ state: 'visible' });
      await pageL.waitForFunction(() => !S.exNoteBusy?.['平板支撑（秒）']);
      await pageL.unroute('**/api/doc-commit', docCommitHandler);
      assert.equal(await pageL.locator('[data-ex-note-card="0"] .ex-note-text').textContent(), '冲突草稿待保存');

      // Codex R6 P1 #2: verify delete-conflict banner passes 390×844 layout & axe-core cleanly, then dismiss
      await pageL.evaluate(() => {
        recordExNoteConflict('平板支撑（秒）', '', '冲突草稿待保存', Date.now(), S.uid, 0, { isDeleteConflict: true });
        render();
      });
      await pageL.locator('.ex-note-conflict').waitFor({ state: 'visible' });
      await assertCleanMobile(ctxL, pageL, 'zh-light delete-conflict banner');
      await pageL.locator('[data-act="ex-note-cancel"][data-v="0"]').click();
      await pageL.locator('[data-ex-note-card="0"]').waitFor({ state: 'visible' });

      // Codex R7 P1 #1: reload with a queued offline note while holding POST /api/doc-commit ->
      // app & bottom navigation MUST render immediately (S.ready === true) without blocking on flushPendingExNotes!
      await pageL.evaluate(() => {
        const uid = S.uid;
        localStorage.setItem(`bj-user:${uid}:bj-exnotes-pending`, JSON.stringify({
          '平板支撑（秒）': {
            text: '重载后台同步的笔记',
            updatedAt: Date.now() + 1000,
            hasBase: true,
            baseExists: true,
            baseUpdatedAt: S.profile?.exNotes?.['平板支撑（秒）']?.updatedAt || 0,
            baseText: '冲突草稿待保存',
            opId: 'op_reload_bg_flush'
          }
        }));
      });
      let releaseReloadCommit;
      const reloadCommitHold = new Promise(r => { releaseReloadCommit = r; });
      let reloadCommitInterceptedResolve;
      const reloadCommitIntercepted = new Promise(r => { reloadCommitInterceptedResolve = r; });
      let reloadInterceptedOnce = false;
      const reloadCommitHandler = async route => {
        const body = route.request().postData() || '';
        if (!reloadInterceptedOnce && body.includes('/app/profile')) {
          reloadInterceptedOnce = true;
          reloadCommitInterceptedResolve();
          await reloadCommitHold;
        }
        await route.continue();
      };
      await pageL.route('**/api/doc-commit', reloadCommitHandler);
      await pageL.reload();
      // Nav and S.ready MUST become visible immediately even while POST /api/doc-commit is still held!
      await pageL.locator('nav#tabs').waitFor({ state: 'visible', timeout: 5000 });
      assert.equal(await pageL.evaluate(() => S.ready === true), true, 'startup must not block S.ready on background flushPendingExNotes');
      await reloadCommitIntercepted;
      assert.equal(await pageL.locator('nav#tabs').isVisible(), true, 'navigation remains visible while background flush commit is held');
      releaseReloadCommit();
      await pageL.waitForFunction(() => !hasPendingExNotes());
      await pageL.unroute('**/api/doc-commit', reloadCommitHandler);
      await pageL.evaluate(async () => {
        await updateDay(todayStr(), d => { delete d.workout; delete d.sessions; delete d.workoutDraft; d.override = 'rt_legacy_plank'; }, { quiet: true });
        render();
      });
      assert.equal(await pageL.locator('[data-ex-note-card="0"] .ex-note-text').textContent(), '重载后台同步的笔记');

      // Codex R8 P1 #1: real 390×844 Chromium test — offline Delete -> reconnect with paused background doc-commit ->
      // open note editor & type new text -> return 400 doc_quota -> blur textarea & re-render -> user text MUST survive!
      await pageL.route('**/api/doc-commit', route => route.abort('failed'));
      await pageL.locator('#ex-note-edit-0').click();
      await pageL.locator('[data-act="ex-note-del"][data-v="0"]').click();
      await pageL.locator('#ex-note-add-0').waitFor({ state: 'visible' });
      await pageL.waitForFunction(() => !S.exNoteBusy?.['平板支撑（秒）']);
      await pageL.unroute('**/api/doc-commit');

      let releaseQuotaCommit;
      const quotaCommitHold = new Promise(r => { releaseQuotaCommit = r; });
      let quotaCommitInterceptedResolve;
      const quotaCommitIntercepted = new Promise(r => { quotaCommitInterceptedResolve = r; });
      let quotaOnce = false;
      const quotaHandler = async route => {
        const body = route.request().postData() || '';
        if (!quotaOnce && body.includes('/app/profile')) {
          quotaOnce = true;
          quotaCommitInterceptedResolve();
          await quotaCommitHold;
          await route.fulfill({
            status: 400,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'doc_quota', message: '存储空间已满' })
          });
          return;
        }
        await route.continue();
      };
      await pageL.route('**/api/doc-commit', quotaHandler);
      const bgFlushEval = pageL.evaluate(() => flushPendingExNotes());
      await quotaCommitIntercepted;

      // While background Delete commit is paused, user opens editor, types leading-newline text "\nseat 4", and selects [2, 5] while focused!
      await pageL.locator('#ex-note-add-0').click();
      await pageL.locator('#ex-note-input-0').fill('\nseat 4');
      await pageL.locator('#ex-note-input-0').evaluate(el => {
        el.focus();
        el.setSelectionRange(2, 5);
      });

      // Release 400 doc_quota while textarea stays focused -> leading "\n" AND selection [2, 5] MUST survive render()!
      releaseQuotaCommit();
      await bgFlushEval;
      await pageL.unroute('**/api/doc-commit', quotaHandler);
      assert.equal(await pageL.locator('#ex-note-input-0').inputValue(), '\nseat 4', 'focused textarea preserves leading newline on background doc_quota re-render');
      const selAfterQuota = await pageL.locator('#ex-note-input-0').evaluate(el => [el.selectionStart, el.selectionEnd]);
      assert.deepEqual(selAfterQuota, [2, 5], 'focused textarea preserves selection range [2, 5] across leading-newline re-render');
      // Blur + trigger render() -> leading newline draft STILL survives!
      await pageL.locator('#ex-note-input-0').blur();
      await pageL.evaluate(() => render());
      assert.equal(await pageL.locator('#ex-note-input-0').inputValue(), '\nseat 4', 'blur + render keeps leading-newline user draft intact after background doc_quota');
      assert.equal(await pageL.locator('.ex-note-conflict-srv').textContent(), '重载后台同步的笔记', 'conflict banner still restores authoritative server note');
      // Cancel conflict cleanly before testing R9 untouched + Add note conflict recovery
      await pageL.locator('[data-act="ex-note-cancel"][data-v="0"]').click();
      await pageL.locator('[data-ex-note-card="0"]').waitFor({ state: 'visible' });

      // Codex R9 P1 #1: real 390×844 Chromium test — queued offline edit vs newer remote deletion:
      // tap + Add note WITHOUT typing while background flush reads profile -> recovered offline note MUST populate the focused textarea!
      const r9RemoteDelTs = Date.now() + 60_000;
      const r9DocPath = `data/users/${user.userId}/app/app/profile`;
      const r9CurRes = await user.req(`/api/doc?path=${encodeURIComponent(r9DocPath)}`, undefined, user.cookie, 'GET');
      assert.equal(r9CurRes.status, 200);
      const r9CurBody = await r9CurRes.json();
      const r9ServerProfile = structuredClone(r9CurBody.data);
      r9ServerProfile.exNotes = {
        ...(r9ServerProfile.exNotes || {}),
        '平板支撑（秒）': { text: '', updatedAt: r9RemoteDelTs }
      };
      const r9PutRes = await user.req(`/api/doc?path=${encodeURIComponent(r9DocPath)}`, { data: r9ServerProfile }, user.cookie, 'PUT');
      assert.equal(r9PutRes.status, 200);

      // Reflect deleted state on card 0 and seed queued offline edit behind the remote deletion
      await pageL.evaluate(({ uid, delTs }) => {
        if (S.profile?.exNotes) S.profile.exNotes['平板支撑（秒）'] = { text: '', updatedAt: delTs };
        localStorage.setItem(`bj-user:${uid}:bj-exnotes-pending`, JSON.stringify({
          '平板支撑（秒）': {
            text: '离线写好的平板支撑要点',
            updatedAt: delTs - 30_000,
            hasBase: true,
            baseExists: true,
            baseUpdatedAt: 1,
            baseText: '旧笔记',
            opId: 'op_r9_browser_untouched'
          }
        }));
        render();
      }, { uid: user.userId, delTs: r9RemoteDelTs });
      await pageL.locator('#ex-note-add-0').waitFor({ state: 'visible' });

      let releaseR9Get;
      const r9GetHold = new Promise(r => { releaseR9Get = r; });
      let r9GetHitResolve;
      const r9GetHit = new Promise(r => { r9GetHitResolve = r; });
      let r9GetOnce = false;
      const r9GetHandler = async route => {
        const url = route.request().url();
        if (!r9GetOnce && url.includes('/api/doc?') && url.includes('app%2Fprofile')) {
          r9GetOnce = true;
          r9GetHitResolve();
          await r9GetHold;
        }
        await route.continue();
      };
      await pageL.route('**/api/doc?*', r9GetHandler);
      const r9FlushEval = pageL.evaluate(() => flushPendingExNotes());
      await r9GetHit;

      // User taps + Add note WITHOUT typing anything while flush reads remote profile
      await pageL.locator('#ex-note-add-0').click();
      await pageL.locator('#ex-note-input-0').waitFor({ state: 'visible' });
      assert.equal(await pageL.locator('#ex-note-input-0').inputValue(), '');
      assert.equal(await pageL.evaluate(() => S.exNoteDraftTouched?.['平板支撑（秒）']), false);

      // Release remote profile read -> conflict arrives -> focused textarea MUST populate with recovered offline note (not stay blank!)
      releaseR9Get();
      await r9FlushEval;
      await pageL.unroute('**/api/doc?*', r9GetHandler);
      assert.equal(await pageL.locator('#ex-note-input-0').inputValue(), '离线写好的平板支撑要点', 'untouched focused textarea MUST receive recovered offline note');
      assert.equal(await pageL.locator('.ex-note-conflict').isVisible(), true);

      // Clicking Save immediately persists the recovered note cleanly
      await pageL.locator('[data-act="ex-note-save"][data-v="0"]').click();
      await pageL.locator('[data-ex-note-card="0"] .ex-note-text').waitFor({ state: 'visible' });
      assert.equal(await pageL.locator('[data-ex-note-card="0"] .ex-note-text').textContent(), '离线写好的平板支撑要点');
      await pageL.waitForFunction(() => !S.exNoteBusy?.['平板支撑（秒）'] && !hasExNoteConflicts());

      // Codex R6 P1 #1: exact Today -> Me -> Sign out browser flow at 390×844!
      // Type an unsaved note on Today -> tap Me -> click Sign out -> cancel dialog -> return to Today -> draft intact -> confirm Sign out!
      await pageL.locator('#ex-note-edit-0').click();
      await pageL.locator('#ex-note-input-0').fill('切页未保存的动作笔记');
      await pageL.locator('button[data-act="tab"][data-v="me"]').click();
      await pageL.locator('[data-act="logout"]').waitFor({ state: 'visible' });

      const dialogs = [];
      let acceptDialog = false;
      pageL.on('dialog', async dlg => {
        dialogs.push(dlg.message());
        if (acceptDialog) await dlg.accept();
        else await dlg.dismiss();
      });

      // 1. Click Sign out & DISMISS confirmation -> stays signed in, returns to Today with open editor & draft intact!
      await pageL.locator('[data-act="logout"]').click();
      await pageL.waitForFunction(() => !S.busy?.logout);
      assert.equal(dialogs.length, 1, 'Sign out on Me MUST prompt confirmation for dirty note draft from Today');
      assert.ok(!pageL.url().includes('/login.html'), 'dismissing dialog keeps user signed in');

      await pageL.locator('button[data-act="tab"][data-v="today"]').click();
      await pageL.locator('#ex-note-input-0').waitFor({ state: 'visible' });
      assert.equal(await pageL.locator('#ex-note-input-0').inputValue(), '切页未保存的动作笔记', 'returning to Today keeps open editor and unsaved draft intact');

      // 2. Navigate back to Me, click Sign out & ACCEPT confirmation -> clean redirect to /login.html with zero localStorage leak!
      await pageL.locator('button[data-act="tab"][data-v="me"]').click();
      await pageL.locator('[data-act="logout"]').waitFor({ state: 'visible' });
      acceptDialog = true;
      await Promise.all([
        pageL.waitForURL(/\/login\.html/),
        pageL.locator('[data-act="logout"]').click()
      ]);
      assert.equal(dialogs.length, 2);
      const leakedKeys = await pageL.evaluate(uid => Object.keys(localStorage).filter(k => k.startsWith(`bj-user:${uid}:`)), user.userId);
      assert.deepEqual(leakedKeys, [], 'confirmed sign-out leaves zero user localStorage keys behind');
    } finally {
      await ctxL.close();
    }
  }
});
