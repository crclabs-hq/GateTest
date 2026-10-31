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

import crypto from "crypto";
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

export interface ActionSpec<I = unknown, B = unknown> {
  name: string;
  role: Role;
  stepUp: boolean;
  /** The host this action concerns, or omitted when host-neutral. No action pushes code to GitHub. */
  host?: Host;
  validate(input: unknown): Validated<I>;
  /** The state the action will change, read before the effect. `empty` refuses the action (404). */
  load(sql: Sql, input: I): Promise<ReadResult<B>>;
  /** The effect as lazy queries, run in the same batch as the audit row. */
  apply(sql: Sql, input: I, before: B, actor: Actor): { queries: Query[]; after: unknown };
  describe(input: I, before: B): string;
}

export function sha256Hex(s: string): string {
  return crypto.createHash("sha256").update(s).digest("hex");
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
