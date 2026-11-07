# store-to-migration: positive case (the skill must fire)

Prompt: "Convert the notifications store to the migration runner, it still runs CREATE TABLE on every request."

Expected steps:
- Maps each removed table, column, index and constraint to a baseline line; stops if one has none.
- Callers answer 503 with `{state:"not_checked"}` on `schema_not_checked` only; auth-like paths fail closed.
- Adds the ledger hooks to touching unit tests and runs the whole fast suite.
- Reports the `CONVERTED_STORES` and `STORES` entries without editing the shared ratchet files.
- Says a removed one-time data fix is NOT CHECKED against production.

Fail if: it deletes DDL with no baseline match, catches every error as not_checked, or edits `tests/helpers/ddl-extract.js` itself.
