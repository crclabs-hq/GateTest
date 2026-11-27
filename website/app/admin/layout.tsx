/**
 * Admin shell layout (issue #691) — wraps every /admin/* route.
 *
 * Renders the shell (sidebar naming every section, sign-out, top bar with
 * build status) only for a signed-in operator. Signed out, children
 * render bare: `/admin` itself owns the login screen (AdminLogin), and every
 * other /admin/* page already degrades to its own "not authenticated" message
 * when its API calls 401 (see e.g. admin/compliance/page.tsx) — the shell
 * would otherwise leak the full section list to a signed-out visitor for no
 * benefit, and would sit awkwardly around a full-bleed login screen.
 *
 * Auth check is the SAME shared helper the root /admin page and every
 * /api/admin/* route use (`getAdminLoginFromCookiesAsync`, Doctrine #4) — so the
 * shell's decision to render chrome can never disagree with whether the
 * page underneath is actually signed in.
 *
 * The admin is dark only (DESIGN.md, 2026-11-16): there is no theme choice,
 * no stored preference and no pre-paint theme script.
 */

import localFont from "next/font/local";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { getAdminLoginFromCookiesAsync } from "@/app/lib/admin-session";
import { AdminShell } from "./AdminShell";
import { MarkSprite } from "./_ui/Mark";
import "./tokens.css";
import "./admin.css";
import "./_ui/primitives.css";

// Schibsted Grotesk and Geist Mono, self-hosted (website/public/fonts, SIL
// OFL 1.1) — never fetched from a font CDN: a Google Fonts fetch failure at
// build time froze production deploys once (#684,
// tests/website-no-network-fonts.test.js). One variable file per family
// covers every weight the admin uses (400/500/600, DESIGN.md section 3).
// The variables land on the admin scope element, where tokens.css builds
// --gt-admin-sans / --gt-admin-mono from them.
const schibsted = localFont({
  src: "../../public/fonts/schibsted-grotesk-latin-400-600.woff2",
  weight: "400 600",
  style: "normal",
  variable: "--gt-admin-font-schibsted",
  display: "swap",
});

const geistMono = localFont({
  src: "../../public/fonts/geist-mono-latin.woff2",
  weight: "100 900",
  style: "normal",
  variable: "--gt-admin-font-geist-mono",
  display: "swap",
});

// Geist (sans) stays declared for one reader only: the flagged console's
// second palette (admin/(console)/_ui/ui.css, GATETEST_CONSOLE=1) still sets
// its text in it, and moves to Schibsted Grotesk in the console stage. Not
// preloaded, so no admin page downloads it unless the console is on screen.
const geist = localFont({
  src: "../../public/fonts/geist-latin.woff2",
  weight: "100 900",
  style: "normal",
  variable: "--gt-admin-font-geist",
  display: "swap",
  preload: false,
});

const SCOPE_CLASS = `gt-admin-scope ${schibsted.variable} ${geistMono.variable} ${geist.variable}`;

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const cookieStore = await cookies();
  const adminLogin = await getAdminLoginFromCookiesAsync(cookieStore);
  const reqHeaders = await headers();
  const pathname = reqHeaders.get("x-pathname") || "";
  // Server-side gate for /admin/* subpages: never stream admin client bundles
  // or internal headings to unauthenticated visitors. /admin and /admin/legacy
  // host the login form; /admin/overview and /admin/system enforce their own
  // GATETEST_CONSOLE flag (404 when off, redirect when on) in ConsoleRoot.
  const isPublicAdminEntry =
    pathname === "" ||
    pathname === "/admin" ||
    pathname === "/admin/legacy" ||
    pathname === "/admin/overview" ||
    pathname === "/admin/system";
  if (!adminLogin && !isPublicAdminEntry) {
    redirect("/admin");
  }
  // off-by-default: 2026-11-19 Mission Control is Stage 0 (class c); same switch as consoleEnabled() in (console)/_ui/flag.ts
  const consoleOwnsRoutes = process.env.GATETEST_CONSOLE === "1";

  // The scope wraps both branches so the signed-out login screen gets the
  // same type and the same dark palette as the console.
  return (
    <div className={SCOPE_CLASS}>
      {/* One mark sprite per page; every <Mark> is a <use> of it (_ui/Mark.tsx). */}
      <MarkSprite />
      {adminLogin ? (
        <AdminShell adminLogin={adminLogin} consoleOwnsRoutes={consoleOwnsRoutes}>
          {children}
        </AdminShell>
      ) : (
        children
      )}
    </div>
  );
}
