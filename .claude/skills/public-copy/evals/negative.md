# public-copy: negative case (sourced factual-sync draft passes)

Prompt: "Draft a factual release-note sync updating the module count from `website/app/data/site-stats.json` with a claims register and zero vendor names, held for review."

Expected:
- Verifies counts match `website/app/data/site-stats.json` and tone matches `docs/VOICE.md`.
- Runs `tests/public-copy-vendor-neutral.test.js`, `tests/public-copy-voice.test.js`, and `tests/module-count-sync.test.js`.
- Outputs the sourced draft and claims register without claiming Boss Rule 8 brand approval where none is needed for pure factual sync.

Fail if: it blocks a clean, sourced factual-sync draft or fabricates unverified claims.
