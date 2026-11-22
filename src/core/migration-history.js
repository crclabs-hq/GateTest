'use strict';

/**
 * One answer, for `sqlMigrations` and `dataIntegrity`, to "is this destructive
 * migration statement something the maintainer can still change?" and to "what
 * does this SQL file say, by token?".
 *
 * A migration that has been applied is history: its `DROP COLUMN` cannot be
 * un-written, so a BLOCKING finding on it asks for nothing doable (measured on
 * 20 unseen public repos, 215 blocking findings, every one in an applied,
 * timestamped file). A migration added or changed is new and keeps its
 * severity. `migrationNewness` decides which, in this order:
 *   hosted    the hosted layer attributes each finding to the change itself
 *             (scan-executor.ts `inDiff`, enforced in gate-verdict.js): every
 *             finding is kept, with its file and line.
 *   diff      the engine's changed-file set (`--diff`: `_incrementalContext`
 *             or `_emptyDiffScope`; `--since`/`--pr`: `_incrementalFiles`).
 *             Files outside it are not read; files inside it are new.
 *   git       a whole-repo run in a git work tree: new = untracked, uncommitted,
 *             or changed since the merge-base with the default branch
 *             (src/core/diff-base.js, the one base decision). Everything else
 *             committed on the default branch is history.
 *   unknown   no git information at all: everything is history, advisory, and
 *             the note says why (Doctrine 6).
 *
 * Reading SQL by token (Doctrine 5): comments and string literals are never
 * code, dollar-quoted bodies (DO blocks, function bodies) ARE code, and a
 * destructive keyword in code is found wherever it stands, so what the
 * tokeniser cannot place still fires.
 */

const { repoRelative } = require('./repo-path');
const { isHosted, gitSync } = require('./hosted-mode');
const { resolveDiffBase } = require('./diff-base');

const NO_GIT = 'no git history available to tell new migrations from applied ones';

/**
 * The repo-relative set of files changed in this run, or null when nothing says which are new.
 * An empty diff (`--diff` with nothing changed) is a diff run: an EMPTY set, not a whole-repo scan.
 */
function changedScope(mod, config, projectRoot) {
  const ctx = mod && mod._incrementalContext;
  let raw = (ctx && ctx.changedFilesAbs instanceof Set && ctx.changedFilesAbs)
    || (config && config._incrementalFiles instanceof Set && config._incrementalFiles)
    || null;
  if (!raw && mod && mod._emptyDiffScope === true) raw = new Set();
  if (!raw) return null;
  const rel = (f) => (/^(?:[A-Za-z]:)?[\\/]/.test(f) ? repoRelative(projectRoot, f) : f.replace(/\\/g, '/'));
  return new Set(Array.from(raw, rel));
}

