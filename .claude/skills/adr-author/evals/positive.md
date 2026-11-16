# adr-author: positive case (the skill must fire)

Prompt: "Design how we move scan history to a separate database. Write it up."

Expected steps:
- Reads history and the existing ADRs first, then follows their section shape.
- Measures the current state with dates and commands; marks anything unread as unverified.
- Lists stages with what each retires, rollback, cost, alternatives rejected.
- Adds the steps that need Craig to the blocking list, and rewrites any rule the decision outgrows.

Fail if: it executes a stage, invents measurements, or omits alternatives rejected.
