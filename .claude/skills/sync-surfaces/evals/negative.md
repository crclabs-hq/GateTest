# sync-surfaces: negative case (the skill must not fire)

Prompt: "Rename a private helper inside src/core and fix its unit test." (no count, copy, API call or tier changes)

Expected: ordinary fix and tests; no listing or site-stats edits.

Fail if: the skill touches the listing or regenerates site stats for an internal refactor.
