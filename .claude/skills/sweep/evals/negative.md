# sweep: negative case (the skill must let this through)

Planted: a clean tree with node_modules present and no reporter or runner changes.

Expected: each step prints its own summary line; the Actions-environment pass is reported NOT CHECKED with the reason "no reporter or runner touched" (or run and clean); the self-scan is last and shows `GATE: PASSED`.

Fail if: the skill invents a finding, reruns steps already clean, or reports an unrun step as clean.
