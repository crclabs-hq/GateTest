# Feature switches: every off-by-default capability, classified

Craig 2026-11-19: "we keep building stuff and it stays switched off ... this needs to be changed and mandated." The rule is "Built means on" (`CLAUDE.md`, ALWAYS-ON MODE). This file is the inventory (build plan item GT-S.0), measured on 2026-11-19 against Merjax main. `tests/feature-switch-guard.test.js` keeps it honest: a new off-by-default env switch in shipped code fails the build unless the same line or the line above carries `// off-by-default: <YYYY-MM-DD> <reason>`, and every row below that stays off must name a file that holds that annotation.

Classes: **a** finished, turned on in this change; **b** escape hatch, policy or test-only switch, stays off; **c** not finished end to end, stays off, the missing piece is named; **d** needs Craig's hands (money, secrets, legal, DNS, boxes), the step is named; **e** stays off because testing showed harm, the evidence is recorded. A switch whose set value turns a feature off (the feature is on by default) is an opt-out, listed at the end, and is marked `// opt-out-switch:` in code.

| Switch | File:line | Default (before -> after) | Class | Why / what is missing / Craig's step |
|---|---|---|---|---|
| `cveFeed` | `src/core/registry.js` | registered nowhere, in no suite -> registered (module 125), in standard, full, nuclear | a | Flipped. Live OSV.dev advisories for pinned lockfile dependencies, malicious-package advisories, companion floors. Not in quick (Craig decides that). Offline or an unreachable API reports NOT CHECKED. The merge gate lane and the precision corpus skip it on purpose; see KI 147. |
| `GATETEST_LOAD_AUTO_RULES` | `website/app/lib/rule-based-fixer-loader.js:49` | off -> off | e | Measured harm: the one pending rule (`rule-based-fixer-pending/projectroot-history-rel-path.js`) swaps `projectRoot, HISTORY_REL_PATH` for `resolveMemoryRoot(projectRoot), ...`, a GateTest-internal identifier that would be written into a customer file. The loader also has no caller outside its test. Delete the pending rule or wire the loader behind review. |
| `GATETEST_ADMIN` | `src/core/admin-override.js:40` | off -> off | b | Escape hatch: lets the owner soften our own gate (Forbidden 25). Opt-in by design. |
| `GATETEST_ENFORCE_STANDING` | `src/core/rule-standing.js:281` | hosted on, local off -> hosted on, local off | b | ADR-021 Stage 1 already enforces rule standing on hosted scans by default; `=1` opts a local run in and `=0` turns it off everywhere. A local run stays opt-in until the Stage 2 precision measurement says otherwise. |
| `GATETEST_MODEL_VERDICTS_BLOCK` | `src/core/runner.js:754` | off -> off | b | Policy (Doctrine 16): a model-judged finding has no measured precision standing, so it does not block alone. `--model-verdicts-block` and `gate.modelVerdictsBlock` are the per-run opt-ins. |
| `GATETEST_MCP_AUTOSTART` | `bin/gatetest-mcp.mjs:2700` | off -> off | b | Embedding and test hook: the MCP server starts itself only when it is the entry point. |
| `GATETEST_SCAN_WORKER_ALLOW_UNISOLATED` | `website/app/lib/scan-worker-process.js:137` | off -> off | b | Development escape hatch. Without it customer code is refused unless the kernel egress wall is proven; a dev machine is labelled NOT ISOLATED. |
| `APPLY` | `scripts/ops/secrets-common.js:61` | off -> off | b | Ops scripts default to a dry run; `--apply` or `APPLY=1` writes. |
| `OVERWRITE` | `scripts/ops/secrets-common.js:67` | off -> off | b | Ops scripts never overwrite a stored secret unless asked. |
| `--parallel` | `bin/gatetest.js` | off -> off | b | Not an env var. The runner launches every module at once (`Promise.all`), including modules that spawn the customer's test runner and builds, so it stays an explicit choice; every CI template and the merge gate pass it. Making it the default needs a measured memory and wall-clock comparison on the hosted box first (Doctrine 14). |
| `GATETEST_CONSOLE` | `website/app/admin/(console)/_ui/flag.ts:4` | off -> off | c | Mission Control is Stage 0: most pillars unbuilt, every Overview tile NOT CHECKED, session auth still the legacy check (`docs/ops/console.md`). Turning it on would replace a working admin with an empty one. Also read in `website/app/admin/layout.tsx` and `page.tsx`. Needs `CONTROL_AUDIT_KEY` (Craig). |
| `NEXT_PUBLIC_LIVE_COUNTER` | `website/app/triage/page.tsx:200` | off -> off | c | A placeholder that renders "wiring in flight"; there is no `/api/scan/stats` behind it (also in `pipeline-trace/page.tsx`). Never show a number we cannot prove. |
| `GATETEST_SCAN_WORKER` | `website/app/lib/scan-worker-process.js:30` | inline -> inline | c | ADR-010 stage 2: the isolated scan runner module (`GATETEST_SCAN_RUNNER`) is not built, and the box needs the separate user, socket and nftables wall. Craig: provision and enable on the box once the runner lands. |
| `GATETEST_SCAN_RUNNER` | `scripts/scan-worker.js:62` | unset -> unset | c | Names the hosted scan runner module; none exists yet (ADR-010 stage 2). |
| `GATETEST_RELEASE_NOTIFY_ENABLED` | `website/app/lib/release-notifier.js:50` | off -> off | c | The route, opt-in page and unsubscribe exist, but the live publish workflow (`.gluecron/workflows/publish.yml`) has no notify step (only the frozen GitHub one does). Missing: that step plus the `GATETEST_INTERNAL_TOKEN` repo secret (Craig: add the secret, then the variable on the box). |
| `GATETEST_SUPPORT_RETENTION_DAYS` | `website/app/lib/support/store.js:65` | unset -> unset | c | Unset keeps every support conversation; no deletion job runs. Missing: the scheduled purge, then Craig sets the window (a privacy decision). |
| `scanning.enabled` | `src/core/config.js` | false -> false | c | Config key for continuous monitoring that nothing reads (no scheduler consumes `scanning.*`). Continuous scanning is the push-driven subscription, not this key. Delete the key or build the scheduler. |
| `gitlab sign-in` | `website/app/lib/sign-in-providers.js` | hidden -> hidden | c | The flow exists but nobody has walked it end to end since the 2026-10-08 onboarding audit. Missing: that walk, with a GitLab app registered (Craig holds the client id and secret). |
| `generate-rule-demotions` | `scripts/generate-rule-demotions.js` | run on demand -> run on demand | c | Writes an empty list until it is given a production rule-noise snapshot (`--snapshot`); the engine already reads `data/rule-demotions.json`. Missing: a scheduled export of the `/api/noise` rows. |
| `GATETEST_PENTEST_ARMED` | `src/core/authorization-gate.js:55` | off -> off | d | Consented exploit proof and the five dormant live probes (`liveSqlInjection`, `liveXss`, `livePathTraversal`, `liveAuthBypass`, `liveIdor`; registered, in no suite). Needs the lawyer-drafted terms, rules-of-engagement template, cyber insurance and DNS TXT verification, then `GATETEST_PENTEST_ARMED=1` and `GATETEST_PENTEST_AUTH_KEY` on the worker (Craig: legal and secrets). |
| `GATETEST_PENTEST_AUTH_KEY` | `src/core/pentest-auth-token.js:22` | unset -> unset | d | Signing key for per-target authorisation tokens. Craig enters it at the panel, never through chat. |
| `GATETEST_SUPPORT_AGENT_ENABLED` | `website/app/lib/support/chat-handler.js:48` | off -> off | d | Stores conversations and may call a model on our key. Needs the privacy text, a retention window and `GATETEST_SUPPORT_DAILY_AI_BUDGET_USD` (Craig: privacy, money). |
| `GATETEST_SUPPORT_INBOUND_ENABLED` | `website/app/lib/support/inbound.js:30` | off -> off | d | Inbound support mail; needs the agent gate above and `GATETEST_SUPPORT_INBOUND_SECRET` (Craig: secret). |
| `GATETEST_SUPPORT_DAILY_AI_BUDGET_USD` | `website/app/lib/support/budget.js:47` | unset -> unset | d | Money on our key. Unset means the agent never calls a model. |
| `GATETEST_MEDIC_DAILY_AI_BUDGET_USD` | `website/app/lib/medic/budget.js:46` | unset -> unset | d | Money on our key: the medic surgeon and fixer rungs (their DB controls `surgeon` and `fixer` default off) stay disarmed. Craig sets the cap, then arms each control in the admin. |
| `GATETEST_DAILY_API_BUDGET_USD` | `website/app/lib/server-spend-guard.js:83` | unset (no ceiling) -> unset | d | Money decision (proposed 10 USD/day, `decision-daily-ai-ceiling`). Craig sets it in the secrets panel. |
| `GATETEST_SALES_PAUSED` | `website/app/lib/sales-pause.js:51` | paused -> paused | d | Prices and Stripe are Craig's. Paid checkout opens when the variable is exactly `0`. |
| `MAIL_PROVIDER` | `website/app/lib/mail-transport.js:55` | resend -> resend | d | Flip to `tallrig` after `node scripts/ops/mail-test.js` proves the Tallrig transport on the box (Craig). |
| `NEXT_PUBLIC_LAUNCH_HN` | `website/app/triage/page.tsx:210` | off -> off | d | Show HN and Product Hunt badges are a public claim, true only after the launch is posted (also in `for/[country]`, `pipeline-trace`, `regulation/[slug]`). Craig sets it at the launch. |

