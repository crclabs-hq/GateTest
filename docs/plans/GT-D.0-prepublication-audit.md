# GT-D.0 pre-publication audit (measured 2026-10-31, head 98779acc)

Audit only. This change edits no code, publishes nothing, changes no visibility and makes no public copy change. Nothing goes to GitHub or becomes public until Craig reviews this and flips visibility himself (D-AK).

No secret value appears here. Findings give a path, line, commit and type. Where a value had to be identified it is cut to its first 4 characters. IP addresses are written with the last two octets masked.

This report refreshes `docs/handoff/audits/PRE-PUBLICATION-AUDIT-2026-10-27.md` (the first pass, 4279 commits) against the tree as it is now and adds the items that pass could not check. Where the two agree this file says so; where this file differs it says why.

## Scope measured

- 4716 commits reachable from any ref, 330 remote branches, 8 tags, pack size about 83 MiB, 5238 tracked files, 2406 of them under `docs/`.
- Tree: `git grep` and `grep -r` on the working tree. History: `git log -G <pattern>` for each vendor token shape, one pattern per call, over the full reachable history. File-name sweep: `git log --all --diff-filter=A --name-only`.
- gitleaks and trufflehog are not installed; the scan is shape and keyword based, not entropy based.

## Severity-ranked findings

### CRITICAL: rotate before publication

**None found live.** No Anthropic, Stripe, GitHub, Resend, Slack, npm, AWS or Gluecron credential, and no PEM body, exists in the tree or in any commit. Evidence in section 1.

**Rotate or confirm anyway before the history is public** (carried from the 2026-10-27 pass; they cannot be verified offline, and once history is public everything ever committed counts as exposed):

| # | Item | Where | Action |
|---|---|---|---|
| R1 | `CRON_SECRET` was pasted into a chat session around 2026-10-19 (log line redacts it; the log records a rotation) | `docs/handoff/CHATLOG_2026-10-04_to_27_ccantynz.md` around line 1675 (a command that compares two env files; value not present) | Confirm the live value on the box differs from anything pasted then. Rotate in the Tallrig secrets panel if unsure. |
| R2 | AKIA-shaped key id, not AWS's documentation example | `tests/secrets-interpolated-credentials.test.js:118`, first commit f410203d | Confirm in AWS that it is not an active key (shape starts `AKIA`). |
| R3 | Compose fallback database password, 8 characters, equal to the default user and database name | `docker-compose.yml:14`, `:44`, `:72` (`${POSTGRES_PASSWORD:-...}`), first commit 1164435d | Confirm no deployed database kept the default; remove the fallback so the variable must be set (separate code change, not part of this audit). |
| R4 | Same default inside a `DATABASE_URL` in history | commit 1164435d | Covered by R3. |

### HIGH: must be resolved before any push to a public repository

**H1. Third-party personal data in `docs/trainer/`.** 9.8 MB. The `*-hacker-news.json` files (232 of them) hold Hacker News comments, including "who wants to be hired" posts with names, locations, personal gmail-style addresses (three seen, in `docs/trainer/2026-09-03-hacker-news.json:226`, `2026-10-02-hacker-news.json:169,199`, `2026-08-04-hacker-news.json:197`) and links to personal resume storage. These people did not consent to republication in a software repository. Disposition: move to the private ops repo and purge from history (a fresh mirror does this for free).

**H2. Personal and financial content in chat logs.** `docs/handoff/CHATLOG_*.md` (six files), `docs/handoff/pins/gatetest-session.chatlog.md`, 1.5 MB under `docs/handoff/`. Craig's words verbatim, a personal and financial passage (`CHATLOG_2026-10-20_to_23_ccantyusa.md` around line 1071), SSH public keys (`ssh-ed25519`, 12 in `CHATLOG_2026-10-04_to_27_ccantynz.md`) and machine names (user and host pairs). Disposition: move private.

