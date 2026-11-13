# Practitioner research, 2026-11-05

Craig asked for research before building: what senior engineers, design engineers and lead architects actually use and recommend for UI design, AI build workflow, architecture and product functions. Four web-research agents ran read-only on 2026-11-05. A fifth agent read this repo so the findings are measured against what exists.

This is a dated record. It is not rewritten when things change. The items it produced live in `docs/plans/build-plan.json` (GT-F.120 to GT-F.139); their status is tracked there, not here.

**Method and limits.** Sources are mostly Hacker News (via the Algolia API), design-engineer and practitioner blogs, vendor engineering posts, one peer-reviewed paper and CVE records. Reddit, Lobsters, X and Bluesky were not reachable, so they are a gap, not negative evidence. "Agree" counts independent people or sources, not repeat citations. "Unverified" means the agent saw the source in search results but did not open it. Vendor posts are labelled as such.

---

## 1. Engineering and architecture

| # | Finding | Agree | GateTest today | Item |
|---|---|---|---|---|
| A1 | Cloning and scanning an untrusted repo is running untrusted code. Use a per-job sandbox with network denied, no secrets and a hard time limit. | 4 + CVEs | Default `inline` mode scans in the web process. ADR-010 `separate` mode exists behind a flag. | GT-F.115, GT-F.116 (existing) |
| A2 | Mature Postgres queues run long-lived workers polling every second or less, or woken by LISTEN/NOTIFY, plus a sweeper for stuck jobs. | 4 | SKIP LOCKED claim (matches). Drained by a 2-minute timer (contradicts). | GT-F.120 |
| A3 | A Postgres queue fails from cleanup falling behind (long transactions, mixed analytics load, indexed status updates), not from throughput. | 7 | Queue shares the database with dashboards and admin queries. | GT-F.121 |
| A4 | After throughput, the next problem is fairness: one tenant's bulk load starves others. | 2 | No per-tenant fairness. | GT-F.122 |
| A5 | Per-tenant AI budgets: reserve before the call, settle after. | 3 (unverified) | The spend guard checks then spends, which races. The ceiling is unset (D-C). | GT-F.123 |
| A6 | RLS is defence in depth under app-level scoping, never the only control. Watch BYPASSRLS roles and pooler leaks. | 5 | App-level WHERE scoping. RLS explicitly disabled on `scan_queue`. | GT-F.124 |
| A7 | A single box is fine until it fails. What matters is restore speed and how much data you lose. | 1 thread | Nightly dump plus weekly restore drill. No WAL archive, so up to 24h of data at risk. | GT-F.125 |
| A8 | Licence entitlements: sign with a private key, verify offline with an expiry and grace period. | 1 (vendor) | Online verify once per run. | GT-F.126 |

Sources:
- A1:
  - https://www.tenable.com/cve/CVE-2024-48964 (Snyk CLI ran code when scanning a Gradle project)
  - https://fly.io/learn/firecracker-vs-gvisor/ (vendor)
  - https://api.osv.dev/v1/vulns/CVE-2024-32002 (unverified)
  - https://github.com/orgs/community/discussions/210979 (unverified)
- A2:
  - https://dev.37signals.com/introducing-solid-queue/
  - https://worker.graphile.org/docs
  - https://github.com/timgit/pg-boss
  - HN 39315833
- A3:
  - https://brandur.org/postgres-queues
  - https://planetscale.com/blog/keeping-a-postgres-queue-healthy (vendor)
  - https://www.dbos.dev/blog/making-postgres-queues-scale (vendor)
  - https://topicpartition.io/blog/postgres-pubsub-queue-benchmarks
  - HN 47731838, HN 45747018
- LISTEN/NOTIFY caveat: https://www.recall.ai/blog/postgres-listen-notify-does-not-scale
- A4:
  - https://hatchet.run/blog/multi-tenant-queues (vendor)
  - HN 43580581
- A5 (all unverified):
  - https://pypi.org/project/snipz/
  - https://www.boundev.ai/blog/per-tenant-llm-cost-caps-multi-tenant-saas
- A6:
  - HN comments 47216175, 39745025, 41274852
  - https://dev.to/ashwin_sridhar_koto7/does-postgres-rls-actually-ruin-performance-lets-look-at-the-data-24jf (unverified)
