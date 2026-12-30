#!/usr/bin/env python3
"""Fail-closed Product Exposure & Deploy-Sync Contract Validator.

Zero external dependencies (works on Python 3.9+ stdlib).

Commands:
  check          Validate exposure.manifest.json, scan Worker routes / Pages assets /
                 pyproject.toml scripts, verify deploy workflows and DEPLOYMENT.md parity.
  render-matrix  Render (or --write) the canonical <!-- EXPOSURE-DEPLOY-MATRIX --> table
                 in DEPLOYMENT.md from exposure.manifest.json.
  probe          Execute live HTTP post-deploy smoke checks directly from
                 exposure.manifest.json (catching HTTP 200 text/html SPA fallbacks).
"""

from __future__ import annotations

import argparse
import fnmatch
import http.client
import json
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Set, Tuple

try:
    import tomllib  # Python 3.11+
except ImportError:  # pragma: no cover - Python 3.9/3.10 fallback
    tomllib = None  # type: ignore[assignment]

MATRIX_START = "<!-- EXPOSURE-DEPLOY-MATRIX:START -->"
MATRIX_END = "<!-- EXPOSURE-DEPLOY-MATRIX:END -->"
ALT_START = "<!-- EXPOSURE-DEPLOY-MATRIX -->"
MAX_PROBE_BODY_BYTES = 2 * 1024 * 1024
MAX_PROBE_STREAM_BYTES = 64 * 1024 * 1024
ALT_END = "<!-- /EXPOSURE-DEPLOY-MATRIX -->"

REQUIRED_SURFACE_FIELDS = (
    "id",
    "route_or_artifact",
    "source_of_truth",
    "deploy_target",
    "trigger_on",
    "post_deploy_probe",
)

# Public exposure filenames/suffixes inside Pages/static directories that MUST be declared.
EXPOSURE_ASSET_NAMES = {
    "llms.txt",
    "llms-full.txt",
    "robots.txt",
    "agent-quickstart.md",
    "openapi.json",
    "manifest.webmanifest",
    "manifest.json",
    "sitemap.xml",
    "privacy.html",
    "terms.html",
    "guide.html",
    "server.json",
    "glama.json",
}
EXPOSURE_ASSET_SUFFIXES = (".mcpb", ".zip")
EXPOSURE_ASSET_DIRS = ("downloads",)

# Regexes capturing common Cloudflare Worker / Node HTTP / Hono / Express route patterns.
WORKER_ROUTE_PATTERNS = (
    # pathname === "/mcp" or url.pathname == "/openapi.json"
    re.compile(r"""(?:url\.)?pathname\s*={2,3}\s*["'](/[^"'`\s]+)["']"""),
    # pathname.startsWith("/mcp/k/")
    re.compile(r"""(?:url\.)?pathname\.startsWith\(\s*["'](/[^"'`\s]+)["']\s*\)"""),
    # switch (pathname) { case "/foo":
    re.compile(r"""\bcase\s+["'](/[^"'`\s]+)["']\s*:"""),
    # app.get("/foo", ...) / router.post("/bar", ...)
    re.compile(r"""\b(?:app|router)\.(?:get|post|put|patch|delete|all|options)\(\s*["'](/[^"'`\s]+)["']"""),
)

# Comment stripper for TS/JS line and block comments (best-effort, avoids strings with ://).
BLOCK_COMMENT_RE = re.compile(r"/\*.*?\*/", re.DOTALL)
LINE_COMMENT_RE = re.compile(r"(^|[^:\\])//[^\n]*")


def strip_js_comments(source: str) -> str:
    """Remove /* ... */ and // comments while preserving line count."""
    def _keep_newlines(match: re.Match[str]) -> str:
        return "\n" * match.group(0).count("\n")

    no_block = BLOCK_COMMENT_RE.sub(_keep_newlines, source)
    return LINE_COMMENT_RE.sub(r"\1", no_block)


def parse_pyproject_scripts(pyproject_path: Path) -> Dict[str, str]:
    """Extract [project.scripts] from pyproject.toml using tomllib or stdlib fallback."""
    raw = pyproject_path.read_text(encoding="utf-8")
    if tomllib is not None:
        data = tomllib.loads(raw)
        scripts = data.get("project", {}).get("scripts", {})
        if isinstance(scripts, dict):
            return {str(k): str(v) for k, v in scripts.items()}
        return {}

    # Pure-stdlib fallback for Python 3.9/3.10
    scripts: Dict[str, str] = {}
    in_scripts = False
    for raw_line in raw.splitlines():
        line = raw_line.split("#", 1)[0].strip()
        if not line:
            continue
        if line.startswith("[") and line.endswith("]"):
            section = line[1:-1].strip()
            in_scripts = section == "project.scripts"
            continue
        if in_scripts and "=" in line:
            key, val = line.split("=", 1)
            k = key.strip().strip('"').strip("'")
            v = val.strip().strip('"').strip("'")
            if k:
                scripts[k] = v
    return scripts


