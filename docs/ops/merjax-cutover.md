# Merjax cutover — the box-side env rename (optional, Craig only)

The git host Gluecron was renamed **Merjax** (merjax.com; Craig, 2026-11-10:
"full sweep gluecron.com rename to merjax.com"). It is the same host: merjax.com
serves the same git and API, and gluecron.com still answers. The code side lives
in one place per copy, `src/core/git-host-config.js` and
`website/app/lib/git-host-config.js` (byte-identical shared block, drift-checked
by `tests/git-host-config.test.js`): the default origin is `https://merjax.com`,
repo URLs on `merjax.com` and `gluecron.com` are both accepted, and every host
variable is read `MERJAX_<NAME>` first, then the legacy `GLUECRON_<NAME>`. An empty
`MERJAX_<NAME>` counts as unset, the same rule the host's own code uses.

**Nothing on the box has to change.** A `.env.local` or vault that still says
`GLUECRON_*` is read exactly as before. The rename below is optional tidying: one
restart.

## What does not change with the name

Stored and host-dictated values stay as they are: the DB host value `'gluecron'`,
the payload `source: "gluecron"`, the `siblings.gluecron` key in
`/api/platform-status`, the headers the host sends (`X-Gluecron-*` is read;
`X-Merjax-*` arrives beside it), the routes `/api/auth/gluecron` and
`/connect/gluecron`, the notify topic, file names, and scan-history hashes (a
`merjax.com` score lookup maps onto the stored `gluecron.com` host).

## Variables (new name, old alias still works)

| New | Old alias |
|---|---|
| `MERJAX_API_TOKEN` | `GLUECRON_API_TOKEN` |
| `MERJAX_BASE_URL` | `GLUECRON_BASE_URL` |
| `MERJAX_API_URL` | `GLUECRON_API_URL` |
| `MERJAX_TOKEN` | `GLUECRON_TOKEN` (scripts) |
| `MERJAX_EMITTER_SECRET` | `GLUECRON_EMITTER_SECRET` (push ingress; the 503 names the new variable) |
| `MERJAX_CALLBACK_URL`, `MERJAX_CALLBACK_SECRET`, `MERJAX_URL` | `GLUECRON_CALLBACK_URL`, `GLUECRON_CALLBACK_SECRET`, `GLUECRON_URL` |
| `MERJAX_OAUTH_CLIENT_ID`, `MERJAX_OAUTH_CLIENT_SECRET`, `MERJAX_OAUTH_BASE_URL` | the `GLUECRON_OAUTH_*` names |
| `MERJAX_STATUS_URL` | `GLUECRON_STATUS_URL` |

`/api/status` and the secrets panel treat a variable as set when either name is
set (`ALIASES` in `website/app/lib/env-catalogue.js`).

## Steps (when Craig wants the box to say Merjax)

1. In `/admin/secrets` (or `.env.local` for the bootstrap set), add each variable
   under its new name with the same value; values are typed on the box, never
   through chat. Do not delete the old name until the checks pass.
2. `systemctl restart gatetest-web` (one restart).
3. Checks:
   - `curl -s https://gatetest.io/api/platform-status` shows `commit` equal to
     Gluecron main, and `siblings.gluecron` pointing at `https://merjax.com/api/platform-status`.
   - `/admin/health` "git-host" check is ok (reachable, authenticated as the token's user).
   - `/api/status` lists none of the `MERJAX_*` names as missing.
   - A push from the host to `POST /api/events/push` answers 202, not 503.
   - The "Sign in with Gluecron" button is still on `/login` and completes
     (the OAuth app's redirect URI is unchanged: `/api/auth/gluecron/callback`).
4. Remove the old `GLUECRON_*` names once the checks are green.

Nothing here touches DNS, Stripe or the host's own configuration.
