# @gatetest/mcp-server

**GateTest MCP server** for coding agents: scan the code, look at the live page, read production errors, verify the fix.

- **See the live page** — `capture_screenshot` returns an image of the rendered page: nav, layout, CTAs, font sizes. Works with `localhost`.
- **Read production errors** — `get_production_errors` pulls file:line from Sentry/Datadog/Rollbar. `run_live_checks` reports JS errors, CSP violations, API timeouts on any live URL.
- **Verify the fix** — `verify_fix` re-runs the gate on exactly the files you edited and returns a pass/fail result.
- **Root Cause** — `resolve_stack_trace` turns a minified bundle location into the original file:line via source maps. `blame_regression` finds which git commit introduced a specific line — read-only, never checks out or mutates the working tree.

31 tools. 125-module engine. Stdio transport — no account, no webhook, no infra.

## Install in 1 command

```bash
claude mcp add gatetest -- npx -y @gatetest/mcp-server
```

Or add to your Claude Code `settings.json` manually:

```json
{
  "mcpServers": {
    "gatetest": {
      "command": "npx",
      "args": ["-y", "@gatetest/mcp-server"]
    }
  }
}
```

Works with Claude Code, Cursor, Windsurf, Continue, Cline, and any MCP-compatible agent.

## Tools

### Core engine (local filesystem, no network, no API key)

| Tool | When to use |
|------|-------------|
| `scan_local` | Before opening a PR — 125 modules across security, reliability, code quality |
| `run_module` | One specific module (e.g. `secrets`, `tlsSecurity`, `importCycle`) |
| `list_modules` | See all 125 modules with descriptions |
| `check_health` | Verify the engine loaded + get the full agent workflow cheat-sheet |
| `audit_log` | Past scan history for a project path |
| `compare_repos` | Finding patterns across scan history |

### AI fix tools (needs `ANTHROPIC_API_KEY`)

| Tool | When to use |
|------|-------------|
| `fix_issue` | After `scan_local` identifies a specific error — AI writes the fix in place |
| `compose_pr` | Render a PR body for a batch of fixes |
| `explain_finding` | Forensic-tier AI diagnosis: explanation, root cause, recommendation |

### Hosted API (scans via gatetest.io, no local filesystem access needed)

| Tool | When to use |
|------|-------------|
| `scan_url` | Scan any live public URL — security headers, TLS, runtime errors, and more |
| `scan_repo` | Scan any public GitHub repo — quick-tier preview |
| `get_badge` | Embeddable quality badge for a README |
| `get_report` | Full result of the last scan this session |

### See the live page

| Tool | When to use |
|------|-------------|
| `capture_screenshot` | After every UI change — returns a JPEG/PNG image of the rendered page |
| `get_visual_diff` | After a visual regression scan — baseline vs current vs diff composite |

### Read production errors

| Tool | When to use |
|------|-------------|
| `run_live_checks` | After deploying locally — JS errors, console warnings, API health on any URL |
| `get_production_errors` | **Call first** — top Sentry/Datadog/Rollbar errors with file:line |

### Verify the fix

| Tool | When to use |
|------|-------------|
| `verify_fix` | After every code edit — hard ✅ FIX VERIFIED or ❌ NOT VERIFIED |

### 🔬 ROOT CAUSE — know exactly what broke and why

| Tool | When to use |
|------|-------------|
| `resolve_stack_trace` | Paste a minified/bundled Error.stack — get back the original TS/JSX file:line via source maps |
| `blame_regression` | Find which git commit introduced a specific file:line (or rank candidates across several hits) — read-only |

Both are also CLI subcommands (`gatetest trace`, `gatetest blame`) backed by
the exact same engine — use them by hand or let your agent call them mid-fix-loop.

## Agent workflow

```
# Production incident
get_production_errors → scan_local → fix_issue → verify_fix → capture_screenshot

# Before a PR
scan_local → fix_issue → verify_fix

# After a UI change
capture_screenshot (before) → edit → capture_screenshot (after)

# Local dev check
run_live_checks { url: "http://localhost:3000" }
```

## Example prompts

Once installed, ask your agent:

- *"What are the top errors real users are hitting right now?"* → `get_production_errors`
- *"Show me what the pricing page looks like on mobile"* → `capture_screenshot { url: "...", width: 390 }`
- *"Did my auth.ts change actually fix the issue?"* → `verify_fix { path: "...", files: ["src/auth.ts"] }`
- *"Run a full GateTest scan on /path/to/my/project"* → `scan_local`
- *"Check what's failing on localhost:3000 right now"* → `run_live_checks { url: "http://localhost:3000" }`
- *"Fix this finding: rejectUnauthorized is set to false in auth.js"* → `fix_issue`

## Environment variables

| Variable | Required | Purpose |
|----------|----------|---------|
| `ANTHROPIC_API_KEY` | Optional | Enables `fix_issue` and `explain_finding` |
| `SENTRY_AUTH_TOKEN` | Optional | `get_production_errors` — Sentry source |
| `SENTRY_ORG` | With Sentry token | Your Sentry org slug |
| `SENTRY_PROJECT` | With Sentry token | Your Sentry project slug |
| `DATADOG_API_KEY` | Optional | `get_production_errors` — Datadog source |
| `DATADOG_APP_KEY` | With Datadog API key | Datadog Logs API access |
| `ROLLBAR_READ_TOKEN` | Optional | `get_production_errors` — Rollbar source |

`get_production_errors` returns setup instructions when no credentials are configured — no error, just a 30-second guide.

## What the 125 modules cover

- **Security** — secrets, TLS bypass, SSRF, cookie config, web headers, SQL injection vectors, hardcoded URLs
- **Reliability** — race conditions, resource leaks, retry hygiene, N+1 queries, async iteration bugs
- **Code quality** — import cycles, dead code, money float bugs, datetime bugs, feature flag hygiene
- **Infrastructure** — Terraform/IaC, Kubernetes, Dockerfile, CI security, shell scripts
- **AI safety** — prompt injection, bundled API keys, deprecated models, AI guardrails
- **Visual & runtime** — visual regression, interactive element liveness, API health, console errors, cross-browser
- **And more** — ReDoS, homoglyphs, cron expressions, OpenAPI drift, log PII, TLS security...

## Links

- [gatetest.io](https://gatetest.io) — web scan, pricing, playground
- [Support](https://gatetest.io/support) — bug reports and questions
