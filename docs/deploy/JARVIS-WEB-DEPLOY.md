# GateTest website deploy — gatetest.io on box 161

> **Dated record, 2026-07.** Box 161 was destroyed (Craig 2026-11-02); `gatetest-1` serves and the web unit binds loopback `127.0.0.1:3000` behind Caddy (`infra/systemd/gatetest-web.service`, `infra/caddy/Caddyfile`). The `10.0.1.1` bind, the Traefik route and the templated unit described below no longer exist; read this file as history, not as current state.

Deployed by Jarvis session 50, 2026-07-08. Companion to `JARVIS-MCP-DEPLOY.md` (mcp.gatetest.io).
Implements the two-box-estate-model (Craig, 2026-07-08): box 161 hosts and serves the web pages;
Tallrig (named Vapron until 2026-09-14) provides backend services (email/SMS/storage/AI) over HTTPS only,
from its own box B (64.177.13.38, measured 2026-10-07). The old Vapron box 158 is retired (Craig, 2026-10-07).
Never SSH between boxes. DNS follows hosting: `gatetest.io` A → <box-ip> (box 161) today. (The "never → a Tallrig box" rule this line carried is superseded by `docs/plans/ADR-001-production-architecture.md` stage 1a: gatetest.io moves to GateTest's OWN Tallrig-managed host, distinct from box B, at the stage-1a cutover.)

## Topology

```
Cloudflare DNS (gatetest.io, www → A <box-ip>, DNS-only)
  → coolify-proxy (Traefik v3.6 container, owns :80/:443 on this box)
      file-provider route: /data/coolify/proxy/dynamic/gatetest-web.yaml
  → http://10.0.1.1:3000  (2026-07 only: host gateway IP on the `coolify` docker network; now loopback 127.0.0.1:3000)
  → gatetest-web.service  (systemd, Next.js 16, /opt/gatetest/website)
```

- **Front-door decision (deliberate, per onboarding brief):** written doctrine mentioned a
  bun-gateway owning 80/443, but Traefik (`coolify-proxy`) is what actually listens and already
  serves merjax.com and mcp.gatetest.io. Traefik serves gatetest.io. Revisit only as part of a
  planned front-door migration (Tallrig/other) — swing the route, don't run two owners of :80/:443.
- **Bind address (2026-07 only; now `127.0.0.1:3000`, see the note at the top):** the app binds `10.0.1.1:3000` only (`-H 10.0.1.1`). Literal 127.0.0.1-only is
  impossible here — Traefik runs in a container and cannot reach host loopback. 10.0.1.1 is not
  publicly routable and UFW default-denies anyway (verified: `curl <box-ip>:3000` fails).
- **Firewall:** `ufw allow from 10.0.1.0/24 to any port 3000 proto tcp` (comment
  `gatetest-web: traefik->host service`) — same pattern as the MCP rule for :8787. Without it,
  Traefik → host times out and the site 504s.
- **TLS:** Traefik ACME (`certResolver: letsencrypt`, HTTP-01), cert in
  `/data/coolify/proxy/acme.json`, SANs `gatetest.io` + `www.gatetest.io`. Auto-renews.

## Pieces

| Piece | Path |
|---|---|
| App checkout | `/opt/gatetest/website` (use `/opt/gatetest`, not the stale `/root/gatetest` registry path) |
| Env (chmod 600) | `/opt/gatetest/website/.env.local` — Next.js loads it itself at runtime |
| systemd unit | `/etc/systemd/system/gatetest-web.service` (enabled; `Restart=always`) |
| Traefik route | `/data/coolify/proxy/dynamic/gatetest-web.yaml` (hot-reloaded; append-only, never edit co-tenant files) |
| Build log | build of 2026-07-06 (commit 3d48fc2) reused; rebuild with `cd /opt/gatetest/website && npm run build` |

## Deploy / update procedure

```
cd /opt/gatetest && git pull
cd website && npm ci && npm run build     # NEXT_PUBLIC_* vars bake in at build time
systemctl restart gatetest-web
curl -s -o /dev/null -w '%{http_code}' https://gatetest.io/   # expect 200
```

## Tallrig backend wiring (strict — old providers being cancelled)

- `TALLRIG_BASE_URL=https://api.tallrig.com/api/platform` (set in `.env.local`; the pre-rename `VAPRON_BASE_URL` name is still read as an alias, and new values use the Tallrig URL (api.vapron.ai is a legacy alias, still served from box B) — see `docs/ops/tallrig-cutover.md`).
- `TALLRIG_API_KEY` / `TALLRIG_API_TOKEN` (aliases `VAPRON_*`): the issued vpk_ key was never saved on this box.
  **Craig: Tallrig dashboard → Connected Apps → gatetest → Rotate key**, then set BOTH vars to the
  new value (the website's client, `app/lib/vapron-dispatch.js`, sends the token (`TALLRIG_API_TOKEN`, or `VAPRON_API_TOKEN`) as
  Bearer) and `systemctl restart gatetest-web`.
- `TALLRIG_DISPATCH_SECRET` (alias `VAPRON_DISPATCH_SECRET`): HMAC shared secret for dispatch signatures + inbound
  `/api/web/scan/runtime-callback` verification — obtain from the Tallrig side.
- Do NOT add SendGrid, Twilio, S3/AWS, OpenAI-direct, or Vercel/Render/Cloudflare SDKs/env vars.

## Still pending (site serves without them; features degrade gracefully)

`DATABASE_URL` (Neon), `SESSION_SECRET`, OAuth client ids/secrets (GitHub/GitLab/Google),
`ANTHROPIC_API_KEY`, `STRIPE_*`, `CRON_SECRET`, `RESEND_*`, Sentry DSNs — copy real values from
the old Vercel project env into `.env.local`, then restart. Full reference: `.env.example`.
Note: Vercel cron jobs (`/api/watches/tick`, `/api/scan/worker/tick`) no longer fire after leaving
Vercel — schedule replacements (systemd timers or Tallrig) when those features are needed.

## Verify (Rule 2 artifacts, all green 2026-07-08)

```
https://gatetest.io/        → 200, LE cert (issuer C=US O=Let's Encrypt)
https://www.gatetest.io/    → 200
http://gatetest.io/         → 301 → https
curl <box-ip>:3000     → unreachable (bind + ufw)
co-tenants: https://gluecron.com 200 · mcp.gatetest.io app answering (404 on /, 405 on GET /mcp — normal for POST-only MCP endpoint)
systemctl is-active gatetest-web → active, survives restart
```

## Incident — 2026-07-16: box sat 8 days behind main, redeployed

`/opt/gatetest` had drifted to commit `b6a9f85` (2026-07-08) while `origin/main` moved on ~110
commits — nobody had run the deploy procedure above since the initial 2026-07-08 setup. Symptom:
`gatetest.io/` served a cached "Page Not Found" page (200 status, `s-maxage=31536000` — a stale
Next.js response cached for a year), `/api/status`, `/api/mcp`, `/icon.png` all 404.

Also found: the live DNS zone had a **second** `A gatetest.io → 149.28.119.158` record (and one <!-- retired-ok: dated 2026-07-16 incident -->
for `www`) alongside the correct `<box-ip>` one — direct violation of this doc's own "DNS
follows hosting... never → 158" rule above. Port 443 on 158 isn't listening at all (it's a
backend-only box per the two-box model), so any client whose DNS resolver picked that IP in the
round-robin would just hang. **Craig still needs to remove those two 158 A records** — not done
as part of this fix (DNS changes are his call).

Two local-only commits existed on the box (`3d48fc2`, `b6a9f85`, both Craig-authored 2026-07-06,
never pushed) — preserved on branch `jarvis-box-local-20260706-preserve` (pushed to origin) before
resetting the box to `origin/main`, so nothing was lost. Redeployed per the procedure above;
`gatetest-web` and `gatetest-mcp` both restarted clean, all previously-404ing paths verified 200.

**Takeaway for future sessions:** there is no automated deploy-on-push for this box. A push to
`main` does **not** reach production by itself — someone (or some future CI hook) has to run the
update procedure above. Consider this the next real gap to close if pushes should auto-deploy.
