/**
 * /admin/health — health and deploy truth (admin PR #6,
 * docs/admin-audit/05-synthesis.md §4 "Health", §6 row 6, proof 6).
 *
 * Two panels:
 *   Deployed build  the readiness line, deployed vs main. Stale means
 *                   deployed ≠ main, never age.
 *   Self-test       every subsystem checked live on the owner's click,
 *                   keyed by the one roster the route also runs
 *                   (SELF_TEST_CHECKS, lib/health-composite.js). "Not run
 *                   yet" before a run; a failing check is a ■ row.
 *
 * Server-gated with the same helper as every admin page and route, so a
 * signed-out visitor gets a sign-in pointer, never an empty console.
 */

import { cookies } from "next/headers";
import Link from "next/link";
import { getAdminLoginFromCookiesAsync } from "../../lib/admin-session";
import { DeployPanel } from "./DeployPanel";
import { SelfTestPanel } from "./SelfTestPanel";
import "../overview/glass-parts.css";
import "./health.css";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Health · Admin",
  robots: { index: false, follow: false },
};

export default async function AdminHealthPage() {
  const adminLogin = await getAdminLoginFromCookiesAsync(await cookies());
  if (!adminLogin) {
    return (
      <div className="gt-admin-page gt-health">
        <header className="gt-page-h">
          <h1>Health</h1>
          <p>
            Not signed in as admin. <Link href="/admin">Sign in at /admin</Link> first.
          </p>
        </header>
      </div>
    );
  }
  return (
    <div className="gt-admin-page gt-health">
      <header className="gt-page-h">
        <h1>Health</h1>
        <p>The deployed build against main, and a live self-test of every subsystem. Nothing here reads as passing until it has been checked.</p>
      </header>
      <div className="gt-health-grid">
        <DeployPanel />
        <SelfTestPanel />
      </div>
    </div>
  );
}
