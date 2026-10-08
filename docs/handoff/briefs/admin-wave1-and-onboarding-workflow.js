export const meta = {
  name: 'gatetest-admin-wave1-and-onboarding',
  description: 'Build the 12 ranked admin first-wave PRs from docs/admin-audit/05-synthesis.md in dependency order (build, adversarial review with browser checks, fix, land), and run the onboarding track (measure, benchmark, 3 designers, 3 judges, synthesis) then build its ranked PRs the same way',
  phases: [
    { title: 'Admin build', detail: 'builder per first-wave PR, dependency levels' },
    { title: 'Admin review', detail: 'adversarial code + browser review per PR' },
    { title: 'Admin land', detail: 'fix, arm auto-merge, land green' },
    { title: 'Onboarding measure', detail: 'live first-hour journey + benchmark' },
    { title: 'Onboarding design', detail: 'three designers', model: 'fable' },
    { title: 'Onboarding judge', detail: 'owner / new customer / engineering' },
    { title: 'Onboarding synthesis', detail: 'one design + ranked PRs + critic' },
    { title: 'Onboarding build', detail: 'build, review, land the ranked PRs' },
  ],
}

const ROOT = 'C:/dev/crclabs-hq/GateTest'
const AUD = 'C:/dev/crclabs-hq/GateTest/docs/admin-audit'
const ONB = 'C:/dev/crclabs-hq/GateTest/docs/onboarding-audit'

const RULES = `You work on crclabs-hq/GateTest (Next.js 16 app in website/, engine in src/). Hard rules:
- Never edit ${ROOT} (the main checkout). Create your own worktree from FRESH origin/main as instructed, add node_modules junctions from PowerShell (\`cmd /c mklink /J node_modules ${ROOT.replace(/\//g, '\\\\')}\\\\node_modules\` and the same for website\\\\node_modules) and work only there. Never bare \`git stash\`; merge, never rebase or force-push.
- Commits end with the line \`Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\`; PR bodies end with \`🤖 Generated with [Claude Code](https://claude.com/claude-code)\`. Never \`gh pr merge --admin\`. If a permission is denied, stop and report it — never work around it.
- Design law (owner, Craig): one clean WHITE and one clean BLACK theme with IDENTICAL structure; NO red, orange, amber or yellow anywhere (severity by shape, fill, weight and label: ■ blocker weight 600, ◆ high, ◐ medium, ○ low muted, ● pass = the one accent, ◌ dashed = not run / cannot tell); Geist + Geist Mono self-hosted (tests forbid next/font/google); primary buttons ink; accent only on pass marks, focus and current-nav bars. Every data panel has three states — ok / failed / cannot tell — and a failure never renders as empty, zero, "healthy" or green.
- Copy: no AI vendor or model names in user-visible text; the platform is Tallrig (vapron.ai is a live legacy alias, crontech is retired); never type a module count, import it; gatetest.io is never a literal in runtime code (site-url.js).
- Files under 500 changed lines each (the self-scan blocks bigger); one definition per concept (status mark, relative time, fetch-with-res.ok, admin guard — reuse website/app/admin/_ui and website/app/lib once they exist).
- Verify after the LAST edit: targeted \`node scripts/run-tests.js <files>\` (report pass/fail/SKIPPED — a skip hides regressions), \`cd website && npx tsc --noEmit -p .\`, root \`npm run lint\`, \`cd website && npx eslint <touched>\`, your Playwright spec, then \`GATETEST_NO_TELEMETRY=1 node bin/gatetest.js --suite quick --parallel\` (GATE PASSED). One heavy run at a time — the owner's PC is shared.
- Browser proofs: Playwright in website/e2e (config website/playwright.config.ts). Run journeys at 1440×900 and 390×844 in White and Black; save screenshot pairs under website/e2e/__screens__/<spec>/ (gitignored if large; attach paths in the report). For signed-in admin pages use the pattern in tests/heavy/admin-signed-in-smoke.test.js with a LOCAL test admin password set only in your shell env for the local dev server (localhost only, never a real credential, never committed). If Playwright browsers are missing: \`cd website && npx playwright install chromium\`.`

