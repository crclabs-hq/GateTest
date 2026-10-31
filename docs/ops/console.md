# Console (Mission Control)

Operator notes for the owner console. Design: `docs/plans/ADR-008-mission-control.md`.
Sections are appended by the change that adds them.

## Mission Control UI

Stage 0 shell and design system. Code: `website/app/admin/(console)/`.

**Flag.** `GATETEST_CONSOLE` (server-side env). Unset or anything but `1`: `/admin` is the
legacy admin, and the console routes answer 404. `1`: `/admin` is the console Overview for a
signed-in admin (a signed-out visitor still gets the legacy login), and the legacy panel is
also at `/admin/legacy`. Turning it off is the rollback.

**Shell.** Left nav (Overview, Fleet, Modules, Triad, Tenants, Security, Secrets), a fixed
status bar, Cmd/Ctrl+K palette, `g o|f|m|t|n|s` and `?`. It renders fixed over the viewport
because `admin/layout.tsx` still wraps every `/admin` route in the legacy sidebar. Fleet,
Modules, Triad, Tenants and Security pages ship in later stages; until then their routes 404.
`/admin/system` is the design-system specimen page (not in the nav, acts on nothing).

**Honest states.** Every tile is `LIVE`, `FLAGGED`, `NOT CHECKED` or `EMPTY`, shown as a shape
plus a word. The Overview is all `NOT CHECKED` until the Stage 1 read models exist. The
status bar shows `NOT CHECKED` for deploy SHA, health, queue depth and last tick until
`/api/control/stream` sends them (`status` events with `deploySha`, `health`, `queueDepth`,
`lastTickAt`). The stream client reconnects with exponential backoff (1s to 30s, jittered)
and resumes with `?lastEventId=`.

**Contract assumptions** (change the constant, not the call sites, if the control API differs):
`GET /api/control/actions` returns `{ actions: [{ id, label, role, stepUp, href? }] }`
(`_ui/commands.ts`); step-up verify is `POST /api/control/stepup/verify` with
`{ method: "totp", code }` (`_ui/StepUpPrompt.tsx`). Session auth uses the legacy admin check
until `GET /api/control/session` exists (`ConsoleRoot.tsx`).

**Tokens.** `_ui/tokens.css` (`--mc-*`), dark first, light by `prefers-color-scheme` or
`data-theme="light"`. No warm hue (admin hue law). Contrast is pinned by
`tests/console-ui-tokens.test.js`; logic by `tests/console-ui-logic.test.js`.

**E2E.** `website/e2e/console-flag.spec.ts` (run once per flag state, each skips the other) and
`console-shell.spec.ts` (flag on). Run with `E2E_SERVER=start GATETEST_CONSOLE=1 npx playwright test ... --project=system`
against a build made with the fixture env. The specs need an admin session, which needs the
database's `admin_sessions` table; the fixture database does not provide one.
