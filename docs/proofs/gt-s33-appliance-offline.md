# GT-S.33a: Appliance offline boot-and-scan proof (zero egress)

Measured 2026-12-12 on the build Mac (Docker Engine 29.9.2 via Colima, linux/arm64 VM), branch `feat/gt-s33-appliance-offline`, base `origin/main` 05fdd3254.

## Systemd unit location (decision)

The unit stays at `infra/appliance/gatetest-appliance.service`; it is not moved into `infra/appliance/systemd/`. It is read by `infra/appliance/install.sh`, `scripts/build-airgap-bundle.mjs`, `scripts/verify-m3-surfaces.mjs`, `tests/sovereign-demo.test.js`, `tests/sovereign-airgap-appliance.test.js` and `tests/sovereign-airgap-bundle.test.js`, and the air-gap bundle layout fixes `appliance/gatetest-appliance.service`. A move would edit files outside this row's scope. Every `infra/` path is a G1 zero-touch zone (`scripts/enforce-goal-guardrails.mjs`), so no file under it was edited (a README there was tried and BLOCKED). The decision is recorded here and pinned by `tests/appliance-systemd-location.test.js`. The `GT-S.33` row at `docs/plans/build-plan.json` is corrected in this PR to name the flat unit path. `docs/MASTER_BUILD_PLAN.md` M3.1 (line 122) still lists `infra/appliance/systemd/**`; it is an immutable governance file (G4:IMMUTABLE blocks edits) and needs Craig's hand, so that line is a named follow-up. The `GT-S.33` row stays open: it also covers the website line-count ratchet (197,527 toward 40,000), which this PR does not touch.

## Method

1. `docker build -f infra/appliance/Dockerfile .` (built under `lockf -k ~/.claude/goal-state/heavy.lock`; image 426 MB). Build succeeded.
2. A thin fixture image (`FROM` the appliance, `COPY` a 2-file fixture to `/work` and a probe script to `/opt/probe.js`). Bind mounts from the host did not reach the Colima VM (first attempt scanned 0 files and said so), so the fixture is baked into an image layer.
3. Every run uses `--network=none --read-only --tmpfs /tmp:rw,noexec,nosuid,size=256m --cap-drop ALL --security-opt no-new-privileges`, each wrapped in `timeout`. A trap removes the container and both images; afterwards `docker images | grep s33` and `docker ps -a | grep s33` both count 0.

## Egress check (exactly what was checked)

The probe, run inside the container with the same flags as the scan, lists network interfaces, resolves `example.com`, and opens TCP to `1.1.1.1:443`. A control run on the default bridge shows the probe can see a network when one exists.

```
## probe offline (--network=none)
interfaces: lo:127.0.0.1,::1
dns example.com: EAI_AGAIN
tcp 1.1.1.1:443: ENETUNREACH
rc=0
## probe control (default bridge network)
interfaces: lo:127.0.0.1,::1 | eth0:172.17.0.2
dns example.com: RESOLVED
tcp 1.1.1.1:443: CONNECTED
rc=0
```

Not checked: the scan process's own socket attempts were not traced (no strace/eBPF in the image). The proof is that the container namespace holds only loopback, so no external connection can succeed; the image ships `GATETEST_AIRGAP=1 GATETEST_OFFLINE=1 GATETEST_NO_TELEMETRY=1`. The compose-file `internal: true` network and the systemd unit were not booted here.

## Boot and scan transcript (`--network=none`)

`--version` printed `GateTest v1.64.1` (rc=0). Scan of the 2-file fixture, `--suite quick --project /work`:

