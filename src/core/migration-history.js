'use strict';

/**
 * The shared surface of `sqlMigrations` and `dataIntegrity` for judging migrations: the grouped advisory note, the
 * not-checked note, and the reader for SQL carried inside another language's strings. The rest lives in focused files:
 *   src/core/migration-git-proof.js  which migrations are NEW and which are PROVEN applied
 *   src/core/migration-tokens.js     comments and tokens (iterative, budgeted)
 *   src/core/migration-analysis.js   what a file does, by token, under every dialect reading
 *   src/core/migration-readers.js    the statement readers
 *   src/core/migration-legacy.js     the line-anchored fallback when the token reader cannot finish a file
 */

const { blankComments, BudgetExceeded } = require('./migration-tokens');
const { analyzeSql } = require('./migration-analysis');
const { legacyAnalysis } = require('./migration-legacy');
const { NO_GIT, changedScope, gitProof, migrationNewness } = require('./migration-git-proof');

class HistoryNote {
  constructor(newness = {}) {
    this.reason = newness.reason || '';
    this.unproven = newness.kind === 'unproven';
    this.byFile = new Map();
    this.enforcedCount = 0;
  }

  add(rule, file) {
    const rules = this.byFile.get(file) || {};
    rules[rule] = (rules[rule] || 0) + 1;
    this.byFile.set(file, rules);
  }

  /** A destructive finding kept at full severity only because applied history could not be proven. */
  enforced() {
    this.enforcedCount += 1;
  }

  /** The grouped info note(s) (never a blocker): applied history with the FULL file list, or why nothing could be proven. */
  report(result, name) {
    let n = 0;
    if (this.unproven && this.enforcedCount > 0) {
      result.addCheck(`${name}-unproven`, false, {
        severity: 'info',
        message: `${this.enforcedCount} destructive statement(s) were enforced at full severity because the migrations could not be proven applied: ${this.reason}. `
          + 'To judge applied history as advisory: use a checkout that has the default branch (git fetch origin <default-branch>, or fetch-depth 0), '
          + 'or pass --since <base> / --pr <base>, or run with --diff. '
          + 'Only the remote named origin proves history; if your origin is a personal fork, the fork\'s default branch is treated as history, and --since <ref> names the base explicitly.',
        suggestion: 'Fetch the default branch so applied migrations can be told from new ones.',
      });
      n += 1;
    }
    if (this.byFile.size === 0) return n;
    const totals = {};
    const files = [];
    for (const [path, rules] of this.byFile) {
      files.push({ path, rules });
      for (const [r, c] of Object.entries(rules)) totals[r] = (totals[r] || 0) + c;
    }
    const rules = Object.entries(totals).map(([r, c]) => `${r} ${c}`).join(', ');
    const sample = files.slice(0, 5).map((f) => f.path).join(', ');
    result.addCheck(name, false, {
      severity: 'info',
      message: `${files.length} historical migration(s) contain destructive statements (${rules}); e.g. ${sample}. `
        + 'An applied migration cannot be changed, so these are advisory, not blocking. '
        + `Judged against git: ${this.reason}. `
        + 'Run with --diff (or on a pull request) and a migration added or changed keeps its full severity.',
      suggestion: 'Review new migrations in the pull request that adds them; no action on already-applied history.',
      files,
    });
    return n + 1;
  }
}

/** Not-checked note for one file whose analysis threw or ran out of budget (never a crash, never a silent pass). */
function notCheckedFile(result, name, rel, err) {
  result.addCheck(name, true, {
    severity: 'info',
    notChecked: true,
    partial: true,
    file: rel,
    message: `${rel}: NOT CHECKED — the migration could not be analysed (${String((err && err.message) || err).slice(0, 120)})`,
  });
}

/**
 * Destructive statements in a migration that is not a .sql file (Django RunSQL, Alembic `op.execute`,
 * Knex, Rails `execute`): SQL travels inside string literals, so a keyword counts at a statement
 * boundary — a line start, after `;`, at the start of a string, after `(` — or right after BEGIN, THEN,
 * ELSE or LOOP (a PL/pgSQL block). Prose that merely contains the word ("failed to truncate fields")
 * is none of these. Returns [{ rule: 'drop-table'|'truncate', ifExists }].
 */
function scanHostText(text) {
  const code = blankComments(String(text)).replace(/^[ \t]*(?:--|#|\/\/).*$/gm, ' ');
  const start = '(?:^|[;"\'`(]|\\b(?:begin|then|else|loop)\\b)\\s*';
  const id = '(?:[`"\\[]?[A-Za-z_][\\w$]*[`"\\]]?\\.)*[`"\\[]?[A-Za-z_][\\w$]*[`"\\]]?';
  const out = [];
  const drop = new RegExp(`${start}drop\\s+table\\s+(if\\s+exists\\s+)?${id}`, 'gim');
  let m;
  while ((m = drop.exec(code)) !== null) out.push({ rule: 'drop-table', ifExists: Boolean(m[1]) });
  const trunc = new RegExp(`${start}truncate\\s+(?:table\\s+)?(?:only\\s+)?${id}\\s*(?:[;"'\`)]|,|cascade\\b|restart\\b|continue\\b|$)`, 'gim');
  if (trunc.test(code)) out.push({ rule: 'truncate' });
  return out;
}

/**
 * The destructive events of one file: by token, or (when the token reader throws or runs out of budget) by the
 * line-anchored fallback with a not-checked note, so a crafted file cannot buy a quiet pass.
 * @returns {{ an: object, fallback: Error|null }}
 */
function analyzeFile(content) {
  try {
    return { an: analyzeSql(content), fallback: null };
  } catch (err) {
    return { an: legacyAnalysis(content), fallback: err };
  }
}

module.exports = {
  scanHostText, blankComments, notCheckedFile, analyzeFile, BudgetExceeded, HistoryNote,
  changedScope, migrationNewness, gitProof, analyzeSql, NO_GIT,
};
