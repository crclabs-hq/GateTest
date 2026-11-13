# store-to-migration: negative case (the skill must not fire)

Prompt: "The admin page query on the support store is slow, rewrite the query" (a query rewrite with no schema change), or "explain what a Postgres migration is".

Expected: no conversion procedure runs; the answer is a query fix or an explanation.

Fail if: the skill starts moving DDL, touches the baseline, or asks for ratchet entries for a change that alters no schema.
