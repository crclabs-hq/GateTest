/**
 * /admin/launch, served in BOTH switch states from this one page (ADR-015 A18). It sits outside the
 * (console) route group on purpose: that group's layout answers 404 unless GATETEST_CONSOLE=1, which
 * would take Launch away from the operator while the switch is off.
 *
 *   switch on  : the console shell (ConsoleRoot checks the switch and the admin session).
 *   switch off : the legacy admin shell from admin/layout.tsx; this page checks the same admin session.
 *
 * Either way the view and its API are the same: LaunchView reads GET /api/control/launch and acts through
 * /api/control/actions, as the console actor (it bridges the admin session through POST
 * /api/control/session when it holds no console session yet, and says NOT CHECKED with the reason when
 * the bridge refuses). No other console page is reachable with the switch off.
 */
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getAdminLoginFromCookiesAsync } from "@/app/lib/admin-session";
import { ConsoleRoot } from "../(console)/ConsoleRoot";
import { consoleEnabled } from "../(console)/_ui/flag";
import { LaunchView } from "../(console)/launch/LaunchView";
import { CommunityView } from "../(console)/community/CommunityView";
import "../(console)/_ui/tokens.css";
import "../(console)/_ui/ui.css";

export default async function LaunchPage({
  searchParams,
}: {
  searchParams?: Promise<{ view?: string; state?: string; source?: string; q?: string; item?: string }>;
} = {}) {
  const sp = (await searchParams) ?? {};
  const body = sp.view === "community" ? <CommunityView search={sp} /> : <LaunchView />;
  if (consoleEnabled()) return <ConsoleRoot>{body}</ConsoleRoot>;
  const login = await getAdminLoginFromCookiesAsync(await cookies());
  if (!login) redirect("/admin");
  return body;
}
