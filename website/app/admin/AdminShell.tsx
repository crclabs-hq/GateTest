"use client";

import { usePathname } from "next/navigation";
import Link from "next/link";
import { useState, type ReactNode } from "react";
import { requestAdminSignOut } from "./sign-out";
import { ThemeToggle } from "./ThemeToggle";
import { BuildStatusBar } from "./BuildStatusBar";
import { isConsolePath } from "./(console)/_ui/lib/routes";

interface NavItem {
  href: string;
  label: string;
}

// Every admin section, one place (issue #691 — "sidebar naming every
// section"). Order matches the issue's own list.
const NAV_ITEMS: NavItem[] = [
  { href: "/admin", label: "Overview" },
  { href: "/admin/health", label: "Health" },
  { href: "/admin/triage", label: "Triage" },
  { href: "/admin/compliance", label: "Compliance" },
  { href: "/admin/feedback", label: "Feedback" },
  { href: "/admin/support", label: "Support" },
  { href: "/admin/learning", label: "Learning" },
  { href: "/admin/pipeline-trace", label: "Pipeline trace" },
  { href: "/admin/integrations/tallrig", label: "Integrations" },
  { href: "/admin/secrets", label: "Secrets" },
  { href: "/admin/devices", label: "Ops app" },
  { href: "/admin/hn-launch", label: "Launch" },
];

function isCurrent(pathname: string | null, href: string): boolean {
  if (!pathname) return false;
  if (href === "/admin") return pathname === "/admin";
  return pathname === href || pathname.startsWith(`${href}/`);
}

export function AdminShell({
  adminLogin,
  consoleOwnsRoutes = false,
  children,
}: {
  adminLogin: string;
  /** GATETEST_CONSOLE=1: the console draws its own shell on its own routes (never set when the flag is off). */
  consoleOwnsRoutes?: boolean;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);

  // Navigate only when the server confirmed; otherwise say so and stay put.
  async function signOut() {
    setSigningOut(true);
    setSignOutError(null);
    const result = await requestAdminSignOut((url, init) => fetch(url, init));
    if (result.ok) {
      window.location.href = "/admin";
      return;
    }
    setSignOutError(result.error);
    setSigningOut(false);
  }

  if (consoleOwnsRoutes && isConsolePath(pathname)) return <>{children}</>;

  return (
    <div className="gt-admin-root">
      <aside className="gt-admin-sidebar" aria-label="Admin sections">
        <div className="gt-admin-brand">
          <span className="gt-admin-brand-mark">G</span>
          <span>GateTest Admin</span>
        </div>
        <nav className="gt-admin-nav">
          {NAV_ITEMS.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              className="gt-admin-nav-link"
              aria-current={isCurrent(pathname, item.href) ? "page" : undefined}
            >
              {item.label}
            </Link>
          ))}
        </nav>
        <div className="gt-admin-sidebar-footer">
          <span>
            Signed in as <strong className="font-medium">{adminLogin}</strong>
          </span>
          <button type="button" className="gt-admin-signout" onClick={signOut} disabled={signingOut}>
            {signingOut ? "Signing out..." : "Sign out"}
          </button>
          {signOutError && (
            <p role="alert" style={{ color: "var(--gt-admin-ink-1)", fontWeight: 600, margin: 0 }}>
              {signOutError}
            </p>
          )}
        </div>
      </aside>

      <div className="gt-admin-main">
        <header className="gt-admin-topbar">
          <BuildStatusBar />
          <ThemeToggle />
        </header>
        <main className="gt-admin-content">
          <div className="gt-admin-page">{children}</div>
        </main>
      </div>
    </div>
  );
}
