import { PLATFORM_NAME, PLATFORM_SITE_URL } from "../lib/platform-config";
import { VSCODE_MARKETPLACE_URL, distribution } from "../lib/distribution";
import { GLUECRON_DOOR_PATH } from "../lib/gluecron-door";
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
      // The door, not the product site: GateTest on Gluecron is not open yet,
      // and the page says so (onboarding audit 05-synthesis.md §7 PR 9).
      { label: "Gluecron", href: GLUECRON_DOOR_PATH, desc: "Not available yet. Get one email when it opens." },
      { label: "WordPress", href: "/wp", desc: "Scan a WordPress site. No code, no plugin." },
      { label: "Websites", href: "/web", desc: "Scan any URL for security, a11y and performance." },
      { label: "VS Code extension", href: VSCODE_MARKETPLACE_URL, desc: "The whole engine in your Problems panel. Free.", external: true },
      distribution.actionPublic
        ? { label: "CLI & GitHub Action", href: "/developers", desc: "Open source. Runs in your own CI." }
        : { label: "CLI", href: "/developers", desc: "One npx command. Runs in your own terminal or CI." },
    ],
  },
  {
    label: "Ecosystem",
    items: [
      { label: "Gluecron", href: "https://gluecron.com", desc: "A git host, with its own CI gate.", external: true },
      { label: PLATFORM_NAME, href: PLATFORM_SITE_URL, desc: "The platform that runs what you ship.", external: true },
      { label: "How the stack fits", href: "/stack", desc: `GateTest gates it. Gluecron hosts it. ${PLATFORM_NAME} runs it.` },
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
  // Owner directive 2026-09-29: the header sells our own git host. The
  // GitHub App stays one click away on the home hero, /github/setup and the
  // footer (the Marketplace listing depends on it). Onboarding audit
  // 2026-10-08 §2 / PR 9: the action stays ON-SITE — gluecron.com has no way
  // to install GateTest yet, so the door page says "not available yet" and
  // offers one email when it opens, instead of an off-site dead end.
  install: { label: "Install Gluecron", href: GLUECRON_DOOR_PATH },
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
