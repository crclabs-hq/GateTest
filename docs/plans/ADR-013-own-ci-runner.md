# ADR-013: GateTest's own CI runner (`gatetest-ci-1`)

**Status:** PROPOSED, 2026-11-06. Design, the bootstrap script and its test ship in this PR. Ordering the box, minting the registration token and any DNS record are Craig's (Boss Rule 4, 5, 9); nothing here has been run on a real box.
**Relates to:** ADR-009 (own box, the pattern copied), ADR-010 (untrusted code never beside production secrets), `docs/ops/off-github.md` (where each workflow runs).

## Decision

GateTest runs its Gluecron CI on **a runner of its own: a dedicated box `gatetest-ci-1`**, registered to the `ccantynz` account on Gluecron. It is **not** `gatetest-1`: CI executes untrusted pull-request code, and a host that does that must never share a kernel, a disk or a credential with production. It holds no GateTest, Tallrig or Gluecron secret beyond a one-time registration token that is emptied after use.

## 1. What is true today (measured 2026-11-06, Gluecron MCP, runners listing and CI queue)

| Fact | Evidence |
|---|---|
| Account `ccantynz` has no runners of its own: `sharedLane: "used (no own runners)"`, `allowSharedOverflow: false` | `list_runners` |
| Every `ccantynz/gatetest` run competes for the shared pool: 7 slots, 3 executors, 16 runs queued at 14:35Z | `ci_queue_status` |
| The merge gate ("CI — merge gate") takes about 11 minutes | `.gluecron/workflows/ci.yml` header and run history |
| The publish workflow waited about 8 minutes to start | publish.yml run list |
| `publish.yml` run #4 died on a shared runner: `pthread_create: Resource temporarily unavailable` launching Chromium | run log |
| The merge contract needs a green gate on the exact head before any merge, and every merge to `main` is a production deploy (about 2 minutes) | `CLAUDE.md`, `docs/handoff/LEDGER.json` `mergeContract` |

Queue wait on a pool we do not control now sits in the critical path of every PR, every review and every deploy. We cannot fix the shared pool's thread limits, and `.gluecron/workflows/ci.yml` says it already works around a shared checkout.

## 2. The runner protocol (read from Gluecron source at commit `8f02ec1d`, 2026-11-06, read-only)

| Fact | Where |
|---|---|
| The runner agent is one TypeScript program run with Bun: `bun run src/runner-agent.ts`. It imports only Node built-ins (no database, no secrets) | `src/runner-agent.ts` header; `Dockerfile.runner` (`CMD`) |
| **Registration:** the agent POSTs `{registrationToken, url, name, labels, maxSteps}` to `${GLUECRON_URL}/api/runners/register` once, gets back `{runnerId, credential, dispatchToken}`, and writes them 0600 to `$RUNNER_STATE_DIR/registration.json`. A restart with that file intact needs no token | `register()`, `STATE_FILE`, `src/runner-agent.ts` ~lines 993-1060 |
| **Heartbeat:** every 30 s to `/api/runners/heartbeat`; a runner counts as online for 3 minutes after the last one; 401/403 means revoked | `heartbeat()`; `docs/ops/RUNNER-POOL.md` "How a customer like Tallrig starts its own runner" |
| **The app dials the runner, not the reverse:** the runner needs a public **https** address (`RUNNER_PUBLIC_URL`); plain http and private addresses are refused for an account runner; allow inbound 443 only from Gluecron's app address | `docs/ops/RUNNER-POOL.md` step 2; `src/lib/runner-address.ts` |
| **Token:** minted with `merjax_create_runner_registration_token` (or `POST /api/v2/runners/registration-tokens`), prefix `glrr_`, valid one hour, `labels` and `exclusive` options | `docs/ops/RUNNER-POOL.md` step 1 |
| **Labels and slots:** `RUNNER_LABELS` (plus `linux`/`x64` added by the agent) is what `runs-on:` matches; `RUNNER_MAX_STEPS` is the slot count the runner reports | `runnerLabels()`, `ADMISSION.maxSteps` |
| **Routing:** once an account has a runner, `runs-on: self`, `default`, `self-hosted` and `ubuntu-*` match any of its runners; its jobs never enter the shared queue; `allowSharedOverflow` (`PUT /api/v2/runners/settings`) lets them overflow to shared | `docs/ops/RUNNER-POOL.md` "Account-owned runners" |
| **One job per process:** `RUNNER_SINGLE_JOB=1` takes one job and exits after the app's cleanup, so a supervisor starts a fresh process; every checkout is deleted at `/cleanup` and a sweeper removes anything older than 2 hours | `SINGLE_JOB` in `src/runner-agent.ts`; `docs/ops/WARM-RUNNERS.md` |
| A job's own checkout is fetched with a per-repository, read-only, short-lived token; the box needs no repository credential | `docs/ops/RUNNER-POOL.md` "How it works" |
| The agent starts as, and refuses to run steps as, an unprivileged user; per-job cgroup limits need root and are left off here (`RUNNER_PER_JOB_LIMITS` unset) | `startIsolation()` |
| What a job expects on the runner: git, curl, Bun, Node 22, jq, python3, build tools, `postgresql` server binaries, the system libraries Chromium loads (no `--with-deps`, no root) | `Dockerfile.runner` toolchain layer; `scripts/ops/playwright-chromium.sh` header |

