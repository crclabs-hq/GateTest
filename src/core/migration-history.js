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

/** The current branch name, or '' when HEAD is detached or git cannot say. */
function currentBranch(run) {
  try { return String(run(['symbolic-ref', '--short', '-q', 'HEAD'])).trim(); } catch { return ''; /* error-ok — detached HEAD has no branch */ }
}

/**
 * Files git says are new or changed here: untracked, uncommitted, or past the default-branch merge-base.
 * `proven` says whether a file that is NOT in that set is proven APPLIED: it is when a default-branch base
 * resolved (the file is reachable from it) or when HEAD is provably the default branch (a branch named in the
 * shared default-branch list, src/core/diff-scope.js, with no base to compare). A shallow pull-request
 * checkout, a detached HEAD, or a feature branch with no base proves nothing: applied must be PROVEN.
 */
function gitNewFiles(root, config) {
  const ro = (config && config._runnerOptions) || {};
  const run = (args) => gitSync(args, { hosted: false, encoding: 'utf-8', cwd: root, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  const lines = (out) => String(out).split('\0').filter(Boolean);
  try {
    run(['rev-parse', '--is-inside-work-tree']);
  } catch {
    return { files: null, proven: false, reason: NO_GIT };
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
    return { files, proven: true, reason: `git judged them applied: committed on ${base.ref}, not added since its merge-base` };
  }
  const branch = currentBranch(run);
  const { DEFAULT_BRANCH_NAMES } = require('./diff-scope');
  if (branch && DEFAULT_BRANCH_NAMES.includes(branch)) {
    return { files, proven: true, reason: `HEAD is the default branch "${branch}" (no remote base to compare; judged by the shared default-branch name list), so what is committed is applied` };
  }
  const why = ro.incrementalSince
    ? `the --pr/--since base "${String(ro.incrementalSince).slice(0, 60)}" could not be resolved`
    : 'no default-branch base could be resolved and HEAD is not provably the default branch (a shallow pull-request checkout, a detached HEAD, or a feature branch with no base)';
  return { files, proven: false, reason: why };
}

/**
 * How to judge each migration file: { kind, isNew(rel), scope, reason, proven }.
 * `scope` is the set a diff run is limited to (null otherwise). When applied history cannot be PROVEN
 * (`kind: 'unproven'`) every file is judged new, as before this change: findings block, and one info note
 * says how to make history advisory.
 */
function migrationNewness(mod, config, projectRoot) {
  if (isHosted(config) || isHosted(mod)) return { kind: 'hosted', isNew: () => true, scope: null, reason: '', proven: true };
  const scope = changedScope(mod, config, projectRoot);
  if (scope) return { kind: 'diff', isNew: (r) => scope.has(r), scope, reason: '', proven: true };
  const g = gitNewFiles(projectRoot, config);
  if (g.files && g.proven) return { kind: 'git', isNew: (r) => g.files.has(r), scope: null, reason: g.reason, proven: true };
  return { kind: 'unproven', isNew: () => true, scope: null, reason: g.reason, proven: false };
}

/** Collects the destructive statements found in applied history: path -> rule -> count. */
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
          + 'or pass --since <base> / --pr <base>, or run with --diff.',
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

// ---------------------------------------------------------------------------------------------
// Comments
// ---------------------------------------------------------------------------------------------

const MAX_STEPS_PER_CHAR = 40;

class BudgetExceeded extends Error {}

/** Comments blanked, newlines kept (line numbers hold), in one linear pass: the line-oriented rules read this. */
function blankComments(text) {
  const n = text.length;
  const lastClose = text.lastIndexOf('*/');
  let out = '';
  let i = 0;
  let from = 0;
  const blank = (a, b) => { out += text.slice(from, a) + text.slice(a, b).replace(/[^\n]/g, ' '); from = b; };
  while (i < n) {
    const c = text[i];
    if (c === '-' && text[i + 1] === '-') {
      let e = text.indexOf('\n', i);
      if (e === -1) e = n;
      blank(i, e);
      i = e;
    } else if (c === '/' && text[i + 1] === '*' && i + 2 <= lastClose) {
      const e = text.indexOf('*/', i + 2) + 2;
      blank(i, e);
      i = e;
    } else i += 1;
  }
  return out + text.slice(from);
}

// ---------------------------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------------------------

// A string literal or quoted "identifier" that BEGINS with a destructive statement is that statement
// (an `EXECUTE '...'` body, a migration language's `execute("...")` in a .sql file), not data or a name.
const EMBEDDED_STATEMENT_RE = /^\s*(?:drop\s+table|truncate)\b/i;

// The dialect of a file is unknown, so it is read under every reading that matters and the destructive
// statements found are UNIONED: a false alarm is better than a false quiet.
//   standard  backslash is an ordinary character in a string; `--` always opens a comment.
//   mysql     backslash escapes the next character; `--` opens a comment only before whitespace / EOL.
const READINGS = [{ backslash: false, dashStrict: false }, { backslash: true, dashStrict: true }];

/**
 * SQL tokens (iterative, linear): { t: 'w' word | 'i' quoted identifier | 's' string | 'p' punctuation, v, u (upper), line, e }.
 * Comments are dropped and a string literal is one token, EXCEPT where the text would otherwise swallow code:
 * an unterminated quote, dollar quote or block comment is re-read from its opener as code, `/*! ... *\/` and
 * `/*M! ... *\/` (MySQL conditional comments) are code, and a string that begins with DROP TABLE / TRUNCATE
 * is a statement (`e: true`). Dollar-quoted bodies (DO blocks, function bodies) are code between `$$` marks.
 */
function tokenize(text, reading = READINGS[0]) {
  const out = [];
  const n = text.length;
  const lastClose = text.lastIndexOf('*/');
  const lastQuote = { "'": text.lastIndexOf("'"), '"': text.lastIndexOf('"'), '`': text.lastIndexOf('`') };
  const maxSteps = MAX_STEPS_PER_CHAR * n + 1000000;
  let steps = 0;
  let i = 0;
  let line = 1;
  let inCond = false;
  let embedEnd = -1; // end of an embedded statement string being read as code
  const spend = (k) => { steps += k; if (steps > maxSteps) throw new BudgetExceeded('tokenizer budget exceeded'); };
  const nl = (a, b) => { for (let k = a; k < b; k += 1) if (text.charCodeAt(k) === 10) line += 1; spend(b - a); };
  const push = (t, v, extra) => out.push({ t, v, line, ...(embedEnd >= 0 ? { e: true } : {}), ...extra });
  while (i < n) {
    if (embedEnd >= 0 && i >= embedEnd) { push('p', ';'); embedEnd = -1; }
    spend(1);
    const limit = embedEnd >= 0 ? embedEnd : n;
    const ch = text[i];
    if (ch === '\n') { line += 1; i += 1; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') { i += 1; continue; }
    if (ch === '-' && text[i + 1] === '-') {
      const c2 = i + 2 < n ? text.charCodeAt(i + 2) : 32;
      if (!reading.dashStrict || c2 <= 32) {
        let e = text.indexOf('\n', i);
        if (e === -1) e = n;
        spend(e - i);
        i = e;
        continue;
      }
    }
    if (ch === '/' && text[i + 1] === '*') {
      const cond = /^\/\*(?:M)?!\d*/i.exec(text.slice(i, i + 16));
      if (cond) { inCond = true; i += cond[0].length; continue; } // executable comment: its body is code
      if (i + 2 <= lastClose) {
        const e = text.indexOf('*/', i + 2) + 2;
        nl(i, e);
        i = e;
        continue;
      }
      push('p', '/'); // unterminated: read from the opener as code
      i += 1;
      continue;
    }
    if (inCond && ch === '*' && text[i + 1] === '/') { inCond = false; i += 2; continue; }
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = closeQuote(text, i, ch, limit, reading.backslash, lastQuote[ch], spend);
      if (end === -1) { push('p', ch); i += 1; continue; } // unterminated: re-read as code
      const body = text.slice(i + 1, end);
      const head = body.slice(0, 80).replace(/^[\s"'`]+/, ''); // a Python """...""" reads as doubled quotes
      if (ch !== '`' && EMBEDDED_STATEMENT_RE.test(head) && (ch === "'" || /\s/.test(body.slice(0, 80)))) {
        push('p', ';');
        embedEnd = end;
        i += 1;
        continue;
      }
      push(ch === "'" ? 's' : 'i', ch === "'" ? text.slice(i, end + 1) : body);
      nl(i, end + 1);
      i = end + 1;
      continue;
    }
    if (ch === '[') {
      const m = /^\[([A-Za-z_][\w ]*)\]/.exec(text.slice(i, i + 130));
      if (m) { push('i', m[1]); i += m[0].length; continue; }
    }
    if (ch === '$') {
      const m = /^\$([A-Za-z_]\w*)?\$/.exec(text.slice(i, i + 80));
      if (m) { push('p', '$$', { tag: m[1] || '' }); i += m[0].length; continue; }
    }
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_') {
      let j = i + 1;
      while (j < n) {
        const c = text[j];
        if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c === '_' || c === '$') j += 1;
        else break;
      }
      const v = text.slice(i, j);
      push('w', v, { u: v.toUpperCase() });
      spend(j - i);
      i = j;
      continue;
    }
    push('p', ch);
    i += 1;
  }
  if (embedEnd >= 0) push('p', ';');
  return out;
}

/** Index of the quote that closes the one at `i` (doubled quotes and, if asked, backslash escapes), or -1. */
function closeQuote(text, i, q, limit, backslash, lastIdx, spend) {
  if (lastIdx <= i) return -1;
  let j = i + 1;
  while (j < limit) {
    const c = text[j];
    if (backslash && c === '\\') { j += 2; continue; }
    if (c === q) {
      if (text[j + 1] === q && j + 1 < limit) { j += 2; continue; }
      spend(j - i);
      return j;
    }
    j += 1;
  }
  spend(limit - i);
  return -1;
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
    parts.push(t.v.toLowerCase());
    j += 1;
    if (isPunct(toks[j], '.')) { j += 1; continue; }
    break;
  }
  return parts.length ? { parts, key: parts.join('.'), last: parts[parts.length - 1], next: j } : null;
}

const CREATE_MODS = new Set(['OR', 'REPLACE', 'UNIQUE', 'TEMP', 'TEMPORARY', 'UNLOGGED', 'GLOBAL', 'LOCAL', 'CONCURRENTLY', 'MATERIALIZED', 'RECURSIVE']);
const ROUTINE_KINDS = new Set(['FUNCTION', 'PROCEDURE', 'TRIGGER', 'EVENT']);

/**
 * What a migration file DOES, in token order, under every reading, unioned: destructive events (each with
 * `excused`) and DROP INDEX events. An excuse is earned only by a TOP-LEVEL statement of the same file: not one inside a
 * DO block, a dollar-quoted body, a routine body, a conditional or an EXECUTE string.
 * { destructive: [{ rule, line, excused, ... }], dropIndexes: [{ line, excused, ... }] }
 */
function analyzeSql(text) {
  const merged = { destructive: new Map(), dropIndexes: new Map() };
  const keep = (map, key, ev) => {
    const prior = map.get(key);
    if (!prior) map.set(key, ev);
    else if (!ev.excused) map.set(key, { ...prior, ...ev, excused: false });
  };
  for (const reading of READINGS) {
    const an = analyzeTokens(tokenize(text, reading));
    for (const ev of an.destructive) keep(merged.destructive, `${ev.rule}:${ev.line}`, ev);
    for (const di of an.dropIndexes) keep(merged.dropIndexes, `${di.line}`, di);
  }
  return { destructive: [...merged.destructive.values()], dropIndexes: [...merged.dropIndexes.values()] };
}

function analyzeTokens(toks) {
  const out = { destructive: [], creates: [], updates: [], dropIndexes: [] };
  let depth = 0;
  let alter = null; // the ALTER TABLE target of the statement being read
  const tags = []; // open dollar quotes
  let routine = 0; // BEGIN/CASE nesting inside a routine body that has no dollar quote (MySQL)
  let routineOpen = false;
  let prev = null;
  for (let i = 0; i < toks.length; i += 1) {
    const tk = toks[i];
    if (tk.t === 'p') {
      if (tk.v === '(') depth += 1;
      else if (tk.v === ')') depth = Math.max(0, depth - 1);
      else if (tk.v === ';') { depth = 0; alter = null; } else if (tk.v === '$$') {
        if (tags.length && tags[tags.length - 1] === tk.tag) tags.pop(); else tags.push(tk.tag);
      }
      prev = tk;
      continue;
    }
    if (tk.t !== 'w') { prev = tk; continue; }
    const atStart = prev === null || isPunct(prev, ';');
    const top = atStart && tags.length === 0 && !routineOpen && !tk.e;
    if (routineOpen) routine = trackRoutine(toks, i, routine, () => { routineOpen = false; });
    if (tk.u === 'ALTER' && isWord(toks[i + 1], 'TABLE')) alter = readAlter(toks, i + 2);
    else if (tk.u === 'ALTER') readSetNotNull(toks, i, alter, out);
    else if (tk.u === 'ADD') readAddColumn(toks, i, alter, out);
    else if (tk.u === 'DROP') readDrop(toks, i, out);
    else if (tk.u === 'TRUNCATE') readTruncate(toks, i, out);
    else if (tk.u === 'CREATE') {
      readCreate(toks, i, out, top);
      if (top && startsRoutineWithBody(toks, i)) { routineOpen = true; routine = 0; }
    } else if (tk.u === 'UPDATE' && depth === 0) readUpdate(toks, i, out, top);
    prev = tk;
  }
  applyExcuses(out);
  return out;
}

/** CREATE [DEFINER=..] FUNCTION|PROCEDURE|TRIGGER|EVENT whose body opens with BEGIN before any `;` or `$$` (a MySQL body). */
function startsRoutineWithBody(toks, i) {
  let kind = false;
  for (let k = i + 1; k < toks.length && k < i + 240; k += 1) {
    const t = toks[k];
    if (isPunct(t, ';') || isPunct(t, '$$')) return false;
    if (!kind) {
      if (isWord(t, 'TABLE', 'VIEW', 'INDEX')) return false;
      if (t.t === 'w' && ROUTINE_KINDS.has(t.u)) kind = true;
    } else if (isWord(t, 'BEGIN')) return true;
  }
  return false;
}

function trackRoutine(toks, i, depth, close) {
  const tk = toks[i];
  let d = depth;
  if (tk.u === 'BEGIN' || tk.u === 'CASE') d += 1;
  else if (tk.u === 'END') {
    const nx = toks[i + 1];
    if (!isWord(nx, 'IF', 'LOOP', 'WHILE', 'REPEAT')) d -= 1;
  }
  if (d <= 0 && depth > 0) close();
  return d;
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
    out.destructive.push({ rule: 'set-notnull', line: toks[i].line, pos: i, table: alter || '', col: col.last, excused: false });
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
    else if (isPunct(t, ')')) { if (depth === 0) break; depth -= 1; } else if (depth === 0 && (isPunct(t, ',') || isPunct(t, ';') || isWord(t, 'ADD'))) break;
    defn.push(t);
  }
  const has = (...seq) => defn.some((t, x) => seq.every((s, y) => isWord(defn[x + y], s)));
  // serial types and identity columns carry their own default (a sequence backfills every row).
  const implicit = defn.some((t) => isWord(t) && /^(?:SMALL|BIG)?SERIAL[248]?$/.test(t.u)) || has('GENERATED', 'ALWAYS', 'AS', 'IDENTITY') || has('GENERATED', 'BY', 'DEFAULT', 'AS', 'IDENTITY');
  if (has('NOT', 'NULL') && !has('DEFAULT') && !implicit) {
    out.destructive.push({ rule: 'add-notnull-no-default', line: toks[i].line, pos: i, table: alter || '', excused: false });
  }
}

function readDrop(toks, i, out) {
  if (isWord(toks[i + 1], 'COLUMN')) {
    out.destructive.push({ rule: 'drop-column', line: toks[i].line, pos: i, excused: false });
    return;
  }
  if (isWord(toks[i + 1], 'TABLE')) {
    let j = i + 2;
    let ifExists = false;
    if (isWord(toks[j], 'IF') && isWord(toks[j + 1], 'EXISTS')) { ifExists = true; j += 2; }
    const q = qname(toks, j) || { parts: [], key: '', last: '', next: j }; // a templated name still drops
    out.destructive.push({ rule: 'drop-table', line: toks[i].line, pos: i, name: q, ifExists, excused: false });
    return;
  }
  if (isWord(toks[i + 1], 'INDEX')) {
    let j = i + 2;
    if (isWord(toks[j], 'CONCURRENTLY')) j += 1;
    if (isWord(toks[j], 'IF') && isWord(toks[j + 1], 'EXISTS')) j += 2;
    const q = qname(toks, j);
    if (!q) return;
    const on = isWord(toks[q.next], 'ON') ? qname(toks, q.next + 1) : null;
    out.dropIndexes.push({ line: toks[i].line, pos: i, name: q.key, table: on ? on.key : '', excused: false });
  }
}

function readTruncate(toks, i, out) {
  let j = i + 1;
  if (isWord(toks[j], 'TABLE')) j += 1;
  if (isWord(toks[j], 'ONLY')) j += 1;
  if (isPunct(toks[j], '(')) return; // MySQL TRUNCATE(x, d) is a function
  const q = qname(toks, j) || { parts: [], key: '', last: '', next: j };
  out.destructive.push({ rule: 'truncate', line: toks[i].line, pos: i, name: q, excused: false });
}

function readCreate(toks, i, out, top) {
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
  const rec = { kind: kind.toLowerCase(), key: q.key, pos: i, line: toks[i].line, top, plain: !ifNotExists && !mods.includes('TEMP') && !mods.includes('TEMPORARY'), table: '' };
  if (kind === 'INDEX') {
    for (let k = q.next; k < toks.length && k < q.next + 64 && !isPunct(toks[k], ';'); k += 1) {
      if (isWord(toks[k], 'CREATE')) break;
      if (isWord(toks[k], 'ON')) { const on = qname(toks, k + (isWord(toks[k + 1], 'ONLY') ? 2 : 1)); if (on) rec.table = on.key; break; }
    }
  }
  out.creates.push(rec);
}

function readUpdate(toks, i, out, top) {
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
    if (isPunct(t, ';') || (depth === 0 && isWord(t, 'UPDATE'))) break;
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
  out.updates.push({ pos: i, table: tbl.key, cols, where, top });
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

/**
 * Marks the events a TOP-LEVEL statement of the same file excuses, by Map lookup (linear in the file):
 *  - SET NOT NULL: an earlier UPDATE with no WHERE (or exactly `<col> IS NULL`) of that column on the same qualified table;
 *  - ADD COLUMN NOT NULL: an earlier plain CREATE TABLE of the same qualified name;
 *  - DROP TABLE: a LATER plain CREATE [MATERIALIZED] VIEW of the same qualified name;
 *  - DROP INDEX: the same index recreated later on the same qualified table.
 */
function applyExcuses(an) {
  const tables = new Map();
  const views = new Map();
  const indexes = new Map();
  for (const c of an.creates) {
    if (!c.top) continue;
    if (c.kind === 'table' && c.plain && !tables.has(c.key)) tables.set(c.key, c.pos);
    else if (c.kind === 'view' && c.plain) views.set(c.key, c.pos);
    else if (c.kind === 'index') {
      const per = indexes.get(c.key) || new Map();
      const t = per.get(c.table) || { first: c.pos, last: c.pos };
      t.last = c.pos;
      per.set(c.table, t);
      indexes.set(c.key, per);
    }
  }
  const backfill = new Map();
  for (const u of an.updates) {
    if (!u.top) continue;
    for (const col of u.cols) {
      const kind = u.where === 'none' ? 'none' : (u.where === `isnull:${col}` ? 'isnull' : '');
      const key = `${u.table}|${col}|${kind}`;
      if (kind && !backfill.has(key)) backfill.set(key, u.pos);
    }
  }
  const before = (m, key, pos) => m.has(key) && m.get(key) < pos;
  for (const ev of an.destructive) {
    if (ev.rule === 'set-notnull' && ev.table) {
      ev.excused = before(backfill, `${ev.table}|${ev.col}|none`, ev.pos) || before(backfill, `${ev.table}|${ev.col}|isnull`, ev.pos);
    } else if (ev.rule === 'add-notnull-no-default' && ev.table) ev.excused = before(tables, ev.table, ev.pos);
    else if (ev.rule === 'drop-table' && ev.name.key) ev.excused = views.has(ev.name.key) && views.get(ev.name.key) > ev.pos;
  }
  for (const di of an.dropIndexes) di.excused = indexRecreated(indexes.get(di.name), di);
}

function indexRecreated(per, di) {
  if (!per) return false;
  if (di.table) { const t = per.get(di.table); return Boolean(t) && t.last > di.pos; }
  // `DROP INDEX name` names no table: the file itself must show the index on a table before the drop AND on that table after it.
  if (per.size > 50) return false;
  for (const [table, t] of per) if (table && t.first < di.pos && t.last > di.pos) return true;
  return false;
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

module.exports = {
  scanHostText, blankComments, notCheckedFile, BudgetExceeded,
  changedScope, migrationNewness, gitNewFiles, HistoryNote, tokenize, analyzeSql, qname, NO_GIT,
};
