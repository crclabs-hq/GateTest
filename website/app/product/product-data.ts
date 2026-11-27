import {
  TOTAL_MODULES,
  HOSTED_FULL_SCAN_MODULES,
  HOSTED_FORENSIC_SCAN_MODULES,
  HOSTED_QUICK_TIER_MODULES,
} from "@/app/lib/module-count";

/**
 * The one definition of the five product pages (/product/<slug>) and the
 * index. Every count is imported from lib/module-count.ts (generated into
 * data/site-stats.json); every price comes from lib/checkout-tiers.ts through
 * tierPrice() behind PaidOnly. Nothing here is a typed number or a typed
 * price. tests/product-pages.test.js pins that.
 *
 * What each tier includes is the same list /pricing shows (components/
 * Pricing.tsx) and the description in lib/checkout-tiers.ts; the "not
 * included" lists come from CLAUDE.md PRICING (mutation and chaos run only
 * through the GitHub Action, SOC 2 mapping and pen testing are not in any
 * tier).
 */

export type Step = { h: string; p: string; link?: { label: string; href: string } };
export type Item = { h: string; p: string };
export type Faq = { q: string; a: string };

export type Sample =
  | { kind: "findings"; heading: string; lede: string }
  | { kind: "catalogue"; heading: string; lede: string }
  | { kind: "outline"; heading: string; lede: string; items: Item[]; note: string; noteLink?: { label: string; href: string } };

export type ProductDef = {
  slug: string;
  /** Key into TIERS (lib/checkout-tiers.ts) for the gated price line. */
  tier: string;
  name: string;
  /** Hero headline: what you get. */
  h1: string;
  lede: string;
  /** Figure row on the hero plate: [figure, label]. Figures are imported counts or words. */
  facts: [string, string][];
  /** Hero picture (existing renders in public/images/home). */
  art: { src: string; srcSet?: string; w: number; h: number };
  metaTitle: string;
  metaDescription: string;
  includedHeading: string;
  included: Item[];
  sample: Sample;
  runsHeading: string;
  steps: Step[];
  notIncluded: Item[];
  faq: Faq[];
  /** The tier to look at next, for the closing band. */
  next: { slug: string; label: string; why: string };
};

const MUTATION_CHAOS: Item = {
  h: "Mutation testing and chaos runs",
  p: "These need a CI runner and a headless browser, so they run through the GitHub Action (mutation: true, chaos: true), not inside a hosted scan.",
};