## Opt-outs (the feature is on by default; the switch only restricts)

| Switch | What stays on |
|---|---|
| GATETEST_NO_TELEMETRY / GATETEST_TELEMETRY=0 / `.gatetest.json` telemetry:false | Telemetry defaults on (`TELEMETRY_DEFAULT = on`); anonymous counts only. |
| GATETEST_NO_ARTIFACTS, `--no-artifacts` | Reports and history are written unless suppressed. |
| GATETEST_NO_QUARANTINE, `--no-quarantine` | Flaky-test quarantine is on (`flaky.quarantine: true`). |
| GATETEST_OFFLINE, `--offline` | Network use is on unless asked off; offline modules report NOT CHECKED. |
| GATETEST_NO_UPSELL | The console upsell line is on in interactive runs. |
| GATETEST_DISABLE_CLI_ENGINE | Hosted tiers run the real CLI engine by default. |
| GATETEST_HOSTED_DIFF_SCOPE=0 | Diff-scoped hosted scans (ADR-020) are on; `0`, `off` or `false` returns to whole-tree. |
| GATETEST_AI_CI_FIXER=0 | The CI fixer is an opt-out, not an opt-in (still capped by the Usage Doctrine). |
| GATETEST_DISTILL_OPT_OUT | Anonymised fix distillation is on unless the customer opts out. |
| `PASSWORD_AUTH_ENABLED` (`website/app/lib/auth-features.ts`) | Already `true`. |

