/**
 * Data Integrity Module - Deep validation of data handling, migrations, models,
 * PII compliance (including credentials persisted in web storage), backup
 * procedures, data validation patterns, and delivery-status honesty (a relay
 * accept recorded as delivered).
 */

const BaseModule = require('./base-module');
const { honoured, marker, reasonedMarkerAt } = require('../core/inline-markers');
const { hasMutatingHandler } = require('../core/route-grammar');
const { findSqlConcatInjection } = require('../core/request-sink-rules');
const { scanMigrationDirs, listMigrationFiles } = require('../core/migration-dirs');
const { JS_SOURCE_EXTS, JS_SOURCE_EXTS_NO_JSX } = require('../core/source-extensions');
const fs = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const { hostedNotCheckedReason } = require('../core/hosted-mode');
const { isOperatorCliFile } = require('../core/operator-cli');
const { findWebStorageSecretWrites } = require('../core/web-storage-secrets');
const { namesCredential } = require('../core/record-id-names');
const { findRelayAcceptAsDelivered } = require('../core/relay-delivery-claims');
const { findUnqualifiedSubqueryColumns } = require('../core/drizzle-outer-column');
const { HistoryNote, analyzeFile, scanHostText, notCheckedFile } = require('../core/migration-history');
const { migrationNewness } = require('../core/migration-git-proof');

/** `pgTable(` / `sqliteTable(` / `mysqlTable(` (also `pgTableCreator` results are
 *  not matched: only the literal builders). */
