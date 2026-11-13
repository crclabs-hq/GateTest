<!-- Archived 2026-10-28 at the ccantyusa → ccanty48co handoff: a byte copy of this session's plan-mode file (/root/.claude/plans/crispy-wandering-cat.md, last written 2026-10-22 18:15Z). It is a dated record, not live state: the support agent was rebuilt after Craig's 2026-10-25 "rebuild", PRs 6878/6795 merged long ago, and the Ops app is GT-F.36 / D-AF in docs/plans/build-plan.json, which wins on status. -->

# Plan: GateTest support agent ("award-winning customer service") + keep the precision program moving

## NEXT ACTIONS (2026-10-22 ~18:00Z, Craig's answers: start the Ops app now; he has an Apple Developer account; merge #6878 and #6795 when they are green and approved; "we already have a remote working to the laptop")

1. **PR https://gluecron.com/ccantynz/gatetest/pulls/6878** (restores the 15 vulnerabilities to detection).
   - CI run 249 is GREEN on `f7ab255e`.
   - Next: an adversarial re-review, using the 15 probes from the #6803 review plus multi-match and shadowing variants.
   - Then record CI and review on the PR, and merge.
2. **PR https://gluecron.com/ccantynz/gatetest/pulls/6795 is already MERGED**, by something other than this session. This is the second time today; #6803 was the first, and it was merged while its review still said CHANGES NEEDED.
   - Find the actor. Check `list_sessions` / `ListAgents` for a session running a merge pass, and ledger entry `watch-merge-pass`. Ask it to require an APPROVE on the exact head before merging. Report to Craig.
3. **GateTest Ops app.** Native SwiftUI, iPhone and iPad, admin-only v1. The work splits across two machines:
   - **This cloud session builds the server.**
     - New `website/app/api/admin/app/*` routes behind the existing admin gate:
       - overview: production commit vs Gluecron main, last deploy, Tallrig and Gluecron health
       - merge queue: open PRs with CI state and whether an approval is recorded on the exact head, plus a flag for merges that had no approval
       - owner queue, from `blocking-on-craig.json`
       - support tickets and CSAT, from part B's store
       - spend, from the usage ledger and spend guard
     - Actions, each with server-side step-up (a WebAuthn passkey assertion) and an audit row:
       - merge: the server checks green plus approval before calling the Gluecron API with its own token
       - mark an owner item done: a commit through the Gluecron API
       - approve deploy: recorded only for now; the box-side deploy hook comes later
     - Device registration, and an APNs sender (token-based `.p8` key; env `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_KEY_P8`, `APNS_BUNDLE_ID`, each added to `.env.example` and the env catalogue).
     - Alerts:
       - production behind main
       - deploy failed
       - main red
       - a merge without approval
       - support ticket opened
       - spend cap reached
     - Tests: auth required, step-up required, merge refused without approval, no secrets in responses.
   - **Craig's laptop session (Remote Control, has Xcode) builds the iOS app** in `apps/ios/GateTestOps`.
     - SwiftUI, iOS 17+.
     - Tabs: Overview, Merges, Owner list, Support, Spend.
     - Face ID through LocalAuthentication before each action, push registration, an iPad split view, and a lock-screen widget showing production status.
     - It builds with `xcodebuild` and runs in the simulator.
     - Steps:
       - Find that session with `ListAgents` / `list_sessions`. It is the remote-control session on the MacBook.
       - Send it the brief: the API contract, and exact file ownership (`apps/ios/**` only).
       - It commits to a Gluecron branch, and this session reviews and merges.
   - **Craig's hands, with click-by-click steps sent with the build:**
     - In the developer portal, create App ID `io.gatetest.ops` with Push Notifications enabled.
     - Create an APNs Auth Key (`.p8`), and put the key, key id and team id into the box env.
     - Set his team in Xcode once.
4. **Support agent.**
   - Integrate B and D, both done. Check whether the A and C builders survived the restarts by looking for commits on `feat/support-agent-core` and `feat/support-agent-ui`, and relaunch any that didn't.
   - Do the integration fixes listed below.
