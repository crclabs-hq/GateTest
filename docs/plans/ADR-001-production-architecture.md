# ADR-001 — GateTest production architecture for enterprise scale

**Status:** ACCEPTED as the target (Craig, 2026-10-23: "assume we are not
building for our own PRs — millions in time, and enterprise"; "no boss rule or
doctrine should determine the outcome … conflicting files must be updated upon
decisions being made"). Execution is staged; each stage names the doctrine it
retires and is proven before the next starts.

**Decision in one line:** GateTest leaves the host it shares with Gluecron for
its own Tallrig-managed hosts, split into a stateless control plane, a
sandboxed scan-execution plane and a hardened data plane — because a
multi-tenant scanner that runs untrusted customer code cannot share a machine
with another product's CI runners and still be sold to an enterprise.

## 1. What is true today (measured 2026-10-23)

| Fact | Evidence |
|---|---|
| gatetest.io and gluecron.com resolve to ONE host (66.42.121.161) | DNS, 2026-10-11 |
| That host also runs Gluecron's CI runners (3 slots) | `gluecron_ci_queue_status`; 18 runs queued on 2026-10-23 |
| A Gluecron app deploy killed a GateTest gate run mid-flight | run `c0b01dc7` → `deploy_interrupted`, 2026-10-11 23:52Z |
| 20 of 122 modules (browser-driven live-site modules) run nowhere on the hosted path | `website/app/modules/[slug]/availability.ts`; KI "worker tier" never shipped |
| Scans already run through a queue + worker, not inside the request | `scan_queue`, `/api/scan/worker/tick` (~2 min), `scan-worker.js` |
| The Bible still carries a "Serverless Architecture" checklist ("ALL scan work completes within function response") | `CLAUDE.md` §6 — contradicted by the row above |
| Customer code is scanned on the same host that serves customers, with no per-scan sandbox | deploy doctrine: one systemd unit, build on the box |

The last two rows are the measured proof that doctrine has already drifted
behind the system; this ADR is where the drift gets corrected on purpose.

## 2. Target architecture

Three planes, each independently scalable, each on hosts that do nothing else.

**Control plane** — the Next.js app behind the Tallrig gateway. Stateless by
contract (no in-memory state across requests — that rule survives); sessions,
queue and rate limits live in Postgres/Redis. Scales horizontally: two hosts
behind the gateway is the HA shape, and nothing in the app may assume one
process. Deploys are atomic (build artifact promoted, never "build on the host
that is serving").

**Scan-execution plane** — workers pull `scan_queue` rows and run each scan in
a disposable sandbox: a container per scan (gVisor/Firecracker-class isolation
on the worker host), ephemeral filesystem, CPU/memory/wall-clock budgets per
tier (Meter 3's budget tables extend to compute), an egress policy that allows
only the git host and the AI gateway, and no platform secret inside the
sandbox. The browser image lives here, which is what finally runs the 20
live-site modules for hosted scans. Workers scale on queue depth and are
sized so a quick scan stays under 15 s and a full scan under 60 s at p95 (the
Bible's targets, now measurable per host).

**Data plane** — Postgres as the system of record (local to a data host with a
streaming replica and point-in-time backups; the Neon cutover already queued
becomes "move to the data host"), Redis for queue leases and locks, object
storage for reports/artifacts with per-tenant retention. Every row that can
belong to a customer carries `tenant_id`; customer source is never persisted
(existing policy, now enforced by the sandbox's ephemeral disk rather than by
promise).

**Platform services on their own hosts** — Gluecron's CI runners never share a
host with a customer-serving plane, in either direction. The medic (phase 1
shipped, phase 2 queued) plus the outside heartbeat monitor are the health
model; the pull-deploy contract stays, pointed at the control-plane hosts.

**Enterprise posture (what a buyer's security questionnaire asks):** tenant
isolation at the sandbox and the row; audit log export (table exists);
SSO/SAML on the roadmap; region pinning per tenant (the planes are
region-local by construction, so a second region is a copy, not a redesign);
a status page and SLOs with error budgets; secrets in the KMS-backed store the
secrets panel already fronts. Note: Craig's 2026-10-01 rule that GateTest does
not SELL SOC 2 mapping or pen testing is untouched — this is OUR platform's
posture, not a product tier.

## 3. Stages, each with the doctrine it retires

| Stage | What ships | Unlocks | Retires / rewrites | Cost (est.) |
|---|---|---|---|---|
| 0 (now) | Shared host with Gluecron | — | — | — |
| 1 | A dedicated GateTest host (Tallrig gateway, systemd), app + first worker; CI stays off it | Blast-radius isolation from Gluecron; the browser worker tier; the 20 live modules on hosted scans | `CLAUDE.md` deploy doctrine "shared bare metal"; `docs/ARCHITECTURE.md` host table; `docs/ops/off-github.md` box facts | one 8 vCPU / 32 GB host, ≈ $80–160/mo |
| 2 | Per-scan sandbox on the worker host; compute budgets per tier; worker autoscale (second worker host) | Safe execution of untrusted code at volume; per-scan cost accounting (the margin model at 1M scans/month is compute, not AI) | `CLAUDE.md` §6 "Serverless Architecture" → the queue+worker contract (`docs/ARCHITECTURE.md` already describes it); Forbidden #2's Vercel wording | + one worker host ≈ $80–160/mo |
| 3 | Data host: local Postgres + replica + PITR, Redis, object storage with retention | Durability and tenant-scoped retention; closes cutover item 1 (Neon) | `CLAUDE.md` cutover status item 1; legal sub-processor list (Sync Rule: same commit) | + storage ≈ $20–60/mo |
| 4 | Second control-plane host; SSO; audit export; status page; region-pinning design | Enterprise sales motion; HA | `docs/ROADMAP.md` enterprise tier scope | + one host |

Rule for every stage: **it is proven before the next starts** — the medic board
and the outside heartbeat read green on the new hosts, the SLO probes are
measured there, and the previous host is retired only after a week of the new
one serving. DNS flips, host purchases and secrets are Craig's hands (that is a
fact about who holds the accounts, not a design veto).

## 4. Why not the alternatives

- **Stay on the shared host and tune it.** Fixes nothing structural: a
  Gluecron deploy or a CI surge still lands on customers, and customer code
  still runs unsandboxed on a host holding platform secrets.
- **Managed PaaS (Vercel-class).** Rejected 2026-07-14/23 ("zero old
  services") and still wrong: the scan plane needs a real container runtime
  and a browser, which serverless functions cannot provide — the "serverless"
  doctrine is the reason 20 modules never ran hosted.
- **Kubernetes now.** The right shape at stage 4+, premature at stage 1:
  three planes on Tallrig-managed hosts give the isolation today; the sandbox
  contract (stage 2) is what carries over to any orchestrator later.

## 5. What changes in this PR

The Bible gains the standing rule that produced this ADR (rules serve the
outcome; a decision that outgrows a rule rewrites the rule in the same PR),
and its "Serverless Architecture" checklist is marked superseded by the
queue+worker contract with a pointer here. The stage-1 runbook is the next
PR after Craig confirms the host order (the one physical dependency).