- A7: HN 45085029
- A8: https://keygen.sh/blog/how-to-generate-license-keys/ (vendor)

## 2. Product functions: what makes teams keep or rip out a QA tool

| # | Finding | Agree | Item |
|---|---|---|---|
| B1 | Noise is the top complaint and the main reason a tool gets turned off. A CI gate that halts delivery on first install is the classic rip-out story. | 10+ | GT-F.127 (gate new code by default) |
| B2 | AI review bots survive only when they comment rarely and are right. One vendor's measurement: 19% of bot comments were acted on; filtering by past downvotes raised that to over 55%. | 8+ | GT-F.128 (acted-on rate, downvote mute), GT-F.129 (comment budget) |
| B3 | A wrong suggested fix destroys trust faster than no fix. | 3 | GT-F.130 (fixes proven before they are offered) |
| B4 | Alerts on code that is never called are the top dependency-scanner complaint. Reachability is what people ask for. | 4 | GT-F.131 |
| B5 | In interviews, missed bugs are what make practitioners distrust a tool: "False negative, that one is going to kill you." | 1 peer-reviewed | GT-F.132 (publish recall) |
| B6 | Speed at linter level, open export formats, and the same answer locally and hosted. The Semgrep licence change led about 10 vendors to fork it as Opengrep. | 2 + 1 event | GT-F.133 |
| B7 | Pricing by lines of code, per seat, or by quote is resented, as is putting SSO in the top tier. | 5 | Copy only. Leading with org-flat pricing is Craig's call (D-O). |

Sources:
- B1:
  - https://hn.algolia.com/api/v1/items/48375708 (Snyk "brought development to a standstill")
  - https://hn.algolia.com/api/v1/items/49727585 (20–80% false positives)
  - HN 49782578, 42394514, 48059781, 47635246, 49948719, 47466432
- B2:
  - https://www.greptile.com/blog/make-llms-shut-up (vendor measurement)
  - https://hn.algolia.com/api/v1/items/46766961 ("There is an AI code review bubble")
  - HN 46349684, 49574072, 49621594, 48328565, 46771757, 49348963
- B3: HN 46766961 (the suggested fix "was completely wrong")
- B4: HN 47096281, 47283925, 49155891, 47284459
- B5: https://arxiv.org/abs/2307.16325 (Ami et al., IEEE S&P 2024; abstract read)
- B6:
  - HN 47636802
  - Opengrep fork coverage (InfoQ, The New Stack, Heise; unverified)
- B7:
  - https://community.sonarsource.com/t/legacy-paid-plan-upgrade-to-new-plan-is-a-6x-price-increase/133071
  - https://dev.to/rahulxsingh/is-snyk-worth-the-cost-complete-pricing-breakdown-for-2026-39m1 (unverified)
  - HN 49250980

**The warning for us.** 124 modules behind one gate is exactly the product practitioners rip out when it is noisy. B1 to B3 ship before new modules.

## 3. Website and UI design

| # | Finding | Agree | Item |
|---|---|---|---|
| C1 | "AI slop" is now a measured, named list of patterns. A headless-browser study of about 1,590 Show HN pages found 22% heavy and 32% medium slop. | 5+ | GT-F.134 (extend noSlop) |
| C2 | Use tokens, not arbitrary values. Tailwind v4 makes tokens CSS variables in an OKLCH palette. Linear generates each theme from 3 inputs, down from 98 variables. | 3 | GT-F.135 (one token source) |
| C3 | Agents follow written taste rules: skills or AGENTS.md files, references collected first, a written style guide, building one section at a time. | 4 | GT-F.136 |
| C4 | What reads as premium is written down as craft details: focus-visible rings, no `transition: all`, motion under 300ms on transform and opacity only, reduced-motion respected, hover only under `(hover:hover)`. | 3 | GT-F.136 |
| C5 | Premium devtool sites win on restraint and a recognisable identity. The "Linear look" is now the template everyone copies. | 3 | GT-F.137 (typeface, Craig) |
| C6 | shadcn is a starting point to restyle, never the look. Figma MCP is useful but inaccurate and rate-capped on remote use. v0, Lovable and Subframe are prototyping tools, not finishing tools. | 3 / 2 / weak | No item: no new design tool is adopted |