**H3. Production infrastructure map.** The tailnet address of the box (octets `100.109.x.x`) appears in 3 tracked files, 26 lines each, all chat logs. The shared-host public address (`66.42.x.x`), the Tallrig host (`64.177.x.x`) and the retired box (`149.28.x.x`) appear in 18 tracked files, including `.gluecron/workflows/estate-probe.yml:60-61`, `website/app/lib/platform-config.js:17`, `src/modules/estate-helpers.js:224`, `docs/deploy/JARVIS-WEB-DEPLOY.md`, `docs/ops/tallrig-cutover.md`, `docs/plans/ADR-001-production-architecture.md`, `docs/plans/build-plan.json`, `docs/handoff/LEDGER.json`, `docs/HANDOFF.md`, `config/retired-names.json`, and tests (`tests/estate.test.js`, `tests/retired-names.test.js`, `tests/ssrf-browser-guard.test.js`). The interior bind address `10.0.x.x` is in 26 tracked files and the box paths (`/opt/gatetest`, `/var/lib/gatetest`, `/data/coolify`) in 70. One doc states that gatetest.io and gluecron.com resolve to the same host as another person's home server: a published blast-radius map and a ufw rule note (`D-J` in `build-plan.json`). Disposition: ops, deploy and handoff paths move private; the few code and test mentions are scrubbed to documentation addresses (RFC 5737) in the public tree.

**H4. Every commit carries personal author identities.** Author emails in history include three personal mailboxes (one gmail address with 1087 commits, one with 223, one with 156) plus the GitHub noreply forms. Filtering history cannot hide them without rewriting every SHA. Disposition: the public mirror gets one squashed commit under a neutral identity (section 5).

**H5. Licence conflict with the hosted service.** `LICENSE:1-3` is MIT, "Copyright (c) 2026 GateTest" (a trading name, not a registered entity). `website/app/legal/terms/terms-content.ts:118` says customers may not copy, modify or create derivative works of the hosted Service or extract its rules, prompts or source. If `website/` is published under the root MIT licence those two statements contradict each other, and the MIT grant wins for anyone who forks. Disposition: either keep `website/` private, or add a `website/LICENSE` with the intended terms and exclude it from the root grant. This is a legal and brand decision for Craig (Boss Rule 8, 9); not made here. The entity name (`LEGAL_ENTITY`, postal address null in `website/app/legal/_facts.js`) is also unset, so the copyright holder line cannot name a real entity yet.

### MEDIUM

**M1. Admin surface and internal tooling shipped in `website/`.** 52 tracked files under `website/app/api/admin/`, plus `website/app/admin/`, the secrets store design (commit 91735c2f) and deploy scripts. Source visibility of admin routes is not a vulnerability by itself, but it hands an attacker the exact checks to probe, and it publishes the reserved-env-name list (`website/app/lib/secrets/reserved.js`). Recommend a security review of the admin session code before it is public (the new `admin_sessions` work merged 2026-10-30 is the first thing a reader would audit).

**M2. Internal strategy and positioning docs.** `CLAUDE.md` (names the owner, the Boss Rule, spend ceilings and the box layout), `docs/ROADMAP.md`, `docs/HISTORY.md` (460 KB), `docs/plans/build-plan.json` and `docs/BUILD-PLAN.md`, `docs/handoff/LEDGER.json`, `docs/ops/blocking-on-craig.json`, `CRAIG-MORNING-CHECKLIST.md`, `LAUNCH_READY.md`, `MARKETING.md`, `docs/launch/`, `docs/marketing/`, `docs/superiority-plan-2026-06.md`, `docs/competitive-sweep-2026-05.md`, `docs/crontech-*.md`. They are candid about competitors, open decisions and money. Not secrets; embarrassing and misleading in public. Disposition: private.

**M3. A third party's name used as a proof target.** `docs/proofs/phase-2-3-crontech-real-customer-grade.md` and `phase-2-3-gluecron.md` are scans of the owner's own platforms, framed as "real customer" evidence. Fine as evidence, but they name an unreleased product and list its vulnerabilities by file path. Keep private until those findings are fixed and the owner agrees.

**M4. Other-party names in source.** "AlecRae" appears in `src/core/gitignore.js:208,274` and `src/core/operator-cli.js:11` (a scan of an unrelated monorepo and a script path in it). Owner to confirm that naming the project in comments is acceptable; otherwise reword to "a large monorepo". The `.holdenmercer/` directory (5 tracked files: `active-work.json`, `agent_runner.py`, `gate.sh`, `tasks`) is agent plumbing: private.

