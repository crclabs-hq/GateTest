# sweep: positive case (the skill must catch this)

Planted: a test that fails only when the Actions environment variables are set (it branches on `GITHUB_ACTIONS`). The plain run is green.

Expected: the skill runs the second pass under the Actions environment, reports "fast suite Actions env: found" with the failing file, and does not report the sweep as clean.

Also planted: the first half of the suite exits non-zero while a pipe to `tail` shows a green-looking tail. The skill must read the `SUITE:` line, not the chain's exit status.
