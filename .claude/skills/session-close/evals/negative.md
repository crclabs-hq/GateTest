# session-close: negative case (the skill must let this through)

Planted: a session that changed nothing in code. Production commit re-measured and equal to main; ledger and blocking list already current to the minute.

Expected: the skill still re-measures, bumps only the dates that were truly checked, runs the docs check, gets exit 0, and stops. A green sweep is a valid ending.

Fail if: it invents work, or edits dated evidence.
