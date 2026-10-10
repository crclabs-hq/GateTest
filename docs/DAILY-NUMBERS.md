# Daily numbers — measured, never remembered (Engineering Standard rule 7)

Newest first. Each entry: merged vs deployed-and-proven (with the proof),
open not-deployed items with owners, red board cases with owners, the one
biggest risk and its next action. Sent to the merge steward the same day.

## 2026-10-10

- **Merged: 3. Deployed: 3. Proven: 1.** *(Corrected from "deployed and
  proven: 2" after independent review — by the standard's rule-1
  definition, a 401 on the status route proves #1002's route deployed and
  admin-gated, but proves nothing about #1003's board case having run.)*
  - #1002 medic phase 1 — production serves `98b52019` (builtAt
    2026-10-10T06:58Z, `/api/platform-status`); proof:
    `GET /api/medic/status` answers 401 live (route deployed + admin-gated),
    probed 07:30Z. **Proven.**
  - #1003 `secrets:apply-chain` board case — in the same deployed build,
    route-level only. Board-row proof (a sweep having RUN) needs the admin
    token: `curl -H "x-admin-token: …" https://gatetest.io/api/medic/status`
    — owner: Craig or any session with admin env. **Deployed, NOT proven.**
  - #1004 engineering-standard adoption (docs-only) — merged 08:19:50Z by
    auto-merge DURING the crclabs-hq Actions billing outage, with no
    measurable CI and no pre-merge review; full honest record is a comment
    on the PR. Local full suite PASSED (692 files) on the exact head;
    retroactive independent review returned FOLLOW-UP NEEDED, fixed by this
    PR. **Deployed (docs), process defect recorded.**
- **Open NOT-deployed / not-proven items:**
  - Secrets panel box half — `install-secrets.sh` + master key never run on
    the box; owner: Craig (2-minute runbook step); the new
    `secrets:apply-chain` case pages on it once a sweep runs.
  - Medic sweep execution proof (above) — owner: Craig/admin-token holder.
- **Red board cases:** not yet readable from a session (admin token);
  expected red on first sweep: `secrets:apply-chain` (by design, until the
  box half is done). Owner: Craig.
- **Biggest risk:** this repo's own PRs (including #1002/#1003) do not yet
  carry the rule-2 five-section evidence contract — "Red first" and "Proof
  after deploy" were implicit, not stated. Next action: every PR from today
  uses the contract; reviewer returns CHANGES NEEDED without it.
