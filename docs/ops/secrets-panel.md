# Admin secrets panel (`/admin/secrets`)

Owner directive 2026-09-30: "we need our own infra secrets panel in admin — copy
Tallrig's setup." This is that panel, with the holes found in Tallrig's version
closed rather than copied.

## Source of truth: Tallrig (GT-F.96, Craig 2026-10-28)

Runtime secrets are edited in Tallrig's tenant secrets page
(`/dashboard/secrets` on the platform's site, the page `GET
/api/platform/self/env` serves). A box timer pulls them into
`/var/lib/gatetest/unit-env/tallrig.env`; a changed pull triggers the existing
blue/green restart. The panel's top card shows that source, in plain words:

- **Fresh** (pass mark): the last pull succeeded and the env file matches Tallrig.
- **Stale** (half-filled mark; this panel never uses an amber hue): the last
  pull failed. The box keeps the last good pull, and the card says why.
- **Not set up** (hollow, grey): no pull has ever succeeded. The card lists the
  setup steps: mint a GateTest-tenant platform key in Tallrig, add
  `TALLRIG_ENV_PULL_KEY` to the box env file, run the installer (see
  `docs/ops/tallrig-env-pull.md`). The local controls work as before.

The card reads one file, `tallrig-pull.json`, whose paths and shape are defined
once in `website/app/lib/secrets/tallrig-pull-contract.js`
(`lib/secrets/tallrig-source.js` reads it). It holds names, fingerprints and
the outcome of the last attempt, never a value, and the panel never opens
`tallrig.env`. A missing, unreadable, malformed or newer-version file reads as
"not set up" with the reason, never as fresh. A fresh or stale status whose
`tallrig.env` is gone reads as stale (`env_file_missing`).

Each row's Source column says where its live value comes from: **Tallrig**
(its fingerprint matches the status file; "waiting for the restart" until the
running process holds it), **Local override (platform.env)**, **Env file
(.env.local)**, **Process environment** or **Not set**. A name Tallrig holds
that the catalogue does not know is listed too.

While the source is fresh or stale, the local vault's Set, Reveal, Delete, Add
and Apply controls are hidden behind **Local break-glass override**: "Tallrig
is the source of truth; a local value overrides it until removed." While it is
not set up, they behave as they always did.

- **Pull now** (step-up) writes a timestamp to `.pull-request` in the unit-env
  directory (temp file, then rename); the box's path unit runs the pull. The
  answer is 202 "requested", and the panel re-reads the status file, the only
  proof a pull ran. An unwritable directory is a 503 with the reason, never a
  fake success. Pulls are limited to one every 2 minutes (`rate_limited`).
- **Apply removals** (step-up) appears when a pull stopped with
  `would_drop_keys`: it lists the names that would be removed and writes the
  request file with the exact content `allow-drop`.
- Refused names show their plain reason. `not_in_catalogue` means the name is
  not in GateTest's env catalogue: add it to `GATETEST_TALLRIG_EXTRA_NAMES` on
  the box, or remove it in Tallrig.

## What it is

- A list of every variable the site's env catalogue knows
  (`website/app/lib/env-catalogue.js` — the same lists `/api/status` answers
  from), plus any custom name you add. For each: tier, why it matters, whether
  it is set / missing / filler, where the running value comes from, whether a
  different value is shadowing the stored one, an 8-hex fingerprint, and
  whether the vendor last accepted it (alive / dead / cannot tell).
- Set, delete and reveal a value; re-apply the whole set; check one credential
  against its vendor; read the audit trail.
- Values are stored in Postgres (`platform_secrets`) encrypted with AES-256-GCM
  under a dedicated master key, and rendered to one file,
  `/var/lib/gatetest/unit-env/platform.env`, which the web unit loads last.
  A path unit sees the file change and runs the existing blue/green restart.
  The web process never restarts itself and never needs sudo.
- Tallrig is the source of truth for runtime secrets; the box also pulls them
  into `tallrig.env`, which this panel's `platform.env` overrides (break-glass).
  See `docs/ops/tallrig-env-pull.md`.

## How a value reaches the running site

1. You save it in the panel (step-up password required).
2. The web app encrypts it, stores it, and rewrites `platform.env`: temp file in
   the same directory, mode 0600, fsync, read back and compared key by key,
   rename, fsync of the directory. No backup of the previous file is kept, and an
   old `platform.env.bak` is deleted on the next apply: it was a second plaintext
   copy of every credential, and the blue/green restart already rolls back.
   `platform.env` itself stays plaintext by design (systemd reads it as an
   `EnvironmentFile=`), written mode 0600.
3. `gatetest-secrets-apply.path` sees the change and starts
   `gatetest-secrets-apply.service`, which takes pull-deploy's lock and runs
   `scripts/deploy/blue-green-restart.sh` — a new instance starts with the new
   environment, is health-checked, the proxy switches, the old one stops.

## Precedence — which value wins

- `gatetest-web@.service` loads `/opt/gatetest/website/.env.local` first and
  `platform.env` LAST. systemd reads EnvironmentFile= lines in order and a later
  assignment wins (`systemd.exec(5)`), and EnvironmentFile= overrides
  Environment=. So a stored value beats a leftover `.env.local` line.
- `next start` then fills only names NOT already in `process.env` (Next 16
  docs, "Environment Variable Load Order": `process.env` first, then the .env
  files, stopping at the first hit). Next never overrides systemd.
- When the running process still holds an EARLIER stored value (a rotation
  whose restart has not happened or failed), the row reads "Waiting for the
  restart", not shadowed: the listing reads the store's own fingerprint
  history from the audited sets (review of #6541, 2026-10-16).
- The panel flags `shadowed` when the running process has a value the store's
  history does not account for — usually an instance started by a unit
  without the `platform.env` line. It names the winner: `app-env-file` (the
  `.env.local` line, also when that line equals an earlier stored value) or
  `process-env` (anything else — shown as "a different value", never with an
  origin the server cannot know). If the audit cannot be read, a rotated row
  stays shadowed: "not running" is never downgraded to a pass.

## Install (owner, on the box, once)

Every value below is typed by you on the box. Nothing goes through a chat.

1. Master key — generated straight into the env file, never shown, never in
   shell history as a value:

   ```bash
   sudo -i
   cd /opt/gatetest/website
   printf 'GATETEST_SECRETS_MASTER_KEY=%s\n' "$(openssl rand -base64 32)" >> .env.local
   chmod 600 .env.local
   ```

   Keep an offline copy (password manager). Losing it loses every value stored
   in the panel. To see it once for that copy:
   `grep '^GATETEST_SECRETS_MASTER_KEY=' /opt/gatetest/website/.env.local`.
   It must not equal `SESSION_SECRET` or `GATETEST_ADMIN_PASSWORD`; the panel
   refuses to start the store if it does, if it is not exactly 32 bytes, or if
   it equals any value in `website/.env.example`.

2. Units and directory (after this PR is on the box — pull-deploy brings it):

   ```bash
   sudo bash /opt/gatetest/scripts/deploy/install-secrets.sh
   ```

   Creates `/var/lib/gatetest/unit-env` (owner = the web unit's `User=`, 0700),
   installs `gatetest-secrets-apply.path` + `.service` and the updated
   `gatetest-web@.service`, enables the path unit, and tells you whether the
   master key line is present (by name only).

3. The helper units now hide that directory (`InaccessiblePaths=`). Reinstall
   them so the rule is live:

   ```bash
   sudo bash /opt/gatetest/scripts/deploy/install-pull-deploy.sh
   cd /opt/gatetest && sudo cp scripts/deploy/systemd/gatetest-tick.service \
     scripts/deploy/systemd/gatetest-watches.service \
     scripts/deploy/systemd/gatetest-empire-smoke.service /etc/systemd/system/
   sudo systemctl daemon-reload
   ```

4. Restart onto the new template and the key (zero downtime):

   ```bash
   sudo bash /opt/gatetest/scripts/deploy/secrets-apply.sh
   ```

5. Open `https://gatetest.io/admin/secrets`. The header should say the store is
   ready.

## Migration — move the existing `.env.local` values into the store

```bash
cd /opt/gatetest
sudo node scripts/ops/secrets-import-env.js           # dry run: names, fingerprints, what would happen
sudo APPLY=1 node scripts/ops/secrets-import-env.js   # store them and write platform.env
```

Only catalogue names are imported; reserved names, filler values and values
already stored are skipped; a stored value that differs is kept unless you add
`OVERWRITE=1`. It prints names and fingerprints only and writes one audit row
per key. The `.env.local` lines stay — the store wins over them (above). Remove
them later by hand if you want the store to be the only copy; the reserved
names below must stay in `.env.local`.

## Reserved names (never stored in the panel)

`GATETEST_SECRETS_MASTER_KEY`, `GATETEST_SECRETS_MASTER_KEY_NEXT`,
`GATETEST_ADMIN_PASSWORD`, `ADMIN_PASSWORD`, `GATETEST_ADMIN_USERNAMES`,
`GATETEST_ADMIN_EMAILS`,
`SESSION_SECRET`, `DATABASE_URL`, the panel's own path overrides, and the
variables that change how Node runs (`NODE_OPTIONS`, `NODE_ENV`,
`NODE_TLS_REJECT_UNAUTHORIZED`, `NODE_EXTRA_CA_CERTS`, `PATH`, `HOME`, `PORT`,
`HOSTNAME`, `LD_PRELOAD`, `LD_LIBRARY_PATH`). List and reasons:
`website/app/lib/secrets/reserved.js`.

## Rotating the master key

1. Add the new key as `GATETEST_SECRETS_MASTER_KEY_NEXT` in `.env.local`
   (same `printf … "$(openssl rand -base64 32)"` form), then
   `sudo bash scripts/deploy/secrets-apply.sh`. New writes now use NEXT; old
   rows still read with the key they name.
2. `sudo node scripts/ops/secrets-rekey.js` (dry run), then
   `sudo APPLY=1 node scripts/ops/secrets-rekey.js`. Batched, re-runnable,
   never overwrites a row edited meanwhile; each row's new cipher and its audit
   row are one statement, so a failure leaves neither. Re-run until it
   reports 0 rows to move.
3. In `.env.local`, replace the `GATETEST_SECRETS_MASTER_KEY` value with the
   NEXT value and delete the NEXT line. Restart with `secrets-apply.sh`.
   Rows keep working: each row names its key by a one-way id, not by slot.

## Step-up

Set, delete, reveal and apply need a `gt_admin_fresh` cookie minted only by
`POST /api/admin/step-up` after the admin password is typed again (15 minutes,
HttpOnly, SameSite=Strict, path `/api/admin`). It is signed with a derivation
of the password that differs from the admin cookie and the internal
`X-Admin-Token`, so no machine-held token can mint it. Five attempts per 15
minutes per IP, counted in Postgres.

## API

All under `/api/admin/`, admin-only, same-origin checked when mutating,
`cache-control: no-store`, audited. Error bodies are `{ "error": "<code>" }`.

| Call | Step-up | Answer |
|---|---|---|
| `GET secrets` | no | `{ storeReady, storeError?, keyVersion, unitEnvPath, applyState, items[] }` |
| `PUT secrets/[name]` `{value}` | yes | `{ ok, fingerprint, apply, warnings? }` |
| `DELETE secrets/[name]` | yes | `{ ok, removed, apply }` |
| `POST secrets/[name]/reveal` | yes | `{ value }` |
| `POST secrets/[name]/verify` | no | `{ liveness, checkedAt }` |
| `POST secrets/apply` `{allowRemoving?}` | yes | `{ applied, reason?, path, count, dropped? }` |
| `GET secrets/audit?limit=50` | no | `{ entries[], chain }` |
| `GET secrets` also carries | no | `source` (state, reason, pulledAt, lastAttemptAt, tenant, counts, keys[name, fingerprint], wouldDrop[], refused[], unreadable[], editUrl) and `origin` on every item |
| `POST secrets/pull` `{allowDrop?}` | yes | 202 `{ ok, requested, requestedAt }` / 503 `{ error: "pull_not_requested", reason }` |
| `POST step-up` `{password}` | — | `{ ok, freshUntil }` / 401 `bad_password` / 429 `throttled` |

## What the panel's messages mean

Every reason the panel can give for a store that is not ready has a plain-words
entry in `website/app/lib/secrets/reasons.js` (the Tallrig pull's reason codes
are there too). The status card names the actual cause and links here.

### The master key is not set

`GATETEST_SECRETS_MASTER_KEY` is missing from the box env file. Add it (see
Install), then restart the service.

### The master key is not a usable key

It is not 64 hex characters or base64 of 32 bytes, is the wrong length, or is
one repeated byte. Generate a new one with `openssl rand -base64 32`.

### The master key is shared or an example

It equals the session secret, the admin password or a value from the example
env file. Generate a dedicated one.

### The rotation key (NEXT) is wrong

`GATETEST_SECRETS_MASTER_KEY_NEXT` has one of the problems above. A
half-configured rotation stops writes: fix or remove it, then restart.

### The key that encrypted a value is not loaded

A stored row was encrypted with a key this server does not have. Put the
earlier key back as the master key (or the rotation key), then restart.

### A stored value cannot be decrypted

The key does not match the stored data, or a row was changed. Restore the key
the values were saved with. Nothing is shown in the meantime.

### The database is not configured

`DATABASE_URL` is not set in the box env file. Set it and restart.

### The database did not answer

The database is down or `DATABASE_URL` is wrong. The text after the code says
what it reported.

### The audit trail could not be written

No audit row, no change: the change was refused or rolled back. If the message
says it could not be undone, check the named secret and the audit log.

### Anything else

The server gave a code the panel has no words for yet. The code is shown as is;
check the service log.

## What is deliberately not done

- No KMS or HSM. The master key sits in `.env.local` on the same box; root on
  the box reads everything, exactly as today.
- The web unit still runs as root, so directory ownership alone cannot keep
  other root processes out. Helper units hide the directory with
  `InaccessiblePaths=`; the real fix is the non-root migration in
  `docs/deploy/PULL-DEPLOY.md`.
- A value may not contain a line break. Paste a PEM with its newlines written
  as `\n` (the GitHub App key loader accepts that form).
- Liveness is probed for Stripe, Resend, the GitHub App and the AI provider
  key only; everything else answers "cannot tell". The list never calls a
  vendor — only `verify` and the proof-on-save after a PUT do. A verify result
  is saved only for names stored in the panel. Proof-on-save also writes a
  `proof` audit row (`ok`, `failed` or `not_checked`; never the value).
- The audit chain proves the trail was not edited row by row; someone with
  write access to the whole table could rebuild the whole chain. There is no
  external anchor.
- The fingerprint is the first 8 hex of an unsalted SHA-256 — fine for
  high-entropy credentials, not a secret for low-entropy values.
- `.env.local` lines are never removed automatically.

## Parity with Tallrig's infra secrets panel (Craig 2026-10-31)

Decision: the platforms stay fully separate. This panel is a copy of the
*design and behaviour* of Tallrig's infra secrets panel, implemented entirely
inside GateTest; nothing calls Tallrig at run time. Tallrig has no value
history; GateTest adds one (listed below) because the brief asked for it.

| Behaviour | Tallrig | GateTest |
|---|---|---|
| Name-bound envelope | `packages/platform-secrets/src/envelope.ts` psv2, AAD = name | `lib/secrets/crypto.js` v2, AAD = `gatetest-secret:v2:<key_version>:<NAME>` (name AND key version); v1 rows still read, chosen by the row's version, never retried |
| Rotation and rekey | `platform-secrets-reencrypt.ts` | `scripts/ops/secrets-rekey.js` (moves v1 rows to v2 too) and `scripts/ops/secrets-history-rekey.js` for kept versions |
| Value history, restore | none | `platform_secret_history` (additive table, last 10 versions), `store.history/restore`, `GET/POST /api/admin/secrets/[name]/history`; a change that cannot keep the old value is refused |
| Step-up proof | password, TOTP or recovery code, or a sign-in within 15 minutes | `lib/secrets/step-up-flow.js`: admin password, `GATETEST_ADMIN_TOTP_SECRET` code, `GATETEST_ADMIN_RECOVERY_CODES` (hashed, single use), or an `admin_sessions` row under 15 minutes old |
| Limits | 5 failures and 10 reveals per 10 minutes, counted in the audit log | `lib/secrets/reveal-guard.js`, counted in Postgres `admin_step_up_attempts` (no process memory) |
| 24 h lockout and alarm | 3 capped windows in 24 h blocks step-up 24 h, critical alert once | same rule; alert over `lib/mail-transport.js` to the admin allowlist (else support), outcome audited as `lockout_alert` |
| Audit fails closed | reveal refused when the grant row cannot persist | reveal, set, delete and restore take effect only with their audit row; an unwritable counter refuses |
| Per-row audit | audit_logs rows per key | `GET /api/admin/secrets/audit?name=`, the Audit button on each row |

Enrolling a second factor (owner, on the box): put a base32 seed in
`GATETEST_ADMIN_TOTP_SECRET` and scan it into an authenticator app. Recovery
codes: generate codes, store `totp.recoveryHash(code)` of each, comma-separated,
in `GATETEST_ADMIN_RECOVERY_CODES`; the codes themselves are never stored. Not
set means the password (or a fresh sign-in) is the only proof, and the dialog
says so by failing the code path.

Rolling back to a build older than this one is not safe: it cannot read v2
rows. Roll forward, or run the rekey sweep after pinning the old build is gone.
