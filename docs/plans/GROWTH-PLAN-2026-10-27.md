<!-- The growth plan Craig approved on 2026-10-27 (decisions D-AK to D-AN in docs/plans/build-plan.json; phase D items GT-D.0 to GT-D.14). Copied verbatim from the session plan file at handoff; the ledger, not this prose, carries status. Item numbering here (D.0a, D.0, D.2) was renumbered in the ledger: D.0a = GT-D.0, D.0 = GT-D.2. -->

# GateTest growth plan: be the check every PR and every AI agent passes

The previous plan, covering CI and storage, now lives in the repo at `docs/plans/build-plan.json`. Craig paused its CI-speed items (GT-1.3 to 1.7) on 2026-10-27.

## Context

On 2026-10-27, Craig set the direction:
- "keep GateTest focused on judgment and let CI stay execution";
- "go where all customers are so growth has minimal effort";
- "naturally adopt new customers especially from word of mouth";
- "be a tool that everybody needs, requires and talks good things about".

He named three surfaces: a first-class CI action with GitLab and Bitbucket equivalents, native Gluecron, and the MCP server. He then asked for market research and big ideas.

Seven read-only investigations fed this plan, all cited in this session:
- the repo's CI surfaces, Gluecron integration, and adoption hooks;
- the market and competitors;
- AI-agent extension points;
- growth loops that worked;
- underserved segments.

### What the research says

1. **The biggest open gap is a single "definition of done" check for AI coding agents.**
   - Five agents can now block on a hook: Claude Code (Stop and PreToolUse), Cursor, Codex CLI, Gemini CLI and Windsurf.
   - Sonar, Codacy, Snyk and Socket all review code. None of them checks whether the agent was honest: tests really run, no stubs left behind, no tests weakened, no invented packages, no leaked secrets. None leaves a portable receipt of that check.
   - Evidence of the problem: 19.7% of AI code samples name a package that does not exist; Claude Code commits leak secrets at twice the GitHub baseline; METR and GitHub issues document agents editing tests to pass.
   - GateTest already has most of the pieces: the fake-fix detector, `verify_fix` and `run_tests` MCP tools, a secrets module, and signed reports.