const BUILD_SCHEMA = { type: 'object', properties: {
  pr_url: { type: 'string' }, pr_number: { type: 'number' }, branch: { type: 'string' }, worktree: { type: 'string' },
  summary: { type: 'string' }, tests: { type: 'string' }, screenshots: { type: 'string' }, unverified: { type: 'string' }, blocked: { type: 'string' } },
  required: ['summary', 'tests'] }
const REVIEW_SCHEMA = { type: 'object', properties: {
  blocking: { type: 'array', items: { type: 'object', properties: { where: { type: 'string' }, issue: { type: 'string' }, evidence: { type: 'string' } }, required: ['issue'] } },
  non_blocking: { type: 'array', items: { type: 'string' } },
  verdict: { type: 'string', enum: ['approve', 'changes-needed'] } }, required: ['blocking', 'verdict'] }
const LAND_SCHEMA = { type: 'object', properties: {
  merged: { type: 'boolean' }, merge_sha: { type: 'string' }, notes: { type: 'string' } }, required: ['merged', 'notes'] }

function buildPrompt(track, pr) {
  const src = track === 'admin'
    ? `Your PR is FIRST-WAVE PR #${pr.n} — "${pr.title}" — from ${AUD}/05-synthesis.md. Read §1 (IA), §2 (design system), §3 (shared components), §4 (defect → PR table, rows tagged ${pr.n}), §6 (the row for #${pr.n} and its numbered proof ${pr.n}) and the visual reference ${AUD}/mock-final.html (and ${AUD}/final-src/*). Deliver exactly that row: its files, the defects it removes, and proof ${pr.n} as Playwright assertions in website/e2e/admin-${pr.slug}.spec.ts plus unit tests for pure logic; add any new routes to tests/heavy/admin-signed-in-smoke.test.js.`
    : `Your PR is ONBOARDING PR #${pr.n} — "${pr.title}" — from ${ONB}/05-synthesis.md (read it fully, plus ${ONB}/mock-final.html). Scope: ${pr.scope}. Files: ${pr.files}. Proof: ${pr.proof}. Put the journey in website/e2e/onboarding-${pr.slug}.spec.ts.`
  return `${RULES}
${src}
Worktree: \`git -C ${ROOT} fetch origin && git -C ${ROOT} worktree add C:/dev/crclabs-hq/GateTest-wt-${track === 'admin' ? 'adm' : 'onb'}-${pr.n} -b feat/${track}-w1-${pr.n}-${pr.slug} origin/main\` (if the folder exists from an interrupted run, reuse it and merge origin/main). Earlier PRs this one depends on are already merged into origin/main — build on them, never re-implement them.
Senior full-stack standard, built to last a decade: typed, small modules, accessible (roles, focus, keyboard), no N+1 or polling storms, honest states everywhere, tests that fail on the old code.
When done: push, \`gh pr create --body-file\` (title starting "${track === 'admin' ? 'feat(admin)' : 'feat(onboarding)'}: #${pr.n} ", body: what it removes, proof results, screenshot paths, what is deferred), DO NOT arm auto-merge (a reviewer goes first). Return the PR url/number, branch, worktree, tests (pass/fail/skipped), screenshot paths, unverified items.`
}

