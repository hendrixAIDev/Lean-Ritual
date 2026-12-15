'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'app/index.html'), 'utf8');
const fullScript = source.match(/<script>([\s\S]*?)<\/script>/)[1];
const pageScript = fullScript.split('/* ============ 启动 ============ */')[0];

const CJK_RE = /[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/;
function visibleTextOf(html) {
  const withoutLangChip = String(html || '').replace(/<button[^>]*data-act="lang"[^>]*data-v="zh"[^>]*>中文<\/button>/g, '');
  const text = withoutLangChip.replace(/<[^>]+>/g, ' ');
  const attrs = [...withoutLangChip.matchAll(/\b(?:aria-label|placeholder|title|alt)="([^"]*)"/g)].map(m => m[1]).join(' ');
  return `${text} ${attrs}`;
}

function createEnv({ lang = 'zh', today = '2026-12-02', profile = {}, days = {}, feedback = [] } = {}) {
  const storage = new Map([['bj-lang', lang]]);
  const appEl = { innerHTML: '' };
  const tabsEl = { innerHTML: '', hidden: false };
  const toastEl = { hidden: true, textContent: '' };
  const srEl = { textContent: '' };

  const defaultProfile = {
    sex: 'm', age: 29, height: 176, weight: 72, bf: 16,
    steps: 9000, exp: 'mid', stage: 'auto',
    trainDays: [1, 3, 5], slot: 'am', equipment: 'gym',
    injuries: ['shoulder', 'knee'], injNote: '', supps: ['creatine'],
    startDate: '2026-11-01', deloadEvery: 9, kcalAdjust: 0,
    swaps: {}, exEdits: {}, adjustLog: [], guideDismissed: true,
    ...profile
  };

  const els = { '#app': appEl, '#tabs': tabsEl, '#toast': toastEl, '#sr-live': srEl };
  const document = {
    documentElement: { lang: lang === 'en' ? 'en' : 'zh-CN' },
    title: '',
    activeElement: null,
    addEventListener() {},
    querySelector: sel => els[sel] || null,
    querySelectorAll: () => [],
    getElementById: id => els['#' + id] || null
  };
  const localStorage = {
    getItem: k => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)); },
    removeItem: k => { storage.delete(k); }
  };

  const fixedMs = Date.parse(`${today}T12:00:00Z`);
  class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : [fixedMs])); }
    static now() { return fixedMs; }
  }

  const ctx = vm.createContext({
    window: { scrollTo() {}, addEventListener() {}, matchMedia: () => ({ matches: false }) },
    document,
    localStorage,
    navigator: { userAgent: 'node-test', languages: [lang === 'en' ? 'en-US' : 'zh-CN'] },
    location: { href: 'http://127.0.0.1:8080/', hostname: '127.0.0.1', search: '' },
    URL, Date: FixedDate, Math, JSON, Object, Array, Set, Map, RegExp, Number, String, Boolean, Error, Promise,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    console
  });
  ctx.window.document = document;
  ctx.window.localStorage = localStorage;
  vm.runInContext(pageScript, ctx);
  vm.runInContext(`
    S.ready = true;
    S.profile = ${JSON.stringify(defaultProfile)};
    S.days = ${JSON.stringify(days)};
    S.feedback = ${JSON.stringify(feedback)};
    S.date = ${JSON.stringify(today)};
    S.tab = "today";
    S.sample = { json: async () => ({}) };
    S.cloud = true;
    S.comments = true;
    render();
  `, ctx);

  return { ctx, appEl, tabsEl };
}

