/** session.revoke, the reference action (ADR-015 section 6.4, package A05). */

import { defineAction, expectRows, isRecord, logFailure, type Validated } from "../contracts";
import { HANDLE_RE, HANDLE_SQL, sessionHandle } from "../session-handle";

const SESSION_ID = /^[0-9a-f]{64}$/;

/** A session is named by its display handle (what the Sessions list shows) or, as before, by its full id. */
type RevokeInput = { sessionId: string } | { handle: string };

function validateRevoke(input: unknown): Validated<RevokeInput> {
  if (isRecord(input) && typeof input.handle === "string" && HANDLE_RE.test(input.handle)) {
    return { ok: true, value: { handle: input.handle } };
  }
  if (!isRecord(input) || typeof input.sessionId !== "string" || !SESSION_ID.test(input.sessionId)) {
    return { ok: false, reason: "name the session by its handle (16 hex characters)" };
  }
  return { ok: true, value: { sessionId: input.sessionId } };
}

export const sessionRevoke = defineAction<RevokeInput, { handle: string; login: string; role: string }>({
  name: "session.revoke",
  role: "operator",
  stepUp: true,
  effects: ["changes-access"],
  rowExpectation: "checked",
  validate: validateRevoke,
  async load(sql, input) {
    try {
      const rows = "handle" in input
        ? await sql.query(`SELECT id, login, role, revoked_at FROM control_sessions WHERE ${HANDLE_SQL} = $1 AND revoked_at IS NULL LIMIT 2`, [input.handle])
        : await sql`SELECT id, login, role, revoked_at FROM control_sessions WHERE id = ${input.sessionId}`;
      if (rows.length > 1) return { state: "empty", reason: "that handle names more than one session" };
      const r = rows[0];
      if (!r) return { state: "empty", reason: "no such session" };
      if (r.revoked_at) return { state: "empty", reason: "session already revoked" };
      return { state: "ok", data: { handle: sessionHandle(String(r.id)), login: String(r.login), role: String(r.role) } };
    } catch (err) {
      return { state: "not_checked", reason: logFailure("sessions_unreadable", err) };
    }
  },
  blastRadius: (_input, before) => `signs ${before.login} (${before.role}) out of 1 console session at once`,
  apply(sql, _input, before) {
    // The stored id never enters `before` or `after` (both are audited, one is returned): the row is found by
    // its handle, and expectRows aborts the audited batch if the session was already revoked between load and commit.
    // The handle expression is SQL text, not a bound value, so the template is built from parts.
    const parts = [`UPDATE control_sessions SET revoked_at = `, ` WHERE ${HANDLE_SQL} = `, ` AND revoked_at IS NULL`];
    const revoke = expectRows(sql)(Object.assign(parts, { raw: parts }) as unknown as TemplateStringsArray, new Date().toISOString(), before.handle);
    return { queries: [revoke], after: { ...before, revoked: true } };
  },
  describe: (input, before) => `revoke session of ${before.login} (${before.role})`,
});
