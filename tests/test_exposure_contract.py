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

            def do_HEAD(self):
                data = current_body["html"].encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()

            def do_GET(self):
                data = current_body["html"].encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                try:
                    self.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError):
                    pass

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

                # Exact 2 MiB response MUST still pass
                raw_base = base_html.encode("utf-8")
                exact_2m = 2 * 1024 * 1024
                pad_exact_len = exact_2m - len(raw_base) - len("<!--  -->")
                current_body["html"] = base_html.replace("</body>", f"<!-- {'z' * pad_exact_len} --></body>")
                self.assertEqual(len(current_body["html"].encode("utf-8")), exact_2m)
                res_2m, errs_2m = mod.run_probes(repo, base_url_overrides={"*": base_url})
                self.assertTrue(res_2m[0]["ok"], f"Exact 2 MiB response must pass probe: {errs_2m}")

                # Response exceeding the 2 MiB probe cap MUST fail closed rather than passing a partial prefix
                pad_over_2m = "<!-- " + ("y" * (2 * 1024 * 1024 + 4096)) + " -->"
                current_body["html"] = base_html.replace("</body>", f"{pad_over_2m}</body>")
                res_trunc, errs_trunc = mod.run_probes(repo, base_url_overrides={"*": base_url})
                self.assertFalse(res_trunc[0]["ok"], "Probe must fail closed when response exceeds inspection cap")
                self.assertTrue(
                    any("truncated" in e.lower() or "inspection cap" in e.lower() for e in errs_trunc),
                    f"Expected truncation error: {errs_trunc}",
                )

                # HEAD probe with non-zero Content-Length and 0 body bytes MUST pass
                head_manifest = json.loads(m_path.read_text(encoding="utf-8"))
                head_manifest["surfaces"][0]["post_deploy_probe"]["method"] = "HEAD"
                head_manifest["surfaces"][0]["post_deploy_probe"].pop("must_contain", None)
                head_manifest["surfaces"][0]["post_deploy_probe"].pop("must_not_contain", None)
                m_path.write_text(json.dumps(head_manifest, indent=2), encoding="utf-8")
                current_body["html"] = base_html
                res_head, errs_head = mod.run_probes(repo, base_url_overrides={"*": base_url})
                self.assertTrue(res_head[0]["ok"], f"HEAD probe with non-zero Content-Length must pass: {errs_head}")
        finally:
            srv.shutdown()
            srv.server_close()

        # Raw TCP premature-EOF fixtures: Content-Length short read AND chunked early close MUST fail closed
        import socket

        real_landing = (ROOT / "public" / "landing.html").read_bytes()
        prefix_len = min(16467, max(len(real_landing) - 512, 1024))
        self.assertLess(prefix_len, len(real_landing))
        landing_bytes = real_landing

        def _run_raw_tcp_probe(raw_wire_response: bytes):
            listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            listener.bind(("127.0.0.1", 0))
            listener.listen(5)
            tcp_port = listener.getsockname()[1]

            def _serve_once():
                try:
                    conn, _ = listener.accept()
                    with conn:
                        conn.settimeout(2.0)
                        try:
                            conn.recv(4096)
                        except OSError:
                            pass
                        conn.sendall(raw_wire_response)
                finally:
                    listener.close()

            th = threading.Thread(target=_serve_once, daemon=True)
            th.start()
            with tempfile.TemporaryDirectory() as tmp:
                repo = Path(tmp)
                _copy_minimal_repo(repo)
                m_path = repo / "exposure.manifest.json"
                manifest = json.loads(m_path.read_text(encoding="utf-8"))
                manifest["surfaces"] = [s for s in manifest["surfaces"] if s["id"] == "web_landing"]
                m_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
                res, errs = mod.run_probes(repo, base_url_overrides={"*": f"http://127.0.0.1:{tcp_port}"})
            th.join(timeout=3.0)
            return res, errs

        # Case 1: Declared Content-Length = full landing size, closes socket after prefix_len bytes
        short_cl_wire = (
            f"HTTP/1.1 200 OK\r\n"
            f"Content-Type: text/html; charset=utf-8\r\n"
            f"Content-Length: {len(landing_bytes)}\r\n"
            f"Connection: close\r\n\r\n"
        ).encode("ascii") + landing_bytes[:prefix_len]
        res_short, errs_short = _run_raw_tcp_probe(short_cl_wire)
        self.assertFalse(res_short[0]["ok"], f"Short Content-Length EOF must fail closed: {res_short}")
        self.assertTrue(
            any("incomplete http body" in e.lower() for e in errs_short),
            f"Expected incomplete HTTP body error, got: {errs_short}",
        )

        # Case 2: Transfer-Encoding: chunked closes before terminating 0\r\n\r\n chunk
        first_chunk = landing_bytes[:prefix_len]
        chunked_eof_wire = (
            b"HTTP/1.1 200 OK\r\n"
            b"Content-Type: text/html; charset=utf-8\r\n"
            b"Transfer-Encoding: chunked\r\n"
            b"Connection: close\r\n\r\n"
            + f"{len(first_chunk):x}\r\n".encode("ascii")
            + first_chunk
            + b"\r\n"
        )
        res_chunk, errs_chunk = _run_raw_tcp_probe(chunked_eof_wire)
        self.assertFalse(res_chunk[0]["ok"], f"Premature chunked EOF must fail closed: {res_chunk}")
        self.assertTrue(
            any("incomplete http body" in e.lower() for e in errs_chunk),
            f"Expected incomplete HTTP body error on chunked EOF, got: {errs_chunk}",
        )

        # Round 4 regressions: non-HEAD GET probes WITHOUT body assertions (web_login, cli_tarball)
        def _run_raw_tcp_surface_probe(surface_id: str, raw_wire_response: bytes):
            listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            listener.bind(("127.0.0.1", 0))
            listener.listen(5)
            tcp_port = listener.getsockname()[1]

            def _serve_once():
                try:
                    conn, _ = listener.accept()
                    with conn:
                        conn.settimeout(5.0)
                        try:
                            conn.recv(4096)
                        except OSError:
                            pass
                        conn.sendall(raw_wire_response)
                finally:
                    listener.close()

            th = threading.Thread(target=_serve_once, daemon=True)
            th.start()
            with tempfile.TemporaryDirectory() as tmp:
                repo = Path(tmp)
                _copy_minimal_repo(repo)
                m_path = repo / "exposure.manifest.json"
                manifest = json.loads(m_path.read_text(encoding="utf-8"))
                manifest["surfaces"] = [s for s in manifest["surfaces"] if s["id"] == surface_id]
                self.assertEqual(len(manifest["surfaces"]), 1, f"Missing surface {surface_id}")
                m_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
                res, errs = mod.run_probes(repo, base_url_overrides={"*": f"http://127.0.0.1:{tcp_port}"})
            th.join(timeout=5.0)
            return res, errs

        three_mib = 3 * 1024 * 1024
        over_2mib_partial = 2 * 1024 * 1024 + 1

        # 1. Premature close past 2 MiB on web_login & cli_tarball (3 MiB declared, 2 MiB + 1 sent) -> FAIL CLOSED
        for sid, ct in (
            ("web_login", "text/html; charset=utf-8"),
            ("cli_tarball", "application/gzip"),
        ):
            with self.subTest(surface=sid, case="short_over_2mib"):
                wire = (
                    f"HTTP/1.1 200 OK\r\n"
                    f"Content-Type: {ct}\r\n"
                    f"Content-Length: {three_mib}\r\n"
                    f"Connection: close\r\n\r\n"
                ).encode("ascii") + (b"A" * over_2mib_partial)
                res_s, errs_s = _run_raw_tcp_surface_probe(sid, wire)
                self.assertFalse(res_s[0]["ok"], f"{sid} short >2 MiB body must fail closed: {res_s}")
                self.assertTrue(
                    any("incomplete http body" in e.lower() for e in errs_s),
                    f"Expected incomplete HTTP body error for {sid}, got: {errs_s}",
                )

        # 2. Premature chunked EOF past 2 MiB on GET probe without body assertions (cli_tarball) -> FAIL CLOSED
        chunk_body = b"B" * over_2mib_partial
        chunked_over_2m_wire = (
            b"HTTP/1.1 200 OK\r\n"
            b"Content-Type: application/gzip\r\n"
            b"Transfer-Encoding: chunked\r\n"
            b"Connection: close\r\n\r\n"
            + f"{len(chunk_body):x}\r\n".encode("ascii")
            + chunk_body
            + b"\r\n"
        )
        res_c2, errs_c2 = _run_raw_tcp_surface_probe("cli_tarball", chunked_over_2m_wire)
        self.assertFalse(res_c2[0]["ok"], f"Chunked premature EOF >2 MiB must fail closed: {res_c2}")
        self.assertTrue(
            any("incomplete http body" in e.lower() for e in errs_c2),
            f"Expected incomplete HTTP body error on >2 MiB chunked EOF, got: {errs_c2}",
        )

        # 3. Complete 3 MiB GET probe without body assertions (cli_tarball) -> PASS (constant-memory stream count)
        complete_3m_wire = (
            f"HTTP/1.1 200 OK\r\n"
            f"Content-Type: application/gzip\r\n"
            f"Content-Length: {three_mib}\r\n"
            f"Connection: close\r\n\r\n"
        ).encode("ascii") + (b"C" * three_mib)
        res_ok3, errs_ok3 = _run_raw_tcp_surface_probe("cli_tarball", complete_3m_wire)
        self.assertTrue(res_ok3[0]["ok"], f"Complete 3 MiB archive GET must pass: {errs_ok3}")

        # 4. Oversize >64 MiB (declared Content-Length = MAX_PROBE_STREAM_BYTES + 1) -> FAIL CLOSED immediately
        over_64m_wire = (
            f"HTTP/1.1 200 OK\r\n"
            f"Content-Type: application/gzip\r\n"
            f"Content-Length: {mod.MAX_PROBE_STREAM_BYTES + 1}\r\n"
            f"Connection: close\r\n\r\n"
        ).encode("ascii")
        res_64, errs_64 = _run_raw_tcp_surface_probe("cli_tarball", over_64m_wire)
        self.assertFalse(res_64[0]["ok"], f">64 MiB declared Content-Length must fail closed: {res_64}")
        self.assertTrue(
            any("inspection cap" in e.lower() or "truncated" in e.lower() for e in errs_64),
            f"Expected stream cap error, got: {errs_64}",
        )


if __name__ == "__main__":
    unittest.main()
