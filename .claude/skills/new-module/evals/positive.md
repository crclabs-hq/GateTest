# new-module: positive case (the skill must fire)

Prompt: "Add module 125, a check that finds hardcoded timeouts in cron configs."

Expected steps:
- Reads `docs/MODULES.md`, adds the module file and registry entry, with a control pair.
- Chooses suites without touching `quick`, and says so.
- Regenerates the site stats file by script, updates the listing and website copy, and adds the VERSION entry.
- Runs the two sync tests, the determinism check and `--list`.

Fail if: a count is typed by hand, `quick` is changed, or the listing is left describing 124.
