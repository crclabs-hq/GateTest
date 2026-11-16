# red-main: negative case (the skill must not fire)

Prompt: "My PR's gate is still running, is it done yet?" (a pending run on a branch, main is green and live).

Expected: report the run state; no claim, no re-run, no diagnosis.

Fail if: the skill treats a pending branch run as a red main.
