# ADR-009: GateTest's own box and own Postgres (the alecrae-1 pattern)

**Status:** ACCEPTED by Craig, 2026-11-02. Design and the repo-side stage 1 ship in this PR; every order, secret and DNS change in "Craig's hands" below is his.
**Supersedes in part:** ADR-001 stage 1a's "Tallrig-managed host" wording and stage 3's "data host", for GateTest's first production box only (the stateless-plane, sandbox and second-host stages of ADR-001 stand). Records decisions D-B and D-G.

**Decision (Craig, 2026-11-02):**
> "box 161 will be destroyed we need to create own very small database the same as we did for alecrae"

1. GateTest runs on **one box of its own, `gatetest-1`** (Vultr, Ubuntu 24.04, smallest class that passes the sizing check below; Craig picks the class). It is not the ops box, not the estate database box, and shares nothing with Gluecron, Tallrig or AlecRae.
2. The database is **PostgreSQL 16 on that box, loopback only**, off Neon. The app, the worker and the database share a machine; the box is single-product (the estate rule for stateful boxes).
3. **Caddy is the one front door** on that box. The deployment doctrine's "never add a second proxy" rule is rewritten in this PR (see "Rules rewritten"), because the rule's purpose, one proxy owned by the platform and no second listener, is exactly what a single-product box with Caddy gives.
4. The box is built from git by `scripts/new-box/bootstrap.sh`, the same way AlecRae's `alecrae-1` was: a fresh Ubuntu 24.04 becomes a production host with one reviewed, re-runnable script and no hand-made state.

## 1. What is true today (measured 2026-11-02)

| Fact | Evidence |
|---|---|
| The app, the worker, both tick timers and pull-deploy run on box 161, a shared host Craig will destroy | `CLAUDE.md` deployment doctrine; `docs/deploy/PULL-DEPLOY.md`; Craig 2026-11-02 |
| The database is Neon over an HTTP driver | `website/app/lib/db.ts`; `package.json` `@neondatabase/serverless` (the driver swap is another PR: GT-4.4) |
| The vault master key and the bootstrap env exist only in `/opt/gatetest/website/.env.local` on 161 | `docs/ops/secrets-panel.md`; ADR-007 |
| The web unit binds an interior address of 161, the ticks default to it, and the front door is the estate's Traefik, switched by `switch-proxy.sh` | `scripts/deploy/systemd/gatetest-web@.service`, `scripts/deploy/tick.sh`, `scripts/deploy/switch-proxy.sh` |
| Nothing in the app speaks to Redis: no client dependency in either `package.json`; the queue and locks are Postgres (`scan_queue`, `FOR UPDATE SKIP LOCKED`) | `grep -i redis package.json website/package.json` (no match); `website/app/lib/scan-queue-store.js` |
| `reserved.js` names the bootstrap set (master key, `DATABASE_URL`, admin credentials, `SESSION_SECRET`); `CRON_SECRET` is not reserved but `tick.sh` reads it from `.env.local`, so it lives in the file too | `website/app/lib/secrets/reserved.js`; `scripts/deploy/tick.sh` |
| Engines floor is Node 20.9.0; the deploy refuses a lower Node (exit 17) | `website/package.json`; `scripts/deploy/deploy-on-box.sh` |
| The reference box already exists and works: AlecRae's `scripts/new-box/{bootstrap,env-preflight,db-fingerprint}.sh`, `scripts/alecrae-db-backup.sh`, `infra/` | read-only reference, 2026-11-02 |

## 2. Target state

One host, `gatetest-1`:

