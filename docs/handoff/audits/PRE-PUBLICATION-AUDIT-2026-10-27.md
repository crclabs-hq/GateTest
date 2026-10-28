# Pre-publication audit: ccantynz/gatetest, 2026-10-27 (GT-D.0, decision D-AK)

Craig decided on 2026-10-27 that the source goes public. This audit was run first, and it was read-only. It contains no secret values: findings give a path, line, commit and type only.

**Status:** report delivered to Craig. Nothing is published, and nothing is pushed to GitHub, until he reviews this report and flips visibility himself (D-AK).

**This file is internal.** It sits under `docs/handoff/`, which the audit itself says must move to a private repo before publication.

## 1. Secrets in history

**Scope:**
- 4279 commits (`git rev-list --all`), 287 branches and 8 tags.
- 1941 commit-message lines.
- A 72 MB patch stream.

**Method.** gitleaks was not installed, so the scan used a 26-pattern regex set:
- AWS, GCP, Stripe, GitHub, Anthropic, OpenAI, Slack, Sentry, Resend and npm tokens;
- PEM blocks, JWTs and database URLs;
- `gtmcp_` keys;
- generic assignments.

The repo's own scanner also ran: `node bin/gatetest.js --module secrets` on a `git archive HEAD` copy. Result: GATE PASSED, 0 blocking, 4 low-confidence warnings, all in `tests/`.

**Raw hits in added lines: 847.** No hit is confirmed live. Every vendor-shaped hit is in one of:
- a test fixture;
- a detector regex;
- documentation, such as AWS's published example key or the `gluecron:allow-secret` fixtures.

No PEM body exists anywhere in history. No real `.env`, `*.pem`, `*.key` or dump file was ever committed.

**Fixture-shaped values still in HEAD.** These can't be verified offline, so the owner should confirm them:

| Type | Path:line | First commit | Note |
|---|---|---|---|
| AKIA-shaped key ID, not the AWS documentation example | tests/secrets-interpolated-credentials.test.js:118 | f410203d36 | Detection fixture. **Confirm in AWS it is not an active key.** |
| Sentry-shaped tokens | tests/external-integrations-store.test.js:68, 165 | 893c447067 | "Real-shaped" fixture |
| JWT-shaped | tests/feedback-loop.test.js:79 | 3788d7419b | Fixture |
| whsec-shaped | tests/secrets.test.js:289 | 412482d2a1 | Fixture |
| sk_live-shaped | tests/infra-scanner.test.js:91; tests/health-composite.test.js:201; tests/secrets-reference-not-literal.test.js:56 | various | Fixtures |
| npm-token-shaped | tests/npm-release.test.js:38; tests/corpus-express-blockers.test.js:67 | various | Fixtures |
| Planted API key | benchmarks/bench-target/src/auth/login.js:9 | c6a33cd2cc | Deliberately planted bug |
| Default Postgres password, 8 chars | docker-compose.yml:14, 44, 72 | 1164435dbc | An env-overridable fallback (`${POSTGRES_PASSWORD:-…}`), the same word as the default user and database name. Weak but not a secret by itself; it matters only if a deployed database kept the default. The DB port binds to 127.0.0.1, but the app binds `3000:3000` on all interfaces. |

**History-only values, no longer in HEAD.** All look like placeholders by shape:
- a `DATABASE_URL` with an 8-char password (1164435dbc);
- an `OPENAI_API_KEY` value in env-catalogue.js (423973ebae);
- `ANTHROPIC_API_KEY` and `GITHUB_TOKEN` values in scripts/proofs/run-ai-fixer-demo.sh (ed65dc69d8).

### Rotate or confirm before publication

Once history is public, anything ever committed counts as exposed.

1. **CRON_SECRET.** It was pasted into chat on about 2026-10-19 (redacted in the chat log; rotated at the time per the log). Confirm the old value is dead.
2. **The AKIA-shaped ID** at tests/secrets-interpolated-credentials.test.js:118. Confirm it is inactive in AWS.
3. **The compose default Postgres password** (docker-compose.yml:14, an 8-char `${POSTGRES_PASSWORD:-…}` fallback). Confirm no deployed database kept the default; consider removing the fallback so the variable must be set.
4. **The 8-char DATABASE_URL password in history** (1164435dbc). Probably the same compose default as item 3; covered by the same check.

No real Anthropic, Stripe, GitHub, Resend or npm credential was found.

## 2. Personal and internal data in the current tree

