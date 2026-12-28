"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { TOOL_SPECS } = require("../lib/mcp");

const ROOT = path.join(__dirname, "..");

function loadPlaywright() {
  const candidates = ["playwright"];
  const home = os.homedir();
  for (const rel of [
    ".claude/skills/gstack/node_modules/playwright",
    ".agents/skills/gstack/node_modules/playwright",
  ]) {
    candidates.push(path.join(home, rel));
  }
  const npxDir = path.join(home, ".npm", "_npx");
  if (fs.existsSync(npxDir)) {
    for (const entry of fs.readdirSync(npxDir)) {
      candidates.push(path.join(npxDir, entry, "node_modules", "playwright"));
    }
  }
  for (const spec of candidates) {
    try {
      const pw = require(spec);
      const execPath = process.env.CHROMIUM_PATH
        || (fs.existsSync("/usr/bin/chromium") ? "/usr/bin/chromium"
          : fs.existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome"
            : pw.chromium.executablePath());
      if (execPath && fs.existsSync(execPath)) {
        return { chromium: pw.chromium, executablePath: execPath };
      }
    } catch {}
  }
  return null;
}

function sha256File(p) {
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function startLocalServer(t, { withDir = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lr-s5-fixes-"));
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      DATA_DIR: dir,
      MAIL_MODE: "file",
      COOKIE_SECURE: "0",
      AUTH_BASE_URL: baseUrl,
      AUTH_SECRET: "stage5-fixes-test-secret-with-32-chars-minimum",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode === null) {
      const done = new Promise(resolve => child.once("exit", resolve));
      child.kill();
      await done;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    let buf = "", errBuf = "";
    const timer = setTimeout(() => reject(new Error("server startup timeout: " + errBuf + buf)), 10000);
    child.stderr.on("data", d => { errBuf += d.toString(); });
    child.stdout.on("data", d => {
      buf += d.toString();
      if (buf.includes(`:${port}`)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", code => {
      clearTimeout(timer);
      reject(new Error(`server exited early (${code}): ${errBuf}`));
    });
  });
  return withDir ? { baseUrl, dir } : baseUrl;
}

test("double npm run build is byte-deterministic for index.html, csp-hashes.json, and leanritual-cli.tgz", () => {
  const r1 = spawnSync(process.execPath, ["build.js"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(r1.status, 0, r1.stderr);
  const targets = [
    path.join(ROOT, "public/index.html"),
    path.join(ROOT, "public/csp-hashes.json"),
    path.join(ROOT, "public/downloads/leanritual-cli.tgz"),
  ];
  const before = targets.map(sha256File);

  const r2 = spawnSync(process.execPath, ["build.js"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(r2.status, 0, r2.stderr);
  const after = targets.map(sha256File);
  assert.deepEqual(after, before, "Double build must produce identical SHA-256 hashes");
});

test("every exported MCP tool in lib/mcp.js is documented in README.md, public/llms.txt, and exposure.manifest.json", () => {
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  const llms = fs.readFileSync(path.join(ROOT, "public/llms.txt"), "utf8");
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "exposure.manifest.json"), "utf8"));
  const readmeRule = manifest.content_assertions.find(r => r.file === "README.md");
  const llmsRule = manifest.content_assertions.find(r => r.file === "public/llms.txt");
  assert.ok(readmeRule && llmsRule, "exposure.manifest.json must declare content_assertions for README.md and public/llms.txt");

  const toolNames = TOOL_SPECS.map(t => t.name);
  assert.ok(toolNames.length >= 8, "Expected at least 8 MCP tools");
  for (const name of toolNames) {
    assert.ok(readme.includes(name), `README.md must document MCP tool: ${name}`);
    assert.ok(llms.includes(name), `public/llms.txt must document MCP tool: ${name}`);
    assert.ok(readmeRule.must_contain.includes(name), `exposure.manifest.json README.md assertion missing tool: ${name}`);
    assert.ok(llmsRule.must_contain.includes(name), `exposure.manifest.json llms.txt assertion missing tool: ${name}`);
  }
});

test("multi-line mobile toast CSS avoids 99px pill clipping and wraps unbroken 80-char tokens cleanly on 390x844", async t => {
  for (const rel of ["app/index.html", "public/index.html"]) {
    const html = fs.readFileSync(path.join(ROOT, rel), "utf8");
    const m = html.match(/\.toast\{([^}]+)\}/);
    assert.ok(m, `${rel} must define .toast rule`);
    assert.ok(!m[1].includes("border-radius:99px"), `${rel} .toast must not use border-radius:99px`);
    assert.ok(m[1].includes("max-width:"), `${rel} .toast must set max-width for mobile wrapping`);
    assert.ok(m[1].includes("overflow-wrap:anywhere"), `${rel} .toast must set overflow-wrap:anywhere`);
  }

  const pw = loadPlaywright();
  if (!pw) {
    assert.notEqual(process.env.REQUIRE_PLAYWRIGHT, "1", "Playwright Chromium is required when REQUIRE_PLAYWRIGHT=1");
    return; // Local environments without Chromium still assert the compiled CSS above.
  }
  const cssMatch = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8").match(/<style>([\s\S]*?)<\/style>/);
  assert.ok(cssMatch, "public/index.html must contain compiled <style>");
  const browser = await pw.chromium.launch({ executablePath: pw.executablePath, headless: true });
  t.after(() => browser.close());
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  t.after(() => ctx.close());
  const page = await ctx.newPage();
  const longToken = "W".repeat(80);
  await page.setContent(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${cssMatch[1]}</style></head><body><main style="min-height:100vh"></main><div id="toast" class="toast" role="status">Added ${longToken}</div></body></html>`);
  const metrics = await page.evaluate(() => {
    const el = document.getElementById("toast");
    const r = el.getBoundingClientRect();
    return {
      x: r.x,
      width: r.width,
      right: r.x + r.width,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      docScrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    };
  });
  assert.ok(metrics.x >= 0, `toast left edge must be >= 0, got ${metrics.x}`);
  assert.ok(metrics.right <= 390, `toast right edge must be <= 390, got ${metrics.right}`);
  assert.ok(metrics.scrollWidth <= metrics.clientWidth + 1, `toast content must wrap without clipping (${metrics.scrollWidth} > ${metrics.clientWidth})`);
  assert.ok(metrics.docScrollWidth <= 390, `document must have 0px horizontal overflow, got ${metrics.docScrollWidth}`);
});

test("CLI wrong-input validation rejects missing/blank flags, invalid calendar dates, out-of-range bounds, and zero-rep sets locally (<500ms, 0 network requests) and guards interactive TTY", async t => {
  const cli = path.join(ROOT, "bin/leanritual.js");
  let trapRequests = 0;
  const trap = http.createServer((req, res) => {
    trapRequests++;
    res.writeHead(500);
    res.end("unexpected network call");
  });
  await new Promise(resolve => trap.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => trap.close(resolve)));
  const trapBase = `http://127.0.0.1:${trap.address().port}`;

  const badCases = [
    [["meal", "--slot", "badslot", "--name", "Oats", "--kcal", "400", "--protein", "30"], /Invalid --slot/],
    [["meal", "--name", "Oats", "--kcal", "--protein", "42"], /Flag --kcal requires a value/],
    [["meal", "--name", "Oats", "--kcal", "-5", "--protein", "42"], /Invalid --kcal/],
    [["meal", "--name", "Oats", "--kcal", "400", "--protein", ""], /Flag --protein requires a non-empty value/],
    [["checkin", "72", "--steps"], /Flag --steps requires a value/],
    [["checkin", "72", "--steps", ""], /Flag --steps requires a non-empty value/],
    [["checkin", "72", "--steps=   "], /Flag --steps requires a non-empty value/],
    [["checkin", "72", "--unit", "stones"], /Invalid --unit/],
    [["checkin", "72", "--date", "12/27/2026"], /Invalid --date/],
    [["checkin", "72", "--date", "2026-02-30"], /Invalid calendar --date/],
    [["checkin", "72", "--date", "2026-04-31"], /Invalid calendar --date/],
    [["checkin", "351", "--unit", "kg"], /Invalid weight/],
    [["checkin", "19", "--unit", "kg"], /Invalid weight/],
    [["checkin", "772", "--unit", "lb"], /Invalid weight/],
    [["log", "Press", "20x0"], /reps must be an integer between 1 and 3600/],
    [["log", "Press", "20x5.5"], /reps must be an integer between 1 and 3600/],
    [["log", "Plank", "0s"], /seconds must be an integer between 1 and 3600/],
    [["log", "Plank", "0.2s"], /seconds must be an integer between 1 and 3600/],
    [["log", "Press", "2001x5"], /weight must be between 0 and 2000/],
    [["log", "--json", '{"exercises":[{"name":"Press","sets":[{"weight":20,"reps":0}]}]}'], /integer reps in 1\.\.3600/],
    [["log", "--json", '{"exercises":[{"name":"Press","sets":[{"weight":20,"reps":0.2}]}]}'], /integer reps in 1\.\.3600/],
    [["log", "--json", '{"exercises":[{"name":"Plank","sets":[{"weight":0,"seconds":0.2}]}]}'], /integer seconds in 1\.\.3600/],
    [["feedback", "hello", "--kind", "invalid_kind"], /Invalid --kind/],
    [["feedback", "x".repeat(2001)], /maximum 2000 characters/],
    [["progress", "--days", "999"], /Invalid --days/],
    [["progress", "--days", "3"], /Invalid --days/],
  ];
  for (const [args, pattern] of badCases) {
    const t0 = Date.now();
    const res = spawnSync(process.execPath, [cli, ...args], {
      env: { PATH: process.env.PATH, LEANRITUAL_TOKEN: "dummy_token", LEANRITUAL_BASE_URL: trapBase },
      encoding: "utf8",
      timeout: 3000,
    });
    const elapsed = Date.now() - t0;
    assert.equal(res.status, 1, `Expected exit 1 for ${args.join(" ")}, got ${res.status} (stderr=${res.stderr})`);
    assert.match(res.stderr, pattern, `Unexpected stderr for ${args.join(" ")}: ${res.stderr}`);
    assert.ok(elapsed < 500, `Expected <500ms local fast-fail for ${args.join(" ")}, took ${elapsed}ms`);
  }
  assert.equal(trapRequests, 0, `CLI must make zero network requests on invalid inputs, got ${trapRequests}`);

  // Interactive PTY TTY guard on `leanritual mcp` (must exit promptly with stderr hint, never hang or race exit)
  const ptyCheck = spawnSync("python3", ["-c", `
import os, pty, select, subprocess, sys, time
master, slave = pty.openpty()
proc = subprocess.Popen([sys.argv[1], sys.argv[2], "mcp"], stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
out = b""
deadline = time.time() + 2.5
while time.time() < deadline:
    r, _, _ = select.select([master], [], [], 0.1)
    if r:
        try:
            chunk = os.read(master, 4096)
            if not chunk: break
            out += chunk
        except OSError:
            break
    if proc.poll() is not None:
        break
try:
    rc = proc.wait(timeout=5)
except subprocess.TimeoutExpired:
    proc.terminate()
    try:
        rc = proc.wait(timeout=2)
    except subprocess.TimeoutExpired:
        proc.kill()
        rc = proc.wait(timeout=2)
os.close(master)
print("RC=" + str(rc))
print(out.decode("utf-8", "replace"))
`, process.execPath, cli], { encoding: "utf8", timeout: 10000 });
  assert.equal(ptyCheck.status, 0, ptyCheck.stderr);
  assert.match(ptyCheck.stdout, /RC=1/, `leanritual mcp must exit non-zero in interactive TTY, got:\n${ptyCheck.stdout}`);
  assert.match(ptyCheck.stdout, /leanritual --help/, `leanritual mcp TTY guard must point humans to --help:\n${ptyCheck.stdout}`);
});

test("release.yml pins mcp-publisher v1.8.45 with SHA-256 verification, uses publish --skip-existing, gates publish_registry on deployed_and_probed, and wires step-scoped npm auth", () => {
  const wf = fs.readFileSync(path.join(ROOT, ".github/workflows/release.yml"), "utf8");
  assert.doesNotMatch(wf, /releases\/latest\/download\/mcp-publisher/, "must not download mutable latest mcp-publisher");
  assert.match(wf, /MCP_PUBLISHER_VERSION="v1\.8\.45"/, "must pin mcp-publisher v1.8.45");
  assert.match(
    wf,
    /MCP_PUBLISHER_SHA256="bc5788bfe84a5766eaed844a17116c12dc4ea1e90d840fa2fa723f7561d05a83"/,
    "must pin exact SHA-256 for v1.8.45"
  );
  const shaIdx = wf.indexOf("sha256sum -c -");
  const tarIdx = wf.indexOf("tar -xzf");
  assert.ok(shaIdx > 0 && tarIdx > shaIdx, "must verify SHA-256 before tar extraction");
  assert.match(wf, /mcp-publisher"\s+publish\s+--skip-existing/, "must use mcp-publisher publish --skip-existing");
  assert.doesNotMatch(wf, /already exists\|duplicate version/, "must not swallow publish errors with broad grep");
  assert.match(wf, /deployed_and_probed:\s*\$\{\{\s*steps\.probe\.outcome == 'success'\s*\}\}/, "deploy must export deployed_and_probed");
  assert.match(
    wf,
    /if:\s*github\.ref == 'refs\/heads\/main' && github\.event_name == 'push' && needs\.deploy\.result == 'success' && needs\.deploy\.outputs\.deployed_and_probed == 'true'/,
    "publish_registry must gate on actual deploy + passing probes"
  );
  assert.match(wf, /\/\/registry\.npmjs\.org\/:_authToken=/, "npm publish step must wire registry authToken mapping");
  assert.match(wf, /--userconfig "\$tmp_npmrc"/, "npm publish must use step-scoped temporary userconfig");
  const mcpStepStart = wf.indexOf("Publish server.json to Official MCP Registry");
  const npmStepStart = wf.indexOf("Publish leanritual CLI to npm");
  const tokenIdx = wf.indexOf("NODE_AUTH_TOKEN:");
  assert.ok(mcpStepStart > 0 && npmStepStart > mcpStepStart && tokenIdx > npmStepStart, "NODE_AUTH_TOKEN must be strictly scoped to the npm publish step");
  assert.match(
    wf,
    /REQUIRE_PLAYWRIGHT=1 NODE_PATH="\$RUNNER_TEMP\/playwright\/node_modules" node --test [^\n]*tests\/stage5-dogfood-fixes\.test\.js[^\n]*tests\/stripe-billing\.test\.js/,
    "CI Chromium browser step must execute stage5-dogfood-fixes.test.js and stripe-billing.test.js with REQUIRE_PLAYWRIGHT=1"
  );
});

test("CLI missing-value errors never echo sibling secret flags from source or unpacked tarball", t => {
  const sentinel = "REDACT_ME_SENTINEL_123";
  const unpackDir = fs.mkdtempSync(path.join(os.tmpdir(), "lr-cli-redact-"));
  t.after(() => fs.rmSync(unpackDir, { recursive: true, force: true }));
  const untar = spawnSync("tar", ["-xzf", path.join(ROOT, "public/downloads/leanritual-cli.tgz"), "-C", unpackDir], { encoding: "utf8" });
  assert.equal(untar.status, 0, untar.stderr);
  const bins = [
    path.join(ROOT, "bin/leanritual.js"),
    path.join(unpackDir, "package/bin/leanritual.js"),
  ];
  const argSets = [
    ["checkin", "72", "--steps", `--token=${sentinel}`],
    ["meal", "--name", `--token=${sentinel}`],
    ["checkin", "72", "--steps", "--token", sentinel],
  ];
  for (const bin of bins) {
    for (const args of argSets) {
      const res = spawnSync(process.execPath, [bin, ...args], {
        env: { PATH: process.env.PATH, HOME: unpackDir },
        encoding: "utf8",
        timeout: 3000,
      });
      assert.equal(res.status, 1, `Expected exit 1 for ${bin} ${args.join(" ")}`);
      assert.match(res.stderr, /Flag --(?:steps|name) requires a value\./);
      assert.ok(!res.stderr.includes(sentinel), `stderr leaked secret sentinel for ${bin}: ${res.stderr}`);
      assert.ok(!res.stdout.includes(sentinel), `stdout leaked secret sentinel for ${bin}: ${res.stdout}`);
    }
  }
});

test("HTTP E2E Round 2 regressions: fractional reps rejected without clobbering prior set, POST /oauth/revoke revokes full client grant (access + refresh), and CLI auth logout warns on offline failure", async t => {
  const baseUrl = await startLocalServer(t);
  const cli = path.join(ROOT, "bin/leanritual.js");

  async function issueGuestOAuthGrant(clientName) {
    const redirectUri = "http://127.0.0.1:43210/callback";
    const reg = await fetch(baseUrl + "/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: clientName, redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
    });
    assert.equal(reg.status, 201);
    const { client_id } = await reg.json();
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const authGet = await fetch(
      `${baseUrl}/oauth/authorize?client_id=${encodeURIComponent(client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=${encodeURIComponent("fitness:read fitness:write feedback:write")}&state=st1&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`
    );
    assert.equal(authGet.status, 200);
    const html = await authGet.text();
    const csrfCookie = authGet.headers.getSetCookie().map(c => c.split(";")[0]).join("; ");
    const csrfMatch = html.match(/name="csrf_token"\s+value="([^"]+)"/);
    assert.ok(csrfMatch, "authorize form must contain csrf_token");
    const form = new URLSearchParams({
      action: "shadow",
      csrf_token: csrfMatch[1],
      client_id,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "fitness:read fitness:write feedback:write",
      state: "st1",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    const authPost = await fetch(baseUrl + "/oauth/authorize", {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: csrfCookie },
      body: form.toString(),
    });
    assert.equal(authPost.status, 302);
    const loc = new URL(authPost.headers.get("location"));
    const code = loc.searchParams.get("code");
    assert.ok(code, "authorization code returned");
    const tokRes = await fetch(baseUrl + "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        client_id,
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }),
    });
    assert.equal(tokRes.status, 200);
    const tokens = await tokRes.json();
    assert.ok(tokens.access_token && tokens.refresh_token);
    return { client_id, ...tokens };
  }

  // 1. Log Press 20x5, then attempt fractional reps=0.2 via CLI & direct HTTP; verify 20x5 survives intact!
  const g1 = await issueGuestOAuthGrant("Round2 Workout Client");
  const env1 = { PATH: process.env.PATH, LEANRITUAL_TOKEN: g1.access_token, LEANRITUAL_BASE_URL: baseUrl };
  const okLog = spawnSync(process.execPath, [cli, "log", "Press", "20x5", "--date", "2026-12-27"], { env: env1, encoding: "utf8" });
  assert.equal(okLog.status, 0, okLog.stderr);

  const badCli = spawnSync(process.execPath, [cli, "log", "--json", '{"date":"2026-12-27","exercises":[{"name":"Press","sets":[{"weight":20,"reps":0.2}]}]}'], { env: env1, encoding: "utf8" });
  assert.equal(badCli.status, 1, "CLI must reject fractional reps=0.2 locally");
  assert.match(badCli.stderr, /integer reps in 1\.\.3600/);

  const badHttp = await fetch(baseUrl + "/api/connector/v1/workout/sets", {
    method: "POST",
    headers: { Authorization: `Bearer ${g1.access_token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ date: "2026-12-27", exercises: [{ name: "Press", sets: [{ weight: 20, reps: 0.2 }] }] }),
  });
  assert.equal(badHttp.status, 400, "Server must reject fractional reps=0.2 with 400");
  const badHttpSec = await fetch(baseUrl + "/api/connector/v1/workout/sets", {
    method: "POST",
    headers: { Authorization: `Bearer ${g1.access_token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ date: "2026-12-27", exercises: [{ name: "Plank", sets: [{ weight: 0, seconds: 0.2 }] }] }),
  });
  assert.equal(badHttpSec.status, 400, "Server must reject fractional seconds=0.2 with 400");

  const revRes = await fetch(baseUrl + "/api/connector/v1/review-context?endDate=2026-12-27", {
    headers: { Authorization: `Bearer ${g1.access_token}` },
  });
  assert.equal(revRes.status, 200);
  const revData = await revRes.json();
  const dayRec = revData.dailyRecords.find(d => d.date === "2026-12-27");
  assert.ok(dayRec && dayRec.workout, "2026-12-27 workout must still exist");
  const pressEx = dayRec.workout.exercises.find(e => e.name === "Press");
  assert.deepEqual(pressEx.sets, ["20kgx5"], `Prior 20x5 set must survive rejected fractional write, got ${JSON.stringify(pressEx)}`);

  // 2. POST /oauth/revoke passing ONLY access_token revokes BOTH access_token (401 on /mcp ping) AND refresh_token (400 invalid_grant), without touching another user's grant!
  const g2 = await issueGuestOAuthGrant("Round2 Unrelated Client");
  const revokeRes = await fetch(baseUrl + "/oauth/revoke", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: g1.access_token }).toString(),
  });
  assert.equal(revokeRes.status, 200);

  const pingRevoked = await fetch(baseUrl + "/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${g1.access_token}`, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  assert.equal(pingRevoked.status, 401, "Revoked access_token must return 401 on /mcp ping");

  const refreshRevoked = await fetch(baseUrl + "/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grant_type: "refresh_token", client_id: g1.client_id, refresh_token: g1.refresh_token }),
  });
  assert.equal(refreshRevoked.status, 400, "Associated refresh_token must be revoked when access_token is revoked");
  assert.equal((await refreshRevoked.json()).error, "invalid_grant");

  // Unrelated grant g2 remains completely unaffected
  const pingOther = await fetch(baseUrl + "/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${g2.access_token}`, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
  });
  assert.equal(pingOther.status, 200, "Unrelated client grant must remain active");

  // 3. CLI `auth logout` warns and exits 1 when offline (while still deleting local credentials), and succeeds (exit 0) when online!
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "lr-cli-logout-"));
  t.after(() => fs.rmSync(cfgDir, { recursive: true, force: true }));
  const offlineCfg = path.join(cfgDir, "offline.json");
  fs.writeFileSync(offlineCfg, JSON.stringify({ baseUrl: "http://127.0.0.1:1", accessToken: g2.access_token, refreshToken: g2.refresh_token }), { mode: 0o600 });
  const offlineOut = spawnSync(process.execPath, [cli, "auth", "logout", "--config", offlineCfg], {
    env: { PATH: process.env.PATH, HOME: cfgDir },
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(offlineOut.status, 1, "Offline auth logout must exit 1 to warn remote revocation failed");
  assert.match(offlineOut.stderr, /remote OAuth token revocation failed/i);
  assert.equal(fs.existsSync(offlineCfg), false, "Local credentials must still be removed on offline logout");

  const onlineCfg = path.join(cfgDir, "online.json");
  fs.writeFileSync(onlineCfg, JSON.stringify({ baseUrl, accessToken: g2.access_token, refreshToken: g2.refresh_token }), { mode: 0o600 });
  const onlineOut = spawnSync(process.execPath, [cli, "auth", "logout", "--config", onlineCfg], {
    env: { PATH: process.env.PATH, HOME: cfgDir },
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(onlineOut.status, 0, onlineOut.stderr);
  assert.equal(fs.existsSync(onlineCfg), false, "Local credentials removed on online logout");
  const pingAfterLogout = await fetch(baseUrl + "/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${g2.access_token}`, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
  });
  assert.equal(pingAfterLogout.status, 401, "Online auth logout must revoke g2 grant on server");
});

test("HTTP E2E Round 3 regressions: CLI auth logout never claims remoteRevoked without HTTP 2xx, handles LEANRITUAL_TOKEN/--token, and POST /oauth/revoke is strictly idempotent across disconnect->reconnect->retry", async t => {
  const { baseUrl, dir } = await startLocalServer(t, { withDir: true });
  const cli = path.join(ROOT, "bin/leanritual.js");
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "lr-r3-logout-"));
  t.after(() => fs.rmSync(cfgDir, { recursive: true, force: true }));

  // Helper: register a verified email user + session cookie, and authorize a given client_id cleanly.
  const email = "round3-oauth@example.com";
  const password = "Round3StrongPassword!123";
  const signUpRes = await fetch(baseUrl + "/api/auth/sign-up/email", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: baseUrl, "X-Bojin": "1" },
    body: JSON.stringify({
      email,
      name: "Round3 User",
      password,
      callbackURL: "/login.html",
      consentTerms: true,
      consentSensitiveCrossBorder: true,
      agreedConsentVersion: "2026-11-25",
    }),
  });
  assert.equal(signUpRes.status, 200, await signUpRes.clone().text());
  const mailDir = path.join(dir, "mail");
  const verifyMail = fs.readdirSync(mailDir)
    .map(f => JSON.parse(fs.readFileSync(path.join(mailDir, f), "utf8")))
    .find(m => m.kind === "verify");
  assert.ok(verifyMail && verifyMail.url, "verification mail must be written");
  const verRes = await fetch(verifyMail.url, { redirect: "manual" });
  assert.equal(verRes.status, 302);
  const signInRes = await fetch(baseUrl + "/api/auth/sign-in/email", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: baseUrl, "X-Bojin": "1" },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(signInRes.status, 200, await signInRes.clone().text());
  const sessionCookie = signInRes.headers.getSetCookie().map(c => c.split(";")[0]).join("; ");

  const redirectUri = "http://127.0.0.1:43211/callback";
  const regRes = await fetch(baseUrl + "/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Round3 Reconnect Client", redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
  });
  assert.equal(regRes.status, 201);
  const { client_id } = await regRes.json();

  async function authorizeExistingUser(cid) {
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const authGet = await fetch(
      `${baseUrl}/oauth/authorize?client_id=${encodeURIComponent(cid)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=${encodeURIComponent("fitness:read fitness:write feedback:write")}&state=r3&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`,
      { headers: { Cookie: sessionCookie } }
    );
    assert.equal(authGet.status, 200);
    const html = await authGet.text();
    const csrfCookie = authGet.headers.getSetCookie().map(c => c.split(";")[0]).join("; ");
    const csrfMatch = html.match(/name="csrf_token"\s+value="([^"]+)"/);
    assert.ok(csrfMatch, "authorize page must include csrf_token");
    const form = new URLSearchParams({
      action: "approve",
      csrf_token: csrfMatch[1],
      client_id: cid,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "fitness:read fitness:write feedback:write",
      state: "r3",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    const authPost = await fetch(baseUrl + "/oauth/authorize", {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: `${sessionCookie}; ${csrfCookie}` },
      body: form.toString(),
    });
    assert.equal(authPost.status, 302);
    const code = new URL(authPost.headers.get("location")).searchParams.get("code");
    const tokRes = await fetch(baseUrl + "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ grant_type: "authorization_code", client_id: cid, code, redirect_uri: redirectUri, code_verifier: verifier }),
    });
    assert.equal(tokRes.status, 200);
    return tokRes.json();
  }

  async function mcpPing(token) {
    return fetch(baseUrl + "/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
  }

  // Case 1: CLI `auth logout` with no stored token and no env/flag token makes 0 HTTP requests and reports remoteRevoked=false
  let trapHits = 0;
  const trap = http.createServer((req, res) => { trapHits++; res.writeHead(200); res.end("{}"); });
  await new Promise(resolve => trap.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => trap.close(resolve)));
  const missingCfg = path.join(cfgDir, "missing.json");
  const noTokRes = spawnSync(process.execPath, [cli, "auth", "logout", "--config", missingCfg, "--base-url", `http://127.0.0.1:${trap.address().port}`, "--json"], {
    env: { PATH: process.env.PATH, HOME: cfgDir },
    encoding: "utf8",
  });
  assert.equal(noTokRes.status, 0, noTokRes.stderr);
  assert.equal(trapHits, 0, "auth logout with no token must make zero HTTP requests");
  const noTokJson = JSON.parse(noTokRes.stdout);
  assert.equal(noTokJson.ok, true);
  assert.equal(noTokJson.localCleared, false);
  assert.equal(noTokJson.remoteAttempted, false);
  assert.equal(noTokJson.remoteRevoked, false);
  assert.match(noTokJson.message, /no stored token/i);

  // Case 2: Offline logout fails (exit 1, deletes credentials.json); subsequent online retry reports remoteAttempted=false, remoteRevoked=false (NOT true!)
  const gRetry = await authorizeExistingUser(client_id);
  const retryCfg = path.join(cfgDir, "retry.json");
  fs.writeFileSync(retryCfg, JSON.stringify({ baseUrl: "http://127.0.0.1:1", accessToken: gRetry.access_token, refreshToken: gRetry.refresh_token }), { mode: 0o600 });
  const offRes = spawnSync(process.execPath, [cli, "auth", "logout", "--config", retryCfg, "--json"], {
    env: { PATH: process.env.PATH, HOME: cfgDir },
    encoding: "utf8",
  });
  assert.equal(offRes.status, 1);
  assert.equal(fs.existsSync(retryCfg), false, "offline logout deletes local credentials.json");
  const offJson = JSON.parse(offRes.stdout);
  assert.equal(offJson.ok, false);
  assert.equal(offJson.localCleared, true);
  assert.equal(offJson.remoteAttempted, true);
  assert.equal(offJson.remoteRevoked, false);

  const onlineRetry = spawnSync(process.execPath, [cli, "auth", "logout", "--config", retryCfg, "--base-url", baseUrl, "--json"], {
    env: { PATH: process.env.PATH, HOME: cfgDir },
    encoding: "utf8",
  });
  assert.equal(onlineRetry.status, 0, onlineRetry.stderr);
  const retryJson = JSON.parse(onlineRetry.stdout);
  assert.equal(retryJson.localCleared, false);
  assert.equal(retryJson.remoteAttempted, false);
  assert.equal(retryJson.remoteRevoked, false, "online retry with no stored token must NOT claim remoteRevoked=true");
  // Original token was still active because offline revocation failed — clean it up via Case 3 below!
  assert.equal((await mcpPing(gRetry.access_token)).status, 200);

  // Case 3a: CLI `auth logout` with ONLY LEANRITUAL_TOKEN (no credentials file) actually revokes on server & warns env var is still set
  const envOut = spawnSync(process.execPath, [cli, "auth", "logout", "--config", retryCfg, "--base-url", baseUrl], {
    env: { PATH: process.env.PATH, HOME: cfgDir, LEANRITUAL_TOKEN: gRetry.access_token },
    encoding: "utf8",
  });
  assert.equal(envOut.status, 0, envOut.stderr);
  assert.match(envOut.stdout, /Remote OAuth grant revoked on server/i);
  assert.match(envOut.stdout, /unset LEANRITUAL_TOKEN/);
  assert.equal((await mcpPing(gRetry.access_token)).status, 401, "LEANRITUAL_TOKEN must be revoked on server");

  // Case 3b: CLI `auth logout` with ONLY --token (no credentials file) revokes on server and returns remoteRevoked=true
  const gFlag = await authorizeExistingUser(client_id);
  const flagOut = spawnSync(process.execPath, [cli, "auth", "logout", "--config", retryCfg, "--base-url", baseUrl, "--token", gFlag.access_token, "--json"], {
    env: { PATH: process.env.PATH, HOME: cfgDir },
    encoding: "utf8",
  });
  assert.equal(flagOut.status, 0, flagOut.stderr);
  const flagJson = JSON.parse(flagOut.stdout);
  assert.equal(flagJson.remoteAttempted, true);
  assert.equal(flagJson.remoteRevoked, true);
  assert.equal(flagJson.envTokenStillSet, false);
  assert.equal((await mcpPing(gFlag.access_token)).status, 401, "--token must be revoked on server");

  // Case 4: Disconnect -> Reconnect (same user + client_id) -> Retry Old Disconnect (access_1 and refresh_1) leaves new session alive!
  const s1 = await authorizeExistingUser(client_id);
  assert.equal((await mcpPing(s1.access_token)).status, 200);

  const disc1 = await fetch(baseUrl + "/oauth/revoke", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: s1.access_token }).toString(),
  });
  assert.equal(disc1.status, 200);
  assert.equal((await mcpPing(s1.access_token)).status, 401, "s1 access_token revoked");
  const s1Ref = await fetch(baseUrl + "/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grant_type: "refresh_token", client_id, refresh_token: s1.refresh_token }),
  });
  assert.equal(s1Ref.status, 400, "s1 refresh_token revoked");

  // Reconnect the exact same user + client_id
  const s2 = await authorizeExistingUser(client_id);
  assert.equal((await mcpPing(s2.access_token)).status, 200, "new s2 session active");

  // Retry old disconnect with s1.access_token AND s1.refresh_token
  for (const oldTok of [s1.access_token, s1.refresh_token]) {
    const retryDisc = await fetch(baseUrl + "/oauth/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: oldTok }).toString(),
    });
    assert.equal(retryDisc.status, 200);
    assert.equal((await mcpPing(s2.access_token)).status, 200, "Retrying already-revoked token must NOT revoke new s2 access_token");
  }
  const s2Ref = await fetch(baseUrl + "/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grant_type: "refresh_token", client_id, refresh_token: s2.refresh_token }),
  });
  assert.equal(s2Ref.status, 200, "New s2 refresh_token must still succeed after retrying old disconnect");
});

