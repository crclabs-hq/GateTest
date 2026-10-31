/**
 * Roles (ADR-008 section 2.1): viewer < operator < owner, stored in
 * control_roles. The owner is seeded from GATETEST_ADMIN_USERNAMES on first
 * use, and only while no owner exists: the env list is a bootstrap, not a
 * standing grant.
 */

import { empty, errMessage, notChecked, ok, type ReadResult, type Role, type Sql } from "./contracts";
import { getAdminAllowlist } from "../admin-allowlist";

const RANK: Record<Role, number> = { viewer: 1, operator: 2, owner: 3 };

export function isRole(v: unknown): v is Role {
  return v === "viewer" || v === "operator" || v === "owner";
}

/** True when `have` is at least `need`. */
export function atLeast(have: Role, need: Role): boolean {
  return RANK[have] >= RANK[need];
}

/** Seed owners from the env allowlist when control_roles has no owner. One statement, so all listed logins land together. */
export async function seedOwners(sql: Sql, env: Record<string, string | undefined> = process.env): Promise<void> {
  const logins = getAdminAllowlist(env).logins;
  if (logins.length === 0) return;
  await sql`INSERT INTO control_roles (login, role, granted_by)
    SELECT l, 'owner', 'seed:GATETEST_ADMIN_USERNAMES' FROM unnest(${logins}::text[]) AS l
    WHERE NOT EXISTS (SELECT 1 FROM control_roles WHERE role = 'owner')
    ON CONFLICT (login) DO NOTHING`;
}

/** The role for a login. `empty` means the login is checked and has no role; a failure is `not_checked`. */
export async function resolveRole(
  sql: Sql,
  login: string,
  env: Record<string, string | undefined> = process.env,
): Promise<ReadResult<Role>> {
  try {
    await seedOwners(sql, env);
    const rows = await sql`SELECT role FROM control_roles WHERE login = ${login.toLowerCase()}`;
    const role = rows[0]?.role;
    if (isRole(role)) return ok(role);
    return empty("no role for this login");
  } catch (err) {
    return notChecked(`roles unavailable: ${errMessage(err)}`);
  }
}