def load_manifest(manifest_path: Path) -> Dict[str, Any]:
    if not manifest_path.is_file():
        raise FileNotFoundError(f"Exposure manifest not found: {manifest_path}")
    data = json.loads(manifest_path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("exposure.manifest.json root must be a JSON object")
    return data


def normalize_list(value: Any) -> List[str]:
    if value is None:
        return []
    if isinstance(value, str):
        return [value]
    if isinstance(value, list):
        return [str(v) for v in value]
    raise ValueError(f"Expected string or list, got {type(value).__name__}")


def _matches_any(candidate: str, patterns: Iterable[str]) -> bool:
    cand_norm = candidate.rstrip("/") or "/"
    for pat in patterns:
        pat_norm = pat.rstrip("/") or "/"
        if cand_norm == pat_norm:
            return True
        if fnmatch.fnmatch(cand_norm, pat_norm):
            return True
        # Treat declared non-root prefix with trailing /* or / as matching sub-paths.
        if len(pat) > 1 and pat.endswith("/") and candidate.startswith(pat):
            return True
        if pat.endswith("/*") and (
            candidate == pat[:-2] or candidate.startswith(pat[:-1])
        ):
            return True
    return False


def scan_worker_routes(repo_root: Path, worker_dirs: Sequence[str]) -> List[Tuple[str, str, int]]:
    """Return list of (route, rel_file, line_no) found in Worker TS/JS files."""
    found: List[Tuple[str, str, int]] = []
    seen: Set[Tuple[str, str]] = set()
    for rel_dir in worker_dirs:
        base = repo_root / rel_dir
        if not base.is_dir():
            continue
        for file_path in sorted(base.rglob("*")):
            if not file_path.is_file():
                continue
            if file_path.suffix not in {".ts", ".tsx", ".js", ".mjs", ".cjs"}:
                continue
            name_lower = file_path.name.lower()
            if ".test." in name_lower or ".spec." in name_lower:
                continue
            cleaned = strip_js_comments(file_path.read_text(encoding="utf-8"))
            rel_file = file_path.relative_to(repo_root).as_posix()
            for lineno, line in enumerate(cleaned.splitlines(), start=1):
                for pat in WORKER_ROUTE_PATTERNS:
                    for m in pat.finditer(line):
                        route = m.group(1)
                        # Ignore obvious non-route relative imports or regex fragments.
                        if route.startswith("//") or route.endswith("."):
                            continue
                        key = (route, rel_file)
                        if key not in seen:
                            seen.add(key)
                            found.append((route, rel_file, lineno))
    return found


def scan_pages_assets(repo_root: Path, pages_dirs: Sequence[str]) -> List[Tuple[str, str]]:
    """Return list of (public_route, rel_file) for exposure-relevant static assets."""
    found: List[Tuple[str, str]] = []
    for rel_dir in pages_dirs:
        base = repo_root / rel_dir
        if not base.is_dir():
            continue
        for file_path in sorted(base.rglob("*")):
            if not file_path.is_file():
                continue
            rel_inside = file_path.relative_to(base).as_posix()
            parts = Path(rel_inside).parts
            is_exposure = (
                file_path.name in EXPOSURE_ASSET_NAMES
                or file_path.suffix.lower() in EXPOSURE_ASSET_SUFFIXES
                or (len(parts) >= 2 and parts[0] in EXPOSURE_ASSET_DIRS)
            )
            if is_exposure:
                public_path = "/" + rel_inside
                found.append((public_path, file_path.relative_to(repo_root).as_posix()))
    return found


def scan_pyproject_entrypoints(repo_root: Path, pyproject_paths: Sequence[str]) -> List[Tuple[str, str]]:
    """Return list of (script_name, rel_file) from [project.scripts]."""
    found: List[Tuple[str, str]] = []
    for rel_path in pyproject_paths:
        p = repo_root / rel_path
        if not p.is_file():
            continue
        for script_name in sorted(parse_pyproject_scripts(p).keys()):
            found.append((script_name, rel_path))
    return found


def format_probe_summary(probe: Any) -> str:
    if isinstance(probe, str):
        return probe.strip()
    if isinstance(probe, dict):
        method = str(probe.get("method", "GET")).upper()
        url = str(probe.get("url", probe.get("command", "")))
        status = probe.get("expected_status", [200])
        if isinstance(status, int):
            status_str = str(status)
        elif isinstance(status, list):
            status_str = "/".join(str(s) for s in status)
        else:
            status_str = str(status)
        ct = probe.get("expected_content_type", "")
        forbidden = probe.get("forbidden_content_types", [])
        parts = [f"`{method} {url}`" if url else "`probe`"]
        if url.startswith(("http://", "https://")):
            detail = f"{status_str}"
            if ct:
                detail += f" `{ct}`"
            if forbidden:
                detail += " (forbid " + ", ".join(f"`{f}`" for f in forbidden) + ")"
            parts.append(detail)
        return " -> ".join(parts)
    return str(probe)


def render_deployment_matrix(manifest: Dict[str, Any]) -> str:
    """Render deterministic canonical Markdown table for DEPLOYMENT.md."""
    lines = [
        MATRIX_START,
        "| Surface ID | Route / Artifact | Source of Truth | Deploy Target | Trigger | Post-Deploy Probe |",
        "| --- | --- | --- | --- | --- | --- |",
    ]
    for s in manifest.get("surfaces", []):
        sid = str(s["id"]).replace("|", "\\|")
        route = str(s["route_or_artifact"]).replace("|", "\\|")
        sot = ", ".join(f"`{p}`" for p in normalize_list(s["source_of_truth"])).replace("|", "\\|")
        target = f"`{s['deploy_target']}`".replace("|", "\\|")
        triggers = ", ".join(f"`{t}`" for t in normalize_list(s["trigger_on"])).replace("|", "\\|")
        probe = format_probe_summary(s["post_deploy_probe"]).replace("|", "\\|")
        lines.append(f"| `{sid}` | `{route}` | {sot} | {target} | {triggers} | {probe} |")
    lines.append(MATRIX_END)
    return "\n".join(lines)


def extract_matrix_block(doc_text: str) -> Optional[Tuple[int, int, str]]:
    for start_tag, end_tag in ((MATRIX_START, MATRIX_END), (ALT_START, ALT_END)):
        s_idx = doc_text.find(start_tag)
        if s_idx == -1:
            continue
        e_idx = doc_text.find(end_tag, s_idx + len(start_tag))
        if e_idx == -1:
            return None
        e_end = e_idx + len(end_tag)
        return (s_idx, e_end, doc_text[s_idx:e_end])
    return None


def _check_workflow_trigger(trigger: str, combined_workflows: str) -> bool:
    """Verify trigger token is backed by workflow config (skip manual:* reminders)."""
    if trigger.startswith("manual:"):
        return True
    if trigger.startswith("push:"):
        branch = trigger.split(":", 1)[1]
        return "push:" in combined_workflows and (branch in combined_workflows or "branches:" not in combined_workflows)
    if trigger.startswith("tag:"):
        return "tags:" in combined_workflows
    if trigger == "workflow_dispatch":
        return "workflow_dispatch" in combined_workflows
    if trigger == "pull_request":
        return "pull_request" in combined_workflows
    return trigger in combined_workflows


def _check_workflow_paths_cover_sot(workflow_text: str, sot_paths: Sequence[str]) -> List[str]:
    """If workflow uses `paths:` filters, ensure each source_of_truth matches at least one."""
    # Simple indentation-aware extraction of YAML `paths:` list items.
    lines = workflow_text.splitlines()
    path_filters: List[str] = []
    in_paths = False
    paths_indent = 0
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(line) - len(line.lstrip(" "))
        if re.match(r"^paths\s*:\s*$", stripped):
            in_paths = True
            paths_indent = indent
            continue
        if in_paths:
            if indent <= paths_indent:
                in_paths = False
                continue
            if stripped.startswith("- "):
                item = stripped[2:].strip().strip('"').strip("'")
                if item and not item.startswith("!"):
                    path_filters.append(item)

    if not path_filters:
        return []

    uncovered: List[str] = []
    for sot in sot_paths:
        matched = False
        for filt in path_filters:
            # Handle globstar `**` simply by prefix or fnmatch
            if "**" in filt:
                prefix = filt.split("**", 1)[0]
                if sot.startswith(prefix):
                    matched = True
                    break
            elif fnmatch.fnmatch(sot, filt) or sot == filt:
                matched = True
                break
        if not matched:
            uncovered.append(sot)
    return uncovered


def validate_repo(
    repo_root: Path,
    manifest_rel: str = "exposure.manifest.json",
    deployment_doc_override: Optional[str] = None,
) -> List[str]:
    """Run all fail-closed exposure contract checks. Returns list of error messages."""
    errors: List[str] = []
    manifest_path = repo_root / manifest_rel
    try:
        manifest = load_manifest(manifest_path)
    except Exception as exc:
        return [f"[MANIFEST] {exc}"]

    if manifest.get("schema_version") != 1:
        errors.append("[MANIFEST] 'schema_version' must be 1")
    if not manifest.get("product_slug"):
        errors.append("[MANIFEST] 'product_slug' is required")

    surfaces = manifest.get("surfaces")
    if not isinstance(surfaces, list) or not surfaces:
        errors.append("[MANIFEST] 'surfaces' must be a non-empty list")
        return errors

    seen_ids: Set[str] = set()
    declared_routes: List[str] = []
    declared_artifacts: List[str] = []
    declared_scripts: List[str] = []
    all_targets: Set[str] = set()
    all_triggers: Set[str] = set()
    all_sot_by_target: Dict[str, List[str]] = {}

    for idx, surface in enumerate(surfaces):
        if not isinstance(surface, dict):
            errors.append(f"[MANIFEST] surfaces[{idx}] must be an object")
            continue
        missing = [k for k in REQUIRED_SURFACE_FIELDS if k not in surface or surface[k] in (None, "", [])]
        if missing:
            errors.append(f"[MANIFEST] surfaces[{idx}] ({surface.get('id', '?')}) missing required fields: {', '.join(missing)}")
            continue
        sid = str(surface["id"])
        if sid in seen_ids:
            errors.append(f"[MANIFEST] Duplicate surface id: {sid!r}")
        seen_ids.add(sid)

        route_or_artifact = str(surface["route_or_artifact"])
        declared_routes.append(route_or_artifact)
        declared_artifacts.append(route_or_artifact)
        if route_or_artifact.startswith(("cli:", "uvx:")):
            declared_scripts.append(route_or_artifact.split(":", 1)[1])
        else:
            declared_scripts.append(route_or_artifact)

        sots = normalize_list(surface["source_of_truth"])
        for sot in sots:
            if not (repo_root / sot).exists():
                errors.append(f"[SOURCE_OF_TRUTH] Surface {sid!r} references missing path: {sot}")

        target = str(surface["deploy_target"])
        all_targets.add(target)
        all_sot_by_target.setdefault(target, []).extend(sots)

        for trig in normalize_list(surface["trigger_on"]):
            all_triggers.add(trig)

        probe_cfg = surface.get("post_deploy_probe")
        if isinstance(probe_cfg, dict):
            allowed_probe_keys = {
                "url",
                "method",
                "expected_status",
                "expected_content_type",
                "forbidden_content_types",
                "headers",
                "must_contain",
                "must_not_contain",
                "json_keys",
            }
            unknown_probe_keys = sorted(set(probe_cfg.keys()) - allowed_probe_keys)
            if unknown_probe_keys:
                errors.append(
                    f"[PROBE_SCHEMA] Surface {sid!r} post_deploy_probe contains unknown keys: {unknown_probe_keys}"
                )
            for list_field in ("must_contain", "must_not_contain"):
                if list_field not in probe_cfg:
                    continue
                raw_list = probe_cfg[list_field]
                if not isinstance(raw_list, list) or len(raw_list) == 0:
                    errors.append(
                        f"[PROBE_SCHEMA] Surface {sid!r} post_deploy_probe.{list_field} must be a non-empty list of non-empty strings"
                    )
                else:
                    for p_idx, item in enumerate(raw_list):
                        if not isinstance(item, str) or not item.strip():
                            errors.append(
                                f"[PROBE_SCHEMA] Surface {sid!r} post_deploy_probe.{list_field}[{p_idx}] must be a non-empty string"
                            )

    # Scan code for undeclared public routes, static exposure assets, and CLI scripts
    scan_cfg = manifest.get("scan") or {}
    if not isinstance(scan_cfg, dict):
        errors.append("[MANIFEST] 'scan' must be an object when provided")
        scan_cfg = {}

    ignored_routes = normalize_list(scan_cfg.get("ignored_worker_routes"))
    worker_dirs = normalize_list(scan_cfg.get("worker_dirs"))
    for route, rel_file, lineno in scan_worker_routes(repo_root, worker_dirs):
        if not _matches_any(route, declared_routes) and not _matches_any(route, ignored_routes):
            errors.append(
                f"[UNDECLARED_WORKER_ROUTE] {rel_file}:{lineno} exposes route {route!r} "
                f"not listed in exposure.manifest.json (add a surface or scan.ignored_worker_routes)."
            )

    ignored_assets = normalize_list(scan_cfg.get("ignored_pages_assets"))
    pages_dirs = normalize_list(scan_cfg.get("pages_dirs"))
    for public_path, rel_file in scan_pages_assets(repo_root, pages_dirs):
        rel_name = Path(public_path).name
        covered = (
            _matches_any(public_path, declared_artifacts)
            or _matches_any(public_path.lstrip("/"), declared_artifacts)
            or _matches_any(rel_file, declared_artifacts)
        )
        ignored = (
            _matches_any(public_path, ignored_assets)
            or _matches_any(public_path.lstrip("/"), ignored_assets)
            or _matches_any(rel_name, ignored_assets)
        )
        if not covered and not ignored:
            errors.append(
                f"[UNDECLARED_PAGES_ASSET] {rel_file} exposes static asset {public_path!r} "
                f"not listed in exposure.manifest.json (add a surface or scan.ignored_pages_assets)."
            )

    ignored_scripts = normalize_list(scan_cfg.get("ignored_scripts"))
    pyproject_paths = normalize_list(scan_cfg.get("pyproject_paths"))
    for script_name, rel_file in scan_pyproject_entrypoints(repo_root, pyproject_paths):
        if script_name not in declared_scripts and script_name not in ignored_scripts:
            errors.append(
                f"[UNDECLARED_SCRIPT] {rel_file} exposes [project.scripts] entry {script_name!r} "
                f"not listed in exposure.manifest.json (add 'cli:{script_name}' or scan.ignored_scripts)."
            )

    # Validate workflows / deploy scripts cover all deploy_target values & triggers
    workflow_paths = normalize_list(manifest.get("workflows"))
    workflow_texts: Dict[str, str] = {}
    if not workflow_paths:
        errors.append("[WORKFLOW] 'workflows' must declare at least one CI workflow or deploy script")
    else:
        for wf_rel in workflow_paths:
            wf_path = repo_root / wf_rel
            if not wf_path.is_file():
                errors.append(f"[WORKFLOW] Declared workflow/deploy script missing: {wf_rel}")
            else:
                workflow_texts[wf_rel] = wf_path.read_text(encoding="utf-8")

    combined_workflows = "\n".join(workflow_texts.values())
    if workflow_texts:
        for target in sorted(all_targets):
            if target.startswith("manual:"):
                continue
            # Match YAML job id `target:` or explicit target identifier in deploy script
            if not re.search(rf"(?m)(?:^\s*{re.escape(target)}\s*:|\b{re.escape(target)}\b)", combined_workflows):
                errors.append(
                    f"[DEPLOY_TARGET] deploy_target {target!r} is not defined in any declared workflow/script: {workflow_paths}"
                )
        for trig in sorted(all_triggers):
            if not _check_workflow_trigger(trig, combined_workflows):
                errors.append(
                    f"[TRIGGER] trigger_on {trig!r} is not configured in declared workflows: {workflow_paths}"
                )
        # Check workflow path filters don't accidentally drop any source_of_truth
        for wf_rel, wf_text in workflow_texts.items():
            if not wf_rel.endswith((".yml", ".yaml")):
                continue
            relevant_sots: List[str] = []
            for target, sots in all_sot_by_target.items():
                if re.search(rf"(?m)(?:^\s*{re.escape(target)}\s*:|\b{re.escape(target)}\b)", wf_text):
                    relevant_sots.extend(sots)
            uncovered = _check_workflow_paths_cover_sot(wf_text, sorted(set(relevant_sots)))
            for u in uncovered:
                errors.append(
                    f"[WORKFLOW_PATHS] {wf_rel} has a 'paths:' filter that excludes source_of_truth {u!r}"
                )

    # Validate declarative semantic doc-drift content assertions (fail closed on malformed schemas)
    if "content_assertions" in manifest:
        allowed_rule_keys = {"file", "must_contain", "must_not_contain"}
        raw_assertions = manifest["content_assertions"]
        if not isinstance(raw_assertions, list) or len(raw_assertions) == 0:
            errors.append(
                "[CONTENT_ASSERTION] 'content_assertions' must be a non-empty list of assertion rules when present"
            )
        else:
            for idx, rule in enumerate(raw_assertions):
                if not isinstance(rule, dict):
                    errors.append(f"[CONTENT_ASSERTION] content_assertions[{idx}] must be an object")
                    continue
                unknown_keys = sorted(set(rule.keys()) - allowed_rule_keys)
                if unknown_keys:
                    errors.append(
                        f"[CONTENT_ASSERTION] content_assertions[{idx}] contains unknown keys: {unknown_keys}"
                    )
                    continue
                raw_file = rule.get("file")
                if not isinstance(raw_file, str) or not raw_file.strip():
                    errors.append(
                        f"[CONTENT_ASSERTION] content_assertions[{idx}].file must be a non-empty string"
                    )
                    continue
                rel_file = raw_file.strip()
                must_contain: List[str] = []
                must_not_contain: List[str] = []
                schema_bad = False
                for field_name, target_list in (("must_contain", must_contain), ("must_not_contain", must_not_contain)):
                    if field_name not in rule:
                        continue
                    raw_val = rule[field_name]
                    if not isinstance(raw_val, list):
                        errors.append(
                            f"[CONTENT_ASSERTION] content_assertions[{idx}].{field_name} must be a list of non-empty strings"
                        )
                        schema_bad = True
                        continue
                    for p_idx, item in enumerate(raw_val):
                        if not isinstance(item, str) or not item.strip():
                            errors.append(
                                f"[CONTENT_ASSERTION] content_assertions[{idx}].{field_name}[{p_idx}] must be a non-empty string"
                            )
                            schema_bad = True
                        else:
                            target_list.append(item)
                if schema_bad:
                    continue
                if not must_contain and not must_not_contain:
                    errors.append(
                        f"[CONTENT_ASSERTION] content_assertions[{idx}] ({rel_file}) must specify at least one non-empty 'must_contain' or 'must_not_contain' list"
                    )
                    continue
                target_path = repo_root / rel_file
                if not target_path.is_file():
                    errors.append(f"[CONTENT_ASSERTION] {rel_file} does not exist")
                    continue
                text = target_path.read_text(encoding="utf-8", errors="replace")
                for needle in must_contain:
                    if needle not in text:
                        errors.append(
                            f"[CONTENT_ASSERTION] {rel_file} missing required content {needle!r}"
                        )
                for forbidden in must_not_contain:
                    if forbidden in text:
                        errors.append(
                            f"[CONTENT_ASSERTION] {rel_file} contains forbidden stale content {forbidden!r}"
                        )

    # Validate DEPLOYMENT.md canonical matrix parity
    doc_rel = deployment_doc_override or str(manifest.get("deployment_doc", "DEPLOYMENT.md"))
    doc_path = repo_root / doc_rel
    if not doc_path.is_file():
        errors.append(f"[DEPLOYMENT_DOC] Missing {doc_rel}")
    else:
        doc_text = doc_path.read_text(encoding="utf-8")
        extracted = extract_matrix_block(doc_text)
        expected_block = render_deployment_matrix(manifest)
        if extracted is None:
            errors.append(
                f"[DEPLOYMENT_DOC] {doc_rel} missing matrix markers ({MATRIX_START} ... {MATRIX_END})"
            )
        else:
            _, _, actual_block = extracted
            # Normalize ALT markers if used
            norm_actual = actual_block.replace(ALT_START, MATRIX_START).replace(ALT_END, MATRIX_END)
            if norm_actual.strip() != expected_block.strip():
                errors.append(
                    f"[DEPLOYMENT_DOC] {doc_rel} exposure matrix is out of sync with {manifest_rel}. "
                    f"Run `verify_exposure_contract.py render-matrix --repo . --write`."
                )

    return errors


def run_probes(
    repo_root: Path,
    manifest_rel: str = "exposure.manifest.json",
    base_url_overrides: Optional[Dict[str, str]] = None,
    timeout: float = 10.0,
) -> Tuple[List[Dict[str, Any]], List[str]]:
    """Run live HTTP smoke probes directly from exposure.manifest.json."""
    manifest = load_manifest(repo_root / manifest_rel)
    results: List[Dict[str, Any]] = []
    errors: List[str] = []
    overrides = base_url_overrides or {}

    for surface in manifest.get("surfaces", []):
        sid = str(surface.get("id", "?"))
        probe = surface.get("post_deploy_probe")
        if not isinstance(probe, dict):
            continue
        raw_url = str(probe.get("url", "")).strip()
        if not raw_url.startswith(("http://", "https://")):
            continue

        url = raw_url
        if overrides.get("*"):
            m_origin = re.match(r"^https?://[^/]+", url)
            if m_origin:
                url = overrides["*"].rstrip("/") + url[m_origin.end():]
        else:
            for old_prefix, new_prefix in overrides.items():
                if url.startswith(old_prefix):
                    url = new_prefix.rstrip("/") + url[len(old_prefix.rstrip("/")):]
                    break

        method = str(probe.get("method", "GET")).upper()
        expected_status_raw = probe.get("expected_status", [200])
        expected_statuses = (
            [int(expected_status_raw)]
            if isinstance(expected_status_raw, int)
            else [int(x) for x in expected_status_raw]
        )
        expected_ct = str(probe.get("expected_content_type", "")).lower().strip()
        forbidden_cts = [str(x).lower().strip() for x in normalize_list(probe.get("forbidden_content_types"))]
        # Fail-closed SPA fallback guard: if expected_content_type is non-HTML, forbid text/html automatically.
        if expected_ct and "text/html" not in expected_ct and "text/html" not in forbidden_cts:
            forbidden_cts.append("text/html")

        headers = {
            "User-Agent": "Hendrix-ExposureContractProbe/1.0",
            "Accept-Encoding": "identity",
        }
        if isinstance(probe.get("headers"), dict):
            headers.update({str(k): str(v) for k, v in probe["headers"].items()})

        req = urllib.request.Request(url=url, method=method, headers=headers)
        must_contain = normalize_list(probe.get("must_contain"))
        must_not_contain = normalize_list(probe.get("must_not_contain"))
        json_keys = normalize_list(probe.get("json_keys"))
        has_body_assertions = bool(
            must_contain
            or must_not_contain
            or json_keys
            or probe.get("json_equals")
            or probe.get("json_non_empty")
            or probe.get("json_array_contains")
        )
        effective_cap = MAX_PROBE_BODY_BYTES if has_body_assertions else MAX_PROBE_STREAM_BYTES

        status_code = 0
        content_type = ""
        body_bytes = b""
        body_incomplete_err: Optional[str] = None
        req_error: Optional[str] = None

        def _parse_content_length(hdrs: Any) -> Tuple[Optional[int], Optional[str]]:
            if hdrs is None:
                return None, None
            raw_vals = hdrs.get_all("Content-Length") if hasattr(hdrs, "get_all") else None
            if raw_vals is None:
                single = hdrs.get("Content-Length")
                raw_vals = [single] if single is not None else []
            cleaned = [str(v).strip() for v in raw_vals if v is not None and str(v).strip() != ""]
            if not cleaned:
                return None, None
            if len(set(cleaned)) > 1:
                return None, f"conflicting Content-Length headers: {cleaned!r}"
            if not re.fullmatch(r"\d+", cleaned[0]):
                return None, f"invalid Content-Length header: {cleaned[0]!r}"
            return int(cleaned[0]), None

        def _read_resp_body(resp_obj: Any, resp_hdrs: Any) -> Tuple[bytes, Optional[str]]:
            declared_len, cl_err = _parse_content_length(resp_hdrs)
            if cl_err:
                return b"", cl_err
            if method == "HEAD":
                try:
                    return resp_obj.read(MAX_PROBE_BODY_BYTES + 1), None
                except http.client.IncompleteRead as inc:
                    return inc.partial, (
                        f"incomplete HTTP body: premature EOF after {len(inc.partial)} bytes"
                    )
            if declared_len is not None and declared_len > effective_cap:
                return b"", (
                    f"response body declared Content-Length ({declared_len} bytes) exceeded "
                    f"{effective_cap}-byte inspection cap (truncated; cannot verify full response)"
                )
            retained_chunks: List[bytes] = []
            retained_len = 0
            total_bytes_read = 0
            cap = effective_cap + 1
            try:
                while total_bytes_read < cap:
                    chunk = resp_obj.read(min(65536, cap - total_bytes_read))
                    if not chunk:
                        break
                    total_bytes_read += len(chunk)
                    if retained_len < MAX_PROBE_BODY_BYTES:
                        keep = chunk[: MAX_PROBE_BODY_BYTES - retained_len]
                        retained_chunks.append(keep)
                        retained_len += len(keep)
            except http.client.IncompleteRead as inc:
                received = total_bytes_read + len(inc.partial)
                expected_more = inc.expected
                detail = (
                    f" (expected {expected_more} more bytes)"
                    if isinstance(expected_more, int)
                    else ""
                )
                return b"".join(retained_chunks), (
                    f"incomplete HTTP body: premature EOF after {received} bytes{detail}"
                )
            retained = b"".join(retained_chunks)
            if total_bytes_read > effective_cap:
                return retained, (
                    f"response body exceeded {effective_cap}-byte inspection cap "
                    f"(truncated; cannot verify full response)"
                )
            if declared_len is not None and total_bytes_read != declared_len:
                return retained, (
                    f"incomplete HTTP body: received {total_bytes_read} of {declared_len} Content-Length bytes"
                )
            rem = getattr(resp_obj, "length", None)
            if rem is None:
                rem = getattr(getattr(resp_obj, "fp", None), "length", None)
            if isinstance(rem, int) and rem > 0:
                return retained, (
                    f"incomplete HTTP body: {rem} Content-Length bytes unread at EOF"
                )
            return retained, None

        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                status_code = int(resp.status)
                content_type = str(resp.headers.get("Content-Type", "")).lower()
                body_bytes, body_incomplete_err = _read_resp_body(resp, resp.headers)
        except urllib.error.HTTPError as exc:
            status_code = int(exc.code)
            content_type = str(exc.headers.get("Content-Type", "")).lower() if exc.headers else ""
            body_bytes, body_incomplete_err = _read_resp_body(exc, exc.headers)
        except Exception as exc:
            req_error = str(exc)

        probe_errs: List[str] = []
        if req_error:
            probe_errs.append(f"network/request error: {req_error}")
        else:
            if status_code not in expected_statuses:
                probe_errs.append(f"HTTP {status_code} not in expected {expected_statuses}")
            if expected_ct and expected_ct not in content_type:
                probe_errs.append(f"Content-Type {content_type!r} missing expected {expected_ct!r}")
            for fct in forbidden_cts:
                if fct and fct in content_type:
                    probe_errs.append(
                        f"Content-Type {content_type!r} matched forbidden {fct!r} (possible SPA HTML fallback!)"
                    )
            if body_incomplete_err:
                probe_errs.append(body_incomplete_err)
            body_text = body_bytes.decode("utf-8", errors="replace")
            for needle in must_contain:
                if needle not in body_text:
                    probe_errs.append(f"response body missing required substring {needle!r}")
            for forbidden in must_not_contain:
                if forbidden in body_text:
                    probe_errs.append(f"response body contains forbidden substring {forbidden!r}")
            if json_keys:
                try:
                    parsed = json.loads(body_text)
                    if not isinstance(parsed, dict):
                        probe_errs.append("expected JSON object body")
                    else:
                        for jk in json_keys:
                            if jk not in parsed:
                                probe_errs.append(f"JSON response missing key {jk!r}")
                except Exception as exc:
                    probe_errs.append(f"invalid JSON body: {exc}")

        ok = len(probe_errs) == 0
        results.append(
            {
                "id": sid,
                "url": url,
                "method": method,
                "status": status_code,
                "content_type": content_type,
                "ok": ok,
                "errors": probe_errs,
            }
        )
        for e in probe_errs:
            errors.append(f"[PROBE:{sid}] {url} -> {e}")

    return results, errors


def cmd_render_matrix(args: argparse.Namespace) -> int:
    repo_root = Path(args.repo).resolve()
    manifest = load_manifest(repo_root / args.manifest)
    matrix = render_deployment_matrix(manifest)
    if not args.write:
        print(matrix)
        return 0

    doc_rel = args.deployment_doc or str(manifest.get("deployment_doc", "DEPLOYMENT.md"))
    doc_path = repo_root / doc_rel
    if not doc_path.is_file():
        doc_path.write_text(f"# Deployment\n\n{matrix}\n", encoding="utf-8")
        print(f"[OK] Created {doc_rel} with canonical exposure matrix.")
        return 0

    doc_text = doc_path.read_text(encoding="utf-8")
    extracted = extract_matrix_block(doc_text)
    if extracted is None:
        updated = doc_text.rstrip() + "\n\n" + matrix + "\n"
    else:
        s_idx, e_end, _ = extracted
        updated = doc_text[:s_idx] + matrix + doc_text[e_end:]
    doc_path.write_text(updated, encoding="utf-8")
    print(f"[OK] Updated {doc_rel} with canonical exposure matrix.")
    return 0


def cmd_check(args: argparse.Namespace) -> int:
    repo_root = Path(args.repo).resolve()
    errors = validate_repo(
        repo_root=repo_root,
        manifest_rel=args.manifest,
        deployment_doc_override=args.deployment_doc,
    )
    if errors:
        print(f"[FAIL] Exposure contract failed with {len(errors)} violation(s):", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1
    print(f"[OK] Exposure contract passed for {repo_root.name} ({args.manifest}).")
    return 0


def cmd_probe(args: argparse.Namespace) -> int:
    repo_root = Path(args.repo).resolve()
    overrides: Dict[str, str] = {}
    if getattr(args, "base_url", None):
        overrides["*"] = str(args.base_url).strip()
    for item in args.base_url_map or []:
        if "=" not in item:
            print(f"[ERROR] --base-url-map must be OLD=NEW, got {item!r}", file=sys.stderr)
            return 2
        old, new = item.split("=", 1)
        overrides[old] = new

    results, errors = run_probes(
        repo_root=repo_root,
        manifest_rel=args.manifest,
        base_url_overrides=overrides,
        timeout=args.timeout,
    )
    if args.json:
        print(json.dumps({"ok": not errors, "results": results, "errors": errors}, indent=2))
    else:
        for r in results:
            badge = "OK" if r["ok"] else "FAIL"
            print(f"[{badge}] {r['id']} ({r['method']} {r['url']}) -> HTTP {r['status']} {r['content_type']}")
            for e in r["errors"]:
                print(f"       {e}")
    return 0 if not errors else 1


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Fail-closed Product Exposure & Deploy-Sync Contract Validator")
    sub = parser.add_subparsers(dest="command", required=True)

    p_check = sub.add_parser("check", help="Validate manifest, scan code, verify workflows & DEPLOYMENT.md")
    p_check.add_argument("--repo", default=".", help="Path to product repository root")
    p_check.add_argument("--manifest", default="exposure.manifest.json", help="Relative path to manifest JSON")
    p_check.add_argument("--deployment-doc", default=None, help="Override DEPLOYMENT.md path")
    p_check.set_defaults(func=cmd_check)

    p_render = sub.add_parser("render-matrix", help="Render or update canonical DEPLOYMENT.md matrix")
    p_render.add_argument("--repo", default=".", help="Path to product repository root")
    p_render.add_argument("--manifest", default="exposure.manifest.json", help="Relative path to manifest JSON")
    p_render.add_argument("--deployment-doc", default=None, help="Override DEPLOYMENT.md path")
    p_render.add_argument("--write", action="store_true", help="Write matrix into DEPLOYMENT.md in-place")
    p_render.set_defaults(func=cmd_render_matrix)

    p_probe = sub.add_parser("probe", help="Run live HTTP post-deploy smoke checks from manifest")
    p_probe.add_argument("--repo", default=".", help="Path to product repository root")
    p_probe.add_argument("--manifest", default="exposure.manifest.json", help="Relative path to manifest JSON")
    p_probe.add_argument(
        "--base-url",
        default=None,
        help="Override scheme+host for all probes, e.g. http://127.0.0.1:8787",
    )
    p_probe.add_argument(
        "--base-url-map",
        action="append",
        default=[],
        help="Rewrite URL prefix for staging/local probes, e.g. https://prod.dev=http://127.0.0.1:8787",
    )
    p_probe.add_argument("--timeout", type=float, default=10.0, help="HTTP timeout per probe in seconds")
    p_probe.add_argument("--json", action="store_true", help="Emit JSON output")
    p_probe.set_defaults(func=cmd_probe)

    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
