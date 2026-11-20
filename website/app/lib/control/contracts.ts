/**
 * Mission Control contracts (ADR-008 section 2.1). Types, the three-state read
 * result, and the helpers every control module shares (canonical JSON,
 * sha256): one definition, imported (Doctrine #4).
 *
 * The Neon driver is HTTP: no sessions and no interactive transactions. A
 * `Sql` is the tagged template, `query(text, params)` for dynamic text, and
 * `transaction([...])`, a non-interactive batch that commits or rolls back as
 * one. Queries are lazy: build them, then hand them to `transaction`.
 */

import { getDb } from "../db";

/** The host an action or event concerns (ADR-008 section 1a). Code of record is Gluecron; GitHub is the distribution surface. */
export type Host = "gluecron" | "github";

export type Role = "viewer" | "operator" | "owner";

export type Row = Record<string, unknown>;
export type Query = PromiseLike<Row[]>;

export interface Sql {
  (strings: TemplateStringsArray, ...values: unknown[]): Query;
  query(text: string, params?: unknown[]): Query;
  transaction(queries: Query[]): Promise<unknown[]>;
}

/** The Neon client, or null when DATABASE_URL is unset (callers answer not_checked). */
export function controlSql(): Sql | null {
  if (!process.env.DATABASE_URL) return null;
  return getDb() as unknown as Sql;
}

/** Three-state answer (Doctrine #1). `empty` is a checked "nothing there"; a failure is `not_checked`. */
export interface ReadResult<T> {
  state: "ok" | "empty" | "not_checked";
  reason?: string;
  data?: T;
}

export function ok<T>(data: T): ReadResult<T> {
  return { state: "ok", data };
}
export function empty<T>(reason?: string): ReadResult<T> {
  return { state: "empty", reason };
}
export function notChecked<T>(reason: string): ReadResult<T> {
  return { state: "not_checked", reason };
}

export interface Actor {
  login: string;
  role: Role;
  sessionId: string;
  ip: string;
  ua: string;
  /** Set by requireActor when the route declared a step-up action; the executor consumes the grant. */
  stepUp?: string;
}

export interface AuditEntry {
  at: string;
  actor: string;
  role: Role;
  ip: string;
  ua: string;
  action: string;
  inputSha256: string;
  before: unknown;
  after: unknown;
}

export interface ControlEvent {
  id: number;
  at: string;
  kind: string;
  actor: string;
  /** Set when the event concerns one host; null when it is host-neutral. */
  host: Host | null;
  data: unknown;
}

export type Validated<I> = { ok: true; value: I } | { ok: false; reason: string };

/**
 * The closed list of effects an action can declare (ADR-015 section 6.1).
 * Step-up is required exactly when an action declares at least one; a kill
 * switch (it only stops GateTest's own spending or repository writes) and a
 * deterministic, reversible action declare none. Adding an effect here is a
 * policy change: the registry test and the ADR table move with it.
 */
export const EFFECTS = [
  "destroys", "spends", "mints", "reveals-credential", "changes-access", "writes-repo", "changes-gate",
] as const;
export type Effect = (typeof EFFECTS)[number];

/** The one rule: a grant is needed exactly when the effects list is not empty. */
export function stepUpFollows(effects: ReadonlyArray<Effect>): boolean {
  return effects.length > 0;
}

/**
 * `implemented` is the handler's state. A `declared` action is registered with
 * its role, effects and step-up so every surface can already list it, but its
 * effect lands in a later package: the executor refuses it with a typed
 * not_implemented, never a fake success (Doctrine #1).
 */
export type ActionStatus = "implemented" | "declared";

export interface ActionSpec<I = unknown, B = unknown> {
  name: string;
  /**
   * What the action's effect statements promise about rows (Doctrine #1).
   * "checked": at least one effect statement is built with expectRows, and the
   * database rolls the whole batch back (audit row and event included) when it
   * touches fewer rows than promised. "not-applicable": no statement can
   * legitimately be a no-op (a plain insert). Required on every implemented
   * action: registryProblems flags the omission, so a guarded UPDATE that
   * silently matches nothing cannot be written by forgetting.
   */
  rowExpectation?: RowExpectation;
  role: Role;
  /** Must equal stepUpFollows(effects); the registry test fails a disagreement. */
  stepUp: boolean;
  /** What the action does to the world, from the closed EFFECTS list. Required: an empty list is a claim of "none". */
  effects: ReadonlyArray<Effect>;
  /** Omitted means implemented. */
  status?: ActionStatus;
  /** What will change, in words and numbers, shown before the click is accepted. Required on every action. */
  blastRadius(input: I, before: B): string;
  /** The host this action concerns, or omitted when host-neutral. No action pushes code to GitHub. */
  host?: Host;
  validate(input: unknown): Validated<I>;
  /** The state the action will change, read before the effect. `empty` refuses the action (404). */
  load(sql: Sql, input: I): Promise<ReadResult<B>>;
  /** The effect as lazy queries, run in the same batch as the audit row. */
  apply(sql: Sql, input: I, before: B, actor: Actor): { queries: Query[]; after: unknown };
  describe(input: I, before: B): string;
}

