"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { TOOL_SPECS } = require("../lib/mcp");

const ROOT = path.join(__dirname, "..");

function sha256File(p) {
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

function startLocalServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lr-s5-fixes-"));
  const child = spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: "0",
      DATA_DIR: dir,
      MAIL_MODE: "file",
      COOKIE_SECURE: "0",
      AUTH_BASE_URL: "http://127.0.0.1:8080",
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
  return new Promise((resolve, reject) => {
    let buf = "", errBuf = "";
    const timer = setTimeout(() => reject(new Error("server startup timeout: " + errBuf + buf)), 10000);
    child.stderr.on("data", d => { errBuf += d.toString(); });
    child.stdout.on("data", d => {
      buf += d.toString();
      const m = buf.match(/:(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${m[1]}`);
      }
    });
    child.once("exit", code => {
      clearTimeout(timer);
      reject(new Error(`server exited early (${code}): ${errBuf}`));
    });
  });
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

test("multi-line mobile toast CSS avoids 99px pill clipping", () => {
  for (const rel of ["app/index.html", "public/index.html"]) {
    const html = fs.readFileSync(path.join(ROOT, rel), "utf8");
    const m = html.match(/\.toast\{([^}]+)\}/);
    assert.ok(m, `${rel} must define .toast rule`);
    assert.ok(!m[1].includes("border-radius:99px"), `${rel} .toast must not use border-radius:99px`);
    assert.ok(m[1].includes("max-width:"), `${rel} .toast must set max-width for mobile wrapping`);
  }
});

test("CLI wrong-input validation fails fast (<500ms) locally without network and mcp command guards interactive TTY", () => {
  const cli = path.join(ROOT, "bin/leanritual.js");
  const badCases = [
    [["meal", "--slot", "badslot", "--name", "Oats", "--kcal", "400", "--protein", "30"], /Invalid --slot/],
    [["checkin", "72", "--unit", "stones"], /Invalid --unit/],
    [["checkin", "72", "--date", "12/27/2026"], /Invalid --date/],
    [["feedback", "hello", "--kind", "invalid_kind"], /Invalid --kind/],
    [["progress", "--days", "999"], /Invalid --days/],
  ];
  for (const [args, pattern] of badCases) {
    const t0 = Date.now();
    const res = spawnSync(process.execPath, [cli, ...args], {
      env: { PATH: process.env.PATH, LEANRITUAL_TOKEN: "dummy_token", LEANRITUAL_BASE_URL: "http://127.0.0.1:1" },
      encoding: "utf8",
      timeout: 3000,
    });
    const elapsed = Date.now() - t0;
    assert.notEqual(res.status, 0, `Expected non-zero exit for ${args.join(" ")}`);
    assert.match(res.stderr, pattern, `Unexpected stderr for ${args.join(" ")}: ${res.stderr}`);
    assert.ok(elapsed < 500, `Expected <500ms local fast-fail for ${args.join(" ")}, took ${elapsed}ms`);
  }

  // Interactive PTY TTY guard on `leanritual mcp` (must exit promptly with stderr hint, never hang)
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
rc = proc.poll()
if rc is None:
    proc.terminate()
    proc.wait(timeout=2)
os.close(master)
print("RC=" + str(rc))
print(out.decode("utf-8", "replace"))
`, process.execPath, cli], { encoding: "utf8", timeout: 8000 });
  assert.equal(ptyCheck.status, 0, ptyCheck.stderr);
  assert.match(ptyCheck.stdout, /RC=1/, `leanritual mcp must exit non-zero in interactive TTY, got:\n${ptyCheck.stdout}`);
  assert.match(ptyCheck.stdout, /leanritual --help/, `leanritual mcp TTY guard must point humans to --help:\n${ptyCheck.stdout}`);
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
