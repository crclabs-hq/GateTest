# Mission Control (console) operations

Design: `docs/plans/ADR-008-mission-control.md`. This file collects the operator-facing facts per stage; sections are added by the stage that ships them.

Operator notes for the owner console. Design: `docs/plans/ADR-008-mission-control.md`.
Sections are appended by the change that adds them.

## Step-up

Code: `website/app/lib/control/stepup/`, routes `website/app/api/control/stepup/`, tables `control_passkeys`, `control_totp`, `control_recovery_codes`, `control_stepup_challenges`, `control_stepup_grants`, `control_stepup_attempts`, `control_stepup_lockouts` (migrations `0020` to `0025`).

- **What it is.** Every action marked `stepUp` needs a grant. A grant is minted only after a passkey assertion, a TOTP code or a recovery code verifies; it is single use, bound to `(session, action, sha256(input))`, and lives 5 minutes. The action consumes it with `consumeStepUpGrant(sessionId, action, inputSha256)`, one atomic `UPDATE ... WHERE used_at IS NULL AND expires_at > now() RETURNING`.
- **Passkeys.** `@simplewebauthn/server` 14.0.3 and `@simplewebauthn/browser` 14.0.0, pinned exactly. The relying party id and origin come from `siteUrl()` (so `NEXT_PUBLIC_BASE_URL` decides them). A signature counter that does not advance is refused as a cloned authenticator. Challenges live in Postgres for 5 minutes and are single use.
- **TOTP.** RFC 6238, SHA1, 6 digits, 30 s, +-1 step. The secret is encrypted with the secrets-vault key (`GATETEST_SECRETS_MASTER_KEY`); without it enrolment and verification are refused. A used step cannot be replayed. The first good code confirms enrolment and returns 10 recovery codes once; they are stored hashed and each works once.
- **Lockout.** 5 failures in 15 minutes for a `(login, ip)` locks that pair for 24 hours (the next attempt is refused with 429). If Postgres is unreachable every step-up route refuses (503); nothing falls open.
- **Adding a factor** once one exists needs a `stepup.enroll` grant, so a stolen session cannot enrol its own authenticator.
- **Unlocking a lockout** (owner, by hand): `DELETE FROM control_stepup_lockouts WHERE login = '<login>'`.
- **Wiring status.** The routes use `lib/control/stepup/authz-contract.ts`, a fail-closed shim (503) until the core authz module merges; then swap the one import in `stepup/http.ts` to `../authz` and delete the shim.

## Mission Control UI

Stage 0 shell and design system. Code: `website/app/admin/(console)/`.

**Flag.** `GATETEST_CONSOLE` (server-side env). Unset or anything but `1`: `/admin` is the
legacy admin, and the console routes answer 404. `1`: `/admin` is the console Overview for a
signed-in admin (a signed-out visitor still gets the legacy login), and the legacy panel is
also at `/admin/legacy`. Turning it off is the rollback.

**Shell.** Left nav, a fixed status bar, Cmd/Ctrl+K palette, `g o` and `?`. The console draws
its own shell on its own routes: with the flag on, `admin/layout.tsx` passes
`consoleOwnsRoutes` to `AdminShell`, which then leaves its sidebar off the paths in
`_ui/lib/routes.js` (flag off passes `false`, so the legacy output is unchanged). A pillar whose
page is not built (Fleet and Modules Stage 2, Triad and Tenants Stage 3, Security Stage 1) is
shown disabled with its stage in the nav and the palette, and has no shortcut; the one
definition is `GO_SEQUENCES` in `_ui/lib/shortcuts.js`, and a test fails if an enabled pillar
has no page. `/admin/system` is the design-system specimen page (not in the nav, acts on
nothing).

**Honest states.** Every tile is `LIVE`, `FLAGGED`, `NOT CHECKED` or `EMPTY`, shown as a shape
plus a word. The Overview is all `NOT CHECKED` until the Stage 1 read models exist. The status
bar shows Deploy, Health, Queue and Last tick as `NOT CHECKED (no event carries it yet)`: the
outbox holds `action.*` events only. It does show the last event received and the stream phase.

**Contracts consumed** (real, from PR 7691 `console/s0-core` and PR 7683 `console/s0-stepup`):
- Stream `GET /api/control/stream`: frames `id: N / event: <kind> / data: ControlEvent`
  (`lib/control/contracts.ts`), plus `event: not_checked` with `{reason}`; closes at 55 s. The
  client (`useControlStream`) is a fetch reader, not `EventSource`, because events are named
  `action.<name>` and `EventSource` can only hear names given in advance. It reconnects with
  jittered exponential backoff (1 s to 30 s) and sends `Last-Event-ID`.
- Step-up (`_ui/stepup-client.ts`), every call bound to `{ action, inputSha256 }`:
  `passkey/auth/options` then `passkey/auth/verify` `{ response }` (via `@simplewebauthn/browser`
  14.0.0 `startAuthentication`), `totp/verify` `{ code }`, `recovery/verify` `{ code }`. A 404 from
  passkey options means none is enrolled and the prompt moves to the authenticator code. This PR
  carries the same `package.json` and lockfile lines as 7683 and must merge after it.
- There is no `GET /api/control/actions` yet, so the palette is navigation only
  ("actions arrive with Stage 1") and never calls it.
- Session auth still uses the legacy admin check (`ConsoleRoot.tsx`); `GET /api/control/session`
  exists in 7691 and can replace it.

**Tokens.** `_ui/tokens.css` (`--mc-*`), dark first, light by `prefers-color-scheme` or
`data-theme="light"`. No warm hue (admin hue law). Contrast is pinned by
`tests/console-ui-tokens.test.js`; logic by `tests/console-ui-logic.test.js`.

**E2E.** `website/e2e/console-flag.spec.ts` (run once per flag state; the other state's cases are
not registered) and `console-shell.spec.ts` (flag on). Run with
`E2E_SERVER=start GATETEST_CONSOLE=1 npx playwright test ... --project=system` against a build made
with the fixture env. The specs need an admin session, which needs the database's `admin_sessions`
table; the fixture database does not provide one.
