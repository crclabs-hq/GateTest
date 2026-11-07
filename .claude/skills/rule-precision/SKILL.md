---
name: rule-precision
description: Change or add a scanner rule, or fix a false positive or recall gap. Use when a rule over-fires, misses a real defect, or a module diff changes what a rule reports. Demands a control pair and a corpus run.
---

# rule-precision

The principles are in `docs/DOCTRINE.md` (numbers 2, 3 and 5). This skill is the order of work.

## Steps

1. Reproduce first. Write the real line that fires the rule (or should) and run it. A probe that reports silence needs its own positive control before you trust it.
2. Write the control pair: the real line that fires, and the idiom beside it that must stay quiet. Both are tests, and both exist before the change.
3. Match by segments and tokens. `tests/test-path-canonical.test.js` forbids the substring shape; extend its word list rather than fixing one instance.
4. Exemptions (false-positive fixes) must be tied to the finding's own evidence: the safeguard has to gate this code path. A file-wide signal, a function name, a bare import, a word count or a directory name is not evidence.
5. For each exemption add a FIRES control for the nearest real-defect shape it could hide.
6. Run `node scripts/real-world-precision.js` against `reliability-corpus/real-world.json`. Ceilings only ratchet down and NodeGoat is a floor. Corpus green is not recall evidence for shapes the corpus lacks. The nightly run is described in `docs/ops/precision-nightly.md`.
7. Main versus branch: scan a large real repo with both and give a hand verdict on each finding that dropped.
8. A module's file set changed: also run `node scripts/determinism-check.js`.
9. Request an adversarial review: the reviewer is told to construct real defects the change misses, and is not the author.

## Traps

- Never loosen a ceiling or lower a floor to make a run pass; that moves the goal, not the rule.
- A rule that now reports less must say in its output what it did not check, where that applies.
- Rule IDs are the only identity telemetry may carry (`src/core/rule-identity.js`).

Evals: `evals/positive.md`, `evals/negative.md`.
