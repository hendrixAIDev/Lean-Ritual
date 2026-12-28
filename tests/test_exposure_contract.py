"""Fail-closed CI contract tests for exposure.manifest.json and DEPLOYMENT.md."""
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
VALIDATOR = ROOT / "scripts" / "verify_exposure_contract.py"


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

    def test_undeclared_public_exposure_asset_fails_closed(self) -> None:
        with tempfile.TemporaryDirectory(prefix="lr-exposure-") as tmp:
            repo = Path(tmp)
            shutil.copy2(ROOT / "exposure.manifest.json", repo / "exposure.manifest.json")
            shutil.copy2(ROOT / "DEPLOYMENT.md", repo / "DEPLOYMENT.md")
            shutil.copy2(ROOT / "server.js", repo / "server.js")
            shutil.copy2(ROOT / "package.json", repo / "package.json")
            (repo / ".github" / "workflows").mkdir(parents=True)
            shutil.copy2(ROOT / ".github" / "workflows" / "release.yml", repo / ".github" / "workflows" / "release.yml")
            (repo / "app").mkdir()
            shutil.copy2(ROOT / "app" / "index.html", repo / "app" / "index.html")
            (repo / "bin").mkdir()
            shutil.copy2(ROOT / "bin" / "leanritual.js", repo / "bin" / "leanritual.js")
            (repo / "lib").mkdir()
            for lib_file in ("stripe-billing.js", "oauth.js", "mcp.js", "connector-tools.js"):
                shutil.copy2(ROOT / "lib" / lib_file, repo / "lib" / lib_file)
            (repo / "public" / "site").mkdir(parents=True)
            for name in ("landing.html", "login.html", "guide.html", "privacy.html", "terms.html", "manifest.webmanifest", "llms.txt", "robots.txt"):
                shutil.copy2(ROOT / "public" / name, repo / "public" / name)
            for name in ("login.js", "guide.js", "privacy.js", "terms.js"):
                shutil.copy2(ROOT / "public" / "site" / name, repo / "public" / "site" / name)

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


if __name__ == "__main__":
    unittest.main()
