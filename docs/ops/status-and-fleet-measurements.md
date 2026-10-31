# Public status page and fleet crawl: measurements (GT-F.52, GT-F.64)

Measured 2026-10-31 by read-only GETs and Gluecron run listings. Dated records: do not rewrite.

## GT-F.52 — public status page on production

Origin resolved from `website/app/lib/site-url.js` default: `https://gatetest.io`.

| Probe | Result |
| --- | --- |
| `GET /status` | HTTP 200 |
| `GET /api/status/public` | HTTP 200, `checkedAt` 2026-10-31T08:00:45Z (fresh: taken at request time) |
| Deployed build | `commit` 98779acc (equals Gluecron main at the time), `builtAt` 2026-10-31T05:56:59Z, version 1.62.0 |
| Components | Website operational; Hosted scans degraded (1 scan failed after retries); Scan worker **unknown** (no job activity for over a day, last 51 days ago); GitHub App webhooks operational ("last delivery accepted 51 days ago"); API degraded (4 optional integrations not configured); MCP endpoint operational; Payments operational. Overall `partial`. |

Verdict: the page and endpoint ARE on production, serve the current main commit, and the timestamp is fresh. The heartbeat rows read from the real queue table and honestly say `unknown` for the worker: the last recorded job activity is 51 days old, so "rows read from real traffic" is proven only for the shape, not for a live worker. The 51-day gap is a traffic fact (no scans since mid-September), not a status-page bug. Worth a follow-up: the webhook row reads "operational" with a 51-day-old last delivery; the worker row is stricter. Not changed here (no clearly scoped bug with a control pair). Item stays in_progress until a delivery and a worker job are recorded.

## GT-F.64 — fleet crawl (`.gluecron/workflows/fleet-crawl.yml`, cron `53 5 * * *`)

`gluecron_list_workflow_runs` (ccantynz/gatetest, event `schedule`, newest first):

| Window read | Runs found | Workflow | Conclusion |
| --- | --- | --- | --- |
| Newest 100 (2026-10-26 10:34Z to 19:07Z) | 100 | one workflowId (48526966, concurrency group `cron-ticks`) | all success |
| Offset 148 to 161 (2026-10-26 05:19Z to 06:24Z, spans 05:53Z) | 14 | the same single workflowId | all success |
| `event=manual` | 0 | none | none |

No fleet-crawl run exists in any window read: not the scheduled 05:53Z slot on 2026-10-26, and none since (the newest schedule run of any kind is cron-ticks at 2026-10-26T19:07Z, a workflow deleted that day). Findings per run: none to record, because there is no run to read; the two probe-miss verdicts and the escalation step are therefore NOT CHECKED. Likely cause (unverified): the schedule is not being fired for this workflow on Gluecron, or it has fired nowhere since the file landed. Needs the owner to dispatch one run (Craig paused CI work; this session does not trigger workflows). Item stays in_progress.