test('shared formatters: fmtRestDuration, fmtPresc, fmtPlural, fmtAdjustLog (legacy + new), fmtLabelCalc, formatCardioDailyItem', () => {
  const { ctx } = createEnv({ lang: 'zh' });

  // #1 fmtRestDuration
  assert.equal(vm.runInContext('fmtRestDuration(180, "zh")', ctx), '3 分钟');
  assert.equal(vm.runInContext('fmtRestDuration(90, "zh")', ctx), '1分30秒');
  assert.equal(vm.runInContext('fmtRestDuration(150, "zh")', ctx), '2分30秒');
  assert.equal(vm.runInContext('fmtRestDuration(60, "zh")', ctx), '1 分钟');
  assert.equal(vm.runInContext('fmtRestDuration(45, "zh")', ctx), '45 秒');
  assert.equal(vm.runInContext('fmtRestDuration(180, "en")', ctx), '3 min');
  assert.equal(vm.runInContext('fmtRestDuration(90, "en")', ctx), '1m 30s');
  assert.equal(vm.runInContext('fmtRestDuration(150, "en")', ctx), '2m 30s');
  assert.equal(vm.runInContext('fmtRestDuration(60, "en")', ctx), '1 min');
  assert.equal(vm.runInContext('fmtRestDuration(45, "en")', ctx), '45s');

  // #2 fmtPresc (reps, singular set, timed, no range)
  assert.equal(vm.runInContext('fmtPresc(2, 4, 6, false, "zh")', ctx), '2组 × 4–6次');
  assert.equal(vm.runInContext('fmtPresc(3, 30, 60, true, "zh")', ctx), '3组 × 30–60秒');
  assert.equal(vm.runInContext('fmtPresc(3, "", "", false, "zh")', ctx), '3组');
  assert.equal(vm.runInContext('fmtPresc(2, 4, 6, false, "en")', ctx), '2 sets × 4–6 reps');
  assert.equal(vm.runInContext('fmtPresc(1, 8, 12, false, "en")', ctx), '1 set × 8–12 reps');
  assert.equal(vm.runInContext('fmtPresc(3, 30, 60, true, "en")', ctx), '3 sets × 30–60 sec');
  assert.equal(vm.runInContext('fmtPresc(3, "", "", false, "en")', ctx), '3 sets');
  assert.equal(vm.runInContext('fmtPresc(1, "", "", false, "en")', ctx), '1 set');

  // #3 fmtAdjustLog backwards compatibility for legacy 3×8–12 and new 3组 × 8–12次 in zh & en
  assert.equal(
    vm.runInContext('fmtAdjustLog({ date:"2026-11-01", text:"「平板杠铃卧推」长期换成 上斜哑铃卧推 3×8–12" })', ctx),
    '「平板杠铃卧推」长期换成 上斜哑铃卧推 3组 × 8–12次'
  );
  assert.equal(
    vm.runInContext('fmtAdjustLog({ date:"2026-11-01", text:"「平板杠铃卧推」长期换成 上斜哑铃卧推 3组 × 8–12次" })', ctx),
    '「平板杠铃卧推」长期换成 上斜哑铃卧推 3组 × 8–12次'
  );
  assert.equal(
    vm.runInContext('fmtAdjustLog({ kind:"edit", from:"平板杠铃卧推", to:"平板支撑（秒）", sets:3, lo:30, hi:60, text:"「平板杠铃卧推」长期换成 平板支撑（秒） 3×30–60（根据反馈）" })', ctx),
    '「平板杠铃卧推」长期换成 平板支撑（秒） 3组 × 30–60秒（根据反馈）'
  );

  // Switch to EN and verify zero CJK leaks + legacy/new adjustLog + fmtLabelCalc + cardio
  vm.runInContext('setLang("en");', ctx);
  assert.equal(
    vm.runInContext('fmtAdjustLog({ date:"2026-11-01", text:"「平板杠铃卧推」长期换成 上斜哑铃卧推 3×8–12" })', ctx),
    '"Barbell Bench Press" changed long-term to Incline Dumbbell Bench Press 3 sets × 8–12 reps'
  );
  assert.equal(
    vm.runInContext('fmtAdjustLog({ date:"2026-11-01", text:"「平板杠铃卧推」长期换成 上斜哑铃卧推 3组 × 8–12次" })', ctx),
    '"Barbell Bench Press" changed long-term to Incline Dumbbell Bench Press 3 sets × 8–12 reps'
  );
  assert.equal(
    vm.runInContext('fmtAdjustLog({ date:"2026-11-01", text:"「深蹲」恢复默认" })', ctx),
    '"Barbell Squat" restored to original'
  );
  assert.equal(
    vm.runInContext('fmtAdjustLog({ kind:"edit", from:"平板杠铃卧推", to:"平板支撑（秒）", sets:3, lo:30, hi:60, text:"「平板杠铃卧推」长期换成 平板支撑（秒） 3×30–60" })', ctx),
    '"Barbell Bench Press" changed long-term to Plank (sec) 3 sets × 30–60 sec'
  );

  // #16 fmtLabelCalc spells out Protein, Fat, Carbs in English
  assert.equal(
    vm.runInContext('fmtLabelCalc("每100g 370kJ（88 kcal）、蛋白 2.8g、脂肪 3.1g、碳水 12.2g，× 2.5", "label")', ctx),
    'Per 100g 370kJ (88 kcal), Protein 2.8g, Fat 3.1g, Carbs 12.2g, × 2.5'
  );

  // #13 formatCardioDailyItem uses 20 min (never 20m) and burned / 净消耗约
  const cardioEn = vm.runInContext('formatCardioDailyItem({ type:"incline_walk", minutes:20, intensity:"low" }, "en", "2026-12-02")', ctx);
  assert.match(cardioEn, /^Incline Walk 20 min \(Low · ~\d+ kcal burned\)$/);
  assert.equal(cardioEn.includes('20m '), false);
  const cardioZh = vm.runInContext('formatCardioDailyItem({ type:"incline_walk", minutes:20, intensity:"mod" }, "zh", "2026-12-02")', ctx);
  assert.match(cardioZh, /^坡度快走 20 分钟（中等强度 · 净消耗约 \d+ kcal）$/);
});