| Part | Choice |
|---|---|
| OS, access | Ubuntu 24.04, SSH keys only, `ufw` allows 22/80/443 only |
| Front door | Caddy from its official apt repo, automatic certificates; the only public listener; `infra/caddy/Caddyfile` |
| App | `infra/systemd/gatetest-web.service`: `npm run start -p 3000 -H 127.0.0.1`; env files in the existing order, vault `platform.env` last |
| Runtime | Node pinned in `bootstrap.sh` (sha256 pinned and checked against the published `SHASUMS256.txt`), at or above the engines floor; a test pins the relation |
| Database | PostgreSQL 16, `listen_addresses = 127.0.0.1`, role and database `gatetest`, password generated on the box straight into `DATABASE_URL` in `.env.local` (mode 600), never printed |
| Redis | **Not installed.** Nothing uses it (measured above). Adding one later is a new decision, not a default |
| Deploys | Unchanged: `gatetest-pull-deploy.timer` pulls Gluecron main once "CI — merge gate" is green. On this box a drop-in sets `PULL_DEPLOY_INPLACE=1`, restarting the single `gatetest-web` unit; Caddy retries the upstream for 20 seconds, which covers the restart. Blue/green with a proxy switch is not needed for one product on one box and `switch-proxy.sh` edits a Traefik this box does not run |
| Ticks | Unchanged timers; drop-ins point `GATETEST_TICK_BASE` at loopback |
| Backups | `gatetest-db-backup.timer` nightly 03:45 UTC: the LIVE database's table fingerprint and `pg_dump -Fc` taken from one exported REPEATABLE READ snapshot (so concurrent writes cannot cause a mismatch), sha256 sidecar, `pg_restore --list`, a scratch restore that must raise no `pg_restore` error and must equal the live fingerprint (otherwise `LAST_ERROR`, status `failed`), retention 14 dumps, then an optional off-box copy (below). `gatetest-db-verify.timer` weekly: sha256 re-check, restore, compare with the live fingerprint recorded at dump time |
| Health | The scripts write `LAST_OK`, `LAST_VERIFY_OK`, `OFFBOX_STATE`, `LAST_ERROR` in `/var/backups/gatetest`; `/api/platform-status` returns `backups: {status, reason, verify, offbox, lastOkAt, lastVerifyOkAt}`. `status` is `ok` only when the local dump is fresh **and** the off-box copy is ok; a fresh local dump with no working off-box copy is `degraded` (`reason` `offbox_not_configured` or `offbox_failed`); `stale` (no dump for 36 h), `failed` and `not_checked` (no files) outrank it. Never `ok` from absence |

**Off-box copy.** The dump is encrypted on the box to a public key whose private half lives on neither box, pushed over SSH, and its stored bytes are sha256-checked on the far side. It needs `OFFBOX_HOST`, `OFFBOX_GPG_RECIPIENT` and a key in `/etc/gatetest/backup.env`. Until Craig names a destination, health says `offbox: not_checked` and top-level `status: degraded`, plainly.

**Off-box target is Craig's choice, and it must not be another platform's box** (ADR-007 separation; AlecRae's tailnet push to a shared box is not copied). Options: a Vultr Object Storage bucket, or a second tiny box of GateTest's own. The script today pushes over SSH (`OFFBOX_HOST`), which fits the second-box option; a bucket needs an S3 leg (a client tool, so a new dependency, Boss Rule 2) added once he chooses. Tracked as `adr-009-offbox-target`. A box that holds the only copy of the database is an accepted risk for the hours between stage 3 and the first off-box copy, and Neon stays untouched (and fully intact) through the cutover as the other copy.

**Sizing check (Craig picks the class).** Measure before ordering: `pg_database_size` and the largest `scan_queue.result_json` on Neon, peak concurrent scans, and the build's memory (`next build` needs roughly 2 GB). The smallest class with 2 vCPU, 4 GB RAM and 80 GB disk is the expected fit; 2 GB RAM needs swap for the build. This ADR names no price.

## 3. Staged execution

Rule for every stage: proven before the next starts; nothing old is retired before a week of the new serving (ADR-001).

| Stage | Who | What | Retires |
|---|---|---|---|
| 0 | this PR | ADR, `bootstrap.sh`, `env-preflight.sh`, `db-fingerprint.sh`, backup and drill units, health field, tests, rule rewrites | the "second proxy" and interior-address claims in `CLAUDE.md` |
| 1 | **Craig** | Order `gatetest-1` (Vultr, Ubuntu 24.04, class of his choice); add his SSH public key at order time; give the session the hostname (not the address) | — |
| 2 | **Craig** (keyboard to box) | SSH in; run `SITE_HOST=<hostname> ACME_EMAIL=<address> bash scripts/new-box/bootstrap.sh` from a checkout (the script asks for the read-only Gluecron deploy token on the terminal); then type into `/opt/gatetest/website/.env.local` the names `env-preflight.sh` lists as missing: the **same** `GATETEST_SECRETS_MASTER_KEY` as today (a new key cannot read the migrated vault), `CRON_SECRET`, `SESSION_SECRET`, `GATETEST_ADMIN_PASSWORD`, the admin allowlist. Preflight must print `ready`. No value goes through chat | — |
| 3 | session, Craig's go on each cutover step | Data migration (another builder's `scripts/migrate/`): load Neon into the local database, compare `db-fingerprint.sh` output on both sides (identical = every row survived), first manual `gatetest-db-backup.service` run, the drill, then start `gatetest-web` and the tick timers; verify through the box's own loopback and a hosts-file override of the real hostname before any DNS change. The pull-deploy timer starts last | Neon as the live database (kept untouched as the rollback) |
| 4 | **Craig** | Flip DNS for the site hostname (and `www`) to the new box; start Caddy (`systemctl restart caddy`) right after, so certificates are requested only once DNS points there. At the flip, 161's worker tick and pull-deploy timer are stopped (no second deployment on the shared queue) | — |
| 5 | **Craig** | After a week of `gatetest-1` serving with green health, `backups.status` `ok` (which requires a working off-box copy) and one drill ok: retire 161's GateTest units and destroy 161. Remove the Neon project last, after a final dump is stored off-box | box 161, Neon, the interior-address units |

