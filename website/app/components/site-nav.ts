import { PLATFORM_NAME, PLATFORM_SITE_URL } from "../lib/platform-config";
import { VSCODE_MARKETPLACE_URL, distribution } from "../lib/distribution";
/**
 * The site's navigation — ONE definition, consumed by the header, the mobile
 * drawer and the footer. Copy here is customer-facing; keep it short and
 * concrete. Module counts come from the generated stats, never typed.
 */
import siteStats from "../data/site-stats.json";
import { COUNTRIES } from "../for/countries";

export type NavIcon =
  | "search" | "globe" | "wordpress" | "layers" | "terminal" | "branch" | "plug" | "editor" | "gate"
  | "grid" | "target" | "flow" | "shield" | "chain" | "access" | "bug" | "scale" | "users"
  | "lock" | "stack" | "host" | "badge" | "book" | "rocket" | "gear" | "api" | "pen" | "log"
  | "term" | "pulse" | "wave" | "check" | "building";

export type NavItem = {
  label: string;
  href: string;
  desc?: string;
  icon?: NavIcon;
  external?: boolean;
  /** Shown only while GET /api/sales-status says paid plans are on sale. */
  salesOnly?: boolean;
};
/** A titled column of a mega-menu panel. `compact` renders name-only rows (the region list). */
export type NavColumn = { title: string; items: NavItem[]; compact?: boolean };
/** The panel's feature card. `image` is an existing render under /images/home (decorative). */
export type NavFeatured = { title: string; text: string; href: string; cta: string; image: string };
export type NavMenu = { label: string; columns: NavColumn[]; featured: NavFeatured; foot: NavItem };

const modules = siteStats.modules.total;

const regionItems: NavItem[] = COUNTRIES.map((c) => ({
  label: c.name,
  href: `/for/${c.slug}`,
  desc: c.primaryRegulation,
}));

/**
 * Every href below is a route that exists in website/app (or an external
 * door named in distribution.ts / platform-config.ts). tests/mega-nav.test.js
 * resolves each one against the app directory, so a dead link fails the suite.
 */
