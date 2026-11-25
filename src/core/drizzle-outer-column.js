'use strict';
/**
 * Drizzle: an outer column inside a correlated subquery that renders without
 * its table name.
 *
 * drizzle-orm builds a single-table selection with `isSingleTable`, which
 * strips the table from every column interpolated straight into a selected
 * sql`` fragment (`.select({ x: sql`...` })`, `.returning({...})`; measured on
 * pg 0.36.4 and 0.45, sqlite 0.45). Inside a subquery that changes the
 * meaning of the name: `(SELECT count(*) FROM emails e2 WHERE e2.id =
 * ${emails.id})` renders `e2.id = "id"`, and `"id"` binds to the INNERMOST
 * table that has an `id` column, so the predicate compares e2.id with itself.
 * `.where()`, joins and `.orderBy()` qualify the column, so the same fragment
 * is correct there and the defect reads as working code.
 *
 * Certainty: a finding is an error only when a table the subquery reads (its
 * columns resolved through the repo's own pgTable / sqliteTable / mysqlTable
 * declarations) has a column with the interpolated column's SQL name. When the
 * subquery reads a table this cannot resolve, the result is a warning that
 * says so ("not checked"), never an error. A select with a join anywhere in
 * the chain (or `.$dynamic()`) renders qualified and is not judged.
 *
 * Reuses the logic of Merjax's selfcheck rule `unqualified-subquery-column`
 * (ccantynz/merjax.com PR 9894), re-expressed over text since this engine has
 * no TypeScript parser; same owner.
 */

