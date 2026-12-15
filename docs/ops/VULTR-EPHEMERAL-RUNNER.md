# GateTest Standalone Vultr Ephemeral Runner (Option 1 — Scale-to-Zero)

**Plan Row:** `GT-F.149` (extends `docs/plans/ADR-013-own-ci-runner.md` for pre-revenue scale-to-zero economics)
**Last updated:** 2026-12-15

## Purpose

Keep GateTest's CI and burst compute **100% separate from Merjax** on GateTest's own Vultr sub-account while paying **~$0/hr when idle**. Instead of leaving a $48–$96 USD/mo runner idling overnight pre-revenue, keep one pre-baked Vultr Snapshot (~$1 USD/mo) and spin up an hourly NVMe instance only when pushing urgent fixes or coding waves, then **Destroy** it immediately when finished.

## Approved Plans (Minimum 4 GB RAM Floor)

Plans under 4 GB RAM are refused fail-closed because Next.js builds, PostgreSQL 16, and Playwright Chromium OOM on 1–2 GB VMs.

| Plan ID | Specs | Hourly (USD) | Monthly Cap (USD) | Use Case |
| :--- | :--- | :---: | :---: | :--- |
| `vc2-2c-4gb` | 2 vCPU / 4 GB / 80 GB SSD | $0.030/hr | $20/mo | Bare-minimum budget worker |
| `vhp-2c-4gb-amd` | 2 vCPU / 4 GB / 100 GB NVMe | $0.036/hr | $24/mo | Budget NVMe runner / launch baseline |
| `vc2-4c-8gb` | 4 vCPU / 8 GB / 160 GB SSD | $0.060/hr | $40/mo | Fast CI runner |
| `vhp-4c-8gb-amd` *(default)* | 4 vCPU / 8 GB / 200 GB NVMe | **$0.071/hr** | $48/mo | **Recommended on-demand CI & burst** |
| `vhp-8c-16gb-amd` | 8 vCPU / 16 GB / 350 GB NVMe | $0.143/hr | $96/mo | Heavy parallel burst waves |

## One-Time Snapshot Bake (Owner Hands, ~$1/mo Idle)

1. In GateTest's dedicated Vultr sub-account, create one temporary Ubuntu 24.04 instance (`vhp-4c-8gb-amd`, region `syd`, **automatic backups OFF**).
2. Run `infra/ci-runner/bootstrap.sh` on the box with your runner hostname and allowlisted IP (do **not** place a registration token yet).
3. Remove any state file (`rm -f /var/lib/gatetest-ci/state/registration.json`), take a Vultr Snapshot, and save its UUID as `GATETEST_VULTR_SNAPSHOT_ID`.
4. **Destroy** the temporary build VM immediately (stopping a Vultr VM does **not** stop billing).

## Daily Operator Commands

Set `GATETEST_VULTR_API_KEY` (scoped to the GateTest Vultr sub-account) and `GATETEST_VULTR_SNAPSHOT_ID` locally (never commit or paste keys in chat):

```bash
# Preview the exact API payload and hourly cost (makes 0 network calls)
node scripts/ops/vultr-ephemeral-runner.js up --snapshot "$GATETEST_VULTR_SNAPSHOT_ID" --dry-run

# Spin up a 4 vCPU / 8 GB NVMe runner ($0.071/hr, backups disabled, max-age 120m)
node scripts/ops/vultr-ephemeral-runner.js up

# Check running ephemeral runners and estimated accrued USD cost
node scripts/ops/vultr-ephemeral-runner.js status

# Destroy all ephemeral runners immediately when done (stops billing)
node scripts/ops/vultr-ephemeral-runner.js down --all

# Safety net: destroy any ephemeral runner older than 120 minutes
node scripts/ops/vultr-ephemeral-runner.js reap --max-age-min 120
```

## Safety Invariants (Enforced Mechanically)

1. **Tag Fence (`gatetest-ephemeral-ci`):** Every created VM carries `gatetest-ephemeral-ci`. `down` and `reap` fetch live metadata and **refuse fail-closed** to destroy any instance lacking that tag, so `gatetest-1` or any permanent box can never be touched.
2. **Destroy, Never Stop:** Always calls `DELETE /v2/instances/{id}` because Vultr continues billing stopped instances.
3. **No Backup Surcharge:** Every created VM sets `backups: "disabled"` (avoids the 20% backup surcharge).
4. **Zero Secrets in Cloud-Init:** User-data only clears stale registration state and records TTL values; registration tokens flow interactively on the box via `gatetest-ci-set-token`.
5. **Revenue Upgrade Path:** Once MRR covers baseline compute, flip one `vhp-2c-4gb-amd` ($24/mo) or `vhp-4c-8gb-amd` ($48/mo) to always-on and keep this exact snapshot + `up`/`reap` pipeline for burst spikes.