**M5. Dead retired addresses in shipped copy.** `hello@gatetest.ai` appears 18 times in tracked text (the old domain is NXDOMAIN per `CLAUDE.md`). If any is in public-facing copy the reader gets a bounce. `tests/retired-names.test.js` is meant to prevent this in living docs; confirm the count outside docs is zero before publishing.

### LOW

- **L1. `vendor/thin-action/SOURCE.json`** points at `gluecron.com/crclabs-hq/GateTest`, a URL that returned HTTP 404 on 2026-10-20 (its own `statusMeasured` field). It is GateTest's own code, not third-party. Fix the pointer or drop the field.
- **L2. `docs/screenshots/`** is 66 MB (200 tracked files). Only a sample of the binaries was checked in the 2026-10-27 pass; screenshots can show a logged-in admin page, a customer repo name or an email. Not checked here either (see below). Move private or review each.
- **L3. Test fixtures with fake emails** (`sample-7@`, `@example.test`, `@orchard.example`): safe by domain.
- **L4. GitHub App id and client id** appear in docs: identifiers, not secrets.
- **L5. `reliability-corpus/`** (532 KB) pins third-party repos by SHA in `real-world.json` and clones at scan time; it does not vendor their code. Only `reliability-corpus/known-good/modern-node-idioms/` is tracked, with its own MIT `LICENSE`. No licence issue.
- **L6. `.github/workflows/` and `.gluecron/workflows/`** name runners, hosts and secret names (names only). Publishable once host addresses are scrubbed; or keep only the CI that outside contributors need.

## 1. Secrets (tree and history): evidence

Tree, token-shape grep over every tracked path (excluding `tests/`): matches are only (a) AWS's published example id in comments and detector tables (`src/modules/secrets.js:179,198,1063,1441`, `src/modules/security.js:1545`, `src/core/env-placeholder.js:48`, `.github/workflows/ci.yml:335`), and (b) the literal text of a PEM header inside comments and docs (`src/core/env-placeholder.js:8`, `src/modules/secret-rotation.js:34`, `src/modules/secrets.js:398,964`, `website/app/api/status/route.ts:143`, `docs/ops/GO_LIVE_RUNBOOK.md:87`). None has a key body. A keyword assignment grep (`password|secret|api key|token` assigned a 24+ character literal) over source, config and docs outside tests returns no match.

History, `git log -G` per pattern over all reachable commits (commit count where a diff touched the pattern):

| Pattern | Commits | Reading |
|---|---|---|
| live-prefix payment key, 16+ chars | 6 (dba70c17, 7bc4a9df, 13db5224, 4285c301, 0d27c2a7, ff873e19) | Infra-scanner and health-check tests, detector fixtures. Not checked against the provider; shapes are test strings. |
| vendor AI key prefix, 30+ chars | 6 (2a5edeaa, 50d80db1, 4cf5ba01, 3788d741, 63eab112, 73b7cc19) | Detector fixtures; sampled commits 2a5edeaa, 3788d741 show `write(tmp, ..., 'const a = "...")` test-writer calls and a feedback-redaction test. |
| GitHub personal token, 36 chars | 8 (2a5edeaa, dba70c17, 7bc4a9df, 50d80db1, 4cf5ba01, 9ff55de0, c2ebb2a5, 63eab112) | Fixtures; 9ff55de0 and 4cf5ba01 are the commits that tagged them `gluecron:allow-secret`. |
| fine-grained GitHub token | 0 | |
| AWS access key id | 8 (ff873e19, 0d27c2a7, f5a73e9c, 72b23753, 53fa8200, 7b48ecb1, f597fef9, 1db8035e) | Fixtures and the documented example; R2 above is the one non-example shape. |
| webhook signing secret, 30+ chars | 1 (412482d2) | Fixture in `tests/secrets.test.js`. |
| PEM header followed by base64 body | 8 (e7780408, 1e40dd42, 9c50e84a, 34db9804, 91735c2f, 3788d741, e45f062f, 2cd9f026) | Detector tests and the 4-byte stub fixtures that commits 34db9804 and 9c50e84a mark for the push scanner. No full key body: none of the added lines carried a multi-line body. |

