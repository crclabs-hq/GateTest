# PROGRESS: the 2026-11-16 redesign changeover

This is the work list for the 2026-11-16 redesign changeover to the glossy finish specified in `DESIGN.md`. A session claims an item by changing `[ ]` to `[IN_PROGRESS - <session or branch>]` in a commit before editing anything. A finished item is `[x]` with its pull request number. The repo's merge contract and `docs/plans/build-plan.json` still govern; this file tracks one workstream and does not replace them. Items the run did not execute are in `BLOCKERS.md`.

1. [IN_PROGRESS - docs/design-gloss-and-progress] DESIGN.md rewritten for the glossy finish; PROGRESS.md and BLOCKERS.md added
2. [IN_PROGRESS - fix/fakefix-removed-test-identity, PR 8813] fakeFixDetector `assertion-removed` judges removed or re-valued tests by ownership (unblocks item 3)
3. [ ] Admin shell: glossy tokens, Schibsted Grotesk, single dark theme, glass rail and top bar (re-value branch `design/admin-matte-shell`; restore the two contrast-ratio pins in `website/e2e/admin-tokens.spec.ts` as exact ratios)
4. [ ] Admin screens restyled to the shared glossy parts, one item each:
   - 4.1 [ ] Overview
   - 4.2 [ ] Health
   - 4.3 [ ] Triage
   - 4.4 [ ] Compliance
   - 4.5 [ ] Feedback
   - 4.6 [ ] Support
   - 4.7 [ ] Learning
   - 4.8 [ ] Pipeline trace
   - 4.9 [ ] Integrations
   - 4.10 [ ] Secrets (with its dialogs and drawers)
   - 4.11 [ ] Ops app
   - 4.12 [ ] Launch
5. [ ] Admin: skeleton loading states and the "not read" state on every panel
6. [ ] Admin: Cmd+K command palette (navigation and existing actions only), built on the console's existing `CommandPalette.tsx` and `commands.ts`, not a second one
7. [ ] Admin: live status indicator in the top bar from the existing status endpoint
8. [ ] Scan report page in the glossy look
9. [ ] Public shell: fonts, tokens, glass header from `site-nav.ts`, footer
10. [ ] Home page: hero (gate and cubes, poster and video container), real-scan showcase, checks marquee, proof, run-it-yourself, three answers, report shot, numbers plate, audience cards, pricing strip (shown only when sales are open), closing band
11. [ ] Remaining public pages swept to the new tokens (modules, precision, how it works, compare, status, wp, web, developers, pricing, stack, legal, login, dashboard)
12. [ ] Flagged console second palette (`website/app/admin/(console)/_ui/tokens.css`) and `tests/console-ui-tokens.test.js`
13. [ ] Hero film: looping muted video with still poster and reduced-motion fallback
14. [ ] Verification pass: website e2e, accessibility 100, Lighthouse performance 95+, 320px to 2560px