**Not verified:** that `RUNNER_SINGLE_JOB=1` behaves as the docs say on a bare-metal (non-container) systemd supervisor. The documented supervisor is Docker; this ADR uses systemd with `Restart=always`. Stage 1 proves it (section 5).

## 3. Target state

```
Gluecron app ──https:443 (ufw: Gluecron app IP only)──► Caddy ──127.0.0.1:3001──► runner agent (bun)
                                                                                    user gatetest-ci, one job, then exit
   Gluecron app ◄── heartbeat/registration (outbound https) ───────────────────────┘     systemd restarts it fresh
```

- **A box of its own.** Vultr, Ubuntu 24.04, built from git by `infra/ci-runner/bootstrap.sh`, same method as `scripts/new-box/bootstrap.sh` (ADR-009): it reuses `lib-harden.sh` (SSH keys only, ufw, fail2ban, sysctl, unattended upgrades, auditd, journald).
- **No production anything.** No GateTest vault, no `.env.local`, no database, no Tallrig or Gluecron credential, no deploy token. The only secret that ever touches it is the one-time registration token, typed on the box by Craig (`gatetest-ci-set-token`: read with echo off, written root-only, passed to the unit as a systemd credential, and **emptied after the runner has registered**). `tests/ci-runner-bootstrap.test.js` fails if the scripts name a production credential or print the token.
- **Unprivileged, sandboxed.** The agent runs as system user `gatetest-ci` (nologin, no sudo, no docker group) with `NoNewPrivileges`, an empty capability set, `ProtectSystem=strict` (writes only under `/var/lib/gatetest-ci` and a private `/tmp`), `ProtectHome`, kernel-tunable and cgroup protection, `MemoryMax=14G` with no swap (a runaway job is killed and reads as exit 137), and an explicit `TasksMax=16384` (the shared runner's `pthread_create` failure). Not set, on purpose: `MemoryDenyWriteExecute`, `RestrictNamespaces`, `PrivateDevices` (Node, Bun and Chromium need them). The Gluecron agent code is root-owned and pinned to a commit.
- **Ephemeral per job.** `RUNNER_SINGLE_JOB=1` plus `Restart=always`: each job gets a fresh process, a fresh `PrivateTmp` and an empty work directory; nothing one job leaves reaches the next.
- **Egress wall.** `infra/ci-runner/gatetest-ci-egress.nft` rejects, for the `gatetest-ci` uid only, every non-public range (cloud metadata, RFC 1918 and the Vultr private network, CGNAT, link-local, the box's own addresses, IPv6 ULA and tunnel ranges), identical to the scan worker's wall (ADR-010) except that loopback is allowed because the suite starts its own servers and a throwaway PostgreSQL on 127.0.0.1. The runner unit `Requires=` it (fail closed). The public internet stays open: jobs must reach Gluecron, the npm registry and Playwright's CDN.
- **Provides exactly what `ci.yml` needs:** Node 22.23.4 (same pinned, checksummed, signature-checked install as `scripts/new-box/bootstrap.sh`; a test fails if the pins drift), Bun 1.3.9 (npm tarball, pinned integrity hash), git, `postgresql-16` server binaries with no cluster and no service (jobs `initdb` their own, `GATETEST_REQUIRE_PG=1`), the Chromium system libraries (Ubuntu 24.04 `t64` names), jq, python3, build-essential, php-cli, age, rsync (parity with Gluecron's runner image toolchain layer). Playwright's Chromium itself comes from `scripts/ops/playwright-chromium.sh` per run, as today.
- **Front door.** Caddy (official apt repo), certificates by HTTP-01 (port 80 open; 443 restricted to the Gluecron app address, which Gluecron documents as 66.42.121.161 and which Craig confirms at order time). The hostname and the ACME contact are environment values, never literals in git.

## 4. Sizing (reasoning)

- **One job at a time, all cores, is the measured sweet spot.** Gluecron's own CI-throughput runners moved to one slot each after measuring that two 4-core jobs sharing a runner made each job run half its tests in parallel and wait for memory (`docs/ops/RUNNER-POOL.md` "One job per runner, all its cores", 2026-11-02). Our gate is the same shape: `tsc` and `next build` peak near 3.4 GB, the suite sizes its parallelism from the cores and memory it can see.
- **Per job:** 4 vCPU and about 8 GB comfortably (build 3.4 GB plus test workers at about 2 GB each).
- **Throughput:** at about 11 minutes per gate on a contended shared runner, and likely 8 to 9 on a dedicated one, a single slot clears about 6 gates an hour. The concurrency group retires queued runs for the same ref, so a burst of pushes to one PR is one run. A session with 4 to 6 PRs in flight queues behind itself for up to an hour at one slot, which is still better than an unbounded shared pool, and `allowSharedOverflow: true` (stage 3) sends the excess to the shared pool.
- **Recommendation: stage 1 is 4 vCPU / 16 GB / 180 GB NVMe, `RUNNER_MAX_STEPS=1`** (Vultr High Frequency class, `vhp-4c-16gb-amd`: confirm the class name on the order page). 16 GB, not 8, so the job, the kernel's page cache for `node_modules` and a Chromium launch never fight for memory. **Stage 3 resizes to 8 vCPU / 32 GB with `RUNNER_MAX_STEPS=2`** only if measured queue wait justifies it (two jobs of 4 vCPU and 16 GB each). A second 4-vCPU box is the alternative if a single box becomes the single point of failure.

## 5. Staged execution

| Stage | What | Retires | Proof |
|---|---|---|---|
| 0 | This PR: ADR, `infra/ci-runner/`, `tests/ci-runner-bootstrap.test.js` | nothing | the test, the quick self-scan |
| 1 | **Craig:** order the box, give the session its hostname. Run `bootstrap.sh`. **Craig:** mint a registration token, type it on the box with `gatetest-ci-set-token`. Register with `labels: "linux,gatetest-ci"`, not exclusive | nothing yet: the shared lane is still `used (no own runners)` until the first registration; from then on `ccantynz` jobs wait for this runner only | `list_runners` shows `online: true` within 30 s; a PR's job log says `job placed on runner <id> (own checkout)`; `Runner facts` step shows Node 22, bun, 14 GB cgroup, nproc 4 |
| 2 | Run the merge gate, publish and the nightlies on it for a week; compare wall-clock and queue wait with the shared numbers above; prove `RUNNER_SINGLE_JOB=1` restarts cleanly under systemd and that Chromium launches without `pthread_create` errors | the 8-minute start wait and the pthread failure for `ccantynz` | gate green with `GATETEST_REQUIRE_PG=1`/`REQUIRE_BROWSER=1` (no skipped test); median start wait under a minute |
| 3 | **Craig:** `allowSharedOverflow: true` (`PUT /api/v2/runners/settings`); resize or add a box only if stage 2 shows a queue | the risk of an offline own runner blocking every merge: jobs overflow to shared instead of waiting | with the runner stopped, a run still starts on the shared pool |
| 4 | Record the runner in `docs/ops/off-github.md` and the ledger; mark the shared-pool dependency retired | the "Gluecron's runners cost us nothing per minute" assumption in the `ci.yml` header (it now costs one box) | doc-truth and docs tests |

Rollback at any stage: `merjax_revoke_runner` (dispatch stops at once, jobs return to the shared lane) and destroy the box; nothing else depends on it.

## 6. Cost (estimate, not a quote: re-read the price on the order page)

| Item | Per month |
|---|---|
| `gatetest-ci-1`, 4 vCPU / 16 GB, bandwidth included | about $96 |
| Stage 3 resize, 8 vCPU / 32 GB, only if measured need | about $190 |
| Gluecron runner: no per-minute charge | $0 |

For comparison `gatetest-1` is the 2 vCPU / 4 GB class (ADR-009). The runner costs roughly four times it, and buys the removal of queue wait from every merge. CLAUDE.md: Craig picks the class.

## 7. Risks and what each control costs

- **Workflow secrets cross the link.** Gluecron substitutes a workflow's own secrets into its steps before sending them to the runner (`docs/ops/RUNNER-POOL.md`, Security notes), so a workflow that uses a secret (`publish.yml`'s `NPM_TOKEN`) will place that secret on this box for the duration of the step. Accepted because the box is single-purpose, holds nothing else, the egress wall protects the private network, and the secret exists only for tag-triggered, owner-initiated runs; revisit if a workflow with a production secret is ever triggered by an untrusted ref.
- **A job can read the runner credential.** Jobs run as the same user as the agent (`gatetest-ci`), so a job can read `$RUNNER_STATE_DIR/registration.json`, the saved runner credential. A malicious pull request could therefore exfiltrate it, within whatever the egress wall allows to leave the box. Mitigations available: the egress wall itself; rotating the credential by revoking the runner in Gluecron and registering a new one with a fresh token; and, as a later stage, running jobs under a different user from the agent. Not redesigned here; the one-job-per-process and single-purpose-box controls bound the exposure.
- **A stale or revoked token must not loop.** With `Restart=always`, a refused registration restarted the unit every 2 s. The unit now has `RestartSec=30` and `StartLimitIntervalSec=600` / `StartLimitBurst=5` (in `[Unit]`): after five failed starts in ten minutes it stays failed and shows in `systemctl --failed`, until `systemctl reset-failed` after a new token is placed. `tests/ci-runner-bootstrap.test.js` pins both.
- **A single runner is a single point of failure** until stage 3's overflow. Mitigation: stage 3, and the box is rebuilt from git in minutes.
- **Public HTTPS port that executes shell.** The agent refuses a request without its dispatch token (derived from Gluecron's key), Caddy sits in front, the firewall admits only Gluecron's address on 443, and the agent runs unprivileged with no production credential. Port 80 stays open to the internet for certificate issue only.
- **The agent is a pinned commit of Gluecron's source**, never a branch; updating it is a reviewed change to `AGENT_SHA`.
- **Duplicated Node pin.** `bootstrap.sh` repeats `scripts/new-box/bootstrap.sh`'s Node install block; the test fails on drift. Follow-up when that file is free: extract it to a shared `lib-node.sh` (Doctrine #4).

## 8. Alternatives rejected

- **Run the runner on `gatetest-1`.** Rejected: untrusted PR code beside the production database, vault master key and deploy credentials. ADR-010's whole premise.
- **Keep the shared pool and add retries.** Rejected: does not fix queue wait or the thread limit, and the next stalled merge is a day lost.
- **Docker-based runner (Gluecron's documented path).** Rejected for now: installing Docker needs `curl | sh` or another apt source, and a container gives no isolation that a one-job systemd unit with an egress wall and a dedicated box does not. Revisit if a job needs rootless docker (the `docker-build` workflow is blocked on a `docker` label, `docs/ops/off-github.md`); that is a separate label and unit.
- **Hosted runner services (other CI vendors).** Rejected by the deployment doctrine: no third-party build pipelines.
- **An exclusive (label-only) runner.** Rejected for stage 1: the point is that `runs-on: self` lands here. Exclusive remains an option for isolating a heavy or untrusted workflow later.
- **Per-job VMs.** Larger design (Gluecron `docs/ops/VM-HOST.md`); a candidate once PR volume or untrusted contributors justify it.

## 9. Steps that need Craig's hands

1. **Order `gatetest-ci-1`**: Vultr, Ubuntu 24.04, 4 vCPU / 16 GB class; add his SSH public key at order time (the script refuses to run without a key for root, as in ADR-009). Give the session the hostname only, never the address.
2. **A DNS A record** for the runner's public hostname (his registrar; Boss Rule 4). The hostname is passed to the script as `SITE_HOST`; no literal is committed.
3. **Confirm Gluecron's app address** for the 443 firewall rule (`GLUECRON_APP_IP`; the docs name one, 2026-11-06) with the Gluecron session.
4. **Run the script** on the box as root from a `git archive` of this branch: `SITE_HOST=… ACME_EMAIL=… GLUECRON_APP_IP=… bash infra/ci-runner/bootstrap.sh`.
5. **Mint a registration token** (`merjax_create_runner_registration_token`, owner `ccantynz`, labels `linux,gatetest-ci`) and **type it on the box**: `sudo gatetest-ci-set-token`. The token flows keyboard to box, never through chat, a file in git or an agent's context; it is valid for one hour and is emptied from the box once the runner registers.
6. **Stage 3 only:** set `allowSharedOverflow: true`.
