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
const { HistoryNote, analyzeFile, blankComments, notCheckedFile } = require('../core/migration-history');
const { migrationNewness } = require('../core/migration-git-proof');
// The rules that destroy data or reject rows: blocking on a NEW migration, advisory on applied history.
const HISTORY_RULES = new Set(['drop-column', 'drop-table', 'add-notnull-no-default', 'set-notnull', 'truncate']);
const RULE_DETAILS = {
  'drop-column': {
    severity: 'error',
    message: '`DROP COLUMN` — destroys data immediately and breaks any running app code still reading the column',
    suggestion: 'Multi-phase: (1) stop writing to the column, (2) ship code that stops reading it, (3) drop in a later migration.',
  },
  'drop-table': {
    severity: 'error',
    message: '`DROP TABLE` — irreversible data loss',
    suggestion: 'Rename the table first (`ALTER TABLE foo RENAME TO foo_deprecated`), let code deploy without referencing it, then drop in a later migration.',
  },
  'add-notnull-no-default': {
    severity: 'error',
    message: '`ADD COLUMN ... NOT NULL` without `DEFAULT` — rejects every existing row and fails on populated tables',
    suggestion: 'Add the column nullable first, backfill, then `ALTER COLUMN ... SET NOT NULL` in a separate migration — or give it a DEFAULT.',
  },
  'set-notnull': {
    severity: 'error',
    message: '`SET NOT NULL` — Postgres acquires an ACCESS EXCLUSIVE lock and scans the whole table',
    suggestion: 'Postgres 12+: first `ADD CONSTRAINT ... CHECK (col IS NOT NULL) NOT VALID`, then `VALIDATE CONSTRAINT`, then `SET NOT NULL` (which becomes fast).',
  },
  truncate: {
    severity: 'info',
    message: '`TRUNCATE` — wipes the entire table; make sure this is not running in production by accident',
    suggestion: 'Only use in explicit reset/seed migrations. Guard with environment checks if unsure.',
  },
};

class SqlMigrationsModule extends BaseModule {
  constructor() {
    super('sqlMigrations', 'SQL Migration Safety — drop column/table, non-concurrent indexes, NOT NULL without default, blocking constraints, rolling-deploy renames');
  }

  async run(result, config) {
    this._cfg = config; // read by `_absence` (tree coverage, src/core/tree-coverage.js)
    const projectRoot = config.projectRoot;
    // Which migrations are new and which are applied history (src/core/migration-history.js).
    this._newness = migrationNewness(this, config, projectRoot);
    this._history = new HistoryNote(this._newness);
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
      try {
        totalIssues += this._scanFile(file, projectRoot, result);
      } catch (err) {
        // One file the analysis cannot finish (a budget, a throw) is NOT CHECKED, never a crash or a silent pass.
        notCheckedFile(result, `sql:not-checked:${repoRelative(projectRoot, file)}`, repoRelative(projectRoot, file), err);
      }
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
    const scope = this._newness && this._newness.scope; // a diff run reads only what the diff touched
    return this._collectFiles(projectRoot, ['.sql'])
      .filter((full) => isUnderMigrationDir(full, dirs))
      .filter((full) => !scope || scope.has(repoRelative(projectRoot, full)));
  }

  _scanFile(file, projectRoot, result) {
    let content;
    try {
      content = fs.readFileSync(file, 'utf-8');
    } catch {
      return 0;
    }

    let issues = 0;
    const rel = repoRelative(projectRoot, file);
    // Strip -- line comments (keep lines for line numbers) and /* */ block
    // comments. Preserve line count.
    // Comments blanked (line numbers kept) for the line-oriented rules; the destructive rules below read tokens.
    const joined = this._blankComments(content);
    const lines = joined.split(/\r?\n/);
    const rebuiltTables = this._findRebuiltTables(lines);
    const { an, fallback } = analyzeFile(content);
    // The token reader gave up on this file: it is reported NOT CHECKED, and the line-anchored fallback (main's own
    // detection) still blocks what it finds, so a crafted file cannot buy a quiet pass.
    if (fallback) notCheckedFile(result, `sql:not-checked:${rel}`, rel, fallback);
    issues += this._destructiveRules(result, rel, content, an, rebuiltTables);

    let inTransaction = false;
    let transactionStart = 0;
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
    }

