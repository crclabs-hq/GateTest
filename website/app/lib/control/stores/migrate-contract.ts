/**
 * What every console store asks before it writes: is the console ledger at this build's
 * files? The default is the real read-only check (`consoleSchemaState`, ADR-015 section 8.4):
 * ok when the deploy has applied every console migration, otherwise not_checked with the
 * reason ("ledger missing", "N pending ...", "X changed", "ledger unreadable"). A store never
 * migrates and never creates a table at request time (Doctrine 1: a third state, printed).
 */

import { consoleSchemaState } from "../migrate-core";

export type Sql = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;

export interface MigrateResult {
  state: "ok" | "not_checked";
  reason?: string;
  applied: string[];
}
export type EnsureMigrated = (sql: Sql) => Promise<MigrateResult>;

/** What every writer returns and every tick response carries as `persistence`. */
export type Persistence = { state: "ok" } | { state: "not_checked"; reason: string };

export const defaultEnsureMigrated: EnsureMigrated = async (sql) => {
  const c = await consoleSchemaState(sql);
  return c.state === "ok" ? { state: "ok", applied: [] } : { state: "not_checked", reason: c.reason, applied: [] };
};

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