5. **Batch 4** (`fix/fp-web-a11y-perf`): check whether its builder survived, and relaunch it if not.
6. **Rule from Craig:** always write full Gluecron links (`https://gluecron.com/ccantynz/gatetest/pulls/N`), never a bare `#N`. The client links a bare number to GitHub.

## STATUS AT 2026-10-22 ~17:40Z (read first)

### Urgent: `main` has a security regression
- PR #6803 (FP batch 3) was merged at 17:00:30Z at head `9c50e84a`. That is the version its adversarial review returned CHANGES NEEDED on. It came from the shared account, not from this session; likely another session's merge pass.
- On `main` now, 15 real vulnerabilities go quiet: SQL splice, innerHTML, nPlusOne, python sql-concat, and root `integration/` downgrade.
- The fixes are built and tested as **PR #6878** (`fix/fp-security-flow-review`, head `f7ab255e`): 6 fix commits plus a clean merge of `main`. The 8 touched test files PASS.
- **Next:** adversarial re-review of #6878, Gluecron CI GREEN, then merge. This goes first.
- **To find out:** who or what merged #6803. Check the other sessions' merge pass (ledger `watch-merge-pass`) and whether Gluecron auto-merge is on for PRs with green CI. Ask that every merge pass require an APPROVE recorded on the exact head, not just green CI.

### Ready to merge, held only for Craig's go
- **#6795** (FP batch 2): adversarial APPROVE on `c8d1a51c`, and CI run 247 GREEN on `1539a24d`, which adds only merges of `main`. Craig stopped the merge call to ask a question; it merges when he says go.

### Support agent
| Part | State |
|---|---|
| **B** (store, account context, escalation, admin) | DONE on `feat/support-agent-store`, 6 commits, 95 tests |
| **D** (inbound email) | DONE on `feat/support-inbound-email`, 3 commits, 33 tests |
| **A** (knowledge, router, Opus 5.5) | builder running, or killed by the restart, so check its output |
| **C** (widget, /support, dashboard) | builder running, or killed by the restart, so check its output |

Integration fixes the orchestrator owns, from the B and D reports:
- Add D's 5 env vars to `website/app/lib/env-catalogue.js`. `tests/admin-secrets-wiring.test.js` is red on D's branch until this is done.
- Add a `headers` passthrough to `mail-transport.js` `deliver`, for In-Reply-To, References and Auto-Submitted.
- Add `{href:"/admin/support", label:"Support"}` to `AdminShell.tsx`.
- Make part A put `confidence` on the `done` event, and never pass the e-mail address into the prompt.
- Keep or update the cookie fact `gatetest-chat-history-v1`, which now holds only the conversation id.
- B's `openTicket` and D's `escalate` must not both e-mail support@.

Craig decisions surfaced by B:
- the reply-time promise ("2 business days" is a guess)
- whether to bump the privacy `EFFECTIVE_DATE`

### FP batch 4
The builder on `fix/fp-web-a11y-perf` is running, or was killed by the restart. Check.

### Craig's "does GateTest need an app?"
The answer given: no native mobile app. Recommended instead:
1. Submit the GitHub Marketplace App listing, the biggest distribution step and already on his owner list.
2. Make the dashboard an installable PWA with push notifications for "PR blocked" and "fix PR ready", after the support build.

He was asked to confirm what he meant; the answer is pending.

### Merge prompts
Craig's allow rules are on `main` (`57bd5b4d`), but this session loaded its settings before they landed, so merges still prompt. A fresh session stops this.

---

## Context
Craig (2026-10-22): "before we launch we will need an award winning customer service driven by opus 5.5 and a customer service agent that can answer questions"; "please add extra agents when needed".

