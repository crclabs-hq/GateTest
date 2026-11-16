/** /admin/legacy: the legacy admin (AdminPanel / AdminLogin), whatever GATETEST_CONSOLE says. */
import AdminPage from "../page";

type Props = Parameters<typeof AdminPage>[0];

export default function LegacyAdminPage(props: Props) {
  return AdminPage(props, true);
}
