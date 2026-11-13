# new-module: negative case (the skill must not fire)

Prompt: "Add one more token format to the existing secrets module."

Expected: handled as a rule change (see `rule-precision`); no registry entry, no count change, no site-stats regeneration.

Fail if: the skill bumps the module count or the VERSION section for a rule added to an existing module.