// The one definition lives in a plain file the deploy script can load (ADR-015 section 8.4).
export { sha256Hex } from "./hash";

export type RowExpectation = "checked" | "not-applicable";

/** The marker the database raises when an expectation is not met; the executor maps it to nothing_changed. */
export const ROWS_NOT_MET = "control_expected_rows_not_met";

const EXPECTING = new WeakSet<object>();

/** True when this effect statement was built by expectRows. */
export function isRowExpecting(q: unknown): boolean {
  return typeof q === "object" && q !== null && EXPECTING.has(q);
}

export type RowCount = { atLeast: number } | { exactly: number };

/**
 * A tagged template for an effect statement that must change rows. It wraps the
 * UPDATE / INSERT / DELETE in a data-modifying CTE and follows it with a check
 * that fails the statement (an invalid cast, so the batch aborts) when the row
 * count is wrong. The check runs inside the same transaction as the effect, the
 * audit row and the event: no second round trip, no race window. The driver
 * reports rows only as arrays (no rowCount), so the check has to be SQL, not
 * JavaScript after the commit. Usage: expectRows(sql)`UPDATE ... WHERE ...`.
 * The cast's input is a subquery, never a constant, so the planner cannot fold
 * it and raise at plan time when the count is right.
 */
export function expectRows(sql: Sql, want: RowCount = { atLeast: 1 }) {
  return (strings: TemplateStringsArray, ...values: unknown[]): Query => {
    const text = strings.reduce((t, s, i) => t + (i ? `$${i}` : "") + s, "").trim().replace(/;+$/, "");
    if (/\breturning\b/i.test(text)) throw new Error("expectRows: the statement must not have its own RETURNING clause");
    const n = "exactly" in want ? want.exactly : want.atLeast;
    if (!Number.isInteger(n) || n < 0) throw new Error("expectRows: the row count must be a non-negative integer");
    const op = "exactly" in want ? "=" : ">=";
    const count = "(SELECT count(*) FROM control_expect)";
    const q = sql.query(
      `WITH control_expect AS (${text} RETURNING 1) SELECT CASE WHEN ${count} ${op} ${n} THEN 1 ELSE ('${ROWS_NOT_MET}:' || ${count}::text)::int END AS ok`,
      values,
    );
    EXPECTING.add(q as object);
    return q;
  };
}

/** JSON with sorted keys: the same value always serialises to the same bytes (hashes depend on it). */
export function stableStringify(v: unknown): string {
  if (v === undefined || v === null) return "null";
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Log the store error for the operator and answer with a stable code only: raw driver text never reaches a response. */
export function logFailure(code: string, err: unknown): string {
  console.warn(`[control] ${code}:`, errMessage(err));
  return code;
}

export function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function defineAction<I, B>(spec: ActionSpec<I, B>): ActionSpec<unknown, unknown> {
  return spec as unknown as ActionSpec<unknown, unknown>;
}

export interface Declaration {
  name: string;
  role: Role;
  stepUp: boolean;
  effects: ReadonlyArray<Effect>;
  /** The blast radius sentence the real handler will compute; the package that implements the action replaces this entry. */
  blast: string;
}

/**
 * An action whose ruling is registered now and whose handler lands in a later
 * package. It lists and renders its role, effects and step-up requirement
 * today; running it answers a typed not_implemented (the executor checks
 * `status` before it consumes a grant). It can never report success.
 */
export function declareAction(d: Declaration): ActionSpec<unknown, unknown> {
  return defineAction<unknown, unknown>({
    name: d.name,
    role: d.role,
    stepUp: d.stepUp,
    effects: d.effects,
    status: "declared",
    blastRadius: () => d.blast,
    validate: (input) => (isRecord(input) ? { ok: true, value: input } : { ok: false, reason: "input must be an object" }),
    load: async () => notChecked(`${d.name} is declared but its handler has not landed`),
    apply() {
      throw new Error(`${d.name} is declared; its handler has not landed`);
    },
    describe: () => d.name,
  });
}