export const NAV_MENUS: NavMenu[] = [
  {
    label: "Product",
    columns: [
      {
        title: "Scan",
        items: [
          { label: "Scan a repo free", href: "/playground", desc: "Any public repository. No signup.", icon: "search" },
          { label: "Scan a website", href: "/web", desc: "Security, accessibility and speed for any URL.", icon: "globe" },
          { label: "WordPress", href: "/wp", desc: "Scan a WordPress site. No code, no plugin.", icon: "wordpress" },
          { label: "Scan tiers", href: "/pricing", desc: "Quick, Full, Scan + Fix and Forensic, billed per scan.", icon: "layers", salesOnly: true },
        ],
      },
      {
        title: "Build it into your workflow",
        items: [
          distribution.actionPublic
            ? { label: "CLI & GitHub Action", href: "/developers", desc: "Open source. Runs in your own CI.", icon: "terminal" }
            : { label: "CLI", href: "/developers", desc: "One npx command. Runs in your own terminal or CI.", icon: "terminal" },
          {
            label: "GitHub App",
            href: "/github/setup",
            desc: distribution.actionPublic
              ? "The GitHub App or the Marketplace Action. Every push and PR gets a gate."
              : "The GitHub App. Every push and PR gets a gate.",
            icon: "branch",
          },
          { label: "MCP server", href: "/mcp", desc: "Free local server for Cursor, Windsurf and any MCP client.", icon: "plug" },
          { label: "VS Code extension", href: VSCODE_MARKETPLACE_URL, desc: "The whole engine in your Problems panel. Free.", icon: "editor", external: true },
        ],
      },
      {
        title: "Go deeper",
        items: [
          { label: "No-Slop Gate", href: "/no-slop", desc: "Stops stubs, fake successes and filler before merge.", icon: "gate" },
          { label: "Modules", href: "/modules", desc: `All ${modules}, generated from the engine.`, icon: "grid" },
          { label: "Precision", href: "/precision", desc: "Measured on real repositories. Bad numbers included.", icon: "target" },
          { label: "How it works", href: "/how-it-works", desc: "Scan, fix, verify, open the PR.", icon: "flow" },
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
          { label: "Supply chain", href: "/use-cases/dependency-supply-chain-gate", desc: "Gate on vulnerable and risky dependencies.", icon: "chain" },
          { label: "Accessibility and speed", href: "/web", desc: "Live probes against any deployed site.", icon: "access" },
          { label: "AI-written code", href: "/no-slop", desc: "Catch unfinished and faked work in generated code.", icon: "bug" },
        ],
      },
      {
        title: "By team",
        items: [
          { label: "Engineering teams", href: "/use-cases", desc: "Gate pull requests, CI, monorepos and pre-push.", icon: "users" },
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
    label: "Ecosystem",
    columns: [
      {
        title: "Git hosts",
        items: [
          { label: "GitHub", href: "/github/setup", desc: "Install the App on your repositories.", icon: "branch" },
          { label: "Merjax", href: "https://merjax.com", desc: "A git host, with its own CI gate.", icon: "host", external: true },
        ],
      },
      {
        title: "Editors and AI clients",
        items: [
          { label: "VS Code and compatible editors", href: VSCODE_MARKETPLACE_URL, desc: "Cursor, Windsurf and VSCodium read the same extension.", icon: "editor", external: true },
          { label: "MCP server", href: "/mcp", desc: "Scan from any MCP-compatible client.", icon: "plug" },
          { label: "README badge", href: "/badge", desc: "A live health grade for your repository.", icon: "badge" },
        ],
      },
      {
        title: "One team, three products",
        items: [
          { label: "How the stack fits", href: "/stack", desc: `GateTest gates it. Merjax hosts it. ${PLATFORM_NAME} runs it.`, icon: "stack" },
          { label: PLATFORM_NAME, href: PLATFORM_SITE_URL, desc: "The platform that runs what you ship.", icon: "pulse", external: true },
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
    foot: { label: "See how the stack fits", href: "/stack" },
  },
  {
    label: "Resources",
    columns: [
      {
        title: "Learn",
        items: [
          { label: "Docs", href: "/developers", desc: "The CLI, configuration and every rule.", icon: "book" },
          { label: "Quickstart", href: "/quickstart", desc: "First result, baseline, first gated pull request.", icon: "rocket" },
          { label: "Configuration", href: "/docs/configuration", desc: "Silence a false positive without weakening the gate.", icon: "gear" },
          { label: "API reference", href: "/docs/api", desc: "Scan any repository over a bearer-authed API.", icon: "api" },
        ],
      },
      {
        title: "Read",
        items: [
          { label: "Blog", href: "/blog", desc: "Shipping safe software in the AI era.", icon: "pen" },
          { label: "Changelog", href: "/changelog", desc: "What changed in each release.", icon: "log" },
          { label: "Glossary", href: "/glossary", desc: "SAST, DAST, SCA and the rest, in plain English.", icon: "term" },
          { label: "Compare", href: "/compare", desc: "SonarQube, Snyk, CodeQL, Semgrep and more.", icon: "scale" },
        ],
      },
      {
        title: "Proof and trust",
        items: [
          { label: "Trust and security", href: "/trust", desc: "The controls behind each statement we make.", icon: "lock" },
          { label: "Status", href: "/status", desc: "Live health of every surface.", icon: "pulse" },
          { label: "Rule noise", href: "/noise", desc: "Which rules teams silence, rule by rule.", icon: "wave" },
          { label: "Fixed by GateTest", href: "/fixes", desc: "Public proof from real repositories.", icon: "check" },
        ],
      },
    ],
    featured: {
      title: "Measured on code we did not write",
      text: "Blocking findings on pinned commits of express, Django, Rails, zod and more.",
      href: "/precision",
      cta: "Read the benchmark",
      image: "/images/home/passed-900.webp",
    },
    foot: { label: "Talk to support", href: "/support" },
  },
];

/** The menus as a visitor should see them: sales-only items hidden unless sales are open. */
export function visibleColumns(menu: NavMenu, salesOpen: boolean): NavColumn[] {
  return menu.columns
    .map((c) => ({ ...c, items: c.items.filter((i) => !i.salesOnly || salesOpen) }))
    .filter((c) => c.items.length > 0);
}

export const NAV_LINKS: NavItem[] = [
  { label: "Docs", href: "/developers" },
  // Onboarding audit 2026-10-08 §2: Pricing shows only when sales are open.
  { label: "Pricing", href: "/pricing", salesOnly: true },
];

export const NAV_ACTIONS = {
  // /login is the one sign-in screen (onboarding audit §2); /dashboard
  // bounced a signed-out visitor through it anyway.
  signIn: { label: "Sign in", href: "/login" },
  // No Gluecron install action (GT-D.2): nothing installs GateTest on Gluecron
  // yet, so the header does not offer it. The door page /connect/gluecron stays.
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
