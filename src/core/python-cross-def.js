'use strict';
/**
 * Python proofs that need to see past one function: every place the REPO
 * names a function, and what it hands it. Used by python:sql-concat
 * (src/core/python-sql-safety.js) for two shapes on django @b3f4d83
 * (verdicts on main a4056b18, 2026-10-24):
 *
 *   literal-only parameter
 *       def _get_postgis_func(self, func):
 *           cursor.execute("SELECT %s()" % func)
 *     (gis/db/backends/postgis/operations.py:334-341; spatialite twin :153-161)
 *     where every call anywhere in the repo passes a string literal for
 *     `func`: `self._get_postgis_func("postgis_lib_version")`.
 *
 *   quote_name dict, one method away
 *       test_db_params = {"dbname": self.connection.ops.quote_name(name), …}
 *       self._execute_create_test_db(cursor, test_db_params, keepdb)
 *       cursor.execute("DROP DATABASE %(dbname)s" % test_db_params)
 *     (db/backends/base/creation.py:222-253, mysql/creation.py:34-55,
 *     postgresql/creation.py:65-83) where the dict is passed to a method
 *     before the sink, so the proof must show no definition of that method,
 *     anywhere in the repo, can change what the dict holds.
 *
 * The repo view is `repo.texts()` (src/core/caller-index.js
 * `readProjectTexts`: every non-test text file, vendored and built trees
 * included, `blind` when anything could not be read; tests are left out as
 * the perf:event-cleanup caller index leaves them out — a test's patch or
 * call runs under the test runner, not in what ships). A name is
 * ACCOUNTED FOR only when every occurrence of it, in every text file, is a
 * `def NAME(` header or a call `NAME(` / `X.NAME(` in Python code. A mention
 * in any other file type, inside a Python string or comment (`getattr(self,
 * "NAME")` looks like that), as a bare reference (`f = self.NAME`), an
 * assignment, or a decorated definition answers "not proven", and the rule
 * fires. Callers outside the repo are not seen; that is why the literal-only
 * proof is limited to `_private` functions, whose name says no one outside
 * calls them.
 */

const { stripPythonStringsAndComments, splitTopLevel } = require('./source-strip');