const DRIZZLE_TABLE_RE = /\b(?:pgTable|sqliteTable|mysqlTable)\s*\(/g;
const DRIZZLE_IMPORT_RE = /(?:from\s+|require\s*\(\s*|import\s+)['"]drizzle-orm(?:\/[^'"]*)?['"]/;
/** A real primary key: `.primaryKey(` on a column or a composite `primaryKey({`. A column
 *  merely NAMED primaryKey-something is not one. */
const DRIZZLE_PK_RE = /\.primaryKey\s*\(|\bprimaryKey\s*\(\s*\{/;

/** A template hole that is one call of a recognised SQL identifier quoter:
 *  `${q(table)}`, `${quoteIdent(t)}`, `${quoteIdentifier(t)}`,
 *  `${client.escapeIdentifier(t)}`, `${sql.identifier(t)}`. A quoted identifier
 *  cannot carry a value into the statement (issue #25431, Merjax src/db/move.ts). */
const IDENT_QUOTER_HOLE_RE = /^(?:q|quoteIdent|quoteIdentifier|(?:[A-Za-z_$][\w$]*\.)?escapeIdentifier|sql\.identifier)\s*\(([^()`'"]*)\)$/;

/**
 * The `${…}` hole expressions of the template literal whose opening backtick is
 * `text[tick]`, or null when it does not close. A hole is read to its balanced `}`,
 * so a nested template or object inside a hole is one hole.
 */
function templateHoles(text, tick) {
  const holes = [];
  let i = tick + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === '`') return holes;
    if (ch === '$' && text[i + 1] === '{') {
      let depth = 1;
      let j = i + 2;
      while (j < text.length && depth > 0) {
        if (text[j] === '{') depth += 1;
        else if (text[j] === '}') depth -= 1;
        j += 1;
      }
      if (depth !== 0) return null;
      holes.push(text.slice(i + 2, j - 1).trim());
      i = j;
      continue;
    }
    i += 1;
  }
  return null;
}

/** True when the SQL call matched at `callIdx` is a template literal whose every
 *  hole is an identifier-quoter call: no value reaches the statement text. */
function onlyQuotedIdentifierHoles(content, callIdx) {
  const open = content.indexOf('(', callIdx);
  const tick = open === -1 ? -1 : content.slice(open + 1).search(/\S/) + open + 1;
  if (tick <= open || content[tick] !== '`') return false;
  const holes = templateHoles(content, tick);
  return holes !== null && holes.length > 0 && holes.every((h) => IDENT_QUOTER_HOLE_RE.test(h));
}

/** Drizzle tables in one file: `{ index, body }` where body is the text inside
 *  the balanced parentheses of the table call. Empty unless the file imports
 *  drizzle-orm (a function called pgTable elsewhere is not a Drizzle table). */
function drizzleTables(content) {
  if (!DRIZZLE_IMPORT_RE.test(content)) return [];
  const tables = [];
  const re = new RegExp(DRIZZLE_TABLE_RE.source, 'g');
  let m;
  while ((m = re.exec(content)) !== null) {
    let depth = 1;
    let j = re.lastIndex;
    for (; j < content.length && depth > 0; j += 1) {
      if (content[j] === '(') depth += 1;
      else if (content[j] === ')') depth -= 1;
    }
    tables.push({ index: m.index, body: content.slice(re.lastIndex, j) });
  }
  return tables;
}

/** Every `JSON.stringify(` call on one line, with the text inside its own
 *  balanced parentheses (to end of line when the call continues below). */
function stringifyCallsOnLine(line) {
  const calls = [];
  const re = /JSON\.stringify\s*\(/g;
  let m;
  while ((m = re.exec(line)) !== null) {
    let depth = 1;
    let j = re.lastIndex;
    for (; j < line.length && depth > 0; j += 1) {
      if (line[j] === '(') depth += 1;
      else if (line[j] === ')') depth -= 1;
    }
    calls.push({ index: m.index, args: line.slice(re.lastIndex, depth === 0 ? j - 1 : j) });
  }
  return calls;
}

class DataIntegrityModule extends BaseModule {
  constructor() {
    super('dataIntegrity', 'Data Integrity Validation');
  }

  async run(result, config) {
    this._cfg = config; // read by `_absence` (tree coverage, src/core/tree-coverage.js)
    const projectRoot = config.projectRoot;

    // One walk for both migration rules, by the shared convention
    // (src/core/migration-dirs.js). Until 2026-09-05 this module probed
    // four literal root paths and read only the files directly inside, so
    // Rails `db/migrate`, Alembic `alembic/versions`, Flyway, Django
    // `<app>/migrations`, Supabase, Drizzle — and Prisma's own nested
    // `prisma/migrations/<ts>/migration.sql` — all read as "no migrations".
    // Fixture trees under test paths (django's `tests/migrations/`, rails'
    // `test/dummy/db/migrate`) are not production migrations, and a dir
    // merely NAMED like one (`django/db/migrations/` is Django's migration
    // framework) is not a tree; both are reported as not checked
    // (Doctrine §6) rather than silently passed.
    const { dirs: allDirs, skipped } = scanMigrationDirs(projectRoot);
    const migrationDirs = allDirs.filter((d) => !this._isTestPath(d.rel));
    const notChecked = [
      ...allDirs.filter((d) => this._isTestPath(d.rel)).map((d) => `${d.rel} (fixture)`),
      ...skipped.map((d) => `${d.rel} (${d.reason})`),
    ];

    // Which migrations are new and which are applied history (src/core/migration-history.js).
    this._newness = migrationNewness(this, config, projectRoot);
    this._checkMigrations(projectRoot, result, migrationDirs, notChecked);
    this._checkModels(projectRoot, result);
    this._checkPiiHandling(projectRoot, result);
    this._checkRelayDelivery(projectRoot, result);
    this._checkDrizzleOuterColumn(projectRoot, result);
    this._checkDataValidation(projectRoot, result);
    this._checkSqlInjection(projectRoot, result);
    this._checkIdempotency(projectRoot, result, migrationDirs);
    this._checkBackupConfig(projectRoot, result);
  }

  _checkMigrations(projectRoot, result, migrationDirs, notCheckedDirs) {
    const notChecked = notCheckedDirs.length
      ? ` — not checked: ${notCheckedDirs.join(', ')}`
      : '';

    if (migrationDirs.length === 0) {
      result.addCheck('data:migrations', true, {
        message: `No migration directory found — skipping${notChecked}`,
        severity: 'info',
      });
      return;
    }

    const perDir = migrationDirs.map((d) => ({ ...d, files: this._migrationStatements(d.abs) }));
    const total = perDir.reduce((n, d) => n + d.files.length, 0);
    result.addCheck('data:migrations-exist', true, {
      message: `${total} migration file(s) found in ${perDir.map((d) => d.rel).join(', ')}${notChecked}`,
      severity: 'info',
    });

    const history = new HistoryNote(this._newness);
    for (const dir of perDir) {
      this._checkMigrationNaming(dir, result);
      for (const filePath of dir.files) {
        // A diff run reads only what the diff touched.
        if (this._newness.scope && !this._newness.scope.has(repoRelative(projectRoot, filePath))) continue;
        try {
          this._checkDestructiveMigration(projectRoot, filePath, result, history);
        } catch (err) {
          // One file the analysis cannot finish is NOT CHECKED, never a crash or a silent pass.
          const rel = repoRelative(projectRoot, filePath);
          notCheckedFile(result, `data:migration-not-checked:${rel}`, rel, err);
        }
      }
    }
    history.report(result, 'data:migration-historical-destructive');
  }

  /**
   * The files in a tree an author WROTE. Tool state beside them — Drizzle's
   * `_journal.json`, Prisma 8's `ops.json` / `migration.json` manifests —
   * embeds the same DDL as data, and its `precheck` blocks are the tool's own
   * idempotency; a substring rule reading "CREATE TABLE" out of that JSON
   * reported "not idempotent" on a migration that checks before it creates
   * (prisma corpus, 2026-09-05).
   */
  _migrationStatements(dirAbs) {
    return listMigrationFiles(dirAbs).filter((f) => !/\.json$/i.test(f));
  }

  /**
   * Migration ORDER should be visible in the name. Whether it is was decided
   * by the shared convention (`ORDERED_NAME_RE` in src/core/migration-dirs.js
   * — the entry in the migration root, since Prisma stamps the DIRECTORY, not
   * the file): the only tree that reaches here unordered is a hand-named raw
   * SQL set, which is exactly what this rule is for.
   */
  _checkMigrationNaming(dir, result) {
    if (dir.ordered) return;
    result.addCheck(`data:migration-naming:${dir.rel}`, false, {
      file: dir.rel,
      severity: 'warning',
      message: `Migration files in ${dir.rel} lack sequential or timestamp naming`,
      suggestion: 'Use timestamp or sequential naming: 001_create_users.sql, 002_add_email.sql',
    });
  }

  /** DROP TABLE and TRUNCATE statements of a .sql migration, by token; a table rebuilt as a view is not a drop. */
  _sqlHits(content, rel, result) {
    const { an, fallback } = analyzeFile(content);
    if (fallback) notCheckedFile(result, `data:migration-not-checked:${rel}`, rel, fallback); // the line-anchored fallback still blocks
    return an.destructive
      .filter((ev) => !ev.excused && (ev.rule === 'truncate' || ev.rule === 'drop-table'))
      .map((ev) => ({ rule: ev.rule, ifExists: ev.ifExists === true }));
  }

  /** Destructive operations without safeguards, in one migration file. */
  _checkDestructiveMigration(projectRoot, filePath, result, history) {
    const file = repoRelative(projectRoot, filePath);
    let content;
    try {
      content = fs.readFileSync(filePath, 'utf-8');
    } catch { return; /* error-ok — unreadable migration file, nothing to judge */ }

    // Statements, not words. A .sql file is read by token (src/core/migration-history.js `analyzeSql`:
    // comments and strings are not code, DO blocks and function bodies are); another migration language
    // carries its SQL in string literals, read at statement boundaries (`scanHostText`). A function named
    // `truncate_normalized_fields` or a log line "failed to truncate fields" is neither.
    const hits = /\.sql$/i.test(file) ? this._sqlHits(content, file, result) : scanHostText(content);
    const flag = (rule, details) => {
      if (!this._newness.isNew(file)) { history.add(rule, file); return; }
      if (this._newness.kind === 'unproven') history.enforced();
      result.addCheck(`data:migration-${rule}:${file}`, false, { file, severity: 'error', ...details });
    };
    if (hits.some((h) => h.rule === 'drop-table' && !h.ifExists)) {
      flag('drop', {
        message: 'DROP TABLE without IF EXISTS — dangerous in production',
        suggestion: 'Use DROP TABLE IF EXISTS for safety',
      });
    }
    if (hits.some((h) => h.rule === 'truncate')) {
      flag('truncate', {
        message: 'TRUNCATE in migration — will destroy data in production',
        suggestion: 'Avoid TRUNCATE in migrations; use conditional deletes instead',
      });
    }

    // Check for NOT NULL without DEFAULT on ALTER TABLE
    const lower = content.toLowerCase();
    if (lower.includes('alter table') && lower.includes('not null') && !lower.includes('default')) {
      result.addCheck(`data:migration-notnull:${file}`, false, {
        file,
        severity: 'warning',
        message: 'Adding NOT NULL column without DEFAULT — will fail on existing rows',
        suggestion: 'Add DEFAULT value or make the migration multi-step',
      });
    }
  }

  _checkModels(projectRoot, result) {
    // Prisma — and then the Mongoose sweep regardless. Until 2026-09-05 a
    // Prisma schema `return`ed here, so a repo carrying both (the shape of
    // every Mongo → Postgres migration in progress) never had its Mongoose
    // schemas checked.
    const prismaSchema = path.join(projectRoot, 'prisma/schema.prisma');
    const hasPrisma = fs.existsSync(prismaSchema);
    if (hasPrisma) {
      // Never let `npx` DOWNLOAD prisma to validate with it: on a fresh
      // clone that spent 60 s fetching the CLI, then reported a blocking
      // "schema validation failed" (2026-08-18 audit). Not installed → skip.
      const prismaInstalled = fs.existsSync(path.join(projectRoot, 'node_modules', 'prisma'));
      if (this._isHosted()) {
        // GT-3.7: `prisma validate` would run the repository's own prisma binary
        // and load its prisma.config.ts. Never on a hosted scan.
        result.addCheck('data:prisma-schema:not-checked', false, {
          severity: 'info',
          notChecked: true, reasonKind: 'hosted-no-execution',
          message: hostedNotCheckedReason('Prisma schema validation', 'it runs the prisma CLI and config from your repository'),
        });
      } else if (!prismaInstalled) {
        result.addCheck('data:prisma-schema', true, {
          severity: 'info',
          message: 'Prisma schema present but the prisma CLI is not installed in this environment — validation deferred to CI',
          suggestion: 'Run "npm ci" before scanning to include schema validation',
        });
      } else {
        const { exitCode, stdout, stderr } = this._exec('npx --no-install prisma validate 2>&1', { cwd: projectRoot });
        if (exitCode === 0) {
          result.addCheck('data:prisma-schema', true, { message: 'Prisma schema valid' });
        } else if (/could not determine executable|not found|ENOENT|Cannot find module/i.test(stdout + stderr)) {
          result.addCheck('data:prisma-schema', true, {
            severity: 'info',
            message: 'prisma CLI could not start in this environment — validation deferred to CI',
          });
        } else {
          result.addCheck('data:prisma-schema', false, {
            message: 'Prisma schema validation failed',
            details: (stdout + stderr).split(/\r?\n/).slice(-15),
            suggestion: 'Run "npx prisma validate" to see errors',
          });
        }
      }

      // Check for missing @unique / @@unique constraints
      const schema = fs.readFileSync(prismaSchema, 'utf-8');
      if (schema.includes('email') && !schema.includes('@unique')) {
        result.addCheck('data:prisma-unique', false, {
          file: 'prisma/schema.prisma',
          severity: 'warning',
          message: 'Email field found without @unique constraint',
          suggestion: 'Add @unique to email fields to prevent duplicates',
        });
      }
    }

    // Mongoose
    const jsFiles = this._collectFiles(projectRoot, JS_SOURCE_EXTS_NO_JSX);
    let hasMongoose = false;
    let drizzleTableCount = 0;
    for (const file of jsFiles) {
      const content = fs.readFileSync(file, 'utf-8');
      const tables = drizzleTables(content);
      drizzleTableCount += tables.length;
      for (const t of tables) {
        if (DRIZZLE_PK_RE.test(t.body)) continue;
        const relPath = repoRelative(projectRoot, file);
        const line = content.slice(0, t.index).split(/\r?\n/).length;
        result.addCheck(`data:drizzle-no-primary-key:${relPath}:${line}`, false, {
          file: relPath,
          line,
          severity: 'warning',
          message: 'Drizzle table defined without a primary key',
          suggestion: 'Add .primaryKey() to an id column, or a composite primaryKey({ columns }) for a join table',
        });
      }
      if (content.includes('mongoose.Schema') || content.includes('new Schema(')) {
        hasMongoose = true;
        const relPath = repoRelative(projectRoot, file);

        // Check for missing validation
        if (!content.includes('required:') && !content.includes('validate:')) {
          result.addCheck(`data:mongoose-validation:${relPath}`, false, {
            file: relPath,
            severity: 'warning',
            message: 'Mongoose schema without field validation',
            suggestion: 'Add required/validate constraints to schema fields',
          });
        }
      }
    }

    if (drizzleTableCount > 0) {
      result.addCheck('data:drizzle-schema', true, {
        severity: 'info',
        message: `Drizzle schema checked: ${drizzleTableCount} table(s)`,
      });
    }

    if (!hasMongoose && !hasPrisma && drizzleTableCount === 0) {
      result.addCheck('data:models', true, {
        message: 'No ORM schema detected — skipping',
        severity: 'info',
      });
    }
  }

  _checkPiiHandling(projectRoot, result) {
    const jsFiles = this._collectFiles(projectRoot, JS_SOURCE_EXTS);

    const piiPatterns = [
      {
        regex: /console\.(log|info|debug)\s*\(.*(?:email|password|ssn|credit.?card|phone)/gi,
        type: 'PII in logs',
        // `console.log('Login by email link: User not found')` logs a constant
        // message: the word "email" is prose, no PII value reaches the log.
        // Exempt only when the call's whole argument list is ONE string
        // literal with no interpolation and no concatenation; any other
        // argument (`console.log('email:', email)`) still fires.
        // Every console call on the line is judged on its own arguments.
        exempt: (line, idx) => {
          const rest = line.slice(idx);
          const calls = [...rest.matchAll(/console\.(?:log|info|debug)\s*\(/g)];
          return calls.length > 0 && calls.every((c) => /^console\.(?:log|info|debug)\s*\(\s*(?:'[^'\\]*'|"[^"\\]*"|`[^`\\$]*`)\s*\)/.test(rest.slice(c.index)));
        },
      },
      {
        // `...` so a spread of a credential-named object reaches the judge below
        // (src/core/record-id-names.js); a spread of anything else is exempted there.
        regex: /JSON\.stringify\s*\(.*(?:password|secret|token|api[_-]?key|\.\.\.)/gi,
        type: 'Sensitive data serialized',
        // A credential serialized as an HTTP REQUEST BODY is the credential
        // doing its job, not leaking. `body: JSON.stringify({ token })` is the
        // shape of every login form and every "save my API key" form ever
        // written — including this repo's own admin PAT form
        // (website/app/admin/tabs/AccountsTab.tsx:49), which POSTs the token to
        // our own API so it can be stored. Nothing is written to a log, a
        // URL, or localStorage; the matching read path already returns only
        // the last four characters.
        //
        // What this rule is actually for is serialization to somewhere
        // OBSERVABLE or PERSISTENT — console.log(JSON.stringify({password})),
        // localStorage.setItem(k, JSON.stringify({token})), an error string, a
        // query param. Those all still fire, because only the `body:`/`body =`
        // position is exempt.
        // A credential row's own id (`tokenId: auth.tokenId`) is not the credential:
        // src/core/record-id-names.js judges the name by segments and the value too.
        // The credential word must sit INSIDE the call's own balanced
        // parentheses. The greedy `.*` in the regex above spans past the
        // closing paren, so `JSON.stringify(instance) ... is not a plain
        // token` matched on prose after the call (Gluecron box-env.ts:79).
        // Every `JSON.stringify(` on the line is judged on its own argument.
        exempt: (line) => !stringifyCallsOnLine(line).some((c) => namesCredential(c.args) && !/\bbody\s*[:=]\s*$/.test(line.slice(0, c.index))),
      },
      // Credentials in web storage are judged by src/core/web-storage-secrets.js (key and value read
      // together; constant keys, wrappers and sessionStorage included) in _checkWebStorage below.
      { regex: /document\.cookie\s*=.*(?:token|password|auth)/gi, type: 'Sensitive data in cookies' },
    ];

    // Suppression: a line containing `// pii-ok` or `// data-ok` is excluded.
    const PII_OK = marker('pii-ok', /\/\/\s*(pii-ok|data-ok)\b/);

    let piiCount = 0;
    const webStorageNotChecked = [];
    for (const file of jsFiles) {
      const relPath = repoRelative(projectRoot, file);
      if (this._isTestPath(relPath)) continue;
      // Skip GateTest's own scanner modules — they contain detection patterns
      // (e.g. regex strings matching console.log(password)) that are not PII leaks.
      if (/^src[\\/]modules[\\/]/.test(relPath)) continue;

      const content = fs.readFileSync(file, 'utf-8');
      // GT-12 (#771) / DR-6 (#842): an operator or dev-only tool — bin/,
      // scripts/, cli/, a shebang file, a package.json-named tools/ dir —
      // printing the address it was asked to act on, generating a one-time
      // password for the human running it (AlecRae.com
      // apps/api/scripts/create-admin-user.ts), or seeding a token into the
      // Playwright context it drives (DavenRoe frontend/scripts/inspect.mjs)
      // is the tool doing its job. Nothing ships, nothing reaches a log
      // stack. The same line in application code still fires. One
      // definition, shared with logPii and hardcodedUrl:
      // src/core/operator-cli.js.
      if (isOperatorCliFile(relPath, content, projectRoot)) continue;
      const lines = content.split(/\r?\n/);
      // Strings, regex literals and comments blanked to spaces, offsets kept
      // (BaseModule._maskedLines — the one stripper). The PII regexes read
      // words out of string content (`console.log('password:', pw)`), so
      // they run on the raw line; whether the match START is code is decided
      // against the masked line: a character the mask blanked sits inside a
      // string literal or a comment. The per-line quote counter this
      // replaced (2026-09-05) could not see a template literal or a block
      // comment that spans lines.
      const masked = this._maskedLines(content);

      for (const { regex, type, exempt } of piiPatterns) {
        regex.lastIndex = 0;
        // Check each line individually so suppression comments can work.
        // Also skip if the ENTIRE file has a file-level suppression.
        //
        // exec, not test, so there is a match POSITION to judge — the same change
        // KI #77 made to security.js and data-integrity's own SQL rule, for the
        // same two reasons:
        //   1. `console.log(user.password)` quoted inside a string literal, or sat
        //      in a comment, does not log anything. Reported at ERROR severity it
        //      blocks a build over a code sample (Forbidden #25). Caught by
        //      tests/heavy/inert-fixture-sweep.test.js — this rule was the one
        //      remaining unguarded PII path after the SQL rule was fixed.
        //   2. the finding carried no line or column, so the confidence scorer had
        //      no position to reason about and had to fall back to whole-line
        //      guessing. Both are now passed through.
        let hit = null;
        for (let i = 0; i < lines.length && !hit; i++) {
          const line = lines[i];
          const prevLine = i > 0 ? lines[i - 1] : '';
          if (PII_OK.test(line) || PII_OK.test(prevLine)) continue;
          if (this._isCommentLine(line)) continue;
          regex.lastIndex = 0;
          const m = regex.exec(line);
          if (!m) continue;
          if (this._insideLiteral(masked, lines, i, m.index)) continue;
          if (exempt && exempt(line, m.index)) continue;
          hit = { line: i + 1, column: m.index + 1 };
        }
        if (hit) {
          piiCount++;
          if (piiCount <= 5) {
            result.addCheck(`data:pii:${type}:${relPath}`, false, {
              file: relPath,
              line: hit.line,
              column: hit.column,
              severity: 'error',
              message: `Potential ${type} detected`,
              suggestion: 'Ensure PII is never logged, serialized unsafely, or stored in localStorage',
            });
          }
        }
      }

      const stored = this._webStorageHit(content, lines, relPath);
      for (const ln of stored.notChecked) webStorageNotChecked.push(`${relPath}:${ln}`);
      if (stored.hit) {
        piiCount++;
        if (piiCount <= 5) {
          result.addCheck(`data:pii:Sensitive data in ${stored.hit.store}:${relPath}`, false, {
            file: relPath,
            line: stored.hit.line,
            column: stored.hit.column,
            severity: 'error',
            message: `A credential is written to ${stored.hit.store}${stored.hit.key ? ` (key "${stored.hit.key}")` : ''}: any script on the page can read it, so one XSS bug steals the session`,
            suggestion: 'Keep refresh and session tokens in an httpOnly, Secure, SameSite cookie set by the server; keep an access token in memory only',
          });
        }
      }
    }

    if (webStorageNotChecked.length > 0) {
      result.addCheck('data:pii:web-storage-not-checked', false, {
        severity: 'info',
        notChecked: true, reasonKind: 'form-not-readable',
        message: `NOT CHECKED: ${webStorageNotChecked.length} web-storage write(s) whose key could not be read (imported or computed constant) and whose value names no credential either way: ${webStorageNotChecked.slice(0, 5).join(', ')}`,
      });
    }

    if (piiCount > 5) {
      result.addCheck('data:pii-count', false, {
        severity: 'error',
        message: `${piiCount} PII handling issues found (showing first 5)`,
      });
    } else if (piiCount === 0) {
      result.addCheck('data:pii', true, { severity: 'info', message: 'No PII handling issues detected' });
    }
  }

  /** First credential written to web storage in one file (src/core/web-storage-secrets.js),
   *  honouring the `// pii-ok` marker on the line or the line above. */
  _webStorageHit(content, lines, relPath) {
    if (!/[sS]torage\b|localforage|idb-keyval/i.test(content)) return { hit: null, notChecked: [] };
    const { writes, notChecked } = findWebStorageSecretWrites(content, relPath);
    const hit = writes.find((w) => !honoured('pii-ok', /\/\/\s*(pii-ok|data-ok)\b/.test(`${lines[w.line - 2] || ''}\n${lines[w.line - 1] || ''}`)));
    return { hit: hit || null, notChecked };
  }

  /**
   * A relay that ACCEPTED a message is not a recipient server that DELIVERED it
   * (src/core/relay-delivery-claims.js). Server-side JS/TS only; a worker in
   * another language is reported as not checked by the language walk, not here.
   */
  _checkRelayDelivery(projectRoot, result) {
    const files = this._collectFiles(projectRoot, JS_SOURCE_EXTS);
    const unlinked = [];
    let fired = 0;
    for (const file of files) {
      const relPath = repoRelative(projectRoot, file);
      if (this._isTestPath(relPath) || /^src[\\/]modules[\\/]/.test(relPath)) continue;
      const content = fs.readFileSync(file, 'utf-8');
      if (!/delivered/i.test(content) || !/sendMail|relay|smtp|\.send\w*\s*\(/i.test(content)) continue;
      const lines = content.split(/\r?\n/);
      const { claims, notChecked } = findRelayAcceptAsDelivered(content, relPath);
      if (notChecked) unlinked.push(relPath);
      for (const c of claims) {
        if (honoured('delivery-ok', /\bdelivery-ok\b/.test(`${lines[c.line - 2] || ''}\n${lines[c.line - 1] || ''}`))) continue;
        fired++;
        result.addCheck(`data:relay-accept-as-delivered:${relPath}:${c.line}`, false, {
          file: relPath,
          line: c.line,
          severity: 'error',
          message: `Recorded as "delivered" on the success path of the relay/send call at line ${c.sendLine}: the relay only ACCEPTED the message, nothing confirmed the recipient's server took it`,
          suggestion: 'Record "accepted" (or "sent"/"relayed") here, and set "delivered" only from a DSN, webhook or delivery-receipt handler',
        });
      }
    }
    if (unlinked.length > 0) {
      result.addCheck('data:relay-delivered-not-checked', false, {
        severity: 'info',
        notChecked: true, reasonKind: 'form-not-readable',
        message: `NOT CHECKED: ${unlinked.length} file(s) send through a relay and also record "delivered", but not on the same success path (the link runs through another function): ${unlinked.slice(0, 5).join(', ')}`,
      });
    }
    if (fired === 0 && unlinked.length === 0) {
      result.addCheck('data:relay-delivered', true, { severity: 'info', message: 'No relay accept recorded as delivered' });
    }
  }

  /**
   * A Drizzle sql`` fragment used as a select / returning field renders its
   * columns unqualified, so an outer column inside a correlated subquery binds
   * to the subquery's own table when that table has a column of the same name.
   * Logic and the measured rendering: src/core/drizzle-outer-column.js.
   */
  _checkDrizzleOuterColumn(projectRoot, result) {
    const sources = [];
    for (const file of this._collectFiles(projectRoot, JS_SOURCE_EXTS_NO_JSX)) {
      let content;
      try { content = fs.readFileSync(file, 'utf-8'); } catch { continue; }
      const rel = repoRelative(projectRoot, file);
      if (!this._isTestPath(rel) && DRIZZLE_IMPORT_RE.test(content)) sources.push({ path: rel, content });
    }
    const found = findUnqualifiedSubqueryColumns(sources);
    for (const e of found.errors) {
      result.addCheck(`data:drizzle-unqualified-subquery-column:${e.file}:${e.line}`, false, {
        file: e.file,
        line: e.line,
        severity: 'error',
        message: `\`\${${e.written}}\` renders as bare \`"${e.col}"\` inside a subquery of a \`.${e.method}()\` field (used at ${e.usedAt}), so it binds to \`${e.captured.join('` / `')}\`, not \`${e.outerTable}.${e.col}\``,
        suggestion: `Qualify the outer column in the SQL text (\`${e.outerTable}.${e.col}\`) or move the predicate into .where(), where Drizzle keeps the table name`,
      });
    }
    for (const u of found.unresolved) {
      result.addCheck(`data:drizzle-unqualified-subquery-not-checked:${u.file}:${u.line}`, false, {
        file: u.file,
        line: u.line,
        severity: 'warning',
        message: `NOT CHECKED: \`\${${u.written}}\` renders unqualified inside a subquery of a \`.${u.method}()\` field (used at ${u.usedAt}) and the subquery reads \`${u.unresolved}\`, whose columns could not be resolved from a Drizzle schema in this repo`,
        suggestion: `If \`${u.unresolved}\` has a column named \`${u.col}\` the reference binds to it; qualify it as \`${u.outerTable}.${u.col}\` in the SQL text`,
      });
    }
  }

  _checkDataValidation(projectRoot, result) {
    const jsFiles = this._collectFiles(projectRoot, JS_SOURCE_EXTS);

    for (const file of jsFiles) {
      const relPath = repoRelative(projectRoot, file);
      // `includes('test')` also matched `src/latest/`, `attestation.js`
      // and `testimonials/` — real shipped code, silently skipped.
      // BaseModule._isTestPath() is the canonical segment-anchored form.
      if (this._isTestPath(relPath) || relPath.split(/[\\/]/).includes('node_modules')) continue;

      const content = fs.readFileSync(file, 'utf-8');

      // Check for raw body parsing without validation
      if (content.includes('req.body') && !content.includes('validate') &&
          !content.includes('schema') && !content.includes('zod') &&
          !content.includes('joi') && !content.includes('yup')) {

        // Only flag handler files, not utility files — by the shared route
        // grammar, not a hand-spelled Express test: a Fastify / Hono / Koa /
        // NestJS handler reading req.body unvalidated passed here until
        // 2026-09-05 (the Fifty, move 11).
        if (hasMutatingHandler(content)) {
          result.addCheck(`data:no-validation:${relPath}`, false, {
            file: relPath,
            severity: 'warning',
            message: 'Request body used without input validation',
            suggestion: 'Add input validation using Zod, Joi, or similar',
          });
        }
      }
    }
  }

  _checkSqlInjection(projectRoot, result) {
    const jsFiles = this._collectFiles(projectRoot, JS_SOURCE_EXTS_NO_JSX);

    // Scanner modules and our own non-DB source contain string concatenation
    // patterns that look like SQL but aren't. Restrict the check to files
    // that actually look DB-aware.
    const SCANNER_PATH_RE = /(?:^|\/)(?:src\/modules|src\/core|website\/app\/lib\/scan-modules|website\/app\/admin|tests|integrations\/infra|lib)\//;

    for (const file of jsFiles) {
      const relPath = repoRelative(projectRoot, file);
      const normalisedPath = relPath.replace(/\\/g, '/');
      // `normalisedPath.includes('test')` skipped src/latest/, attestation/
      // and contest/ — real shipped code. The one test-path definition:
      if (this._isTestPath(relPath)) continue;
      if (SCANNER_PATH_RE.test(normalisedPath)) continue;

      const content = fs.readFileSync(file, 'utf-8');
      // The one stripper (BaseModule._maskedLines) decides whether `query(`
      // below sits in code: a character the mask blanked is inside a string
      // literal or a comment — including a template literal or a block
      // comment opened on an earlier line, which the per-line quote counter
      // this replaced (2026-09-05) could not see.
      const masked = this._maskedLines(content);

      // SQL string concatenation INSIDE a query/execute/raw call. The old
      // regex had a runaway `(?:\+\s*\w+\s*\+)` alternation that matched
      // ANY `+ var +` anywhere in the file — flagging template literals
      // and module-summary strings as SQL injections. This narrower form
      // only matches the actual unsafe shape: a query function call with
      // SELECT/INSERT/UPDATE/DELETE followed by an interpolation.
      // `\s*` after the opening quote closes a false NEGATIVE: the very
      // common formatting
      //     db.query(`
      //       SELECT * FROM users WHERE id = ${id}
      //     `)
      // was never detected, because the pattern demanded SELECT immediately
      // after the quote. Verified against the pre-change code: only the
      // single-line form was ever caught (found 2026-07-28 while fixing the
      // FP below — the multi-line case was checked rather than assumed).
      const sqlConcatPattern = /(?:query|execute|raw)\s*\(\s*[`'"]\s*(?:SELECT|INSERT|UPDATE|DELETE)\b[^`'"]*\$\{/gi;

      // Matched against the WHOLE file so the multi-line form above is
      // reachable at all; a line-by-line scan could not see it.
      //
      // The false positive it caused: a handbook/docs file where the whole
      // snippet sits inside an OUTER string —
      //     sqlTmpl: "db.query(`SELECT * FROM u WHERE id = ${req.query.id}`)",
      // — was reported as a blocking SQL-injection error (found 2026-07-28
      // by scanning an all-inert fixture, KI #77).
      //
      // The discriminator is the position of `query(` itself: in real code
      // it IS code, and in the doc string it is inside a string literal. So
      // check the match START rather than dropping to line-by-line. The
      // pattern itself reads the SQL keyword out of the quotes, so it runs
      // on the raw content, not the masked one.
      sqlConcatPattern.lastIndex = 0;
      let sqlMatch;
      // Every match, one finding per line (a second and third injectable query in the
      // same file were never reported while the first was; KI 184). A line that
      // matches both forms is one finding: the map is keyed by line.
      const hits = new Map();
      while ((sqlMatch = sqlConcatPattern.exec(content)) !== null) {
        const before = content.slice(0, sqlMatch.index);
        const lineNo = before.split(/\r?\n/).length;
        const lineStart = before.lastIndexOf('\n') + 1;
        const lineText = content.slice(lineStart, content.indexOf('\n', sqlMatch.index) === -1
          ? content.length
          : content.indexOf('\n', sqlMatch.index));
        const col = sqlMatch.index - lineStart;

        if (this._isCommentLine(lineText)) continue;
        if ((masked[lineNo - 1] || '')[col] !== lineText[col]) continue;
        if (onlyQuotedIdentifierHoles(content, sqlMatch.index)) continue;
        if (!hits.has(lineNo)) hits.set(lineNo, { column: col, message: `${relPath}:${lineNo} Possible SQL injection — string interpolation inside a SQL query call` });
      }
      for (const hit of findSqlConcatInjection(content.split(/\r?\n/), masked)) {
        if (!hits.has(hit.line)) hits.set(hit.line, { message: `${relPath}:${hit.line} Possible SQL injection — request data concatenated into a SQL string` });
      }
      this._reportSqlHits(result, relPath, content.split(/\r?\n/), masked, hits);
    }
  }

  /**
   * One `data:sql-injection` finding per hit line, in line order. `// sql-ok: <reason>` on the
   * line, or on a comment line directly above, suppresses that line only; a bare `sql-ok`
   * suppresses nothing and is itself a warning (`data:sql-ok-no-reason`).
   */
  _reportSqlHits(result, relPath, lines, masked, hits) {
    const warned = new Set();
    for (const lineNo of [...hits.keys()].sort((x, y) => x - y)) {
      const m = reasonedMarkerAt('sql-ok', lines, lineNo - 1, masked);
      if (m.state === 'reasoned') continue;
      if (m.state === 'bare' && !warned.has(m.line)) {
        warned.add(m.line);
        result.addCheck(`data:sql-ok-no-reason:${relPath}:${m.line}`, false, {
          file: relPath,
          line: m.line,
          severity: 'warning',
          message: `${relPath}:${m.line} \`sql-ok\` needs a reason (\`// sql-ok: <why this query is safe>\`); a bare marker suppresses nothing`,
          suggestion: 'Write the reason after a colon, or parameterise the query',
        });
      }
      const { message, column } = hits.get(lineNo);
      result.addCheck(`data:sql-injection:${relPath}:${lineNo}`, false, {
        file: relPath,
        line: lineNo,
        ...(column === undefined ? {} : { column }),
        severity: 'error',
        message,
        suggestion: 'Use parameterized queries or prepared statements',
      });
    }
  }

  _checkIdempotency(projectRoot, result, migrationDirs) {
    for (const dir of migrationDirs) {
      for (const filePath of this._migrationStatements(dir.abs)) {
        const file = repoRelative(projectRoot, filePath);
        try {
          const content = fs.readFileSync(filePath, 'utf-8').toLowerCase();

          // Check CREATE TABLE without IF NOT EXISTS
          if (content.includes('create table') && !content.includes('if not exists')) {
            result.addCheck(`data:idempotent:${file}`, false, {
              file,
              severity: 'warning',
              message: 'CREATE TABLE without IF NOT EXISTS — not idempotent',
              suggestion: 'Use CREATE TABLE IF NOT EXISTS for idempotent migrations',
            });
          }
        } catch { /* error-ok — unreadable migration file, nothing to judge */ }
      }
    }
  }

  _checkBackupConfig(projectRoot, result) {
    // Check for backup/restore scripts
    const backupIndicators = [
      'backup.sh', 'restore.sh', 'scripts/backup.js', 'scripts/restore.js',
      'docker-compose.yml', // Often includes backup volumes
    ];

    const hasDbOps = this._collectFiles(projectRoot, JS_SOURCE_EXTS_NO_JSX).some(f => {
      try {
        const content = fs.readFileSync(f, 'utf-8');
        return content.includes('prisma') || content.includes('mongoose') ||
               content.includes('sequelize') || content.includes('knex');
      } catch { return false; }
    });

    if (hasDbOps) {
      const hasBackup = backupIndicators.some(f => fs.existsSync(path.join(projectRoot, f)));
      if (!hasBackup) {
        this._absence(result, this._cfg, 'data:backup', {
          severity: 'info',
          message: 'Database operations detected but no backup/restore scripts',
          suggestion: 'Add backup and restore scripts for disaster recovery',
        }, 'backup-scripts');
      }
    }
  }
}

module.exports = DataIntegrityModule;
