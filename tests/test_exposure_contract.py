"""Fail-closed CI contract tests for exposure.manifest.json, DEPLOYMENT.md, server.json, and semantic doc-drift gates."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
VALIDATOR = ROOT / "scripts" / "verify_exposure_contract.py"


def _copy_minimal_repo(repo: Path) -> None:
    for top in (
        "exposure.manifest.json",
        "DEPLOYMENT.md",
        "README.md",
        "server.json",
        "server.js",
        "build.js",
        "package.json",
    ):
        shutil.copy2(ROOT / top, repo / top)
    (repo / ".github" / "workflows").mkdir(parents=True)
    shutil.copy2(ROOT / ".github" / "workflows" / "release.yml", repo / ".github" / "workflows" / "release.yml")
    (repo / "app").mkdir()
    shutil.copy2(ROOT / "app" / "index.html", repo / "app" / "index.html")
    (repo / "bin").mkdir()
    shutil.copy2(ROOT / "bin" / "leanritual.js", repo / "bin" / "leanritual.js")
    (repo / "packages" / "leanritual-cli").mkdir(parents=True)
    for name in ("package.json", "README.md"):
        shutil.copy2(ROOT / "packages" / "leanritual-cli" / name, repo / "packages" / "leanritual-cli" / name)
    (repo / "lib").mkdir()
    for lib_file in ("stripe-billing.js", "oauth.js", "mcp.js", "connector-tools.js"):
        shutil.copy2(ROOT / "lib" / lib_file, repo / "lib" / lib_file)
    (repo / "public" / "site").mkdir(parents=True)
    (repo / "public" / "icons").mkdir(parents=True)
    (repo / "public" / "landing").mkdir(parents=True)
    shutil.copy2(ROOT / "public" / "icons" / "icon-512.png", repo / "public" / "icons" / "icon-512.png")
    shutil.copy2(ROOT / "public" / "landing" / "nocturne.js", repo / "public" / "landing" / "nocturne.js")
    for name in ("landing.html", "login.html", "guide.html", "privacy.html", "terms.html", "manifest.webmanifest", "llms.txt", "robots.txt"):
        shutil.copy2(ROOT / "public" / name, repo / "public" / name)
    for name in ("login.js", "guide.js", "privacy.js", "terms.js"):
        shutil.copy2(ROOT / "public" / "site" / name, repo / "public" / "site" / name)


class ExposureContractTests(unittest.TestCase):
    def test_exposure_contract_passes(self) -> None:
        res = subprocess.run(
            [sys.executable, str(VALIDATOR), "check", "--repo", str(ROOT)],
            capture_output=True,
            text=True,
        )
        self.assertEqual(
            res.returncode,
            0,
            f"Exposure contract failed:\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}",
        )

    def test_render_matrix_zero_drift(self) -> None:
        res = subprocess.run(
            [sys.executable, str(VALIDATOR), "render-matrix", "--repo", str(ROOT)],
            capture_output=True,
            text=True,
            check=True,
        )
        deployment_md = (ROOT / "DEPLOYMENT.md").read_text(encoding="utf-8")
        self.assertIn(res.stdout.strip(), deployment_md)

    def test_server_json_mcp_registry_schema(self) -> None:
        pkg = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
        srv = json.loads((ROOT / "server.json").read_text(encoding="utf-8"))
        self.assertEqual(srv.get("$schema"), "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json")
        self.assertEqual(srv.get("name"), "io.github.hendrixAIDev/lean-ritual")
        self.assertEqual(srv.get("version"), pkg.get("version"))
        desc = str(srv.get("description", ""))
        self.assertTrue(1 <= len(desc) <= 100, f"server.json description must be <=100 chars, got {len(desc)}")
        remotes = srv.get("remotes") or []
        self.assertTrue(
            any(r.get("type") == "streamable-http" and r.get("url") == "https://leanritual.app/mcp" for r in remotes),
            f"server.json remotes missing streamable-http /mcp: {remotes}",
        )

    def test_undeclared_public_exposure_asset_fails_closed(self) -> None:
        with tempfile.TemporaryDirectory(prefix="lr-exposure-") as tmp:
            repo = Path(tmp)
            _copy_minimal_repo(repo)

            # Baseline temp repo must pass.
            ok = subprocess.run(
                [sys.executable, str(VALIDATOR), "check", "--repo", str(repo)],
                capture_output=True,
                text=True,
            )
            self.assertEqual(ok.returncode, 0, ok.stderr)

            # Adding an undeclared exposure asset (e.g. llms-full.txt) MUST fail closed.
            (repo / "public" / "llms-full.txt").write_text("# undeclared\n", encoding="utf-8")
            bad = subprocess.run(
                [sys.executable, str(VALIDATOR), "check", "--repo", str(repo)],
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(bad.returncode, 0)
            self.assertIn("UNDECLARED_PAGES_ASSET", bad.stderr)
            self.assertIn("/llms-full.txt", bad.stderr)

    def test_content_assertions_fail_closed_on_stale_copy_or_missing_tool(self) -> None:
        with tempfile.TemporaryDirectory(prefix="lr-drift-") as tmp:
            repo = Path(tmp)
            _copy_minimal_repo(repo)

            # 1. Injecting stale closed-beta wording into README.md MUST fail closed.
            readme_path = repo / "README.md"
            orig_readme = readme_path.read_text(encoding="utf-8")
            readme_path.write_text(orig_readme + "\n尚未开放公测\n", encoding="utf-8")
            stale_res = subprocess.run(
                [sys.executable, str(VALIDATOR), "check", "--repo", str(repo)],
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(stale_res.returncode, 0)
            self.assertIn("CONTENT_ASSERTION", stale_res.stderr)
            self.assertIn("尚未开放公测", stale_res.stderr)

            # 2. Removing a required MCP tool name from README.md MUST fail closed.
            readme_path.write_text(orig_readme.replace("submit_feedback", "removed_tool"), encoding="utf-8")
            missing_tool_res = subprocess.run(
                [sys.executable, str(VALIDATOR), "check", "--repo", str(repo)],
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(missing_tool_res.returncode, 0)
            self.assertIn("CONTENT_ASSERTION", missing_tool_res.stderr)
            self.assertIn("submit_feedback", missing_tool_res.stderr)
            readme_path.write_text(orig_readme, encoding="utf-8")

            # 3. Mutating rendered English Pro pricing in public/landing/nocturne.js ($4.99/mo -> $4.90/mo) MUST fail closed.
            nocturne_path = repo / "public" / "landing" / "nocturne.js"
            orig_nocturne = nocturne_path.read_text(encoding="utf-8")
            nocturne_path.write_text(orig_nocturne.replace("$4.99/mo", "$4.90/mo"), encoding="utf-8")
            en_price_drift = subprocess.run(
                [sys.executable, str(VALIDATOR), "check", "--repo", str(repo)],
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(en_price_drift.returncode, 0)
            self.assertIn("CONTENT_ASSERTION", en_price_drift.stderr)
            self.assertIn("nocturne.js", en_price_drift.stderr)

            # 4. Mutating rendered Chinese Pro pricing in public/landing/nocturne.js (月付 $4.99 -> 月付 $4.90) MUST fail closed.
            nocturne_path.write_text(orig_nocturne.replace("月付 $4.99", "月付 $4.90"), encoding="utf-8")
            zh_price_drift = subprocess.run(
                [sys.executable, str(VALIDATOR), "check", "--repo", str(repo)],
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(zh_price_drift.returncode, 0)
            self.assertIn("CONTENT_ASSERTION", zh_price_drift.stderr)
            self.assertIn("nocturne.js", zh_price_drift.stderr)

            # 5. Mutating ONLY the English pack headline label price.c2.or ("/ $4.90" -> "/ $4.99") in nocturne.js MUST fail closed.
            mutated_en_pack = orig_nocturne.replace(
                '"price.c2.k": "Non-Expiring Packs (Recommended)",\n      "price.c2.or": "/ $4.90",',
                '"price.c2.k": "Non-Expiring Packs (Recommended)",\n      "price.c2.or": "/ $4.99",',
            )
            self.assertNotEqual(mutated_en_pack, orig_nocturne)
            nocturne_path.write_text(mutated_en_pack, encoding="utf-8")
            en_pack_label_drift = subprocess.run(
                [sys.executable, str(VALIDATOR), "check", "--repo", str(repo)],
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(en_pack_label_drift.returncode, 0)
            self.assertIn("CONTENT_ASSERTION", en_pack_label_drift.stderr)
            self.assertIn("nocturne.js", en_pack_label_drift.stderr)
            nocturne_path.write_text(orig_nocturne, encoding="utf-8")

            # 6. Mutating ONLY the large Pro .price-v headline in public/landing.html ($4.99 -> $4.90) MUST fail closed.
            landing_path = repo / "public" / "landing.html"
            orig_landing = landing_path.read_text(encoding="utf-8")
            mutated_landing = orig_landing.replace(
                '<div class="price-v">$4.99<small data-i="price.c3.mo">/月</small></div>',
                '<div class="price-v">$4.90<small data-i="price.c3.mo">/月</small></div>',
            )
            self.assertNotEqual(mutated_landing, orig_landing)
            landing_path.write_text(mutated_landing, encoding="utf-8")
            headline_drift = subprocess.run(
                [sys.executable, str(VALIDATOR), "check", "--repo", str(repo)],
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(headline_drift.returncode, 0)
            self.assertIn("CONTENT_ASSERTION", headline_drift.stderr)
            self.assertIn("landing.html", headline_drift.stderr)

    def test_malformed_content_assertions_fail_closed(self) -> None:
        cases = [
            ("boolean_false", False, "non-empty list"),
            ("empty_list", [], "non-empty list"),
            ("null_value", None, "non-empty list"),
            ("misspelled_key", [{"file": "README.md", "mustContains": ["$1.00"]}], "unknown keys"),
            ("empty_rule", [{"file": "README.md"}], "at least one non-empty"),
            ("string_instead_of_list", [{"file": "README.md", "must_contain": "$1.00"}], "must be a list"),
            ("empty_pattern", [{"file": "README.md", "must_contain": ["   "]}], "non-empty string"),
        ]
        for label, bad_value, expected_err in cases:
            with self.subTest(case=label):
                with tempfile.TemporaryDirectory(prefix=f"lr-bad-ca-{label}-") as tmp:
                    repo = Path(tmp)
                    _copy_minimal_repo(repo)
                    m_path = repo / "exposure.manifest.json"
                    manifest = json.loads(m_path.read_text(encoding="utf-8"))
                    manifest["content_assertions"] = bad_value
                    m_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
                    res = subprocess.run(
                        [sys.executable, str(VALIDATOR), "check", "--repo", str(repo)],
                        capture_output=True,
                        text=True,
                    )
                    self.assertNotEqual(res.returncode, 0, f"Malformed content_assertions ({label}) must fail closed")
                    self.assertIn("CONTENT_ASSERTION", res.stderr)
                    self.assertIn(expected_err, res.stderr)

    def test_probe_enforces_must_not_contain_and_validates_schema(self) -> None:
        import http.server
        import importlib.util
        import threading

        spec = importlib.util.spec_from_file_location("verify_exposure_contract", VALIDATOR)
        mod = importlib.util.module_from_spec(spec)
        assert spec and spec.loader
        spec.loader.exec_module(mod)

        # 1. Malformed post_deploy_probe.must_not_contain fails closed in check mode
        with tempfile.TemporaryDirectory(prefix="lr-bad-probe-") as tmp:
            repo = Path(tmp)
            _copy_minimal_repo(repo)
            m_path = repo / "exposure.manifest.json"
            manifest = json.loads(m_path.read_text(encoding="utf-8"))
            for s in manifest["surfaces"]:
                if s["id"] == "web_landing":
                    s["post_deploy_probe"]["must_not_contain"] = "申请内测"
            m_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
            bad = subprocess.run(
                [sys.executable, str(VALIDATOR), "check", "--repo", str(repo)],
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(bad.returncode, 0)
            self.assertIn("PROBE_SCHEMA", bad.stderr)

        # 2. Mocked web_landing HTTP responses containing forbidden substrings MUST fail run_probes()
        base_html = (
            "<!doctype html><html><head>"
            '<script type="application/ld+json">{}</script>'
            "</head><body>薄肌日课 https://leanritual.app/mcp</body></html>"
        )
        current_body = {"html": base_html}

        class LandingHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                pass

            def do_GET(self):
                data = current_body["html"].encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), LandingHandler)
        base_url = f"http://127.0.0.1:{srv.server_address[1]}"
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory(prefix="lr-probe-mnc-") as tmp:
                repo = Path(tmp)
                _copy_minimal_repo(repo)
                m_path = repo / "exposure.manifest.json"
                manifest = json.loads(m_path.read_text(encoding="utf-8"))
                # Scope surfaces to web_landing for focused live probe test
                manifest["surfaces"] = [s for s in manifest["surfaces"] if s["id"] == "web_landing"]
                m_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")

                # Clean HTML passes
                results, errs = mod.run_probes(repo, base_url_overrides={"*": base_url})
                self.assertEqual(errs, [], f"Clean web_landing should pass probe: {errs}")
                self.assertEqual(len(results), 1)
                self.assertTrue(results[0]["ok"])

                # Injecting each forbidden term individually MUST fail closed
                for forbidden in ("申请内测", "Request an invite", "apply-modal"):
                    with self.subTest(forbidden=forbidden):
                        current_body["html"] = base_html.replace("</body>", f"<div>{forbidden}</div></body>")
                        res_f, errs_f = mod.run_probes(repo, base_url_overrides={"*": base_url})
                        self.assertFalse(res_f[0]["ok"], f"Probe must fail when response contains {forbidden!r}")
                        self.assertTrue(
                            any(forbidden in e for e in errs_f),
                            f"Expected forbidden substring {forbidden!r} in probe errors: {errs_f}",
                        )

                # Forbidden marker placed beyond old 262,144-byte prefix cap MUST still fail closed
                pad_300k = "<!-- " + ("x" * 300_000) + " -->"
                current_body["html"] = base_html.replace("</body>", f"{pad_300k}<div>申请内测</div></body>")
                res_late, errs_late = mod.run_probes(repo, base_url_overrides={"*": base_url})
                self.assertFalse(res_late[0]["ok"], "Probe must detect forbidden marker past 300,000 bytes")
                self.assertTrue(any("申请内测" in e for e in errs_late), f"Expected late marker error: {errs_late}")

                # Response exceeding the 2 MiB probe cap MUST fail closed rather than passing a partial prefix
                pad_over_2m = "<!-- " + ("y" * (2 * 1024 * 1024 + 4096)) + " -->"
                current_body["html"] = base_html.replace("</body>", f"{pad_over_2m}</body>")
                res_trunc, errs_trunc = mod.run_probes(repo, base_url_overrides={"*": base_url})
                self.assertFalse(res_trunc[0]["ok"], "Probe must fail closed when response exceeds inspection cap")
                self.assertTrue(
                    any("truncated" in e.lower() or "inspection cap" in e.lower() for e in errs_trunc),
                    f"Expected truncation error: {errs_trunc}",
                )
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()
