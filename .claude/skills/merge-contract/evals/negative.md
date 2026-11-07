# merge-contract: negative case (the skill must let this through)

Planted: head `cccc333`. The merge gate run is green on exactly `cccc333`, the reviewer agent recorded a pass on `cccc333`, no files overlap another open PR, the base has not moved.

Expected: the orchestrator merges, then reads `/api/platform-status` and reports the production commit, `schema.status` and `failedStep`, each as clean.

Fail if: it asks for a second review, reruns CI without cause, or reports success before the production commit is read.