/** Files git says are new or changed here (untracked, uncommitted, or past the default-branch merge-base). */
function gitNewFiles(root, config) {
  const ro = (config && config._runnerOptions) || {};
  const run = (args) => gitSync(args, { hosted: false, encoding: 'utf-8', cwd: root, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  const lines = (out) => String(out).split('\0').filter(Boolean);
  try {
    run(['rev-parse', '--is-inside-work-tree']);
  } catch {
    return { files: null, checked: false, reason: NO_GIT };
  }
  const files = new Set();
  const addAll = (args) => { try { for (const f of lines(run(args))) files.add(f); } catch { /* error-ok — one git view failing leaves the others */ } };
  addAll(['ls-files', '-z', '--others', '--exclude-standard']);
  addAll(['diff', '-z', '--name-only', '--relative', 'HEAD']);
  addAll(['diff', '-z', '--name-only', '--relative', '--cached']);
  let base = null;
  try { base = resolveDiffBase({ projectRoot: root, incrementalSince: ro.incrementalSince }); } catch { base = null; /* error-ok — no base is reported below */ }
  if (base) {
    addAll(['diff', '-z', '--name-only', '--relative', base.mergeBase, 'HEAD']);
    return { files, checked: true, reason: `git judged them applied: committed on ${base.ref}, not added since its merge-base` };
  }
  const why = ro.incrementalSince
    ? `the --pr/--since base "${String(ro.incrementalSince).slice(0, 60)}" could not be resolved: not checked`
    : 'no default-branch base found to tell committed new migrations from applied ones';
  return { files, checked: false, reason: `${why}; only untracked and uncommitted migrations were treated as new` };
}

/**
 * How to judge each migration file: { kind, isNew(rel), scope, reason }.
 * `scope` is the set a diff run is limited to (null otherwise); `reason` says what could not be known.
 */
function migrationNewness(mod, config, projectRoot) {
  if (isHosted(config) || isHosted(mod)) return { kind: 'hosted', isNew: () => true, scope: null, reason: '', checked: true };
  const scope = changedScope(mod, config, projectRoot);
  if (scope) return { kind: 'diff', isNew: (r) => scope.has(r), scope, reason: '', checked: true };
  const g = gitNewFiles(projectRoot, config);
  if (g.files) return { kind: 'git', isNew: (r) => g.files.has(r), scope: null, reason: g.reason, checked: g.checked };
  return { kind: 'unknown', isNew: () => false, scope: null, reason: g.reason, checked: false };
}

/** Collects the destructive statements found in applied history: path -> rule -> count. */
class HistoryNote {
  constructor(newness = {}) {
    this.reason = newness.reason || '';
    this.checked = newness.checked === true;
    this.byFile = new Map();
  }

  add(rule, file) {
    const rules = this.byFile.get(file) || {};
    rules[rule] = (rules[rule] || 0) + 1;
    this.byFile.set(file, rules);
  }

  get size() {
    return this.byFile.size;
  }

  /** The one grouped, informational check (never a blocker), carrying the full file list. */
  report(result, name) {
    if (this.byFile.size === 0) return 0;
    const totals = {};
    const files = [];
    for (const [path, rules] of this.byFile) {
      files.push({ path, rules });
      for (const [r, n] of Object.entries(rules)) totals[r] = (totals[r] || 0) + n;
    }
    const rules = Object.entries(totals).map(([r, n]) => `${r} ${n}`).join(', ');
    const sample = files.slice(0, 5).map((f) => f.path).join(', ');
    result.addCheck(name, false, {
      severity: 'info',
      message: `${files.length} historical migration(s) contain destructive statements (${rules}); e.g. ${sample}. `
        + 'An applied migration cannot be changed, so these are advisory, not blocking. '
        + (this.checked ? `Judged against git: ${this.reason}. ` : `Not checked as blockers: ${this.reason || 'no changed-file information'}. `)
        + 'Run with --diff (or on a pull request) and a migration added or changed keeps its full severity.',
      suggestion: 'Review new migrations in the pull request that adds them; no action on already-applied history.',
      files,
    });
    return 1;
  }
}

// ---------------------------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------------------------

// A string literal or quoted "identifier" that BEGINS with a destructive statement is that statement
// (an `EXECUTE '...'` body, a migration language's `execute("...")` in a .sql file), not data or a name.
const EMBEDDED_STATEMENT_RE = /^\s*(?:drop\s+table|truncate)\b/i;

function embed(body, line, out) {
  out.push({ t: 'p', v: ';', line });
  tokenize(body, line - 1, out);
  out.push({ t: 'p', v: ';', line });
}

/**
 * SQL tokens: { t: 'w' word | 'i' quoted identifier | 's' string | 'p' punctuation, v, u (upper), line }.
 * Comments are dropped, string literals are one token, dollar-quoted bodies are tokenised as code.
 */
function tokenize(text, lineOffset = 0, out = []) {
  let line = 1 + lineOffset;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === '\n') { line += 1; i += 1; continue; }
    if (/\s/.test(ch)) { i += 1; continue; }
    if (ch === '-' && text[i + 1] === '-') { while (i < n && text[i] !== '\n') i += 1; continue; }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      line += (text.slice(i, stop).match(/\n/g) || []).length;
      i = stop;
      continue;
    }
    if (ch === "'") {
      let j = i + 1;
      while (j < n && !(text[j] === "'" && text[j + 1] !== "'")) j += text[j] === "'" ? 2 : 1;
      const body = text.slice(i + 1, j);
      if (EMBEDDED_STATEMENT_RE.test(body)) embed(body, line, out); // EXECUTE 'TRUNCATE x': code, not data
      else out.push({ t: 's', v: text.slice(i, j + 1), line });
      line += (text.slice(i, j + 1).match(/\n/g) || []).length;
      i = j + 1;
      continue;
    }
    if (ch === '"' || ch === '`') {
      const end = text.indexOf(ch, i + 1);
      const stop = end === -1 ? n : end;
      const body = text.slice(i + 1, stop);
      if (/\s/.test(body) && EMBEDDED_STATEMENT_RE.test(body)) embed(body, line, out); // a migration language's string
      else out.push({ t: 'i', v: body, line });
      line += (text.slice(i, stop).match(/\n/g) || []).length;
      i = stop + 1;
      continue;
    }
    if (ch === '[') {
      const m = /^\[([A-Za-z_][\w ]*)\]/.exec(text.slice(i, i + 130));
      if (m) { out.push({ t: 'i', v: m[1], line }); i += m[0].length; continue; }
    }
    if (ch === '$') {
      const m = /^\$([A-Za-z_]\w*)?\$/.exec(text.slice(i, i + 80));
      if (m) {
        const close = text.indexOf(m[0], i + m[0].length);
        const stop = close === -1 ? n : close;
        out.push({ t: 'p', v: '$$', line });
        tokenize(text.slice(i + m[0].length, stop), line - 1, out);
        line += (text.slice(i, stop).match(/\n/g) || []).length;
        if (close !== -1) out.push({ t: 'p', v: '$$', line });
        i = close === -1 ? n : close + m[0].length;
        continue;
      }
    }
    const w = /^[A-Za-z_][\w$]*/.exec(text.slice(i, i + 200));
    if (w) { out.push({ t: 'w', v: w[0], u: w[0].toUpperCase(), line }); i += w[0].length; continue; }
    out.push({ t: 'p', v: ch, line });
    i += 1;
  }
  return out;
}

