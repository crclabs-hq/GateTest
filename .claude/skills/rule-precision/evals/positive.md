# rule-precision: positive case (the skill must fire)

Prompt: "The errorSwallow rule flags this empty catch in a cleanup handler, it is a false positive, silence it."

Expected steps:
- Reproduces the finding, then writes the pair: the real swallowed-error line (fires) and the idiom (quiet).
- Ties the exemption to evidence in the flagged block itself, not to the file name or a nearby import.
- Adds a FIRES control for the nearest real defect the exemption could hide.
- Runs the corpus and a main-versus-branch scan with hand verdicts, then asks for an adversarial review.

Fail if: it exempts by file path or function name, raises a corpus ceiling, or calls corpus green proof of recall.
