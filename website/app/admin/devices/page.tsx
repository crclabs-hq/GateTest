/**
 * /admin/devices — pair and manage the GateTest Ops iPhone app.
 *
 * Server-rendered gate: the same helper the admin layout and every
 * /api/admin/* route use (`getAdminLoginFromCookiesAsync`). Signed out, the panel
 * never mounts, so no request for the device list is made.
 */

import { cookies } from "next/headers";
import Link from "next/link";
import { getAdminLoginFromCookiesAsync } from "../../lib/admin-session";
import DevicesPanel from "./DevicesPanel";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Ops app · Admin",
  robots: { index: false, follow: false },
};

export default async function AdminDevicesPage() {
  const adminLogin = await getAdminLoginFromCookiesAsync(await cookies());
  if (!adminLogin) {
    return (
      <div>
        <h1>Ops app</h1>
        <p>
          Not signed in as admin. <Link href="/admin">Sign in at /admin</Link> first.
        </p>
      </div>
    );
  }
  return <DevicesPanel />;
}
