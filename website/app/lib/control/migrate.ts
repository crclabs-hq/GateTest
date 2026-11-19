/**
 * Numbered SQL migrations (the ADR-003 subset, ADR-008 section 2.1).
 *
 * website/migrations/NNNN_name.sql run in order, once each, recorded in
 * control_migrations (name, sha256). A file whose sha256 changed after it was
 * applied is REFUSED, and nothing later runs: a migration is edited by adding
 * a new file, never by rewriting history.
 *
 * The logic is ONE plain-JavaScript core (migrate-core.js) that the deploy script
 * also runs (`scripts/db-migrate.js --console`); this file only adapts the app's
 * client to it. A request never calls the runner (ADR-015 section 8.4): requests
 * ask consoleSchemaState, which is read-only; the deploy applies.
 *
 * Neon's HTTP driver has no sessions, so a session-level pg_advisory_lock
 * would lock nothing. Each file instead runs as ONE non-interactive
 * transaction that starts with pg_advisory_xact_lock: concurrent runners
 * queue behind it, and a failed file leaves no half-applied DDL.
 *
 * File format: statements are separated by a line holding only "--;;" so a
 * dollar-quoted function body stays in one piece.
 */

import { logFailure, type Query, type Sql } from "./contracts";
import * as core from "./migrate-core";

export interface MigrateResult {
  state: "ok" | "not_checked";
  reason?: string;
  applied: string[];
}

/** The statements of one migration file, in order, without the separators. */
export const statementsOf: (content: string) => string[] = core.statementsOf;

export const defaultDir: () => string = core.defaultDir;

type Stmt = { text: string; params?: unknown[] };

/** The core's adapter over the app's client: statements with parameters go as tagged templates, the rest as query(). */
function adapterOf(sql: Sql) {
  const build = (s: Stmt): Query => {
    const params = s.params ?? [];
    return params.length === 0 ? sql.query(s.text) : sql(core.templateOf(s.text) as unknown as TemplateStringsArray, ...params);
  };
  return {
    async query(text: string, params: unknown[] = []) { return (await sql(core.templateOf(text) as unknown as TemplateStringsArray, ...params)) as unknown[]; },
    async transaction(statements: Stmt[]) { await sql.transaction(statements.map(build)); },
  };
}

/** Apply the pending files. For deploy-time tools and tests only: no request path calls it. */
export async function ensureMigrated(sql: Sql, opts: { dir?: string } = {}): Promise<MigrateResult> {
  const r = await core.apply(adapterOf(sql), opts.dir ?? defaultDir(), logFailure);
  if (r.status === "not_checked") return { state: "not_checked", reason: r.reason, applied: r.applied };
  return { state: "ok", applied: r.applied };
}

/** All the check needs of a client: the tagged call, awaited (the HTTP, Pool and test clients all have it). */
export type ReadSql = (strings: TemplateStringsArray, ...values: unknown[]) => PromiseLike<unknown>;
export type ConsoleSchemaState = { state: "ok" } | { state: "not_checked"; reason: string };

/**
 * Read-only: is the console schema this build ships already applied? No advisory lock, no
 * ledger creation, no DDL, bounded by `timeoutMs` (1 s). Answers ok, or not_checked with
 * "ledger missing", "N pending", "X changed" or "ledger unreadable". Cached per process only
 * when ok (applied migrations never un-apply); a not_checked is asked again every time.
 * Ticks, stores and the sign-in use it; none of them migrates (the deploy does).
 */
export async function consoleSchemaState(sql: ReadSql, opts: { dir?: string; timeoutMs?: number } = {}): Promise<ConsoleSchemaState> {
  return core.consoleSchemaState(sql, { ...opts, log: logFailure }) as Promise<ConsoleSchemaState>;
}

/**
 * The console section of /api/platform-status, beside `schema`: three states, never a secret,
 * a driver message or a path. `current` (every file applied), `behind` (files pending: the
 * deploy applies them before the swap, so behind on a live site is a finding), or
 * `not_checked` with a fixed-vocabulary reason. Read-only (core.plan); one read per 30 s.
 */
export type ConsoleSchemaStatus =
  | { status: "current"; applied: number; latest: string }
  | { status: "behind"; applied: number; latest: string; pending: number; firstPending: string }
  | { status: "not_checked"; reason: string };

const REASONS: Record<string, string> = {
  ledger_unreadable: "ledger unreadable",
  no_migration_files: "the console migration files are not part of this build",
  migrations_directory_unreadable: "the console migration files are not part of this build",
};
const STATUS_CACHE_MS = 30_000;
const STATUS_TIMEOUT_MS = 2500;
// The allowed read cache: a 30 s memo of a read-only answer. It holds no request, session or
// user state, only the last answer about the database, recomputed on expiry (Forbidden #2 is
// about state a request depends on; this one is only a rate limit on the status monitor's reads).
let statusMemo: { at: number; value: ConsoleSchemaStatus } | null = null; // a read memo, recomputed on expiry

export async function readConsoleSchemaStatus(
  getSql: () => Sql, opts: { dir?: string; now?: number; force?: boolean; timeoutMs?: number } = {},
): Promise<ConsoleSchemaStatus> {
  const now = opts.now ?? Date.now();
  if (!opts.force && statusMemo && now - statusMemo.at < STATUS_CACHE_MS) return statusMemo.value;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let value: ConsoleSchemaStatus;
  try {
    const timeout = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), opts.timeoutMs ?? STATUS_TIMEOUT_MS); });
    const p = await Promise.race([core.plan(adapterOf(getSql()), opts.dir ?? defaultDir(), logFailure), timeout]);
    if (p === "timeout") value = { status: "not_checked", reason: "database read timed out" };
    else if (p.status === "not_checked") {
      value = { status: "not_checked", reason: p.code === "checksum_changed" ? `${p.notChecked.length} applied file(s) changed after they were applied` : REASONS[p.code ?? ""] || "not checked" };
    } else if (p.status === "current") value = { status: "current", applied: p.applied, latest: p.latest };
    else value = { status: "behind", applied: p.applied, latest: p.latest, pending: p.pending.length, firstPending: p.pending[0] };
  } catch {
    value = { status: "not_checked", reason: "no database connection" };
  } finally {
    if (timer) clearTimeout(timer);
  }
  statusMemo = { at: now, value };
  return value;
}

/** Test seam: forget the per-process ok cache. */
export function resetConsoleSchemaCache(): void {
  core.resetCache();
  statusMemo = null;
}
