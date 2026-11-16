# Review comments to post when the git host is reachable

These reviews were done offline on commits that existed only locally (host down from 2026-11-10T20:50Z). Post each as a PR comment AFTER the head named is on the host.

## PR 8478 (A14 Customers) — APPROVE on 9eeae5a972cac5d6a9019dce0ee193422ed3bc92
Independent delta review over d91ab6c6. Cause: the site build failed because the client component CustomerEntity.tsx value-imported constants from lib/control/read/customers.ts, which reaches the database driver. Fix: the constants live in a new import-free lib/control/customers-shared.ts, re-exported (not redefined) by the read module.
- Reviewer walked the value-import graph of all five client files: none reaches db, read/*, actions/* or a Node built-in.
- The new import-graph test is a real control: pointing the import back at the read module fails it ("CustomerEntity.tsx reaches the server").
- The honest-wording guard covers the moved "not enforced" strings. Search rule, masking, reveal and row checks untouched.
- Tests: 4 unit files pass; heavy two-tenant and rowcount on real PostgreSQL pass, 0 skipped; tsc exit 0. Scanner (fakeFixDetector, noSlop) on the package diff: passed.
- Builder: npm ci + npm run build completes with this page.
Not checked: "CI — merge gate" on this head; the site build by the reviewer; a browser.

## PR 8483 (A12 Watches) — APPROVE on 1c51b3cc18115ea14298fc2fac67798a75311718
Independent delta review over 93475d11. Cause: same class of build failure; WatchdogPanel.tsx (client) imported STALE_RUN_DAYS from read/watches-repos.ts. Fix: the two freshness windows moved to the client-safe watches-wire.js; the read re-exports them.
- All 7 client files walked: no server module reached.
- watchdog-freshness-gate still protects both windows in their new home.
- Finding, not blocking: this package has no test that would catch a client-to-server import coming back (being added).
- Size facts: WatchdogPanel.tsx is +96/-410 = 506 changed lines against a per-file error ceiling of 500 (src/modules/pr-size.js default; .gatetest.json has no per-file override). The size override line does not waive the per-file ceiling. Owner's decision.
- Tests: 4 unit files pass; heavy watches-rowcount on real PostgreSQL passes; tsc exit 0. Scanner on the package diff: passed.
Not checked: "CI — merge gate"; the site build by the reviewer; a browser.

## PR 8480 (A11 Scans) — APPROVE on 9c75247e8c12c199d35209024c6b12b23684470c
Independent delta review over ee9f9147. The scanner flagged a removed assertion at tests/heal-ssh-auth.test.js:45 after the SSH heal route became a 410 tombstone.
- Three assertions added in place, on the route's code with comments stripped: no process.env; no request body read; no SSH code. True of the tombstone; the reviewer added process.env, then req.json() + runHeal() to the route and each failed the test; reverted. The heal library's own tests untouched.
- "New scan" button: disabled while the request is in flight and re-enabled on success, refusal and network failure; no double submit. New operator wording: "Queueing".
- Client files reach no server module.
- Tests: 4 files pass; tsc exit 0. Scanner on the package diff: passed.
Not checked: "CI — merge gate"; the site build by the reviewer; a browser.

## PR 8482 (A19 Health) — APPROVE on 13cea31826e266e704222bd706eceb47618f67d3
Independent delta review over aab98815. Delta: website/e2e/admin-health.spec.ts only, +5 lines.
- One assertion that had really been lost is restored: the panel's read stamp (.gt-read-stamp, "Read just now / Ns ago").
- The old "build ahead of main by 3 commits" test is replaced by a failed-pull test with five assertions; commit counts no longer exist (no git-host compare).
- Every selector and exact string checked against the components: all match.
- Minor: the old exact "Not run yet" stamp wording is no longer asserted (replaced by the cannot-tell state and "the self-test has not been run").
- Tests: 4 files pass; tsc exit 0. Scanner on the package diff: passed. Builder: site build completes; heavy signed-in smoke 116 pass on real PostgreSQL.
Not checked: the spec was not run; "CI — merge gate".

## PR 8477 (A10 Fleet) — APPROVE on 693e05910eccec8417b778746128d4f19470818a
Independent delta review over 881df0e7 (13 files, +66/-78). Three combined-tree findings fixed.
- Git-host reads moved out of the control core to website/app/lib/fleet-trace/. A real separation: nothing under lib/control or api/control references a git host; tests/control-events.test.js is untouched and still fails when a GitHub write is added under lib/control (mutation run). The gatherers make GET calls only; the marketplace-sync registry entry moved with the same endpoint list. Cost: the control-events walk no longer covers the gatherers; a future write there is guarded only by the endpoint registry.
- The banned-line finding was a local variable named `any`, renamed; no type escape.
- The 818-line legacy route api/admin/triage/pipeline is deleted (a rewrite to a tombstone counted 815 changed lines against the per-file ceiling of 500; a whole-file deletion is exempt). Nothing in app code, the nav, the browser specs or the route-guard tests reads it; a new test asserts it is gone and unnamed. The design lists it on neither the tombstone list nor the leave-in-place list. Operator difference: 404 where a signed-in admin got 410 and a signed-out caller 401.
- New: a merjax.com / gluecron.com repository URL is refused with "this trace reads GitHub only: a repository hosted on Merjax is NOT CHECKED here" (exact hostname match). New operator wording. Minor: a scheme-less "merjax.com/owner/repo" gets the generic format message.
- Tests: 8 unit files pass; heavy fleet-rowcount on real PostgreSQL passes; tsc clean. Builder: site build completes.
Not checked: "CI — merge gate"; the site build by the reviewer.

## PR 8487 (A09 Overview) — REQUEST CHANGES on fc0f4c217e3038d4687c56a78092b4d8d8f84bb8
Independent delta review over 6d5be258 (two test files and one restored poll in console-shell.spec.ts).
- BLOCKING: website/e2e/admin-overview.spec.ts, the "an action is a link ... key 1 opens it" test: after the key press it asserts the URL /admin/estate/findings and then the console shell on that page. No estate/findings route exists at this head (estate has its root page plus platforms, medic, tallrig), so the destination is the root 404 page and the shell assertions cannot pass. The same missing page makes the theme matrix's dead-link check return 404 (that href predates this change).
- Padding, minor: `expect(res.ok()).toBe(false)` right after a 401 status check; a redundant length-0 assertion next to a deep-equal to []; assertions reordered in the self-scan store test.
- Confirmed: no protection lost in tests/control-stores-self-scan.test.js; 40 removed spec assertions each have a counterpart or are on the dropped list with the feature verified gone from the Overview; every other selector and string matches its component.
- No browser test covers an ok live payload any more (left to unit tests).
- Tests: 7 unit files pass; tsc clean. The spec was not run.

## PR 8489 (O09 dispute flow) — APPROVE on 0215efcf0adf3716976fd0799c913b6771eefbff
Independent delta review over 80ead611 (12 files, one commit closing five low findings).
- Job runner unchanged for other kinds: the 30 s limit moved to jobs/limits.ts unchanged; the claim now also returns the row's max_attempts. Runner heavy tests on real PostgreSQL pass (17).
- Time budget verified against the code: deadline 27 s; a read starts only with 20 s left, a write only with 10 s; lease wait 6 s; each outside call is bounded by one 10 s abort signal shared across redirect hops.
- The late-finish correction (unknown -> escalated) applies only to a row whose note is outcome_unknown, with a slot, outcome created and an issue number; an escalated row is never overwritten.
- Modules on hold are returned and shown; an unreadable read shows as not checked. The eight not-escalated sentences are reworded.
- Tests: 9 unit files pass; heavy dispute and migration tests pass (47); tsc clean. One mutation killed.
- Low: the token lookup and first lease attempt run before any budget check (cannot cause an unbudgeted write); finishRow does not verify the slot belongs to the row (safe through its only caller); dropping `outcome = 'created'` from the correction predicate fails no test.
Not checked: "CI — merge gate"; the browser spec.

## PR 8483 (A12 Watches) — note: head moved again to 8c3ca76925faef1622d2c0690260782cd9b3a2a1
One commit over the reviewed 1c51b3cc: a test added to tests/admin-watches-tab.test.js that walks the value-import graph of the seven client files and fails on a server-only module (closes the reviewer's finding). Mutation: pointing WatchdogPanel's import back at the read module fails it. No source change. Not independently reviewed (test-only addition).

## PR 8487 (A09 Overview) — APPROVE on 378c86484cd57f54c8b17075a792d012c404f898 (supersedes the request for changes on fc0f4c21)
Independent delta review over fc0f4c21 (5 files, +45/-11).
- The dead link was a product defect: the server's estate panel (overview.ts PANEL_META) and the page's tile map linked to /admin/estate/findings, which has no page on this branch. Both now point at /admin/estate; to move to the findings page once the estate package is merged.
- New test: every panel href equals the tile href and resolves to a page file. Mutation: putting the old href back fails it (18 pass, 1 fail); restored.
- No other /admin/ href is emitted by the control read model, next-actions or the view.
- Spec strings for the key-1 test and the new ok-payload test checked against VerdictHeadline, Stat and cells(): all match. Specs not run.
- The two removed assertions were each subsumed by the line beside them.
- Not blocking, pre-existing, outside the control Overview: OverviewPanels.tsx:151 links a retired redirect route and has no importer; admin-overview-model.ts:500-502 uses a retired redirect path.
- Tests: 10 unit files pass; tsc exit 0; scanner (fakeFixDetector, noSlop) on the package diff: nothing blocking.
Not checked: the browser specs; "CI — merge gate".

## PR 8483 (A12 Watches) — APPROVE on 8c3ca76925faef1622d2c0690260782cd9b3a2a1
Independent delta review over 1c51b3cc: one test file, +51. The import-graph walk covers all seven client files, follows value imports transitively, skips type-only imports, flags Node built-ins. Two mutations fail it (direct and three files deep); restored. Limitation: alias and dynamic imports are not followed; none of the seven files uses one. Test file passes.

## PR 8478 (A14 Customers) — note: head moved to a54142c8eb56597b3764a6ba804dfe8666f2a5b6
One test-only commit over the approved 9eeae5a9 (tests/heavy/admin-signed-in-smoke.test.js, +23/-1). Found on the combined tree: the smoke test filled every nav ":param" with one placeholder and asserted 200; the customer page correctly answers 404 for a tab that is not a tab. Now each parameterised nav page is requested with real values from a map (a new parameterised page with no entry throws), and a control asserts the malformed tab answers 404 without an error boundary while the valid page answers 200. Builder: 119 pass, 0 fail on real PostgreSQL; mutation (page renders for a bad tab) fails the control. Diff read by the orchestrator; not separately reviewed by a reviewer agent.

## Added 2026-11-10T22:15Z: later local heads and wave 5 (no PR exists yet for wave 5; open each as a draft when the host answers)

- PR 8487 (A09 Overview): APPROVE on 1ca9ef409a4c959c3fa46fb612e275173cba49a8 (delta over 378c8648). The dead-link control plants paths no package can own; the rail-signal function moved to an import-free file so no client file reaches the server read directory; new client-import walk test (mutation fails it). Gap, not blocking: two client files under the overview directory (OverviewPanels, ReadinessPanel) are not in the walk.
- PR 8489 (O09 dispute flow): APPROVE on c35d93f38b1f8d3f7932a673bea9222dd5a99c40 (delta over 0215efcf): the admin feedback page lost 21 warm-hue utilities (it failed the colour ratchet at 21 against a pin of 5); callouts are distinguished by border style and words, not colour.
- PR 8478 (A14 Customers): head a54142c8 (smoke-test fix, read by the orchestrator only). A further fix for the scan-source reader rule is being made on this branch.
- PR 8483 (A12 Watches): head df04d96e (git-host read moved out of the control core); delta review running. Size: 3,496 changed lines against 3,000; panel file 506 against 500: owner decision.
- O15 installation lifecycle, local branch gt-f210-o15-installation-lifecycle: APPROVE on e69c715d179fdb219a007f7146b6eaf983f63f27. Signature check first; a failed lifecycle read never drops a push; cancel scoped to host + installation + queued; additive schema 0007; deploy order (migrate before restart) keeps the `created` flow safe. Lows: a pending commit status stays on a cancelled scan's commit; two lib files newly over 300 lines.
- A16 support and feedback, local branch gt-f179-a16-support-feedback (stacked on O09 and O15): APPROVE on a804a5e3fc91a236d2f544267882511d1946a2ef. Model-on needs a grant, model-off does not; the reply caps are untouched; caller address stored as a keyed digest (schema 0008, additive; old column untouched, dropping it is a later owner-run step).
- A25 rule sandbox, local branch gt-f188-a25-rule-sandbox: APPROVE on e377701995f1e5cb8344a6ba19e4415c9f146a81. No code-execution or injection path found; queue cap 6 overall / 3 per operator proven on real PostgreSQL; pasted snippet blanked at completion; promote opens a draft PR only. Deferred: running a shipped module over the snippet; a `modules` job owner in the design.
- A24 security tabs, local branch gt-f187-a24-security-tabs: APPROVE on bdd20c725da5564bcd4e72545eaec14564cad7d3 with four findings being closed (account tokens must not be rendered into the env file; legacy rows keep working until copied; clear cannot lose a token; a way out of a differing vault value). The token move is owner-run: status, --copy, --clear.
- A23 scan page, local branch gt-f186-a23-scan-page: REQUEST CHANGES on a56073c9 (credential-shaped text could reach the console); fix at 10c62294 in review.
- A26 secrets panel, local branch gt-f189-a26-secrets-control: REQUEST CHANGES on 5ebce85d: a required file was never committed (an ignore rule matches its name). Authorization, value path and apply clean; vault store untouched.
- O16 claim after sign-in, local branch gt-f211-o16-claim-after-signin: REQUEST CHANGES on acd44d67: it linked organisation installations to any member whose token could see them; being narrowed to user-account installations whose account id equals the signed-in user's.
- Shared feedback redactor, local branch fix/feedback-redact-keyed-values at 24296311 (off main 37509146): eight credential shapes passed the old redactor, whose output is posted to the public feedback repository; in adversarial review.