const IDENT_RE = /^[A-Za-z_]\w*$/;
const STRING_LITERAL_RE = /^[rRbBuU]{0,2}(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')$/;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const indentOf = (line) => /^\s*/.exec(line)[0].length;

/** Index of the bracket closing the one opened at `open` in `text`, or -1. */
function closing(text, open) {
  let depth = 0;
  for (let k = open; k < text.length; k += 1) {
    if ('([{'.includes(text[k])) depth += 1;
    else if (')]}'.includes(text[k]) && --depth === 0) return k;
  }
  return -1;
}

/** Per-run cache on the repo object: masked text of a Python source. */
function maskedOf(repo, src) {
  if (!repo._pyMasked) repo._pyMasked = new Map();
  if (!repo._pyMasked.has(src.file)) repo._pyMasked.set(src.file, stripPythonStringsAndComments(src.text));
  return repo._pyMasked.get(src.file);
}

/** Top-level pieces of an argument list (masked and raw, same offsets). */
function splitArgs(masked, raw) {
  const pieces = splitTopLevel(masked, ',');
  const out = [];
  let at = 0;
  for (const p of pieces) {
    const start = masked.indexOf(p, at);
    out.push({ masked: p.trim(), raw: raw.slice(start, start + p.length).trim() });
    at = start + p.length;
  }
  return out.filter((a) => a.masked !== '' || a.raw !== '');
}

/**
 * Is the def on the line starting at `lineStart` decorated? The nearest
 * earlier non-blank line indented no deeper than the def starts with `@`
 * (a decorator's continuation lines are indented deeper, so a multi-line
 * `@cache(\n    maxsize=1)` is found too). A decorator can wrap the function
 * in anything, so a decorated definition is never proven.
 */
function isDecorated(masked, lineStart) {
  const lines = masked.slice(0, lineStart).split('\n');
  const defIndent = indentOf(masked.slice(lineStart, masked.indexOf('\n', lineStart) === -1 ? undefined : masked.indexOf('\n', lineStart)));
  for (let k = lines.length - 2; k >= 0; k -= 1) {
    if (!lines[k].trim()) continue;
    if (indentOf(lines[k]) > defIndent) continue;
    return /^\s*@/.test(lines[k]);
  }
  return false;
}

/**
 * Every occurrence of `name` in the repo, classified, or null when any
 * occurrence is not a plain definition or call in Python code.
 * @returns {{defs: Array, calls: Array}|null}
 */
function nameSites(repo, name) {
  if (!repo || typeof repo.texts !== 'function') return null;
  if (!repo._pySites) repo._pySites = new Map();
  if (repo._pySites.has(name)) return repo._pySites.get(name);
  const { sources, blind } = repo.texts();
  let answer = blind ? null : { defs: [], calls: [] };
  const word = new RegExp(`(?<![\\w])${escapeRe(name)}(?![\\w])`, 'g');
  for (const src of blind ? [] : sources) {
    word.lastIndex = 0;
    if (!word.test(src.text)) continue;
    if (!/\.pyi?$/.test(src.rel)) { answer = null; break; }
    const masked = maskedOf(repo, src);
    word.lastIndex = 0;
    let m;
    while (answer && (m = word.exec(src.text)) !== null) {
      const at = m.index;
      if (masked.slice(at, at + name.length) !== name) { answer = null; break; }
      const before = masked.slice(Math.max(0, at - 200), at);
      const after = masked.slice(at + name.length);
      if (/(?:^|[^\w.])def\s+$/.test(before)) {
        const lineStart = masked.lastIndexOf('\n', at) + 1;
        if (isDecorated(masked, lineStart)) { answer = null; break; }
        const open = at + name.length + (/^\s*/.exec(after)[0].length);
        if (masked[open] !== '(') { answer = null; break; }
        answer.defs.push({ src, masked, at: lineStart, open });
        continue;
      }
      const call = /^\s*\(/.exec(after);
      if (!call) { answer = null; break; }
      const recv = /(?:(\bsuper\s*\(\s*\))|([A-Za-z_][\w]*(?:\s*\.\s*[A-Za-z_]\w*)*))\s*\.\s*$/.exec(before);
      if (!recv && /\.\s*$/.test(before)) { answer = null; break; }
      const open = at + name.length + call[0].length - 1;
      const close = closing(masked, open);
      if (close === -1) { answer = null; break; }
      const receiver = recv ? (recv[1] ? 'super()' : recv[2].replace(/\s+/g, '')) : null;
      answer.calls.push({ src, receiver, args: splitArgs(masked.slice(open + 1, close), src.text.slice(open + 1, close)) });
    }
    if (!answer) break;
  }
  repo._pySites.set(name, answer);
  return answer;
}

/** Parameters of the def whose `(` is at `open` in `masked`: [{name, default, kind}] or null. */
function defParams(masked, open) {
  const close = closing(masked, open);
  if (close === -1) return null;
  const out = [];
  let kind = 'positional';
  for (const piece of splitTopLevel(masked.slice(open + 1, close), ',')) {
    const p = piece.trim();
    if (!p) continue;
    if (p === '/') continue;
    if (p === '*') { kind = 'keyword'; continue; }
    if (p.startsWith('**')) return null;
    if (p.startsWith('*')) { kind = 'keyword'; continue; }
    const n = /^([A-Za-z_]\w*)\s*(?::[^=]*)?(=)?/.exec(p);
    if (!n) return null;
    out.push({ name: n[1], hasDefault: Boolean(n[2]), kind });
  }
  return out;
}

/**
 * The raw argument a call passes for parameter `index` of a def whose first
 * parameter is `self`/`cls` when `bound`. Null when it cannot be told: a
 * `*`/`**` unpacking, a missing argument, a keyword the def may also take
 * positionally.
 */
function argumentFor(call, param, index, bound) {
  if (call.args.some((a) => /^\*/.test(a.masked))) return null;
  const positional = call.args.filter((a) => !/^[A-Za-z_]\w*\s*=(?!=)/.test(a.masked));
  const keyword = call.args.find((a) => new RegExp(`^${escapeRe(param)}\\s*=(?!=)`).test(a.masked));
  const selfCall = call.receiver === 'self' || call.receiver === 'cls' || call.receiver === 'super()';
  // A call on any other receiver may be bound (`obj.m(x)`) or unbound
  // (`Cls.m(obj, x)`): both positions must hold a literal.
  const indexes = !bound ? [index] : selfCall ? [index - 1] : [index - 1, index];
  if (keyword) return positional.length > Math.min(...indexes) ? null : [keyword.raw.replace(/^[A-Za-z_]\w*\s*=\s*/, '')];
  const found = indexes.filter((k) => k >= 0 && k < positional.length).map((k) => positional[k].raw);
  return found.length === indexes.filter((k) => k >= 0).length ? found : null;
}

/**
 * literal-only parameter: is `param` — a parameter of the `_private`
 * function whose def opens at `defOpen` (masked line `defLine` of the file
 * under scan) — given a string literal by EVERY call in the repo?
 */
function paramIsAlwaysLiteral(repo, fnName, param) {
  if (!/^_[A-Za-z]/.test(fnName) || /^__.*__$/.test(fnName)) return false;
  const sites = nameSites(repo, fnName);
  if (!sites || sites.calls.length === 0) return false;
  // Every definition of the name must take `param` at the same position:
  // a call is proven against the one signature all of them share.
  let index = null;
  let bound = null;
  for (const d of sites.defs) {
    const params = defParams(d.masked, d.open);
    if (!params) return false;
    const k = params.findIndex((p) => p.name === param);
    if (k === -1 || params[k].kind !== 'positional' || params[k].hasDefault) return false;
    const b = params.length > 0 && (params[0].name === 'self' || params[0].name === 'cls');
    if (index === null) { index = k; bound = b; } else if (index !== k || bound !== b) return false;
  }
  if (index === null) return false;
  return sites.calls.every((c) => {
    const args = argumentFor(c, param, index, bound);
    return Boolean(args) && args.every((a) => STRING_LITERAL_RE.test(a));
  });
}

/** Lines of the def body that opens at masked offset `lineStart` (the def line). */
function defBody(masked, lineStart) {
  const lines = masked.slice(lineStart).split('\n');
  const head = indentOf(lines[0]);
  let k = 0;
  while (k < lines.length && !/:\s*$/.test(lines[k])) k += 1;
  const body = [];
  for (let j = k + 1; j < lines.length; j += 1) {
    if (lines[j].trim() && indentOf(lines[j]) <= head) break;
    body.push(lines[j]);
  }
  return body;
}

/**
 * Does every definition of `method` in the repo leave the dict it receives
 * as positional argument `argIndex` (of a bound call) untouched? Inside each
 * body, the parameter may only be read: the right operand of `%`, a
 * subscript read `p[...]` (not assigned, deleted or augmented), or passed on
 * at the same position to `super().<method>(…)`. Anything else — an
 * attribute (`p.update`), a bare pass to another call, an alias — and the
 * answer is no.
 */
function methodNeverMutatesArg(repo, method, argIndex) {
  const sites = nameSites(repo, method);
  if (!sites || sites.defs.length === 0) return false;
  for (const d of sites.defs) {
    const params = defParams(d.masked, d.open);
    if (!params || !params[0] || (params[0].name !== 'self' && params[0].name !== 'cls')) return false;
    const p = params[argIndex + 1];
    if (!p || p.kind !== 'positional') return false;
    const id = escapeRe(p.name);
    const use = new RegExp(`(?<![\\w.])${id}(?!\\w)`, 'g');
    for (const line of defBody(d.masked, d.at)) {
      let m;
      use.lastIndex = 0;
      while ((m = use.exec(line)) !== null) {
        const before = line.slice(0, m.index);
        const after = line.slice(m.index + p.name.length);
        if (/%\s*$/.test(before) && /^\s*(?:\)|,|$)/.test(after)) continue; // "…" % p
        const sub = /^\s*\[[^\]]*\]/.exec(after);
        if (sub && !/^\s*(?:\/\/|\*\*|>>|<<|[-+*/%&|^@])?=(?!=)/.test(after.slice(sub[0].length)) && !/\bdel\s+$/.test(before)) continue; // p[...] read
        const sup = new RegExp(`super\\s*\\(\\s*\\)\\s*\\.\\s*${escapeRe(method)}\\s*\\(([^()]*)$`).exec(before);
        if (sup && /^\s*(?:,|\))/.test(after)) {
          const pos = splitTopLevel(sup[1], ',').length - 1;
          if (pos === argIndex) continue;
        }
        return false;
      }
    }
  }
  return true;
}

module.exports = { nameSites, paramIsAlwaysLiteral, methodNeverMutatesArg, defParams, closingBracket: closing, STRING_LITERAL_RE, IDENT_RE };
