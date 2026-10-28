# Tallrig env pull (GT-F.95)

Craig 2026-10-28: "use the tallrig design … push through the box from the
admin panel." Tallrig already stores GateTest's secrets (its own status says
"25 secrets stored in Tallrig, nothing delivered"). This is the delivery: the
box pulls them, nothing is pushed in.

## What it is

- **Values are edited in Tallrig's admin panel**, on its tenant secrets page
  (`/dashboard/secrets`), not here. Tallrig is the source of truth for runtime
  secrets.
- `gatetest-env-pull.timer` runs `scripts/deploy/tallrig-env-pull.js` every 5
  minutes (and once at boot, before the first web start). It calls Tallrig with
  the box's dedicated pull key: `GET /api/platform/whoami`, then
  `GET /api/platform/self/env`.
- It writes `/var/lib/gatetest/unit-env/tallrig.env` **only when the entries
  changed**. `gatetest-secrets-apply.path` sees that file change and runs the
  existing blue/green restart. No change, no write, no restart.
- After every real attempt it writes `/var/lib/gatetest/unit-env/tallrig-pull.json`
  (state, reason, tenant, names and 8-hex fingerprints, never a value). The
  admin page `/admin/secrets` reads it. The panel's "Pull now" touches
  `.pull-request`; `gatetest-env-pull.path` runs the pull.
- Load order in `gatetest-web@.service`: `.env.local`, then `tallrig.env`, then
  `platform.env`. A later file wins. `platform.env` (the local panel) is the
  break-glass override and stays last, so **any name present in `platform.env`
  silently overrides Tallrig**. The installer lists those names.

### What the script enforces

- **A dedicated key.** The pull reads `TALLRIG_ENV_PULL_KEY` (aliases
  `VAPRON_` / `CRONTECH_`). It never falls back to `TALLRIG_API_KEY`, which is
  the mail transport's bearer and may be a different key.
- **Tenant guard, pinned from box config.** A Tallrig key resolves to its
  owner's OLDEST tenant, which could be another product. whoami must report
  `tenant.slug` equal to `GATETEST_TALLRIG_TENANT` (default `gatetest`), set in
  `.env.local`; the expected value never comes from Tallrig. On a mismatch, or
  when whoami names no tenant, it pulls and writes nothing.
- **Allow-list of names.** `/self/env` returns the tenant's secrets PLUS the
  owner's account-level rows, which every tenant of that owner receives. Only
  names in GateTest's env catalogue (`website/app/lib/env-catalogue.js`) or in
  `GATETEST_TALLRIG_EXTRA_NAMES` (comma-separated, set in `.env.local`) are
  accepted. Everything else is listed in the status as `not_in_catalogue`.
- Names must also match `^[A-Z][A-Z0-9_]{1,63}$`, not be reserved
  (`website/app/lib/secrets/reserved.js`) and not be a bootstrap name: every
  alias of `TALLRIG_ENV_PULL_KEY`, `TALLRIG_API_KEY`, `TALLRIG_API_URL`, plus
  `NEXT_PUBLIC_PLATFORM_API_URL`, `GATETEST_TALLRIG_TENANT`,
  `GATETEST_TALLRIG_EXTRA_NAMES`, `GATETEST_UNIT_ENV_DIR` and `CRON_SECRET`. A
  refused entry is listed in the status and skipped; it never aborts the pull.
- **A bad value never removes a live secret.** If a catalogued name's value in
  Tallrig becomes invalid (`value_invalid_chars`, `value_too_long`,
  `value_empty`, `value_not_string`), the box keeps that name's last good value
  and lists the name in `refused` with its reason, exactly as it does for an
  `unreadable` name. A name that was never on the box and arrives invalid is
  just not written. Name-level refusals (`invalid_name`, `reserved_name`,
  `bootstrap_name`, `not_in_catalogue`) are unchanged: a name no longer allowed
  leaves the box. Fix the value in Tallrig; the next pull picks it up.
- TLS verification is on, the key only goes to https (or loopback in tests),
  redirects are refused, each request has a 10 s timeout.
- **A failed request is never treated as empty.** A network error, an HTTP
  error or an unreadable body keeps the last good file. An empty map keeps it
  too (`empty_response`).
