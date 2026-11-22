'use strict';

/**
 * One answer, for `sqlMigrations` and `dataIntegrity`, to "is this destructive
 * migration statement something the maintainer can still change?"
 *
 * A migration that has been applied is history: its `DROP COLUMN` cannot be
 * un-written, so a BLOCKING finding on it asks for nothing doable (measured on
 * 20 unseen public repos, 215 blocking findings, every one in an applied,
 * timestamped file). A migration added or changed in a diff is new and keeps
 * its severity. The engine tells a module which it is through
 * `_incrementalContext.changedFilesAbs` (`--diff`, a PR) or the runner's
 * `_incrementalFiles` config; with neither, the run is a whole-repo scan, which
 * cannot know what is new, so the rule is advisory there and says so
 * (Doctrine 6).
 *
 * Also here: reading SQL by statement and token (Doctrine 5), not by substring.
 */

const { repoRelative } = require('./repo-path');
const { isHosted } = require('./hosted-mode');

/**
 * The repo-relative set of files changed in this run, or null for a whole-repo
 * scan (nothing says which files are new).
 */
function changedScope(mod, config, projectRoot) {
  const ctx = mod && mod._incrementalContext;
  const raw = (ctx && ctx.changedFilesAbs instanceof Set && ctx.changedFilesAbs)
    || (config && config._incrementalFiles instanceof Set && config._incrementalFiles)
    || null;
  if (!raw) return null;
  const rel = (f) => (/^(?:[A-Za-z]:)?[\\/]/.test(f) ? repoRelative(projectRoot, f) : f.replace(/\\/g, '/'));
  return new Set(Array.from(raw, rel));
}

/**
 * Should applied history be reported as ONE advisory note instead of per-statement findings?
 * Only on a whole-repo scan where nothing downstream can say which lines are new (the CLI, a CI run
 * without --diff). A hosted scan (`hosted: true`, website/app/lib/cli-engine-runner.js) keeps every
 * finding with its file and line: the hosted layer attributes each one to the change (`inDiff`,
 * website/app/lib/scan-executor.ts, enforced in gate-verdict.js) and enforces only those on lines the
 * pull request touched, so a NEW destructive migration still blocks there even when the engine ran in
 * full (a large change, a truncated read). Quieting it in the engine would hide it from that layer.
 */
function historyIsAdvisory(mod, config, projectRoot) {
  return changedScope(mod, config, projectRoot) === null && !isHosted(config) && !isHosted(mod);
}

/** Collects the destructive statements a whole-repo scan found in history. */
class HistoryNote {
  constructor() {
    this.byRule = new Map();
    this.files = new Set();
  }

  add(rule, file) {
    this.byRule.set(rule, (this.byRule.get(rule) || 0) + 1);
    this.files.add(file);
  }

  get size() {
    return this.files.size;
  }

  /** The one grouped, informational check (never a blocker). */
  report(result, name) {
    if (this.files.size === 0) return 0;
    const rules = Array.from(this.byRule, ([r, n]) => `${r} ${n}`).join(', ');
    const sample = Array.from(this.files).slice(0, 5).join(', ');
    result.addCheck(name, false, {
      severity: 'info',
      message: `${this.files.size} historical migration(s) contain destructive statements (${rules}); e.g. ${sample}. `
        + 'A whole-repo scan cannot tell which migrations are new, and an applied migration cannot be changed, '
        + 'so these are advisory here, not blocking. Not checked as blockers: run with --diff (or on a pull request) '
        + 'and a migration added or changed in the diff keeps its full severity.',
      suggestion: 'Review new migrations in the pull request that adds them; no action on already-applied history.',
    });
    return 1;
  }
}

/** SQL with comments blanked (newlines kept, so line numbers hold). */
function stripSqlComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .split(/\r?\n/)
    .map((l) => l.replace(/--.*$/, ''))
    .join('\n');
}

/** Statements split on `;` outside quotes: [{ text, startLine, endLine }] (1-based). */
function splitStatements(code) {
  const out = [];
  let buf = '';
  let line = 1;
  let startLine = 0;
  let quote = null;
  const flush = () => {
    if (buf.trim()) out.push({ text: buf, startLine, endLine: line });
    buf = '';
    startLine = 0;
  };
  for (const ch of code) {
    if (!startLine && /\S/.test(ch)) startLine = line;
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === ';') {
      flush();
      continue;
    }
    buf += ch;
    if (ch === '\n') line += 1;
  }
  flush();
  return out;
}

/** `schema."Table"` -> `table` (last segment, unquoted, lowercased). */
function bareName(ident) {
  const parts = String(ident).split('.').map((p) => p.replace(/^[`"[\s]+|[`"\]\s]+$/g, ''));
  return (parts[parts.length - 1] || '').toLowerCase();
}

const IDENT = '(?:[`"\\[]?[A-Za-z_][\\w$]*[`"\\]]?\\.)*[`"\\[]?[A-Za-z_][\\w$]*[`"\\]]?';

/**
 * A DDL/DML statement keyword at a statement boundary: line start, after `;`,
 * or at the start of a string literal a migration framework passes to its
 * runner (`execute("DROP TABLE x")`). Prose that merely contains the word
 * ("failed to truncate normalized fields") is none of these.
 */
function stmtStart(body, flags = 'gim') {
  return new RegExp(`(?:^|[;"'\`(])\\s*(?:${body})`, flags);
}

const TRUNCATE_RE = stmtStart(`truncate\\s+(?:table\\s+)?(?:only\\s+)?${IDENT}\\s*(?:[;"'\`)]|,|cascade\\b|restart\\b|continue\\b|$)`);

/** Does this migration text hold a TRUNCATE statement? (comments stripped by the caller) */
function hasTruncateStatement(code) {
  TRUNCATE_RE.lastIndex = 0;
  return TRUNCATE_RE.test(code);
}

/** Names `CREATE`d (table, view, materialized view, index) in the text, lowercased bare names. */
function createdNames(code, kinds) {
  const names = new Set();
  const re = new RegExp(`\\bCREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:UNIQUE\\s+)?(?:TEMP(?:ORARY)?\\s+)?(?:${kinds})\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?(${IDENT})`, 'gi');
  let m;
  while ((m = re.exec(code)) !== null) names.add(bareName(m[1]));
  return names;
}

module.exports = {
  changedScope, historyIsAdvisory, HistoryNote, stripSqlComments, splitStatements, bareName, IDENT, stmtStart,
  hasTruncateStatement, createdNames,
};