test('Codex Round 1 regressions: bidirectional text-only adjustLog, numeric substrings in exercise names, fmtPresc equal bounds, and English singulars', () => {
  const { ctx } = createEnv({ lang: 'zh' });

  // 1. fmtPresc equal-bound collapsing (lo === hi) in zh & en
  assert.equal(vm.runInContext('fmtPresc(1, 1, 1, false, "zh")', ctx), '1组 × 1次');
  assert.equal(vm.runInContext('fmtPresc(1, 1, 1, false, "en")', ctx), '1 set × 1 rep');
  assert.equal(vm.runInContext('fmtPresc(3, 1, 1, false, "en")', ctx), '3 sets × 1 rep');
  assert.equal(vm.runInContext('fmtPresc(3, 15, 15, false, "zh")', ctx), '3组 × 15次');
  assert.equal(vm.runInContext('fmtPresc(3, 15, 15, false, "en")', ctx), '3 sets × 15 reps');
  assert.equal(vm.runInContext('fmtPresc(1, 45, 45, true, "zh")', ctx), '1组 × 45秒');
  assert.equal(vm.runInContext('fmtPresc(1, 45, 45, true, "en")', ctx), '1 set × 45 sec');

  // 2. Bidirectional localization of text-only adjustLog records (Chinese units, English units, bare ranges)
  const bidirectionalCases = [
    [
      '「平板杠铃卧推」长期换成 上斜哑铃卧推 3 sets × 8–12 reps',
      '「平板杠铃卧推」长期换成 上斜哑铃卧推 3组 × 8–12次',
      '"Barbell Bench Press" changed long-term to Incline Dumbbell Bench Press 3 sets × 8–12 reps'
    ],
    [
      '"Barbell Bench Press" changed long-term to Incline Dumbbell Bench Press 3 sets × 8–12 reps',
      '「平板杠铃卧推」长期换成 上斜哑铃卧推 3组 × 8–12次',
      '"Barbell Bench Press" changed long-term to Incline Dumbbell Bench Press 3 sets × 8–12 reps'
    ],
    [
      '"Barbell Bench Press" changed long-term to Incline Dumbbell Press 3 sets × 8–12 reps',
      '「平板杠铃卧推」长期换成 Incline Dumbbell Press 3组 × 8–12次',
      '"Barbell Bench Press" changed long-term to Incline Dumbbell Press 3 sets × 8–12 reps'
    ],
    [
      '「深蹲」改为 3×15',
      '「深蹲」改为 3组 × 15次',
      '"Barbell Squat" set to 3 sets × 15 reps'
    ],
    [
      '"Barbell Squat" set to 1 set × 1 rep',
      '「深蹲」改为 1组 × 1次',
      '"Barbell Squat" set to 1 set × 1 rep'
    ],
    [
      '"Plank (sec)" set to 1 set × 45 sec',
      '「平板支撑（秒）」改为 1组 × 45秒',
      '"Plank (sec)" set to 1 set × 45 sec'
    ],
    [
      '"Barbell Bench Press" changed long-term to Incline Dumbbell Bench Press 1 set',
      '「平板杠铃卧推」长期换成 上斜哑铃卧推 1组',
      '"Barbell Bench Press" changed long-term to Incline Dumbbell Bench Press 1 set'
    ],
    [
      '「深蹲」长期换成 腿举 3×8–12（AI 建议）',
      '「深蹲」长期换成 腿举 3组 × 8–12次（AI 建议）',
      '"Barbell Squat" changed long-term to Leg Press 3 sets × 8–12 reps (AI coach)'
    ],
    [
      '"Barbell Squat" changed long-term to Leg Press 3 sets × 8–12 reps (AI coach)',
      '「深蹲」长期换成 腿举 3组 × 8–12次（AI 建议）',
      '"Barbell Squat" changed long-term to Leg Press 3 sets × 8–12 reps (AI coach)'
    ],
    [
      'Today only: "Barbell Squat" → Leg Press 3 sets × 8–12 reps',
      '只改今天：「深蹲」→ 腿举 3组 × 8–12次',
      'Today only: "Barbell Squat" → Leg Press 3 sets × 8–12 reps'
    ],
    [
      'Reset calorie adjustment to 0',
      '热量调整归零',
      'Reset calorie adjustment to 0'
    ],
    [
      '"Barbell Squat" restored to original',
      '「深蹲」恢复原计划动作',
      '"Barbell Squat" restored to original'
    ],
    [
      'Phase goal set to Lean Bulk',
      '阶段目标改为精益增肌',
      'Phase goal set to Lean Bulk'
    ],
    [
      'Started deload week',
      '开始减载周',
      'Started deload week'
    ]
  ];

  for (const [raw, expectedZh, expectedEn] of bidirectionalCases) {
    vm.runInContext('setLang("zh");', ctx);
    assert.equal(vm.runInContext(`fmtAdjustLog({ date:"2026-11-20", text:${JSON.stringify(raw)} })`, ctx), expectedZh, `zh for: ${raw}`);
    vm.runInContext('setLang("en");', ctx);
    assert.equal(vm.runInContext(`fmtAdjustLog({ date:"2026-11-20", text:${JSON.stringify(raw)} })`, ctx), expectedEn, `en for: ${raw}`);
  }

  // 3. Structured AND text-only adjustments where exercise names contain numeric ranges/numbers
  const structuredTempo = {
    kind: 'edit', scope: 'long', from: '平板杠铃卧推', to: 'Tempo 3×8–12',
    sets: 2, lo: 4, hi: 6, viaCoach: true,
    text: '「平板杠铃卧推」长期换成 Tempo 3×8–12 2×4–6（根据反馈）'
  };
  vm.runInContext('setLang("zh");', ctx);
  assert.equal(
    vm.runInContext(`fmtAdjustLog(${JSON.stringify(structuredTempo)})`, ctx),
    '「平板杠铃卧推」长期换成 Tempo 3×8–12 2组 × 4–6次（根据反馈）'
  );
  vm.runInContext('setLang("en");', ctx);
  assert.equal(
    vm.runInContext(`fmtAdjustLog(${JSON.stringify(structuredTempo)})`, ctx),
    '"Barbell Bench Press" changed long-term to Tempo 3×8–12 2 sets × 4–6 reps'
  );

  // Text-only records with numeric exercise names: Tempo 3×8–12, 侧平举（轻重量，只抬到 70°）, 21礼炮弯举 3×7
  const numericNameCases = [
    [
      '「平板杠铃卧推」长期换成 Tempo 3×8–12 2×4–6（根据反馈）',
      '「平板杠铃卧推」长期换成 Tempo 3×8–12 2组 × 4–6次（根据反馈）',
      '"Barbell Bench Press" changed long-term to Tempo 3×8–12 2 sets × 4–6 reps'
    ],
    [
      '「侧平举（轻重量，只抬到 70°）」长期换成 21礼炮弯举 3×7 3×8–12',
      '「侧平举（轻重量，只抬到 70°）」长期换成 21礼炮弯举 3×7 3组 × 8–12次',
      '"Lateral Raise (Light, to 70°)" changed long-term to 21礼炮弯举 3×7 3 sets × 8–12 reps'
    ],
    [
      '"Lateral Raise (Light, to 70°)" changed long-term to 21礼炮弯举 3×7 3 sets × 15 reps',
      '「侧平举（轻重量，只抬到 70°）」长期换成 21礼炮弯举 3×7 3组 × 15次',
      '"Lateral Raise (Light, to 70°)" changed long-term to 21礼炮弯举 3×7 3 sets × 15 reps'
    ],
    [
      '平板杠铃卧推 换成 Tempo 3×8–12',
      '平板杠铃卧推 换成 Tempo 3×8–12',
      'Barbell Bench Press → Tempo 3×8–12'
    ]
  ];
  for (const [raw, expectedZh, expectedEn] of numericNameCases) {
    vm.runInContext('setLang("zh");', ctx);
    assert.equal(vm.runInContext(`fmtAdjustLog({ date:"2026-11-20", text:${JSON.stringify(raw)} })`, ctx), expectedZh, `numeric zh for: ${raw}`);
    vm.runInContext('setLang("en");', ctx);
    assert.equal(vm.runInContext(`fmtAdjustLog({ date:"2026-11-20", text:${JSON.stringify(raw)} })`, ctx), expectedEn, `numeric en for: ${raw}`);
  }

  // Structured with source/target numeric exercise names (侧平举 70° -> 21礼炮弯举 3×7)
  const structured21 = {
    kind: 'edit', scope: 'today', from: '侧平举（轻重量，只抬到 70°）', to: '21礼炮弯举 3×7',
    sets: 3, lo: 15, hi: 15, text: '只改今天：「侧平举（轻重量，只抬到 70°）」→ 21礼炮弯举 3×7 3×15'
  };
  vm.runInContext('setLang("zh");', ctx);
  assert.equal(
    vm.runInContext(`fmtAdjustLog(${JSON.stringify(structured21)})`, ctx),
    '只改今天：「侧平举（轻重量，只抬到 70°）」→ 21礼炮弯举 3×7 3组 × 15次'
  );
  vm.runInContext('setLang("en");', ctx);
  assert.equal(
    vm.runInContext(`fmtAdjustLog(${JSON.stringify(structured21)})`, ctx),
    'Today only: "Lateral Raise (Light, to 70°)" → 21礼炮弯举 3×7 3 sets × 15 reps'
  );

  // 4. Review low-attendance singular vs plural (0 of 1 planned session vs 0 of 3 planned sessions)
  const env1 = createEnv({ lang: 'en', today: '2026-12-02', profile: { trainDays: [1] }, days: {} });
  vm.runInContext('S.tab = "fb"; render();', env1.ctx);
  assert.match(env1.appEl.innerHTML, /Completed 0 of 1 planned session in the past 7 days\./);

  const env3 = createEnv({ lang: 'en', today: '2026-12-02', profile: { trainDays: [1, 3, 5] }, days: {} });
  vm.runInContext('S.tab = "fb"; render();', env3.ctx);
  assert.match(env3.appEl.innerHTML, /Completed 0 of 3 planned sessions in the past 7 days\./);

  // 5. Additional English singular checks: suggest() 1 rep & liftCard() +1 rep delta
  const sug1 = vm.runInContext('suggest({ name:"平板杠铃卧推", sets:1, lo:1, hi:1, inc:2.5, rest:"3 分钟" }, "2026-12-02", false)', env1.ctx);
  assert.match(sug1.text, /lift for 1 rep with/);

  const envLift = createEnv({
    lang: 'en', today: '2026-12-02',
    days: {
      '2026-11-25': { date: '2026-11-25', workout: { done: true, key: 'pull', exercises: [{ name: '引体向上（能做 6 个后负重）', sets: [{ w: '0', r: '5' }] }] } },
      '2026-11-30': { date: '2026-11-30', workout: { done: true, key: 'pull', exercises: [{ name: '引体向上（能做 6 个后负重）', sets: [{ w: '0', r: '6' }] }] } }
    }
  });
  vm.runInContext('S.tab = "log"; render();', envLift.ctx);
  assert.match(envLift.appEl.innerHTML, /\+1 rep vs first/);
});