- **`ok:true` with a valid map is authoritative.** A name absent from it (and
  not in `unreadable`) is removed, so a secret deleted in Tallrig leaves the box.
  A key Tallrig could not decrypt (`unreadable`) is withheld by Tallrig; the box
  keeps its last good value for that name and lists it.
- **Would-drop guard.** If a pull would remove ALL current keys, or more than
  half of them, nothing is written: state `stale`, reason `would_drop_keys`, the
  names in the status field `wouldDrop`. The panel's confirm button writes the
  content `allow-drop` into `.pull-request`; the next pull applies the drop and
  removes that file, so one confirmation authorises one pull and expires after
  ten minutes.

### The pull budget

Tallrig raises a CRITICAL alert above **20 pulls per 10 minutes for one key**.
This build stays at about **8 per 10 minutes at most**: the timer 2, "Pull now"
at most 5 (one real pull per 2 minutes; a closer request returns
`rate_limited` and fetches nothing), the boot pull 1. Blue/green starts of the
web unit also run the pull, and they share the same 2-minute limit. Do not add
another timer or a loop on this key.

## Craig's one-time steps

1. **In Tallrig, mint a platform key for the GATETEST tenant** under
   "Connected apps". Mind the tenant guard: a key resolves to its owner's oldest
   tenant, so a key minted under an account whose oldest tenant is another
   product will be refused with `tenant_mismatch` (the guard working; mint it
   from the GateTest tenant).
2. **Put it in `/opt/gatetest/website/.env.local` as `TALLRIG_ENV_PULL_KEY`**,
   without echoing it (bash; the leading newline protects a file with no final
   newline; the last line enforces the mode):

   ```bash
   read -rs K && printf '\nTALLRIG_ENV_PULL_KEY=%s\n' "$K" | sudo tee -a /opt/gatetest/website/.env.local >/dev/null; unset K; sudo chmod 600 /opt/gatetest/website/.env.local
   ```

   Optional, same file (box config: reserved in the panel and never delivered by Tallrig): `GATETEST_TALLRIG_TENANT=<slug>` if the tenant's slug is
   not `gatetest`; `GATETEST_TALLRIG_EXTRA_NAMES=NAME_ONE,NAME_TWO` for secrets
   that are not in the env catalogue.
3. Pull-deploy this change, then, on the box, **preview first**:

   ```bash
   sudo bash /opt/gatetest/scripts/deploy/install-env-pull.sh
   ```

   This changes nothing: it refuses if the key is absent, runs the script's
   `--dry-run` (whoami, fetch, validate, merge, drop guard) and prints **names
   only**: what it would write, what it would remove, what it would refuse and
   why, and which names it would write that already exist in
   `/opt/gatetest/website/.env.local` with a DIFFERENT value (compared by
   fingerprint). Tallrig's value wins over `.env.local` for those names, so
   read that line: if Tallrig holds a stale key, fix it in Tallrig before you
   go on. It also lists anything already in `platform.env` (those names
   override Tallrig too), then stops with "re-run with CONFIRM=1 to enable".
   It installs no unit and creates no file, so a preview is safe to repeat.

   Then enable it:

   ```bash
   sudo CONFIRM=1 bash /opt/gatetest/scripts/deploy/install-env-pull.sh
   ```

   This installs the units, enables the timer and path unit and runs one pull
   (the same two-step as `scripts/ops/secrets-import-env.js` with `APPLY=1`).
   Both forms are idempotent and root-only. Run `install-secrets.sh` first on a
   box that has never had the local panel.

   You can run the preview any time on a live box: `sudo GATETEST_APP_ENV_FILE=/opt/gatetest/website/.env.local node /opt/gatetest/scripts/deploy/tallrig-env-pull.js --dry-run`.
   It writes no env file, no status file and does not consume a pending
   confirmation; it honours the 2-minute limit against real pulls (a closer
   run fetches nothing) and records nothing, so it never shortens the next
   real pull.
4. **Check `/admin/secrets`**: state `fresh`, the tenant `gatetest`, the key
   names with fingerprints. On the box: `node /opt/gatetest/scripts/deploy/tallrig-env-pull.js --status`.

Before trusting the first pull, two things to know:

