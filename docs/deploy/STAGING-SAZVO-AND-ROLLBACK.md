# Isolated Staging on `sazvo.com`, Blue/Green Dual-Slot Cutover & 5-Second Rollback

**Last updated:** 2026-12-16

This runbook covers the isolated staging environment (`gatetest-staging.sazvo.com`), zero-downtime blue/green dual-slot releases (`3001` <-> `3002`), fail-closed post-deploy smoke verification, 5-second atomic rollback, the Merjax `emergency` CI lane, and runner disk hygiene.

---

## 1. Isolated Staging Architecture (`gatetest-staging.sazvo.com`)

Staging is physically and logically isolated from production (`gatetest.io`) so every pre-release check runs against real infrastructure without risking customer traffic or live data:

| Boundary | Staging (`gatetest-staging.sazvo.com`) | Production (`gatetest.io`) |
| :--- | :--- | :--- |
| Compute | Separate dedicated VM (no shared kernel/disk with prod) | Production VM (`gatetest-1`) |
| Database | Separate PostgreSQL 17 instance & database | Production PostgreSQL 17 |
| Payments | Stripe test mode (`sk_test_` keys only) | Live Stripe keys (human-gated) |
| Checkout toggle | `GATETEST_SALES_PAUSED=0` (exercises full checkout UI) | Controlled by Owner Boss Rule 1 |
| Public access | Gated behind Caddy HTTP Basic Auth (`{$STAGING_AUTH_USER}` + `{$STAGING_AUTH_BCRYPT}`) | Public |
| Search indexing | Mandatory `X-Robots-Tag: noindex, nofollow, noarchive` on every response | Indexable |

### Staging Host Config Files
- **Front door:** `infra/staging/Caddyfile.staging` — TLS 1.2/1.3, `admin off`, stripped `Server` / `X-Powered-By` / `Via` headers, 26 MB request cap, mandatory `X-Robots-Tag "noindex, nofollow, noarchive"`, fail-closed Basic Auth via env vars (zero hardcoded hashes), and loopback reverse proxy to `127.0.0.1:{$STAGING_ACTIVE_PORT:3001}` with `lb_try_duration 20s`.
- **Dual-slot systemd template:** `infra/staging/gatetest-staging-web@.service` — hardened ADR-009 sandbox (`User=gatetest`, `Group=gatetest`, `ProtectSystem=strict`, `NoNewPrivileges=yes`, `ProtectHome=yes`, `PrivateTmp=yes`, `CapabilityBoundingSet=`, `MemoryMax=2G`, `Restart=on-failure`) executing from `/opt/gatetest/releases/slot-%i/website` on `PORT=%i` (`3001` or `3002`), so each slot serves its own release symlink independently before cutover.
- **Bootstrap env drop-ins:** Provide `ACME_EMAIL`, `STAGING_HOST`, `STAGING_AUTH_USER`, `STAGING_AUTH_BCRYPT`, and `STAGING_ACTIVE_PORT` in root-only `0600` systemd drop-ins; never commit credentials or hashes to git.

---

## 2. Gated Promotion Flow (`main` -> Staging -> Production)

Every release promotes through three fail-closed gates:

1. **Merge to `main`:** Passes Merjax required CI checks (`CI — merge gate`) and lands on `main`.
2. **Deploy & Verify Staging (`gatetest-staging.sazvo.com`):**
   - Build immutable release artifact into `/opt/gatetest/releases/<sha>`.
   - Cut over standby slot (`3001` <-> `3002`) via `scripts/deploy/blue-green-slot.sh`.
   - Run the fail-closed smoke gate:
     ```bash
     node scripts/deploy/staging-smoke-gate.mjs \
       --url https://gatetest-staging.sazvo.com \
       --commit <sha> \
       --basic-auth-env STAGING_BASIC_AUTH \
       --require-noindex=1 \
       --json
     ```
     Exit codes follow three-state honesty: `0` = `PASSED`, `1` = `BLOCKED`, `2` = `NOT CHECKED`.
   - Run the 20-persona E2E suite against `gatetest-staging.sazvo.com` (covering anonymous visitor, playground scan, WordPress/web scan, login/registration, pricing/checkout in Stripe `sk_test_` mode, GitHub App setup link, and signed report flows).
3. **Promote to Production:** Only commits with `PASSED` staging smoke (`exit 0`) and green 20-persona E2E are promoted to production.

---

## 3. Blue/Green Dual-Slot Cutover (`scripts/deploy/blue-green-slot.sh`)

