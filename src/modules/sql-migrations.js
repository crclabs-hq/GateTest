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
 * New versus applied (src/core/migration-history.js): migration safety rules (destructive DDL, lock-acquiring
 * `SET NOT NULL`, non-concurrent indexes, renames, type changes, validating constraints) fire at full severity on
 * migrations added or changed in a diff (`changedFiles` / `addedFiles` / `--diff` / `--since`). On a whole-repo git
 * scan with a proven base, already-applied history produces zero errors/warnings and collapses into ONE grouped
 * info note (`sql:historical-destructive`), never N blockers. Quiet in both modes: a table dropped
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
const { findMigrationDirs, isUnderMigrationDir, listMigrationFiles } = require('../core/migration-dirs');
const { CONFIG_EXT_RE } = require('../core/pg-privileges');
const { pgFindings, codeSqlOf } = require('../core/pg-checks');
const PG_ABSENCE_RULES = new Set(['pg-open-connect', 'pg-rls-dump-role', 'pg-untrusted-extension']);
const { isShellScript } = require('../core/shell-files');
const { HistoryNote, analyzeFile, notCheckedFile } = require('../core/migration-history');
const { migrationNewness } = require('../core/migration-git-proof');
const { parseSqlDdlAst } = require('../core/ast-sql-ddl');
// Rollback / down migration files (golang-migrate, Diesel, sqlx, Flyway Undo U*__, manual rollback scripts)
// and inline down sections (goose, sql-migrate, dbmate, tern) are only executed on explicit rollback, not deploy.
const ROLLBACK_FILE_RE = /(?:^|\/)(?:down|rollback|revert|undo)\.sql$|(?:^|\/)rollback[._-][^/]*\.sql$|[._-](?:down|rollback)\.sql$|(?:^|\/)(?:down|rollback|rollbacks)\//i;
const FLYWAY_UNDO_RE = /(?:^|\/)U\d[\w.]*__[^/]*\.sql$/;
const DOWN_SECTION_START_RE = /^[ \t]*--[ \t]*(?:\+(?:goose|migrate)[ \t]+down\b|migrate:down\b|@down\b|down[ \t]+migration\b|sql-migrate[ \t]+down\b|\d+[ \t]+down\b)/im;
const UP_SECTION_START_RE = /^[ \t]*--[ \t]*(?:\+(?:goose|migrate)[ \t]+up\b|migrate:up\b|@up\b|up[ \t]+migration\b|sql-migrate[ \t]+up\b|\d+[ \t]+up\b)/im;

function isRollbackMigrationPath(rel) {
  const norm = String(rel || '').replace(/\\/g, '/');
  return ROLLBACK_FILE_RE.test(norm) || FLYWAY_UNDO_RE.test(norm);
}

/** Blank lines inside inline rollback sections (`-- +goose Down`, `-- migrate:down`, etc.) while preserving 1-based line numbers. */
function stripDownSections(content) {
  if (!DOWN_SECTION_START_RE.test(content)) return content;
  let inDown = false;
  return content.split(/\r?\n/).map((line) => {
    if (DOWN_SECTION_START_RE.test(line)) { inDown = true; return ''; }
    if (UP_SECTION_START_RE.test(line)) { inDown = false; return line; }
    return inDown ? '' : line;
  }).join('\n');
}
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