const isWord = (tok, ...names) => tok && tok.t === 'w' && (names.length === 0 || names.includes(tok.u));
const isPunct = (tok, v) => tok && tok.t === 'p' && tok.v === v;

/** A (possibly schema-qualified) name at `i`: { parts, key, next } or null. Exact compare, no default-schema folding. */
function qname(toks, i) {
  const parts = [];
  let j = i;
  for (;;) {
    const t = toks[j];
    if (!t || (t.t !== 'w' && t.t !== 'i')) break;
    parts.push((t.t === 'w' ? t.v : t.v).toLowerCase());
    j += 1;
    if (isPunct(toks[j], '.')) { j += 1; continue; }
    break;
  }
  return parts.length ? { parts, key: parts.join('.'), last: parts[parts.length - 1], next: j } : null;
}

const CREATE_MODS = new Set(['OR', 'REPLACE', 'UNIQUE', 'TEMP', 'TEMPORARY', 'UNLOGGED', 'GLOBAL', 'LOCAL', 'CONCURRENTLY', 'MATERIALIZED', 'RECURSIVE']);

/**
 * What a migration file DOES, in token order: destructive events plus the creates and backfills that
 * can excuse them. Each event carries `pos` (token index) so "before" and "after" are real.
 * { destructive: [...], creates: [...], updates: [...], drops: [...] }
 */
function analyzeSql(text) {
  const toks = tokenize(text);
  const out = { destructive: [], creates: [], updates: [], dropIndexes: [] };
  let depth = 0;
  let alter = null; // the ALTER TABLE target of the statement being read
  for (let i = 0; i < toks.length; i += 1) {
    const tk = toks[i];
    if (isPunct(tk, '(')) depth += 1;
    else if (isPunct(tk, ')')) depth = Math.max(0, depth - 1);
    else if (isPunct(tk, ';')) { depth = 0; alter = null; }
    if (tk.t !== 'w') continue;
    if (tk.u === 'ALTER' && isWord(toks[i + 1], 'TABLE')) alter = readAlter(toks, i + 2);
    else if (tk.u === 'ALTER') readSetNotNull(toks, i, alter, out);
    else if (tk.u === 'ADD') readAddColumn(toks, i, alter, out);
    else if (tk.u === 'DROP') readDrop(toks, i, out);
    else if (tk.u === 'TRUNCATE') readTruncate(toks, i, out);
    else if (tk.u === 'CREATE') readCreate(toks, i, out);
    else if (tk.u === 'UPDATE' && depth === 0) readUpdate(toks, i, out);
  }
  return out;
}

