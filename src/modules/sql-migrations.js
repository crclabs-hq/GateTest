/**
 * SQL Migrations Module — schema-change safety scanner.
 *
 * The fastest way to take production down is a bad migration: a `DROP
 * COLUMN` with in-flight reads, a non-concurrent `CREATE INDEX` that
 * blocks writes for ten minutes, an `ADD COLUMN ... NOT NULL` that
 * rejects every existing row. This module walks every SQL file that
 * lives under a recognised migration directory and flags the classic
 * production-breaking patterns, zero network, zero dependencies.
 *
 * Recognised migration roots: the shared convention in
 * `src/core/migration-dirs.js` (any `migrations/` segment, Rails
 * `db/migrate`, Flyway `db/migration`, Liquibase `db/changelog`, Alembic
 * `alembic/versions`, Drizzle `drizzle/` beside its config, any dir holding
 * `atlas.sum`) — one definition with `dataIntegrity`, Doctrine §4. Before
 * 2026-09-05 this module kept a private copy that also treated ANY bare
 * `migration`/`migrate` segment as a migration tree, which is the name of a
 * framework's migration implementation far more often than of a migration.
 *
 * Rules:
 *   error:   DROP COLUMN / DROP TABLE               — data loss
 *            (DROP TABLE is excused when it is part of SQLite's documented
 *            table-rebuild idiom — CREATE __new_X, INSERT INTO __new_X
 *            SELECT ... FROM X, DROP TABLE X, ALTER TABLE __new_X RENAME TO
 *            X — since the data was copied into the replacement table
 *            first: https://www.sqlite.org/lang_altertable.html §7. A DROP
 *            TABLE on an ephemeral-looking name — tmp_*, temp_*, _temp,
 *            staging_*, _staging — outside that idiom is downgraded to a
 *            warning rather than excused outright, since it is still a
 *            real drop, just of a table that was named as disposable.)
 *   error:   ADD COLUMN ... NOT NULL  (no DEFAULT)  — rejects existing rows
 *   error:   ALTER COLUMN ... SET NOT NULL          — full-table lock
 *   error:   CREATE INDEX CONCURRENTLY inside BEGIN — Postgres refuses this
 *   warning: CREATE / DROP INDEX without CONCURRENTLY
 *   warning: ALTER TABLE ... RENAME / RENAME COLUMN — rolling-deploy breakage
 *   warning: ALTER COLUMN ... TYPE                  — possible table rewrite
 *   warning: ALTER TABLE ... ADD CONSTRAINT without NOT VALID
 *   info:    TRUNCATE                               — destructive, rarely wanted
 *
 * Postgres privileges (#17804, src/core/pg-privileges.js):
 *   warning: pg-untrusted-extension  — CREATE EXTENSION of one PostgreSQL does not
 *            mark trusted (generated list: src/core/pg-trusted-extensions.json),
 *            run by a role the repo shows is not a superuser, unless the repo
 *            installs it in template1
 *   warning: pg-open-connect         — CREATE DATABASE with no REVOKE CONNECT ... FROM PUBLIC
 *   warning: pg-rls-dump-role        — the repo enables RLS, a non-schema-only pg_dump in a
 *            shell script runs as a role KNOWN to lack BYPASSRLS, and the script ignores
 *            pg_dump's exit status (visible failure: info). pg_dump errors in that case;
 *            it never dumps zero rows
 *   info:    NOT CHECKED lines when the role cannot be resolved (never clean)
 *
 * New versus applied (src/core/migration-history.js): the destructive rules (drop-column, drop-table,
 * add-notnull-no-default, set-notnull, truncate) block on a migration added or changed in a diff. A whole-repo
 * scan cannot know which migration is new and an applied one cannot be changed, so it reports ONE grouped
 * info note (`sql:historical-destructive`) saying so, never N blockers. Quiet in both modes: a table dropped
 * and recreated as a view in the same file, `SET NOT NULL` after an UPDATE of that column, `ADD COLUMN ...
 * NOT NULL` on a table the same migration creates, a DROP INDEX recreated in the same file.
 *
 * Pattern-keyed names (`sql:drop-column:<rel>:<line>` etc.) so the
 * memory module can cluster fixes over time.
 *
 * TODO(gluecron): Rails ActiveRecord / Django / Knex / Sequelize DSL
 * migrations are a follow-up — they encode the same dangers but in a
 * higher-level API. This first cut focuses on raw SQL (Flyway, Prisma,
 * Supabase, Alembic emits, plain `.sql`).
 */