function explicitDiffScope(config, projectRoot) {
  if (!config || typeof config !== 'object') return null;
  const lists = [config.addedFiles, config.changedFiles].filter((v) => Array.isArray(v) || v instanceof Set);
  if (lists.length === 0) return null;
  const toRel = (f) => (/^(?:[A-Za-z]:)?[\\/]/.test(f)
    ? repoRelative(projectRoot, f)
    : String(f).replace(/\\/g, '/').replace(/^\.\//, ''));
  const scope = new Set();
  for (const list of lists) {
    for (const f of list) if (f) scope.add(toRel(f));
  }
  return scope;
}

class SqlMigrationsModule extends BaseModule {
  constructor() {
    super('sqlMigrations', 'SQL Migration Safety — drop column/table, non-concurrent indexes, NOT NULL without default, blocking constraints, rolling-deploy renames');
  }

  _resolveNewness(config, projectRoot) {
    const explicit = explicitDiffScope(config, projectRoot);
    if (explicit) {
      return { kind: 'diff', isNew: (r) => explicit.has(r), scope: explicit, reason: 'explicit diff file list', proven: true };
    }
    let effectiveConfig = config;
    if (config && config.since && !(config._runnerOptions && config._runnerOptions.incrementalSince)) {
      effectiveConfig = { ...config, _runnerOptions: { ...(config._runnerOptions || {}), incrementalSince: config.since } };
    }
    const newness = migrationNewness(this, effectiveConfig, projectRoot);
    if (
      newness.kind !== 'diff' &&
      config &&
      config._runnerOptions &&
      config._runnerOptions.diffOnly === true &&
      Array.isArray(config._runnerOptions.changedFiles)
    ) {
      const roScope = explicitDiffScope({ changedFiles: config._runnerOptions.changedFiles }, projectRoot);
      if (roScope) return { kind: 'diff', isNew: (r) => roScope.has(r), scope: roScope, reason: 'runner diff file list', proven: true };
    }
    return newness;
  }

  async run(result, config) {
    this._cfg = config; // read by `_absence` (tree coverage, src/core/tree-coverage.js)
    const projectRoot = config.projectRoot;
    // Which migrations are new and which are applied history (src/core/migration-history.js).
    this._newness = this._resolveNewness(config, projectRoot);
    this._history = new HistoryNote(this._newness);
    const { files, historicalSkipped } = this._findMigrations(projectRoot);

    if (files.length === 0) {
      result.addCheck('sql:no-files', true, {
        severity: 'info',
        historicalSkipped,
        message: historicalSkipped > 0
          ? `No changed SQL migration files in diff scope (${historicalSkipped} historical migration(s) skipped)`
          : 'No SQL migration files found — skipping the migration rules',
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
    let historicalInGit = 0;
    for (const file of files) {
      const rel = repoRelative(projectRoot, file);
      if (!this._newness.isNew(rel)) historicalInGit += 1;
      try {
        totalIssues += this._scanFile(file, projectRoot, result);
      } catch (err) {
        // One file the analysis cannot finish (a budget, a throw) is NOT CHECKED, never a crash or a silent pass.
        notCheckedFile(result, `sql:not-checked:${rel}`, rel, err);
      }
    }

    totalIssues += this._history.report(result, 'sql:historical-destructive');
    totalIssues += this._pgPrivileges(files, projectRoot, result);

    const skippedHistory = historicalSkipped + historicalInGit;
    const skipSuffix = skippedHistory > 0 ? `, ${skippedHistory} historical migration(s) skipped` : '';
    result.addCheck('sql:summary', true, {
      severity: 'info',
      historicalSkipped: skippedHistory,
      message: `SQL migration scan: ${files.length} file(s), ${totalIssues} issue(s)${skipSuffix}`,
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
    if (dirs.length === 0) return { files: [], historicalSkipped: 0 };
    const scope = this._newness && this._newness.scope; // a diff run reads only what the diff touched
    const forward = this._collectFiles(projectRoot, ['.sql'])
      .filter((full) => isUnderMigrationDir(full, dirs))
      .filter((full) => !isRollbackMigrationPath(repoRelative(projectRoot, full)));
    if (!scope) return { files: forward, historicalSkipped: 0 };
    const files = forward.filter((full) => scope.has(repoRelative(projectRoot, full)));
    let historicalSkipped = 0;
    for (const d of dirs) {
      for (const full of listMigrationFiles(d.abs)) {
        if (!/\.sql$/i.test(full)) continue;
        const rel = repoRelative(projectRoot, full);
        if (isRollbackMigrationPath(rel) || scope.has(rel)) continue;
        historicalSkipped += 1;
      }
    }
    return { files, historicalSkipped };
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
    const forwardContent = stripDownSections(content);
    const ddlAst = parseSqlDdlAst(forwardContent);
    const { an, fallback } = analyzeFile(forwardContent);
    // The token reader gave up on this file: it is reported NOT CHECKED, and the line-anchored fallback (main's own
    // detection) still blocks what it finds, so a crafted file cannot buy a quiet pass.
    if (fallback) notCheckedFile(result, `sql:not-checked:${rel}`, rel, fallback);
    issues += this._destructiveRules(result, rel, forwardContent, an, ddlAst.rebuiltTables, an.tempTables || new Map());

    for (const node of ddlAst.nodes) {
      if (node.type === 'CreateIndex') {
        if (node.concurrently && node.inTransaction) {
          issues += this._recordFinding(result, `sql:concurrent-in-tx:${rel}:${node.line}`, rel, node.line, {
            severity: 'error',
            message: `\`CREATE INDEX CONCURRENTLY\` inside a transaction (opened at line ${node.transactionStartLine}) — Postgres will refuse to run this`,
            suggestion: 'Run CONCURRENTLY statements outside any BEGIN/COMMIT. In Rails use `disable_ddl_transaction!`.',
          });
        } else if (!node.concurrently) {
          issues += this._recordFinding(result, `sql:index-not-concurrent:${rel}:${node.line}`, rel, node.line, {
            severity: 'warning',
            message: '`CREATE INDEX` without CONCURRENTLY — blocks writes to the table while the index builds',
            suggestion: 'Use `CREATE INDEX CONCURRENTLY` (Postgres). OK to omit only when the table was created in the same migration.',
          });
        }
      } else if (node.type === 'AlterRename') {
        issues += this._recordFinding(result, `sql:rename:${rel}:${node.line}`, rel, node.line, {
          severity: 'warning',
          message: '`RENAME` during a rolling deploy — old app pods still referencing the old name will error',
          suggestion: 'Add the new column/table, dual-write, cut over reads, drop the old — spread across multiple deploys.',
        });
      } else if (node.type === 'AlterColumnType') {
        issues += this._recordFinding(result, `sql:alter-type:${rel}:${node.line}`, rel, node.line, {
          severity: 'warning',
          message: '`ALTER COLUMN ... TYPE` — on most type changes Postgres rewrites the whole table under an ACCESS EXCLUSIVE lock',
          suggestion: 'Add a new column with the target type, backfill in batches, swap reads/writes, drop the old column.',
        });
      } else if (node.type === 'AddConstraint' && node.validatesExistingRows) {
        issues += this._recordFinding(result, `sql:add-constraint-validates:${rel}:${node.line}`, rel, node.line, {
          severity: 'warning',
          message: '`ADD CONSTRAINT` without `NOT VALID` — blocks the table while validating every existing row',
          suggestion: 'Add with `NOT VALID`, then `ALTER TABLE ... VALIDATE CONSTRAINT` in a separate migration.',
        });
      }
    }

    return issues;
  }

  // The destructive rules, read by TOKEN (src/core/migration-history.js `analyzeSql`): a keyword in a
  // comment or string is not a statement, one in a DO block or function body is. A finding on a new
  // migration (a diff, git says new, a hosted run) keeps its severity; on applied history it joins the one
  // grouped advisory note.
  _destructiveRules(result, rel, content, an, rebuiltTables, tempTables = new Map()) {
    const lineText = an.dropIndexes.length ? content.split(/\r?\n/) : [];
    const seen = new Set();
    let issues = 0;
    for (const ev of an.destructive) {
      const key = `${ev.rule}:${ev.line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (ev.excused) continue; // a top-level statement of this file earns the exemption (migration-history.js)
      if (ev.rule === 'drop-table') issues += this._dropTable(result, rel, ev, rebuiltTables, tempTables);
      else issues += this._destructive(result, ev.rule, rel, ev.line, RULE_DETAILS[ev.rule]);
    }
    for (const di of an.dropIndexes) {
      if (di.excused || /\bCONCURRENTLY\b/i.test(lineText[di.line - 1] || '')) continue;
      issues += this._recordFinding(result, `sql:drop-index-not-concurrent:${rel}:${di.line}`, rel, di.line, {
        severity: 'warning',
        message: '`DROP INDEX` without CONCURRENTLY — takes an ACCESS EXCLUSIVE lock',
        suggestion: 'Use `DROP INDEX CONCURRENTLY` (Postgres) so queries keep running during the drop.',
      });
    }
    return issues;
  }

  _dropTable(result, rel, ev, rebuiltTables, tempTables = new Map()) {
    const droppedTable = ev.name.last.toLowerCase();
    if (rebuiltTables.has(droppedTable)) {
      // SQLite's documented table-rebuild idiom (lang_altertable.html §7): CREATE __new_X, copy the data
      // in, DROP TABLE X, RENAME __new_X TO X. The data survived via the copy, so this DROP is not a loss.
      return this._recordFinding(result, `sql:drop-table-rebuild:${rel}:${ev.line}`, rel, ev.line, {
        severity: 'info',
        message: `\`DROP TABLE ${droppedTable}\` — part of the SQLite table-rebuild idiom (CREATE __new_${droppedTable}, copy, DROP, RENAME back); not data loss since the rows were copied first`,
        suggestion: 'No action needed — this is the documented ALTER TABLE workaround, not a destructive drop.',
      });
    }
    const dropSchema = ev.name.parts && ev.name.parts.length > 1 ? ev.name.parts[0].toLowerCase() : '';
    const tempSchemaOk = !dropSchema || dropSchema === 'pg_temp' || dropSchema === 'temp';
    if (tempSchemaOk && tempTables.has(droppedTable) && (tempTables.get(droppedTable) < ev.line || ev.ifExists)) {
      return this._recordFinding(result, `sql:drop-table-ephemeral:${rel}:${ev.line}`, rel, ev.line, {
        severity: 'info',
        message: `\`DROP TABLE ${droppedTable}\` — drops a TEMPORARY table defined in this same migration; no persistent data loss`,
        suggestion: 'No action needed — session-scoped temp tables defined in the same migration are safe to clean up or reset.',
      });
    }
    if (/^(?:tmp_|temp_|_temp|staging_|_staging)|(?:_tmp|_temp|_staging)$/i.test(droppedTable)) {
      // An ephemeral/staging-named table is lower risk than a real table, but still a real DROP outside
      // any rebuild idiom, so it stays visible at a reduced severity rather than excused outright.
      return this._recordFinding(result, `sql:drop-table-ephemeral:${rel}:${ev.line}`, rel, ev.line, {
        severity: 'warning',
        message: `\`DROP TABLE ${droppedTable}\` — name matches an ephemeral/staging convention, lower risk than dropping a real table, but confirm it is not the last copy of its data`,
        suggestion: 'If this table only ever holds transient data for this migration, no action needed. If it can hold real data, rename the convention or add a rebuild-idiom copy step.',
      });
    }
    return this._destructive(result, 'drop-table', rel, ev.line, RULE_DETAILS['drop-table']);
  }

  // A destructive finding: reported on a new migration, one grouped advisory note on applied history.
  _destructive(result, rule, rel, line, details) {
    return this._recordFinding(result, `sql:${rule}:${rel}:${line}`, rel, line, details);
  }

  // Unified migration-finding gate: full severity on new/changed migrations; zero errors/warnings on proven applied history.
  _recordFinding(result, name, rel, line, details) {
    const rule = name.split(':')[1];
    if (!this._newness.isNew(rel)) {
      if (HISTORY_RULES.has(rule) || details.severity === 'error' || details.severity === 'warning') {
        this._history.add(rule, rel);
      }
      return 0;
    }
    if (this._newness.kind === 'unproven' && (HISTORY_RULES.has(rule) || details.severity === 'error')) {
      this._history.enforced();
    }
    return this._flag(result, name, { ...details, file: rel, line });
  }

  _flag(result, name, details) {
    result.addCheck(name, false, details);
    return 1;
  }
}

module.exports = SqlMigrationsModule;
