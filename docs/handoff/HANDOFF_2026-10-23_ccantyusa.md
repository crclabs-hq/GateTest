# Handoff — 2026-10-23, account ccantyusa → ccanty48co (usage at 96%)

**Read first:** [CHATLOG_2026-10-20_to_23_ccantyusa.md](CHATLOG_2026-10-20_to_23_ccantyusa.md)
(the full conversation: why each decision was made), then `docs/handoff/LEDGER.json`
(what is open), then `CLAUDE.md`. The code of record is **gluecron.com/ccantynz/gatetest**;
GitHub `crclabs-hq/GateTest` main is a frozen mirror. Always write PR links as
`https://gluecron.com/ccantynz/gatetest/pulls/N` — a bare `#N` links to GitHub in Craig's app.

## Pinned sessions to recreate on the new account (same titles, ⭐ prefix)
Craig keeps the same pinned set on every account. Start each as a new session with
the title below and point it at its repo's own handoff/ledger:
1. ⭐ Tallrig — CURRENT
2. ⭐ Tallrig vs Cloudflare
3. ⭐ Tallrig - APP
4. ⭐ Tallrig metal-1
5. ⭐ Tallrig vs Vercel
6. ⭐ Tallrig onboarding
7. ⭐ Gatetest  ← this one (repo crclabs-hq/GateTest; code of record Gluecron ccantynz/gatetest)
8. ⭐ Gluecron

## State at handoff (measured 2026-10-23T02:37Z)
- **Production is current:** gatetest.io serves `51a4bf08` = Gluecron main (built 2026-10-22T19:07Z). The box deploys from Gluecron.
- **Merged 2026-10-21/22:** owner-docs check (6712), sweep skip (6725), FP batch 1 (6785), --auto-pr Gluecron PRs (6788), engine robustness (6790), FP batch 2 (6795), docs refresh (6796), FP batch 3 (6803, merged early at an unreviewed head) + its fixes (6878).
- **Open:** https://gluecron.com/ccantynz/gatetest/pulls/6906 — owner docs 2026-10-23 + this handoff (independent APPROVE on 1841707e; CI run 254 GREEN on 1841707e; Craig paused the merge — merge it first, re-review the handoff commit). https://gluecron.com/ccantynz/gatetest/pulls/6903 — Ops app server API (adversarial security review was running; Craig was offered a 4-way split for the size-risk score).
- **Branches built, not yet PR'd:** `feat/support-agent-store` (support B, done), `feat/support-inbound-email` (support D, done; needs 5 env-catalogue entries), `feat/corpus-verdicts` (itemised verdict gate: 48 real / 106 FP / 1 env — regenerate after batch 4), `fix/fp-web-a11y-perf` (batch 4, builder may not have finished), `feat/support-agent-core` / `feat/support-agent-ui` (support A/C — check for commits; relaunch if empty). All live in the session container; if the container is gone, rebuild from the plan + chat log.
- **iOS Ops app:** brief delivered to Craig's MacBook Remote Control session ("mac-tender-fog"); branch `feat/ops-ios-app`, `apps/ios/**` only; contract = `website/app/lib/ops-app/app-api.js` on `feat/ops-app-api`.

## Account-bound things the new account must redo
- Cloud → Mac messaging needed Craig's one-time trusted-device approval; the new account must approve again.
- No scheduled check-ins are pending from this account.
- Gluecron MCP tool allow rules are in `.claude/settings.json` on main (Craig added them 2026-10-22); a fresh session picks them up.

## Waiting on Craig
1. Fix route tier allow-list: a $29 Quick / $99 Full payment can unlock a $199 fix PR (billing logic — Boss Rule).
2. Who/what merged 6803 and 6795 without the driving session (auto-merge on green suspected; asked the Gluecron session).
3. Box-158 secret rotation confirmation.
4. Apple steps for the Ops app (App ID io.gatetest.ops, APNs .p8 key into box env, team in Xcode).
5. Inbound email for support@ (Resend Inbound) when the support agent lands.
6. Business setup advice given in chat (NZ HoldCo + subsidiary per platform, USD revenue, US servers/PE question, US move, family trust, s21 contracting-out agreement) — Craig asked for a one-page brief for his accountant/lawyers; not yet written.