test('Codex Round 2 regressions: AI suffix inside exercise names never misparsed, and today-only preserves explicit AI suffix', () => {
  const { ctx } = createEnv({ lang: 'zh' });

  // 1. Structured no-prescription swaps with literal "(AI coach)" / "（AI 建议）" inside target exercise name
  const bareStructEnName = {
    id: 's1', date: '2026-12-01', scope: 'long', kind: 'swap',
    from: '深蹲', to: 'Split Squat (AI coach)',
    text: '深蹲 换成 Split Squat (AI coach)'
  };
  vm.runInContext('setLang("zh");', ctx);
  assert.equal(vm.runInContext(`fmtAdjustLog(${JSON.stringify(bareStructEnName)})`, ctx), '深蹲 换成 Split Squat (AI coach)');
  vm.runInContext('setLang("en");', ctx);
  assert.equal(vm.runInContext(`fmtAdjustLog(${JSON.stringify(bareStructEnName)})`, ctx), 'Barbell Squat → Split Squat (AI coach)');

  const bareStructZhName = {
    id: 's2', date: '2026-12-01', scope: 'long', kind: 'swap',
    from: '深蹲', to: '分腿蹲（AI 建议）',
    text: '深蹲 换成 分腿蹲（AI 建议）'
  };
  vm.runInContext('setLang("zh");', ctx);
  assert.equal(vm.runInContext(`fmtAdjustLog(${JSON.stringify(bareStructZhName)})`, ctx), '深蹲 换成 分腿蹲（AI 建议）');
  vm.runInContext('setLang("en");', ctx);
  assert.equal(vm.runInContext(`fmtAdjustLog(${JSON.stringify(bareStructZhName)})`, ctx), 'Barbell Squat → 分腿蹲（AI 建议）');

  // 2. Text-only no-prescription swaps with literal "(AI coach)" / "（AI 建议）" inside target exercise name
  for (const [raw, expectedZh, expectedEn] of [
    ['深蹲 换成 Split Squat (AI coach)', '深蹲 换成 Split Squat (AI coach)', 'Barbell Squat → Split Squat (AI coach)'],
    ['Barbell Squat → Split Squat (AI coach)', '深蹲 换成 Split Squat (AI coach)', 'Barbell Squat → Split Squat (AI coach)'],
    ['深蹲 换成 分腿蹲（AI 建议）', '深蹲 换成 分腿蹲（AI 建议）', 'Barbell Squat → 分腿蹲（AI 建议）'],
    ['Today only: "Barbell Squat" → Split Squat (AI coach)', '只改今天：「深蹲」→ Split Squat (AI coach)', 'Today only: "Barbell Squat" → Split Squat (AI coach)']
  ]) {
    vm.runInContext('setLang("zh");', ctx);
    assert.equal(vm.runInContext(`fmtAdjustLog({ date:"2026-12-01", text:${JSON.stringify(raw)} })`, ctx), expectedZh, `zh bare: ${raw}`);
    vm.runInContext('setLang("en");', ctx);
    assert.equal(vm.runInContext(`fmtAdjustLog({ date:"2026-12-01", text:${JSON.stringify(raw)} })`, ctx), expectedEn, `en bare: ${raw}`);
  }

  // 3. Structured record WITH prescription where `to` ends in "(AI coach)":
  //    (a) without trailing coach suffix -> never falsely infers viaCoach
  const prescNoCoach = {
    kind: 'edit', scope: 'long', from: '深蹲', to: 'Split Squat (AI coach)',
    sets: 3, lo: 8, hi: 12,
    text: '「深蹲」长期换成 Split Squat (AI coach) 3组 × 8–12次'
  };
  vm.runInContext('setLang("zh");', ctx);
  assert.equal(
    vm.runInContext(`fmtAdjustLog(${JSON.stringify(prescNoCoach)})`, ctx),
    '「深蹲」长期换成 Split Squat (AI coach) 3组 × 8–12次'
  );
  vm.runInContext('setLang("en");', ctx);
  assert.equal(
    vm.runInContext(`fmtAdjustLog(${JSON.stringify(prescNoCoach)})`, ctx),
    '"Barbell Squat" changed long-term to Split Squat (AI coach) 3 sets × 8–12 reps'
  );

  //    (b) malformed text missing prescription while `to` ends in "(AI coach)" -> still never falsely infers viaCoach
  const prescMalformedText = {
    kind: 'edit', scope: 'long', from: '深蹲', to: 'Tempo 3×8–12 (AI coach)',
    sets: 3, lo: 8, hi: 12,
    text: '「深蹲」长期换成 Tempo 3×8–12 (AI coach)'
  };
  vm.runInContext('setLang("zh");', ctx);
  assert.equal(
    vm.runInContext(`fmtAdjustLog(${JSON.stringify(prescMalformedText)})`, ctx),
    '「深蹲」长期换成 Tempo 3×8–12 (AI coach) 3组 × 8–12次'
  );
  vm.runInContext('setLang("en");', ctx);
  assert.equal(
    vm.runInContext(`fmtAdjustLog(${JSON.stringify(prescMalformedText)})`, ctx),
    '"Barbell Squat" changed long-term to Tempo 3×8–12 (AI coach) 3 sets × 8–12 reps'
  );

  //    (c) with genuine trailing AI suffix after the prescription -> preserves AI suffix once without altering `to`
  const prescWithCoach = {
    kind: 'edit', scope: 'long', from: '深蹲', to: 'Split Squat (AI coach)',
    sets: 3, lo: 8, hi: 12,
    text: '「深蹲」长期换成 Split Squat (AI coach) 3组 × 8–12次（AI 建议）'
  };
  vm.runInContext('setLang("zh");', ctx);
  assert.equal(
    vm.runInContext(`fmtAdjustLog(${JSON.stringify(prescWithCoach)})`, ctx),
    '「深蹲」长期换成 Split Squat (AI coach) 3组 × 8–12次（AI 建议）'
  );
  vm.runInContext('setLang("en");', ctx);
  assert.equal(
    vm.runInContext(`fmtAdjustLog(${JSON.stringify(prescWithCoach)})`, ctx),
    '"Barbell Squat" changed long-term to Split Squat (AI coach) 3 sets × 8–12 reps (AI coach)'
  );

  // 4. Today-only adjustment history preserves explicit AI suffix in both zh and en
  for (const [raw, expectedZh, expectedEn] of [
    [
      'Today only: "Barbell Squat" → Leg Press 3 sets × 8–12 reps (AI coach)',
      '只改今天：「深蹲」→ 腿举 3组 × 8–12次（AI 建议）',
      'Today only: "Barbell Squat" → Leg Press 3 sets × 8–12 reps (AI coach)'
    ],
    [
      '仅今天：「平板杠铃卧推」换成 上斜哑铃卧推 3组 × 8–12次（AI 建议）',
      '只改今天：「平板杠铃卧推」→ 上斜哑铃卧推 3组 × 8–12次（AI 建议）',
      'Today only: "Barbell Bench Press" → Incline Dumbbell Bench Press 3 sets × 8–12 reps (AI coach)'
    ],
    [
      '只改今天（已保存记录）：「深蹲」→ 腿举 3组 × 8–12次（AI 建议）',
      '只改今天（已保存记录）：「深蹲」→ 腿举 3组 × 8–12次（AI 建议）',
      'Today only (saved workout): "Barbell Squat" → Leg Press 3 sets × 8–12 reps (AI coach)'
    ]
  ]) {
    vm.runInContext('setLang("zh");', ctx);
    assert.equal(vm.runInContext(`fmtAdjustLog({ date:"2026-12-01", text:${JSON.stringify(raw)} })`, ctx), expectedZh, `zh today: ${raw}`);
    vm.runInContext('setLang("en");', ctx);
    assert.equal(vm.runInContext(`fmtAdjustLog({ date:"2026-12-01", text:${JSON.stringify(raw)} })`, ctx), expectedEn, `en today: ${raw}`);
  }

  // Structured today-only with explicit AI suffix
  const structTodayCoach = {
    kind: 'swap', scope: 'today', from: '深蹲', to: '腿举',
    sets: 3, lo: 8, hi: 12,
    text: 'Today only: "Barbell Squat" → Leg Press 3 sets × 8–12 reps (AI coach)'
  };
  vm.runInContext('setLang("zh");', ctx);
  assert.equal(
    vm.runInContext(`fmtAdjustLog(${JSON.stringify(structTodayCoach)})`, ctx),
    '只改今天：「深蹲」→ 腿举 3组 × 8–12次（AI 建议）'
  );
  vm.runInContext('setLang("en");', ctx);
  assert.equal(
    vm.runInContext(`fmtAdjustLog(${JSON.stringify(structTodayCoach)})`, ctx),
    'Today only: "Barbell Squat" → Leg Press 3 sets × 8–12 reps (AI coach)'
  );
});

