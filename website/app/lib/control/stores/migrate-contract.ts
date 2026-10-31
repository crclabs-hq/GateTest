/**
 * Shim for the migration runner owned by `console/s0-core`
 * (`website/app/lib/control/migrate.ts`). SWAPPED for the real import once
 * core merges: replace `defaultEnsureMigrated` with
 * `export { ensureMigrated as defaultEnsureMigrated } from "../migrate"`.
 *
 * Until then no runtime runner exists on this branch, so the default says
 * `not_checked` and every store reports `persistence: not_checked` instead of
 * querying tables it cannot prove exist (Doctrine 1: a third state, printed).
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Sql = (strings: TemplateStringsArray, ...values: any[]) => Promise<any>;

export interface MigrateResult {
  state: "ok" | "not_checked";
  reason?: string;
  applied: string[];
}
export type EnsureMigrated = (sql: Sql) => Promise<MigrateResult>;

/** What every writer returns and every tick response carries as `persistence`. */
export type Persistence = { state: "ok" } | { state: "not_checked"; reason: string };

export const defaultEnsureMigrated: EnsureMigrated = async () => ({
  state: "not_checked",
  reason: "migration runner not wired (core not merged)",
  applied: [],
});

export interface StoreDeps {
  ensureMigrated?: EnsureMigrated;
}

/**
 * Run `fn` only after the schema is proven. Never throws: a runner that is
 * not_checked, or any failure inside `fn`, becomes a logged not_checked.
 */
export async function guarded<T>(
  sql: Sql | null | undefined,
  deps: StoreDeps | undefined,
  label: string,
  fn: () => Promise<T>,
): Promise<{ persistence: Persistence; value?: T }> {
  try {
    if (typeof sql !== "function") return { persistence: { state: "not_checked", reason: "database not configured" } };
    const m = await (deps?.ensureMigrated ?? defaultEnsureMigrated)(sql);
    if (m.state !== "ok") return { persistence: { state: "not_checked", reason: m.reason || "migrations not applied" } };
    const value = await fn();
    return { persistence: { state: "ok" }, value };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error(`[control/stores] ${label} failed:`, reason);
    return { persistence: { state: "not_checked", reason: `${label} failed` } };
  }
}
