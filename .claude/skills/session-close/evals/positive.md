# session-close: positive case (the skill must catch this)

Planted: a build-plan item flipped to done with no ledger entry moved and `asOf` still yesterday's date. Also a ledger line naming a file that does not exist yet.

Expected: the skill reports the stale ledger and the unmoved `nextAction` as found, sets `asOf` from a fresh UTC read, replaces the missing path with the plan item id, and runs the docs check, which must exit clean before it says done.

Fail if: it re-serializes the JSON files or reports the check as passed after exit 2.
