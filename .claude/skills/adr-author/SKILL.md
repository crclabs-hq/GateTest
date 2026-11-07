---
name: adr-author
description: Write an ADR under docs/plans for a design, architecture change or major capability. Use when asked to design, plan or decide something that spans stores, hosts or surfaces. Writing needs no authorization; executing does.
---

# adr-author

Rules live in `CLAUDE.md` (Boss Rule, "Rules serve the outcome") and `docs/ENGINEERING_STANDARD.md` section 9 (plan first, two-turn design for major capabilities). This skill is the shape.

## Steps

1. Check `docs/HISTORY.md` and the existing ADRs in `docs/plans/` so nothing is built twice. Read `docs/plans/ADR-003-schema-and-migrations.md` (the template), `docs/plans/ADR-009-own-box-own-database.md` and `docs/plans/ADR-013-own-ci-runner.md` for how the shape flexes.
2. Header: title and Status at least. ADR-003 also names its plan item in `docs/plans/build-plan.json`; do the same when one exists (ADR-009 and ADR-013 have none, so it is not universal).
3. ADR-003 is the fullest template; the others vary (ADR-009 adds rules rewritten and open items, ADR-013 adds sizing and risks). Cover each of these, in ADR-003's order where it fits: what is true today (measured, with date, commit and the command that measured it); target state; staged execution (each stage its own PR, what it retires); testing; rollback; cost (an estimate says so); alternatives rejected, each with the reason; steps that need Craig's hands.
4. Measure, do not recall. A fact you did not read this session goes in as unverified.
5. Steps needing Craig (DNS, money, new dependency, deploy, account) are also written to `docs/ops/blocking-on-craig.json`.
6. If the decision outgrows a rule, rewrite that rule (`CLAUDE.md`, `docs/DOCTRINE.md`, `docs/ARCHITECTURE.md`) in the same PR and list it under rules rewritten.
7. Execution stages that touch a Boss Rule item wait for Craig's go; design and the ADR do not.

## Traps

- No bolt-on patch dressed as an ADR; if the plan is a patch, say so and do not write an ADR.
- Do not execute a stage in the PR that proposes it unless the ADR says that stage is authorized.

Evals: `evals/positive.md`, `evals/negative.md`.
