---
name: new-module
description: Add an engine module (a new check under src/modules). Use when asked to add a module, build module 125, or register a new scanner. Covers the registry, suites, the Sync Rule surfaces and the count change.
---

# new-module

Module reference: `docs/MODULES.md`. The registry is `src/core/registry.js`; the suites are defined in `src/core/config.js`. The count is one fact held in many places, so a new module is a change to all of them in one commit (the Sync Rule in `CLAUDE.md`).

## Steps

1. Read `docs/MODULES.md` and copy the shape of a similar module under `src/modules/`.
2. Register its path in `BUILT_IN_MODULES` in `src/core/registry.js`. The descriptions come from `src/core/module-manifest.js`, which `scripts/generate-module-manifest.js` generates; regenerate it, never hand-edit it.
3. Decide the suites. `quick` is Craig's decision (Boss Rule 3): do not add to it. Say which suites you chose and why.
4. Ship the control pair with every rule (see `rule-precision`): the real line that fires, the idiom that stays quiet.
5. Regenerate site facts: `scripts/generate-site-stats.js` rewrites `website/app/data/site-stats.json`. Never hand-type a count.
6. Update `integrations/marketplace/listing.md` and the website copy that states a count or a capability list. `tests/module-count-sync.test.js` and `tests/marketplace-sync.test.js` fail until they agree.
7. The module count changed, so add an entry to the VERSION section of `CLAUDE.md` and update the counts stated there. Pricing text is never touched (Boss Rule 3).
8. Add the module's section to `docs/MODULES.md`.
9. Run `scripts/determinism-check.js` and `node bin/gatetest.js --list`; the printed count must equal the registry.
10. Then the `sweep` skill, self-scan last.

## Traps

- A module that cannot run in some environment must report NOT CHECKED there, never a pass.
- Copy about the module is vendor-neutral: no AI vendor or model names.
- A licensed module also needs its entry in `src/core/licensed-modules.js`.

Evals: `evals/positive.md`, `evals/negative.md`.