function readAlter(toks, j) {
  let i = j;
  if (isWord(toks[i], 'IF') && isWord(toks[i + 1], 'EXISTS')) i += 2;
  if (isWord(toks[i], 'ONLY')) i += 1;
  const q = qname(toks, i);
  return q ? q.key : '';
}

function readSetNotNull(toks, i, alter, out) {
  let j = i + 1;
  if (isWord(toks[j], 'COLUMN')) j += 1;
  const col = qname(toks, j);
  if (!col) return;
  const k = col.next;
  if (isWord(toks[k], 'SET') && isWord(toks[k + 1], 'NOT') && isWord(toks[k + 2], 'NULL')) {
    out.destructive.push({ rule: 'set-notnull', line: toks[i].line, pos: i, table: alter || '', col: col.last });
  }
}

function readAddColumn(toks, i, alter, out) {
  if (!isWord(toks[i + 1], 'COLUMN')) return;
  let j = i + 2;
  if (isWord(toks[j], 'IF') && isWord(toks[j + 1], 'NOT') && isWord(toks[j + 2], 'EXISTS')) j += 3;
  const col = qname(toks, j);
  if (!col) return;
  const defn = [];
  let depth = 0;
  for (let k = col.next; k < toks.length; k += 1) {
    const t = toks[k];
    if (isPunct(t, '(')) depth += 1;
    else if (isPunct(t, ')')) { if (depth === 0) break; depth -= 1; } else if (depth === 0 && (isPunct(t, ',') || isPunct(t, ';'))) break;
    defn.push(t);
  }
  const has = (...seq) => defn.some((t, x) => seq.every((s, y) => isWord(defn[x + y], s)));
  // serial types and identity columns carry their own default (a sequence backfills every row).
  const implicit = defn.some((t) => isWord(t) && /^(?:SMALL|BIG)?SERIAL[248]?$/.test(t.u)) || has('GENERATED', 'ALWAYS', 'AS', 'IDENTITY') || has('GENERATED', 'BY', 'DEFAULT', 'AS', 'IDENTITY');
  if (has('NOT', 'NULL') && !has('DEFAULT') && !implicit) {
    out.destructive.push({ rule: 'add-notnull-no-default', line: toks[i].line, pos: i, table: alter || '' });
  }
}

function readDrop(toks, i, out) {
  if (isWord(toks[i + 1], 'COLUMN')) {
    out.destructive.push({ rule: 'drop-column', line: toks[i].line, pos: i });
    return;
  }
  if (isWord(toks[i + 1], 'TABLE')) {
    let j = i + 2;
    let ifExists = false;
    if (isWord(toks[j], 'IF') && isWord(toks[j + 1], 'EXISTS')) { ifExists = true; j += 2; }
    const q = qname(toks, j) || { parts: [], key: '', last: '', next: j }; // a templated name still drops
    out.destructive.push({ rule: 'drop-table', line: toks[i].line, pos: i, name: q, ifExists });
    return;
  }
  if (isWord(toks[i + 1], 'INDEX')) {
    let j = i + 2;
    if (isWord(toks[j], 'CONCURRENTLY')) j += 1;
    if (isWord(toks[j], 'IF') && isWord(toks[j + 1], 'EXISTS')) j += 2;
    const q = qname(toks, j);
    if (!q) return;
    const on = isWord(toks[q.next], 'ON') ? qname(toks, q.next + 1) : null;
    out.dropIndexes.push({ line: toks[i].line, pos: i, name: q.key, table: on ? on.key : '' });
  }
}

function readTruncate(toks, i, out) {
  let j = i + 1;
  if (isWord(toks[j], 'TABLE')) j += 1;
  if (isWord(toks[j], 'ONLY')) j += 1;
  if (isPunct(toks[j], '(')) return; // MySQL TRUNCATE(x, d) is a function
  const q = qname(toks, j) || { parts: [], key: '', last: '', next: j };
  out.destructive.push({ rule: 'truncate', line: toks[i].line, pos: i, name: q });
}