const fs = require('fs');
const { repoRelative } = require('../core/repo-path');
const BaseModule = require('./base-module');
const { findMigrationDirs, isUnderMigrationDir } = require('../core/migration-dirs');
const { CONFIG_EXT_RE } = require('../core/pg-privileges');
const { pgFindings, codeSqlOf } = require('../core/pg-checks');
const PG_ABSENCE_RULES = new Set(['pg-open-connect', 'pg-rls-dump-role', 'pg-untrusted-extension']);
const { isShellScript } = require('../core/shell-files');
const {
  historyIsAdvisory, HistoryNote, stripSqlComments, splitStatements, bareName, IDENT, createdNames,
} = require('../core/migration-history');
// The rules that destroy data or reject rows: blocking on a NEW migration, advisory on applied history.
const HISTORY_RULES = new Set(['drop-column', 'drop-table', 'add-notnull-no-default', 'set-notnull', 'truncate']);

class SqlMigrationsModule extends BaseModule {
  constructor() {
    super('sqlMigrations', 'SQL Migration Safety — drop column/table, non-concurrent indexes, NOT NULL without default, blocking constraints, rolling-deploy renames');
  }

  async run(result, config) {
    this._cfg = config; // read by `_absence` (tree coverage, src/core/tree-coverage.js)
    const projectRoot = config.projectRoot;
    // A whole-repo scan cannot know which migration is new (src/core/migration-history.js).
    this._wholeRepo = historyIsAdvisory(this, config, projectRoot);
    this._history = new HistoryNote();
    const files = this._findMigrations(projectRoot);

    if (files.length === 0) {
      result.addCheck('sql:no-files', true, {
        severity: 'info',
        message: 'No SQL migration files found — skipping the migration rules',
      });
      // SQL that lives in application code (a provisioner that runs CREATE
      // DATABASE through client.query) is still read: no migration tree is
      // not "no SQL".
      this._pgPrivileges([], projectRoot, result);
      return;
    }

    result.addCheck('sql:scanning', true, {
      severity: 'info',
      message: `Scanning ${files.length} SQL migration file(s)`,
    });

    let totalIssues = 0;
    for (const file of files) {
      totalIssues += this._scanFile(file, projectRoot, result);
    }

    totalIssues += this._history.report(result, 'sql:historical-destructive');
    totalIssues += this._pgPrivileges(files, projectRoot, result);

    result.addCheck('sql:summary', true, {
      severity: 'info',
      message: `SQL migration scan: ${files.length} file(s), ${totalIssues} issue(s)`,
    });
  }

  // Postgres privilege rules (#17804): untrusted CREATE EXTENSION, CREATE
  // DATABASE without REVOKE CONNECT, row-level security with a pg_dump role that
  // lacks BYPASSRLS (SQL in application code is read through sql-in-code.js). Logic lives in src/core/pg-privileges.js; this only gathers the
  // files (one shared walk) and reports.
  _pgPrivileges(migrations, projectRoot, result) {
    const files = { migrations, allSql: [], configs: [], scripts: [], units: [], source: [] };
    for (const f of this._collectFiles(projectRoot, ['*'])) {
      const rel = repoRelative(projectRoot, f);
      if (this._isTestPath(rel)) continue;
      if (/\.sql$/i.test(f)) files.allSql.push(f);
      else if (/\.(?:[cm]?[jt]s|tsx)$/i.test(f)) files.source.push(f);
      if (/\.service$/i.test(f)) files.units.push(f);
      else if (isShellScript(f, rel)) files.scripts.push(f);
      if (CONFIG_EXT_RE.test(rel)) files.configs.push(f);
    }
    let n = 0;
    const codeSql = codeSqlOf(projectRoot, files.source, (t) => this._maskedLines(t));
    for (const f of pgFindings(projectRoot, files, codeSql)) {
      const unchecked = f.id.endsWith('-unchecked');
      const details = { severity: f.severity, file: f.file, line: f.line, message: f.message, suggestion: f.suggestion };
      const name = `sql:${f.id}:${f.file}:${f.line}`;
      // These three conclude a privilege/REVOKE/role is ABSENT from the repository: on a partial tree
      // (src/core/tree-coverage.js) the statement that grants it may be in an unread file.
      if (PG_ABSENCE_RULES.has(f.id)) { if (this._absence(result, this._cfg, name, details, 'pg-privileges')) n += 1; continue; }
      result.addCheck(name, false, details);
      if (!unchecked) n += 1;
    }
    return n;
  }

