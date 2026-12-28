# Lean Ritual · 薄肌日课

**Bilingual (English / 中文) formula-first fitness PWA, Claude Remote HTTP MCP server, ChatGPT Actions API, and zero-dependency CLI** — combining *Bigger, Leaner, Stronger* (BLS) double-progression strength logging, remaining-macro meal tracking, and 7-day moving-average body-weight trend coaching in one calm daily workflow.

**Live App:** [https://leanritual.app](https://leanritual.app) · **Guide:** [/guide.html](https://leanritual.app/guide.html) · **Remote MCP:** `https://leanritual.app/mcp` · **OpenAPI 3.1:** [/openapi.json](https://leanritual.app/openapi.json) · **LLM Context:** [/llms.txt](https://leanritual.app/llms.txt)

---

## English Overview

### Open Registration & Free-Forever Core (`0` Credits)
Sign up immediately at **[https://leanritual.app/login.html?mode=register](https://leanritual.app/login.html?mode=register)** with **Continue with Google**, **Email**, or **Phone** — no invite code and no credit card required.

Every deterministic core workflow is **free forever (`0` credits)**:
- **1-Minute Formula Setup**: Mifflin-St Jeor / Katch-McArdle TDEE, phase & macro targets, injury swaps, fixed weekdays or flexible rolling rotation, and lossless `kg` / `lb` toggle.
- **Double-Progression Strength & Cardio Logging**: Between-set logging with 1-tap previous-set copy (`同上组` / Copy prev), inline `+ Add set` / `− Remove set`, per-exercise personal notes, external posture video links, rest timer, sticky draft bar, custom templates, and Net-MET cardio logging.
- **Remaining-Macro Meal Tracking**: Manual macros, local in-browser nutrition-label OCR, 1-tap frequent-meal reuse, and automatic complete-day detection (`2+` main meals).
- **7-Day Moving-Average Weight Trends & Charts**: Daily check-ins (weight, steps, sleep, optional body fat) smoothed into 7-day moving averages alongside calorie balance and Epley Est. 1RM strength curves.
- **Client-Side `1080×1350` PNG Share Cards**: Post-workout PR cards and 7-day weight trend cards rendered 100% locally in the browser with a privacy-first **Show delta only** default (zero absolute weight numbers leaked).
- **1-Click Full Data Portability**: Export all records (NDJSON) and uploaded meal photos anytime, or permanently delete your account.

### 100 Free Non-Expiring AI Credits + Transparent Hybrid Pricing
- **100 Free Starter AI Credits**: Verified accounts (verified email or Google Sign-In) automatically receive **100 non-expiring free AI credits** for 4 on-demand in-app workflows: photo/text meal macro estimation, exercise-swap recommendations, 1-sentence/pasted routine import, and 14-day AI coach reviews. Unpaid free accounts are paced at up to **12 free AI calls/day** to prevent bot abuse.
- **$1.00 Starter Pack**: **100 never-expiring AI credits** — permanently lifts the 12/day free pacing cap (unless refunded or disputed).
- **$4.90 Value Pack (Recommended)**: **600 never-expiring AI credits** (+20% bonus vs `$1` packs) — permanently lifts the 12/day cap (unless refunded or disputed).
- **$4.99/mo or $39/yr Unlimited Pro**: Unlimited in-app AI calls with no daily limit while Pro is active via Stripe (cards, Apple Pay, Stripe Link), self-serve 1-click cancellation anytime in **Manage Billing & Receipts**, while preserving all stacked non-expiring credit packs (if a Pro-only subscriber who never bought a credit pack lets Pro expire, remaining free starter credits revert to the 12/day pacing cap).

### AI Assistant Connectors (`/mcp`, `/openapi.json`) & `leanritual` CLI (`$0` Extra Server AI Cost)
Connect Lean Ritual to **Claude Web**, **ChatGPT**, or your **terminal** using OAuth 2.1 DCR + PKCE (`S256`) with **1-Tap Start Logging (No Email Needed)** guest accounts and single-use Receipt Deep-Links (`https://leanritual.app/r/<token>`) into the PWA. All 8 tools run deterministically on Lean Ritual's SQLite backend at **$0 extra server AI cost**:

| Tool Name | ChatGPT REST Endpoint | Purpose |
| --- | --- | --- |
| `log_checkin` | `POST /api/connector/v1/checkin` | Log daily weight (`kg`/`lb`), steps, sleep, body fat, and note |
| `log_meal_macros` | `POST /api/connector/v1/meals` | Log meal calories/macros and compute remaining daily targets |
| `get_today_workout` | `GET /api/connector/v1/workout/today` | Read today's double-progression targets & warm-up sets |
| `log_workout_sets` | `POST /api/connector/v1/workout/sets` | Log strength sets and cardio sessions with automatic PR detection |
| `get_progress_summary` | `GET /api/connector/v1/progress` | Get 7-day moving-average weight trend, adherence, PRs, and credit status |
| `get_14d_review_context` | `GET /api/connector/v1/review-context` | Load 14-day records + BLS coaching rules for your assistant to review |
| `apply_plan_adjustment` | `POST /api/connector/v1/plan/adjust` | Update profile/targets/exercise swaps with automatic undo snapshot |
| `submit_feedback` | `POST /api/connector/v1/feedback` | Submit bug reports, UX notes, or feature requests |

#### 1. Claude Web / ChatGPT (Zero-Terminal Connect)
- **Claude Web / Mobile (Remote HTTP MCP):** In **Claude (`claude.ai`) → Settings → Connectors → Add custom connector**, enter:
  ```text
  https://leanritual.app/mcp
  ```
  Complete OAuth 2.1 in 1 tap (**1-Tap Start Logging** — no prior signup required, claimable anytime — or sign in with Google/Email/Phone).
- **ChatGPT Custom GPT / Actions (OpenAPI 3.1):** Import the OpenAPI schema directly from:
  ```text
  https://leanritual.app/openapi.json
  ```
  OAuth endpoints are auto-discoverable at `https://leanritual.app/.well-known/oauth-authorization-server`.
- **Try a 1-sentence prompt once connected:**
  - *"Log a 520 kcal chicken rice bowl with 42g protein for lunch in Lean Ritual and give me the receipt link."*
  - *"Log 3 sets of incline dumbbell press (24kg x 8, 24kg x 8, 22kg x 9) in Lean Ritual and send the receipt link."*
  - *"Check my 7-day moving-average weight trend and protein adherence in Lean Ritual."*

#### 2. Claude Code / Desktop
Add Lean Ritual's Remote Streamable HTTP MCP server in one command (first tool use opens browser OAuth 2.1):

```bash
claude mcp add --transport http leanritual https://leanritual.app/mcp
```

Any Streamable HTTP MCP client can connect directly to `https://leanritual.app/mcp`, then use the same 1-sentence natural prompts above.

#### 3. CLI (Node.js 20+, Zero Dependencies)
Install globally and sign in to run bare `leanritual` commands straight from your terminal:

```bash
npm i -g https://leanritual.app/downloads/leanritual-cli.tgz && leanritual auth login
leanritual checkin 73.2 --unit kg --steps 9000
leanritual meal --slot lunch --name "Chicken rice bowl" --kcal 520 --protein 42
leanritual today
leanritual log "Incline Barbell Bench Press" 60x6 60x6
leanritual progress --days 7
leanritual feedback "Smooth 7-day trend logging" --kind praise
```

Or run zero-install directly via `npx` without adding `leanritual` to `PATH`:

```bash
npx --yes https://leanritual.app/downloads/leanritual-cli.tgz auth login
npx --yes https://leanritual.app/downloads/leanritual-cli.tgz progress --days 7
```

---

## 中文简介

**薄肌日课（Lean Ritual）** 是一款中英双语、公式优先的轻量训练与饮食 PWA，现已**全面开放免费注册**（支持 **Google 账号**、**邮箱**或**手机号**登录），并原生接入 **Claude 远程 HTTP MCP（`/mcp`）**、**ChatGPT Actions（`/openapi.json`）** 与零依赖 **`leanritual` 命令行工具**。

- **核心永久免费（0 额度）**：1 分钟公式建档、双重渐进力量课表与自选模板、组间 `同上组` 与 `kg/lb` 无损切换、动作卡个人笔记与外部视频链接、手动与常吃饮食宏量、7 日均线体重打卡与三大图表、浏览器端本地生成 `1080×1350` 极简分享卡（默认「只显示变化趋势」不泄露具体体重）及一键导出全部记录与照片。
- **验证赠 100 次永久有效 AI 额度 + 透明按需定价**：完成邮箱验证或绑定 Google 即可领取 **100 次永久有效免费 AI 额度**（未付费账号每日防刷量限速 12 次）；按需可选 **$1.00（100 次永久额度）**、**$4.90（600 次永久额度，推荐）** 或 **$4.99/月（$39/年）无限 Pro**，购买任意永久额度包即永久解除每日 12 次限速（退款/争议回收除外），无限 Pro 订阅期内不设每日限速（仅订阅 Pro 且未购额度包到期后剩余免费额度恢复每日 12 次限速），Pro 退订后已购永久额度完整保留。
- **在 Claude / ChatGPT / 终端直接记录（$0 额外服务器 AI 额度）**：通过 OAuth 2.1（PKCE `S256`）与一键访客模式接入 `https://leanritual.app/mcp` 或 `https://leanritual.app/openapi.json`，或在终端直接运行 `npx --yes https://leanritual.app/downloads/leanritual-cli.tgz --help`。

---

## Architecture, Local Development & Deployment

- **Runtime**: Node.js 24 (`node:sqlite`), Better Auth (`auth.sqlite`), SQLite WAL (`bojin.db`), zero external CDN runtime dependencies.
- **Key Files**:
  - `server.js`: HTTP API, static & extensionless routes (`/privacy`, `/terms`, `/icon-512.png`, `/downloads/leanritual-cli.tgz`), CSP enforcement.
  - `app/index.html` + `build.js`: Single-source PWA compiled deterministically to `public/index.html`, `public/csp-hashes.json`, and `public/downloads/leanritual-cli.tgz`.
  - `lib/auth.js`, `lib/ai-credits.js`, `lib/stripe-billing.js`, `lib/oauth.js`, `lib/mcp.js`, `lib/connector-tools.js`: Auth, credits, Stripe webhooks, OAuth 2.1, and MCP/OpenAPI connector stack.
  - `exposure.manifest.json` + `DEPLOYMENT.md` + `scripts/verify_exposure_contract.py`: Fail-closed surface registry and semantic doc-drift CI gate.
  - Operations & deploy runbooks: [DEPLOYMENT.md](DEPLOYMENT.md), [部署与运维总手册](docs/DEPLOYMENT-HANDBOOK.zh-CN.md), [GITHUB-DEPLOYMENT.md](docs/GITHUB-DEPLOYMENT.md), [OPERATIONS.md](docs/OPERATIONS.md).

### Local Development

```bash
npm ci
npm run build
npm test
python3 scripts/verify_exposure_contract.py check --repo .
python3 -m unittest discover -s tests -p 'test_*.py'
```

Create a local `.env` (never commit):

```dotenv
HOST=127.0.0.1
PORT=8080
DATA_DIR=./data
AUTH_BASE_URL=http://127.0.0.1:8080
AUTH_SECRET=replace-with-a-unique-random-secret-at-least-32-characters
COOKIE_SECURE=0
TRUST_PROXY=0
MAIL_MODE=file
```

Start locally:

```bash
node --env-file=.env server.js
```

### Privacy & Terms
- Privacy Notice: [https://leanritual.app/privacy](https://leanritual.app/privacy) ([/privacy.html](https://leanritual.app/privacy.html))
- Terms of Use: [https://leanritual.app/terms](https://leanritual.app/terms) ([/terms.html](https://leanritual.app/terms.html))
- Contact: `hendrix.ai.dev@gmail.com`