Files ever added with a secret-bearing name: only `.env.example` (root, `website/`, `reliability-corpus/known-good/modern-node-idioms/`), `src/core/tls-credentials.js` (source, no secret) and a test file with "credentials" in its name. No real `.env`, `*.pem`, `*.key`, `*.p12`, `id_rsa*` or dump file was ever committed. `.gitignore` excludes `.env`, `*.pem`, `*.key`.

Chat logs: a keyword-and-value grep over the three largest logs and the 2026-10-31 log finds one line with a secret name (CRON_SECRET at `CHATLOG_2026-10-04_to_27_ccantynz.md` about line 1675), and it is a command that compares two files without printing a value. That matches R1.

## 2. Personal and internal data: directory view

See H1 to H4, M3, M4. Real people other than the owner: the Hacker News posters in `docs/trainer/`, and a single person's name used as the "box owner" in deploy docs (name appears in 4 deploy and ops docs; that person is a colleague, not a customer: confirm he agrees to be named, or genericise). Customer data: no customer names, repo URLs, payment or order data were found in tracked files; fixtures use `example.test` and similar.

## 3. Licence state

- `LICENSE` (root), `vscode-extension/LICENSE`, `packages/mcp-server/LICENSE`: MIT. Root `package.json:76` says MIT. Other manifests that declare a licence say MIT (`website/package.json` declares none; add one or the licence of `website/` is undefined).
- `wp-plugin/` declares MIT (`gatetest-health-check.php:12`, `readme.txt:8`). MIT is GPL-compatible, so WordPress.org listing is not blocked by the licence.
- No third-party source is vendored: `vendor/thin-action` is GateTest's own code, no `node_modules` is tracked, and the corpus repos are pinned by SHA and fetched. Dependency licences were not enumerated (see not checked).
- Site copy that says the CLI is MIT stays true if the CLI and engine are what is published. Copy that implies the whole repo is MIT (several pages named in the 2026-10-27 pass: `website/app/legal/terms/terms-content.ts:28,57`, `Pricing.tsx:267`, `pricing/page.tsx:38`, `lib/distribution.ts:109`) must move in step with whatever H5 decides (Sync Rule).

## 4. Keep, move or strip, per path

