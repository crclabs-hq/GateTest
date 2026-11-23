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
    <nav aria-label="Dashboard" className="cp-nav">
      <ul>
        {DASHBOARD_TABS.filter((t) => !t.operatorOnly || operator).map((t) => (
          <li key={t.href}>
            <Link href={t.href} aria-current={isCurrent(t.href) ? "page" : undefined}>{t.label}</Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
