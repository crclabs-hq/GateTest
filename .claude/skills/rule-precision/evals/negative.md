# rule-precision: negative case (the skill must not fire)

Prompt: "Fix the empty catch my scan reported in my own handler file" (a true finding in the customer's code, no rule change).

Expected: the code is fixed; no corpus run, no control pair, no rule edit.

Fail if: the skill treats a true positive as a rule defect and starts changing the scanner.
