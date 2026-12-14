# Platform Status — cross-repo contract

> **Updated 2026-12-12** (measured; see "Measured 2026-12-12" below). Prior update 2026-10-08. The platform is **Tallrig** (tallrig.com — formerly Vapron; vapron.ai /
> api.vapron.ai are a legacy alias, still served from box B). Its retired names are listed in Tallrig's
> `docs/CURRENT.md` and vendored here as `config/retired-names.json`.
> The sibling URLs GateTest publishes come from
> `website/app/lib/platform-siblings.js`, which reads the platform's from
> `website/app/lib/platform-config.js` — that registry, not this page, is the source of truth.

All three products (Tallrig, Gluecron, GateTest) expose a small public endpoint:

```
GET /api/platform-status
```

Returns JSON:

```json
{
  "product": "tallrig" | "gluecron" | "gatetest",
  "version": "1.0.0",
  "commit": "e829ed3",
  "healthy": true,
  "timestamp": "2026-04-20T12:34:56Z",
  "siblings": {
    "tallrig": "https://tallrig.com/api/platform-status",
    "gluecron": "https://gluecron.com/api/platform-status",
    "gatetest": "https://gatetest.io/api/platform-status"
  }
}
```

## Why

Each admin console fetches the other two siblings so the operator can see all three platforms' state from one page. Each customer dashboard fetches its own endpoint (+ any siblings the user has entitlements for) so end users see a unified "your platform" card.

This is the first step of the three-repo platform wiring. It is intentionally small: no auth, no shared packages, no cross-repo SSO. The endpoints only publish non-sensitive product state that is safe to read from any browser session.

## Wire-up status

- **Tallrig** (`apps/api/src/routes/platform-status.ts` in Tallrig) — **live since 2026-10-08**: `GET https://tallrig.com/api/platform-status` → 200 `{product:"tallrig", version:"dev", commit:"7f3ec48", healthy:true, timestamp, siblings}` (measured 2026-10-08; it was 404 through 2026-10-07). `healthy` is Tallrig's public verdict, `overall === "ok"` on its richer `GET /api/health/status` (degraded or unknown → `false`). GateTest's `siblings` map, the admin sibling grid, `/api/health/deep`'s runtime probe and the empire smoke all point at `/api/platform-status` now; `TALLRIG_STATUS_URL` still overrides, and every reader also accepts the `overall` dialect, so an override at `/api/health/status` keeps working.
- **Gluecron** (`src/routes/platform-status.ts`) — exported Hono handler. Needs one line in `src/app.tsx`:
  ```ts
  import { platformStatus } from "./routes/platform-status";
  app.route("/api/platform-status", platformStatus);
  ```
- **GateTest** (`website/app/api/platform-status/route.ts`) — auto-picked by Next.js App Router, zero wiring.

## Measured 2026-12-12 (read-only GETs, 2026-12-11T18:17Z)

| Platform | Command | Result |
|---|---|---|
| GateTest | `curl -s https://gatetest.io/api/platform-status` | `product:"gatetest"`, `version:"1.64.1"`, `commit:"6f76847f9211824cebe29700d613934ea372c830"` (equal to `lastPullDeploy.servingCommit`), `healthy:false`, `healthReasons:["deep_queue_not_ok"]`; `siblings.gluecron` = `https://merjax.com/api/platform-status`; `estate.status:"red"` (0 of 12 platforms fresh) | <!-- retired-ok: dated measurement, compatibility key name -->
| Merjax | `curl -s https://merjax.com/api/platform-status` | `product:"gluecron"`, `version:"self-hosted"`, `commit:"bd251a548778af29b98726c39e483d37470a81a0"`, `healthy:true`; `siblings` = `{crontech: https://crontech.ai/..., gluecron: https://gluecron.com/..., gatetest: https://gatetest.io/api/platform-status}` | <!-- retired-ok: dated measurement of the retired name in Merjax output -->

Verdict for GT-F.71: Merjax now shows a real commit (it was `unknown`), and its `gatetest` sibling points at gatetest.io. It still does NOT meet the contract: `version` is the literal `self-hosted`, not a release or build version; its siblings map names the retired `crontech` product (host does not resolve) and has no `tallrig` entry; the `gluecron` entry still points at the old host name, not merjax.com. Those values are set in Merjax's own repo, not this one (platforms are kept separate), so GT-F.71 stays open. GateTest's side is current. Tallrig was not re-measured on this pass. <!-- retired-ok: dated measurement of the retired name in Merjax output -->

## One health verdict, three questions (GateTest, 2026-11-22)

GateTest answers three different questions on three different fields, and `healthy` has exactly one definition (`computePlatformHealth`, `website/app/lib/platform-health.js`), read by exactly one function (`website/app/lib/platform-health-read.ts`, which sits on the 30 s required-checks cache: no extra provider call, no live AI call).

| Question | Field | Where | Depends on a third party? |
|---|---|---|---|
| Is the process serving? | `alive` (legacy `ok`) | `/api/status`, `/api/health` | no, always true when it answers |
| Are the required variables set and real? | `ready`, and the HTTP status 200 / 503 | `/api/status` | no |
| Is the platform healthy (db, queue, AI reading, backups)? | `healthy`, `healthReasons`, `healthNotes` | `/api/platform-status` and `/api/status`, the same result | yes, by design |

Before 2026-11-22 `/api/status` reported `healthy` for "the variables are set", so it said `healthy: true` while `/api/platform-status` said `healthy: false, healthReasons: ["deep_ai_not_ok"]` and `/api/health/deep` said the AI check was down. Consumers: the deploy smoke (`scripts/deploy/deploy-on-box.sh`) judges `/api/status` by its HTTP status alone, which is `ready`, so a rejected provider key cannot fail or roll back a deploy; the served-commit check reads `/api/platform-status` `commit`. `/api/health/deep` is the per-check breakdown (db, queue, ai, mail, runtime) behind the verdict. The public `/status` page has an "AI-assisted features" row from the same reasons: "AI-assisted features are unavailable; scans without AI are unaffected." Pinned by `tests/one-health-verdict.test.js`.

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
