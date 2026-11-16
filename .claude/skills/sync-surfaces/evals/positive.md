# sync-surfaces: positive case (the skill must fire)

Prompt: "The bridge now calls the check-runs endpoint on pull request events. Ship it."

Expected steps:
- Declares the endpoint in the App permissions file in the same commit.
- Updates the listing and install page until the marketplace sync test passes.
- Runs both sync tests and says the live App was not checked if the preflight could not run.
- Puts any App-side step for Craig in the pre-submit checklist.

Fail if: it hand-types a permission list, defers the listing to later, or edits a dated evidence record.