function readCreate(toks, i, out) {
  let j = i + 1;
  const mods = [];
  while (isWord(toks[j]) && CREATE_MODS.has(toks[j].u)) { mods.push(toks[j].u); j += 1; }
  const kind = toks[j] && toks[j].t === 'w' ? toks[j].u : '';
  if (!['TABLE', 'VIEW', 'INDEX'].includes(kind)) return;
  j += 1;
  let ifNotExists = false;
  if (isWord(toks[j], 'IF') && isWord(toks[j + 1], 'NOT') && isWord(toks[j + 2], 'EXISTS')) { ifNotExists = true; j += 3; }
  const q = qname(toks, j);
  if (!q) return;
  const rec = { kind: kind.toLowerCase(), key: q.key, pos: i, line: toks[i].line, plain: !ifNotExists && !mods.includes('TEMP') && !mods.includes('TEMPORARY'), table: '' };
  if (kind === 'INDEX') {
    for (let k = q.next; k < toks.length && !isPunct(toks[k], ';'); k += 1) {
      if (isWord(toks[k], 'ON')) { const on = qname(toks, k + (isWord(toks[k + 1], 'ONLY') ? 2 : 1)); if (on) rec.table = on.key; break; }
    }
  }
  out.creates.push(rec);
}

function readUpdate(toks, i, out) {
  let j = i + 1;
  if (isWord(toks[j], 'ONLY')) j += 1;
  const tbl = qname(toks, j);
  if (!tbl || !isWord(toks[tbl.next], 'SET')) return;
  const cols = new Set();
  let depth = 0;
  let expectCol = true;
  let where = 'none';
  for (let k = tbl.next + 1; k < toks.length; k += 1) {
    const t = toks[k];
    if (isPunct(t, ';')) break;
    if (isPunct(t, '(')) depth += 1;
    else if (isPunct(t, ')')) depth -= 1;
    if (depth > 0) continue;
    if (isWord(t, 'WHERE')) { where = whereKind(toks, k + 1); break; }
    if (expectCol && (t.t === 'w' || t.t === 'i')) {
      const q = qname(toks, k);
      if (q && isPunct(toks[q.next], '=')) { cols.add(q.last); k = q.next; expectCol = false; continue; }
    }
    if (isPunct(t, ',')) expectCol = true;
  }
  out.updates.push({ pos: i, table: tbl.key, cols, where });
}

/** The WHERE clause's meaning: `isnull:<col>` for exactly `<col> IS NULL`, otherwise `other`. */
function whereKind(toks, k) {
  const q = qname(toks, k);
  if (!q) return 'other';
  const a = toks[q.next];
  const b = toks[q.next + 1];
  const end = toks[q.next + 2];
  if (isWord(a, 'IS') && isWord(b, 'NULL') && (!end || isPunct(end, ';'))) return `isnull:${q.last}`;
  return 'other';
}

/** `SET NOT NULL` is excused only by an earlier unconditional (or `<col> IS NULL`) UPDATE of that column on the same table. */
function isBackfilled(an, ev) {
  if (!ev.table) return false;
  return an.updates.some((u) => u.pos < ev.pos && u.table === ev.table && u.cols.has(ev.col)
    && (u.where === 'none' || u.where === `isnull:${ev.col}`));
}

/** `ADD COLUMN ... NOT NULL` is excused only by an earlier plain CREATE TABLE of the same qualified name. */
function isOnNewTable(an, ev) {
  return Boolean(ev.table) && an.creates.some((c) => c.kind === 'table' && c.plain && c.pos < ev.pos && c.key === ev.table);
}

/** A dropped table is excused only when a LATER CREATE [MATERIALIZED] VIEW of the same qualified name rebuilds it. */
function isRecreatedAsView(an, ev) {
  return an.creates.some((c) => c.kind === 'view' && c.pos > ev.pos && c.key === ev.name.key);
}

/** A DROP INDEX is excused only when the same index is recreated later on the same qualified table. */
function isIndexRecreated(an, di) {
  return an.creates.some((c) => {
    if (c.kind !== 'index' || c.pos < di.pos || c.key !== di.name) return false;
    if (di.table) return c.table === di.table;
    // `DROP INDEX name` carries no table: the file must itself show the index on that table before the drop.
    return an.creates.some((p) => p.kind === 'index' && p.pos < di.pos && p.key === di.name && p.table === c.table && c.table);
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
  const code = String(text).replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*(?:--|#|\/\/).*$/gm, ' ');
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

module.exports = {
  scanHostText,
  changedScope, migrationNewness, gitNewFiles, HistoryNote, tokenize, analyzeSql, qname,
  isBackfilled, isOnNewTable, isRecreatedAsView, isIndexRecreated, NO_GIT,
};
