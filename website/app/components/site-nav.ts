import { PLATFORM_NAME, PLATFORM_SITE_URL } from "../lib/platform-config";
import { VSCODE_MARKETPLACE_URL, distribution } from "../lib/distribution";
/**
 * The site's navigation — ONE definition, consumed by the header, the mobile
 * drawer and the footer. Copy here is customer-facing; keep it short and
 * concrete. Module counts come from the generated stats, never typed.
 */
import siteStats from "../data/site-stats.json";

export type NavItem = {
  label: string;
  href: string;
  desc?: string;
  external?: boolean;
  /** Shown only while GET /api/sales-status says paid plans are on sale. */
  salesOnly?: boolean;
};
type NavGroup ={ label: string; items: NavItem[] };

const modules = siteStats.modules.total;

export const NAV_GROUPS: NavGroup[] = [
  {
    label: "Product",
    items: [
      { label: "Scan a repo free", href: "/playground", desc: "Any public repository. No signup." },
      { label: "Modules", href: "/modules", desc: `All ${modules}, generated from the engine.` },
      { label: "Precision", href: "/precision", desc: "Measured on real repositories. Bad numbers included." },
      { label: "How it works", href: "/how-it-works", desc: "Scan, fix, verify, open the PR." },
      { label: "Compare", href: "/compare", desc: "SonarQube, Snyk, CodeQL, Semgrep and more." },
      { label: "Status", href: "/status", desc: "Live health of every surface." },
      { label: "Support", href: "/support", desc: "Ask the assistant, or reach a person." },
    ],
  },
  {
    label: "Solutions",
    items: [
      {
        label: "GitHub",
        href: "/github/setup",
        desc: distribution.actionPublic
          ? "The GitHub App or the Marketplace Action. Every push and PR gets a gate."
          : "The GitHub App. Every push and PR gets a gate.",
      },
      { label: "WordPress", href: "/wp", desc: "Scan a WordPress site. No code, no plugin." },
      { label: "Websites", href: "/web", desc: "Scan any URL for security, a11y and performance." },
      { label: "MCP server", href: "/mcp", desc: "Give your AI editor the whole engine." },
      { label: "Enterprise", href: "/enterprise", desc: "Air-gapped runs and signed reports, by arrangement." },
      { label: "VS Code extension", href: VSCODE_MARKETPLACE_URL, desc: "The whole engine in your Problems panel. Free.", external: true },
      distribution.actionPublic
        ? { label: "CLI & GitHub Action", href: "/developers", desc: "Open source. Runs in your own CI." }
        : { label: "CLI", href: "/developers", desc: "One npx command. Runs in your own terminal or CI." },
    ],
  },
  {
    label: "Ecosystem",
    items: [
      { label: "Merjax", href: "https://merjax.com", desc: "A git host, with its own CI gate.", external: true },
      { label: PLATFORM_NAME, href: PLATFORM_SITE_URL, desc: "The platform that runs what you ship.", external: true },
      { label: "How the stack fits", href: "/stack", desc: `GateTest gates it. Merjax hosts it. ${PLATFORM_NAME} runs it.` },
    ],
  },
];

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
