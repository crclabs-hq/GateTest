/**
 * Admin Page — server-rendered entry point.
 *
 * Signed in as the admin (getAdminLoginFromCookiesAsync, lib/admin-session.ts)
 * when ANY of:
 *   1. GitHub OAuth admin session — HMAC-signed cookie, allowlisted by login
 *   2. Customer sign-in (Google, GitHub, Gluecron, email + password) whose
 *      provider-verified email is on the allowlist (lib/admin-allowlist.ts)
 *   3. Password-based cookie — HMAC-derived from GATETEST_ADMIN_PASSWORD
 *
 * Otherwise renders the login UI. "Sign in with Google" there starts the
 * customer Google flow with next=/admin, so the callback lands back here;
 * a signed-in account that is not an admin sees "This account is not an
 * admin." and is never let in.
 */

import { cookies } from "next/headers";
import { getAdminConfig, getAdminLoginFromCookiesAsync, getCustomerAdminStatus } from "../lib/admin-session";
import { getGoogleOAuthConfig } from "../lib/customer-session";
import AdminPanel from "./AdminPanel";
import AdminLogin from "./AdminLogin";

// `legacy` is passed only by ./legacy/page.tsx: /admin/legacy is this same page with the
// GATETEST_CONSOLE switch ignored (Next supplies props alone, so it is false for /admin).
export default async function AdminPage(
  {
    searchParams,
  }: {
    searchParams: Promise<{ error?: string; tab?: string | string[] }>;
  },
  legacy = false,
) {
  const cookieStore = await cookies();
  const params = await searchParams;

  const adminLogin = await getAdminLoginFromCookiesAsync(cookieStore);
  // GATETEST_CONSOLE=1: a signed-in admin gets the Mission Control Overview (ADR-008).
  // Loaded lazily, and only when the flag is on, so the legacy page never pulls the console graph.
  // off-by-default: 2026-11-19 same switch as consoleEnabled() (class c); docs/ops/FEATURE-SWITCHES.md
  if (adminLogin && !legacy && process.env.GATETEST_CONSOLE === "1") {
    const { ConsoleOverviewPage } = await import("./(console)/ConsoleOverviewPage");
    return <ConsoleOverviewPage />;
  }
  if (adminLogin) {
    // `?tab=` is how the Overview's numbers link to their lists until PR 4 routes them.
    const tab = Array.isArray(params.tab) ? params.tab[0] : params.tab;
    return <AdminPanel adminLogin={adminLogin} initialTab={tab} />;
  }

  // --- Not authenticated — show login UI ---
  const adminConfig = getAdminConfig();
  const hasGitHubOAuth = adminConfig.ok;
  const hasPasswordAuth = !!process.env.GATETEST_ADMIN_PASSWORD;
  const hasGoogleOAuth = getGoogleOAuthConfig().ok;
  // Signed in to the site, but not as the admin (not allowlisted, or the
  // provider did not verify the address) — say so instead of a bare form.
  const signedInNotAdmin = getCustomerAdminStatus(cookieStore).signedIn;

  return (
    <AdminLogin
      hasGitHubOAuth={hasGitHubOAuth}
      hasPasswordAuth={hasPasswordAuth}
      hasGoogleOAuth={hasGoogleOAuth}
      signedInNotAdmin={signedInNotAdmin}
      error={params.error}
    />
  );
}