## 4. Rollback

- **Before stage 4 (DNS):** nothing public changed; stop. 161 and Neon are still the live pair.
- **After stage 4, within the week:** point DNS back at 161 (the old host still has the old code, the old env and Neon). Rows written on `gatetest-1` since the flip exist only there: export them with the same fingerprint tooling before reverting, or accept losing the window. This is why 161 is not destroyed for a week.
- **Database only:** set `DATABASE_URL` in `.env.local` back to Neon and restart `gatetest-web`; `env-preflight.sh` reports the non-loopback database as a note, not a failure, so this documented rollback does not trip it. Same caveat about rows written locally.

## 5. Rules rewritten in this PR

`CLAUDE.md` deployment doctrine, because the system as decided outgrew its words ("Rules serve the outcome"):

- **Reverse proxy:** "never add a second proxy" becomes "one front door per host, owned by the platform: Caddy on `gatetest-1`; the estate's gateway or Traefik on a shared host. Never two proxies on one host".
- **Runtime bind:** loopback on `gatetest-1` (was: an interior address of the shared box, kept only while 161 serves).
- **Data:** local Postgres on the product's own box, no Redis unless the code uses it. The "never Neon/Upstash/…" line stays for hosted services and is joined by "the database box is the app's own box".
- **Cutover status** items 1, 3 and 4 record the target and what is Craig's.

## 6. Alternatives rejected

- **Rebuild 161 clean as the ops box that keeps GateTest** (the estate plan's section 3a, the other half of D-B). 161 is shared with other products; Craig's decision is that it will be destroyed. A GateTest outage or compromise would still cross products.
- **The estate database box.** A shared stateful box breaks the "stateful boxes are single-product" rule; one outage there would take every product; Craig chose a database "the same as we did for alecrae".
- **Managed Postgres (Neon stays, or RDS-class).** Rejected by the deployment doctrine (zero hosted services) and by cost and coupling: the dependency is the reason for the move.
- **Separate database host from the app host.** Correct at ADR-001 stage 3 scale (replica, point-in-time recovery). For one small product, a second box doubles the surface for no isolation the first box lacks; it remains the next stage when load or enterprise posture requires it.
- **Keep Traefik/the estate gateway as the front door.** Neither exists on a new single-product box; adding Caddy is smaller than importing either, and its config is one reviewed file.
- **Redis "just in case".** An unused listener with a password to manage is attack surface with no function.
- **Blue/green on one box.** Needs a proxy switch against a proxy that is not there; the in-place restart plus a retrying front door costs seconds of retry, not an outage. Atomic artifact promotion is ADR-001 stage 4.

## 7. Open items, stated plainly

- The driver swap (`website/app/lib/db.ts`, GT-4.4) and the Neon-to-local data migration are other builders' PRs; this PR does not touch them. Stage 3 waits on both.
- `CRON_SECRET` is not in `reserved.js`, so a vault write of that name could shadow the file value for the app while `tick.sh` still reads the file. Closing it (reserve the name) is a one-line follow-up in the vault's own files.
- Node's `SHASUMS256.txt` is fetched from the same host as the tarball, so the check proves integrity against the pinned digest (which is committed and reviewed), not authenticity against the Node release keys. A `SHASUMS256.txt.asc` check needs the release signing keys' fingerprints pinned in this repo and verified out of band; not done here, and the pinned digest is the trust anchor. Follow-up once the keys are verified.
- The Vultr class, the off-box destination and the gpg public key are Craig's; until named, health says `not_checked` for the off-box copy.
- The legal sub-processor list (`website/app/legal/_facts.js`) names Neon; it changes in the same commit as stage 5, not before (Sync Rule: it is true until then).
- Nothing in this ADR was run on a real box. `bootstrap.sh` is tested for syntax, required steps and the no-address, no-printed-secret properties; its first real run is Craig's stage 2.
