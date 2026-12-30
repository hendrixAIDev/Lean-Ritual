#!/usr/bin/env node
// 把 app/index.html（和 Claude 页面版同一份源码）转成独立部署版 public/index.html：
// 1) 在页面脚本前插入 shim.js（登录、存储、照片、AI 改走自己的服务器）
// 2) 去掉 Google Fonts（国内打不开会拖慢首屏；页面字体有系统字体兜底）
// 3) HEIC 转换库改从本站 /vendor 加载
"use strict";
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
function writeFileAtomic(destPath, data) {
  const tmp = `${destPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, destPath);
}
const src = fs.readFileSync(path.join(__dirname, "app", "index.html"), "utf8");
// Copy pinned dependencies from npm's integrity-checked installation.
const vendorDir = path.join(__dirname, "public/vendor");
fs.mkdirSync(vendorDir, {recursive: true});
for (const [source, target] of [["dist/heic2any.min.js", "heic2any.min.js"], ["LICENSE.md", "heic2any-LICENSE.md"]]) {
  fs.copyFileSync(path.join(__dirname, "node_modules/heic2any", source), path.join(vendorDir, target));
}
// Third-party licence notices (phone metadata and others) ship with every release, inside public/.
fs.copyFileSync(path.join(__dirname, "THIRD_PARTY_NOTICES.md"), path.join(vendorDir, "THIRD_PARTY_NOTICES.md"));
// Extract only the pinned bundle's literal worker payload, never execute vendor code.
const heicPath = path.join(vendorDir, "heic2any.min.js");
const heic = fs.readFileSync(heicPath, "utf8");
const workerPattern = /var r=new Blob\(\[('(?:\\.|[^'\\])*')\],\{type:"application\/javascript"\}\);window\.__heic2any__worker=new Worker\(URL\.createObjectURL\(r\)\);/;
const workerMatch = heic.match(workerPattern);
if (!workerMatch) throw new Error("Pinned HEIC worker layout changed");
const workerSource = require("node:vm").runInNewContext(workerMatch[1], {}, {timeout:1000});
fs.writeFileSync(path.join(vendorDir, "heic2any-worker.js"), workerSource);
fs.writeFileSync(heicPath, heic.replace(workerPattern, 'window.__heic2any__worker=new Worker("/vendor/heic2any-worker.js");'));
let out = src;
const must = (re, rep, label) => { if (!re.test(out)) throw new Error("build: 找不到 " + label); out = out.replace(re, rep); };
must(/<link rel="preconnect" href="https:\/\/fonts\.googleapis\.com">\s*/, "", "fonts preconnect");
must(/<link rel="stylesheet" href="https:\/\/fonts\.googleapis\.com[^>]*>\s*/, "", "fonts css");
must(/https:\/\/cdn\.jsdelivr\.net\/npm\/heic2any@0\.0\.4\/dist\/heic2any\.min\.js/, "/vendor/heic2any.min.js", "heic2any");
const errVersion = require("node:crypto").createHash("sha256").update(fs.readFileSync(path.join(__dirname, "public/client-errors.js"))).digest("hex").slice(0, 16);
const shimVersion = require("node:crypto").createHash("sha256").update(fs.readFileSync(path.join(__dirname, "public/shim.js"))).digest("hex").slice(0, 16);
must(/<script>/, `<script src="/client-errors.js?v=${errVersion}"></script>\n<script src="/shim.js?v=${shimVersion}"></script>\n<script>`, "script");
if (!/^<!doctype html>/i.test(out.trimStart())) out = '<!doctype html>\n<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"></head><body>\n' + out + "\n</body></html>\n";
// A successful build must not ship missing runtime libraries.
for (const asset of ["vendor/heic2any-worker.js", "vendor/heic2any.min.js", "ocr/tesseract.min.js", "ocr/worker.min.js",
  "ocr/tesseract-core-lstm.wasm.js", "ocr/tesseract-core-simd-lstm.wasm.js",
  "ocr/tesseract-core-relaxedsimd-lstm.wasm.js", "ocr/eng.traineddata.gz.wasm", "ocr/chi_sim.traineddata.gz.wasm"]) {
  if (!fs.existsSync(path.join(__dirname, "public", asset))) throw new Error("Missing runtime asset: " + asset);
}
writeFileAtomic(path.join(__dirname, "public", "index.html"), out);
console.log("已生成 public/index.html");

// Deterministically package the zero-dependency leanritual CLI tarball for cold `npx --yes https://leanritual.app/downloads/leanritual-cli.tgz`.
function buildDeterministicTarGz(entries) {
  const zlib = require("node:zlib");
  const blocks = [];
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    if (nameBuf.length > 100) throw new Error("Tar entry name too long: " + entry.name);
    const dataBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const header = Buffer.alloc(512, 0);
    nameBuf.copy(header, 0);
    header.write(entry.mode.toString(8).padStart(7, "0") + "\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii"); // uid 0
    header.write("0000000\0", 116, 8, "ascii"); // gid 0
    header.write(dataBuf.length.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii"); // mtime 0 (deterministic)
    header.fill(0x20, 148, 156); // checksum placeholder
    header[156] = 0x30; // regular file '0'
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    header.write("root", 265, 4, "ascii");
    header.write("root", 297, 4, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
    blocks.push(header, dataBuf);
    const rem = dataBuf.length % 512;
    if (rem) blocks.push(Buffer.alloc(512 - rem, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  const gz = zlib.gzipSync(Buffer.concat(blocks), { level: 9, mtime: 0 });
  // Normalize OS byte (offset 9) to Unix (3) for cross-platform determinism.
  gz[9] = 3;
  return gz;
}
const cliDownloadDir = path.join(__dirname, "public", "downloads");
fs.mkdirSync(cliDownloadDir, { recursive: true });
const cliPkgJson = fs.readFileSync(path.join(__dirname, "packages", "leanritual-cli", "package.json"));
const cliReadme = fs.readFileSync(path.join(__dirname, "packages", "leanritual-cli", "README.md"));
const cliBin = fs.readFileSync(path.join(__dirname, "bin", "leanritual.js"));
const cliTarGz = buildDeterministicTarGz([
  { name: "package/README.md", mode: 0o644, data: cliReadme },
  { name: "package/bin/leanritual.js", mode: 0o755, data: cliBin },
  { name: "package/package.json", mode: 0o644, data: cliPkgJson },
]);
writeFileAtomic(path.join(cliDownloadDir, "leanritual-cli.tgz"), cliTarGz);

// Bind CSP to the final emitted bytes, including inlined/rewritten assets.
// Non-executable JSON-LD data blocks (<script type="application/ld+json">) are excluded from script-src hashes.
const isExecutableInlineScript = attrs => !/\bsrc\s*=/i.test(attrs) && !/\btype\s*=\s*["']?application\/ld\+json["']?/i.test(attrs);
const hashes = new Set();
for (const name of ["index.html", "landing.html", "login.html", "privacy.html", "terms.html", "guide.html"]) {
  const html = fs.readFileSync(path.join(__dirname, "public", name), "utf8");
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (isExecutableInlineScript(match[1])) hashes.add("'sha256-" + require("node:crypto").createHash("sha256").update(match[2].replace(/\r\n?/g, "\n")).digest("base64") + "'");
  }
}
writeFileAtomic(path.join(__dirname, "public", "csp-hashes.json"), JSON.stringify([...hashes]) + "\n");
