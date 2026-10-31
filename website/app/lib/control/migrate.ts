/**
 * Numbered SQL migrations (the ADR-003 subset, ADR-008 section 2.1).
 *
 * website/migrations/NNNN_name.sql run in order, once each, recorded in
 * control_migrations (name, sha256). A file whose sha256 changed after it was
 * applied is REFUSED, and nothing later runs: a migration is edited by adding
 * a new file, never by rewriting history.
 *
 * Neon's HTTP driver has no sessions, so a session-level pg_advisory_lock
 * would lock nothing. Each file instead runs as ONE non-interactive
 * transaction that starts with pg_advisory_xact_lock: concurrent runners
 * queue behind it, and a failed file leaves no half-applied DDL. Files are
 * still written idempotent (IF NOT EXISTS, CREATE OR REPLACE) because two
 * runners can both pass the ledger check before the first commits.
 *
 * File format: statements are separated by a line holding only "--;;" so a
 * dollar-quoted function body stays in one piece.
 */

import fs from "fs";
import path from "path";
import { errMessage, sha256Hex, type Query, type Sql } from "./contracts";

export interface MigrateResult {
  state: "ok" | "not_checked";
  reason?: string;
  applied: string[];
}

const LOCK_KEY = 80_008_001; // ADR-008, migrations
const FILE = /^\d{4}_[a-z0-9_]+\.sql$/;
const SEPARATOR = /^--;;[ \t]*$/m;

export function defaultDir(): string {
  return path.join(process.cwd(), "migrations");
}

/** The statements of one migration file, in order, without the separators. */
export function statementsOf(content: string): string[] {
  return content.split(SEPARATOR).map((s) => s.trim()).filter((s) => s.length > 0);
}

const stop = (reason: string, applied: string[]): MigrateResult => ({ state: "not_checked", reason, applied });

async function ensureLedger(sql: Sql): Promise<void> {
  await sql.transaction([
    sql`SELECT pg_advisory_xact_lock(${LOCK_KEY})`,
    sql`CREATE TABLE IF NOT EXISTS control_migrations (
      name       TEXT PRIMARY KEY,
      sha256     TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
  ]);
}

/** One file as one transaction: lock, its statements, then its ledger row. */
async function applyFile(sql: Sql, name: string, content: string): Promise<void> {
  const queries: Query[] = [
    sql`SELECT pg_advisory_xact_lock(${LOCK_KEY})`,
    ...statementsOf(content).map((s) => sql.query(s)),
    sql`INSERT INTO control_migrations (name, sha256) VALUES (${name}, ${sha256Hex(content)}) ON CONFLICT (name) DO NOTHING`,
  ];
  await sql.transaction(queries);
}

export async function ensureMigrated(sql: Sql, opts: { dir?: string } = {}): Promise<MigrateResult> {
  const dir = opts.dir ?? defaultDir();
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((f) => FILE.test(f)).sort();
  } catch (err) {
    return stop(`migrations directory unreadable: ${errMessage(err)}`, []);
  }
  if (names.length === 0) return stop(`no migration files in ${dir}`, []);
  const files = names.map((name) => ({ name, content: fs.readFileSync(path.join(dir, name), "utf8") }));
  const applied: string[] = [];
  try {
    await ensureLedger(sql);
    const rows = await sql`SELECT name, sha256 FROM control_migrations`;
    const done = new Map(rows.map((r) => [String(r.name), String(r.sha256)]));
    for (const f of files) {
      const was = done.get(f.name);
      if (was !== undefined && was !== sha256Hex(f.content)) {
        return stop(`${f.name} changed after it was applied: add a new migration instead`, []);
      }
    }
    for (const f of files.filter((x) => !done.has(x.name))) {
      await applyFile(sql, f.name, f.content);
      applied.push(f.name);
    }
    return { state: "ok", applied };
  } catch (err) {
    return stop(`migration failed: ${errMessage(err)}`, applied);
  }
}