test("privacy.html separates data export from OAuth revocation and terms.html qualifies Pro vs pack 12/day cap waiver", () => {
  const privacy = fs.readFileSync(path.join(ROOT, "public/privacy.html"), "utf8");
  const terms = fs.readFileSync(path.join(ROOT, "public/terms.html"), "utf8");
  assert.doesNotMatch(privacy, /exporting\/deleting your full Lean Ritual account/i);
  assert.doesNotMatch(privacy, /导出完整数据或删除账号来彻底撤销访问/);
  assert.match(privacy, /without revoking active Connector tokens/);
  assert.match(privacy, /不会撤销已激活的连接器授权/);
  assert.match(privacy, /POST https:\/\/leanritual\.app\/oauth\/revoke/);
  assert.match(terms, /while the subscription is active/);
  assert.match(terms, /revert to the 12\/day free-tier pacing cap/);
  assert.match(terms, /恢复适用每日 12 次限速/);
});

test("extensionless /privacy, /terms, /icon-512.png, /downloads/leanritual-cli.tgz, cold npx install, and full local exposure probe pass", async t => {
  const baseUrl = await startLocalServer(t);

  // 1. /privacy & /terms (GET + HEAD) match .html counterparts & security headers
  for (const [cleanPath, htmlPath] of [["/privacy", "/privacy.html"], ["/terms", "/terms.html"]]) {
    const rClean = await fetch(baseUrl + cleanPath);
    const rHtml = await fetch(baseUrl + htmlPath);
    const rHead = await fetch(baseUrl + cleanPath, { method: "HEAD" });
    assert.equal(rClean.status, 200);
    assert.equal(rHead.status, 200);
    assert.equal(rClean.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(rHead.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(rClean.headers.get("x-content-type-options"), "nosniff");
    assert.equal(rClean.headers.get("x-frame-options"), "DENY");
    assert.ok(rClean.headers.get("content-security-policy"), "CSP header present");
    assert.equal(await rClean.text(), await rHtml.text(), `${cleanPath} body matches ${htmlPath}`);
    assert.equal(await rHead.text(), "", `HEAD ${cleanPath} returns empty body`);
  }

  // 2. /icon-512.png (GET + HEAD) serves valid 512x512 PNG matching /icons/icon-512.png
  const rIcon = await fetch(baseUrl + "/icon-512.png");
  const rIconOrig = await fetch(baseUrl + "/icons/icon-512.png");
  const rIconHead = await fetch(baseUrl + "/icon-512.png", { method: "HEAD" });
  assert.equal(rIcon.status, 200);
  assert.equal(rIconHead.status, 200);
  assert.equal(rIcon.headers.get("content-type"), "image/png");
  const iconBuf = Buffer.from(await rIcon.arrayBuffer());
  const origBuf = Buffer.from(await rIconOrig.arrayBuffer());
  assert.deepEqual(iconBuf, origBuf, "/icon-512.png must match /icons/icon-512.png");
  assert.deepEqual(iconBuf.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "PNG signature");
  assert.equal(iconBuf.readUInt32BE(16), 512, "icon width must be 512");
  assert.equal(iconBuf.readUInt32BE(20), 512, "icon height must be 512");

  // 3. /downloads/leanritual-cli.tgz cold npx execution in scrubbed HOME=$(mktemp -d)
  const rTgz = await fetch(baseUrl + "/downloads/leanritual-cli.tgz");
  assert.equal(rTgz.status, 200);
  assert.equal(rTgz.headers.get("content-type"), "application/gzip");

  const cleanRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lr-npx-cold-"));
  t.after(() => fs.rmSync(cleanRoot, { recursive: true, force: true }));
  const npmCache = path.join(cleanRoot, "npm-cache");
  fs.mkdirSync(npmCache, { recursive: true });
  const npxRes = spawnSync("npx", ["--yes", `${baseUrl}/downloads/leanritual-cli.tgz`, "--help"], {
    env: {
      HOME: path.join(cleanRoot, "home"),
      XDG_CONFIG_HOME: path.join(cleanRoot, "xdg"),
      npm_config_cache: npmCache,
      LANG: "en_US.UTF-8",
      PATH: process.env.PATH,
    },
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(npxRes.status, 0, `Cold npx failed:\nSTDOUT:\n${npxRes.stdout}\nSTDERR:\n${npxRes.stderr}`);
  assert.match(npxRes.stdout, /leanritual v1\.0\.0/, `Cold npx output mismatch:\n${npxRes.stdout}`);

  // 4. Full exposure contract probe against local server (100% of HTTP probe surfaces!)
  const probe = spawnSync("python3", [path.join(ROOT, "scripts/verify_exposure_contract.py"), "probe", "--repo", ROOT, "--base-url", baseUrl], {
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(probe.status, 0, `Local exposure probe failed:\nSTDOUT:\n${probe.stdout}\nSTDERR:\n${probe.stderr}`);
  assert.match(probe.stdout, /\[OK\] privacy_policy_clean/);
  assert.match(probe.stdout, /\[OK\] terms_of_use_clean/);
  assert.match(probe.stdout, /\[OK\] app_icon_512/);
  assert.match(probe.stdout, /\[OK\] cli_tarball/);
});
