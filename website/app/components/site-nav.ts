import { PLATFORM_NAME, PLATFORM_SITE_URL } from "../lib/platform-config";
import { VSCODE_MARKETPLACE_URL, distribution } from "../lib/distribution";
/**
 * The site's navigation — ONE definition, consumed by the header, the mobile
 * drawer and the footer. Copy here is customer-facing; keep it short and
 * concrete. Module counts come from the generated stats, never typed.
 */
import siteStats from "../data/site-stats.json";
import { COUNTRIES } from "../for/countries";
import { SUPPORT_EMAIL } from "../lib/site-url";

export type NavIcon =
  | "search" | "globe" | "wordpress" | "layers" | "terminal" | "branch" | "plug" | "editor" | "gate"
  | "grid" | "target" | "flow" | "shield" | "chain" | "access" | "bug" | "scale" | "users"
  | "lock" | "stack" | "host" | "badge" | "book" | "rocket" | "gear" | "api" | "pen" | "log"
  | "term" | "pulse" | "wave" | "check" | "building" | "flask" | "radar" | "sliders" | "crosshair"
  | "bolt" | "file" | "life";

export type NavItem = {
  label: string;
  href: string;
  desc?: string;
  icon?: NavIcon;
  external?: boolean;
  /** Shown only while GET /api/sales-status says paid plans are on sale. */
  salesOnly?: boolean;
  /** Where an unbuilt item stands, from the ADR or the build plan. Never a date. */
  status?: ComingStatus;
};
/** The two honest answers for something not shipped yet. */
export type ComingStatus = "In design" | "In build" | "Planned, not scheduled";
/** A titled column of a mega-menu panel. `compact` renders name-only rows (the region list). */
export type NavColumn = { title: string; items: NavItem[]; compact?: boolean };
/** The panel's feature card. `image` is an existing render under /images/home (decorative). */
export type NavFeatured = { title: string; text: string; href: string; cta: string; image: string };
export type NavMenu = {
  label: string;
  columns: NavColumn[];
  featured: NavFeatured;
  foot: NavItem;
  /** "coming" gives the panel its own look and the follow actions (Navbar, NavParts). */
  tone?: "coming";
  /** One line under the panel's title row (the coming, journey and enterprise panels). */
  intro?: string;
  /** false keeps the group out of the footer's generated columns (its rows live in another column). */
  footer?: false;
  /** The footer column's title when it differs from the tab label. */
  footerTitle?: string;
};

const modules = siteStats.modules.total;
const quickModules = siteStats.hosted.quickTierSold;
const fullModules = siteStats.hosted.full;

const regionItems: NavItem[] = COUNTRIES.map((c) => ({
  label: c.name,
  href: `/for/${c.slug}`,
  desc: c.primaryRegulation,
}));

/**
 * Routes that other work is building and that may not exist when this file
 * merges. tests/mega-nav.test.js allows exactly these and nothing else; when
 * a page lands the entry stays harmless, and deleting it is the cleanup.
 */
export const PENDING_ROUTES: readonly string[] = ["/coming", "/integrations", "/docs", "/security", "/product"];
export const PENDING_ROUTE_PREFIXES: readonly string[] = ["/product/"];

/**
 * The one real way to follow what ships. The changelog is generated from the
 * merge history; the pen-testing sign-up posts to /api/notify with the
 * `pentest` topic (lib/notify-store.js VALID_TOPICS). No other sign-up exists.
 */
export const FOLLOW = {
  label: "Follow what ships",
  href: "/changelog",
  notifyTopic: "pentest",
} as const;

/**
 * Every href below is a route that exists in website/app, an external door
 * named in distribution.ts / platform-config.ts, or a PENDING_ROUTES entry.
 * tests/mega-nav.test.js resolves each one, so a dead link fails the suite.
 * Statuses on "coming" items are read from the ADRs (all PROPOSED, design
 * only, none has code) and docs/plans/build-plan.json; none carries a date.
 */