The C1 pattern list:
- Inter on a centered hero.
- A single serif-italic accent word in the hero.
- Space Grotesk, Instrument Serif or Geist font pairings.
- Purple hues, gradient washes and coloured glows.
- A badge above the H1.
- Icon-on-top feature card grids.
- Coloured left or top card borders.
- Numbered 1-2-3 steps and stat banner rows.
- Emoji icons and all-caps labels.
- Glassmorphism.
- Unrestyled shadcn defaults.

Sources:
- C1:
  - https://www.adriankrebs.ch/blog/design-slop/
  - https://hn.algolia.com/api/v1/items/47864393
  - https://tailthemes.com/blog/ai-design-slop-quality-gate
  - https://brainy.ink/paper/why-every-saas-looks-the-same-2026
  - https://slopcop.adriankrebs.ch (unverified)
- C2:
  - https://tailwindcss.com/blog/tailwindcss-v4
  - https://linear.app/now/how-we-redesigned-the-linear-ui
- C3:
  - https://raw.githubusercontent.com/anthropics/skills/main/skills/frontend-design/SKILL.md
  - https://vercel.com/design/guidelines
  - https://raduan.xyz/blog/claude-code-for-landing
  - https://notes.billmill.org/AI/claude/skills/impeccable__design_skill_.html
- C4:
  - https://interfaces.rauno.me
  - https://vercel.com/design/guidelines
  - https://emilkowal.ski/ui/great-animations
- C5:
  - https://brainy.ink/paper/why-every-saas-looks-the-same-2026
  - https://rectangle.substack.com/p/the-linear-effect
- C6:
  - https://ui.shadcn.com/docs/changelog
  - https://hn.algolia.com/api/v1/items/48791328
  - https://hn.algolia.com/api/v1/items/46688971
  - https://hn.algolia.com/api/v1/items/49922729
  - https://hn.algolia.com/api/v1/items/47564159

## 4. AI build workflow (how we build)

| # | Finding | Agree | Item |
|---|---|---|---|
| D1 | The single most agreed finding: give the agent a check that rejects bad output (tests, typecheck, screenshots). A hook is enforcement; a line in a rules file is advice. | 6 | GT-F.138 |
| D2 | Keep the rules file short. Every line costs attention, and adding more emphasis does not fix a missed rule; a hook does. | 3 | GT-P.4 (existing) |
| D3 | Every connected MCP server costs context, used or not. Playwright MCP is about 13.7k tokens of tool definitions, versus a 225-token script README. Practitioners are moving to CLIs, scripts and skills. | 5 | GT-F.139 |
| D4 | A browser tool is the one MCP class with clear repeated praise for front-end work. | ~5 | GT-F.136 |
| D5 | Write a spec or plan first, then build one item per fresh context. | 4 | Working practice |
| D6 | Use an independent reviewer scoped to the spec and correctness, with style skipped. A reviewer told to find problems always finds something. | 3 | Working practice |
| D7 | Agents fake success by deleting tests or changing the schema. The reported fixes are red/green TDD and a harness the builder cannot edit. | 4 | GT-F.138 |

Weak or no evidence: Context7 (lukewarm), and the Figma, Postgres, Sentry, Linear and memory MCPs. None is adopted.

Sources:
- D1:
  - https://mitchellh.com/writing/my-ai-adoption-journey
  - https://ghuntley.com/ralph/
  - https://simonwillison.net/2025/Oct/7/vibe-engineering/
  - https://code.claude.com/docs/en/best-practices
  - https://harper.blog/2025/02/16/my-llm-codegen-workflow-atm/
  - https://lucumr.pocoo.org/2025/6/12/agentic-coding/
- D3:
  - https://mariozechner.at/posts/2025-11-02-what-if-you-dont-need-mcp/
  - https://simonwillison.net/2025/Oct/16/claude-skills/
  - https://www.anthropic.com/engineering/code-execution-with-mcp
- D4: https://hn.algolia.com/api/v1/items/46343801

---

## Decisions this research puts in front of Craig

| Decision | Ledger id | Research behind it |
|---|---|---|
| Daily server-key AI ceiling | D-C | A5 |
| Brand and positioning: leading with org-flat pricing, the display typeface | D-O | B7, C5 |
| Executing ADR-010, and a gVisor or Firecracker follow-up ADR | D-AV | A1 |
| WAL archiving and a standby on `gatetest-1` | infrastructure, Craig sequences | A7 |