**Chat logs: move private.**
- docs/handoff/CHATLOG_*.md and docs/handoff/pins/gatetest-session.chatlog.md.
- They contain Craig's words verbatim and a personal and financial passage (CHATLOG_2026-10-20_to_23_ccantyusa.md:1071-1077).
- They also contain SSH public keys and machine names (`ccant@Mac`, `DESKTOP-…`, `root@vultr`).

**Emails:**
- Personal addresses in tests/notify-store.test.js, docs/HANDOFF.md and the chat logs.
- **Every commit carries personal author emails.**

**Internal hosts:**
- A Tailscale IP (54 hits) and the private bind address 10.0.1.1 (48).
- Three public box IPs. These appear in scripts/deploy/**, docs/deploy/**, docs/ops/**, LEDGER.json, website/app/lib/platform-config.js and tests.

**Third-party personal data:** docs/trainer/*hacker-news* holds about 1,854 HN usernames and their comment text. Move it private.

**Names to confirm:**
- "AlecRae" (94 hits, including in src/core/gitignore.js and src/core/operator-cli.js).
- "Holden Mercer" (.holdenmercer/).

**IDs (not secrets):** the GitHub App ID and the App client ID.

**Legal drafts:**
- docs/legal/** contains `[LEGAL ENTITY NAME]`.
- website/app/legal/_facts.js has LEGAL_ENTITY "GateTest" and POSTAL_ADDRESS null.

**`.env.example` files:** all placeholders.

## 3. Licence

- The root LICENSE is MIT, "Copyright (c) 2026 GateTest". The holder is a trading name, not a registered entity.
- The nested LICENSE files are all MIT, and every `package.json` that declares a licence says MIT.
- The site claims MIT in several places, including:
  - the terms pages (website/app/legal/terms/terms-content.ts:28, 57);
  - Pricing.tsx:267;
  - pricing/page.tsx:38;
  - lib/distribution.ts:109;
  - several "CLI is MIT-licensed" pages.
- **Conflict.** The root MIT licence has no carve-out for `website/` (the hosted service). website/app/legal/terms/terms-content.ts:118 says the hosted Service may not be copied. Carve out `website/` or move it before publishing.

## 4. Third-party code

- No vendored third-party source, and no `node_modules` tracked.
- vendor/thin-action is GateTest's own code; its SOURCE.json points at a URL that returns 404.
- Of the 202 binary assets, one was viewed.

## 5. Recommendation

| Path | Call |
|---|---|
| src/, bin/, lib/, action.yml, integrations/ (minus infra/), packages/mcp-server, vscode-extension/, wp-plugin/, templates/, arena-scaffold/ | Keep public |
| tests/ | Keep, after scrubbing IPs and personal emails |
| reliability-corpus/, corpus/, benchmarks/ | Keep |
| docs/API, ARCHITECTURE, MODULES, DOCTRINE, precision/, benchmarks/ | Keep |
| README.md, LICENSE, CONTRIBUTING.md, Dockerfile | Keep |
| docker-compose.yml | Scrub the default password |
| .github/workflows/, .gluecron/workflows/ | Move private, or scrub host and runner names |
| CLAUDE.md, docs/ROADMAP.md, docs/HISTORY.md | Move private |
| docs/handoff/**, docs/trainer/** | Move private |
| docs/ops/**, docs/deploy/**, scripts/deploy/**, integrations/infra/ | Move private |
| .holdenmercer/, .claude/ | Move private |
| docs/legal/**, CRAIG-MORNING-CHECKLIST.md, MARKETING.md, LAUNCH_READY.md, docs/launch/, docs/admin-audit/, docs/marketplace/CRAIG-* | Move private |
| website/ | Split: public copy and the docs site stay public; admin routes, stores and deploy config move private |
| vendor/thin-action/SOURCE.json | Fix the dead URL |

**History: publish a fresh, squashed public mirror built from a scrubbed tree.** Do not filter-repo the existing history:
- 4279 commits, 287 branches and 8 tags would all need rewriting;
- the SHAs cited in docs would break;
- every commit carries personal emails.

The full private repo stays the history of record.

## Not checked

- Unreachable or dangling objects.
- Gluecron server-side data: PR bodies, issues and CI logs.
- Entropy-only scanning; gitleaks was not installed.
- Secrets written in prose inside the chat logs; only shape and keyword scans were run.
- The full text of docs/trainer.
- 201 of the 202 binaries.
- Live verification of any token; no network calls were made.
- Who "AlecRae" is.
