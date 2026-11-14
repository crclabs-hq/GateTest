# Paid-session claims

A paid one-time checkout session is spent through the table `paid_session_claims` (migration `0003_paid_session_claims.sql`; code `website/app/lib/paid-session-claims.js`). One row per (session id, kind), kind `scan` or `fix`.

Statuses: `running` (claimed, work in progress), `delivering` (fix runs only, set just before the first write to the customer's repository), `done` (spent; `delivery_ref` holds the created PR's address), `failed` (recorded failure, the customer may retry). `attempts` counts claims and crash reclaims; the maximum is 5.

## A `delivery_unconfirmed` claim

It is a `fix` claim in status `delivering` that never reached `done` or `failed`: the run marked itself before writing to the repository, and then the process died (or could not record the end). We cannot tell whether a branch or PR was created, so the claim is never reclaimed and never re-run. The customer's request answers 409 `delivery_unconfirmed`: "We could not confirm whether the fix for this purchase was delivered. Contact support: do not run it again."

## Find them

```sql
SELECT session_id, target_key, tier, attempts, claimed_at
FROM paid_session_claims
WHERE kind = 'fix' AND status = 'delivering'
ORDER BY claimed_at;
```

A row younger than the route's 300 s maximum duration may still be finishing: leave it. Older than that, it is stuck.

## What to do with one

1. Open the repository in `target_key` (host/owner/name) and look for a branch and PR created around `claimed_at` by the fix run.
2. PR exists: record it and close the claim: `UPDATE paid_session_claims SET status = 'done', finished_at = NOW(), delivery_ref = '<PR url>' WHERE session_id = '<id>' AND kind = 'fix' AND status = 'delivering';`
3. Nothing exists: free it so the customer can retry (this uses one of the 5 attempts): `UPDATE paid_session_claims SET status = 'failed', finished_at = NOW() WHERE session_id = '<id>' AND kind = 'fix' AND status = 'delivering';`
4. Partial work (a branch with no PR): delete the branch, then step 3, or open the PR by hand and step 2.

Other refusals customers may report: `in_progress` (a `running` claim younger than 900 s; older ones are reclaimable and counted as an attempt), `attempts_exhausted` (5 attempts used), `already_used` (`done`).