export const NAV_MENUS: NavMenu[] = [
  {
    label: "For you",
    footerTitle: "For your journey",
    intro: "Wherever you are, you are on the team. Start at your own step.",
    columns: [
      {
        title: "Getting started",
        items: [
          { label: "Run your first scan", href: "/playground", desc: "Paste a public repository. A real report, no signup.", icon: "rocket" },
          { label: "Quickstart", href: "/quickstart", desc: "First result, baseline, first gated pull request.", icon: "terminal" },
        ],
      },
      {
        title: "Teams",
        items: [
          { label: "CI gate", href: "/use-cases/ci-cd-quality-gate", desc: "Block a pull request that fails the gate.", icon: "gate" },
          { label: "Continuous", href: "/product/continuous", desc: "Every push scanned, across your whole organisation.", icon: "pulse" },
          { label: "Integrations", href: "/integrations", desc: "Git hosts, editors and AI clients.", icon: "plug" },
          { label: "MCP server", href: "/mcp", desc: "Give your AI editor the whole engine, free locally.", icon: "api" },
        ],
      },
      {
        title: "Enterprise",
        items: [
          { label: "Org-wide gate", href: "/enterprise", desc: "One gate across every repository in your organisation.", icon: "building" },
          { label: "Signed reports and compliance pack", href: "/product/signed-reports", desc: "Reports you can verify, filed under OWASP and CIS controls.", icon: "lock" },
          { label: "Assurance modes", href: "/coming#assurance-modes", desc: "Choose manual, assisted or autopilot for anything AI does.", icon: "sliders", status: "In design" },
          { label: "Contact us", href: `mailto:${SUPPORT_EMAIL}?subject=GateTest%20Enterprise`, desc: "Tell us about your organisation. A person answers.", icon: "life", external: true },
        ],
      },
    ],
    featured: {
      title: "Start with a free scan",
      text: "Paste a public repository or a site address. Real modules, a real report, no signup.",
      href: "/playground",
      cta: "Scan a repo free",
      image: "/images/home/scan-900.webp",
    },
    foot: { label: "Follow what is coming", href: "/coming" },
  },
  {
    label: "Products",
    columns: [
      {
        title: "Scans",
        items: [
          { label: "Quick scan", href: "/product/quick-scan", desc: `${quickModules} modules, scan only.`, icon: "bolt" },
          { label: "Full scan", href: "/product/full-scan", desc: `${fullModules} modules, every one that applies to a repository.`, icon: "layers" },
          { label: "Scan + Fix", href: "/product/scan-and-fix", desc: `All ${modules} modules and an auto-fix pull request.`, icon: "flow" },
          { label: "Forensic", href: "/product/forensic", desc: "The deepest read, with a board-ready report.", icon: "file" },
          { label: "Continuous", href: "/product/continuous", desc: "Every push scanned, across your whole organisation.", icon: "pulse" },
        ],
      },
      {
        title: "Build it into your workflow",
        items: [
          distribution.actionPublic
            ? { label: "CLI & GitHub Action", href: "/developers", desc: "Runs in your own terminal or CI.", icon: "terminal" }
            : { label: "CLI", href: "/developers", desc: "One npx command. Runs in your own terminal or CI.", icon: "terminal" },
          { label: "MCP server", href: "/mcp", desc: "Free local server for Cursor, Windsurf and any MCP client.", icon: "plug" },
          {
            label: "GitHub App",
            href: "/github/setup",
            desc: distribution.actionPublic
              ? "The GitHub App or the Marketplace Action. Every push and PR gets a gate."
              : "The GitHub App. Every push and PR gets a gate.",
            icon: "branch",
          },
          { label: "VS Code extension", href: VSCODE_MARKETPLACE_URL, desc: "The whole engine in your Problems panel. Free.", icon: "editor", external: true },
        ],
      },
      {
        title: "Gates and evidence",
        items: [
          { label: "No-Slop Gate", href: "/no-slop", desc: "Stops stubs, fake successes and filler before merge.", icon: "gate" },
          { label: "Signed reports", href: "/product/signed-reports", desc: "Signed JSON reports and the compliance evidence pack.", icon: "lock" },
          { label: "Scan a repo free", href: "/playground", desc: "Any public repository. No signup.", icon: "search" },
          { label: "Scan a website", href: "/web", desc: "Security, accessibility and speed for any URL.", icon: "globe" },
          { label: "WordPress", href: "/wp", desc: "Scan a WordPress site. No code, no plugin.", icon: "wordpress" },
        ],
      },
    ],
    featured: {
      title: "Start with a free scan",
      text: "Paste a public repository or a site address. Real modules, a real report, no signup.",
      href: "/playground",
      cta: "Scan a repo free",
      image: "/images/home/scan-900.webp",
    },
    foot: { label: "See every product", href: "/product" },
  },
  {
    label: "WordPress",
    footer: false,
    intro: "Live site health probes, WordPress.org plugin pre-submit validation, and offline agency PHP security gates.",
    columns: [
      {
        title: "Live site health",
        items: [
          { label: "WordPress health scanner", href: "/wp#scan", desc: `Run ${siteStats.suites.wp} live checks on any public WordPress URL. No plugin.`, icon: "wordpress" },
          { label: "What we detect", href: "/wp#looks", desc: "Exposed wp-config backups, XML-RPC, login exposure, headers and speed.", icon: "shield" },
          { label: "Live website posture", href: "/web", desc: "Full CSP, HSTS, CORS, TLS and accessibility scan on any URL.", icon: "globe" },
        ],
      },
      {
        title: "Agencies & plugins",
        items: [
          { label: "Plugin pre-submit validator", href: "/wp#presubmit", desc: "Upload a plugin .zip to validate PHP files and readme.txt before review.", icon: "check" },
          { label: "Agency pre-deploy pack", href: "/wp#agency-pack", desc: "Offline PHP AST security, N-1 update diff audit and Composer SCA.", icon: "layers" },
          { label: "Plugin certification pack", href: "/wp#plugin-cert", desc: "Reinstatement and pre-release PHP AST proving, GPL and compliance gap.", icon: "lock" },
        ],
      },
      {
        title: "Fleet & workflow",
        items: [
          { label: "All offline audit packs", href: "/packs", desc: "Browse every zero-egress WordPress, AppSec and compliance pack.", icon: "grid" },
          { label: "Offline CLI & CI gate", href: "/developers", desc: "Run deterministic PHP and WordPress gates locally with --offline.", icon: "terminal" },
          { label: "Enterprise & Appliance", href: "/enterprise", desc: "Org-wide agency coverage and dedicated on-premise deployment.", icon: "building" },
        ],
      },
    ],
    featured: {
      title: "Scan your WordPress site free",
      text: "Paste a WordPress URL or upload a plugin .zip. Real checks, plain-language report, no signup.",
      href: "/wp",
      cta: "Open WordPress hub",
      image: "/images/home/scan-900.webp",
    },
    foot: { label: "Explore the WordPress hub", href: "/wp" },
  },
  {
    label: "Platform",
    columns: [
      {
        title: "How it works",
        items: [
          { label: "How it works", href: "/how-it-works", desc: "Scan, fix, verify, open the PR.", icon: "flow" },
          { label: "Modules", href: "/modules", desc: `All ${modules}, generated from the engine.`, icon: "grid" },
          { label: "Integrations", href: "/integrations", desc: "Git hosts, editors and AI clients.", icon: "plug" },
          { label: "Pricing", href: "/pricing", desc: "Pay per scan, not per seat.", icon: "layers", salesOnly: true },
        ],
      },
      {
        title: "How we measure",
        items: [
          { label: "Precision", href: "/precision", desc: "Measured on real repositories. Bad numbers included.", icon: "target" },
          { label: "Rule noise", href: "/noise", desc: "Which rules teams silence, rule by rule.", icon: "wave" },
          { label: "Live arena", href: "/testing", desc: "Seeded bugs and the fixes, read live.", icon: "bug" },
          { label: "Fixed by GateTest", href: "/fixes", desc: "Public proof from real repositories.", icon: "check" },
        ],
      },
      {
        title: "Ecosystem",
        items: [
          { label: "Merjax", href: "https://merjax.com", desc: "A git host, with its own CI gate.", icon: "host", external: true },
          { label: PLATFORM_NAME, href: PLATFORM_SITE_URL, desc: "The platform that runs what you ship.", icon: "pulse", external: true },
          { label: "How the stack fits", href: "/stack", desc: `GateTest gates it. Merjax hosts it. ${PLATFORM_NAME} runs it.`, icon: "stack" },
          { label: "README badge", href: "/badge", desc: "A live health grade for your repository.", icon: "badge" },
        ],
      },
    ],
    featured: {
      title: "One gate on every push",
      text: `${modules} modules fold into one verdict. One defect is one finding.`,
      href: "/how-it-works",
      cta: "See how it works",
      image: "/images/home/merge.webp",
    },
    foot: { label: "Browse every module", href: "/modules" },
  },
  {
    label: "Solutions",
    columns: [
      {
        title: "By need",
        items: [
          { label: "Security", href: "/find", desc: "The CWE Top 25, what we catch and how to fix it.", icon: "shield" },
          { label: "Injection", href: "/find/cwe-89-sql-injection", desc: "SQL injection, and how each module finds it.", icon: "crosshair" },
          { label: "Supply chain", href: "/use-cases/dependency-supply-chain-gate", desc: "Gate on vulnerable and risky dependencies.", icon: "chain" },
          { label: "Accessibility and speed", href: "/web", desc: "Live probes against any deployed site.", icon: "access" },
          { label: "AI-written code", href: "/no-slop", desc: "Catch unfinished and faked work in generated code.", icon: "bug" },
          { label: "WordPress", href: "/wp", desc: "Scan a WordPress site. No code, no plugin.", icon: "wordpress" },
        ],
      },
      {
        title: "By role",
        items: [
          { label: "Engineering leads", href: "/use-cases", desc: "Gate pull requests, CI, monorepos and pre-push.", icon: "users" },
          { label: "Security and compliance", href: "/regulation", desc: "GDPR, HIPAA, CCPA, PCI DSS and ISO 27001 findings.", icon: "scale" },
          { label: "Security reviewers", href: "/trust", desc: "What we do with your code, and what we never do.", icon: "lock" },
          { label: "Enterprise", href: "/enterprise", desc: "Custom volume, invoicing and priority support.", icon: "building" },
        ],
      },
      {
        title: "By stack",
        items: [
          { label: "Next.js", href: "/for/nextjs", desc: "Code quality for Next.js apps.", icon: "stack" },
          { label: "Node.js", href: "/for/nodejs", desc: "Security and quality scanning.", icon: "stack" },
          { label: "TypeScript", href: "/for/typescript", desc: "Strict mode and tsconfig regressions.", icon: "stack" },
        ],
      },
      { title: "By region", compact: true, items: regionItems },
    ],
    featured: {
      title: "Findings mapped to your regulation",
      text: "Each finding names the regime it supports and the module that produced it.",
      href: "/regulation",
      cta: "Browse regulations",
      image: "/images/home/ent.webp",
    },
    foot: { label: "All countries and stacks", href: "/for" },
  },
  {
    label: "Compare",
    columns: [
      {
        title: "Static analysis and quality",
        items: [
          { label: "vs SonarQube", href: "/compare/sonarqube", desc: "Self-hosted, seat-priced code quality.", icon: "scale" },
          { label: "vs Semgrep", href: "/compare/semgrep", desc: "Fast, pattern-based static analysis.", icon: "scale" },
          { label: "vs CodeQL", href: "/compare/codeql", desc: "GitHub's semantic code analysis.", icon: "scale" },
          { label: "vs DeepSource", href: "/compare/deepsource", desc: "Automated review with Autofix recipes.", icon: "scale" },
        ],
      },
      {
        title: "Security and linting",
        items: [
          { label: "vs Snyk", href: "/compare/snyk", desc: "Developer-first SCA, SAST and IaC.", icon: "scale" },
          { label: "vs ESLint", href: "/compare/eslint", desc: "The JavaScript and TypeScript linter.", icon: "scale" },
          { label: "vs GitHub code scanning", href: "/compare/github-code-scanning", desc: "CodeQL scanning on pull requests, via SARIF.", icon: "scale" },
        ],
      },
    ],
    featured: {
      title: "Side by side, bad numbers included",
      text: "Honest comparisons against the tools we replace or sit beside, and the benchmark behind them.",
      href: "/compare",
      cta: "See every comparison",
      image: "/images/home/passed-900.webp",
    },
    foot: { label: "Read the precision benchmark", href: "/precision" },
  },
  {
    label: "Enterprise",
    footer: false,
    intro: "One gate across the whole organisation, with evidence you can hand to an auditor.",
    columns: [
      {
        title: "Run it org-wide",
        items: [
          { label: "Org-wide gate", href: "/enterprise", desc: "Custom volume, invoicing and priority support, by arrangement.", icon: "building" },
          { label: "Continuous", href: "/product/continuous", desc: "One subscription covers every repository under your organisation.", icon: "pulse" },
          { label: "No-Slop Gate", href: "/no-slop", desc: "Org-wide stub and fake-success checks before merge.", icon: "gate" },
        ],
      },
      {
        title: "Evidence",
        items: [
          { label: "Signed reports", href: "/product/signed-reports", desc: "Sign every JSON report with a key only you hold, then verify it. The compliance pack files findings under OWASP Top 10 and CIS Controls v8.", icon: "lock" },
          { label: "Findings by regulation", href: "/regulation", desc: "Every regime mapped to the findings that evidence it.", icon: "scale" },
        ],
      },
      {
        title: "Trust and contact",
        items: [
          { label: "Trust and security", href: "/trust", desc: "The controls behind each statement we make.", icon: "shield" },
          { label: "Security", href: "/security", desc: "Controls, disclosure and questionnaire answers.", icon: "lock" },
          { label: "Assurance modes", href: "/coming#assurance-modes", desc: "Choose manual, assisted or autopilot for anything AI does.", icon: "sliders", status: "In design" },
          { label: "Contact us", href: `mailto:${SUPPORT_EMAIL}?subject=GateTest%20Enterprise`, desc: "Tell us about your organisation. A person answers.", icon: "life", external: true },
        ],
      },
    ],
    featured: {
      title: "Running GateTest across an organisation?",
      text: "Terms are shaped around you, per deal. Tell us the scale and we reply.",
      href: "/enterprise",
      cta: "See Enterprise",
      image: "/images/home/ent.webp",
    },
    foot: { label: "Read the enterprise overview", href: "/enterprise" },
  },
  {
    label: "Coming next",
    tone: "coming",
    intro: "What we are building, and where each piece stands today.",
    columns: [
      {
        title: "Proof and testing",
        items: [
          { label: "Pen testing", href: "/coming#pen-testing", desc: "A separate product. Authorization first: signed scope, verified ownership, a kill switch.", icon: "crosshair", status: "Planned, not scheduled" },
          { label: "Exploit proof", href: "/coming#exploit-proof", desc: "A finding becomes proven when a safe probe reproduces it on a site you control.", icon: "check", status: "In design" },
          { label: "Assurance modes", href: "/coming#assurance-modes", desc: "Choose manual, assisted or autopilot for anything AI does on your repository.", icon: "sliders", status: "In design" },
        ],
      },
      {
        title: "Defence",
        items: [
          { label: "Supply-chain detonation", href: "/coming#detonation", desc: "A new dependency version runs in a walled throwaway VM, and we record what it does.", icon: "flask", status: "In design" },
          { label: "Runtime server shield", href: "/coming#server-shield", desc: "Watches a Linux server at runtime. Audit-only first.", icon: "shield", status: "In design" },
          { label: "Threat-intel flywheel", href: "/coming#threat-intel", desc: "Public advisories and breach reports become reviewed rules for the gate.", icon: "radar", status: "In design" },
        ],
      },
    ],
    featured: {
      title: "Pen testing, consent first",
      text: "Never unconsented. Tell us where to send one email when it opens.",
      href: "/coming#pen-testing",
      cta: "See the plan",
      image: "/images/home/hero-960.webp",
    },
    foot: { label: "See everything on the way", href: "/coming" },
  },
  {
    label: "Resources",
    columns: [
      {
        title: "Learn",
        items: [
          { label: "Docs", href: "/docs", desc: "Guides for the CLI, the App, the API and every rule.", icon: "book" },
          { label: "Quickstart", href: "/quickstart", desc: "First result, baseline, first gated pull request.", icon: "rocket" },
          { label: "Developers", href: "/developers", desc: "The CLI, configuration and every rule.", icon: "terminal" },
          { label: "API reference", href: "/docs/api", desc: "Scan any repository over a bearer-authed API.", icon: "api" },
          { label: "Configuration", href: "/docs/configuration", desc: "Silence a false positive without weakening the gate.", icon: "gear" },
        ],
      },
      {
        title: "Read",
        items: [
          { label: "Changelog", href: "/changelog", desc: "What changed in each release.", icon: "log" },
          { label: "Blog", href: "/blog", desc: "Shipping safe software in the AI era.", icon: "pen" },
          { label: "Glossary", href: "/glossary", desc: "SAST, DAST, SCA and the rest, in plain English.", icon: "term" },
          { label: "CWE Top 25", href: "/find", desc: "What GateTest catches and how to fix it.", icon: "shield" },
        ],
      },
      {
        title: "Trust and support",
        items: [
          { label: "Trust and security", href: "/trust", desc: "The controls behind each statement we make.", icon: "lock" },
          { label: "Security", href: "/security", desc: "Controls, disclosure and questionnaire answers.", icon: "shield" },
          { label: "Status", href: "/status", desc: "Live health of every surface.", icon: "pulse" },
          { label: "Support", href: "/support", desc: "Ask the assistant, or reach a person.", icon: "life" },
        ],
      },
    ],
    featured: {
      title: "Run it where you already work",
      text: "Terminal, editor, pull request or AI client. First result in minutes.",
      href: "/quickstart",
      cta: "Run your first scan",
      image: "/images/home/eng.webp",
    },
    foot: { label: "Read the changelog", href: "/changelog" },
  },
];

