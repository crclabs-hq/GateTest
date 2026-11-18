# ADR-023: Supply-chain detonation (run a new dependency in a walled VM, record what it does)

**Status:** PROPOSED, 2026-11-19. Design only; no code, box or feed ships in this PR. Stage 0 is authorized to build on merge (it needs nothing of Craig's). Stages 1 to 3 wait on the box and any paid feed (section 10).
**Plan item:** GT-F.163 in `docs/plans/build-plan.json`.
**Relates to:** ADR-010 (untrusted code never beside production secrets), ADR-013 (own CI runner: the same isolation pattern, a dedicated box), ADR-009 (own box, built from git), ADR-021 (rule standing; a detonation verdict is a rule with a standing), ADR-022 (consented exploit proof, the other active-probe capability; this ADR needs no target owner's consent because the code under test is a public package, not someone's site). Doctrine 1, 2, 3, 6, 16.

## Decision

When a pull request adds or bumps an npm or PyPI dependency, GateTest **installs that exact package version inside a throwaway, network-walled microVM and records what it does at install time and import time**: files read and written, processes spawned, network attempts, environment-variable reads. The behaviour profile is scored against known-malicious patterns and returns one of three states: **clean**, **malicious**, or **not checked**. The verdict is cached by `ecosystem:name@version` plus the artifact's integrity hash, so each version detonates once for every customer. It is built in four stages; Stage 0 needs no VM.

## 1. What is true today (measured 2026-11-19 on `origin/main` at `9ef8a9441`, by reading the files named)

| Fact | Evidence |
|---|---|
| There is **no module registered as `supplyChain`**. The supply-chain checks live in `src/core/supply-chain/` and run inside the `dependencies` module (`src/modules/dependencies.js`, which imports `typosquat`, `install-scripts`, `lockfile-drift` and `policy`) | `ls src/core/supply-chain`; `src/modules/dependencies.js` lines 29-33; `grep -n sbom src/core/registry.js` shows `sbom` registered at line 62 and no `supplyChain` key |
| Install-script heuristics exist but read **only packages already on disk in `node_modules`**: they flag `preinstall`/`install`/`postinstall` hooks shaped like pipe-to-shell, eval of a decoded blob, a large base64 blob, or a network client plus a credential read. Nothing is installed or executed | `src/core/supply-chain/install-scripts.js` header |
| The `dependencies` module says of itself: zero network calls, pattern and heuristic only, and prints `dependencies:advisories:not-checked` so a clean result is never read as an advisory scan | `src/modules/dependencies.js` header and line 92 |
| Known-malicious-package advisories (OSV `MAL-` ids) are matched by `src/modules/cve-feed.js`, which is **not registered**, so they are not checked today | `src/modules/dependencies.js` header comment |
| Typosquat check is offline against a dated list of popular names | `src/core/supply-chain/typosquat.js`, `popular-packages.json` |
| Lockfile parsing exists in three places: `lockfilePackages`/`manifestPackages` in `policy.js` (the policy and drift checks), the drift checkers for npm, yarn and pnpm in `lockfile-drift.js`, and `sbom.js`, which parses npm/yarn/pnpm, `requirements.txt`/`Pipfile.lock`/`poetry.lock`, `go.sum`, `Cargo.lock` and `Gemfile.lock` into a CycloneDX 1.4 SBOM with PURLs | `src/modules/sbom.js` `_parseNpm`, `_parsePython`, `_parseCargoLock`; `src/core/sbom-cyclonedx.js` |
| `sbom.js` has its own parsers beside `policy.js`'s: two answers to "which packages does this lockfile pin" (Doctrine 4) | the two files above |
| The `security` module owns network CVE lookups (known vulnerabilities); nothing in the tree observes what a package **does** | `src/modules/dependencies.js` header |
| `gatetest-ci-1` (ADR-013) is designed, not run: no box exists that executes untrusted code today | ADR-013 status line; `docs/ops/blocking-on-craig.json` |

The gap, stated plainly: today a PR that adds `left-padd@1.0.0` carrying a fresh credential stealer with no advisory yet passes every GateTest check except a possible typosquat match and an install-script regex. Nothing installs it and looks.

## 2. Target state

For each dependency change in a PR (a manifest or lockfile diff against the base), the engine resolves the **set of added or changed `(ecosystem, name, version, integrity)` tuples** from the one lockfile parser (section 6), asks the verdict store for each, and for any miss queues a detonation job. The PR comment and the JSON report carry, per tuple:

- `clean` with the profile summary and the detonation date;
- `malicious` with the matched pattern ids and the evidence (the file path read, the host contacted, the process spawned), blocking at error severity once the rule has standing (ADR-021);
- `not checked` with the reason (queue full, unsupported ecosystem, detonation timed out, box unreachable, artifact fetch failed). **Never rendered as a pass** (Doctrine 1 and 6). A merge is not blocked by `not checked`; the comment says so in plain words.

Transitive additions (new packages that appear in the lockfile because a direct dependency bumped) are detonated too: most real attacks arrive through them. A cap per PR (default 25 new tuples, ordered direct first) bounds cost; tuples past the cap report `not checked: over per-PR cap`.

What is recorded, in a fixed schema (`profile.v1`):

| Signal | How it is captured | Malicious-pattern examples |
|---|---|---|
| Files read | kernel audit events inside the guest (open/openat paths) | reads of `~/.ssh/*`, `~/.aws/credentials`, `~/.npmrc`, `~/.pypirc`, `.env*`, browser profile directories, shell history, keychains, `/proc/*/environ` |
| Files written | same | writes to `~/.bashrc`, `~/.profile`, cron or systemd locations, `~/.ssh/authorized_keys`, other packages' directories |
| Processes spawned | process-exec events with argv | shell spawned by an install hook, `curl`/`wget` piped to a shell, `chmod +x` of a fresh download, a compiler or interpreter fetched at install time with no build reason |
| Network | the sinkhole's DNS and connection log (section 4): name queried, port, bytes the guest tried to send | any connection to a non-registry host at install time, a DNS query carrying encoded data, a beacon, a connection to a raw IP |
| Env-var reads | an instrumented runtime shim plus the exec-event environment | enumeration of the whole environment, reads of token-shaped names (`*_TOKEN`, `*_KEY`, `AWS_*`, `NPM_TOKEN`) by a package that has no reason to |

The guest is **seeded with canary credentials**: fake files at `~/.ssh/id_ed25519`, `~/.aws/credentials`, `.env` and a fake `NPM_TOKEN` in the environment, each unique to the detonation. A package that reads or transmits a canary is a high-confidence signal that needs no judgement about intent. The canaries are fabricated by the runner for each run; no real secret is ever on the box.

The verdict is a function of the profile alone, produced by a deterministic scorer (rule table with ids, no model in the loop). A model may explain a profile to the reader; it never decides it (Meter 3, Doctrine 16).

## 3. Staged execution

Each stage is its own PR or series of PRs and ships its own control pairs.

### Stage 0: static install-script heuristics on the registry artifact, no VM (authorized, needs nothing of Craig's)

Today the heuristics see only `node_modules`, which a PR scan rarely has. Stage 0 fetches the **published artifact** (npm tarball, PyPI sdist/wheel) by integrity hash from the public registry, in the scan worker, **never executing it**, unpacks it to a size-capped temp directory, and runs `install-scripts.js` plus new PyPI equivalents (`setup.py` and `pyproject` build hooks, `.pth` files, which run on every interpreter start) over it. This is the first measurable improvement and produces the scoring table, the verdict type, the cache key and the control-pair corpus that Stage 1 reuses.

- Three-state result from the start: `clean` here means "no static malicious shape found", labelled **static only**, never "safe". The comment says detonation did not run.
- Fetch safety: registry hosts allow-listed, the integrity hash from the lockfile must match the downloaded bytes (a mismatch is itself a finding: registry or lockfile tampering), zip-bomb and path-traversal-safe extraction with a total-bytes cap.
- Retires: nothing yet. Adds: `src/core/supply-chain/artifact.js`, the PyPI hook rules, the profile and verdict types, the shared lockfile-tuple resolver.
- Wired into the `dependencies` module as new rule ids; no new module and no module-count change (a new module would trigger the Sync Rule counts; the capability is a rule family inside `dependencies`, decided here, see section 7).

### Stage 1: one sandbox box, npm and PyPI detonation (waits on the box; section 10)

A dedicated box, `gatetest-detonate-1`, runs one microVM per detonation. The scan worker enqueues a job (Postgres queue, same pattern as `scan_queue`; no in-memory state); the box's agent pulls it, boots a fresh guest from a read-only image, runs the install and an import of the package's entry points under a hard wall clock (default 120 s), collects `profile.v1`, destroys the guest, and posts the profile back. Verdicts are computed by the scorer in the control plane, not on the box.

- Install runs with the ecosystem's real tools: `npm install --ignore-scripts=false` (hooks on, that is the point) and `pip install` of the exact version, plus a generated import of the module in a second process to catch import-time behaviour, plus `node -e require(...)`/`python -c import ...` for each declared entry point.
- Retires: nothing. Needs: the box, the guest image build, the agent, the queue table (a migration under ADR-003), the PR comment section.
- Gate to leave Stage 1: the precision method (section 5) passes at its thresholds, the escape drill (section 4) passes, and a week of shadow mode (verdicts recorded, never shown as blocking) matches the corpus.

### Stage 2: shared verdict cache and a public feed

- The cache key is `(ecosystem, name, version, integrity)`. A given version detonates once for all customers; the verdict row holds the profile, the scorer version, and the date. A new scorer version re-scores stored profiles without re-detonating; a changed behaviour class triggers a re-detonation of a sample.
- The cache holds **no customer data**: a tuple that exists on a public registry is public by definition. A private-registry or git-URL dependency is never sent to the shared box or cache: it reports `not checked: private source` (Doctrine 6), or runs only in a per-customer scope if a later ADR adds one.
- A **public feed** (read-only, unauthenticated, rate-limited, JSON plus a human page) lists verdicts of `malicious` with their evidence and the scorer version, so the registry maintainers and other tools can use it. Feed rules: a `malicious` entry is published only above the precision threshold of section 5, carries a dispute address, and is withdrawn on a confirmed false positive. Reporting a malicious package to its registry's security team is a manual, human step at first.
- Retires: the per-PR detonation cost for any version already seen. Adds: store, migration, feed route, `/feed` page. Public copy stays vendor-neutral.

### Stage 3: PyPI hardening, then crates

PyPI is in Stage 1 for install and import; Stage 3 adds the PyPI-specific surface (sdist `setup.py` builds that need a compiler, wheels with native code, `.pth` autoloads) to the scorer, then **crates.io**: `build.rs` and procedural macros run at compile time on the developer's machine, so the detonation is `cargo build` of a one-line crate that depends on the package. Go modules, RubyGems and Composer come after, each only when its control pairs exist. An ecosystem without control pairs reports `not checked: ecosystem unsupported`.

## 4. Isolation design

The code under test is **hostile by assumption**. The design rule is the one in ADR-010 and ADR-013: untrusted code never shares a kernel, a disk or a credential with anything of ours.

- **A microVM per detonation, not a container.** Firecracker (KVM, minimal device model, its own guest kernel) is the chosen primitive; gVisor (a user-space kernel in front of a container) is the fallback if the provider's instances cannot offer nested virtualisation, accepted at the cost of a larger shared-kernel attack surface (recorded as a risk, section 8). A plain container is rejected: a shared kernel is the escape surface.
- **A dedicated box**, `gatetest-detonate-1`, separate from `gatetest-1` and from `gatetest-ci-1`. Bare-metal or an instance type with KVM exposed; built from git by a bootstrap script like `scripts/new-box/bootstrap.sh` and ADR-013's runner bootstrap.
- **No credentials on the box.** No GateTest, Tallrig or Merjax secret, no database URL, no registry token, no cloud API key, no SSH key to anything. The box reaches the control plane over one outbound channel carrying a **per-job, single-use, expiring token** that can only fetch the job spec and post the profile. The queue is pulled by the box; nothing dials in except the operator's SSH, from a pinned address.
- **No data of ours in the guest.** The guest image holds the runtimes and the canaries and nothing else. The package is fetched by the host from the public registry and handed to the guest as a read-only block device, with its integrity hash checked first. No repository content and no customer code enter the guest: only the package under test.
- **Egress recorded and sinkholed, never open.** The guest's only network interface is a host-side tap into a network namespace with no route out. A **sinkhole** answers every DNS query with a controlled address and accepts every TCP/UDP connection on a recording listener, logging name, port and the first bytes the guest sent; none of it is forwarded. The package registry is served from a **local read-only mirror** (the pre-fetched artifact plus its dependency closure resolved at fetch time), so install works with no real network. Where a package needs a dependency not in the closure, that is itself recorded and the install fails closed (`not checked: could not resolve offline`), it does not fall through to the internet.
- **Sinkhole truthfulness is itself tested**: a control package that connects to a known address must show up in the log (a probe reporting silence needs its own positive control, Doctrine 3). If the control does not appear, every verdict from that box is `not checked`.
- **Ephemeral and resource-capped.** Fresh guest per job, destroyed after, no persistent disk; CPU, memory, disk, process-count and wall-clock caps; a guest that exceeds a cap yields `not checked: resource cap`, never `clean`. No snapshot is reused between jobs.
- **Timing and evasion.** Malware may sleep, check for a virtual machine or a missing real network, or only act on a date. The profile records "no behaviour within the window", and `clean` is worded for what it is: *no malicious behaviour observed under these conditions*. The scorer treats evasion signals (VM and sandbox fingerprinting reads, long sleeps beyond the install window, reads of the system clock followed by a branch) as a finding of its own at warning, and the date-bomb limit is stated in the report, not hidden.
- **Escape drill before any customer-visible verdict:** a harness package (written by us, harmless) attempts the classic escapes and reaches, from inside the guest: the host's metadata endpoint, the host's other namespaces, the control-plane address, a write to the read-only mirror. The drill must observe zero success. It is rerun on every change to the image, the kernel or the network setup, and on a schedule.

## 5. Precision method

A verdict that blocks a customer's PR is a rule with a measured precision (Doctrine 2, 16, ADR-021). The corpus rules:

- **Control pairs for every pattern (Doctrine 3).** For each malicious-pattern rule id: a *firing* case (a package whose behaviour matches) and a *quiet* case beside it (a legitimate package doing the nearest benign thing). Examples of benign neighbours that must stay quiet: `node-gyp rebuild` spawning a compiler, `esbuild` and `sharp` downloading a platform binary from their own release host (a known-downloader list with its evidence, as `install-scripts.js` already keeps), `husky` writing `.git/hooks`, `puppeteer` downloading a browser, a package reading `HOME` to find its cache, `pip` building a wheel with `gcc`.
- **Malicious side comes from publicly documented incidents, by name only.** The corpus manifest lists each case as `{ecosystem, name, version, source}` where `source` is the public advisory or write-up (an OSV `MAL-` advisory id, a registry takedown notice, or a published incident analysis), for example the 2018 `event-stream`/`flatmap-stream` incident, the 2021 `ua-parser-js` and `coa`/`rc` hijacks, the 2021 `colors`/`faker` sabotage, the 2022 `node-ipc` protestware, the 2023 and 2024 PyPI typosquat campaigns documented by registry and vendor reports, and the 2025 npm "Shai-Hulud" self-propagating worm. The final list and each citation are fixed when the corpus is built and checked then, not recalled now (**unverified here**: dates and package details above are from memory and must be verified against each advisory before they enter the manifest).
- **Never download live malware into the repo.** The repository carries the manifest (names, versions, hashes, citations) and **synthetic reproductions written by us** that exhibit the same behaviour class (read a canary, spawn a shell, beacon to the sinkhole) with no real payload, no real C2 address and no obfuscated sample. The real artifact is fetched at run time **by the detonation box only**, from the registry mirror where the registry still serves it (most remove malicious versions, so many cases exist only as synthetic reproductions plus the advisory text), straight into the guest, never to a developer laptop, a CI runner or git. Where a registry has removed the artifact, the case is run from the synthetic reproduction alone and labelled so.
- **Benign side is measured on code we did not write (Doctrine 2).** The top N most-downloaded npm and PyPI packages (N fixed at corpus build, starting 1000 each) plus a rolling sample of recently published versions are detonated; **every** `malicious` verdict on that set is a false positive until a human shows otherwise. The ceiling on false positives is zero at error severity, and it ratchets down only.
- **Standing (Doctrine 16):** a pattern rule blocks only while its judged precision lower bound is at least 0.95 over the corpus; below 0.80 it reports `not checked`; telemetry can demote but never promote; the canary-read and the canary-exfiltration rules are exempt from demotion to `not checked` only by having a recall and precision measured at the same thresholds, not by decree. Standing numbers are published in the ADR-021 file, not typed here.
- **Recall is reported honestly:** the corpus yields a recall figure per behaviour class; an unlisted class is "not measured", and the public copy claims only what the corpus shows.
- **Determinism:** the same profile always yields the same verdict (scorer is pure); detonation itself is non-deterministic, so the stored profile is the artefact of record and re-scoring is reproducible from it.
- **Drift:** a nightly job re-detonates a sample of cached `clean` versions and the control set, so a change in the guest image or registry behaviour shows up as a diff, not as silent decay.

## 6. One definition, imported (Doctrine 4)

- The dependency tuple resolver (added/changed packages from a lockfile or manifest diff) becomes **one** module, `src/core/supply-chain/tuples.js`, which `policy.js`, `lockfile-drift.js` and `sbom.js` import. Today `sbom.js` carries its own parsers beside `policy.js`'s (section 1); converging them is a Stage 0 task, with `sbom.js`'s output unchanged (CycloneDX diff test).
- The profile schema, the scorer's rule ids and the verdict type live in one file each and are imported by the engine, the website comment code and the feed.
- The registry host allow-list lives with the artifact fetcher and is imported by the detonation agent.
- Counts and corpus numbers are generated by script into a JSON file, never typed into copy (Doctrine 7).

## 7. Surfaces (Sync Rule) and decisions recorded

- **Decision: a rule family inside `dependencies`, not a new module.** It keeps the module count (124) and every count in copy unchanged. If detonation later grows its own file set, a new module follows the `new-module` skill in its own PR.
- **Decision: PR-scoped and cached, not a continuous scan of all dependencies.** Detonation runs on dependencies a PR adds or bumps (ADR-020's diff scoping) and on a first scan of a repo for its direct dependencies only; the shared cache makes the common case free.
- **Where it runs:** the hosted scan worker enqueues; the Action and CLI can request a verdict from the cache by tuple (read-only, free for public packages once the feed exists) and otherwise print `not checked: detonation not available here`. The detonation box is never reachable from a customer's runner.
- **Tier placement is Craig's (Boss Rule 2):** whether detonation is in Scan + Fix and Forensic, a Continuous add-on, or free for public repos is a price decision. Stage 0 rules ship in `dependencies` wherever that module already runs. Detonation (Stage 1 and later) ships behind a flag, off for customers until the tier is set.
- **Marketplace App permissions:** no new GitHub API call or webhook event is planned (the PR comment path exists); if that changes, `src/core/github-app-permissions.js` changes in the same commit.
- **Public copy is vendor-neutral and factual:** it describes behaviours observed, never a model or vendor name, and states the limits (date bombs, sandbox evasion, private sources unsupported).
- **Doctor (`src/core/doctor.js`):** a check that the detonation endpoint is reachable and its sinkhole control passed, so a customer sees `not checked` for the right reason.

## 8. Risks

| Risk | Handling |
|---|---|
| Guest escape (the whole point of the box is to run hostile code) | microVM, no credentials, dedicated box, nothing of ours in the guest, escape drill, kernel and Firecracker patched on the Doctrine 15 clock; blast radius is one throwaway box with nothing on it |
| gVisor fallback has a weaker boundary | recorded; used only if KVM is unavailable, with the box still credential-free and isolated |
| False positive blocks a customer's merge | zero-FP ceiling on the benign set, standing gate (ADR-021), `not checked` below standing, a dispute route, per-finding evidence |
| False negative (date bomb, VM-aware malware, payload fetched later) | stated in every report; evasion signals scored; `clean` worded as "none observed"; the product claim never says "safe" |
| Registry rate limits or takedowns | the mirror and shared cache; a missing artifact is `not checked` |
| Abuse of the feed against a maintainer | publish `malicious` only above threshold, with evidence, dispute address, withdrawal on confirmed error |
| Cost runaway from a PR adding hundreds of packages | per-PR cap, queue depth cap, the cache, a daily detonation ceiling that says `not checked` at the ceiling (the Meter 3 pattern) |
| Legal: detonating third-party code | public registry artifacts, run for analysis in isolation; counsel review of the feed wording is Craig's (Boss Rule 4) |

## 9. Cost (an estimate, not measured; nothing was run)

- **Stage 0:** engineering only; registry downloads are small and cached. No new running cost.
- **Stage 1 box:** one KVM-capable machine, comparable to the ADR-013 runner. Estimated **USD 100 to 250 a month** on a cloud instance with nested virtualisation, or more for bare metal; unverified, to be priced by Craig from the provider's current list when ordering. A detonation is a guest boot plus an install under a 120 s cap, an estimated 20 to 60 s of one core in the common case, so one box does on the order of a few thousand detonations a day. At typical PR volumes the shared cache means most tuples are free after first sight.
- **Stage 2:** Postgres rows (a profile is a few KB) and the feed's bandwidth, negligible against the box.
- **Paid feed:** none required by this design (section 11). If Craig later buys one it is a cross-check, not a dependency.
- **No model cost** in the verdict path.

## 10. Steps that need Craig's hands (Boss Rule 1 and 2; to be written to `docs/ops/blocking-on-craig.json`)

1. **Order the box** `gatetest-detonate-1` on an account with KVM or nested virtualisation, at the provider and size chosen with the price above; give it no GateTest secret. (Account and box, Boss Rule 1.)
2. **Type the one-time agent token on the box** (keyboard to the box, never through chat) and add the pinned operator SSH address.
3. **Decide the tier** detonation sits in and its price, if any (Boss Rule 2), and flip the flag. Until then it stays dark.
4. **Any paid threat feed** (Boss Rule 2), only if Craig wants one as a cross-check.
5. **Wording of the public feed's terms and dispute process** (Boss Rule 4).

Everything else, including Stage 0 in full, the bootstrap script, the guest image recipe, the scorer, the corpus and the escape drill harness, is built without his hands.

## 11. Alternatives rejected

- **Buy a malicious-package feed and match against it.** Rejected as the core: a feed only knows what someone already found, which is the same window Snyk-style advisory matching has; the product value is catching the **unknown** package at the PR. A feed is also a recurring cost and a dependency on another party's coverage and licence. It remains a possible cross-check (section 10, item 4). Enabling the unregistered `cve-feed.js` for OSV `MAL-` ids is a separate, free, built-capability turn-on (Built means on) and is **not** a substitute; it should be done on its own in its own PR.
- **Static analysis only (Stage 0 forever).** Rejected as the end state: obfuscation, staged payloads fetched at run time, and behaviour that depends on environment defeat regex shape matching, and a static `clean` over-claims. Kept as Stage 0 because it is cheap, immediate and feeds the corpus, and because it covers the case where detonation is `not checked`.
- **Run installs in a container on `gatetest-ci-1` or the production box.** Rejected: shared kernel, and ADR-010 and ADR-013 forbid hostile code beside anything that holds a credential.
- **Open network with monitoring.** Rejected: a real exfiltration or a real C2 call would reach the real internet from our address. Sinkholing records the same intent without the harm.
- **A hosted third-party sandbox service.** Rejected for now: it moves hostile-code execution and package data to another party, adds a per-run cost that scales with customers, and gives up the shared verdict cache as our own asset. Revisit only if the box proves operationally too costly.
- **Detonate every dependency on every scan.** Rejected: cost scales with repo size, not change size; the PR-scoped plus cached design gives the same coverage of what is new.

## 12. Competitive note

Advisory-matching tools (Snyk is the example) tell you a version has a **known** vulnerability or a catalogued malicious entry; they are blind to a package that was published an hour ago. Socket.dev is the comparable product: it analyses package behaviour and install scripts and flags suspicious packages before an advisory exists. Our differences, to be claimed only once measured: a PR-time verdict inside the one gate with the other 124 modules, behaviour recorded in a real guest against canary credentials rather than static signals alone, a public verdict feed, and a precision method published with its ceilings. Whether our coverage matches Socket's is **unknown and will not be claimed until the corpus says so**. No public copy names any competitor's weakness without a measured proof source.

## 13. Testing and rollback

- Stage 0: control-pair unit tests per rule (firing artifact fixture and quiet neighbour), the CycloneDX output unchanged after the tuple-resolver refactor, the corpus benign run, the real-world precision run, the quick self-scan.
- Stage 1: the escape drill, the sinkhole positive control, shadow mode for a week, the corpus at its thresholds, the queue and the cap under load.
- Rollback: the flag turns detonation off and every tuple reports `not checked: detonation disabled`; verdicts already cached stay readable. Stage 0 rules are demoted through the standing file, not removed. Destroying the box loses nothing but throwaway guests.
- Nothing here touches users' data, Stripe, DNS or another platform's production data.
