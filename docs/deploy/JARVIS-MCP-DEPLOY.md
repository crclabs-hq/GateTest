# Jarvis Deploy Brief — GateTest Remote MCP endpoint

> **Superseded (decision D-AA, 2026-12-05):** The shipped production hosted MCP
> endpoint is `POST https://gatetest.io/api/mcp` (`website/app/api/mcp/route.ts`,
> served with the main GateTest site). A separate `mcp.gatetest.io` subdomain and
> standalone box deploy are deferred; `packages/mcp-remote/` remains an optional
> self-hosted wrapper only (see `packages/mcp-remote/README.md`). The original
> 2026-07 deploy brief is retained below for historical reference.

> ⚠️ **Update 2026-07-16:** this doc's original 2026-07-07 note below said the
> plan was superseded by an in-repo Vercel route and that this box didn't need
> the deployment. That's out of date — `gatetest-mcp.service` **is** live on
> this box (confirmed via `systemctl status`, 2026-07-16 incident investigation)
> and `mcp.gatetest.io` → <box-ip> is an active, in-use DNS record, not a
> leftover. Treat the steps below as the real, current deploy path for this
> service, not a fallback. See `JARVIS-WEB-DEPLOY.md` for the companion website
> deploy and the two-box topology (this box = frontend/MCP, Tallrig box 158 (named Vapron until 2026-09-14) =
> backend services only).
>
> Original 2026-07-07 note, kept for history: "Superseded — Craig chose to host
> the endpoint in-repo on Vercel (`website/app/api/mcp/route.ts`, live at
> `https://gatetest.io/api/mcp`)... you do NOT need to deploy this on the Jarvis
> box." Reality diverged from that plan at some point before 2026-07-16; both
> `gatetest.io/api/mcp` (Vercel-style route, now served via the Jarvis box per
> the current hosting model) and `mcp.gatetest.io` (this dedicated service)
> exist today — worth Craig's call on whether to keep both or consolidate.

**From:** GateTest engineering session (Claude Code, 2026-07-07, Craig-authorized)
**To:** Jarvis (<box-ip>) — only if a dedicated box is chosen
**Task:** Deploy the GateTest hosted MCP endpoint on this box, behind `mcp.gatetest.io`.

## Context

GateTest is shipping a hosted MCP endpoint so claude.ai web/mobile users can use
GateTest tools with zero install. DNS is already live: `mcp.gatetest.io` → A record
→ `<box-ip>` (this box), DNS-only/grey-cloud. The code is in the GateTest repo
at `packages/mcp-remote/` — a Bun + Hono service, no Playwright, no heavy deps
(single dependency: hono). It is deliberately co-located on this box so Jarvis can
control GateTest directly.

## Constraints

1. Do NOT modify any existing Jarvis services, ports, or Caddy sites — append only.
2. The service binds `127.0.0.1:8787`. If 8787 is taken on this box, pick a free
   port and use it consistently in both the systemd unit (`Environment=PORT=...`)
   and the Caddy reverse_proxy line.
3. No secrets required. The service holds no keys — it proxies gatetest.io APIs
   and validates customer keys against gatetest.io/api/mcp/validate.
4. Telemetry writes to `/var/log/gatetest/mcp-telemetry.jsonl` (the service
   creates the directory itself; ensure the service user can write there).

## Steps

```bash
# 1. Get the code
git clone https://github.com/crclabs-hq/gatetest.git /opt/gatetest
cd /opt/gatetest/packages/mcp-remote
bun install   # install bun first if absent: curl -fsSL https://bun.sh/install | bash

# 2. Smoke-test it runs
PORT=8787 bun run src/index.ts &
sleep 2
curl -s http://127.0.0.1:8787/healthz          # expect {"ok":true,...}
curl -s -X POST http://127.0.0.1:8787/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'   # expect 8 tools
kill %1

# 3. systemd unit
cat >/etc/systemd/system/gatetest-mcp.service <<'EOF'
[Unit]
Description=GateTest remote MCP endpoint (mcp.gatetest.io)
After=network.target

[Service]
WorkingDirectory=/opt/gatetest/packages/mcp-remote
ExecStart=/root/.bun/bin/bun run src/index.ts
Restart=always
RestartSec=3
Environment=PORT=8787

[Install]
WantedBy=multi-user.target
EOF
# (adjust ExecStart to the actual bun path: `which bun`)
systemctl daemon-reload && systemctl enable --now gatetest-mcp

# 4. Caddy site (append to the existing Caddyfile — do not overwrite)
# mcp.gatetest.io {
#     reverse_proxy 127.0.0.1:8787
# }
# then: systemctl reload caddy
# If this box uses nginx instead of Caddy, use an equivalent server block +
# certbot for the mcp.gatetest.io cert.
```

## Verify (all four must pass)

```bash
curl -s https://mcp.gatetest.io/healthz
# → {"ok":true,"server":"gatetest-remote-mcp"}

curl -s -X POST https://mcp.gatetest.io/mcp -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}'
# → serverInfo.name "gatetest"

curl -s -X POST https://mcp.gatetest.io/mcp -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
# → 8 tools

curl -s -X POST https://mcp.gatetest.io/mcp -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"scan_url","arguments":{"url":"https://gatetest.io"}}}'
# → a real scan result with a health score (takes ~10-30s)
```

## Report back

Confirm to Craig: service status (`systemctl status gatetest-mcp`), the four verify
results, and which port/proxy path was used if anything deviated from the default.

## Updating later

```bash
cd /opt/gatetest && git pull && systemctl restart gatetest-mcp
```