test('Codex Round 3 regressions: structured suffix inference preserves AI annotation for case variants of known exercises (long-term & today-only)', () => {
  const { ctx } = createEnv({ lang: 'zh' });

  const longCaseVariant = {
    kind: 'edit', scope: 'long', from: '深蹲', to: '腿举',
    sets: 3, lo: 8, hi: 12,
    text: '"Barbell Squat" changed long-term to LEG PRESS 3 sets × 8–12 reps (AI suggestion)'
  };
  vm.runInContext('setLang("zh");', ctx);
  assert.equal(
    vm.runInContext(`fmtAdjustLog(${JSON.stringify(longCaseVariant)})`, ctx),
    '「深蹲」长期换成 腿举 3组 × 8–12次（AI 建议）'
  );
  vm.runInContext('setLang("en");', ctx);
  assert.equal(
    vm.runInContext(`fmtAdjustLog(${JSON.stringify(longCaseVariant)})`, ctx),
    '"Barbell Squat" changed long-term to Leg Press 3 sets × 8–12 reps (AI coach)'
  );

  const todayCaseVariant = {
    kind: 'swap', scope: 'today', from: '深蹲', to: '腿举',
    sets: 3, lo: 8, hi: 12,
    text: 'Today only: "BARBELL SQUAT" → leg press 3 sets × 8–12 reps (AI coach)'
  };
  vm.runInContext('setLang("zh");', ctx);
  assert.equal(
    vm.runInContext(`fmtAdjustLog(${JSON.stringify(todayCaseVariant)})`, ctx),
    '只改今天：「深蹲」→ 腿举 3组 × 8–12次（AI 建议）'
  );
  vm.runInContext('setLang("en");', ctx);
  assert.equal(
    vm.runInContext(`fmtAdjustLog(${JSON.stringify(todayCaseVariant)})`, ctx),
    'Today only: "Barbell Squat" → Leg Press 3 sets × 8–12 reps (AI coach)'
  );

  const editSameCaseVariant = {
    kind: 'edit', scope: 'long', from: '深蹲',
    sets: 3, lo: 8, hi: 12,
    text: '"BARBELL SQUAT" set to 3 sets × 8–12 reps (AI suggestion)'
  };
  vm.runInContext('setLang("zh");', ctx);
  assert.equal(
    vm.runInContext(`fmtAdjustLog(${JSON.stringify(editSameCaseVariant)})`, ctx),
    '「深蹲」长期换成 深蹲 3组 × 8–12次（AI 建议）'
  );
  vm.runInContext('setLang("en");', ctx);
  assert.equal(
    vm.runInContext(`fmtAdjustLog(${JSON.stringify(editSameCaseVariant)})`, ctx),
    '"Barbell Squat" changed long-term to Barbell Squat 3 sets × 8–12 reps (AI coach)'
  );
});