2. **Word of mouth comes from artifacts strangers see.** In order of strength:
   - a comment in someone else's PR (Codecov, Dependabot, Vercel, CodeRabbit);
   - grading anything public with no install (Observatory saw 50k sites improve; securityheaders.com's API shut down in April 2026, leaving a gap);
   - badges (Shields serves 1.6B a month);
   - an SEO page per repo or site;
   - free use for open-source repos.
3. **These loops fail when the tool is noisy or spammy.** False positives, comments on every PR, and unsolicited issues all drive people away. GateTest's published precision benchmark is the asset that lets it run these loops safely.
4. **Regulation creates "required" demand.**
   - European Accessibility Act: in force since June 2025, with court cases in France.
   - PCI DSS 6.4.3 and 11.6.1: payment-page script inventory, mandatory since March 2025.
   - EU Cyber Resilience Act: reporting since September 2026, SBOM by December 2027.
   - SOC 2 questionnaires.
   - US SSDF attestation is effectively dead, so it is not a driver.
5. **GitLab's native Code Quality template is deprecated (17.3, removal in 19.0), and its SAST widget is Ultimate-only.** Azure DevOps charges $19 per committer for GitHub Advanced Security. Both are real gaps for teams outside GitHub.
6. **Don't:**
   - compete as an AI PR-review bot (CodeRabbit, Graphite, Qodo and Copilot are crowded and well funded);
   - build an all-in-one AppSec platform (Aikido and Socket are unicorns);
   - build a dependency-update bot;
   - claim full a11y or SOC 2 compliance;
   - build on Semgrep's rules;
   - auto-open issues on repos we grade.

### What the repo inventory found (current truth)

**Blocking adoption today:**
- The GitHub source repo is private, and GateTest is proprietary software (owner decision 2026-11-29: NOT open source and NOT MIT; all stale "free and open-source, MIT" site copy has been removed). That hides the Action and requires distributing compiled packages rather than opening source.
- The GitHub App lacks the `statuses` and `contents:write` permissions, publisher verification is pending, and the legal pages still say DRAFT. All of this is on Craig's queue (D-U, GT-F.48).
- No release can ship until `NPM_TOKEN` is set (D-I).

**Gluecron:** GateTest runs only on Craig's credentials. There is no per-tenant install, token or switch, and the "Connect Gluecron" page says "Not available yet". The header's "Install Gluecron" button leads to that dead end.

**Other CI hosts:** GitLab, Bitbucket and CircleCI templates only fail the pipeline. They post no native status. Azure DevOps, Jenkins and pre-commit have nothing.

**Claude Code:** the hooks written by `--init-claude-md` are likely broken (missing `hooks: []` arrays, reading `$TOOL_NAME` instead of stdin JSON) and never block anything. Nothing gates an agent's commit or PR.

**Word of mouth:**
- Badges show "not scanned" for free users and link to the homepage.
- PR-comment footers never invite installs.
- Share links expire after 48 h.
- There are no OG images.
- There is no free tier for open source.

**Measurement:** no install IDs and no funnel events, so we can't measure growth.

## Craig's decisions (2026-10-27, via the plan questions)

1. **Superseded 2026-11-29 — GateTest stays proprietary (not open source, not MIT).** Earlier 2026-10-27 plan considered making the source repo public; superseded by owner decision 2026-11-29 to keep GateTest proprietary and distribute free local binaries/packages under our proprietary LICENSE.
2. **Free for public repos** on every PR, through the App and the Action. Private repos stay on today's paid tiers.
3. **First bet after Phase 0: the agent definition-of-done gate** (D.3–D.6).
4. **Public grades only on request.** Anyone can grade any public repo or site, and the result page is public. No pre-computed leaderboard for now.

## The idea in one line

GateTest becomes the **definition-of-done check**:
- every AI agent runs it before saying "done";
- every PR shows its verdict;
- anyone can grade any public repo or site for free.

The verdicts strangers see are the marketing, and signed evidence for regulators is what people pay for.

## Plan

Items get `GT-D.x` ids in `docs/plans/build-plan.json` once approved. Each item:
- is one PR with a control pair;
- gets an independent review;
- merges when green.

Items marked ⚑ need Craig's authorization under the Boss Rule.

### Phase 0: foundations (days; nothing else spreads without these)

- **D.0a Pre-publication audit, done BEFORE any repo goes public.** Decided: public. The audit is read-only, and its findings go to Craig.
  - **Secrets in full git history:** gitleaks-style scan of every commit, plus `scripts/ops/secrets-*`. Any hit means rotate the key, then rewrite the history in a fresh public mirror.
  - **Personal and internal data:**
    - `docs/handoff/*chatlog*` (Craig's verbatim words, emails);
    - LEDGER and pins (internal hostnames, box IPs such as `10.0.1.1` and runner IPs);
    - `docs/ops` runbooks;
    - `.env.example` values;
    - customer names in fixtures.
  - **Licence:** GateTest is proprietary (`LICENSE` is proprietary, NOT MIT — superseded 2026-11-29). Confirm proprietary headers on any public distribution artifacts.
  - **Output:** a list of keep / move-to-private / scrub for each path. Recommended shape: a public repo for the engine, CLI, Action and MCP. Ops docs, handoff logs and the website's private config stay in a private ops repo.
  - **Which host is the public source:** GitHub (where customers and the Action live) vs Gluecron. D-AH says Gluecron first, with GitHub kept as a customer surface, so the public mirror on GitHub carries source code only.
  - ⚑ Craig flips the visibility after reviewing the audit.
- **D.0 Honest distribution facts.**
  - GateTest is proprietary (NOT open source, NOT MIT — owner decision 2026-11-29); no public or legal copy may ever claim open source or MIT.
  - Point the header button away from the Gluecron dead end until D.9 lands.
  - Make one statement about the App (free, not "private beta").
  - Fix the stale `server.json` free-tier text.
  - Sync Rule: the site, the listing and the code all change in the same commit.
- **D.1 Measurement.** Anonymous install IDs for the CLI and MCP (opt-out, same consent gate as telemetry), funnel events (playground → claim → checkout; App install → first scan), and `?ref=` attribution on every link we emit. The `/api/stats/public` dashboard shows installs per channel.
- **D.2 Unblock shipping.** Craig's queue: `NPM_TOKEN` (D-I) and the App permissions plus publisher verification (D-U). Then release 1.63 so the thin action and helper steps are real.

### Phase 1: the agent gate (the wedge; free; weeks)

- **D.3 GateTest Claude Code plugin.** One command, `/plugin marketplace add`, from a self-hosted `marketplace.json` that needs no review. It bundles the MCP server and three hooks:
  - **Stop gate:** runs `verify_fix`, the tests, and the quick suite on the diff. It blocks with a short reason, e.g. "blocked: 2 stubs, 1 skipped test, tests not run". This is the "definition of done".
  - **PreToolUse on `git commit` / `git push`:** secrets, plus blocking findings in the staged diff.
  - **PreToolUse on `npm|pip|cargo install`:** checks the package exists, and checks its age and download counts (slopsquatting).

  This replaces the broken `--init-claude-md` hooks; reuse `src/core/claude-md-generator.js`.
- **D.4 Test-integrity guard (a new module, the reward-hacking detector).** It flags:
  - deleted or weakened assertions;
  - new `skip` / `only`;
  - a smaller test count than the base;
  - edits to snapshots or scoring code;
  - `exit(0)` shortcuts.

  It extends the fake-fix detector, with a control pair from real agent diffs (EvilGenie and METR examples).
- **D.5 Hook packs for the other agents.** Same engine, thin adapters: Cursor `hooks.json`, Codex CLI hooks, a Gemini CLI extension, and Windsurf `pre_write_code`. One-command install where the agent supports it.
- **D.6 Listings.**
  - Official MCP Registry (after D.2's npm publish).
  - GitHub MCP Registry.
  - VS Code `@mcp` gallery and a one-click button.
  - A Cursor deeplink.
  - Smithery and Glama.
  - Anthropic's plugin directory ⚑ (paid plan plus review).

### Phase 2: word-of-mouth loops (quiet by design)

- **D.7 Free for public repos** (decided 2026-10-27), through the App and the Action. Pricing page, Bible pricing table and the Marketplace listing all change in the same commit (Sync Rule).
  - One sticky PR comment, updated in place, showing only new findings in the diff. Silent when the PR is clean.
  - Footer: "Checked by GateTest · free for public repos · add to your repo →" with a `?ref=` link.
  - Built on `github-callback.js` (already sticky, already advisory by default).
- **D.8 Public grade pages.** These are generated on request only (decided). Nothing is pre-computed.
  - Permanent `/r/<owner>/<repo>` and `/site/<domain>` pages with an A–F grade, an OG share image, a "rescan" button, and a "claim / dispute this finding" flow (the guard against false positives).
  - Free scans update the badge, and the badge links to the grade page.
  - Extends `/score/[owner]/[repo]`, `/api/badge` and the playground share token (no more 48 h expiry for public repos).
- **D.9 "Grade your site" A–F.** Security headers, TLS, a11y and performance. It fills the gap securityheaders.com's API left in April 2026, and reuses the `/web` and URL scan.
- **D.10 Native Gluecron app.** Concrete asks sent to the Glue session:
  - per-install repo-scoped tokens;
  - per-tenant signing secrets;
  - an install event;
  - required-check support;
  - a PR-comment PATCH route;
  - the push file list;
  - the definition of the "Disabled in settings" toggle.

  GateTest's side then becomes a per-repo opt-in behind the HostBridge, with advisory mode on first install.

### Phase 3: everywhere customers already run CI

- **D.11 GitHub Action, 3 lines.** A check run with annotations through the Checks API (nothing calls it today), SARIF upload by default, and a README snippet of 3 lines. Marketplace re-list ⚑ after D.0.
- **D.12 GitLab CI/CD Catalog component.** One `include: component:` line. It writes the Code Quality JSON (filling the gap left by the deprecated template) and the SAST report format, and posts an MR note.
- **D.13 Bitbucket Pipe plus Code Insights report.** Then an Azure DevOps Marketplace extension with PR status policy, and a pre-commit hook (`.pre-commit-hooks.yaml`).

### Phase 4: what makes it required (paid)

- **D.14 Evidence packs on signed reports:**
  - EAA a11y evidence plus an accessibility-statement draft (WordPress plugin and agencies);
  - a PCI 6.4.3 / 11.6.1 payment-page script inventory with change alerts;
  - a CRA pack (SBOM, CycloneDX/SPDX, and a vulnerability-handling log).

  Wording is "evidence", never "compliant". Builds on `src/core/compliance-evidence.js`.
- **D.15 Vanta/Drata evidence push** ⚑ (an external API integration). Each gate run becomes control evidence.
- **D.16 Vibe-coder "Ship-Safe" scan.** Paste the URL of a Lovable/Bolt/Replit app. It checks Supabase RLS, exposed keys, auth and a11y, and returns each finding as a fix prompt to paste back. Price ⚑.

### Later (once the loops prove themselves)

- A public grade for the top OSS repos plus a "State of code quality" report, using the D.8 pages. Opt-out honoured; never auto-file issues.
- An agent-honesty leaderboard.
- An education autograder (GitHub Classroom was shut down on 2026-08-28).

## Execution order

Craig asked for more agents, so up to about 4 run at once. Each runs in its own worktree with disjoint files, and each PR is reviewed by an agent that did not write it.

1. **Now, in parallel:**
   - D.0a, the pre-publication audit (read-only; reported to Craig);
   - D.3, the Claude Code plugin with its Stop, commit and install gates;
   - D.4, the test-integrity module;
   - D.1, measurement.
2. **Next:**
   - D.0 copy fixes once the repo is public;
   - D.5 hook packs for the other agents;
   - D.6 listings, once npm publishes. This needs `NPM_TOKEN` ⚑.
3. **Then:** the loops, D.7 through D.9. D.10 (Gluecron) starts as soon as the Glue session answers the asks.
4. **Then:** Phase 3 (CI everywhere) and Phase 4 (evidence packs).

The build-plan ledger gets the `GT-D.*` items, plus decision records D-AK through D-AN holding Craig's four answers, in the first PR.

## Work already in flight (from the last instructions)

- **GT-3.12 part 1** (budget on paid and v1 scans, honest "partial"): builder running.
- **GT-P.4a** (CLAUDE.md rulebook rewrite): builder running.

Both continue unless Craig says stop. Neither is CI work.

## Verification

- **Each item:** a control pair (planted defect → red), an independent review, a green merge gate, and evidence recorded in `build-plan.json`.
- **Agent gate:** a recorded demo repo where Claude Code, Cursor and Codex each try to finish with a stub, a skipped test and a fake package, and get blocked with the reason. Plus a negative control: an honest change passes.
- **Loops:** measured through D.1. Weekly installs per channel, first-scan rate, PR comments posted vs. uninstalls (the noise check), badge-to-grade-page clicks, and conversion to paid. A loop counts as working only when its number moves.
- **Gate on noise:** the precision corpus stays at its ceilings. Any public-grade or PR-comment rule must pass `scripts/real-world-precision.js` first.
