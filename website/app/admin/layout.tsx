/**
 * Admin shell layout (issue #691) — wraps every /admin/* route.
 *
 * Renders the shell (sidebar naming every section, sign-out, top bar with
 * build/theme controls) only for a signed-in operator. Signed out, children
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
 */

import localFont from "next/font/local";
import { cookies, headers } from "next/headers";
import { getAdminLoginFromCookiesAsync } from "@/app/lib/admin-session";
import { AdminShell } from "./AdminShell";
import { getAdminThemeScript } from "./theme-script";
import { MarkSprite } from "./_ui/Mark";
import "./tokens.css";
import "./admin.css";
import "./_ui/primitives.css";

// Geist and Geist Mono, self-hosted (website/public/fonts, SIL OFL 1.1) —
// never fetched from a font CDN: a Google Fonts fetch failure at build time froze
// production deploys once (#684, tests/website-no-network-fonts.test.js).
// One variable file per family covers every weight the console uses
// (400/500/600). The variables land on the admin scope element, where
// tokens.css builds --gt-admin-sans / --gt-admin-mono from them.
const geist = localFont({
  src: "../../public/fonts/geist-latin.woff2",
  weight: "100 900",
  style: "normal",
  variable: "--gt-admin-font-geist",
  display: "swap",
});

const geistMono = localFont({
  src: "../../public/fonts/geist-mono-latin.woff2",
  weight: "100 900",
  style: "normal",
  variable: "--gt-admin-font-geist-mono",
  display: "swap",
});

const SCOPE_CLASS = `gt-admin-scope ${geist.variable} ${geistMono.variable}`;

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const cookieStore = await cookies();
  const adminLogin = await getAdminLoginFromCookiesAsync(cookieStore);
  // GT-10 (outside reviewer, 2026-09-26): script-src no longer carries
  // 'unsafe-inline' (website/proxy.ts + app/lib/csp.js) — the inline theme
  // script below needs the per-request nonce.
  const nonce = (await headers()).get("x-nonce") ?? undefined;

  // Inline, blocking, and tiny — reads the stored theme choice and stamps
  // `data-theme` on <html> BEFORE first paint, so there is no flash of the
  // wrong theme (#690 contract item 4). Runs even when signed out so the
  // login screen itself respects the stored choice.
  const themeScript = <script nonce={nonce} dangerouslySetInnerHTML={{ __html: getAdminThemeScript() }} />;

  // The scope wraps both branches so the signed-out login screen gets the
  // same type and the same hue-free semantic tokens as the console.
  return (
    <>
      {themeScript}
      <div className={SCOPE_CLASS}>
        {/* One mark sprite per page; every <Mark> is a <use> of it (_ui/Mark.tsx). */}
        <MarkSprite />
        {adminLogin ? (
          <AdminShell adminLogin={adminLogin} consoleOwnsRoutes={process.env.GATETEST_CONSOLE === "1"}>
            {children}
          </AdminShell>
        ) : (
          children
        )}
      </div>
    </>
  );
}