- **`CRON_SECRET` stays in `.env.local` by design.** The tick units
  (`tick.sh`) read it straight from `.env.local`, never from `tallrig.env`.
  If Tallrig's copy reached the web app, the app would check the bearer against
  Tallrig's value while the ticks sent `.env.local`'s, and every tick would
  answer 401. So `CRON_SECRET` is a bootstrap name: if Tallrig holds one, the
  pull refuses it (`bootstrap_name`) and lists it in the status, and the value
  in `.env.local` is the only one the box uses. Rotate it by editing
  `.env.local` and restarting; it is not rotated through Tallrig. (If the tick
  ever reads `tallrig.env` too, it may leave the bootstrap list;
  `tests/tallrig-env-pull.test.js` pins the pair.)
- A value may not contain a line break (CR, LF and NUL are refused: a raw
  newline would end the assignment in the env file). For a PEM private key
  (`GATETEST_PRIVATE_KEY`, the GitHub App key), store it in Tallrig on one line
  with the line breaks written as the two characters backslash and `n`. The
  app's key loader (`website/app/lib/github-app.ts`) turns those escapes back
  into newlines, and the env file's quoting preserves them exactly.

## States and reason codes

| State | Meaning |
|---|---|
| `fresh` | the last attempt succeeded and `tallrig.env` matches Tallrig |
| `stale` | the last attempt failed, or was partial or held back; `tallrig.env` holds the last good pull |
| `never` | no pull has ever succeeded on this box: not checked |

| Reason | Fix |
|---|---|
| `tenant_mismatch` | the key belongs to another tenant. Mint a key for the GateTest tenant, or set `GATETEST_TALLRIG_TENANT` if its slug really differs. Nothing was written. |
| `tenant_unverifiable` | whoami returned no tenant slug (older Tallrig, or an unexpected body). Nothing was written. Ask Tallrig. |
| `http_401` / `http_403` | the key is wrong, revoked, or its tenant is suspended. Mint a new one (steps 1 and 2). |
| `http_429` | Tallrig rate-limited the box; the next timer run retries. |
| `http_5xx` | Tallrig is failing; the site keeps running on the last good file. |
| `http_4xx` | an unexpected client error; check the key and `TALLRIG_API_URL`. |
| `network` / `timeout` | the box cannot reach Tallrig (DNS, firewall, TLS). TLS is never disabled. |
| `bad_json` | Tallrig answered something that is not the documented shape. |
| `empty_response` | Tallrig returned no secrets. The file is kept; check the tenant has secrets stored. |
| `would_drop_keys` | the pull would remove all or over half of the current keys (named in `wouldDrop`). If that is intended, confirm in the panel (writes `allow-drop`); if not, check what changed in Tallrig. |
| `unreadable_keys` | Tallrig could not decrypt some keys (named in the status); their old values are kept. Re-save them in Tallrig. |
| `no_pull_key` / `bad_api_url` | `.env.local` has no `TALLRIG_ENV_PULL_KEY`, or the API URL is not https. |
| `env_file_unreadable` / `write_failed` | permissions on `/var/lib/gatetest/unit-env` (must be 0700, owned by the web unit's user). |
| `pull_overdue` | shown by the panel (not written by the pull): the last attempt is older than 15 minutes, so the timer or the unit is not running. `systemctl status gatetest-env-pull.timer`, then `journalctl -u gatetest-env-pull.service -n 20`. |
| `rate_limited` | a second pull inside 2 minutes; returned to the caller, nothing recorded. |

Refused entries (`reserved_name`, `bootstrap_name`, `not_in_catalogue`,
`invalid_name`, `value_invalid_chars`, `value_too_long`, `value_empty`,
`value_not_string`) are listed in the status and do not change the state. A
`value_*` refusal keeps the name's last good value on the box (see "What the
script enforces"); the other four mean the name is not delivered at all.

## Rollback

```bash
sudo systemctl disable --now gatetest-env-pull.timer gatetest-env-pull.path
sudo systemctl mask gatetest-env-pull.service   # web starts also Want it: mask stops those pulls
sudo rm -f /var/lib/gatetest/unit-env/tallrig.env /var/lib/gatetest/unit-env/tallrig-pull.json
sudo bash /opt/gatetest/scripts/deploy/secrets-apply.sh   # restart onto the new environment
```

The site then runs on `.env.local` and `platform.env` exactly as before.
Re-running `install-env-pull.sh` with `CONFIRM=1` unmasks the service first.
