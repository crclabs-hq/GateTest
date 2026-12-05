import Image from "next/image";
import { PLATFORM_NAME, PLATFORM_SITE_URL } from "../lib/platform-config";
import Link from "next/link";
import { PaidOnly, SalesLine } from "./ScanCtaView";
import type { ServerSalesState } from "../lib/sales-state";
import StackBar from "./StackBar";
import FooterStatus from "./FooterStatus";
import { distribution, NPM_CLI_URL, SOURCE_REPO_URL } from "../lib/distribution";
import { NAV_MENUS, NAV_ACTIONS, FOLLOW, type NavItem } from "./site-nav";
import "./mega-nav.css";

/**
 * The site footer: a full sitemap whose columns mirror the header's groups
 * (generated from NAV_MENUS, so the two cannot drift), then the legal links,
 * the status indicator and the social links.
 *
 * `stackBar` is false on onboarding routes (/login, /checkout): a visitor
 * part-way through signing in or paying is not shown the sister-product
 * banner (onboarding audit 05-synthesis.md §2 and PR 6).
 */
const FOOT_LINK = "inline-flex items-center min-h-6 min-w-6 text-sm text-muted hover:text-foreground transition-colors";

/** Every legal page, kept whole: a footer that drops one is a defect. */
const LEGAL: ReadonlyArray<{ label: string; href: string }> = [
  { label: "Privacy Policy", href: "/legal/privacy" },
  { label: "Terms of Service", href: "/legal/terms" },
  { label: "Data Processing Addendum", href: "/legal/dpa" },
  { label: "Sub-processors", href: "/legal/sub-processors" },
  { label: "Cookie Policy", href: "/legal/cookies" },
  { label: "Refund Policy", href: "/legal/refunds" },
  { label: "Acceptable Use", href: "/legal/acceptable-use" },
];

const COMPANY: ReadonlyArray<NavItem> = [
  { label: "About", href: "/how-it-works" },
  { label: "Pricing", href: "/pricing" },
  { label: "Manage Subscription", href: "/billing" },
  { label: "Contact", href: "mailto:support@gatetest.io" },
];

/** A footer column's rows: the header group's items without the sales-only and region rows. */
function columnItems(menuLabel: string): NavItem[] {
  const menu = NAV_MENUS.find((m) => m.label === menuLabel);
  if (!menu) return [];
  const rows = menu.columns.filter((c) => !c.compact).flatMap((c) => c.items).filter((i) => !i.salesOnly);
  return menuLabel === "Solutions" ? [...rows, { label: "All countries", href: "/for" }] : rows;
}

function FootLink({ item }: { item: NavItem }) {
  const external = item.external || item.href.startsWith("mailto:");
  const label = (
    <>
      {item.status ? <span className="mega-ring" aria-hidden="true" /> : null}
      <span className={item.status ? "site-footer-soon" : undefined}>{item.label}{item.status ? <span className="sr-only">, {item.status}</span> : null}</span>
    </>
  );
  return external ? (
    <a href={item.href} className={`${FOOT_LINK} gap-2`} rel="noopener noreferrer">{label}</a>
  ) : (
    <Link href={item.href} className={`${FOOT_LINK} gap-2`}>{label}</Link>
  );
}

function Column({ title, items }: { title: string; items: ReadonlyArray<NavItem> }) {
  return (
    <div>
      <h3 className="site-footer-head">{title}</h3>
      <ul className="site-footer-list">
        {items.map((item) => <li key={item.href + item.label}><FootLink item={item} /></li>)}
      </ul>
    </div>
  );
}

export default function Footer({ stackBar = true, salesState }: { stackBar?: boolean; salesState: ServerSalesState }) {
  return (
    <footer className="site-footer">
      <div className="footer-accent-bar absolute top-0 left-0 right-0" aria-hidden="true" />
      <div className="site-footer-inner">
        <div className="site-footer-cta">
          <div>
            <h2>Scan your repository free</h2>
            <p>Paste a public repository or a site address. Real modules, a real report, no signup.</p>
          </div>
          <div className="site-footer-actions">
            <Link href={NAV_ACTIONS.primary.href} className="btn-cta inline-flex items-center justify-center min-h-11 px-5 py-3 font-semibold rounded-full">{NAV_ACTIONS.primary.label} →</Link>
            <Link href={FOLLOW.href} className="btn-secondary inline-flex items-center justify-center min-h-11 px-5 py-3 font-semibold rounded-full">{FOLLOW.label}</Link>
          </div>
        </div>

        {stackBar && <StackBar currentProduct="GateTest" />}

        <div className={`${stackBar ? "mt-12 " : ""}mb-10 max-w-xl`}>
          <div className="flex items-center gap-2 mb-4">
            <Image src="/icon.svg" alt="" width={24} height={24} unoptimized />
            <span className="font-semibold">
              Gate<span className="gradient-text">Test</span>
            </span>
          </div>
          <p className="text-sm text-foreground-secondary leading-relaxed">
            A CI gate for AI-written code: deterministic checks, published precision, optional fix PRs.
          </p>
        </div>
        <div className="site-footer-grid">
          {NAV_MENUS.map((menu) => (menu.footer === false ? null : <Column key={menu.label} title={menu.footerTitle ?? menu.label} items={columnItems(menu.label)} />))}
          <Column title="Company" items={COMPANY} />
        </div>

        <div className="site-footer-base">
          <ul className="site-footer-legal" aria-label="Legal">
            {LEGAL.map((l) => <li key={l.href}><Link href={l.href} className={FOOT_LINK}>{l.label}</Link></li>)}
          </ul>
          <div className="site-footer-row">
            <FooterStatus />
            {/* The source repository is private until distribution.actionPublic:
                every link into it is a 404 for a visitor, so its link hides. */}
            <ul className="site-footer-social" aria-label="Elsewhere">
              {distribution.actionPublic && (<li><a href={SOURCE_REPO_URL} rel="noopener noreferrer" className={FOOT_LINK}>GitHub ↗</a></li>)}
              <li><a href={NPM_CLI_URL} rel="noopener noreferrer" className={FOOT_LINK}>npm ↗</a></li>
              <li><a href="https://merjax.com" rel="noopener noreferrer" className={FOOT_LINK}>Merjax ↗</a></li>
              <li><a href={PLATFORM_SITE_URL} rel="noopener noreferrer" className={FOOT_LINK}>{PLATFORM_NAME} ↗</a></li>
            </ul>
          </div>
          <div className="site-footer-row">
            <p className="text-xs text-muted">
              &copy; {new Date().getFullYear()} GateTest. All rights reserved.
            </p>
            <PaidOnly state={salesState} closed={<SalesLine state={salesState} className="!text-xs" />}>
              <p className="text-xs text-muted">
                Hosted scans billed per run.
              </p>
            </PaidOnly>
          </div>
        </div>
      </div>
    </footer>
  );
}
