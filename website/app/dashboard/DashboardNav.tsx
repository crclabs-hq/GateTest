"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";

/**
 * The dashboard's one sub-navigation: every page under /dashboard (Scans,
 * Usage, Intelligence) and the account settings pages share it, so no page is
 * a dead end. Rendered once by dashboard/layout.tsx, never by a page.
 *
 * Intelligence reads the whole cohort, so its endpoint is operator-only
 * (api/dashboard/intelligence); the tab is listed only for a session that
 * /api/auth/me says is let into /admin, never as a link that refuses.
 */
export const DASHBOARD_TABS: ReadonlyArray<{ href: string; label: string; operatorOnly?: boolean }> = [
  { href: "/dashboard", label: "Scans" },
  { href: "/dashboard/usage", label: "Usage" },
  { href: "/dashboard/intelligence", label: "Intelligence", operatorOnly: true },
  { href: "/account", label: "Account settings" },
];

export default function DashboardNav() {
  const pathname = usePathname();
  const [operator, setOperator] = useState(false);
  useEffect(() => {
    let cancelled = false;
    fetch("/api/auth/me")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (!cancelled) setOperator(Boolean(d?.admin)); })
      .catch(() => { /* error-ok: the operator-only tab simply stays hidden */ });
    return () => { cancelled = true; };
  }, []);

  const isCurrent = (href: string) => (href === "/dashboard" ? pathname === href : pathname === href || pathname?.startsWith(`${href}/`));

  return (
    <nav aria-label="Dashboard" className="px-6 pt-8">
      <ul className="max-w-4xl mx-auto flex flex-wrap gap-x-1 gap-y-1 border-b border-border pb-3">
        {DASHBOARD_TABS.filter((t) => !t.operatorOnly || operator).map((t) => {
          const current = isCurrent(t.href);
          return (
            <li key={t.href}>
              <Link
                href={t.href}
                aria-current={current ? "page" : undefined}
                className={`inline-flex items-center min-h-6 px-3 py-1.5 rounded-full text-sm transition-colors ${current ? "bg-[var(--surface)] text-foreground font-medium" : "text-muted hover:text-foreground"}`}
              >
                {t.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