His decisions:
- **Model routing:** the cheap model answers first. Hard questions escalate to Opus 5.5 (`claude-opus-5-5`).
- **Access:** answers questions and can read the signed-in customer's *own* account. It takes no action that touches money.
- **Escalation:** an email ticket to support@gatetest.io.
- **Surfaces:** a widget on every page, a `/support` page, inside the dashboard, and auto-replies to support@ email.

What exists today (Explore, at gluecron/main `57bd5b4d`):
- **Chat route.** `website/app/api/chat/route.ts` streams SSE through a raw `fetch`.
  - It uses `CHAT_MODEL = CHEAP_MODEL`, which is `claude-sonnet-5`, with 1024 max tokens.
  - It has no auth, no server persistence (history lives in localStorage), and no retrieval.
  - Its rate limit is in-memory and fails open (`lib/rate-limit.js:50`).
  - It does check the daily spend guard (`lib/server-spend-guard.js`), and records spend after the call.
- **Widget.** `components/ChatWidget.tsx` is mounted on every page (`layout.tsx:212`).
- **Prompt** (`lib/chat-system-prompt.js`) is hand-typed and wrong:
  - It omits Continuous $49/mo, MCP $29/mo and web scan $29, yet calls its list "complete".
  - It says there is no email and no human support, which contradicts support@ in the Footer, Pricing and billing pages.
  - It claims conversations are recorded; they are not.
  - It mixes "122 modules" with "90+".
- **Missing pieces:**
  - No `/support` page, no ticket table, nothing reading inbound mail, and no docs search.
  - Opus 5.5 is not in `engine-models.js`, and `MODEL_PRICING` (`src/core/budget-tracker.js:29`) lacks it. An unknown id is charged at the highest known rate.
- **Account data an agent may use:**
  - session `gatetest_customer` (`lib/customer-session.ts`)
  - `/api/dashboard`, which reads `scans` and `customers`
  - The subscription stores have no per-customer lookup. `scan_history` is keyed by repo hash.
- **Guard tests:**
  - `tests/public-copy-vendor-neutral.test.js` forbids model and vendor names in public copy, the chat prompt file and both engine-models twins (identifiers are allowlisted via its helper).
  - `tests/chat-system-prompt.test.js` pins the current prompt. Its "latest Opus" test actually asserts sonnet.

## Design

### 1. Knowledge, generated rather than typed (doctrine 4 and 7)
New `website/app/lib/support-knowledge.js` builds one grounded fact sheet at module load, entirely from the one-definition sources:
| Facts | Source |
|---|---|
| Prices and tiers | `checkout-tiers.ts` and `Pricing.tsx` data |
| Module counts | `data/site-stats.json` |
| Legal and sub-processors | `legal/_facts.js` |
| Docs and FAQ text | `docs/*` page content, `components/v2/Faq.tsx` |
| Contact address | `site-url.js` `SUPPORT_EMAIL` |
| Precision numbers | `data/precision.json` |

Each fact carries a stable `id` and a `source` path, so every answer can cite.

The hand-typed PRODUCT_FACTS block in `chat-system-prompt.js` is removed, and the prompt keeps only behaviour rules. The rules change:
- support@ exists, and a human answers it.
- Conversations are now recorded, and the prompt says so truthfully.
- Never invent a price, limit or feature not in the fact sheet.

Test: every price, tier and count in the fact sheet equals the source module it came from, so the sheet cannot drift.

### 2. Router: cheap first, Opus 5.5 on hard questions
New `website/app/lib/support-agent.js`, a pure orchestrator with the model call injected so it can be tested:
1. Pre-route: `quickFilter` for injection (reused), then a rule-based "obviously hard" check.
   - It goes straight to Opus 5.5 for: account or billing disputes, a failed scan with an error, security or vulnerability questions, a customer who repeats a question, or any message over N characters with code in it.
2. Otherwise the cheap model answers with structured output: `{answer, citations:[factId], confidence:'high'|'low', needs: 'none'|'deep'|'human'}`.
3. Validation, in code and not left to the model:
   - Each citation id must exist in the fact sheet.
   - Any price, tier or number in the answer must appear in a cited fact.
   - If validation fails, or `confidence: low`, or `needs: deep`, the same turn goes to Opus 5.5 with the same knowledge plus account context.
