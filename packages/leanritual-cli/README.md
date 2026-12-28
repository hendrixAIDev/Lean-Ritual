# `leanritual` CLI

Zero-dependency command-line client and local `stdio` MCP bridge for **[Lean Ritual](https://leanritual.app)**.

## Quick Start

Run directly with Node.js 20+ (no install required):

```bash
npx --yes https://leanritual.app/downloads/leanritual-cli.tgz --help
```

Or install globally:

```bash
npm install -g https://leanritual.app/downloads/leanritual-cli.tgz
leanritual auth login
leanritual checkin 73.2 --unit kg --steps 9000
leanritual meal --slot breakfast --name "Oats & Whey" --kcal 480 --protein 42
leanritual today
leanritual log "Incline Barbell Bench Press" 60x6 60x6
leanritual progress --days 7
leanritual feedback "Love the 7-day trend chart" --kind praise
```

## Remote MCP

For Claude Web (`claude.ai`) and MCP clients that support Streamable HTTP, connect directly to:

- `https://leanritual.app/mcp` (OAuth 2.1 DCR + PKCE `S256`, 1-tap guest start)
- `https://leanritual.app/openapi.json` (OpenAPI 3.1 for ChatGPT Actions)
