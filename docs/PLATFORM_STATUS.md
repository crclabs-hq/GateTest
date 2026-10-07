# Platform Status — cross-repo contract

> **Updated 2026-10-07.** The platform is **Tallrig** (tallrig.com — formerly Crontech, then Vapron;
> crontech.ai is retired (Craig, 2026-10-07); vapron.ai / api.vapron.ai are a legacy alias, still served from box B).
> The sibling URLs GateTest publishes come from
> `website/app/lib/platform-siblings.js`, which reads the platform's from
> `website/app/lib/platform-config.js` — that registry, not this page, is the source of truth.

Gluecron and GateTest each expose a small public endpoint:

```
GET /api/platform-status
```

Returns JSON:

```json
{
  "product": "gluecron" | "gatetest",
  "version": "1.0.0",
  "commit": "e829ed3",
  "healthy": true,
  "timestamp": "2026-04-20T12:34:56Z",
  "siblings": {
    "tallrig": "https://tallrig.com/api/health/status",
    "gluecron": "https://gluecron.com/api/platform-status",
    "gatetest": "https://gatetest.io/api/platform-status"
  }
}
```

## Why

Each admin console fetches the other two siblings so the operator can see all three platforms' state from one page. Each customer dashboard fetches its own endpoint (+ any siblings the user has entitlements for) so end users see a unified "your platform" card.

This is the first step of the three-repo platform wiring. It is intentionally small: no auth, no shared packages, no cross-repo SSO. The endpoints only publish non-sensitive product state that is safe to read from any browser session.

## Wire-up status

- **Tallrig** — does **not** serve `/api/platform-status` (404, re-measured on tallrig.com 2026-10-07) and never has. Its inter-platform contract is the public, unauthenticated `GET /api/health/status` (200, carries `overall` + a `checks` list), so GateTest's `siblings` map points there (`TALLRIG_STATUS_URL` overrides).
- **Gluecron** (`src/routes/platform-status.ts`) — exported Hono handler. Needs one line in `src/app.tsx`:
  ```ts
  import { platformStatus } from "./routes/platform-status";
  app.route("/api/platform-status", platformStatus);
  ```
- **GateTest** (`website/app/api/platform-status/route.ts`) — auto-picked by Next.js App Router, zero wiring.

## Environment variables

Each deploy should set:

- `APP_VERSION` — semver tag (default `"dev"`)
- `GIT_COMMIT` — short SHA (default `"unknown"`)

## CORS

The endpoint sends `Access-Control-Allow-Origin: *` because product status is public — no secrets, no user data, no PII. Safe to poll from any admin browser session or status page.

## Next steps (follow-up PRs)

1. Admin UI widget — add a 3-card grid to each product's existing `/admin` page that fetches all three siblings and renders health + commit + last-seen.
2. Customer onboarding card — show on each product's customer dashboard: "Your status on each product" (bootstrapped from the sibling endpoints, gated by entitlements once SSO lands).
3. Shared identity (SSO) — dedicated follow-up session. Will add an `entitlements` table and require CLAUDE.md PIN per doctrine.