    return issues;
  }

  // Comments blanked, newlines kept, so line numbers hold (the line-oriented rules read this).
  _blankComments(content) {
    return blankComments(content);
  }

  // The destructive rules, read by TOKEN (src/core/migration-history.js `analyzeSql`): a keyword in a
  // comment or string is not a statement, one in a DO block or function body is. A finding on a new
  // migration (a diff, git says new, a hosted run) keeps its severity; on applied history it joins the one
  // grouped advisory note.
  _destructiveRules(result, rel, content, an, rebuiltTables) {
    const lineText = an.dropIndexes.length ? content.split(/\r?\n/) : [];
    const seen = new Set();
    let issues = 0;
    for (const ev of an.destructive) {
      const key = `${ev.rule}:${ev.line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (ev.excused) continue; // a top-level statement of this file earns the exemption (migration-history.js)
      if (ev.rule === 'drop-table') issues += this._dropTable(result, rel, ev, rebuiltTables);
      else issues += this._destructive(result, ev.rule, rel, ev.line, RULE_DETAILS[ev.rule]);
    }
    for (const di of an.dropIndexes) {
      if (di.excused || /\bCONCURRENTLY\b/i.test(lineText[di.line - 1] || '')) continue;
      issues += this._flag(result, `sql:drop-index-not-concurrent:${rel}:${di.line}`, {
        severity: 'warning',
        file: rel,
        line: di.line,
        message: '`DROP INDEX` without CONCURRENTLY — takes an ACCESS EXCLUSIVE lock',
        suggestion: 'Use `DROP INDEX CONCURRENTLY` (Postgres) so queries keep running during the drop.',
      });
    }
    return issues;
  }

  _dropTable(result, rel, ev, rebuiltTables) {
    const droppedTable = ev.name.last.toLowerCase();
    if (rebuiltTables.has(droppedTable)) {
      // SQLite's documented table-rebuild idiom (lang_altertable.html §7): CREATE __new_X, copy the data
      // in, DROP TABLE X, RENAME __new_X TO X. The data survived via the copy, so this DROP is not a loss.
      return this._flag(result, `sql:drop-table-rebuild:${rel}:${ev.line}`, {
        severity: 'info',
        file: rel,
        line: ev.line,
        message: `\`DROP TABLE ${droppedTable}\` — part of the SQLite table-rebuild idiom (CREATE __new_${droppedTable}, copy, DROP, RENAME back); not data loss since the rows were copied first`,
        suggestion: 'No action needed — this is the documented ALTER TABLE workaround, not a destructive drop.',
      });
    }
    if (/^(?:tmp_|temp_|_temp|staging_|_staging)/i.test(droppedTable)) {
      // An ephemeral/staging-named table is lower risk than a real table, but still a real DROP outside
      // any rebuild idiom, so it stays visible at a reduced severity rather than excused outright.
      return this._flag(result, `sql:drop-table-ephemeral:${rel}:${ev.line}`, {
        severity: 'warning',
        file: rel,
        line: ev.line,
        message: `\`DROP TABLE ${droppedTable}\` — name matches an ephemeral/staging convention, lower risk than dropping a real table, but confirm it is not the last copy of its data`,
        suggestion: 'If this table only ever holds transient data for this migration, no action needed. If it can hold real data, rename the convention or add a rebuild-idiom copy step.',
      });
    }
    return this._destructive(result, 'drop-table', rel, ev.line, RULE_DETAILS['drop-table']);
  }

  // A destructive finding: reported on a new migration, one grouped advisory note on applied history.
  _destructive(result, rule, rel, line, details) {
    if (HISTORY_RULES.has(rule) && !this._newness.isNew(rel)) {
      this._history.add(rule, rel);
      return 0;
    }
    if (this._newness.kind === 'unproven') this._history.enforced();
    return this._flag(result, `sql:${rule}:${rel}:${line}`, { ...details, file: rel, line });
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
