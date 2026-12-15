"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { NAV_MENUS, NAV_LINKS, NAV_ACTIONS, scanAction, visibleColumns } from "./site-nav";
import { useSalesStatus } from "./useSalesStatus";
import { AccountLink, useAccount } from "./AccountLink";
import { Column, FeatureCard, ItemLink } from "./NavParts";
import NavMobileSheet from "./NavMobileSheet";
import ComingFollow from "./NavComing";
import "./mega-nav.css";

/**
 * The site header. Rendered ONCE from the root layout via SiteChrome — pages
 * must never import it themselves (tests/site-shell.test.js enforces this).
 *
 * Sticky and in-flow (not fixed), so no page needs top padding to clear it.
 * A floating glass bar (.site-bar) whose four groups open wide mega-menu
 * panels (grouped columns, icon + title + one line per item, a feature card),
 * and a full-screen sheet with accordions below 1280px (NavMobileSheet).
 * Panels open on click or keyboard, and on hover after a short intent delay.
 * Every colour is a token; the site has one dark theme.
 */

// Tap-target rule (WCAG 2.5.8, GT-07): every interactive element in this
// chrome carries an explicit min-h-* / min-w-* class so its hit area is
// verifiable from source (tests/tap-targets.test.js), not just implied by
// padding + line-height math. min-h-6 = 24px (the WCAG 2.5.8 minimum, used
// where the desktop-only bar already has room); min-h-11 = 44px (the AAA
// target, used anywhere the phone sheet renders the same element).
const LINK = "text-xs 2xl:text-sm text-foreground-secondary hover:text-foreground transition-colors inline-flex items-center min-h-6 min-w-6";

// Hover intent: a short wait before a panel opens, a shorter one when another
// panel is already open (a sweep across the bar), a longer one before it
// closes so a diagonal move toward the panel does not drop it.
const OPEN_DELAY_MS = 140;
const SWITCH_DELAY_MS = 50;
const CLOSE_DELAY_MS = 260;