const OPEN = '\u0001';
const CLOSE = '\u0002';
const TABLE_RE = /\b(?:pgTable|sqliteTable|mysqlTable)\s*\(\s*(['"])([^'"]+)\1\s*,\s*\{/g;
const SQL_TAG_RE = /\bsql\s*(?:<[^`;{}]*?>)?\s*`/g;
const SELECT_CALL_RE = /\.\s*(select|selectDistinct|selectDistinctOn|returning)\s*\(/g;
const JOIN_RE = /join$/i;

function skipLiteral(s, i) {
  const q = s[i];
  if (q === '\'' || q === '"') {
    for (let j = i + 1; j < s.length; j++) {
      if (s[j] === '\\') j++;
      else if (s[j] === q || s[j] === '\n') return j + 1;
    }
    return s.length;
  }
  if (q !== '`') return i;
  for (let j = i + 1; j < s.length; j++) {
    if (s[j] === '\\') j++;
    else if (s[j] === '$' && s[j + 1] === '{') j = skipBalanced(s, j + 1, '{', '}');
    else if (s[j] === '`') return j + 1;
  }
  return s.length;
}

/** Index of the closer matching the opener at s[i] (s.length if unbalanced). */
function skipBalanced(s, i, open, close) {
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    const k = skipLiteral(s, j);
    if (k !== j) { j = k - 1; continue; }
    if (s[j] === open) depth++;
    else if (s[j] === close && --depth === 0) return j;
  }
  return s.length;
}

/** Same-length copy with comments blanked (newlines kept, so offsets and lines hold). */
function maskComments(src) {
  const out = src.split('');
  for (let i = 0; i < src.length; i++) {
    const k = skipLiteral(src, i);
    if (k !== i) { i = k - 1; continue; }
    if (src[i] === '/' && src[i + 1] === '/') {
      for (; i < src.length && src[i] !== '\n'; i++) out[i] = ' ';
    } else if (src[i] === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? src.length : end + 2;
      for (; i < stop; i++) if (src[i] !== '\n') out[i] = ' ';
      i--;
    }
  }
  return out.join('');
}

function parseTemplate(s, bt) {
  let text = '';
  const spans = [];
  for (let i = bt + 1; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') { text += s.slice(i, i + 2); i++; continue; }
    if (c === '`') return { text, spans, end: i };
    if (c === '$' && s[i + 1] === '{') {
      const close = skipBalanced(s, i + 1, '{', '}');
      spans.push({ expr: s.slice(i + 2, close).trim(), at: text.length, pos: i + 2 });
      text += `${OPEN}${spans.length - 1}${CLOSE}`;
      i = close;
    } else text += c;
  }
  return null;
}

/** Top-level sql`` templates in s[from, to). A template nested inside another keeps its table, so it is skipped. */
function sqlTemplates(s, from, to) {
  const out = [];
  const re = new RegExp(SQL_TAG_RE.source, 'g');
  re.lastIndex = from;
  for (let m = re.exec(s); m && m.index < to; m = re.exec(s)) {
    const tpl = parseTemplate(s, m.index + m[0].length - 1);
    if (!tpl) break;
    out.push(tpl);
    re.lastIndex = tpl.end + 1;
  }
  return out;
}

/** Table var -> { name, columns: Map(prop -> sql name) } from every pgTable-like declaration. */
function schemaTables(files) {
  const found = new Map();
  for (const f of files) {
    const re = new RegExp(TABLE_RE.source, 'g');
    for (let m = re.exec(f.code); m; m = re.exec(f.code)) {
      const decl = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*[\w.]*$/.exec(f.code.slice(Math.max(0, m.index - 80), m.index));
      if (!decl) continue;
      const open = m.index + m[0].length - 1;
      const body = f.code.slice(open + 1, skipBalanced(f.code, open, '{', '}'));
      const columns = new Map();
      for (const p of body.matchAll(/(?:^|[,{\n])\s*([A-Za-z_$][\w$]*)\s*:\s*[\w.]+\s*(?:<[^()]*>)?\s*\(\s*(?:(['"])([^'"]*)\2)?/g)) {
        columns.set(p[1], p[3] || p[1]);
      }
      const prev = found.get(decl[1]);
      // Two declarations of one name with different columns: not resolvable.
      found.set(decl[1], prev && [...prev.columns].join() !== [...columns].join() ? null : { name: m[2], columns });
    }
  }
  const tables = new Map([...found].filter(([, v]) => v));
  const bySql = new Map();
  for (const [id, t] of tables) bySql.set(t.name, bySql.has(t.name) ? null : id);
  return { tables, bySql };
}

function subqueryRegions(text) {
  const regions = [];
  const stack = [];
  const sel = /\s*select\b/iy;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') { sel.lastIndex = i + 1; stack.push({ at: i, sub: sel.test(text) }); }
    else if (text[i] === ')') { const o = stack.pop(); if (o && o.sub) regions.push({ start: o.at, end: i }); }
  }
  for (const o of stack) if (o.sub) regions.push({ start: o.at, end: text.length });
  return regions;
}

function judgeTemplate(tpl, schema) {
  const { tables, bySql } = schema;
  const regions = subqueryRegions(tpl.text);
  const out = [];
  if (regions.length === 0) return out;
  tpl.spans.forEach((span) => {
    const m = /^(?:[A-Za-z_$][\w$]*\.)*([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)$/.exec(span.expr);
    if (!m || !tables.has(m[1])) return;
    const inside = regions.filter((r) => r.start < span.at && span.at < r.end);
    if (inside.length === 0) return;
    const outer = inside.reduce((a, b) => (a.end - a.start >= b.end - b.start ? a : b));
    const body = tpl.text.slice(outer.start, outer.end);
    const inner = new Set();
    let unresolved = null;
    let selfRead = false;
    for (const t of body.matchAll(/\b(?:from|join)\s+(?:\u0001(\d+)\u0002|"?([A-Za-z_]\w*)"?(\s*\()?)/gi)) {
      if (t[1] !== undefined) {
        const e = tpl.spans[Number(t[1])].expr;
        if (!tables.has(e)) unresolved = unresolved || `\${${e}}`;
        else if (e === m[1]) selfRead = true;
        else inner.add(e);
      } else if (t[3]) continue; // a set-returning function (jsonb_array_elements(...)) has no table columns of this name
      else if (bySql.get(t[2])) inner.add(bySql.get(t[2]));
      else unresolved = unresolved || t[2];
    }
    if (selfRead) return; // same table read unaliased: ambiguous either way, not judged
    const col = tables.get(m[1]).columns.get(m[2]) || m[2];
    const captured = [...inner].filter((id) => [...tables.get(id).columns.values()].includes(col));
    if (captured.length === 0 && !unresolved) return;
    out.push({ pos: span.pos, written: span.expr, outerTable: tables.get(m[1]).name, col, captured: captured.map((id) => tables.get(id).name), unresolved });
  });
  return out;
}

/** Whether Drizzle drops table names for this select/returning call at `open` (the index of its `(`). */
function rendersUnqualified(code, method, callStart, open) {
  if (method === 'returning') {
    const from = Math.max(code.lastIndexOf(';', callStart), 0);
    const below = code.slice(from, callStart);
    return !(/\.update\s*\(/.test(below) && /\.from\s*\(/.test(below));
  }
  let i = skipBalanced(code, open, '(', ')') + 1;
  for (const re = /\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/y; ; ) {
    re.lastIndex = i;
    const m = re.exec(code);
    if (!m) return true;
    if (JOIN_RE.test(m[1]) || m[1] === '$dynamic') return false;
    i = skipBalanced(code, re.lastIndex - 1, '(', ')') + 1;
  }
}

/** Named helpers whose body holds a sql`` template, so `select({ x: helper() })` can be followed. */
function fragmentIndex(files) {
  const index = new Map();
  for (const f of files) {
    const decls = [...f.code.matchAll(/^(?:export\s+)?(?:async\s+)?(?:function\s*\*?\s*|(?:const|let)\s+)([A-Za-z_$][\w$]*)/gm)];
    decls.forEach((d, k) => {
      const end = k + 1 < decls.length ? decls[k + 1].index : f.code.length;
      if (sqlTemplates(f.code, d.index, end).length === 0) return;
      const list = index.get(d[1]) || [];
      list.push({ file: f, from: d.index, to: end });
      index.set(d[1], list);
    });
  }
  return index;
}

function selectionTemplates(f, from, to, index, depth, seen) {
  const direct = sqlTemplates(f.code, from, to).map((tpl) => ({ f, tpl }));
  if (depth >= 2) return direct;
  const names = new Set(f.code.slice(from, to).match(/[A-Za-z_$][\w$]*/g) || []);
  for (const name of names) {
    if (seen.has(name)) continue;
    const hit = index.get(name);
    if (hit && hit.length === 1) {
      seen.add(name);
      direct.push(...selectionTemplates(hit[0].file, hit[0].from, hit[0].to, index, depth + 1, seen));
      continue;
    }
    // `const cols = buildColumns(...); db.select(cols)`: follow a local variable to its initializer.
    const local = new RegExp(`\\b(?:const|let|var)\\s+${name.replace(/\$/g, '\\$')}\\s*(?::[^=;]+)?=`).exec(f.code);
    if (local && f.code.slice(0, local.index).split('\n').length <= f.code.slice(0, from).split('\n').length) {
      seen.add(name);
      const start = local.index + local[0].length;
      const end = f.code.indexOf(';', start);
      direct.push(...selectionTemplates(f, start, end < 0 ? f.code.length : end, index, depth + 1, seen));
    }
  }
  return direct;
}

const lineAt = (code, pos) => code.slice(0, pos).split('\n').length;

/**
 * @param {{ path: string, content: string }[]} sources drizzle-importing JS/TS files
 * @returns {{ errors: object[], unresolved: object[], tableCount: number }}
 */
function findUnqualifiedSubqueryColumns(sources) {
  const files = sources.map((s) => ({ path: s.path, code: maskComments(s.content) }));
  const schema = schemaTables(files);
  const result = { errors: [], unresolved: [], tableCount: schema.tables.size };
  if (schema.tables.size === 0) return result;
  const index = fragmentIndex(files);
  const seen = new Set();
  for (const f of files) {
    const re = new RegExp(SELECT_CALL_RE.source, 'g');
    for (let m = re.exec(f.code); m; m = re.exec(f.code)) {
      const open = re.lastIndex - 1;
      if (!rendersUnqualified(f.code, m[1], m.index, open)) continue;
      const to = skipBalanced(f.code, open, '(', ')');
      for (const { f: tf, tpl } of selectionTemplates(f, open, to, index, 0, new Set())) {
        for (const j of judgeTemplate(tpl, schema)) {
          const key = `${tf.path}:${j.pos}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const line = lineAt(tf.code, j.pos);
          (j.captured.length ? result.errors : result.unresolved).push({ ...j, file: tf.path, line, method: m[1], usedAt: `${f.path}:${lineAt(f.code, m.index)}` });
        }
      }
    }
  }
  return result;
}

module.exports = { findUnqualifiedSubqueryColumns, maskComments, skipBalanced };