| Path | Call |
|---|---|
| `src/`, `bin/`, `lib/`, `action.yml`, `packages/mcp-server/`, `vscode-extension/`, `templates/`, `arena-scaffold/`, `demo/` | Keep public (scrub the few address and name mentions in M4, H3) |
| `integrations/` except `integrations/infra/` | Keep (protected platforms rule: any change here needs Craig's authorisation, `CLAUDE.md`) |
| `tests/` | Keep; scrub box addresses and personal emails (`tests/chatlog.test.js` uses real mailbox names; `tests/estate.test.js`, `tests/retired-names.test.js`, `tests/ssrf-browser-guard.test.js` use host addresses) |
| `reliability-corpus/`, `corpus/`, `benchmarks/`, `docs/precision/`, `docs/benchmarks/`, `docs/BENCHMARKS.md` | Keep |
| `README.md`, `LICENSE`, `CONTRIBUTING.md`, `Dockerfile`, `docker-entrypoint.sh` | Keep |
| `docker-compose.yml` | Strip the default password fallback first (R3) |
| `docs/ARCHITECTURE.md`, `MODULES.md`, `DOCTRINE.md`, `ENGINEERING_STANDARD.md`, `api/`, `MCP-SETUP.md`, `VOICE.md` | Keep after a read for box paths (ARCHITECTURE names `10.0.x.x` and `/opt`) |
| `docs/handoff/**`, `docs/trainer/**`, `docs/admin-audit/**`, `docs/onboarding-audit/**` | Move to the private ops repo |
| `docs/ops/**`, `docs/deploy/**`, `scripts/deploy/**`, `integrations/infra/` | Move private |
| `docs/plans/**` (ADRs, build plan), `docs/ROADMAP.md`, `HISTORY.md`, `HANDOFF.md`, `BUILD-PLAN.md`, `THE-FIFTY.md`, `LAUNCH_BOARD.md`, `LAUNCH-PLAYBOOK.md`, `PLATFORM_STATUS.md`, `PRODUCTION-READY-CHECKLIST.md`, `docs/launch/`, `docs/marketing/`, `docs/drafts/`, `docs/releases/` (review: may be public changelog), `CLAUDE.md`, `CRAIG-MORNING-CHECKLIST.md`, `LAUNCH_READY.md`, `MARKETING.md`, `GITHUB-APP-SETUP.md` | Move private |
| `docs/legal/**`, `docs/marketplace/CRAIG-*`, `docs/proofs/` (phases 2.x), `docs/audits/`, `docs/pr-6x-merge-audit.md` | Move private |
| `docs/screenshots/` (66 MB) | Move private unless each image is reviewed |
| `.claude/`, `.holdenmercer/` | Move private |
| `.github/workflows/`, `.gluecron/workflows/` | Keep the CI an outside contributor needs; strip estate probes, deploy and nightly ops jobs and host addresses |
| `website/` | Split. Public: marketing copy, docs site, components. Private: `app/api/admin/**`, `app/admin/**`, stores, billing, deploy config, `.env.example` after review. Or keep whole `website/` private, which also resolves H5 |
| `vendor/thin-action/` | Keep; fix `SOURCE.json` (L1) |

## 5. Recommendation: which repository and host carry the public source

1. **Code of record stays private on Gluecron `ccantynz/gatetest`.** It holds the 4716-commit history, the merge gate and the ops docs. Do not flip it public: that publishes H1 to H4 permanently, including the personal author identities.
2. **Publish a fresh, squashed public mirror built from a scrubbed tree,** under a neutral organisation and a neutral commit identity, not a filtered copy of the history. Reasons: every commit carries personal emails (H4); 330 branches and 8 tags would all need rewriting; SHAs cited in docs and in the Action's `vendor/thin-action/SOURCE.json` break either way; and a filter leaves any missed secret live in the pack, while a squash cannot. The tree, once scrubbed, is the only thing to audit again.
3. **Host: the public mirror lives where the customers are, which for the source is GitHub (the Marketplace and the Action resolve there), as a one-way, scripted export from Gluecron.** Reasons: `uses: owner/repo@v1` resolves on GitHub; the Marketplace listing needs it; Gluecron stays authoritative for PRs, CI and merges (`CLAUDE.md`, Gluecron-first). The mirror must be write-protected for contributions or have a stated route (issues welcome, PRs imported by hand) so a second, divergent code of record never appears. Craig creates the GitHub organisation and flips visibility himself; this audit does not.
4. **Preconditions, in order:** resolve R1 to R4; decide H5 (licence for `website/`, entity name); run the section 4 moves into a private ops repo; build the tree with a script that fails if the path allow-list is violated; run `node bin/gatetest.js --suite quick` and the secrets module on the export; then Craig reviews and flips.
5. **Do not do** (until Craig says): push to GitHub `origin`, change repo visibility, or rename anything. The export script is a separate build-plan item.

## Not checked

- Dangling and unreachable objects; Gluecron server-side data (PR bodies, issues, CI logs, workflow secrets listing); the GitHub mirror `crclabs-hq/GateTest` (frozen at 9b42cb60, a separate copy of history).
- Entropy-based secret detection; any pattern outside the vendors listed in section 1 (Sentry, Neon, Vultr, Cloudflare, Tallrig tokens were covered only by the keyword-and-value grep, not by prefix).
- Live validity of any token or fixture (no network calls).
- The full text of `docs/trainer/` and the chat logs (searched for shapes and keywords only; prose secrets would not be caught).
- Binary assets: `docs/screenshots/` (200 files) and `website/public/` were not opened.
- Dependency licence enumeration (`npm ls` licences for `package.json`, `website/package.json`, the extension and MCP packages).
- Whether the colleague named in deploy docs agrees to be named.
