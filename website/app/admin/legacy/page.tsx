/** /admin/legacy: the legacy admin (AdminPanel / AdminLogin), whatever GATETEST_CONSOLE says. */
import { redirect } from "next/navigation";
import AdminPage from "../page";
import { consoleEnabled } from "../(console)/_ui/flag";

type Props = Parameters<typeof AdminPage>[0];

export default function LegacyAdminPage(props: Props) {
  // Console off: /admin already IS the legacy admin, so this route would be a second copy of it.
  if (!consoleEnabled()) redirect("/admin");
  return AdminPage(props, true);
}
