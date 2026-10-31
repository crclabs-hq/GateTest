/**
 * The console shell. Server-gated twice: the flag (GATETEST_CONSOLE=1, else
 * 404) and the admin session. Until GET /api/control/session exists it uses
 * the same check as the legacy admin (getAdminLoginFromCookiesAsync), so the
 * two can never disagree about who is signed in.
 *
 * Rendered fixed over the viewport: the legacy admin layout (admin/layout.tsx)
 * still wraps every /admin route in its own sidebar, and this shell covers it
 * instead of editing a file this change does not own.
 */
import Link from "next/link";
import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import type { ReactNode } from "react";
import { getAdminLoginFromCookiesAsync } from "@/app/lib/admin-session";
import { ConsoleNav } from "./ConsoleNav";
import { ShortcutLayer } from "./_ui/ShortcutLayer";
import { StatusBar } from "./_ui/StatusBar";
import { ControlStreamProvider } from "./_ui/useControlStream";
import { consoleEnabled } from "./_ui/flag";
import "./_ui/tokens.css";
import "./_ui/ui.css";

export async function ConsoleRoot({ children }: { children: ReactNode }) {
  if (!consoleEnabled()) notFound();
  const login = await getAdminLoginFromCookiesAsync(await cookies());
  if (!login) redirect("/admin/legacy");
  return (
    <ControlStreamProvider>
      <div className="mc-root" data-theme-scope="console">
        <ConsoleNav />
        <main className="mc-main" id="mc-main">
          <div className="mc-topbar">
            <span className="mc-tile-foot">Signed in as {login}</span>
            <span>
              <ShortcutLayer /> <Link className="mc-link-btn" href="/admin/legacy">Legacy admin</Link>
            </span>
          </div>
          {children}
        </main>
        <StatusBar />
      </div>
    </ControlStreamProvider>
  );
}