function reviewPrompt(track, pr, built) {
  return `${RULES}
You are an ADVERSARIAL reviewer. A builder claims ${track} PR #${pr.n} "${pr.title}" is done: ${JSON.stringify({ pr_url: built.pr_url, summary: built.summary, tests: built.tests, unverified: built.unverified })}.
Spec: ${track === 'admin' ? `${AUD}/05-synthesis.md row #${pr.n} in §6, its proof ${pr.n}, the §4 defects tagged ${pr.n}, §1–§3` : `${ONB}/05-synthesis.md, PR #${pr.n} (scope: ${pr.scope}; proof: ${pr.proof})`}.
Try to REFUTE that it is correct and complete. Read the diff (\`gh pr diff ${built.pr_number || built.pr_url}\`) and the files at the PR head (check it out read-only into a scratch worktree from the PR branch). Then VERIFY IN A REAL BROWSER: start the dev server from that scratch worktree and run the PR's Playwright spec yourself at 1440×900 and 390×844 in White and Black; open every new route, click every new control, force the failure states (stop the DB env / point an endpoint at a 500) and confirm ok / failed / cannot-tell each render honestly; walk computed colours for any hue in 0–65° or 330–360°. Check: every row item and proof delivered or explicitly deferred with a reason; structure identical across themes; no banned hues; no failure rendered as success; a11y (roles, focus trap, keyboard); security (admin guard on every new API route, no secret or PII shown unmasked, step-up on destructive/money actions); files <500 lines; one definition per concept; tests would fail on the old code. Do not edit the PR. Blocking = real defects with evidence; nits go in non_blocking. verdict approve only with zero blocking.`
}

function fixPrompt(track, pr, built, review) {
  return `${RULES}
You own ${track} PR ${built.pr_url} (branch ${built.branch}, worktree ${built.worktree}). An adversarial reviewer found these BLOCKING issues:\n${JSON.stringify(review.blocking, null, 2)}\nFix each on the same branch (merge origin/main first if behind), prove each fix with a test or Playwright assertion, rerun the full verification list, commit, push. If an issue is not real, say why with evidence instead. Return per issue: fixed (how) or disputed (why), plus tests.`
}

function landPrompt(track, pr, built) {
  return `${RULES}
Land ${track} PR ${built.pr_url} (branch ${built.branch}, worktree ${built.worktree}). Steps: if behind origin/main, merge origin/main in the worktree, resolve conflicts keeping both intents (docs/LAUNCH_BOARD.md: keep both lines), rerun targeted tests + tsc + lint, push. Then \`gh pr merge <n> --auto --merge\`. Wait with ONE background shell loop (check \`gh pr view <n> --json state,mergeStateStatus,statusCheckRollup\` every 240 s, at most 150 min). If a required check fails, read its log (\`gh run view <id> --log-failed\`), fix the cause on the branch (never weaken a test, never raise a ceiling), push, keep waiting. If it goes BEHIND again, merge origin/main and push. If the GateTest self-scan or code scanning posts review comments, fix real ones; for false positives reply in the thread with evidence ending with the line \`_🤖 Addressed by [Claude Code](https://claude.com/claude-code)_\` and resolve it (GraphQL resolveReviewThread). Return merged true with the merge commit sha, or merged false with exactly what blocks it.`
}

async function runPR(track, pr) {
  const label = `${track}#${pr.n}`
  const built = await agent(buildPrompt(track, pr), { label: `build:${label}`, phase: track === 'admin' ? 'Admin build' : 'Onboarding build', schema: BUILD_SCHEMA })
  if (!built || !built.pr_url) return { n: pr.n, title: pr.title, built, merged: false, notes: 'no PR opened' }
  const review = await agent(reviewPrompt(track, pr, built), { label: `review:${label}`, phase: track === 'admin' ? 'Admin review' : 'Onboarding build', schema: REVIEW_SCHEMA })
  let fix = null
  if (review && review.verdict !== 'approve' && review.blocking.length) {
    fix = await agent(fixPrompt(track, pr, built, review), { label: `fix:${label}`, phase: track === 'admin' ? 'Admin land' : 'Onboarding build' })
  }
  const land = await agent(landPrompt(track, pr, built), { label: `land:${label}`, phase: track === 'admin' ? 'Admin land' : 'Onboarding build', schema: LAND_SCHEMA })
  return { n: pr.n, title: pr.title, pr_url: built.pr_url, tests: built.tests, screenshots: built.screenshots, review: review && { verdict: review.verdict, blocking: review.blocking.length }, fix: fix ? 'applied' : null, merged: !!(land && land.merged), merge_sha: land && land.merge_sha, notes: land && land.notes }
}

async function runLevels(track, prs) {
  const done = new Map()
  const results = []
  let remaining = prs.slice()
  while (remaining.length) {
    const ready = remaining.filter(p => (p.deps || []).every(d => done.has(d)))
    if (!ready.length) { log(`${track}: unmet dependencies for ${remaining.map(p => p.n).join(',')} — stopping`); break }
    log(`${track}: building level [${ready.map(p => '#' + p.n).join(', ')}]`)
    const out = (await parallel(ready.map(p => () => runPR(track, p)))).filter(Boolean)
    for (const r of out) { results.push(r); if (r.merged) done.set(r.n, r.merge_sha) }
    const failed = ready.filter(p => !done.has(p.n))
    if (failed.length) log(`${track}: not merged: ${failed.map(p => '#' + p.n).join(', ')} — dependents will wait`)
    remaining = remaining.filter(p => !ready.includes(p))
    remaining = remaining.filter(p => (p.deps || []).every(d => done.has(d) || remaining.some(q => q.n === d)))
  }
  return results
}

const ADMIN_PRS = [
  { n: 1, slug: 'tokens', title: 'Tokens, Geist, hue ratchet', deps: [] },
  { n: 2, slug: 'primitives', title: 'Primitives', deps: [1] },
  { n: 3, slug: 'overview', title: 'Overview honest, rule zero, Next actions', deps: [2] },
  { n: 5, slug: 'false-ok', title: 'False-OK sweep', deps: [2] },
  { n: 6, slug: 'health', title: 'Health and deploy truth', deps: [2] },
  { n: 4, slug: 'rail-routes', title: 'Rail, routes, drawer, signals', deps: [3, 5] },
  { n: 7, slug: 'watchdog', title: 'Watchdog honesty', deps: [4] },
  { n: 8, slug: 'scans', title: 'Scans list', deps: [4, 5] },
  { n: 10, slug: 'customer', title: 'Customer page v1, key actions', deps: [4] },
  { n: 11, slug: 'compliance', title: 'Compliance honest, Audit page', deps: [4] },
  { n: 9, slug: 'scan-page', title: 'Scan page: Findings, Not checked', deps: [8] },
  { n: 12, slug: 'cmdk', title: 'Cmd-K, keyboard, ratchet at 0', deps: [4, 9] },
]

const ONB_CONSTRAINTS = `GateTest customer ONBOARDING = a developer's first hour: arriving on gatetest.io → choosing a path (free scan of a URL or repo, GitHub App install, Gluecron install — the header CTA is "Install Gluecron", the hero keeps "Install the GitHub App" — CLI \`npx @gatetest/cli\`, the GitHub Action, VS Code / MCP) → signing in (GitHub, Google, Gluecron OAuth, email + password) → install/connect → first scan results (website/app/lib/onboarding.js enqueues scans on install) → dashboard → baseline (\`gatetest baseline --init\`, report-only-until onboarding mode) → first gate on a PR → paid tier. Code: website/app/{page.tsx,login/**,github/setup,dashboard/**,quickstart,scan/**,playground,pricing}, website/app/lib/onboarding.js, website/app/api/auth/**, bin/gatetest.js baseline. Live: https://gatetest.io (read-only; never submit forms with real data, never create accounts on production).
Design law: same as the admin — white and black themes with identical structure, no red/orange/amber/yellow, Geist, severity by shape, three-state honesty, no vendor/model names, dogfood Gluecron ("better together", never "needs"). Time-to-first-honest-result is the north star; every step says what was not checked.`

async function onboardingTrack() {
  phase('Onboarding measure')
  const [measure, bench] = await parallel([
    () => agent(`${ONB_CONSTRAINTS}
Read-only MEASURE of the current onboarding, very thorough. Read the code (via \`git -C ${ROOT} show origin/main:<path>\`) AND walk the live site at https://gatetest.io with curl / a headless browser at 1440 and 390 (no sign-ups, no form submissions with real data). For each step: what the user sees, what happens (route → API → data), time and clicks to the next step, dead ends, dishonest states (failure read as success, fake progress), copy problems, accessibility, mobile, and where users are lost. Measure time-to-first-result for each entry path where you can without an account. Cite file:line and URLs. End with a COVERAGE list (covered / not reached + why) and the top 10 problems ranked. Write the report to ${ONB}/01-measure.md (create the folder; this is a docs file in the main checkout path — instead write it to the scratchpad-free location by creating a worktree: \`git -C ${ROOT} worktree add C:/dev/crclabs-hq/GateTest-wt-onb-docs -b docs/onboarding-audit origin/main\` and write under that worktree's docs/onboarding-audit/01-measure.md; do not commit). Return the full report text.`, { label: 'onb:measure', phase: 'Onboarding measure' }),
    () => agent(`${ONB_CONSTRAINTS}
BENCHMARK developer-tool onboarding (web research, cite URLs): Vercel (import repo → first deploy), Linear, Snyk (connect SCM → first project scan), Sentry (wizard → first event), SonarCloud (analyse a project), Codecov, Semgrep AppSec Platform, GitHub Advanced Security code scanning setup, Socket.dev, Stripe (activation checklist). Per stage (first touch, choose path, auth, connect/install, first result, baseline/noise control, first gate on a PR, upgrade): table stakes vs where GateTest can lead (e.g. results before sign-up, "what was not checked" from minute one, baseline so day-one CI is green, precision numbers up front, Gluecron-native path). Also patterns: activation checklists, empty states that teach, progress honesty, time-to-value metrics. ≤1,500 words. Return the report text.`, { label: 'onb:benchmark', phase: 'Onboarding measure' }),
  ])
  const docsNote = `Write your files under C:/dev/crclabs-hq/GateTest-wt-onb-docs/docs/onboarding-audit/ (the shared onboarding docs worktree; never commit). MEASURE:\n${measure}\n\nBENCHMARK:\n${bench}`

  phase('Onboarding design')
  const LENSES = [
    { id: 'A', lens: 'fastest honest value — results before sign-up, every path ends in a real result in under two minutes, zero dead ends; Vercel import + Stripe activation checklist' },
    { id: 'B', lens: 'trust first — precision numbers, "what was not checked" and a baseline so the first CI run is green before the first PR gate; Sentry wizard + SonarCloud new-code clarity' },
    { id: 'C', lens: 'many doors, one journey — App, Gluecron, CLI, Action, VS Code, MCP and URL scan all converge on one activation state and checklist the customer and the owner admin both see; Linear calm + PostHog-style progress' },
  ]
  const designs = (await parallel(LENSES.map(L => () => agent(`${ONB_CONSTRAINTS}
You are onboarding Designer ${L.id}. Independent: do not read other designers' folders. Lens: ${L.lens}.
${docsNote}
Deliver in docs/onboarding-audit/designer-${L.id.toLowerCase()}/: spec.md (≤1,800 words: the journey map per entry path, IA and URLs, screens and states including failed/cannot-tell, copy, the activation checklist, what the owner admin sees of it, metrics, and a ranked list of 5–8 shippable PRs each with files and proof) and mock.html (self-contained, inline only, Geist stacks, white↔black toggle with identical structure, 1440 and 390, sample data only) showing: landing path chooser, sign-in, install/connect, first-results page with what-was-not-checked, dashboard activation checklist. Return the paths and a 10-line summary.`, { label: `onb:design:${L.id}`, phase: 'Onboarding design', model: 'fable' }).then(r => ({ id: L.id, r }))))).filter(Boolean)

  phase('Onboarding judge')
  const JUDGE = { type: 'object', properties: { scores: { type: 'array', items: { type: 'object', properties: { designer: { type: 'string' }, journey: { type: 'number' }, craft: { type: 'number' }, honesty: { type: 'number' }, violations: { type: 'array', items: { type: 'string' } } }, required: ['designer', 'journey', 'craft', 'honesty', 'violations'] } }, winner: { type: 'string' }, graft: { type: 'array', items: { type: 'string' } } }, required: ['scores', 'winner', 'graft'] }
  const judges = (await parallel([
    'OWNER (Craig: wants customers activated fast, dogfoods Gluecron, judges structure and craft not palette, hates anything that looks finished while nothing happened)',
    'NEW CUSTOMER (a senior developer evaluating GateTest against Snyk/Sonar in their first ten minutes: speed to a real result, trust, no forced sign-up before value, clear next step, no noise on day one)',
    'ENGINEERING (buildable as small PRs in this Next.js 16 codebase on existing routes and data, accessible, testable in Playwright, honest states, no new dependencies)',
  ].map(lens => () => agent(`${ONB_CONSTRAINTS}
Judge the three onboarding designs as ${lens}. Read docs/onboarding-audit/designer-{a,b,c}/spec.md and mock.html in C:/dev/crclabs-hq/GateTest-wt-onb-docs. Score each 1–10 (journey, craft, honesty), list constraint violations precisely, name the winner for your lens and the ideas to graft.`, { label: 'onb:judge', phase: 'Onboarding judge', schema: JUDGE })))).filter(Boolean)

  phase('Onboarding synthesis')
  const SYN = { type: 'object', properties: { summary: { type: 'string' }, prs: { type: 'array', items: { type: 'object', properties: { n: { type: 'number' }, slug: { type: 'string' }, title: { type: 'string' }, scope: { type: 'string' }, files: { type: 'string' }, proof: { type: 'string' }, deps: { type: 'array', items: { type: 'number' } } }, required: ['n', 'slug', 'title', 'scope', 'files', 'proof', 'deps'] } } }, required: ['summary', 'prs'] }
  const syn = await agent(`${ONB_CONSTRAINTS}
Synthesis designer for onboarding. Designs: ${JSON.stringify(designs.map(d => d.id))} in C:/dev/crclabs-hq/GateTest-wt-onb-docs/docs/onboarding-audit/designer-*/; judges: ${JSON.stringify(judges)}. Measure and benchmark:\n${docsNote}
Write docs/onboarding-audit/05-synthesis.md (≤2,500 words: final journey per entry path, IA/URLs, screens and states, copy rules, activation checklist + the owner-admin view of it, metrics, and the RANKED PR list) and mock-final.html (same mock rules). Base it on the design the judges favour; graft the called-out ideas. Then commit the whole docs/onboarding-audit folder on branch docs/onboarding-audit, push, open a PR titled "docs(onboarding): measure, benchmark, three designs, judges, synthesis", arm \`gh pr merge --auto --merge\`. Return the summary and the ranked PRs (6–10, each small and independently shippable, deps by n; slugs kebab-case; files concrete; proof = the Playwright journey assertions in both themes at 1440 and 390).`, { label: 'onb:synthesis', phase: 'Onboarding synthesis', schema: SYN })
  if (!syn || !syn.prs || !syn.prs.length) return { measure: !!measure, designs: designs.length, judges: judges.length, synthesis: null }
  const critic = await agent(`${ONB_CONSTRAINTS}
Completeness critic: read C:/dev/crclabs-hq/GateTest-wt-onb-docs/docs/onboarding-audit/{01-measure? (measure text below),05-synthesis.md,mock-final.html}. Measure: ${measure}\nFind any measured problem not addressed or explicitly deferred, any design-law violation, any PR too big or lacking a proof, any security/PII issue (no forced account creation for scans of public code, no real credentials in mocks). Return a numbered list of concrete gaps with fixes, or "none".`, { label: 'onb:critic', phase: 'Onboarding synthesis' })
  await agent(`${ONB_CONSTRAINTS}
Apply the critic's valid gaps to C:/dev/crclabs-hq/GateTest-wt-onb-docs/docs/onboarding-audit/05-synthesis.md and mock-final.html, commit and push on docs/onboarding-audit (merge origin/main if behind), keep auto-merge armed. Critic:\n${critic}\nReturn a 10-line change summary.`, { label: 'onb:revise', phase: 'Onboarding synthesis' })

  phase('Onboarding build')
  const built = await runLevels('onboarding', syn.prs)
  return { synthesis: syn.summary, prs: syn.prs.map(p => ({ n: p.n, title: p.title, deps: p.deps })), built }
}

const [admin, onboarding] = await parallel([
  () => runLevels('admin', ADMIN_PRS),
  () => onboardingTrack(),
])
return { admin, onboarding }