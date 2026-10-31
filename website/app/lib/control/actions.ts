/**
 * The action registry and the one executor (ADR-008 section 2.1). Every
 * console mutation goes through executeAction, so an unaudited mutation has
 * no entry point:
 *
 *   authz -> validate -> step-up consume -> load before -> apply -> audit
 *   (same batch as the effect; no audit, no effect) -> event (same batch)
 *
 * The effect, the audit row and the outbox event are one non-interactive
 * transaction. If any of them fails the whole batch rolls back and the
 * operator sees the failure. A lost race for the chain position retries the
 * whole attempt (re-read head, rebuild the effect) up to three times.
 */

import {
  errMessage, isRecord, sha256Hex, stableStringify,
  type Actor, type ActionSpec, type AuditEntry, type Query, type Sql, type Validated,
} from "./contracts";
import { auditKey, insertQuery, readHead } from "./audit";
import { eventQuery } from "./events";
import { atLeast } from "./roles";
import { revokeQuery } from "./session";
import type { ConsumeStepUpGrant } from "./stepup/contract";

export interface ExecDeps {
  sql: Sql;
  now?: Date;
  env?: Record<string, string | undefined>;
  /** Wired to stepup/index.ts by the route once that module lands; the default refuses (fail closed). */
  consumeStepUpGrant?: ConsumeStepUpGrant;
  registry?: ReadonlyArray<ActionSpec<unknown, unknown>>;
}

export type ExecResult =
  | { ok: true; action: string; after: unknown; description: string }
  | { ok: false; status: number; error: string; reason?: string };

const MAX_ATTEMPTS = 3;
const fail = (status: number, error: string, reason?: string): ExecResult => ({ ok: false, status, error, reason });

const refuseStepUp: ConsumeStepUpGrant = async () => ({ ok: false, reason: "step-up verification is not wired" });

export function defineAction<I, B>(spec: ActionSpec<I, B>): ActionSpec<unknown, unknown> {
  return spec as unknown as ActionSpec<unknown, unknown>;
}

// ── the reference action: session.revoke ────────────────────────────────────

const SESSION_ID = /^[0-9a-f]{64}$/;

function validateRevoke(input: unknown): Validated<{ sessionId: string }> {
  if (!isRecord(input) || typeof input.sessionId !== "string" || !SESSION_ID.test(input.sessionId)) {
    return { ok: false, reason: "sessionId must be a 64-char hex session id" };
  }
  return { ok: true, value: { sessionId: input.sessionId } };
}

export const sessionRevoke = defineAction<{ sessionId: string }, { id: string; login: string; role: string }>({
  name: "session.revoke",
  role: "operator",
  stepUp: true,
  validate: validateRevoke,
  async load(sql, input) {
    try {
      const rows = await sql`SELECT id, login, role, revoked_at FROM control_sessions WHERE id = ${input.sessionId}`;
      const r = rows[0];
      if (!r) return { state: "empty", reason: "no such session" };
      if (r.revoked_at) return { state: "empty", reason: "session already revoked" };
      return { state: "ok", data: { id: String(r.id), login: String(r.login), role: String(r.role) } };
    } catch (err) {
      return { state: "not_checked", reason: `session unreadable: ${errMessage(err)}` };
    }
  },
  apply(sql, input, before) {
    return { queries: [revokeQuery(sql, input.sessionId, new Date())], after: { ...before, revoked: true } };
  },
  describe: (input, before) => `revoke session of ${before.login} (${before.role})`,
});

export const ACTIONS: ReadonlyArray<ActionSpec<unknown, unknown>> = [sessionRevoke];

export function findAction(name: string, registry = ACTIONS): ActionSpec<unknown, unknown> | undefined {
  return registry.find((a) => a.name === name);
}

// ── the executor ────────────────────────────────────────────────────────────

interface Plan { spec: ActionSpec<unknown, unknown>; input: unknown; before: unknown; inputSha: string }

async function prepare(name: string, raw: unknown, actor: Actor, d: ExecDeps): Promise<Plan | ExecResult> {
  const spec = findAction(name, d.registry);
  if (!spec) return fail(404, "unknown_action");
  if (!atLeast(actor.role, spec.role)) return fail(403, "forbidden", `requires ${spec.role}`);
  const v = spec.validate(raw);
  if (!v.ok) return fail(400, "invalid_input", v.reason);
  const inputSha = sha256Hex(stableStringify(v.value));
  if (spec.stepUp) {
    const consume = d.consumeStepUpGrant ?? refuseStepUp;
    const grant = await consume(actor.sessionId, spec.name, inputSha);
    if (!grant.ok) return fail(403, "step_up_required", grant.reason);
  }
  const before = await spec.load(d.sql, v.value);
  if (before.state === "not_checked") return fail(503, "not_checked", before.reason);
  if (before.state === "empty") return fail(404, "not_found", before.reason);
  return { spec, input: v.value, before: before.data, inputSha };
}

async function commit(p: Plan, actor: Actor, key: string, d: ExecDeps): Promise<ExecResult> {
  const at = (d.now ?? new Date()).toISOString();
  let last = "";
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const head = await readHead(d.sql);
    if (head.state === "not_checked") return fail(503, "audit_unavailable", head.reason);
    const { queries, after } = p.spec.apply(d.sql, p.input, p.before, actor);
    const description = p.spec.describe(p.input, p.before);
    const entry: AuditEntry = {
      at, actor: actor.login, role: actor.role, ip: actor.ip, ua: actor.ua,
      action: p.spec.name, inputSha256: p.inputSha, before: p.before, after,
    };
    const audit: Query = insertQuery(d.sql, key, head.data ?? null, entry);
    const event = eventQuery(d.sql, { kind: `action.${p.spec.name}`, actor: actor.login, host: p.spec.host, data: { description } });
    try {
      await d.sql.transaction([...queries, audit, event]);
      return { ok: true, action: p.spec.name, after, description };
    } catch (err) {
      last = errMessage(err);
    }
  }
  return fail(503, "audit_failed", `not applied: ${last}`);
}

export async function executeAction(name: string, raw: unknown, actor: Actor, d: ExecDeps): Promise<ExecResult> {
  const key = auditKey(d.env);
  if (!key) return fail(503, "not_checked", "CONTROL_AUDIT_KEY is not set: audited actions are refused");
  const plan = await prepare(name, raw, actor, d);
  if ("ok" in plan) return plan;
  return commit(plan, actor, key, d);
}