/** The menus as a visitor should see them: sales-only items hidden unless sales are open. */
export function visibleColumns(menu: NavMenu, salesOpen: boolean): NavColumn[] {
  return menu.columns
    .map((c) => ({ ...c, items: c.items.filter((i) => !i.salesOnly || salesOpen) }))
    .filter((c) => c.items.length > 0);
}

export const NAV_LINKS: NavItem[] = [
  // Onboarding audit 2026-10-08 §2: Pricing shows only when sales are open.
  { label: "Pricing", href: "/pricing", salesOnly: true },
];

export const NAV_ACTIONS = {
  // /login is the one sign-in screen (onboarding audit §2); /dashboard
  // bounced a signed-out visitor through it anyway.
  signIn: { label: "Sign in", href: "/login" },
  // No Gluecron install action (GT-D.2): nothing installs GateTest on Gluecron
  // yet, so the header does not offer it. The door page /connect/merjax stays.
  primary: { label: "Scan free", href: "/playground" },
} as const;

/**
 * The header's "Scan free" action. Everywhere but the home page it is the
 * filled primary button to /playground. On "/" the hero's scan box is the
 * page's one primary action (onboarding audit 2026-10-08, §3), so the header
 * points at that box and steps down to an outline: two filled buttons would
 * leave the visitor choosing between identical promises. The landing spec
 * asserts this definition, never its own copy of it.
 */
export function scanAction(pathname: string | null): { href: string; filled: boolean } {
  return pathname === "/" ? { href: "#scan", filled: false } : { href: NAV_ACTIONS.primary.href, filled: true };
}
