"use client";

import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { FOLLOW, NAV_ACTIONS, NAV_MENUS, visibleColumns, type NavItem } from "./site-nav";
import { AccountLink, type Account } from "./AccountLink";
import { ItemLink } from "./NavParts";

/**
 * The phone and tablet menu: a full-screen sheet with one accordion per
 * mega-menu group. It is a modal dialog: focus moves in on open, Tab cycles
 * inside it, Escape closes it, the page behind does not scroll, and focus
 * returns to the button that opened it.
 */
const FOCUSABLE = "a[href], button:not([disabled])";

export default function NavMobileSheet({
  onClose,
  pathname,
  links,
  salesOpen,
  account,
  scan,
}: {
  onClose: () => void;
  pathname: string | null;
  links: NavItem[];
  salesOpen: boolean;
  account: Account;
  scan: { href: string; filled: boolean };
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); onClose(); return; }
      if (e.key !== "Tab" || !rootRef.current) return;
      const els = Array.from(rootRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.getClientRects().length > 0);
      if (els.length === 0) return;
      const first = els[0];
      const last = els[els.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || !rootRef.current.contains(active))) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (active === last || !rootRef.current.contains(active))) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
      opener?.focus?.();
    };
  }, [onClose]);

  return (
    <div ref={rootRef} id="site-menu" role="dialog" aria-modal="true" aria-label="Menu" className="mega-sheet xl:hidden">
      <div className="mega-sheet-top">
        <Link href="/" className="flex items-center gap-2.5 shrink-0" aria-label="GateTest home" onClick={onClose}>
          <Image src="/icon.svg" alt="" width={32} height={32} unoptimized />
          <span className="text-lg font-semibold tracking-tight text-foreground">Gate<span className="text-accent-light">Test</span></span>
        </Link>
        <button
          ref={closeRef}
          type="button"
          className="inline-flex items-center justify-center w-11 h-11 -mr-2 rounded-full text-foreground hover:bg-[var(--surface)]"
          aria-label="Close menu"
          onClick={onClose}
        >
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12" /></svg>
        </button>
      </div>

      <nav aria-label="Primary (mobile)" className="mega-sheet-body">
        {NAV_MENUS.map((menu) => {
          const isOpen = expanded === menu.label;
          const id = `sheet-${menu.label.toLowerCase().replace(/\s+/g, "-")}`;
          return (
            <div key={menu.label} className="mega-acc">
              <button
                type="button"
                className="mega-acc-head"
                aria-expanded={isOpen}
                aria-controls={id}
                onClick={() => setExpanded(isOpen ? null : menu.label)}
              >
                {menu.label}
                <svg className="mega-acc-chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
              </button>
              <div id={id} role="region" aria-label={menu.label} hidden={!isOpen} className="mega-acc-body">
                {visibleColumns(menu, salesOpen).map((col) => (
                  <div key={col.title} className="mega-acc-col">
                    <p className="mega-col-title">{col.title}</p>
                    <ul className={col.compact ? "mega-acc-compact" : "mega-list"}>
                      {col.items.map((item) => (
                        <li key={item.href + item.label}>
                          <ItemLink item={item} compact={col.compact} onClick={onClose} current={!item.external && item.href === pathname} />
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
                {menu.tone === "coming" && (
                  <ItemLink item={{ label: FOLLOW.label, href: FOLLOW.href, desc: "Release notes, generated from the merge history.", icon: "log" }} onClick={onClose} />
                )}
                <ItemLink item={{ ...menu.foot, label: `${menu.foot.label} →` }} onClick={onClose} compact />
              </div>
            </div>
          );
        })}
        <div className="py-2 border-t border-border">
          {links.map((l) => (
            <Link
              key={l.href}
              href={l.href}
              className={`flex items-center min-h-11 px-3 py-3 font-medium ${pathname === l.href ? "text-accent-light" : "text-foreground"}`}
              aria-current={pathname === l.href ? "page" : undefined}
              onClick={onClose}
            >
              {l.label}
            </Link>
          ))}
          <AccountLink account={account} variant="drawer" signInHref={NAV_ACTIONS.signIn.href} signInLabel={NAV_ACTIONS.signIn.label} onNavigate={onClose} />
        </div>
      </nav>

      <div className="mega-sheet-cta">
        <Link href={scan.href} className={`${scan.filled ? "btn-cta" : "btn-white"} flex items-center justify-center min-h-11 text-center px-4 py-3 rounded-full font-semibold`} onClick={onClose}>{NAV_ACTIONS.primary.label} →</Link>
      </div>
    </div>
  );
}
