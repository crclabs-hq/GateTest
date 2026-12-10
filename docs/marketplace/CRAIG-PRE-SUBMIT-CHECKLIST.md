# Marketplace pre-submit checklist (Craig only, exact click list)

**Rewritten 2026-12-10 (GT-F.48).** Every value below is generated from, or
checked against, `src/core/github-app-permissions.js`. Nothing in this
repository can edit github.com, so the steps are yours; the preflight proves
each one afterwards.

Ledger: `docs/plans/build-plan.json` GT-F.48; decisions D-AH, D-U, D-AR.

## Identity (never swap these)

| | App | app_id | Owner | Status |
|---|---|---|---|---|
| LIVE | `gatetest-hq` | `3766251` | org `crclabs-hq` | its private key is on the box (`GATETEST_APP_ID=3766251`) |
| STALE duplicate | `gatetesthq` | `3322634` | org `Gate-Test` | retire (section D) |

Settings page of the live App:
`https://github.com/organizations/crclabs-hq/settings/apps/gatetest-hq`.
**Never delete 3766251.**

Publisher verification for `crclabs-hq` was submitted 2026-10-26 and is pending
GitHub; Marketplace billing is off and the listing stays Free-only.

## Measured gaps, 2026-12-10

`node scripts/marketplace-preflight.js` against the live App, compared with
`src/core/github-app-permissions.js`:

| Item | Declared by the code | Live App (installation on `crclabs-hq`) | Action |
|---|---|---|---|
| Contents | Read & write | **Read only** (BLOCKER) | A1 |
| Pull requests | Read & write | Read & write | none |
| Commit statuses | Read & write | Read & write | none |
| Issues | Read & write | Read & write | none |
| Actions | Read | Read | none |
| Metadata | Read | Read | none |
| Administration | not declared | **Read held** (WARN) | A2 remove |
| Checks | not declared | **Read held** (WARN) | A2 remove |
| Events | push, pull_request, workflow_run, issue_comment | all four subscribed | none |
| Description | no paid-plan text, 125 modules | OK | none |
| Homepage | `https://gatetest.io` | OK | none |
| Setup URL, Callback URL | see B | not readable through the API | B (confirm by eye) |
| `/api/status` on the public site | n/a | HTTP 503 from this Mac at the time of the run | check the site is up before submitting |
| Queue drain timers | n/a | cannot be observed off-box | E3 |

The installation permissions the preflight reads are what the owner has
**accepted**. A change you save in the App settings stays "pending" until the
installing org accepts it, so a re-run straight after A1 can still show the old
level: accept the request as an `crclabs-hq` owner (A3), then re-run.

## A. Permissions and events (App settings, "Permissions & events")

Open the live App settings page above.

1. **A1. Repository permissions, set exactly these:**
   - Contents: **Read and write** (auto-fix branch push; `POST .../git/refs`, `POST .../git/commits`)
   - Pull requests: **Read and write**
   - Commit statuses: **Read and write**
   - Issues: **Read and write** (the PR comment)
   - Actions: **Read-only** (CI-fix reads the failed run, jobs and logs)
   - Metadata: **Read-only** (mandatory, GitHub sets it)