test('all 30 bilingual microcopy improvements render cleanly across Today, Meals, Progress, Review, Me, and Login (zh & en)', () => {
  const days = {
    '2026-11-30': {
      date: '2026-11-30',
      checkin: { weight: 72.4, steps: 9500, sleep: 7.5 },
      meals: [{ id: 'm1', type: '午餐', time: '12:30', text: 'Chicken rice', est: { kcal: 650, protein: 45, carbs: 70, fat: 15 } }],
      workout: {
        done: true, key: 'pull', feel: 3, pain: 'pain', painArea: 'right shoulder',
        exercises: [{ name: '平板杠铃卧推', sets: [{ w: '60', r: '6' }] }, { name: '引体向上（能做 6 个后负重）', sets: [{ w: '0', r: '10' }] }]
      }
    },
    '2026-12-01': {
      date: '2026-12-01',
      checkin: { weight: 72.2, steps: 8800, sleep: 8 },
      meals: [
        { id: 'm2', type: '早餐', time: '08:00', text: 'Eggs', est: { kcal: 500, protein: 35, carbs: 40, fat: 18 } },
        { id: 'm3', type: '午餐', time: '13:00', text: 'Beef', est: { kcal: 700, protein: 50, carbs: 60, fat: 22 } },
        { id: 'm4', type: '晚餐', time: '19:00', text: 'Fish', est: { kcal: 600, protein: 45, carbs: 50, fat: 18 } }
      ]
    },
    '2026-12-02': {
      date: '2026-12-02',
      override: 'legs',
      meals: [{ id: 'm5', type: '午餐', time: '12:10', text: 'Salad', photo: 'blob1', visionReq: { status: 'pending', at: '2026-12-02T11:59:00Z' } }]
    }
  };
  const feedback = [{
    id: 'fb1', createdAt: '2026-12-01T10:00:00Z', userText: 'knee sore',
    summary: 'Looks good.', good: ['Consistent'], issues: [],
    adjustments: [{ kind: 'edit', from: '深蹲', to: '腿举', sets: 3, lo: 8, hi: 12, text: 'Swap to leg press' }],
    applied: [], declined: [0]
  }];

  // --- ZH checks ---
  const zh = createEnv({ lang: 'zh', today: '2026-12-02', days, feedback });
  // #4 & #5 Bottom nav keeps internal data-v="fb" while displaying 复盘
  assert.match(zh.tabsEl.innerHTML, /data-v="fb"[^>]*>[\s\S]*?<span>复盘<\/span>/);
  // #1, #2, #6, #8, #9, #10, #14 Today workout card
  assert.match(zh.appEl.innerHTML, /开始组间休息 3 分钟/);
  assert.match(zh.appEl.innerHTML, /3组 × 4–6次/);
  assert.match(zh.appEl.innerHTML, />换动作 \/ 调整</);
  assert.match(zh.appEl.innerHTML, /<span class="n">第1组<\/span>/);
  assert.match(zh.appEl.innerHTML, /建议组间休息 2–3 分钟。/);
  assert.match(zh.appEl.innerHTML, /每组输入会自动暂存草稿/);
  assert.match(zh.appEl.innerHTML, /睡眠 小时/);

  // #7 Rest timer bar uses Chinese -15 秒 / +30 秒
  vm.runInContext('startRestTimer("平板杠铃卧推", 180);', zh.ctx);
  const rtHtmlZh = vm.runInContext('restTimerBarHtml()', zh.ctx);
  assert.match(rtHtmlZh, />-15 秒</);
  assert.match(rtHtmlZh, />\+30 秒</);

  // #3 & #12 Editor copy
  vm.runInContext('openEditor(0); S.ed.ai = [{ name: "上斜哑铃卧推", sets: 3, lo: 8, hi: 12, why: "护肩" }]; render();', zh.ctx);
  assert.match(zh.appEl.innerHTML, /上斜哑铃卧推 · 3组 × 8–12次/);
  assert.match(zh.appEl.innerHTML, /以后每次「腿\+肩」练都换/);
  assert.match(zh.appEl.innerHTML, />恢复原计划动作</);
  vm.runInContext('S.ed = null;', zh.ctx);

  // #25 Past date check-in & food titles + 更新打卡
  vm.runInContext('S.date = "2026-11-30"; render();', zh.ctx);
  assert.match(zh.appEl.innerHTML, />当日打卡</);
  assert.match(zh.appEl.innerHTML, />更新打卡</);
  assert.match(zh.appEl.innerHTML, />当日饮食</);

  // #3 Rest day mobility includes explicit units
  vm.runInContext('S.date = "2026-12-01"; render();', zh.ctx);
  assert.match(zh.appEl.innerHTML, /2组×15次/);
  assert.match(zh.appEl.innerHTML, /3组×30秒/);

  // #15 & #26 Meals tab (past date title + pending photo estimating hint)
  vm.runInContext('S.tab = "food"; S.date = "2026-11-30"; render();', zh.ctx);
  assert.match(zh.appEl.innerHTML, />当日饮食记录</);
  assert.match(zh.appEl.innerHTML, />估算方式</);
  vm.runInContext('S.date = "2026-12-02"; render();', zh.ctx);
  assert.match(zh.appEl.innerHTML, /识别照片中，约需 1 分钟，完成后自动更新/);

  // #16, #17, #27 Progress/Log tab
  vm.runInContext('S.tab = "log"; render();', zh.ctx);
  assert.match(zh.appEl.innerHTML, />当前周次</);
  assert.match(zh.appEl.innerHTML, />计划收支 kcal</);
  assert.match(zh.appEl.innerHTML, />每日总消耗 kcal</);
  assert.match(zh.appEl.innerHTML, /72\.4 kg/);
  assert.match(zh.appEl.innerHTML, /睡眠 7\.5 小时/);
  assert.match(zh.appEl.innerHTML, /60kg × 6次/);
  assert.match(zh.appEl.innerHTML, /预计变化/);

  // #4 Review tab (updated for Wave 2 two-part Review split)
  vm.runInContext('S.tab = "fb"; render();', zh.ctx);
  assert.match(zh.appEl.innerHTML, />本周自动检查</);
  assert.match(zh.appEl.innerHTML, />请 AI 教练复盘近 14 天</);
  assert.match(zh.appEl.innerHTML, />开始 AI 复盘</);
  assert.match(zh.appEl.innerHTML, /AI 教练复盘 · 2026-12-01/);

  // #17, #19, #20, #29 Me tab & error messages
  vm.runInContext('S.tab = "me"; render();', zh.ctx);
  assert.match(zh.appEl.innerHTML, /基础代谢（BMR/);
  assert.match(zh.appEl.innerHTML, /每日总消耗（TDEE）/);
  assert.match(zh.appEl.innerHTML, /重量降到约 60%，组数减半/);
  assert.doesNotMatch(zh.appEl.innerHTML, /纲领改了之后，这里的规则需要同步更新/);
  assert.match(zh.appEl.innerHTML, /数据已同步到你的账号云端/);
  assert.doesNotMatch(vm.runInContext('I18N.zh["err.or_key"]', zh.ctx), /OpenRouter|我的 → AI 服务/);
  assert.doesNotMatch(vm.runInContext('I18N.zh["err.or_credit"]', zh.ctx), /OpenRouter/);
  assert.doesNotMatch(vm.runInContext('I18N.zh["err.aiNetwork"]', zh.ctx), /OpenRouter/);

  // --- EN checks ---
  const en = createEnv({ lang: 'en', today: '2026-12-02', days, feedback });
  // #4 & #5 Bottom nav: Today / Meals / Progress / Review / Me
  assert.match(en.tabsEl.innerHTML, /data-v="log"[^>]*>[\s\S]*?<span>Progress<\/span>/);
  assert.match(en.tabsEl.innerHTML, /data-v="fb"[^>]*>[\s\S]*?<span>Review<\/span>/);
  // #1, #2, #6, #8, #9, #10, #14, #23 Today workout card
  assert.match(en.appEl.innerHTML, /Start 3 min rest/);
  assert.match(en.appEl.innerHTML, /3 sets × 4–6 reps/);
  assert.match(en.appEl.innerHTML, />Swap \/ Edit</);
  assert.match(en.appEl.innerHTML, /<span class="n">Set 1<\/span>/);
  assert.match(en.appEl.innerHTML, /1–2 reps to spare/);
  assert.match(en.appEl.innerHTML, /Suggested rest: 2–3 min\./);
  assert.match(en.appEl.innerHTML, /Sets auto-save as a draft/);
  assert.match(en.appEl.innerHTML, /Sleep \(hrs\)/);
  assert.equal(CJK_RE.test(visibleTextOf(en.appEl.innerHTML)), false, 'EN Today must contain zero CJK');

  // #25 Past date Day's Nutrition + Update check-in
  vm.runInContext('S.date = "2026-11-30"; render();', en.ctx);
  assert.match(en.appEl.innerHTML, />Update check-in</);
  assert.match(en.appEl.innerHTML, />Day&#39;s Nutrition</);

  // #15, #26, #27 Meals tab singular meal + photo estimating hint
  vm.runInContext('S.tab = "food"; S.date = "2026-11-30"; render();', en.ctx);
  assert.match(en.appEl.innerHTML, /1 meal logged, 1 with macros\./);
  assert.match(en.appEl.innerHTML, />Entry mode</);
  vm.runInContext('S.date = "2026-12-02"; render();', en.ctx);
  assert.match(en.appEl.innerHTML, /Estimating from photo \(~1 min\) — updates automatically/);
  assert.equal(CJK_RE.test(visibleTextOf(en.appEl.innerHTML)), false, 'EN Meals must contain zero CJK');

  // #11, #16, #17, #27 Progress tab
  vm.runInContext('S.tab = "log"; render();', en.ctx);
  assert.match(en.appEl.innerHTML, />Target kcal</);
  assert.match(en.appEl.innerHTML, />Est\. burn kcal</);
  assert.match(en.appEl.innerHTML, /Across 1 fully logged day in the last 7 days/);
  assert.match(en.appEl.innerHTML, /72\.4 kg/);
  assert.match(en.appEl.innerHTML, /1 meal · 650 kcal · 45 g protein/);
  assert.match(en.appEl.innerHTML, /3 meals · 1800 kcal · 130 g protein/);
  assert.match(en.appEl.innerHTML, /60kg × 6 reps/);
  assert.equal(CJK_RE.test(visibleTextOf(en.appEl.innerHTML)), false, 'EN Progress must contain zero CJK');

  // #4, #27, #28 Review tab (updated for Wave 2 two-part Review split)
  vm.runInContext('S.tab = "fb"; render();', en.ctx);
  assert.match(en.appEl.innerHTML, />Automatic Check-In</);
  assert.match(en.appEl.innerHTML, />14-Day AI Coach Review</);
  assert.match(en.appEl.innerHTML, />Run 14-day AI review</);
  assert.match(en.appEl.innerHTML, />Reconsider</);
  assert.match(en.appEl.innerHTML, /Clear pain logged in 1 session over 14 days/);
  assert.equal(CJK_RE.test(visibleTextOf(en.appEl.innerHTML)), false, 'EN Review must contain zero CJK');

  // #17, #20, #29 Me tab
  vm.runInContext('S.tab = "me"; render();', en.ctx);
  assert.match(en.appEl.innerHTML, /Basal metabolic rate \(BMR/);
  assert.match(en.appEl.innerHTML, /29 yrs/);
  assert.match(en.appEl.innerHTML, /16% body fat/);
  assert.match(en.appEl.innerHTML, /~60% weight and half sets for 7 days/);
  assert.equal(CJK_RE.test(visibleTextOf(en.appEl.innerHTML)), false, 'EN Me must contain zero CJK');

  // #30 Login page static + JS strings
  const loginHtml = fs.readFileSync(path.join(ROOT, 'public/login.html'), 'utf8');
  const loginJs = fs.readFileSync(path.join(ROOT, 'public/site/login.js'), 'utf8');
  assert.match(loginHtml, /无法登录？发邮件联系我们/);
  assert.match(loginJs, /无法登录？发邮件联系我们/);
  assert.match(loginJs, /Can't sign in\? Email support/);
});

function resolvePlaywright() {
  const candidates = ['playwright-core', 'playwright'];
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
        || process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ritual-ux-copy-test-'));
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

test('headless Chromium mobile layout (390×844): zero horizontal overflow across all 5 tabs, rest timer bar, and exercise cards in zh/en & light/dark', async t => {
  const pw = resolvePlaywright();
  if (!pw) {
    t.skip('Playwright/Chromium not installed in this environment');
    return;
  }

  const srv = await startTestServer(t);
  const issued = spawnSync(process.execPath, ['scripts/auth-admin.js', 'invite', 'uxcopy@example.com'], {
    cwd: ROOT, env: srv.env, encoding: 'utf8', timeout: 5000
  });
  assert.equal(issued.status, 0, issued.stderr);
  const invite = JSON.parse(issued.stdout);
  const pwStr = 'uxcopy-strong-password-123';

  const browser = await pw.chromium.launch({
    executablePath: pw.executablePath,
    headless: true,
    args: ['--no-sandbox']
  });
  t.after(async () => { await browser.close(); });

  const bctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-CN' });
  const page = await bctx.newPage();

  // Accept invite, verify email, log in, and complete initial setup
  await page.goto(`${srv.base}/login.html?invite=${encodeURIComponent(invite.token)}&email=${encodeURIComponent(invite.email)}`);
  await page.locator('#n').fill('Copy Tester');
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
  await page.locator('#f-age').fill('29');
  await page.locator('#f-height').fill('176');
  await page.locator('#f-weight').fill('72');
  await page.locator('#f-bf').fill('16');
  await page.locator('input[name="injuries"][value="shoulder"]').check();
  await page.locator('button[type="submit"]').click();
  await page.locator('nav#tabs').waitFor({ state: 'visible' });

  // Seed active strength day, check-in, meal, cardio, and legacy adjustLog entry
  await page.evaluate(async () => {
    const td = todayStr();
    await updateProfile(p => {
      p.guideDismissed = true;
      p.adjustLog = [{ date: '2026-11-20', text: '「平板杠铃卧推」长期换成 上斜哑铃卧推 3×8–12' }];
    });
    await updateDay(td, d => {
      d.override = 'push';
      d.checkin = { weight: 72.4, steps: 9200, sleep: 7.5 };
      d.meals = [{ id: 'm1', type: '午餐', time: '12:30', text: 'Chicken rice', est: { kcal: 650, protein: 48, carbs: 70, fat: 15 } }];
      d.cardio = [{ id: 'c1', type: 'incline_walk', minutes: 20, intensity: 'mod' }];
    });
  });

  for (const scheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const lang of ['zh', 'en']) {
      await page.evaluate(l => {
        setLang(l);
        S.tab = 'today';
        lsSet('bj-tab', 'today');
        render();
      }, lang);
      await page.locator('#today-plan-heading').waitFor({ state: 'visible' });

      // Start rest timer so the floating/inline rest timer bar is also measured
      const firstRestBtn = page.locator('button[data-act="rest-start"]').first();
      await firstRestBtn.waitFor({ state: 'visible' });
      const restText = (await firstRestBtn.textContent()).trim();
      if (lang === 'zh') {
        assert.match(restText, /^开始组间休息 /);
      } else {
        assert.match(restText, /^Start .+ rest$/);
      }
      await firstRestBtn.click();
      await page.locator('#rest-timer-bar').waitFor({ state: 'visible' });

      // Verify nav labels & zero horizontal overflow across all 5 tabs
      const navLabels = await page.locator('#tabs button span').allTextContents();
      assert.deepEqual(
        navLabels,
        lang === 'zh' ? ['今天', '饮食', '记录', '复盘', '我的'] : ['Today', 'Meals', 'Progress', 'Review', 'Me']
      );

      for (const tab of ['today', 'food', 'log', 'fb', 'me']) {
        await page.locator(`#tabs button[data-v="${tab}"]`).click();
        await page.waitForTimeout(50);
        const metrics = await page.evaluate(() => {
          const vw = document.documentElement.clientWidth;
          const sw = document.documentElement.scrollWidth;
          const navBtns = [...document.querySelectorAll('#tabs button')].map(b => {
            const r = b.getBoundingClientRect();
            return { text: b.textContent.trim(), left: r.left, right: r.right, width: r.width };
          });
          const exHeaders = [...document.querySelectorAll('.ex-h')].map(el => {
            const r = el.getBoundingClientRect();
            return { right: r.right, presc: el.querySelector('.presc')?.textContent?.trim() || '' };
          });
          const setLabels = [...document.querySelectorAll('.sets .n')].slice(0, 3).map(el => ({
            text: el.textContent.trim(),
            clipped: el.scrollWidth > el.clientWidth + 1
          }));
          const rtBtns = [...document.querySelectorAll('#rest-timer-bar .rest-controls button')].map(b => ({
            text: b.textContent.trim(),
            right: b.getBoundingClientRect().right
          }));
          return { vw, sw, navBtns, exHeaders, setLabels, rtBtns };
        });

        assert.ok(
          metrics.sw <= metrics.vw,
          `${lang}/${scheme}/${tab}: horizontal overflow detected (scrollWidth=${metrics.sw} > clientWidth=${metrics.vw})`
        );
        for (const nb of metrics.navBtns) {
          assert.ok(nb.left >= -1 && nb.right <= metrics.vw + 1, `${lang}/${scheme}/${tab}: nav tab "${nb.text}" out of bounds`);
        }
        if (tab === 'today') {
          assert.ok(metrics.exHeaders.length > 0, 'expected exercise cards on Today');
          for (const h of metrics.exHeaders) {
            assert.ok(h.right <= metrics.vw + 1, `${lang}/${scheme}: .ex-h overflows viewport`);
            if (lang === 'zh') assert.match(h.presc, /组/);
            else assert.match(h.presc, /sets?/);
          }
          for (const sl of metrics.setLabels) {
            assert.equal(sl.clipped, false, `${lang}/${scheme}: set label "${sl.text}" clipped`);
          }
          for (const rb of metrics.rtBtns) {
            assert.ok(rb.right <= metrics.vw + 1, `${lang}/${scheme}: rest timer button "${rb.text}" overflows viewport`);
          }
        }
      }
    }
  }
});