```
## scan offline
[GateTest] Scanning 2 files in 1 packages across 42 modules (2 in scope) · suite quick · no estimate: not measured on this repository yet

========================================
  GATETEST - Quality Assurance Gate
========================================
  Modules: memory, syntax, lint, secrets, codeQuality, dependencies, shell, sqlMigrations, terraform, kubernetes, promptSafety, deadCode, secretRotation, webHeaders, typescriptStrictness, undefinedRef, flakyTests, errorSwallow, nPlusOne, retryHygiene, raceCondition, resourceLeak, ssrf, hardcodedUrl, envVars, asyncIteration, homoglyph, openapiDrift, redos, cronExpression, datetimeBug, importCycle, spineHealth, moneyFloat, logPii, featureFlag, tlsSecurity, cookieSecurity, crossFileTaint

  [RUN] memory [PASS] (1 checks, 2ms)
  [RUN] syntax [PASS] (3 checks, 2ms)
  [RUN] lint [SKIP] (NOT CHECKED: No ESLint configuration found, so there was no rule set to judge the JS/TS source against — it was not linted. Initialize ESLint: npx eslint --init)
  [RUN] secrets [PASS] (2 checks, 6ms, 1 warnings)
  [RUN] codeQuality [PASS] (1 checks, 1ms)
  [RUN] dependencies [PASS] (5 checks, 2ms, 1 warnings)
  [RUN] shell [PASS] (1 checks, 0ms)
  [RUN] sqlMigrations [PASS] (1 checks, 2ms)
  [RUN] terraform [PASS] (1 checks, 0ms)
  [RUN] kubernetes [PASS] (1 checks, 0ms)
  [RUN] promptSafety [PASS] (1 checks, 0ms)
  [RUN] deadCode [PASS] (3 checks, 2ms, 1 warnings)
  [RUN] secretRotation [PASS] (1 checks, 1ms)
  [RUN] webHeaders [PASS] (1 checks, 0ms)
  [RUN] typescriptStrictness [PASS] (1 checks, 1ms)
  [RUN] undefinedRef [PASS] (2 checks, 1ms)
  [RUN] flakyTests [PASS] (1 checks, 0ms)
  [RUN] errorSwallow [PASS] (2 checks, 2ms)
  [RUN] nPlusOne [PASS] (2 checks, 1ms)
  [RUN] retryHygiene [PASS] (2 checks, 1ms)
  [RUN] raceCondition [PASS] (2 checks, 1ms)
  [RUN] resourceLeak [PASS] (2 checks, 1ms)
  [RUN] ssrf [PASS] (2 checks, 3ms)
  [RUN] hardcodedUrl [PASS] (2 checks, 2ms)
  [RUN] envVars [PASS] (1 checks, 2ms)
  [RUN] asyncIteration [PASS] (2 checks, 1ms)
  [RUN] homoglyph [PASS] (2 checks, 0ms)
  [RUN] openapiDrift [PASS] (1 checks, 1ms)
  [RUN] redos [PASS] (2 checks, 1ms)
  [RUN] cronExpression [PASS] (1 checks, 0ms)
  [RUN] datetimeBug [PASS] (2 checks, 1ms)
  [RUN] importCycle [PASS] (2 checks, 1ms)
  [RUN] spineHealth [PASS] (1 checks, 0ms)
  [RUN] moneyFloat [PASS] (2 checks, 2ms)
  [RUN] logPii [PASS] (2 checks, 1ms)
  [RUN] featureFlag [PASS] (2 checks, 0ms)
  [RUN] tlsSecurity [PASS] (2 checks, 1ms)
  [RUN] cookieSecurity [PASS] (2 checks, 1ms)
  [RUN] crossFileTaint [PASS] (1 checks, 5ms)

----------------------------------------
  GATE: PASSED

  ⚠ NOT CHECKED — lint: No ESLint configuration found, so there was no rule set to judge the JS/TS source against — it was not linted. Initialize ESLint: npx eslint --init
  Mode: offline mode — nothing leaves this machine: no telemetry upload, no AI calls
  Modules:  38/39 passed
  Deferred: security — the OWASP injection/XSS/auth-bypass/SSRF-style scan re-reads every source file several times over — too slow for the sub-10s pre-commit bar. Runs in: `gatetest --suite standard` (the CLI default), `--suite full`/`nuclear`, or `gatetest --module security`
  Not checked: prSize, prQuality, fakeFixDetector — needs git history or an uncommitted change: no commit is reachable here (not a git repository, or nothing committed yet), and nothing is staged or changed. Runs in: a checkout with at least two commits (CI: fetch-depth 2 or more; locally: git fetch --deepen=1), or a staged or unstaged change
  Checks:   62/65 passed (+1 info-only nit(s), never blocks — see Info below)
  Errors:   0
  Warnings: 3
  Info:     1
  Time:     56ms
  Slowest:  secrets (0.0s), crossFileTaint (0.0s), ssrf (0.0s), memory (0.0s), syntax (0.0s)

  Worth a look
  ~ index.js:3
      `add` is exported from index.js but no file in the project imports it — candidate dead code
      → Delete the export (and its body if it's only used here), or wire it up from a live caller.
      wrong? add to .gatetestignore: deadCode:unused-export@index.js
  ~ package.json
      package.json has no matching lockfile (package-lock.json / yarn.lock / pnpm-lock.yaml / bun.lock / bun.lockb) — builds are non-reproducible
      → Generate and commit a lockfile so every CI run uses the same versions.
      wrong? add to .gatetestignore: dependencies:no-lockfile@package.json
  ~ secrets
      No .gitignore file found
      → Create a .gitignore that excludes .env, credentials, and key files
      wrong? add to .gatetestignore: secrets:gitignore-exists

  1 more finding(s) not shown — gatetest --all for everything.

  1 of these has a built-in fixer, no key needed: rerun with --fix
  Fix locally with your own model provider key: gatetest fix

  Report generated at 2026-12-11T18:00:29.026Z
========================================

  ────────────────────────────────────────────────────
  ✓ You're good. Nothing is blocking this commit.
  3 low-priority note(s) noted — worth a look, but not blockers.
  Next: commit with confidence.

rc=0
```

Result: boot and scan completed offline, `GATE: PASSED`, rc=0, 2 files in scope, "offline mode - nothing leaves this machine: no telemetry upload, no AI calls". `lint` honestly reports NOT CHECKED (no ESLint config in the fixture); `prSize`, `prQuality`, `fakeFixDetector` report NOT CHECKED (no git history).

An earlier run mounted an empty directory and printed "Nothing was checked. No source files found": the empty-scan guard works, and that run is not counted as proof.
