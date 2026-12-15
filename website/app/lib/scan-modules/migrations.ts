/**
 * migrations module (#20) — static detection of destructive/locking SQL migrations.
 */
import { scanLineRules, type ModuleContext, type ModuleOutput, type ModuleRunner } from "./types";

const MIGRATION_PATH_RE = /(^|\/)(migrations?|db\/migrate|drizzle|prisma\/migrations|supabase\/migrations|schemas?)(\/|$)/i;

function isMigrationFile(path: string): boolean {
  if (!/\.(sql|SQL)$/.test(path)) return false;
  return MIGRATION_PATH_RE.test(path) || /^\d{3,}[_-]/.test(path.split("/").pop() || "");
}

const RULES = [
  { re: /\bALTER\s+TABLE\s+[^\s;]+\s+DROP\s+COLUMN\s+/i, msg: "DROP COLUMN — destructive and non-reversible; ship a two-phase migration (stop writing, deploy, then drop)" },
  { re: /\bDROP\s+TABLE\s+(?!IF\s+EXISTS\s+)?[^\s;]+/i, msg: "DROP TABLE — destructive; confirm you have a tested restore path" },
  { re: /\bALTER\s+TABLE\s+[^\s;]+\s+ADD\s+COLUMN\s+[^\s;]+\s+[A-Z0-9_(),\s]+NOT\s+NULL\b(?![^;]*\bDEFAULT\b)/i, msg: "ADD COLUMN ... NOT NULL without DEFAULT — will fail on any existing row; add a DEFAULT or backfill then set NOT NULL" },
  { re: /\bCREATE\s+(?:UNIQUE\s+)?INDEX\b(?![^;]*\bCONCURRENTLY\b)/i, msg: "CREATE INDEX without CONCURRENTLY — blocks writes for the whole index build on Postgres; add CONCURRENTLY" },
  { re: /\bDELETE\s+FROM\s+[^\s;]+\s*(;|$)/i, msg: "DELETE without WHERE — wipes the entire table" },
  { re: /\bUPDATE\s+[^\s;]+\s+SET\s+[^;]+?(?<!\bWHERE\b[^;]{0,400})(;|$)/i, msg: "UPDATE without WHERE — rewrites every row in the table" },
  { re: /\bTRUNCATE\s+(?:TABLE\s+)?[^\s;]+/i, msg: "TRUNCATE in a migration — data loss on every deploy" },
  { re: /\bALTER\s+TABLE\s+[^\s;]+\s+RENAME\s+COLUMN\s+/i, msg: "RENAME COLUMN — breaks any still-running app version; use expand/contract: add new column, backfill, switch, drop" },
  { re: /\bALTER\s+TABLE\s+[^\s;]+\s+ALTER\s+COLUMN\s+[^\s;]+\s+TYPE\s+/i, msg: "ALTER COLUMN TYPE — rewrites the table on most engines; plan for a lock window or online migration" },
];

export const migrations: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const migrationFiles = ctx.fileContents.filter((f) => isMigrationFile(f.path));
  if (migrationFiles.length === 0) return { checks: 0, issues: 0, details: [], skipped: "no SQL migration files found" };

  const details: string[] = [];
  let checks = 0;
  let issues = 0;

  for (const f of migrationFiles) {
    const sql = f.content.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
    const r = scanLineRules(f, RULES, details, sql);
    checks += r.checks;
    issues += r.issues;
  }
  return { checks, issues, details };
};
