/**
 * /admin/launch, served in BOTH switch states from this one page (ADR-015 A18 / ADR-038 Stage 5).
 * Folded into Community as a saved view (default) while `?view=community` opens the full Mentions feed
 * and `?source=...&item=...` opens the Thread + Draft panel. `/admin/hn-launch` redirects here.
 */
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getAdminLoginFromCookiesAsync } from "@/app/lib/admin-session";
import { ConsoleRoot } from "../(console)/ConsoleRoot";
import { consoleEnabled } from "../(console)/_ui/flag";
import { CommunityView } from "../(console)/community/CommunityView";
import "../(console)/_ui/tokens.css";
import "../(console)/_ui/ui.css";

export default async function LaunchPage({
  searchParams,
}: {
  searchParams?: Promise<{ view?: string; state?: string; source?: string; q?: string; item?: string; thread?: string }>;
} = {}) {
  const sp = (await searchParams) ?? {};
  const isFullCommunity = sp.view === "community" || Boolean(sp.source && sp.item);
  const body = <CommunityView search={sp} savedView={isFullCommunity ? undefined : "launch"} />;
  if (consoleEnabled()) return <ConsoleRoot>{body}</ConsoleRoot>;
  const login = await getAdminLoginFromCookiesAsync(await cookies());
  if (!login) redirect("/admin");
  return body;
}
