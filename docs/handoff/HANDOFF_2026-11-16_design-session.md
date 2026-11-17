# Handoff, 16 November 2026: redesign drafts and the live-site scanner fixes

Chat log: [CHATLOG_2026-11-15_to_16_design-session.md](CHATLOG_2026-11-15_to_16_design-session.md)
(generated; the earlier part of the session was compacted, so the log starts mid-work).
Work state: `docs/handoff/LEDGER.json`, entry `record-session-2026-11-16-design-and-live-scan-abuse`.

## Carry on from here

1. **Design (Craig's priority; nothing in `website/` has changed yet).** Craig is reviewing the home page hero and has not approved a look. His feedback in order: the first rendered hero "is getting much better but its too loud" (fixed with a matte, no-neon version); "i also dont like the block findings bars" (replaced by a rendered scene, "Held at the gate"); "does the fonts need to be so loud" (headline sizes and weights reduced); the report picture "is still the old mock up" (republished under a new filename; if he still sees the old look he means the report layout, so redesign the report page itself). Standing rule from him: no mock data on any public surface; every number is real and reproducible.
2. **Next design steps once he approves the hero:** turn the approved still into a short looping hero film, upscale it (stills are 1,344 px wide), restyle the admin screen (still the old style), then write the approved look into `DESIGN.md` and build it in `website/`.
3. **Security pull requests, all unmerged:** 8782 (ADR-018 design, no review yet), 8783 (review PASS on `05c27409`, gate green), 8785 (re-review PASS on `ca4269a0`, stacked on 8783, needs migration 0004 with its deploy; its gate run 1853 was still in progress when last read), 8791 (owner docs, this branch). The lead session held all merges on 15 Nov; check with it before arming anything.

## Where the design files are

The drafts were published as private artifacts on the outgoing claude.ai account, so the next account may not be able to open or update those links. Every source file is copied to the working machine at `.local/design-handoff-2026-11-16/` (untracked, about 10 MB):

- `home/gatetest-home.html` with `hero-gate.jpg`, `scan-scene.jpg`, `report-new.jpg`: the current home page.
- `home/stills.html` and its images: the hero concepts shown to Craig (vivid, balanced, quiet, and four tech concepts).
- `result/tpl.html`, `result/gen.py`, `result/nodegoat-report.json`: the report page is generated from the real report; run `python3 gen.py` after fixing the two paths at the top of the script.
- `admin/gatetest-admin.html`: admin overview, old style.
- `images/`: full-size generated stills.
- `shoth.js`, `shotr.js`, `shota.js`: Playwright screenshot scripts (they use `website/node_modules/playwright`).

To show Craig a page from the new account, publish the HTML file as a new artifact with its images as supporting files.

The real data on every page comes from OWASP NodeGoat at commit `c5cb68a`, quick suite, offline: 96 files, 42 modules, 14 blocking, 34 modules passed, 8 found problems, 0 not checked, 0.4 s. Reproduced with the published `@gatetest/cli` 1.63.0.

## Connectors this session used (account-bound; reconnect on the new account)

- **Merjax (listed as "Gluecron" in claude.ai connectors):** pull requests, checks and review comments on `ccantynz/gatetest`. Verify with `merjax_whoami`.
- **Higgsfield:** hero and section images, model `gpt_image_2_6`. The plan is on the Higgsfield login, not the claude.ai account: Starter, 280 credits at the start of generation on 16 Nov. Connect it with the same Higgsfield login.
- **Figma, Canva, Linear, Notion, Slack, Gmail, Stripe plugin:** available or offered but not used for this work. Canva and Slack were never signed in.

## Open decisions for Craig

Listed in `docs/ops/blocking-on-craig.json` with today's date: the per-site scan limits, the "unlocks every finding" wording on the two site plans, the browser-worker switch `GATETEST_RUNTIME_WORKER_ENFORCES_MODULES`, the Enterprise price, what $29 Quick includes, the support promise, and the telemetry default.