  _findMigrations(projectRoot) {
    // Shared walk replaced a private readdir sweep so --diff scans shrink the file set (KI #104).
    // The directory set comes from the shared convention; the file set from
    // the shared walk, so `--diff` still narrows it.
    const dirs = findMigrationDirs(projectRoot);
    if (dirs.length === 0) return [];
    return this._collectFiles(projectRoot, ['.sql'])
      .filter((full) => isUnderMigrationDir(full, dirs));
  }

  _scanFile(file, projectRoot, result) {
    let content;
    try {
      content = fs.readFileSync(file, 'utf-8');
    } catch {
      return 0;
    }

    const rel = repoRelative(projectRoot, file);
    // Strip -- line comments (keep lines for line numbers) and /* */ block
    // comments. Preserve line count.
    const joined = stripSqlComments(content);
    const lines = joined.split(/\r?\n/);
    const ctx = this._fileContext(joined);

    let issues = 0;
    let inTransaction = false;
    let transactionStart = 0;
    const rebuiltTables = this._findRebuiltTables(lines);

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const t = line.trim();
      if (!t) continue;
      const upper = t.toUpperCase();

      // Track explicit BEGIN / START TRANSACTION blocks to catch
      // CONCURRENTLY-inside-transaction which Postgres rejects.
      if (/^\s*(BEGIN|START\s+TRANSACTION)\b/i.test(t)) {
        inTransaction = true;
        transactionStart = i + 1;
        continue;
      }
      if (/^\s*(COMMIT|ROLLBACK|END)\b/i.test(t)) {
        inTransaction = false;
        continue;
      }

      // 1. DROP COLUMN
      if (/\bALTER\s+TABLE\b.*\bDROP\s+COLUMN\b/i.test(upper) || /\bDROP\s+COLUMN\b/i.test(upper)) {
        issues += this._destructive(result, 'drop-column', rel, i + 1, {
          severity: 'error',
          file: rel,
          line: i + 1,
          message: '`DROP COLUMN` — destroys data immediately and breaks any running app code still reading the column',
          suggestion: 'Multi-phase: (1) stop writing to the column, (2) ship code that stops reading it, (3) drop in a later migration.',
        });
      }

      // 2. DROP TABLE
      const dropTableMatch = new RegExp(`^\\s*DROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(${IDENT})`, 'i').exec(t);
      if (dropTableMatch) {
        const droppedTable = dropTableMatch[1].split('.').pop().replace(/^[`"[]|[`"\]]$/g, '');
        if (ctx.views.has(droppedTable.toLowerCase())) {
          // Dropped and recreated as a view / materialized view in this file: derived data, rebuilt
          // from its source, not lost (umami db/clickhouse/migrations/04_add_tag.sql). Quiet.
        } else if (rebuiltTables.has(droppedTable.toLowerCase())) {
          // SQLite's documented table-rebuild idiom (lang_altertable.html §7):
          // CREATE __new_X, copy the data in, DROP TABLE X, RENAME __new_X TO
          // X. The data survived via the copy, so this DROP is not a loss.
          issues += this._flag(result, `sql:drop-table-rebuild:${rel}:${i + 1}`, {
            severity: 'info',
            file: rel,
            line: i + 1,
            message: `\`DROP TABLE ${droppedTable}\` — part of the SQLite table-rebuild idiom (CREATE __new_${droppedTable}, copy, DROP, RENAME back); not data loss since the rows were copied first`,
            suggestion: 'No action needed — this is the documented ALTER TABLE workaround, not a destructive drop.',
          });
        } else if (/^(?:tmp_|temp_|_temp|staging_|_staging)/i.test(droppedTable)) {
          // An ephemeral/staging-named table is lower risk than a real
          // table, but it is still a real DROP outside of any rebuild
          // idiom, so keep it visible at a reduced severity rather than
          // excusing it outright.
          issues += this._flag(result, `sql:drop-table-ephemeral:${rel}:${i + 1}`, {
            severity: 'warning',
            file: rel,
            line: i + 1,
            message: `\`DROP TABLE ${droppedTable}\` — name matches an ephemeral/staging convention, lower risk than dropping a real table, but confirm it is not the last copy of its data`,
            suggestion: 'If this table only ever holds transient data for this migration, no action needed. If it can hold real data, rename the convention or add a rebuild-idiom copy step.',
          });
        } else {
          issues += this._destructive(result, 'drop-table', rel, i + 1, {
            severity: 'error',
            file: rel,
            line: i + 1,
            message: '`DROP TABLE` — irreversible data loss',
            suggestion: 'Rename the table first (`ALTER TABLE foo RENAME TO foo_deprecated`), let code deploy without referencing it, then drop in a later migration.',
          });
        }
      }

      // 3. ADD COLUMN ... NOT NULL without DEFAULT
      const addCol = upper.match(/ADD\s+COLUMN\s+\S+\s+([^,;]+)/);
      if (addCol) {
        const defn = addCol[1];
        // serial types and identity columns carry their own default (a sequence
        // backfills every existing row), so NOT NULL there is safe.
        const implicitDefault = /\b(?:SMALL|BIG)?SERIAL(?:[248])?\b/.test(defn) || /\bGENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\s+AS\s+IDENTITY\b/.test(defn);
        // A table created in this same migration has no rows to reject.
        const onNewTable = ctx.tables.has(this._alterTable(ctx, i + 1));
        if (/\bNOT\s+NULL\b/.test(defn) && !/\bDEFAULT\b/.test(defn) && !implicitDefault && !onNewTable) {
          issues += this._destructive(result, 'add-notnull-no-default', rel, i + 1, {
            severity: 'error',
            file: rel,
            line: i + 1,
            message: '`ADD COLUMN ... NOT NULL` without `DEFAULT` — rejects every existing row and fails on populated tables',
            suggestion: 'Add the column nullable first, backfill, then `ALTER COLUMN ... SET NOT NULL` in a separate migration — or give it a DEFAULT.',
          });
        }
      }

      // 4. ALTER COLUMN ... SET NOT NULL (full-table exclusive lock on Postgres)
      const setNotNull = new RegExp(`ALTER\\s+COLUMN\\s+(${IDENT})\\s+SET\\s+NOT\\s+NULL`, 'i').exec(t);
      if (setNotNull && !this._backfilled(ctx, i + 1, setNotNull[1])) {
        issues += this._destructive(result, 'set-notnull', rel, i + 1, {
          severity: 'error',
          file: rel,
          line: i + 1,
          message: '`SET NOT NULL` — Postgres acquires an ACCESS EXCLUSIVE lock and scans the whole table',
          suggestion: 'Postgres 12+: first `ADD CONSTRAINT ... CHECK (col IS NOT NULL) NOT VALID`, then `VALIDATE CONSTRAINT`, then `SET NOT NULL` (which becomes fast).',
        });
      }

      // 5. CREATE INDEX CONCURRENTLY inside a transaction
      if (inTransaction && /CREATE\s+(UNIQUE\s+)?INDEX\s+CONCURRENTLY/i.test(upper)) {
        issues += this._flag(result, `sql:concurrent-in-tx:${rel}:${i + 1}`, {
          severity: 'error',
          file: rel,
          line: i + 1,
          message: `\`CREATE INDEX CONCURRENTLY\` inside a transaction (opened at line ${transactionStart}) — Postgres will refuse to run this`,
          suggestion: 'Run CONCURRENTLY statements outside any BEGIN/COMMIT. In Rails use `disable_ddl_transaction!`.',
        });
      }

      // 6. CREATE INDEX without CONCURRENTLY (writes blocked while building)
      if (/^\s*CREATE\s+(UNIQUE\s+)?INDEX\b/i.test(t) && !/CONCURRENTLY/i.test(upper)) {
        // Skip CREATE INDEX IF NOT EXISTS if a fresh table — heuristic:
        // if the file also CREATEs the same table fresh, the lock doesn't
        // matter. We stay conservative and still warn; the suggestion
        // covers the fresh-table case.
        issues += this._flag(result, `sql:index-not-concurrent:${rel}:${i + 1}`, {
          severity: 'warning',
          file: rel,
          line: i + 1,
          message: '`CREATE INDEX` without CONCURRENTLY — blocks writes to the table while the index builds',
          suggestion: 'Use `CREATE INDEX CONCURRENTLY` (Postgres). OK to omit only when the table was created in the same migration.',
        });
      }

      // 7. DROP INDEX without CONCURRENTLY
      const dropIndex = new RegExp(`^\\s*DROP\\s+INDEX\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+EXISTS\\s+)?(${IDENT})`, 'i').exec(t);
      if (dropIndex && !/CONCURRENTLY/i.test(upper) && !ctx.indexes.has(bareName(dropIndex[1]))) {
        issues += this._flag(result, `sql:drop-index-not-concurrent:${rel}:${i + 1}`, {
          severity: 'warning',
          file: rel,
          line: i + 1,
          message: '`DROP INDEX` without CONCURRENTLY — takes an ACCESS EXCLUSIVE lock',
          suggestion: 'Use `DROP INDEX CONCURRENTLY` (Postgres) so queries keep running during the drop.',
        });
      }

      // 8. ALTER TABLE ... RENAME / RENAME COLUMN
      if (/ALTER\s+TABLE\b.*\bRENAME\b/i.test(upper)) {
        issues += this._flag(result, `sql:rename:${rel}:${i + 1}`, {
          severity: 'warning',
          file: rel,
          line: i + 1,
          message: '`RENAME` during a rolling deploy — old app pods still referencing the old name will error',
          suggestion: 'Add the new column/table, dual-write, cut over reads, drop the old — spread across multiple deploys.',
        });
      }

      // 9. ALTER COLUMN ... TYPE (non-trivial type changes rewrite the table)
      if (/ALTER\s+COLUMN\s+\S+\s+(TYPE|SET\s+DATA\s+TYPE)\b/i.test(upper)) {
        issues += this._flag(result, `sql:alter-type:${rel}:${i + 1}`, {
          severity: 'warning',
          file: rel,
          line: i + 1,
          message: '`ALTER COLUMN ... TYPE` — on most type changes Postgres rewrites the whole table under an ACCESS EXCLUSIVE lock',
          suggestion: 'Add a new column with the target type, backfill in batches, swap reads/writes, drop the old column.',
        });
      }

      // 10. ALTER TABLE ... ADD CONSTRAINT without NOT VALID
      if (/ALTER\s+TABLE\b[^;]*\bADD\s+CONSTRAINT\b/i.test(upper) && !/NOT\s+VALID/i.test(upper)) {
        // Only CHECK and FOREIGN KEY constraints benefit from NOT VALID; UNIQUE
        // must build an index, which is the same problem under a different
        // name. Flag any ADD CONSTRAINT without NOT VALID as a warning.
        if (/\b(CHECK|FOREIGN\s+KEY|UNIQUE)\b/i.test(upper)) {
          issues += this._flag(result, `sql:add-constraint-validates:${rel}:${i + 1}`, {
            severity: 'warning',
            file: rel,
            line: i + 1,
            message: '`ADD CONSTRAINT` without `NOT VALID` — blocks the table while validating every existing row',
            suggestion: 'Add with `NOT VALID`, then `ALTER TABLE ... VALIDATE CONSTRAINT` in a separate migration.',
          });
        }
      }

      // 11. TRUNCATE
      if (/^\s*TRUNCATE\b/i.test(t)) {
        issues += this._destructive(result, 'truncate', rel, i + 1, {
          severity: 'info',
          file: rel,
          line: i + 1,
          message: '`TRUNCATE` — wipes the entire table; make sure this is not running in production by accident',
          suggestion: 'Only use in explicit reset/seed migrations. Guard with environment checks if unsure.',
        });
      }
    }

    return issues;
  }

  // Statement-level facts about one file, read once: which tables, views and indexes it creates,
  // and which columns an UPDATE backfills (Doctrine 5: by statement and token, not by substring).
  _fileContext(code) {
    const statements = splitStatements(code);
    const updates = [];
    const upd = new RegExp(`^\\s*UPDATE\\s+(?:ONLY\\s+)?(${IDENT})\\s+SET\\s+([\\s\\S]*?)(?:\\bWHERE\\b|\\bFROM\\b|$)`, 'i');
    for (const st of statements) {
      const m = upd.exec(st.text);
      if (!m) continue;
      const cols = new Set();
      const colRe = new RegExp(`(?:^|,)\\s*(${IDENT})\\s*=`, 'g');
      let c;
      while ((c = colRe.exec(m[2].replace(/\([^()]*\)/g, '()'))) !== null) cols.add(bareName(c[1]));
      updates.push({ table: bareName(m[1]), cols, endLine: st.endLine });
    }
    return {
      statements,
      updates,
      tables: createdNames(code, 'TABLE'),
      views: createdNames(code, '(?:MATERIALIZED\\s+)?VIEW'),
      indexes: createdNames(code, 'INDEX'),
    };
  }

  // The table of the ALTER TABLE statement that holds this line ('' when none).
  _alterTable(ctx, line) {
    const st = ctx.statements.find((x) => x.startLine <= line && line <= x.endLine);
    const m = st && new RegExp(`\\bALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(${IDENT})`, 'i').exec(st.text);
    return m ? bareName(m[1]) : '';
  }

  // `SET NOT NULL` after an UPDATE of the same column earlier in the file: the rows were backfilled.
  _backfilled(ctx, line, column) {
    const table = this._alterTable(ctx, line);
    const col = bareName(column);
    return ctx.updates.some((u) => u.endLine < line && u.cols.has(col) && (!table || u.table === table));
  }

  // The rules that destroy data or reject rows: a finding on a new migration (a diff), one grouped
  // advisory note per scan on applied history (a whole-repo scan; src/core/migration-history.js).
  _destructive(result, rule, rel, line, details) {
    if (this._wholeRepo && HISTORY_RULES.has(rule)) {
      this._history.add(rule, rel);
      return 0;
    }
    return this._flag(result, `sql:${rule}:${rel}:${line}`, details);
  }

  // SQLite's documented table-rebuild idiom (lang_altertable.html §7): a
  // migration that can't be done with a plain ALTER TABLE creates a
  // `__new_<table>` (or `new_<table>`) shadow with the new schema, copies
  // the data in, drops the old table, then renames the shadow back to the
  // original name. Returns the set of (lowercased) real table names that
  // this file rebuilds that way, so DROP TABLE on one of them isn't a data
  // loss — the rows were copied into the replacement first.
  _findRebuiltTables(lines) {
    const text = lines.join('\n');
    const rebuilt = new Set();

    // The idiom by what it DOES, not what the shadow is called (#17805: Tallrig
    // 0247 names it `dns_audit_log_new`): table A is renamed to B, the file
    // copied ALL of B's rows into A (`INSERT ... INTO A ... FROM B`, no WHERE,
    // LIMIT, JOIN, DISTINCT or GROUP BY), so a DROP of B lost nothing. The copy is the evidence; a rename with no copy is not it.
    let m;
    const anyRenameRe = /ALTER\s+TABLE\s+(?:`|"|\[)?([A-Za-z_][\w]*)(?:`|"|\])?\s+RENAME\s+TO\s+(?:`|"|\[)?([A-Za-z_][\w]*)/gi;
    while ((m = anyRenameRe.exec(text)) !== null) {
      const from = m[1];
      const to = m[2];
      if (from.toLowerCase() === to.toLowerCase()) continue;
      const copyRe = new RegExp(`INSERT\\s+(?:OR\\s+\\w+\\s+)?INTO\\s+(?:\`|"|\\[)?${from}(?:\`|"|\\])?([^;]*?)\\bFROM\\s+(?:\`|"|\\[)?${to}(?:\`|"|\\])?(?![\\w])([^;]*)`, 'i');
      // An unconditional copy only: a WHERE / LIMIT / JOIN / GROUP BY after the FROM, or a DISTINCT, drops rows, so
      // the later DROP does lose data. (A WHERE inside a select-list subquery,
      // before the FROM, is not a filter on the copy.)
      const cm = copyRe.exec(text);
      if (cm && !/\b(?:WHERE|LIMIT|JOIN|GROUP\s+BY|HAVING|UNION|EXCEPT|INTERSECT)\b/i.test(cm[2]) && !/\bDISTINCT\b/i.test(cm[1])) rebuilt.add(to.toLowerCase());
    }

    const createRe = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:`|"|\[)?(?:__new_|new_)([A-Za-z_][\w]*)/gi;
    const created = new Set();
    while ((m = createRe.exec(text)) !== null) {
      created.add(m[1].toLowerCase());
    }
    if (created.size === 0) return rebuilt;

    const renameRe = /ALTER\s+TABLE\s+(?:`|"|\[)?(?:__new_|new_)([A-Za-z_][\w]*)(?:`|"|\])?\s+RENAME\s+TO\s+(?:`|"|\[)?([A-Za-z_][\w]*)/gi;
    while ((m = renameRe.exec(text)) !== null) {
      const suffix = m[1].toLowerCase();
      const target = m[2].toLowerCase();
      if (suffix === target && created.has(suffix)) {
        rebuilt.add(target);
      }
    }
    return rebuilt;
  }

  _flag(result, name, details) {
    result.addCheck(name, false, details);
    return 1;
  }
}

module.exports = SqlMigrationsModule;
