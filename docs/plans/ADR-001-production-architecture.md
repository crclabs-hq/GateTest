# ADR-001 — GateTest production architecture for enterprise scale

**Status:** PROPOSED — accepted in principle under Craig's 2026-10-23 directive
("assume we are not building for our own PRs — millions in time, and
enterprise"; "no boss rule or doctrine should determine the outcome …
conflicting files must be updated upon decisions being made"). Execution is
staged and starts only after Craig orders the first host; each stage names the
doctrine it retires and is proven before the next starts.

**Decision in one line:** GateTest leaves the host it shares with Gluecron (and
Marco's jarvis platform) for its own Tallrig-managed hosts, split into a
stateless control plane, a sandboxed scan-execution plane and a hardened data
plane — because a multi-tenant scanner that runs untrusted customer code cannot
share a machine with other products' CI runners and still be sold to an
enterprise.

## 1. What is true today (measured; each row cites its evidence)

| Fact | Evidence |
|---|---|
| gatetest.io and gluecron.com resolve to ONE host, 66.42.121.161, which is also Marco's jarvis home (site medic) — three products, one blast radius | `getent hosts` 2026-10-23 (both → 66.42.121.161); `docs/HANDOFF.md` ("Box 161 … is both Marco's home and GateTest's") |
| Gluecron's CI runs from that same estate: 3 runners / 7 slots as of 2026-10-23 | `gluecron_ci_queue_status` 2026-10-23 21:55Z; whether every runner executes on 161 itself is NOT CHECKED (runner listing denied) |
| A Gluecron app deploy killed a GateTest gate run mid-flight | run `c0b01dc7`, conclusion `deploy_interrupted`, 2026-10-11 23:52:50Z, retried as run 51 |
| 10 of 122 modules — the browser-driven live-site modules — run nowhere on the hosted path | `website/app/modules/[slug]/availability.ts` BROWSER_MODULES (10); `src/core/config.js` "(needs the Tallrig worker)" ×10; 122 from `gatetest --list` |
| Scans already run through a queue + worker, not inside the request | `website/app/lib/scan-queue-store.js` claimNextJob (FOR UPDATE SKIP LOCKED); `/api/scan/worker/tick` ~2 min; `scan-worker.js` |
| Until this PR the Bible carried a "Serverless Architecture" checklist ("ALL scan work completes within function response") | `CLAUDE.md` §6 before this PR; `docs/ARCHITECTURE.md` "Serverless Rules (Vercel)" before this PR — both contradicted by the row above |
| Customer code is executed on the serving host with no per-scan sandbox | `website/app/lib/cli-engine-runner.js` execSync in a workspace dir on the box; deploy doctrine "build ON the box" |

The two doctrine rows are the measured proof that rules had drifted behind the
system; this ADR corrects the drift on purpose (and this PR rewrites both).

## 2. Target architecture

Three planes, each independently scalable, each on hosts that do nothing else.

**Control plane** — the Next.js app behind the Tallrig gateway. Stateless by
contract (no in-memory state across requests); sessions, queue and rate limits
live in Postgres/Redis. Scales horizontally: two hosts behind the gateway is
the HA shape, and nothing in the app may assume one process. From stage 4,
deploys are atomic artifact promotions — until then the single host still
builds from a git pull (the current doctrine, retired at stage 4).

**Scan-execution plane** — workers pull `scan_queue` rows and run each scan in
a disposable sandbox: one container per scan, ephemeral filesystem, CPU /
memory / wall-clock budgets per tier (Meter 3's budget tables extend to
compute), no platform secret inside the sandbox. **Runtime class is a host
decision Craig makes at order time:** gVisor (`runsc`) runs on an ordinary VM
and is the default; Firecracker microVMs need KVM (bare metal or nested
virtualisation) and are the stronger option if the ordered host class allows
it. **Egress policy — what a scan may reach:** the git host it was asked to
scan, the AI gateway, the scan's declared target origin for live-site and
WordPress modules (SSRF-guarded per `docs/ROADMAP.md` KI #57 — the hosted web
scan already fetches the customer's own site, and the 10 browser modules crawl
it by definition), and an allowlist of intelligence feeds the modules query
today (`api.osv.dev` for cve-feed, `api.wordpress.org` for the WP theme /
backup checks). Anything else is refused and reported "not checked", never
silently. Workers scale on queue depth and are sized so a quick scan stays
under 15 s and a full scan under 60 s (the Bible's targets; measuring them at
p95 per host is NEW with this ADR).

**Data plane** — Postgres as the system of record (on a data host with a
streaming replica and point-in-time backups; the Neon cutover already queued
becomes "move to the data host"), Redis for queue leases and locks, object
storage for reports/artifacts with per-tenant retention. Every row that can
belong to a customer carries `tenant_id`; customer source is never persisted
(existing policy, now enforced by the sandbox's ephemeral disk, not by promise).

**Platform services on their own hosts** — Gluecron's CI runners never share a
host with a customer-serving plane, in either direction. The medic (phase 1
shipped 2026-10-09, phase 2 queued as KI #119) plus the outside heartbeat
monitor are the health model; the pull-deploy contract stays, pointed at the
control-plane hosts.

**Enterprise posture (what a buyer's questionnaire asks), stated as it is
today:** tenant isolation at the sandbox and the row; an audit log whose schema
exists in code but whose production table is not yet created
(`docs/HANDOFF.md` — "missing"); secrets held by the secrets panel with the
master key in `.env.local` on the box today (`docs/ops/secrets-panel.md`: no
KMS/HSM) — a KMS-backed store is stage 3 work; SSO/SAML, region pinning per
tenant, a status page and SLOs with error budgets are stage 4. This is OUR
platform's posture; what GateTest SELLS is unchanged — the Bible's pricing
table records Craig's 2026-10-01 rule that no tier includes SOC 2 mapping or
pen testing, while `docs/HANDOFF.md` (2026-09-22) lists Compliance Evidence as
a later product; both are product decisions outside this ADR.

## 3. Stages, each with the doctrine it retires

| Stage | What ships | What it does and does NOT isolate | Retires / rewrites | Cost |
|---|---|---|---|---|
| 0 (now) | Shared host with Gluecron + jarvis | — | — | — |
| 1a | A dedicated GateTest host (Tallrig gateway, systemd), app + worker; Gluecron CI stays off it; **cutover rule:** at DNS flip the OLD host's worker tick and pull-deploy timer are STOPPED (no second deployment on the shared queue — `CLAUDE.md` cutover rule), then the old host is retired after a week of the new one serving | Isolates from Gluecron/jarvis deploys and CI load. Does NOT isolate: the Neon database (external until stage 3), the Tallrig gateway/API on box B (shared by all platforms), inbound Gluecron webhooks | `CLAUDE.md` deploy doctrine "shared bare metal" (→ "its own Tallrig-managed host"); `docs/ARCHITECTURE.md` host table; `docs/ops/off-github.md` box facts; `docs/deploy/JARVIS-WEB-DEPLOY.md` "never → a Tallrig box" (superseded in this PR) | one host; unpriced — Craig quotes the class at order time |
| 1b | The browser worker tier: a Playwright image + dispatch wiring for the 10 live-site modules on the new host | The 10 modules run hosted (code, not a purchase — labelled separately from 1a) | `website/app/modules/[slug]/availability.ts` "runs nowhere hosted" | engineering time |
| 2 | Per-scan sandbox on the worker host; egress policy above; compute budgets per tier; worker autoscale (second worker host) | Safe execution of untrusted code at volume; per-scan cost accounting (at 1M scans/month the margin is compute, not AI) | `CLAUDE.md` §6 serverless checklist and Forbidden #2 — DONE IN THIS PR; `docs/ARCHITECTURE.md` "Serverless Rules" — DONE IN THIS PR | + one worker host; unpriced |
| 3 | Data host: local Postgres + replica + PITR, Redis, object storage with retention; KMS-backed secrets | Durability, tenant-scoped retention; closes cutover item 1 (Neon) | `CLAUDE.md` cutover status item 1; deploy doctrine "PostgreSQL and Redis run locally on the box" (→ the data host); legal sub-processor list (Sync Rule: same commit) | + storage; unpriced |
| 4 | Second control-plane host; atomic artifact deploys; SSO; audit export (table created); status page; region-pinning design | Enterprise sales motion; HA | `CLAUDE.md` deploy doctrine "build ON the box from a git pull" (→ artifact promotion); `docs/ROADMAP.md` gains an enterprise section (none exists today) | + one host; unpriced |

Rule for every stage: **it is proven before the next starts** — the medic board
and the outside heartbeat read green on the new hosts, the SLO probes are
measured there, and nothing old is retired before a week of the new serving.
Host orders, DNS flips and secrets are Craig's hands (a fact about who holds
the accounts, not a design veto).

## 4. Why not the alternatives

- **Stay on the shared host and tune it.** Fixes nothing structural: a
  Gluecron or jarvis deploy or a CI surge still lands on customers, and
  customer code still runs unsandboxed on a host holding platform secrets.
- **Managed PaaS (Vercel-class).** Rejected 2026-07-14/23 ("zero old
  services") and still wrong: the scan plane needs a real container runtime
  and a browser, which serverless functions cannot provide — the "serverless"
  doctrine is the reason the 10 browser modules never ran hosted.
- **Kubernetes now.** The right shape at stage 4+, premature at stage 1:
  three planes on Tallrig-managed hosts give the isolation today; the sandbox
  contract (stage 2) is what carries over to any orchestrator later.

## 5. What changes in this PR

The Bible gains the standing rule that produced this ADR (rules serve the
outcome; a decision that outgrows a rule rewrites it in the same PR), Boss
Rule item 1 is reworded to match (design freely as an ADR; executing needs
the go), the "Serverless Architecture" checklist in `CLAUDE.md` and the
"Serverless Rules (Vercel)" block in `docs/ARCHITECTURE.md` are replaced by the
stateless control-plane rules with a pointer here, and
`docs/deploy/JARVIS-WEB-DEPLOY.md`'s "never → a Tallrig box" line is marked
superseded by stage 1a. The stage-1a runbook is the next PR after Craig
confirms the host order (the one physical dependency).
