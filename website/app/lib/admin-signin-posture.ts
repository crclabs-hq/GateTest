/**
 * What /api/status says about admin sign-in: booleans and one sentence, never
 * an address, a login, a count of either, or the password. The parser is
 * admin-allowlist.ts's own (Doctrine #4); this file only reads its answer.
 */

import { getAdminAllowlist } from "./admin-allowlist";

type Env = Record<string, string | undefined>;

export interface AdminSigninPosture {
  emails: boolean;
  usernames: boolean;
  password: boolean;
  note: string;
}

export function adminSigninPosture(env: Env = process.env): AdminSigninPosture {
  const list = getAdminAllowlist(env);
  const emails = list.emails.length > 0;
  const usernames = list.logins.length > 0;
  const password = String(env.GATETEST_ADMIN_PASSWORD || "").trim().length > 0;
  let note = "Admin sign-in is configured by allowlist.";
  if (!emails && !usernames) {
    note = password
      ? "No email or username allowlist is set (GATETEST_ADMIN_EMAILS, GATETEST_ADMIN_USERNAMES): only the admin password opens /admin."
      : "No email or username allowlist and no admin password are set: nothing opens /admin.";
  }
  return { emails, usernames, password, note };
}