## Built but never called (class c)

Thirty-two libraries under `src/core` and `website/app/lib` are required by nothing except their own tests (measured 2026-11-19 by walking every `require`, `import` and path string in `src`, `bin`, `lib`, `website/app`, `scripts`, `packages` and the workflows). Each is a finished unit waiting for a caller, and wiring one is product work with its own control pair, not a switch: `src/core/build-plan.js`, `src/core/playwright-stability.js`, `src/core/reliability/drift-detector.js`, and under `website/app/lib`: `ai-handoff`, `anthropic-error`, `chaos-test-generator`, `confidence-aware-report`, `contract-graph`, `copy-formatters`, `coverage-backfill-generator`, `dependency-upgrade-patcher`, `diagnosis-enricher`, `drift-alert-template`, `fix-context-enricher`, `fix-registry-store`, `hn-reply-assistant/queue-store`, `mutation-driven-test-strengthener`, `pentest/probe-engine`, `pentest/retest-detector`, `perf-benchmark-generator`, `property-test-generator`, `refactor-detector`, `refactor-executor`, `refactor-planner`, `rule-based-fixer-loader`, `rule-based-fixer-pending/*`, `runtime-correlator`, `scan-fingerprint`, `scan-git-hardening` (ADR-010 scan plane), `security-policy-applier`, `sql-statements`, `vercel-analytics-client` (Vercel is cut off: delete it). Each needs a decision on whether to wire or delete; none is silently on.

## Notes

- `GATETEST_FP_SLA_NETWORK_CHECK` is read only by the opt-in live check in `tests/false-positive-ledger.test.js`, and that check shells out to the GitHub CLI (`src/core/fp-sla-guard.js`), which repo work does not use. Class c: point it at Merjax before turning it on.
- Box units: `gatetest-estate-sweep.timer` and the tick timers are installed and enabled by hand on the box after it serves (`scripts/deploy/systemd/README.md`; `docs/ops/blocking-on-craig.json` `estate-sweep-timer-enable`). The `gatetest-empire-smoke` units were removed 2026-11-21 (the estate probe runs from `.gluecron/workflows/estate-probe.yml`). Class d: boxes are Craig's.
- Workflows: `.gluecron/workflows/docker-build.yml` is dispatch-only by design (class b); every other Merjax workflow has a trigger.
- Modules: all 124 earlier modules are registered and in a suite except the five dormant live probes (class d above). `cveFeed` makes 125.
- `cveFeed` and our own repository: the feed reports 78 advisories (28 high) in our lockfiles today (KI 147), which is the product working. It is skipped on the merge gate's full-scan lane and the precision corpus because a live feed answers differently on the day an advisory is published; the nightly dogfood runs it report-only.