export default function Navbar() {
  const [open, setOpen] = useState<string | null>(null); // desktop group label
  const [sheet, setSheet] = useState(false);
  const pathname = usePathname();
  const rootRef = useRef<HTMLElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openRef = useRef<string | null>(null);
  useEffect(() => { openRef.current = open; }, [open]);
  // Pricing (salesOnly) appears only once the status says paid plans are on
  // sale; unknown (null) keeps it hidden rather than advertising a refusal.
  const sales = useSalesStatus();
  const salesOpen = sales?.paused === false;
  const links = NAV_LINKS.filter((l) => !l.salesOnly || sales?.paused === false);
  const scan = scanAction(pathname);
  // One /api/auth/me read per page load, shared by the bar and the sheet.
  const account = useAccount();
  const closeSheet = useCallback(() => setSheet(false), []);

  const clearTimer = () => { if (timer.current) { clearTimeout(timer.current); timer.current = null; } };
  const schedule = (next: string | null, delay: number) => {
    clearTimer();
    timer.current = setTimeout(() => {
      // Never close a panel under a visitor who is typing in it (the sign-up field).
      const active = document.activeElement;
      if (next === null && active instanceof HTMLInputElement && rootRef.current?.contains(active)) return;
      setOpen(next);
    }, delay);
  };
  useEffect(() => clearTimer, []);

  // Route change closes everything.
  useEffect(() => { setOpen(null); setSheet(false); }, [pathname]);

  // Escape (focus returns to the trigger) and click-outside close the panels.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const trigger = rootRef.current?.querySelector<HTMLElement>(`[data-mega-trigger="${open}"]`);
      if (trigger && rootRef.current?.contains(document.activeElement)) trigger.focus();
      setOpen(null);
    };
    const onClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(null);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onClick);
    return () => { window.removeEventListener("keydown", onKey); window.removeEventListener("mousedown", onClick); };
  }, [open]);

  return (
    <header ref={rootRef} className="site-header sticky top-0 z-50 px-3 sm:px-6">
      <div className="site-bar mx-auto max-w-screen-2xl pl-4 pr-2.5 2xl:pl-5 2xl:pr-3 h-16 flex items-center gap-2 2xl:gap-4">
        <Link href="/" className="flex items-center gap-2.5 shrink-0" aria-label="GateTest home">
          <Image src="/icon.svg" alt="" width={32} height={32} unoptimized priority />
          <span className="text-lg font-semibold tracking-tight text-foreground">Gate<span className="text-accent-light">Test</span></span>
        </Link>

        {/* Desktop. flex-1 keeps the groups left-aligned, so a link that appears later (Pricing) shifts nothing. */}
        <nav aria-label="Primary" className="hidden xl:flex flex-1 items-center min-w-0 gap-0 2xl:gap-1 ml-1 2xl:ml-3">
          {NAV_MENUS.map((menu) => {
            const id = `menu-${menu.label.toLowerCase().replace(/\s+/g, "-")}`;
            const isOpen = open === menu.label;
            const columns = visibleColumns(menu, salesOpen);
            const hasCurrent = columns.some((c) => c.items.some((item) => !item.external && item.href.split("#")[0] === pathname));
            return (
              <div
                key={menu.label}
                onPointerEnter={(e) => { if (e.pointerType === "mouse") schedule(menu.label, openRef.current ? SWITCH_DELAY_MS : OPEN_DELAY_MS); }}
                onPointerLeave={(e) => { if (e.pointerType === "mouse") schedule(null, CLOSE_DELAY_MS); }}
                onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOpen((o) => (o === menu.label ? null : o)); }}
              >
                <button
                  type="button"
                  data-mega-trigger={menu.label}
                  className={`${LINK} px-1.5 2xl:px-2.5 py-2 rounded-full inline-flex items-center gap-1 whitespace-nowrap hover:bg-[var(--surface)] ${isOpen || hasCurrent ? "text-foreground" : ""}${menu.tone === "coming" ? " mega-trigger-coming" : ""}`}
                  aria-expanded={isOpen}
                  aria-controls={id}
                  aria-current={hasCurrent ? "true" : undefined}
                  onClick={() => { clearTimer(); setOpen(isOpen ? null : menu.label); }}
                >
                  {menu.tone === "coming" && <span className="mega-ring" aria-hidden="true" />}
                  {menu.label}
                  {hasCurrent && <span className="w-1.5 h-1.5 rounded-full bg-accent" aria-hidden="true" />}
                  <svg className="mega-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
                </button>
                <div id={id} hidden={!isOpen} className="mega-panel">
                  <div className={`mega-card site-sheet${menu.tone === "coming" ? " mega-card-coming" : ""}`}>
                    {menu.intro && (
                      <div className="mega-intro">
                        <p className="mega-intro-title">{menu.label}</p>
                        <p className="mega-intro-text">{menu.intro}</p>
                      </div>
                    )}
                    <div className="mega-grid" style={{ gridTemplateColumns: `${columns.map((c) => (c.compact ? "minmax(0,.85fr)" : "minmax(0,1fr)")).join(" ")} ${menu.tone === "coming" ? "minmax(18rem,23rem)" : "minmax(15rem,19rem)"}` }}>
                      {columns.map((col) => <Column key={col.title} column={col} pathname={pathname} />)}
                      {menu.tone === "coming" ? <ComingFollow /> : <FeatureCard card={menu.featured} />}
                    </div>
                    <div className="mega-foot">
                      <ItemLink item={{ ...menu.foot, label: `${menu.foot.label} →` }} compact />
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
          {links.map((l) => (
            <Link key={l.href} href={l.href} className={`${LINK} px-2 2xl:px-3 py-2 rounded-full whitespace-nowrap hover:bg-[var(--surface)] ${pathname === l.href ? "text-foreground font-medium" : ""}`} aria-current={pathname === l.href ? "page" : undefined}>{l.label}</Link>
          ))}
        </nav>

        <div className="hidden xl:flex items-center gap-1.5 2xl:gap-2 shrink-0">
          <AccountLink account={account} variant="bar" signInHref={NAV_ACTIONS.signIn.href} signInLabel={NAV_ACTIONS.signIn.label} />
          <Link href={scan.href} className={`${scan.filled ? "btn-cta" : "btn-white"} inline-flex items-center min-h-6 px-4 py-2 text-xs 2xl:text-sm font-semibold rounded-full whitespace-nowrap shrink-0`}>
            {NAV_ACTIONS.primary.label} →
          </Link>
        </div>

        {/* Phone / tablet */}
        <button
          type="button"
          className="xl:hidden ml-auto inline-flex items-center justify-center w-11 h-11 -mr-2 rounded-full text-foreground hover:bg-[var(--surface)]"
          aria-label="Open menu"
          aria-expanded={sheet}
          aria-controls="site-menu"
          onClick={() => setSheet(true)}
        >
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M3 12h18M3 6h18M3 18h18" /></svg>
        </button>
      </div>

      {/* Without script the buttons do nothing: every link stays reachable here. */}
      <noscript>
        <nav aria-label="Primary (no script)" className="mega-noscript">
          {NAV_MENUS.map((menu) => (
            <ul key={menu.label} aria-label={menu.label}>
              {menu.columns.flatMap((c) => c.items).filter((i) => !i.salesOnly).map((i) => (
                <li key={i.href + i.label}><a href={i.href}>{i.label}</a></li>
              ))}
            </ul>
          ))}
        </nav>
      </noscript>

      {sheet && <NavMobileSheet onClose={closeSheet} pathname={pathname} links={links} salesOpen={salesOpen} account={account} scan={scan} />}
    </header>
  );
}
