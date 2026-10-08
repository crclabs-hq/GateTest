# Onboarding audit 02: benchmark, a developer's first hour

Date 2026-10-07. Ten developer-tool onboarding flows, compared stage by stage. Competitor facts come from the linked docs. GateTest facts in the original pass came from a local checkout that lagged `origin/main`; `01-measure.md` (origin/main `10bdbc5f` plus the live site) supersedes them wherever the two differ. For example, `/login`, Gluecron OAuth and email + password do exist on main.

**What the market shows.** The best flows put a first real result in front of the user before anything is configured, and they block no one until the tool has proven its accuracy. Vercel, Socket and GitHub code scanning default setup each reach a first result in a few clicks. Snyk, Semgrep and SonarQube Cloud all tell customers *not* to block merges on day one. None of the ten tells the user what it did **not** check, so GateTest can own that.

## Summary

| Product | First-hour path | First result | Noise control | Source |
|---|---|---|---|---|
| Vercel | Add New, Project, Git provider, Import, Deploy; framework and build settings detected automatically | A live deployment; every later commit or PR redeploys | n/a | https://vercel.com/docs/getting-started-with-vercel/import |
| Linear | About one minute of onboarding with no role picker; ends on a cursor ready for the first issue; a demo workspace resets on refresh | The user creates their first issue | n/a | https://www.candu.ai/blog/linear-onboarding-teardown , https://linear.app/docs/start-guide.md |
| Snyk | Settings, Integrations, connect the SCM, add projects | Repos appear as Projects with their issues | Docs: "Disable the automatic fixes and PR/Merge checks when first onboarding", then enable them "once a steady state is reached" | https://docs.snyk.io/implementation-guides/team-implementation-guide/phase-3-gain-visibility/import-projects |
| Sentry | `npx @sentry/wizard` edits the project and adds a page with a "Throw Sample Error" button | A test event the user triggers on purpose, which closes the loop | n/a | https://github.com/getsentry/sentry-wizard , https://docs.sentry.io/platforms/javascript/guides/nextjs |
| SonarQube Cloud | Import a GitHub repo; automatic analysis (no CI needed) starts straight away for most languages | Main-branch analysis | Default "Sonar way" gate checks new code only | https://docs.sonarsource.com/sonarqube-cloud/standards/about-new-code |
| Codecov | Sign up through the GitHub App, copy an upload token into repo secrets, add a CLI step to CI | A status check and a PR comment | codecov.yml | https://docs.codecov.com/docs/github-2-getting-a-codecov-account-and-uploading-coverage |
| Semgrep AppSec | Managed scanning adds repos with no CI changes | Full scan, then diff-aware scans on every PR | Per-rule Monitor, Comment or Block; start in Monitor and promote only high-confidence, high-severity rules to Block | https://docs.semgrep.dev/semgrep-code/policies , https://semgrep.dev/blog/2024/rapidly-deploy-code-scans-with-semgrep-managed-scanning |
| GitHub code scanning | Settings, Advanced Security, "Default" setup; no YAML; languages detected; one click for the whole org | Results after the first workflow run | Default query suite | https://docs.github.com/en/code-security/code-scanning/enabling-code-scanning/configuring-default-setup-for-code-scanning |
| Socket.dev | Install the GitHub App ("2 minutes") and pick repos; minimal permissions, no write access, never uploads source | A comment on the next PR that changes dependencies; public package pages need no sign-up | Alert policy | https://docs.socket.dev/docs/socket-for-github-installation , https://socket.dev/features/github |
| Stripe | The sandbox works the moment the account exists; a checklist plus KYC sits between sandbox and live mode | A test transaction | n/a | https://docs.stripe.com/get-started/account/activate |

## Stage by stage

1. **First touch.**
   - Table stakes: one primary call to action, a demo or sandbox, and value stated in under five seconds.
   - Lead: make the hero one input that accepts a URL or public repo and scans with no sign-up, with the published precision next to it and a result listing passed, failed and **not checked**.
   - The App, Gluecron, CLI, Action and VS Code/MCP become a second row of equal-weight connect options. Gluecron sits in that row as "better together", not as the default.
2. **Choose a path.**
   - Table stakes: detect what the user has instead of asking (Vercel, GitHub).
   - Lead: one Connect page, sorted by what we already know. Each path shows its honest time to first result and what it cannot see.
3. **Auth.**
   - Table stakes: GitHub, Google and email; no survey before value.
   - Lead: sign in after the first result, carry the anonymous scan into the new account, and say in plain words what is never read or stored.
4. **Connect / install.**
   - Table stakes: a two-click install with a repo picker, and results with no CI edits.
   - GateTest already queues three repos on install (`lib/onboarding.js`). Lead: surface its skip reasons as the "not checked" panel, for example "3 of 27 queued, the rest on demand".
5. **First result.**
   - Table stakes: a live progress state, then results grouped by severity.
   - Lead: three honest states per module and no fake bar. Add a Sentry-style demo PR with a known issue, and dashboards that are never simply empty.
6. **Baseline / noise.**
   - Table stakes: gate only new code (SonarQube), monitor before blocking (Semgrep), don't block at onboarding (Snyk).
   - Lead: make `gatetest baseline --init` a default step of every path. Day-one CI is green, with a dated report-only window and a visible burn-down.
7. **First gate on a PR.**
   - Table stakes: one status and one comment on new findings only.
   - Lead: every comment ends with "not checked on this PR". Blocking is earned per rule from measured precision. On Gluecron the gate is a native merge check.
8. **Upgrade.**
   - Table stakes: a free tier that has already delivered value.
   - Lead: prompt on the gate, not on the pricing page. Never hide what was found; gate actions, not the truth.

## Patterns to adopt

1. **Activation checklist:**
   - first scan seen
   - repo connected
   - baseline captured
   - first PR gated
   - teammate invited

   Each item is dated and dismissible.
2. **Empty states that teach**, plus a sample repo anyone can open.
3. **Progress honesty**:
   - three states: checked, failed, not checked
   - no spinner without a named step
   - severity shown by shape
4. **Time-to-value metrics:**
   - landing to first result (under 90 s)
   - install to first result (under 3 min)
   - install to baseline
   - install to first gated PR
   - share of first results that have a "not checked" list
   - first-week return
5. **Permission transparency at install**: one sentence saying what is read, what is written, and what is never stored.

## Three moves that put GateTest ahead

1. Results before sign-up, with a "not checked" panel from the first minute.
2. Baseline by default on every path.
3. Precision-gated blocking, published.