export const PRODUCTS: ProductDef[] = [
  {
    slug: "quick-scan",
    tier: "quick",
    name: "Quick Scan",
    h1: "Your repository, read in seconds.",
    lede: `Point it at a repository and get a verdict: syntax errors, dependency risks, exposed secrets and a code-quality baseline. ${HOSTED_QUICK_TIER_MODULES} focused checks, every finding with its file and line. Scan-only.`,
    facts: [
      [String(HOSTED_QUICK_TIER_MODULES), "checks in the hosted Quick Scan"],
      ["File and line", "on every finding"],
      ["Not checked", "named, never a quiet pass"],
    ],
    art: { src: "/images/home/scan-1600.webp", srcSet: "/images/home/scan-900.webp 900w, /images/home/scan-1600.webp 1600w", w: 1600, h: 895 },
    metaTitle: "Quick Scan: a fast read on any repository | GateTest",
    metaDescription: `A ${HOSTED_QUICK_TIER_MODULES}-check scan of a repository for syntax errors, dependency risks, exposed secrets and code quality. Every finding names its file and line. Scan-only, no changes to your code.`,
    includedHeading: "What the scan checks",
    included: [
      { h: "Syntax errors", p: "Files that do not parse, found before a build does it for you." },
      { h: "Dependency and supply-chain risks", p: "Known vulnerabilities, unpinned versions and missing lockfiles in your manifests." },
      { h: "Exposed secrets and API keys", p: "Credentials committed to the repository, by pattern and by file." },
      { h: "Code-quality baseline", p: "A first reading of how maintainable the code is." },
      { h: "Machine-readable output", p: "JSON, SARIF and JUnit through the CLI and the GitHub Action." },
    ],
    sample: {
      kind: "findings",
      heading: "What a result looks like",
      lede: "A real run of the engine, on a repository written to be insecure. You can repeat it.",
    },
    runsHeading: "How a Quick Scan runs",
    steps: [
      { h: "You give it a repository", p: "A repository URL. Nothing to install." },
      { h: "It reads the code over HTTPS", p: `The ${HOSTED_QUICK_TIER_MODULES} Quick modules run against the files. The repository is not changed.` },
      { h: "Every finding is located", p: "File, line, the rule that fired and a plain description." },
      { h: "Anything it could not check is listed", p: "Skipped checks are named with the reason, so a quiet report means the checks ran." },
    ],
    notIncluded: [
      { h: "Auto-fix", p: "Quick Scan reports; it does not change your code. Fixes start at Scan + Fix." },
      { h: "Deep security and auth checks", p: "Injection, authentication, deep security and CI-hardening modules run in Full Scan." },
      { h: "Live-site checks", p: "Those need a deployed site. Use the website scanner for a live URL." },
      MUTATION_CHAOS,
    ],
    faq: [
      { q: "Does Quick Scan change my repository?", a: "No. It reads the code and returns a report. Nothing is written back." },
      { q: "How is this different from the engine's quick suite on the command line?", a: `The hosted Quick Scan runs ${HOSTED_QUICK_TIER_MODULES} modules. The command-line quick suite runs more, and it runs on your machine.` },
      { q: "What if a check cannot run?", a: "The report says so and gives the reason. A check that did not run is never counted as a pass." },
      { q: "Where does my code go?", a: "The hosted scan reads the repository over HTTPS and keeps the report for the share window. The command-line and local server run where you run them, and nothing is uploaded." },
    ],
    next: { slug: "full-scan", label: "Full Scan", why: "Add security, supply-chain and CI checks." },
  },
  {
    slug: "full-scan",
    tier: "full",
    name: "Full Scan",
    h1: `Every check that applies to your repository.`,
    lede: `${HOSTED_FULL_SCAN_MODULES} of the ${TOTAL_MODULES} modules: security, supply chain, authentication, CI hardening, AI safety, code structure and more. One verdict, every finding located, scan-only.`,
    facts: [
      [`${HOSTED_FULL_SCAN_MODULES} of ${TOTAL_MODULES}`, "modules run on a repository"],
      ["File and line", "on every finding"],
      ["Not checked", "named, never a quiet pass"],
    ],
    art: { src: "/images/home/hero-1800.webp", srcSet: "/images/home/hero-960.webp 960w, /images/home/hero-1800.webp 1800w", w: 1800, h: 1007 },
    metaTitle: `Full Scan: ${HOSTED_FULL_SCAN_MODULES} modules on one repository | GateTest`,
    metaDescription: `${HOSTED_FULL_SCAN_MODULES} of GateTest's ${TOTAL_MODULES} modules on your repository: security, supply chain, authentication, CI hardening and AI safety. One verdict, every finding located. Scan-only.`,
    includedHeading: "What the scan covers",
    included: [
      { h: "Security and authentication hardening", p: "Injection, request forgery, tainted data flowing into dangerous calls, weak session and token handling." },
      { h: "Supply chain and dependencies", p: "Lockfile and dependency audit, including live advisory lookups." },
      { h: "CI and container security", p: "Workflow permissions, unpinned actions, container and build configuration." },
      { h: "AI safety and prompt protection", p: "Invented imports and APIs, unguarded model calls and prompt-handling mistakes in AI-written code." },
      { h: "Structure and quality", p: "Dead code, strictness regressions, unfinished work dressed as done." },
      { h: "The No-Slop module", p: "The licensed No-Slop check runs in this tier, so unfinished work is flagged." },
    ],
    sample: {
      kind: "catalogue",
      heading: "The catalogue behind the scan",
      lede: `The engine has ${TOTAL_MODULES} modules, grouped into these categories. Full Scan runs the ${HOSTED_FULL_SCAN_MODULES} that apply to a repository; the rest need a live site or a CI runner.`,
    },
    runsHeading: "How a Full Scan runs",
    steps: [
      { h: "You give it a repository", p: "A repository URL, public or private through the App." },
      { h: "The engine picks what applies", p: `${HOSTED_FULL_SCAN_MODULES} modules run. Modules that need a deployed site or your own test suite are not attempted, and the report says so.` },
      { h: "One verdict, every finding located", p: "Each finding carries its rule, file, line and a suggested fix." },
      { h: "A list of what was not checked", p: "Skipped modules are named with the reason." },
    ],
    notIncluded: [
      { h: "Auto-fix", p: "Full Scan reports; it does not open a fix pull request. That starts at Scan + Fix." },
      { h: "Live-site and WordPress modules", p: "These need a deployed site. The website and WordPress scanners handle those." },
      MUTATION_CHAOS,
      { h: "Modules that execute your code", p: "The hosted scan does not run a customer's own code. Those modules run through the command line or the Action in your CI." },
    ],
    faq: [
      { q: "Why not all of the modules?", a: `Some modules need a deployed site, a headless browser or your own test suite. Full Scan runs the ${HOSTED_FULL_SCAN_MODULES} that apply to a repository; the rest run through the command line or the Action in your CI.` },
      { q: "Will it flood me with old findings?", a: "On the command line a baseline records today's findings so a gate fails only on new ones. A hosted report lists everything it finds, located." },
      { q: "How do I know the rules are accurate?", a: "Precision is measured on pinned third-party repositories and published on the precision page, including the rules that fire too often." },
      { q: "What does the AI do in a scan?", a: "Nothing in the default scan; the checks are deterministic and reproducible. A model writes patches only on the fix tiers." },
    ],
    next: { slug: "scan-and-fix", label: "Scan + Fix", why: "Get the fixes as a pull request." },
  },
  {
    slug: "scan-and-fix",
    tier: "scan_fix",
    name: "Scan + Fix",
    h1: "Findings fixed, tested and ready to merge.",
    lede: `The full ${HOSTED_FULL_SCAN_MODULES}-module scan, then a pull request that fixes what it found. Each fix is re-checked by the same gate, comes with a regression test, and is critiqued by a second reviewer.`,
    facts: [
      [String(HOSTED_FULL_SCAN_MODULES), "modules scanned first"],
      ["A pull request", "with a before and after table"],
      ["A regression test", "per fix"],
    ],
    art: { src: "/images/home/merge.webp", w: 800, h: 602 },
    metaTitle: "Scan + Fix: findings fixed in a reviewed pull request | GateTest",
    metaDescription: `A ${HOSTED_FULL_SCAN_MODULES}-module scan followed by a pull request that fixes what it found. Each fix is re-checked by the gate, ships with a regression test and gets a second-reviewer critique.`,
    includedHeading: "What you get",
    included: [
      { h: "The full scan", p: `Everything in Full Scan: ${HOSTED_FULL_SCAN_MODULES} modules, one verdict.` },
      { h: "An iterative fix loop", p: "Up to three attempts per finding. A fix that fails the gate is retried, not shipped." },
      { h: "A syntax and scanner gate across all fixes", p: "The patched code is parsed and scanned again, together, before it is proposed." },
      { h: "A regression test per fix", p: "A test generated for each fix, added to the pull request." },
      { h: "A pair-review critique", p: "A second reviewer scores each fix on correctness, completeness, readability and test coverage." },
      { h: "An architecture report", p: "Design observations about the shape of the codebase, separate from the fixes." },
    ],
    sample: {
      kind: "outline",
      heading: "What the pull request contains",
      lede: "The structure of the deliverable. A sample pull request from a public repository will be linked here once one is published; nothing on this page is a mock-up.",
      items: [
        { h: "Summary table", p: "Each finding, the rule that fired, the file and line, and what changed, before and after." },
        { h: "The patches", p: "One reviewed change per finding, small enough to read." },
        { h: "Regression tests", p: "Added next to each fix, in your test framework." },
        { h: "Pair-review critique", p: "Four scores per fix with the reviewer's reasoning." },
        { h: "Architecture annotations", p: "Observations on structure, not applied to your code." },
      ],
      note: "You review and merge the pull request. Scan + Fix proposes; it does not decide.",
    },
    runsHeading: "How Scan + Fix runs",
    steps: [
      { h: "The full scan runs", p: "The same modules and the same verdict as Full Scan." },
      { h: "A model drafts a patch for each located finding", p: "The finding's file, line and rule are given to the model. It writes the patch only." },
      { h: "The gate re-checks the patch", p: "If the patch breaks syntax or trips a rule, the loop tries again, up to three times." },
      { h: "A pull request opens on your repository", p: "With the table, the tests and the critique attached." },
    ],
    notIncluded: [
      { h: "Per-finding diagnosis and attack chains", p: "Cross-finding correlation and the board-ready report are Forensic Scan." },
      { h: "Fixes for every finding", p: "Some findings need a design decision. Those are reported, with the reason no patch was proposed." },
      MUTATION_CHAOS,
    ],
    faq: [
      { q: "What does the model actually do?", a: "It writes a patch for a located finding. The gate re-runs on the patch, a regression test is added, and a second reviewer critiques the diff." },
      { q: "Can I use my own AI key?", a: "Yes. The command line and local server run on your own key. The hosted fix route also accepts a key per request, which is never stored." },
      { q: "Will it merge anything for me?", a: "No. It opens a pull request. You decide what lands." },
      { q: "What if a fix is wrong?", a: "The gate and the regression test are there to catch that before you see it, and the critique shows where the reviewer had doubts. You still review the diff." },
    ],
    next: { slug: "forensic", label: "Forensic Scan", why: "Add diagnosis, attack chains and the board report." },
  },
  {
    slug: "forensic",
    tier: "nuclear",
    name: "Forensic Scan",
    h1: "Every finding explained. Every attack chain connected.",
    lede: `The deepest scan we sell: ${HOSTED_FORENSIC_SCAN_MODULES} modules, a diagnosis on each finding, the findings joined into attack chains, and a report a board can read. The fix pull request is included.`,
    facts: [
      [String(HOSTED_FORENSIC_SCAN_MODULES), "modules in the deepest suite"],
      ["Every finding", "diagnosed"],
      ["One report", "for the CTO and the board"],
    ],
    art: { src: "/images/home/ent.webp", w: 800, h: 602 },
    metaTitle: "Forensic Scan: diagnosis, attack chains and a board-ready report | GateTest",
    metaDescription: `${HOSTED_FORENSIC_SCAN_MODULES} modules, an AI diagnosis on every finding, attack-chain correlation across findings, a CTO summary and a board-ready CISO report, plus the fix pull request.`,
    includedHeading: "What you get",
    included: [
      { h: "Everything in Scan + Fix", p: "The scan, the fix pull request, the regression tests, the critique and the architecture report." },
      { h: "A diagnosis on every finding", p: "Written for that finding in your code, not a templated paragraph." },
      { h: "Attack-chain correlation", p: "Findings that look minor alone are joined into the paths an attacker would use, such as session forgery or a poisoned dependency." },
      { h: "An executive summary", p: "A readable account for the CTO of what is wrong, how bad, and what to do first." },
      { h: "A board-ready CISO report", p: "Findings mapped to the OWASP Top 10 and CIS Controls v8, with a 30, 60 and 90 day remediation plan." },
    ],
    sample: {
      kind: "outline",
      heading: "What the report contains",
      lede: "The structure of the CISO report, in the order a reader meets it. A sample report from a public repository will be linked here once one is published; no figures are shown until then.",
      items: [
        { h: "Executive summary", p: "The verdict, the three things to fix first, and the exposure in plain language." },
        { h: "Findings with diagnosis", p: "Each finding with file and line, why it matters in this code, and how to fix it." },
        { h: "Attack chains", p: "Findings correlated across files and modules into end-to-end paths." },
        { h: "Framework mapping", p: "Findings mapped to the OWASP Top 10 and CIS Controls v8." },
        { h: "30, 60 and 90 day plan", p: "What to do now, next and after, ordered by risk." },
        { h: "What was not checked", p: "Every skipped module, with the reason, so the report states its own limits." },
      ],
      note: "The fix pull request, tests, critique and architecture report arrive alongside the report.",
    },
    runsHeading: "How a Forensic Scan runs",
    steps: [
      { h: "The deepest suite runs", p: `${HOSTED_FORENSIC_SCAN_MODULES} modules against your repository.` },
      { h: "Each finding is diagnosed", p: "The finding and the code around it are read, and the cause is written down." },
      { h: "Findings are correlated", p: "The engine looks across findings for chains no single check can see." },
      { h: "The fix pull request and the reports are delivered", p: "The pull request opens on your repository; the summary and CISO report come with it." },
    ],
    notIncluded: [
      MUTATION_CHAOS,
      { h: "Attestation reports", p: "Not part of any tier. The CISO report maps findings to the OWASP Top 10 and CIS Controls v8 and to nothing else." },
      { h: "Attacking a running system", p: "Not part of any tier. GateTest reads your code; it does not attack your running systems. Coming, parked and not scheduled: a separate paid edition (build plan GT-F.76)." },
      { h: "Modules that execute your code", p: "The hosted scan does not run a customer's own code. Those run through the command line or the Action in your CI." },
    ],
    faq: [
      { q: "How is this different from Scan + Fix?", a: "Scan + Fix finds and fixes. Forensic adds a diagnosis per finding, the attack-chain correlation and the two reports." },
      { q: "Does it attack my running system?", a: "No. It analyses your source code and configuration and does not probe a running system. A separate edition that would is Coming, parked and not scheduled (build plan GT-F.76)." },
      { q: "Can I run mutation testing and chaos passes?", a: "Yes, through the GitHub Action in your CI. A hosted scan cannot safely run your test suite or hold a headless browser." },
      { q: "Who is the report for?", a: "The executive summary is for a CTO. The CISO report is for a security lead or a board, and carries the 30, 60 and 90 day plan." },
    ],
    next: { slug: "continuous", label: "Continuous", why: "Keep every push checked afterwards." },
  },
  {
    slug: "continuous",
    tier: "continuous",
    name: "Continuous",
    h1: "Every push in every repository, checked.",
    lede: "One subscription covers every repository in your organisation. Each push and pull request is scanned, the result lands as a commit status and a comment, and only new findings can fail the gate.",
    facts: [
      ["Every repo", "in your organisation, one flat plan"],
      ["Every push", "scanned, deterministic and unlimited"],
      ["New findings", "fail the gate, not the backlog"],
    ],
    art: { src: "/images/home/passed-1600.webp", srcSet: "/images/home/passed-900.webp 900w, /images/home/passed-1600.webp 1600w", w: 1600, h: 895 },
    metaTitle: "Continuous: scan every push across your organisation | GateTest",
    metaDescription: "One flat subscription for every repository in your organisation. Each push and pull request is scanned and reported as a commit status and a comment. Only new findings fail the gate.",
    includedHeading: "What you get",
    included: [
      { h: "Every repository in your organisation", p: "One flat plan. No per-seat and no per-repository pricing." },
      { h: "Unlimited deterministic scans on every push", p: "The checks are deterministic, so running them often costs you nothing extra." },
      { h: "A status and a comment on each change", p: "A pass or fail on the commit and a comment on the pull request." },
      { h: "A shared monthly AI-review allowance", p: "Pushes escalate to the deeper full-suite scan while the organisation's allowance lasts." },
      { h: "A live pipeline feed", p: "Watch each scan as it moves through the queue." },
    ],
    sample: {
      kind: "outline",
      heading: "What lands on your pull request",
      lede: "The structure of what you see on each change. Nothing here is sample data.",
      items: [
        { h: "A commit status", p: "Pass or fail on the commit, so branch rules can require it." },
        { h: "One comment, updated in place", p: "A single pull-request comment that is edited on each push, not a new one each time." },
        { h: "Only the findings in your change", p: "A finding that was already in the repository is not blamed on the pull request." },
        { h: "What was not checked", p: "Skipped checks are listed in the comment with the reason." },
      ],
      note: "On GitHub this arrives through the App. On Merjax, the CLI can run in your repository's CI workflow today; the one-click connect is not open yet.",
      noteLink: { label: "Merjax connect status", href: "/connect/merjax" },
    },
    runsHeading: "How Continuous runs",
    steps: [
      { h: "You connect the GitHub App", p: "Scoped permissions and short-lived tokens. Every webhook is signature-verified and fails closed. On Merjax, the one-click connect is not open yet: the CLI runs in your repository's CI workflow today.", link: { label: "Merjax connect status", href: "/connect/merjax" } },
      { h: "A push or pull request arrives", p: "It is placed on a queue and claimed by a worker." },
      { h: "The scan runs on the change", p: "Deterministic checks first; the deeper scan while the AI allowance lasts." },
      { h: "The result is posted", p: "A commit status and a pull-request comment." },
    ],
    notIncluded: [
      { h: "Fix pull requests", p: "Fixes are a per-scan add-on, as in Scan + Fix." },
      { h: "Unlimited AI reviews", p: "AI reviews draw on a shared monthly allowance. Deterministic scans are not limited." },
      { h: "The forensic report", p: "Diagnosis, attack chains and the CISO report are Forensic Scan." },
      MUTATION_CHAOS,
    ],
    faq: [
      { q: "Does it block my whole backlog on day one?", a: "No. The gate fails only on findings that are new in the change. Existing findings stay visible in the report." },
      { q: "Is it per seat or per repository?", a: "Neither. One subscription covers every repository under the same owner or organisation." },
      { q: "Is anything free?", a: "Public repositories get the pull-request comment free through the App and the Action, on every pull request." },
      { q: "Can I cancel?", a: "Yes, at any time." },
    ],
    next: { slug: "quick-scan", label: "Quick Scan", why: "Try one repository first." },
  },
];

export function productBySlug(slug: string): ProductDef {
  const p = PRODUCTS.find((x) => x.slug === slug);
  if (!p) throw new Error(`unknown product page: ${slug}`);
  return p;
}