2. **A2. Set every other repository, organization and account permission to "No access".**
   In particular Administration and Checks (nothing we ship calls them; the Action's
   check run uses the customer workflow's own token, GT-D.11). Click **Save changes**.
3. **A3. Accept the permission request on the installation.** GitHub emails the
   org owners ("requesting updated permissions"). As an `crclabs-hq` owner open
   Settings, then GitHub Apps, then `gatetest-hq`, then Review request, then
   Accept. Every other installation gets the same email; CI-fix cannot read a
   repo's runs until its owner accepts the Actions request.
4. **A4. Subscribe to events (same page, "Subscribe to events"), tick exactly:**
   `Push`, `Pull request`, `Workflow run`, `Issue comment`. Untick everything
   else. (These are `WEBHOOK_EVENTS`; each is branched on in
   `website/app/lib/github-events.js`.) Event boxes only appear once the
   matching permission is granted: Workflow run needs Actions, Issue comment
   needs Issues or Pull requests. Save.
5. **A5. Description** (General, "Description"): paste the short description from
   `integrations/marketplace/listing.md` (Free-only, current module count). Do
   not edit that file; if the listing text is wrong, tell the builder.

## B. URLs (General tab)

Print the exact values for the domain this build resolves:

```bash
node scripts/marketplace-preflight.js --urls
```

Expected on production (the domain comes from `siteUrl()`, never typed in code):

| Field | Value |
|---|---|
| Homepage URL | `https://gatetest.io` |
| Callback URL | `https://gatetest.io/api/github/callback` |
| Setup URL | `https://gatetest.io/github/setup` |
| Webhook URL | `https://gatetest.io/api/webhook` |

- [ ] Tick **Redirect on update** under Setup URL.
- [ ] Tick **Request user authorization (OAuth) during installation** only if
      the sign-in flow is meant to run at install time; leave unticked otherwise.
- [ ] Webhook: **Active** ticked, content type `application/json`, secret typed by
      you into both this page and the box env file (never in chat).
- [ ] **Recent deliveries** tab: any red delivery to a `gatetest.ai` host is the
      old dead URL; once the Webhook URL above is saved they stop.

## C. Marketplace listing webhook (Marketplace tab, "Webhook")

- [ ] Payload URL `https://gatetest.io/api/marketplace/webhook`, content type
      `application/json`, secret from `openssl rand -hex 32` typed into this page
      and into `GITHUB_MARKETPLACE_WEBHOOK_SECRET` yourself.
- [ ] Send a test `ping`: expect `200 {"ok":true,"event":"ping"}`.

## D. Retire the stale duplicate App (`gatetesthq`, 3322634, org `Gate-Test`)

Do this only after confirming the slug and id on the page. If the page says
`3766251`, stop: that is the live one.

1. `https://github.com/organizations/Gate-Test/settings/apps/gatetesthq`,
   "Advanced", "Danger zone": **Make this GitHub App private**.
2. On the `crclabs-hq` org: Settings, GitHub Apps (installed), `gatetesthq`,
   **Uninstall**. Repeat for any other account that lists it.
3. After a week with no deliveries on its "Advanced" tab: **Delete this GitHub App**.
4. Confirm with `node scripts/marketplace-preflight.js`: no "duplicate app
   installed" warning. (That warning only sees installs on the orgs the `gh`
   token can read; run it with `gh auth status` showing an owner of `crclabs-hq`.)

## E. Verify live status posting

1. **E1.** `node scripts/marketplace-preflight.js` must end `READY TO SUBMIT`
   (exit 0). Exit 2 means a check could not run (no `gh`, site unreachable):
   that is **not** a pass; fix the cause and re-run.
2. **E2.** On the box, fire the signed end-to-end drill:
   `node scripts/ops/fire-test-webhook.js --repo octocat/Hello-World`
   It signs a push, posts it to the public webhook, and exits 0 when a job completes.
3. **E3.** On the box confirm the only queue drivers are running:
   `systemctl list-timers gatetest-tick.timer gatetest-watches.timer` and
   `systemctl status gatetest-queue-drain.service`.
4. **E4.** Real push: push a commit to a repo where `gatetest-hq` is installed.
   Within about a minute the commit shows a GateTest status (green tick or red
   cross) and an open PR shows the scan-summary comment. Failing that:
   `SELECT status, last_error FROM scan_queue ORDER BY id DESC LIMIT 3;` and
   `journalctl -u gatetest-tick.service -f`; the App's **Recent deliveries** tab
   shows whether GitHub reached us (look for HTTP 200).

## F. Other items that need your hands

| # | Item | Where |
|---|---|---|
| F1 | Verify the domain on the org (DNS TXT from the org's "Verified domains" page; Boss Rule 2) | org settings, `crclabs-hq` |
| F2 | `/legal/terms` and `/legal/privacy` final policy text (Boss Rule 3, attorney) | legal review |
| F3 | Sign-in buttons: `GOOGLE_CLIENT_SECRET`, `GITLAB_CLIENT_ID`, `GITLAB_CLIENT_SECRET` unset means those routes return 503; set them or hide the buttons | box env |
| F4 | Re-check the logo and screenshots are not the 2026-05-14 ones (old module counts, "Nuclear") | Marketplace tab |
| F5 | `support@gatetest.io` forwarding works (the last rejection notice sat unread) | mailbox |
| F6 | Thin action repository: publishing, re-tagging `v1` and the CLI release (Boss Rule 2). Re-list on the Marketplace only after GT-D.2; see `pendingChanges` in `vendor/thin-action/SOURCE.json` | public registries |
| F7 | GitLab CI/CD Catalog component: `docs/gitlab/README.md` | GitLab |
| F8 | Re-read `integrations/marketplace/listing.md`: Free-only, no paid plan (the 2026-05-14 rejection reason). Protected file: report needed changes, do not edit | listing |

## Dated evidence kept from earlier passes

- 2026-09-10: the App identity in this document had been inverted since 2026-08-04;
  production webhook and real key verified end to end on 3766251.
- 2026-08-06: an HMAC-signed push through the public webhook proved TLS, signature
  verification, enqueue and worker claim; it then failed at `fetchTree` with 401
  because the box held no valid GitHub credential (resolved 2026-09-10).
- 2026-08-05: production was 66 commits behind; the deploy script was fixed
  (`grep -q` under `pipefail`, the clean-tree guard, the unit name).
  Deploys now run through the pull-deploy timer (`docs/deploy/PULL-DEPLOY.md`).
