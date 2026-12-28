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
    shutil.copy2(ROOT / "public" / "icons" / "icon-512.png", repo / "public" / "icons" / "icon-512.png")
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


if __name__ == "__main__":
    unittest.main()
