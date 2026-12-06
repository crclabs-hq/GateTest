# ADR-009: GateTest's own box and own Postgres (the alecrae-1 pattern)

**Status:** ACCEPTED by Craig, 2026-11-02. Design and the repo-side stage 1 ship in this PR; every order, secret and DNS change in "Craig's hands" below is his.
**Supersedes in part:** ADR-001 stage 1a's "Tallrig-managed host" wording and stage 3's "data host", for GateTest's first production box only (the stateless-plane, sandbox and second-host stages of ADR-001 stand). Records decisions D-B and D-G.

**Decision (Craig, 2026-11-02):**
> "box 161 will be destroyed we need to create own very small database the same as we did for alecrae"

1. GateTest runs on **one box of its own, `gatetest-1`** (Vultr, Ubuntu 24.04, smallest class that passes the sizing check below; Craig picks the class). It is not the ops box, not the estate database box, and shares nothing with Gluecron, Tallrig or AlecRae.
2. The database is **PostgreSQL 17 on that box, loopback only**, off Neon. The app, the worker and the database share a machine; the box is single-product (the estate rule for stateful boxes).
3. **Caddy is the one front door** on that box. The deployment doctrine's "never add a second proxy" rule is rewritten in this PR (see "Rules rewritten"), because the rule's purpose, one proxy owned by the platform and no second listener, is exactly what a single-product box with Caddy gives.
4. The box is built from git by `scripts/new-box/bootstrap.sh`, the same way AlecRae's `alecrae-1` was: a fresh Ubuntu 24.04 becomes a production host with one reviewed, re-runnable script and no hand-made state.
5. **GateTest is also a Tallrig tenant** (Craig, later on 2026-11-02, through the Tallrig session; Tallrig records it in its ESTATE_PLAN §3c). It gets its own Tallrig org and keys. It registers DNS, mail routing and monitoring through Tallrig's **public tenant APIs only**. Those keys live in GateTest's own vault like any other secret (ADR-007: Tallrig holds no GateTest secret, and GateTest reads none of Tallrig's). "Shares nothing" in item 1 means no shared host, database or secret store; it does not rule out being a customer of Tallrig's public API. Order of work: the box first, then an end-to-end check before any A record moves, then the tenant pieces. A nameserver move to Tallrig is a separate step and is Craig's call.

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
| Database | PostgreSQL 17, `listen_addresses = 127.0.0.1`, role and database `gatetest`, password generated on the box straight into `DATABASE_URL` in `.env.local` (mode 600), never printed |
| Redis | **Not installed.** Nothing uses it (measured above). Adding one later is a new decision, not a default |
| Deploys | Unchanged: `gatetest-pull-deploy.timer` pulls Gluecron main once "CI — merge gate" is green. On this box a drop-in sets `PULL_DEPLOY_INPLACE=1`, restarting the single `gatetest-web` unit; Caddy retries the upstream for 20 seconds, which covers the restart. Blue/green with a proxy switch is not needed for one product on one box and `switch-proxy.sh` edits a Traefik this box does not run |
| Ticks | Unchanged timers; drop-ins point `GATETEST_TICK_BASE` at loopback |
| Backups | `gatetest-db-backup.timer` nightly 03:45 UTC: the LIVE database's table fingerprint and `pg_dump -Fc` taken from one exported REPEATABLE READ snapshot (so concurrent writes cannot cause a mismatch), sha256 sidecar, `pg_restore --list`, a scratch restore that must raise no `pg_restore` error and must equal the live fingerprint (otherwise `LAST_ERROR`, status `failed`), retention 14 dumps, then an optional off-box copy (below). `gatetest-db-verify.timer` weekly: sha256 re-check, restore, compare with the live fingerprint recorded at dump time |
| Health | The scripts write `LAST_OK`, `LAST_VERIFY_OK`, `OFFBOX_STATE`, `LAST_ERROR` in `/var/backups/gatetest`; `/api/platform-status` returns `backups: {status, reason, verify, offbox, lastOkAt, lastVerifyOkAt}`. `status` is `ok` only when the local dump is fresh **and** the off-box copy is ok; a fresh local dump with no working off-box copy is `degraded` (`reason` `offbox_not_configured` or `offbox_failed`); `stale` (no dump for 36 h), `failed` and `not_checked` (no files) outrank it. A `failed` status carries `reason` `backup_failed:<category>` where the category is the first token of `LAST_ERROR` from a closed set (`snapshot`, `fingerprint`, `dump`, `restore_list`, `restore_check`, `verify`, `config`), else `backup_failed:unknown`; the free text never leaves the box. Never `ok` from absence |

**Off-box copy.** The dump is encrypted on the box to a public key whose private half lives on neither box, pushed over SSH, and its stored bytes are sha256-checked on the far side. It needs `OFFBOX_HOST`, `OFFBOX_GPG_RECIPIENT` and a key in `/etc/gatetest/backup.env`. Until Craig names a destination, health says `offbox: not_checked` and top-level `status: degraded`, plainly.

**Off-box target (decided 2026-11-03, Craig): `gatetest-backup-1`, a second small box of GateTest's own** (Vultr New York), built by `bootstrap.sh --role backup` (section 8). It must not be another platform's box (ADR-007 separation; AlecRae's tailnet push to a shared box is not copied). The push is `put`/`sha256` over a forced-command key to `OFFBOX_HOST`; a bucket would need an S3 leg (a client tool, so a new dependency, Boss Rule 2) and is not chosen. Tracked as `adr-009-offbox-target`. A box that holds the only copy of the database is an accepted risk for the hours between stage 3 and the first off-box copy, and Neon stays untouched (and fully intact) through the cutover as the other copy.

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
| 5 | **Craig** | After a week of `gatetest-1` serving with green health, `backups.status` `ok` (which requires a working off-box copy) and one drill ok: retire 161's GateTest units. Remove the Neon project last, after a final dump is stored off-box. **Destroying 161 itself is not GateTest's step.** As of 2026-11-03, three things on it still have no other home: Gluecron (gluecron.com, the git platform of record; moving to git-1, no date set), the Tallrig `vapron-dns` secondary on :53, and the only copy of Jarvis's memory database. 161 goes only after all three have moved, and that is checked with their owners, never inferred from GateTest having left | box 161's GateTest units, Neon, the interior-address units |

### Cutover order as executed (Craig, 2026-11-03: "we need to move off box 161 this morning")

Craig chose **app now, database later**. That swaps stages 3 and 4 for the app only:
- gatetest-1 serves with `DATABASE_URL` pointed at Neon. This is the documented database rollback, so `env-preflight.sh` reports it as a note, not a failure.
- The box's own Postgres URL is kept in a root-only file on the box.
- DNS moves with no data copy and no downtime. Both hosts share the one Neon database during the switch, which the stateless control plane allows.
- Stage 3's data migration runs later, in its own window.

**Vault key, measured 2026-11-03.** Box 161's env file has no `GATETEST_SECRETS_MASTER_KEY`. On Neon, `platform_secrets` has 0 rows, and no column anywhere holds ciphertext. So the vault was never written, and a key generated on gatetest-1 (on the box, never printed, `docs/ops/secrets-panel.md` step 1) loses nothing. Stage 2's "the **same** key as today" applies only when a key exists.

**Legacy hosts.** gatetest.ai and www resolved to 161, and the app redirected them. gatetest-1 serves them through `/etc/caddy/legacy-sites/legacy.caddy`, which bootstrap generates from `website/app/lib/legacy-site-hosts.js`. Their DNS moves after that change is on the box.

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
- Node's `SHASUMS256.txt.asc` is now verified against the Node release keys pinned in `infra/node/` (section 8, control 8); the pinned sha256 stays the first trust anchor. The key list is copied from upstream's published list and refreshed with the Node pin; one listed key whose file upstream does not serve is left out.
- **Stage 1 is done (2026-11-03).** `gatetest-1` is ordered: Vultr Chicago, `vhp-2c-4gb-amd`, Ubuntu 24.04. `gatetest-backup-1` is ordered in Vultr New York. Their addresses live only in Craig's Vultr account and the `~/.ssh/config` aliases on his Mac, never in git. The box keys copied off 161 are in `~/gatetest-keys-161/` on that Mac, also never in git. The gpg public key is still Craig's to create; until it exists, health says `not_checked` for the off-box copy.
- **The Tallrig tenant registration (Decision item 5) does not change where backups go.** Section 2 keeps the dump on GateTest's own `gatetest-backup-1`. If "backups registered through Tallrig" ever means storing GateTest data on Tallrig, that is a new decision under ADR-007, not a reading of this one.
- The legal sub-processor list (`website/app/legal/_facts.js`) names Neon; it changes in the same commit as stage 5, not before (Sync Rule: it is true until then).
- **First real runs (2026-11-03).** `bootstrap.sh` ran twice on `gatetest-1`. The second run reached the units step, then failed with `gatetest-scan-egress.nft: User does not exist`, because ADR-010's nft rules name the `gatetest-scan` and `gatetest-scanjob` users and nothing creates them yet. The fix, plus a full containerised bootstrap proof (`scripts/ops/bootstrap-docker-proof.sh`), is on branch `fix/bootstrap-scan-users` (see `docs/handoff/HANDOFF_2026-11-03_ccanty48co.md`). Stage 2 is not complete until a bootstrap from main exits 0 on the box and `env-preflight.sh` prints `ready`.
- **Re-running bootstrap on a serving box (2026-11-03).** It used to `systemctl stop caddy` and `disable --now gatetest-pull-deploy.timer` unconditionally, taking the live site down and auto-deploy off. `scripts/new-box/lib-serving.sh` now snapshots both before the installers run and restores them: a serving Caddy is restarted onto the validated config (`admin off` means no reload), a previously enabled deploy timer stays enabled, and a first install is held back exactly as before.

## 8. Host hardening (Craig 2026-11-03: "the smartest engineering and security possible")

Scope: the OS, the units and the backup path of `gatetest-1` and `gatetest-backup-1`. Code: `scripts/new-box/{bootstrap,lib-harden,verify-host,backup-receive,backup-ingest,offbox-enroll}.sh`, `infra/`. Proof on a real box is `scripts/new-box/verify-host.sh --profile app|backup`, which Craig runs after bootstrap and which joins the cutover checklist (stage 2). Each control is idempotent; each is re-asserted by that script.

| # | Threat | Control | How verified |
|---|---|---|---|
| 1 | A bug in the app, a dependency or a scanned repository becomes root on the host | Every GateTest unit runs as an unprivileged user (`gatetest`; `postgres` for backups) with `NoNewPrivileges`, `ProtectSystem=strict` plus exact `ReadWritePaths`, `ProtectHome`, `PrivateTmp`, `PrivateDevices`, `ProtectKernel{Tunables,Modules,Logs}`, `ProtectControlGroups`, `ProtectClock`, `ProtectHostname`, `RestrictSUIDSGID`, `RestrictRealtime`, `RestrictNamespaces`, `LockPersonality`, `SystemCallArchitectures=native`, `SystemCallFilter=@system-service ~@privileged` returning EPERM (not SIGSYS: Node tolerates a refused optional call, not a kill), empty `CapabilityBoundingSet`, `MemoryMax`/`TasksMax`. The ticks add `IPAddressAllow` loopback only. **`MemoryDenyWriteExecute` is deliberately off** on every Node unit: V8 maps writable-and-executable pages for its JIT and the unit would crash on start; it is on for Caddy (Go) and the sealer (shell tools). `ProcSubset=pid` and `PrivateUsers` are off on the web and deploy units: Node's `os.cpus()` and `os.totalmem()` read `/proc/cpuinfo` and `/proc/meminfo`, and the deploy talks to systemd as its real uid for polkit | `systemd-analyze security` (below); `verify-host.sh` reads each property back with `systemctl show` and re-scores |
| 1b | The build: `next build` peaks near 3 GB on a 4 GB host and runs INSIDE the deploy unit (`deploy-on-box.sh`) | Deploy unit `MemoryHigh=3G` (throttle into swap), `MemoryMax=3584M`, `MemorySwapMax=4G`, `OOMScoreAdjust=500` so the build is the first victim and web and PostgreSQL survive; the web unit is `MemoryHigh=1536M`, `MemoryMax=2G`; a 4 GB `/swapfile` (disk, not zram: the build is a one-shot and zram would spend the RAM it is meant to relieve) with `vm.swappiness=10` | test pins `MemoryMax >= 3500M`; `verify-host.sh` swap and swappiness |
| 1c | Root-run deploy | The deploy, pull and install run as `gatetest`; its one privileged act, restarting `gatetest-web`, is a polkit rule (`infra/polkit/`): one user, one unit, three verbs. No sudoers entry. `/etc/gatetest` is `root:gatetest 0750` and hidden from the web unit (`InaccessiblePaths`), so a compromised app cannot read the deploy token | `verify-host.sh` runs `pkcheck` as `gatetest` for `gatetest-web restart` (must pass) and `ssh restart` (must be refused) |
| 2 | Spoofing, redirects, source routing, SYN floods, kernel pointer and bpf leaks | `infra/sysctl/99-gatetest-hardening.conf`: `rp_filter`, no redirects or source routes, `tcp_syncookies`, `kptr_restrict=2`, `dmesg_restrict`, `suid_dumpable=0`, protected links/fifos/regular, `unprivileged_bpf_disabled`, `bpf_jit_harden`, `perf_event_paranoid=3`, `sysrq=0`. Not set, because they can break the box or the scan-isolation follow-up: user namespaces, IPv6 router advertisements, `modules_disabled` | `verify-host.sh` reads every key |
| 3 | Brute force, lockout | **Lockout guards:** bootstrap refuses to apply `AllowUsers root [SSH_EXTRA_USERS]` if the invoking login (`SUDO_USER`, else `logname`) is not in it. With `MaxAuthTries 3`, a client whose ssh-agent offers more than three keys fails authentication and fail2ban can ban the operator: connect with `ssh -o IdentitiesOnly=yes -i <key>`, and put the operator's own addresses (one per line, never in git) in `/etc/gatetest/fail2ban-ignoreip` before bootstrap; they are written to `jail.d/20-gatetest-ignoreip.local`. sshd: keys only, `AuthenticationMethods publickey`, `MaxAuthTries 3`, `LoginGraceTime 20`, `AllowUsers root` (plus `SSH_EXTRA_USERS`), no agent, X11, TCP or stream forwarding; fail2ban from apt with a sshd jail banning through ufw. The change is refused unless root already has a valid key, and rolled back if `sshd -t` fails | `sshd -T` in `verify-host.sh`; `ssh.exposure` reports WARN when SSH is open to the world, PASS when scoped to a source or a private interface |
| 4 | Database credential theft, privilege escalation through the app role | The app connects over the UNIX socket by peer authentication: the role has no password, so `DATABASE_URL` carries none. `pg_hba.conf` is managed: peer for `postgres` and `gatetest` on the socket, scram-sha-256 on loopback (closed while the role has no password), nothing else. `password_encryption=scram-sha-256`, `log_connections`, `log_disconnections`. The role is `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`, owns only its database and the `public` schema, `PUBLIC` has no rights. Migrations that need a non-trusted extension need a one-off superuser step by an operator | `verify-host.sh` queries each setting and role attribute and connects as `gatetest` over the socket |
| 5 | Silent missing patches | `unattended-upgrades` (Ubuntu's security and ESM pockets), reboot only if required, at 05:15 UTC (after the 03:45 backup and the 04:30 Sunday drill), never with a session open; `needrestart` set to list-only and reported, never auto-restarting the web unit mid-scan | `verify-host.sh`: unattended enabled, security origin, reboot-required and services-needing-restart are WARN |
| 6 | Tampering with the front door | Caddy: TLS 1.2 floor (1.3 preferred), automatic OCSP stapling, `admin off` (config applies with `systemctl restart caddy`), 26 MB body cap (a git-host webhook is 25 MB), `read_header 10s`, `read_body 60s`, `idle 2m`, no write timeout (server-sent events), sandboxed unit with `MemoryDenyWriteExecute`. **HSTS, nosniff and referrer policy are not set by Caddy**: they have one definition in `website/next.config.ts`, and a Caddy `header` would replace its two-year preload value with a weaker one | `caddy validate` (run in Docker for this PR); `verify-host.sh` greps the live file |
| 7 | Supply chain | apt and pinned downloads only; no `curl | bash`, no Bun, no NodeSource. The Caddy repo key is fetched as data and dearmored, not run. Node: pinned sha256, and `SHASUMS256.txt.asc` must verify under one of the three Node release keys that sign the v22 and v24 releases current today (full fingerprints in `infra/node/release-keys.fpr`; a release signed by any other key is refused until a person adds that key); the checksum is read from the verified text | tests forbid pipe-to-shell and Bun; the signature flow was run against the real v22.23.4 signature in Docker |
| 8 | No record of who changed what | auditd rules on identity files, sudoers, polkit, sshd, units, the env file, `/etc/gatetest`, the rendered vault, ufw and sysctl (`-k` keys, not made immutable); persistent journald capped at 1 GB / 90 days. There are no other file logs (Caddy and every unit write to the journal; auditd rotates its own) so no logrotate file is needed | `verify-host.sh`: auditd loaded, journal persistent |
| 9 | Drift | `verify-host.sh`, read-only, PASS / FAIL / WARN / NOT CHECKED / EXCEPTED per control, no secrets and no addresses (ports and interface names only) | tests run its engine, parser and exception rules |

**Hooks for scan isolation (another builder).** Bootstrap installs every `infra/systemd/gatetest-*.service|timer` and every `<unit>.service.d-<NN>-<name>.conf` it finds, and validates (`nft -c`) and loads every `infra/nftables/*.nft` (the `nftables` package comes from apt) through `gatetest-nftables.service`, now and at every boot. Each file must keep its own table: ufw's chains are never touched (ADR-010 keeps them separate on purpose). User names are shared with ADR-010: `gatetest` for web, deploy and ticks; `gatetest-scan` for the scan worker (created by that change). ADR-010 stage 2 is this PR's unprivileged `gatetest` user. Blocking loopback TCP for the scanner user is possible because the app no longer needs it.

**`systemd-analyze security --offline` exposure (systemd 255, Ubuntu 24.04, run in Docker from this branch):**

| Unit | Before | After |
|---|---|---|
| gatetest-web | 9.4 UNSAFE | 1.4 OK |
| gatetest-pull-deploy | 9.4 UNSAFE | 1.4 OK |
| gatetest-secrets-apply | 9.4 UNSAFE | 1.4 OK |
| gatetest-tick, gatetest-watches | 9.4 UNSAFE | 1.0 OK |
| gatetest-pull-deploy-onfailure | not measured (same shape) | 1.1 OK |
| gatetest-db-backup, gatetest-db-verify | 9.4 UNSAFE (backup) | 1.4 OK |
| gatetest-backup-ingest (backup box) | new | 1.5 OK |

Caddy's packaged unit is not on a dev machine, so its drop-in was not scored; `verify-host.sh` scores it on the box. All scores are static: an offline score does not prove a unit starts.

### Backup box: `bootstrap.sh --role backup` (`gatetest-backup-1`, Vultr New York)

Same OS hardening as app (sysctl, SSH keys only, fail2ban, unattended updates, audit), ufw allows 22 only (Craig's firewall group already limits 22 to his Mac), and nothing else: no Node, no Caddy, no PostgreSQL, no app (`verify-host.sh --profile backup` asserts it).

- **User.** `gatetest-backup`, system user, password `*` (key login only). Its key is `restrict,command="/usr/local/sbin/gatetest-backup-receive" ssh-ed25519 ...` in `/etc/ssh/gatetest-backup.authorized_keys`, **root-owned**, selected by a `Match User` block, so even the user cannot edit its own forced command. `restrict` turns off pty, forwarding, agent and X11.
- **Receive grammar.** Two verbs only: `put NAME` and `sha256 NAME`, `NAME` = `gatetest-<UTC stamp>.dump.gz.gpg`. There is no list, read, delete or overwrite verb; a client cannot ask for one.
- **Why write-once plus a root sealer, not `rrsync` or append-only flags.** `rrsync` exposes a general path namespace and rsync's delete options are one flag away; `chattr +a` needs root to set and still allows the sender's account to create names. Here the unprivileged receiver can only create a file in an inbox it owns; a root service validates and moves it into a vault the receiver can read but not change (`root:gatetest-backup 0750`, files `0440`), then sets `chattr +i`. A compromised `gatetest-1` can write junk to the inbox (bounded by a 5 GB cap and a free-space check) but cannot touch a sealed dump.
- **Only the intended ciphertext is sealed.** The sealer accepts a file only if it is an OpenPGP message with a public-key packet addressed to a (sub)key of the configured recipient public key, so plaintext and junk go to `rejected/` (kept 7 days).
- **Pruning on the backup box only**, by the root sealer: delete a dump when its name-date is older than 35 days AND at least 7 newer dumps remain. Age, not count, decides, so a flood of valid-looking junk cannot evict real backups. The sender has no verb that reaches it.
- **Verified push.** `gatetest-db-backup.sh` encrypts on gatetest-1, `put`s, then asks for `sha256` (answered only after sealing, up to a minute) and compares with its local hash; only a match writes `OFFBOX_STATE=ok`, so `backups.status` is `ok` only after a verified push (unchanged rule, new transport).
- **Keys.** The decryption key lives on neither box: Craig's Mac or password manager. Both boxes hold only the public key. `gatetest-offbox-enroll <host> <ssh-host-key-fingerprint> <recipient-pubkey-file> <recipient-fingerprint>` (root, once, on gatetest-1) checks the fetched SSH host key and the key file against fingerprints the operator carries from the backup box's bootstrap and from `gpg --fingerprint`, then writes `OFFBOX_HOST` and `OFFBOX_GPG_RECIPIENT`. Nothing is trusted on first use. gatetest-1's push key is generated on the box (`/var/lib/gatetest-backup/.ssh`) and its public half printed for the backup box's bootstrap.
- **Restore** (Craig's Mac): copy a vault file out (the receiver can read it), `gpg --decrypt | gunzip | pg_restore`.

### Deliberately not done, and why

- **No sandbox drop-in for the packaged `postgresql@16-main` unit**: shared-memory and data-directory access make a wrong directive an outage; the controls above (loopback, peer, scram, least-privilege role, firewall) carry the risk; follow-up once measured on the box.
- **No AppArmor/SELinux profile, no `PrivateUsers` on web/deploy, no `ProcSubset`** (reasons in control 1).
- **No automatic restart by needrestart**, no zram, no `kernel.modules_disabled`, no `-e 2` audit lock.
- **SSH stays on the public interface** with password login off and fail2ban, because the firewall group (Craig's step) limits it; `verify-host.sh` reports `ssh.exposure` WARN until the source is restricted.
- **A recovery patch written to `/var/tmp` by the deploy** now lives in the unit's private tmp and disappears when the run ends (a tracked edit on the box is not an expected state).
- **Not run on a real box.** Run here, in Ubuntu 24.04 Docker: `systemd-analyze security --offline`, the Node signature flow against the real release signature, `sshd -t`/`sshd -T` on the shipped config, `caddy validate`, and the receive/seal/prune scripts (write-once, refused verbs, plaintext rejected, delete refused, prune keeps the newest 7). **Not run**: polkit authorisation, fail2ban, auditd, ufw, `chattr +i` (the container filesystem refuses it), the real units starting under their sandboxes, the Postgres role and `pg_hba`. Their first real run is stage 2; `verify-host.sh` is the check.

### `verify-host.sh` for other boxes

One portable, read-only file (Ubuntu 22.04, 24.04, 26.04). `--profile baseline` (default) checks only generic OS controls (sysctl, sshd, fail2ban, updates, audit, ufw, listeners, accounts) and names no product; `app` and `backup` add the GateTest checks. Each control prints PASS, FAIL, WARN or NOT CHECKED, then a summary; it prints no secret and no address. A box that differs on purpose lists it in `/etc/verify-host/exceptions` (or `--exceptions FILE`): `control-id[:value] | reason | reviewer YYYY-MM-DD`, exact id and exact value only (`ufw.port:53/udp`, never "all ports"). An excepted control prints `EXCEPTED (reason; reviewer date)` and is counted apart from PASS; an entry that excuses nothing prints `STALE EXCEPTION` and fails the run; a malformed line (missing reason, reviewer or date, wildcard, bare valued id, duplicate) stops the run with exit 2. `ssh.exposure` evaluates ufw rules per interface and source: PASS when SSH is limited to a source or a private/overlay interface (`tailscale0`, `wg*`), WARN when open to any source on a public interface, and `ssh.password_auth` FAILs if password login is on.

### Backup-box residuals (named, with the control for each)

- **A truncated or stuck upload squatting a name.** `put` is write-once, so a half-written file could hold its name. Names carry the run's timestamp so the next night uses a new one, and the sealer now (a) rejects an upload whose OpenPGP packets are truncated or damaged (it would otherwise pass the recipient check and sit in the vault for 35 days), and (b) deletes any `.part-*` file or unsealed named file in the inbox after 6 hours (`STALE_HOURS`). A sha mismatch on the sender still turns `OFFBOX_STATE` to `failed`.
- **A compromised sender filling the disk.** The receiver refuses a `put` once the backup box disk is 80% full (`GATETEST_BACKUP_MAX_DISK_PCT`), with the clear line `refused: backup box disk is N% full (limit 80%)`. That line comes back to the sender, which records it as the reason in `OFFBOX_STATE`, so a full backup disk turns backups health `degraded` (`offbox_failed`) instead of silently stopping. `verify-host.sh --profile backup` reports `backup.disk` WARN at 80%. A single upload is also capped at 5 GB and the flood is bounded by the age-based prune.

### Cutover checklist addition (stage 2)

Before closing the session that runs bootstrap: open a second SSH session with `-o IdentitiesOnly=yes -i <key>` and confirm it works; then run `verify-host.sh --profile app` (and `--profile backup` on the backup box). Only after both pass is the first session closed.

### Scan-plane accounts and the whole-bootstrap proof (2026-11-03)

The first real bootstrap stopped at `gatetest-scan-egress.nft is not valid nftables`: the rules (ADR-010) name `meta skuid "gatetest-scan"` and `"gatetest-scanjob"`, `nft -c` resolves those names against the passwd database, and nothing created the users while the scan worker flag is off. Each change passed review alone; together they failed on a fresh box. Bootstrap now creates the accounts first, from the one definition ADR-010 ships (`infra/sysusers.d/gatetest-scan.conf`, applied with `systemd-sysusers`: system accounts, `/usr/sbin/nologin`, locked password, idempotent), in `scripts/new-box/lib-nft.sh` (`create_scan_accounts`, then `install_nft_rules`). Creating them enables nothing: the scan units stay disabled and the flag stays off. Loading the ruleset is harmless while they idle, because it matches only packets sent by those two uids, which send none until the worker runs.

`scripts/ops/bootstrap-docker-proof.sh --full` runs the WHOLE app bootstrap in ubuntu:24.04 with systemd as PID 1 (a local copy stands in for the Gluecron clone via `GATETEST_REPO_URL`; apt, the Caddy repo, nodejs.org and PostgreSQL really run), twice (idempotence), then `verify-host.sh --profile app`. `--nft` runs only the firewall step with controls (a missing user must be refused for that reason; validating before the accounts exist must fail), and is wrapped by `tests/heavy/bootstrap-docker-proof.test.js`. Container-only limits, reported not hidden: the kernel refuses swap on overlayfs (shimmed; `app.swap` FAILs) and no kernel audit (`audit.rules` FAILs). Defects this run found and fixed: `ssh` is socket-activated so `systemctl reload ssh` failed on an inactive unit; the Node tarball was extracted with its archive uids; a running dbus did not know polkitd's policy, so polkitd could not start and every restart was refused (now `systemctl reload dbus`); `verify-host.sh` ran `pkcheck --detail` as a non-trusted caller, matched `bun` inside `ubuntu`, queried `pg_roles` for a password it always masks, and, under `pipefail`, turned `producer | grep -q` into intermittent false FAILs.