Immutable releases live under `<root>/releases/<sha>` with atomic per-slot symlinks (`<root>/releases/slot-3001`, `<root>/releases/slot-3002`), `<root>/releases/current`, and `<root>/releases/previous` plus `<root>/state/active-port` (`3001` <-> `3002`).

```bash
bash scripts/deploy/blue-green-slot.sh \
  --root /opt/gatetest \
  --sha "${RELEASE_SHA}" \
  --health-cmd 'systemctl restart "gatetest-staging-web@${GATETEST_TARGET_PORT}.service" && node scripts/deploy/staging-smoke-gate.mjs --url "http://127.0.0.1:${GATETEST_TARGET_PORT}" --commit "${GATETEST_RELEASE_SHA}"' \
  --cutover-cmd 'tmp=$(mktemp /etc/systemd/system/caddy.service.d/.active-port.XXXXXX) && printf "[Service]\nEnvironment=STAGING_ACTIVE_PORT=%s\n" "${GATETEST_TARGET_PORT}" > "$tmp" && mv -f -- "$tmp" /etc/systemd/system/caddy.service.d/active-port.conf && systemctl daemon-reload && systemctl restart caddy'
```

- **Fail-closed pre-cutover verification:** `blue-green-slot.sh` atomically points `releases/slot-${GATETEST_TARGET_PORT}` -> `${RELEASE_SHA}` and runs `--health-cmd` BEFORE `current`, `previous`, or `state/active-port` are mutated. If health fails, the standby slot symlink is restored, live traffic stays untouched on the existing slot, and the script exits `1`.
- **Caddy cutover note:** Because `infra/staging/Caddyfile.staging` sets `admin off` (disabling the admin API used by `caddy reload`) and systemd `reload` does not refresh `Environment=`, the cutover writes a valid `[Service]` drop-in atomically and runs `systemctl daemon-reload && systemctl restart caddy`.
- **Automatic rollback on cutover error:** If `--cutover-cmd` fails, the script restores the previous `current`, `previous`, per-slot symlink, and `state/active-port` and exits `1`.
- **Retention pruning:** Keeps the last 5 verified release directories (plus `current`, `previous`, `slot-3001`, and `slot-3002` targets) and removes older verified directories automatically.

---

## 4. 5-Second Atomic Rollback (`scripts/deploy/gatetest-rollback.sh`)

To revert a bad release in under 5 seconds without rebuilding:

```bash
bash scripts/deploy/gatetest-rollback.sh \
  --root /opt/gatetest \
  --health-cmd 'systemctl restart "gatetest-staging-web@${GATETEST_TARGET_PORT}.service" && node scripts/deploy/staging-smoke-gate.mjs --url "http://127.0.0.1:${GATETEST_TARGET_PORT}" --commit "${GATETEST_RELEASE_SHA}"' \
  --cutover-cmd 'tmp=$(mktemp /etc/systemd/system/caddy.service.d/.active-port.XXXXXX) && printf "[Service]\nEnvironment=STAGING_ACTIVE_PORT=%s\n" "${GATETEST_TARGET_PORT}" > "$tmp" && mv -f -- "$tmp" /etc/systemd/system/caddy.service.d/active-port.conf && systemctl daemon-reload && systemctl restart caddy'
```

- Verifies `<root>/releases/previous` exists and points to a valid release directory (exits `1` cleanly if none exists).
- Points `releases/slot-${GATETEST_TARGET_PORT}` to the rollback target and verifies optional `--health-cmd` before swapping.
- Atomically swaps `current` back to `previous`, flips `state/active-port` (`3001` <-> `3002`), and runs `--cutover-cmd` (restoring prior state if cutover fails).

---

## 5. Merjax Emergency CI Lane & Runner Disk Hygiene

### Emergency CI Lane (`CI_ADMIN_RESERVED_SLOTS`)
- When production or staging requires an urgent hotfix during a congested merge queue, Merjax reserves dedicated admin runner capacity via `CI_ADMIN_RESERVED_SLOTS` so `emergency`-lane workflows bypass normal backlog queueing without lowering any required security or smoke checks.
- Every emergency hotfix still goes through independent verification and staging smoke before production promotion.

### Runner Disk-Hygiene Check (`10.88.0.10`)
Before large release waves or after emergency runs, verify free disk headroom on the CI runner host (`10.88.0.10`) so builds never fail mid-archive with `ENOSPC`:

```bash
# Run on runner host 10.88.0.10:
df -h / /var /tmp
# Alert threshold: keep >= 20% free disk and >= 15% free inodes (`df -i / /var`)
# Prune expired build caches and stopped build artifacts if usage exceeds 80%.
```
