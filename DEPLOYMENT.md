# Lean Ritual Deployment & Public Exposure Contract

Lean Ritual (`https://leanritual.app`) is a self-hosted Node 24 + SQLite + Better Auth bilingual PWA (`Archetype C`). Operational runbooks for host provisioning, backups, and rollback live in `docs/OPERATIONS.md`; this file is the canonical deploy-sync contract for all public exposure surfaces.

## Deployment Pipeline

1. **Pull Requests & `main` Push (`.github/workflows/release.yml` → `test`)**:
   - Runs `npm ci`, deterministic `npm run build` (generates `public/index.html`, `public/csp-hashes.json`, and vendored HEIC worker assets), full Node test suite (`npm test`), public-page Chromium Playwright checks, Python `unittest` suite, and the fail-closed exposure contract check (`python3 scripts/verify_exposure_contract.py check --repo .`).
   - On pushes to `main`, packages the tested Linux x64 Node 24 bundle (`ops/package-release.py`, embedding `.release.json` with the commit SHA).
2. **Production Deploy (`.github/workflows/release.yml` → `deploy`)**:
   - Triggered automatically on `push` to `main` (when `vars.DEPLOY_ENABLED == 'true'`).
   - Streams the tested `lean-ritual.tar.gz` bundle to the production host over a restricted SSH key, verifies `https://leanritual.app/api/health` matches the deployed Git revision, and executes the live exposure probe (`python3 scripts/verify_exposure_contract.py probe --repo .`) across every declared public surface.

## Public Exposure Deploy Matrix

> Auto-generated from `exposure.manifest.json`. Do not edit the table manually — update `exposure.manifest.json` and run:
> `python3 scripts/verify_exposure_contract.py render-matrix --repo . --write`

<!-- EXPOSURE-DEPLOY-MATRIX:START -->
| Surface ID | Route / Artifact | Source of Truth | Deploy Target | Trigger | Post-Deploy Probe |
| --- | --- | --- | --- | --- | --- |
| `web_landing` | `/` | `public/landing.html`, `public/landing/nocturne.js`, `app/index.html`, `server.js` | `deploy` | `push:main` | `GET https://leanritual.app/` -> 200 `text/html` |
| `web_login` | `/login.html` | `public/login.html`, `public/site/login.js` | `deploy` | `push:main` | `GET https://leanritual.app/login.html` -> 200 `text/html` |
| `training_guide` | `/guide.html` | `public/guide.html`, `public/site/guide.js` | `deploy` | `push:main` | `GET https://leanritual.app/guide.html` -> 200 `text/html` |
| `privacy_policy` | `/privacy.html` | `public/privacy.html`, `public/site/privacy.js` | `deploy` | `push:main` | `GET https://leanritual.app/privacy.html` -> 200 `text/html` |
| `privacy_policy_clean` | `/privacy` | `public/privacy.html`, `server.js` | `deploy` | `push:main` | `GET https://leanritual.app/privacy` -> 200 `text/html` |
| `terms_of_use` | `/terms.html` | `public/terms.html`, `public/site/terms.js` | `deploy` | `push:main` | `GET https://leanritual.app/terms.html` -> 200 `text/html` |
| `terms_of_use_clean` | `/terms` | `public/terms.html`, `server.js` | `deploy` | `push:main` | `GET https://leanritual.app/terms` -> 200 `text/html` |
| `app_icon_512` | `/icon-512.png` | `public/icons/icon-512.png`, `server.js` | `deploy` | `push:main` | `GET https://leanritual.app/icon-512.png` -> 200 `image/png` (forbid `text/html`) |
| `cli_tarball` | `/downloads/leanritual-cli.tgz` | `bin/leanritual.js`, `packages/leanritual-cli/package.json`, `packages/leanritual-cli/README.md`, `build.js` | `deploy` | `push:main` | `GET https://leanritual.app/downloads/leanritual-cli.tgz` -> 200 `application/gzip` (forbid `text/html`) |
| `pwa_manifest` | `/manifest.webmanifest` | `public/manifest.webmanifest` | `deploy` | `push:main` | `GET https://leanritual.app/manifest.webmanifest` -> 200 `application/manifest+json` (forbid `text/html`) |
| `llms_txt` | `/llms.txt` | `public/llms.txt` | `deploy` | `push:main` | `GET https://leanritual.app/llms.txt` -> 200 `text/plain` (forbid `text/html`) |
| `robots_txt` | `/robots.txt` | `public/robots.txt` | `deploy` | `push:main` | `GET https://leanritual.app/robots.txt` -> 200 `text/plain` (forbid `text/html`) |
| `api_health` | `/api/health` | `server.js` | `deploy` | `push:main` | `GET https://leanritual.app/api/health` -> 200 `application/json` (forbid `text/html`) |
| `api_billing_config` | `/api/billing/config` | `server.js`, `lib/stripe-billing.js` | `deploy` | `push:main` | `GET https://leanritual.app/api/billing/config` -> 200 `application/json` (forbid `text/html`) |
| `remote_mcp` | `/mcp` | `lib/mcp.js`, `lib/connector-tools.js`, `server.js` | `deploy` | `push:main` | `GET https://leanritual.app/mcp` -> 401/405 `application/json` (forbid `text/html`) |
| `openapi_spec` | `/openapi.json` | `lib/mcp.js`, `lib/connector-tools.js`, `server.js` | `deploy` | `push:main` | `GET https://leanritual.app/openapi.json` -> 200 `application/json` (forbid `text/html`) |
| `oauth_protected_resource` | `/.well-known/oauth-protected-resource` | `lib/oauth.js`, `server.js` | `deploy` | `push:main` | `GET https://leanritual.app/.well-known/oauth-protected-resource` -> 200 `application/json` (forbid `text/html`) |
| `oauth_authorization_server` | `/.well-known/oauth-authorization-server` | `lib/oauth.js`, `server.js` | `deploy` | `push:main` | `GET https://leanritual.app/.well-known/oauth-authorization-server` -> 200 `application/json` (forbid `text/html`) |
| `cli_leanritual` | `cli:leanritual` | `bin/leanritual.js`, `packages/leanritual-cli/package.json`, `package.json` | `test` | `push:main` | node bin/leanritual.js --version && node bin/leanritual.js --help |
| `mcp_registry_manifest` | `server.json` | `server.json`, `package.json` | `publish_registry` | `push:main` | Official MCP Registry (io.github.hendrixAIDev/lean-ritual) |
<!-- EXPOSURE-DEPLOY-MATRIX:END -->

## Local Verification Commands

```sh
# 1. Verify exposure contract (manifest, static assets, workflow targets, DEPLOYMENT.md parity)
python3 scripts/verify_exposure_contract.py check --repo .

# 2. Re-render DEPLOYMENT.md matrix after editing exposure.manifest.json
python3 scripts/verify_exposure_contract.py render-matrix --repo . --write

# 3. Probe live production surfaces (or override base URL for local staging)
python3 scripts/verify_exposure_contract.py probe --repo .
```