4. If Opus 5.5 returns `needs: human`, or also fails validation, the agent says so plainly and opens a ticket (section 4). It never guesses.

Models:
- Add `SUPPORT_DEEP_MODEL = 'claude-opus-5-5'` to both `engine-models` twins, overridable by `GATETEST_SUPPORT_DEEP_MODEL`. `CHEAP_MODEL` stays as the first line.
- Add the `claude-opus-5-5` price row to `MODEL_PRICING`, verified with the claude-api skill before typing it, so spend is metered correctly.
- Prompt caching (`cache_control`) goes on the fact sheet and rules. The current header comment claims this already happens; it doesn't.

Spend (Meter 3, Usage Doctrine #9):
- All calls go through the existing `server-spend-guard`.
- Add a sub-cap `GATETEST_SUPPORT_DEEP_DAILY_USD` (with a `.env.example` line) for the Opus share.
- When either cap is reached, the agent answers from the cheap model only, or offers the support@ ticket. It says "deep answers paused for today", never a silent failure.
- BYOK is not applicable here.

### 3. Account context: read-only, the customer's own data only
New `lib/support-account-context.js`, which takes the identity only from the verified session (`customer-session.ts`). It reuses the `/api/dashboard` queries for the customer's scans (status, tier, date, failure reason) and their plan. Subscriptions are looked up by the session email or by repos joined from the customer's scans.
- Never another customer's data, never secrets, never Stripe objects.
- Anonymous visitors get no account context. The agent tells them to sign in for account questions.
- No action touches money. Refunds and plan changes are always a support@ ticket.

### 4. Persistence, tickets and escalation
New `lib/support-store.js` plus DB tables:
- `support_conversations` (id, customer_id null, surface, started_at, csat)
- `support_messages` (conversation_id, role, model_tier cheap/deep/none, citations, tokens, cost_usd, created_at)
- `support_tickets` (id, conversation_id, customer email, summary, status, created_at)

Behaviour:
- Writes are parameterised.
- Retention follows the privacy page, and the privacy and legal copy is updated in the same commit (Sync Rule). Sub-processors are unchanged, because the model provider is already listed. Verify that.
- The rate limit moves to a DB-backed limiter, replacing the in-memory Map, which is banned by the Bible.
- Escalation: create a ticket, then email support@ through `mail-transport.js` with a summary and transcript link. The customer gets a confirmation email with the ticket id and an honest reply-time promise.
- `/admin/support` lists conversations, tickets, CSAT, the cheap→deep escalation rate and cost per day, behind the existing admin gate.

### 5. Surfaces
- **Widget.** `ChatWidget.tsx` gets:
  - streaming answers with "sources" chips (cited fact titles and links)
  - a 👍/👎 per answer, which feeds CSAT
  - an "Email a human" button that opens a ticket
  - server-side history (localStorage keeps only the conversation id)
  - accessibility to WCAG 2.2 AA
- **`/support` page.** A help centre: the agent full-width, the docs and FAQ listed from the fact sheet, and a ticket form as the fallback. Linked from the Footer.
- **Dashboard.** The same component, signed in, with the account context on.
- **Inbound email auto-reply:**
  - New route `/api/support/inbound`. It verifies the provider's webhook signature, parses the email, and runs the same agent with no account context unless the sender matches a customer.
  - It sends the reply automatically only when the cheap or deep answer passes validation with high confidence. Otherwise it creates a ticket and sends a "we've got it" acknowledgement.
  - It replies from support@ and threads by Message-ID.
  - **Craig-hands:** turning on inbound delivery (Resend Inbound or the Tallrig comms inbound route, pointed at `https://gatetest.io/api/support/inbound`, plus its signing secret in the box env). It ships behind `SUPPORT_EMAIL_AUTOREPLY=on`, off by default, and is listed in `docs/ops/blocking-on-craig.json`.
  - Adding the inbound provider is an external-integration item. Craig's choice of this surface is taken as the authorisation, but the provider is whichever one he enables.

Public copy names no vendor or model. The UI says "GateTest assistant", and the vendor-neutral test keeps passing.

### 6. "Award-winning" made measurable
- **Eval set.** `tests/fixtures/support-evals.json` holds 40+ real-shaped questions across pricing, plans, how-to, troubleshooting, account, billing dispute, security, off-topic and prompt injection. Each records its expected facts, the tier it must route to, and whether it must escalate.
- **CI test (mocked model):** checks routing, validation and the "never invent a price" rule.
- **`scripts/support-eval.js`:** a live run on the real models that reports accuracy, groundedness, escalation and cost per answer. It runs before launch and weekly.
- **Targets before launch:**
  - 100% of price and limit answers grounded
  - 0 invented facts on the eval set
  - first-line resolution ≥ 80% on the cheap model
  - median first token < 1.5 s
  - every ticket acknowledged by email within 1 minute

## Build: parallel agents with disjoint files (Craig: "add extra agents when needed")
Interfaces are fixed first, in this plan:
- `getFactSheet() → {facts:[{id,title,text,source,url}], version}`
- `runSupportTurn({messages, surface, session, deps}) → stream of {type:'token'|'sources'|'tier'|'ticket'|'done'|'error'}`
- `supportStore.{startConversation, appendMessage, setCsat, openTicket, listForAdmin}`

| Builder | Owns (disjoint) |
|---|---|
| A: knowledge + router + models | `lib/support-knowledge.js`, `lib/support-agent.js`, `lib/chat-system-prompt.js`, both `engine-models` twins, `src/core/budget-tracker.js` price row, `api/chat/route.ts`, the eval fixture + `scripts/support-eval.js`, and their tests |
| B: store + escalation + admin | `lib/support-store.js` + migration, `lib/support-account-context.js`, the DB rate limiter, the escalation mailer, `app/admin/support/*`, privacy copy |
| C: surfaces | `components/ChatWidget.tsx`, `app/support/page.tsx`, dashboard embed, Footer link |
| D: inbound email | `api/support/inbound/route.ts`, signature verification, threading, flag, `.env.example`, the blocking-on-craig item |

- B, C and D code against the interfaces above with stubs. Integration happens in a final orchestrator PR.
- Each builder starts from current Gluecron main, not the 9b42cb60 worktree default.
- Each PR gets an adversarial review: injection attempts, cross-customer data access, invented prices, spend-cap bypass. Merge on Gluecron CI GREEN plus review.

## Precision program (continues in parallel)
- **In flight:** batch 2 (#6795) re-review, batch 3 rework, batch 4 builder.
- **Then:** the verdict gate (regenerated after the batches merge), then the remaining ~58 untriaged false positives.
- **Already merged:** #6712, #6725, #6785, #6788, #6790, #6796.

## Still blocked on Craig
- Fix-route tier allow-list.
- Box origin flip to Gluecron. Production is still on the 12 Oct build, so none of this reaches customers until it happens.
- Box-158 rotation confirmation.
- Enabling inbound email.

## Verification
- **Unit:**
  - fact sheet equals its sources
  - router decisions on the eval set (mocked)
  - validator rejects an uncited price
  - account context never returns another customer's row (two-customer fixture)
  - spend caps produce "paused", never a silent failure
  - inbound route rejects an unsigned body
- **Full fast suite**, plain and with `GITHUB_ACTIONS=true`.
- **Website:** `cd website && npx tsc --noEmit && npx next build`.
- **Gate:** the quick self-scan, run last.
- **Live, before launch:** `node scripts/support-eval.js` against real models, meeting the targets above.
- **Manual:**
  - The widget answers, cites, escalates, and emails a ticket. Check this on the box once it deploys from Gluecron.
  - `/admin/support` shows the conversation and its cost.
