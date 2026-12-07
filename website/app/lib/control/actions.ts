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
 * operator sees the failure. An effect statement built with expectRows that
 * touches fewer rows than it promised aborts the same batch (409
 * nothing_changed): no effect, no audit row, no event, never a success. A lost race for the chain position retries the
 * whole attempt (re-read head, rebuild the effect) up to three times.
 */

import {
  defineAction, errMessage, isRowExpecting, logFailure, ROWS_NOT_MET, sha256Hex, stableStringify,
  type Actor, type ActionSpec, type AuditEntry, type Query, type Sql,
} from "./contracts";
import { ACTIONS, findAction, registryProblems } from "./actions/registry";
import { sessionRevoke } from "./actions/session";
import { queuePause } from "./actions/queue-pause";
import { auditKey, insertQuery, readHead } from "./audit";
import { eventQuery } from "./events";
import { atLeast } from "./roles";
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
  | { ok: true; action: string; after: unknown; description: string; blastRadius: string }
  | { ok: false; status: number; error: string; reason?: string };

const MAX_ATTEMPTS = 3;
const fail = (status: number, error: string, reason?: string): ExecResult => ({ ok: false, status, error, reason });

/**
 * A handler that throws is a typed refusal with a stable code, never driver or
 * stack text. Nothing was written (the effect, audit row and event are one
 * batch that was never sent). The audit store has no "refused" entry kind, so
 * the attempt is logged for the operator, not chained.
 */
function handlerFailed(name: string, err: unknown): ExecResult {
  logFailure("action_handler_threw", err);
  return fail(500, "action_failed", `${name} failed before any change was made`);
}

const refuseStepUp: ConsumeStepUpGrant = async () => ({ ok: false, reason: "step-up verification is not wired" });

export { defineAction };
export { ACTIONS, findAction, sessionRevoke, queuePause };

// ── the executor ────────────────────────────────────────────────────────────

interface Plan { spec: ActionSpec<unknown, unknown>; input: unknown; before: unknown; inputSha: string }

async function prepare(name: string, raw: unknown, actor: Actor, d: ExecDeps): Promise<Plan | ExecResult> {
  const spec = findAction(name, d.registry);
  if (!spec) return fail(404, "unknown_action");
  const unsound = registryProblems([spec]);
  if (unsound.length > 0) return fail(500, "invalid_action", unsound[0]);
  if (!atLeast(actor.role, spec.role)) return fail(403, "forbidden", `requires ${spec.role}`);
  if (spec.status === "declared") return fail(501, "not_implemented", `${spec.name} is declared; its handler has not landed`);
  let v: ReturnType<typeof spec.validate>;
  try {
    v = spec.validate(raw);
  } catch (err) {
    return handlerFailed(spec.name, err);
  }
  if (!v.ok) return fail(400, "invalid_input", v.reason);
  const inputSha = sha256Hex(stableStringify(v.value));
  if (spec.stepUp) {
    const consume = d.consumeStepUpGrant ?? refuseStepUp;
    const grant = await consume(actor.sessionId, spec.name, inputSha);
    if (!grant.ok) return fail(403, "step_up_required", grant.reason);
  }
  // The grant above is spent by this attempt: a handler that throws after it does not give it back.
  let before: Awaited<ReturnType<typeof spec.load>>;
  try {
    before = await spec.load(d.sql, v.value);
  } catch (err) {
    return handlerFailed(spec.name, err);
  }
  if (before.state === "not_checked") return fail(503, "not_checked", before.reason);
  if (before.state === "empty") return fail(404, "not_found", before.reason);
  return { spec, input: v.value, before: before.data, inputSha };
}

async function commit(p: Plan, actor: Actor, key: string, d: ExecDeps): Promise<ExecResult> {
  const at = (d.now ?? new Date()).toISOString();
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const head = await readHead(d.sql);
    if (head.state === "not_checked") return fail(503, "audit_unavailable", head.reason);
    let built: ReturnType<typeof p.spec.apply>;
    let description: string;
    let blastRadius: string;
    try {
      built = p.spec.apply(d.sql, p.input, p.before, actor);
      description = p.spec.describe(p.input, p.before);
      blastRadius = p.spec.blastRadius(p.input, p.before);
    } catch (err) {
      return handlerFailed(p.spec.name, err);
    }
    const { queries, after } = built;
    if (p.spec.rowExpectation === "checked" && !queries.some(isRowExpecting)) {
      logFailure("action_rows_unchecked", new Error(`${p.spec.name} declares rowExpectation "checked" but built no expectRows statement`));
      return fail(500, "invalid_action", `${p.spec.name} declares its rows are checked but no effect statement is`);
    }
    const entry: AuditEntry = {
      at, actor: actor.login, role: actor.role, ip: actor.ip, ua: actor.ua,
      action: p.spec.name, inputSha256: p.inputSha, before: p.before, after,
    };
    const audit: Query = insertQuery(d.sql, key, head.data ?? null, entry);
    const event = eventQuery(d.sql, { kind: `action.${p.spec.name}`, actor: actor.login, host: p.spec.host, data: { description, blastRadius } });
    try {
      await d.sql.transaction([...queries, audit, event]);
      return { ok: true, action: p.spec.name, after, description, blastRadius };
    } catch (err) {
      // An unmet row expectation is a verdict, not a race: the whole batch rolled back, so a retry would only repeat it.
      if (errMessage(err).includes(ROWS_NOT_MET)) {
        logFailure("action_nothing_changed", err);
        return fail(409, "nothing_changed", "the state changed before this action could apply, so nothing was changed and nothing was recorded; reload and check again");
      }
      logFailure("audit_batch_failed", err);
    }
  }
  return fail(503, "audit_failed", "not applied");
}

export async function executeAction(name: string, raw: unknown, actor: Actor, d: ExecDeps): Promise<ExecResult> {
  if (!actor || !actor.login || !actor.sessionId) return fail(401, "unauthorized", "no actor");
  const key = auditKey(d.env);
  if (!key) return fail(503, "not_checked", "CONTROL_AUDIT_KEY is not set: audited actions are refused");
  const plan = await prepare(name, raw, actor, d);
  if ("ok" in plan) return plan;
  return commit(plan, actor, key, d);
}
