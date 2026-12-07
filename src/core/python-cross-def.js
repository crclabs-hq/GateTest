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

const OPEN_PAREN_RE = /\s*\(/y;

/**
 * The repo files that mention `name` as a whole word. The first few names
 * of a run are found with a plain substring scan (a few ms each on django);
 * past FIRST_SCANS names the run builds one identifier index instead, so a
 * repo with hundreds of `_private` sinks pays one tokenising pass, not
 * hundreds of whole-repo scans (review of #6980: ~14 ms per name before).
 */
const FIRST_SCANS = 32;
function filesNaming(repo, name) {
  const { sources } = repo.texts();
  repo._pyScans = (repo._pyScans || 0) + 1;
  if (repo._pyScans > FIRST_SCANS || repo._pyIndex) return (identifierIndex(repo).get(name) || []).map((k) => sources[k]);
  const word = new RegExp(`(?<![\\w])${escapeRe(name)}(?![\\w])`);
  return sources.filter((src) => src.text.includes(name) && word.test(src.text));
}

/** Which files of the repo view mention each identifier: one tokenising pass per run. */
function identifierIndex(repo) {
  if (repo._pyIndex) return repo._pyIndex;
  const index = new Map();
  const { sources } = repo.texts();
  sources.forEach((src, k) => {
    const seen = new Set();
    for (const m of src.text.matchAll(/[A-Za-z_]\w*/g)) {
      if (seen.has(m[0])) continue;
      seen.add(m[0]);
      const list = index.get(m[0]);
      if (list) list.push(k); else index.set(m[0], [k]);
    }
  });
  repo._pyIndex = index;
  return index;
}

// Outside input a computed attribute name can come from.
const INPUT_RE = /\brequest\b|\binput\s*\(|\bsys\s*\.\s*argv\b|\bos\s*\.\s*environ\b|\bos\s*\.\s*getenv\b|\.\s*(?:GET|POST|COOKIES|META|args|form|values|json|params|query_params|data|headers)\b/;

const DYNAMIC_RE = /\b(?:getattr|hasattr|setattr|delattr|methodcaller|attrgetter|__getattribute__)\s*\(|\b__dict__\s*\[/g;

/**
 * Every place repo Python code names an attribute by a value computed at run
 * time: `getattr(x, <expr>)`, `hasattr`, `operator.methodcaller(<expr>, …)`,
 * `attrgetter(<expr>)`, `x.__getattribute__(<expr>)`, `x.__dict__[<expr>]`,
 * where <expr> is not one string literal. Each record keeps the literal
 * FRAGMENTS of the expression (format holes split them) and whether the
 * result is called on the spot. One pass per run.
 */
function dynamicLookups(repo) {
  if (repo._pyDynamic) return repo._pyDynamic;
  const out = [];
  for (const src of repo.texts().sources) {
    if (!/\.pyi?$/.test(src.rel) || !/getattr|hasattr|setattr|delattr|methodcaller|attrgetter|__getattribute__|__dict__/.test(src.text)) continue;
    const masked = maskedOf(repo, src);
    for (const m of masked.matchAll(DYNAMIC_RE)) {
      const open = m.index + m[0].length - 1;
      const close = closing(masked, open);
      if (close === -1) { out.push({ src, fragments: [], called: true }); continue; }
      const args = splitArgs(masked.slice(open + 1, close), src.text.slice(open + 1, close));
      const isSubscript = masked[open] === '[';
      const nameArg = isSubscript || /methodcaller|attrgetter|__getattribute__/.test(m[0]) ? args[0] : args[1];
      if (!nameArg || STRING_LITERAL_RE.test(nameArg.raw)) continue;
      const fragments = [];
      for (const lit of nameArg.raw.matchAll(/[rRbBuUfF]{0,2}(?:"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)')/g)) {
        // A %-format or {} hole splits a literal into separate fragments.
        for (const piece of (lit[1] ?? lit[2]).split(/%(?:\([^)]*\))?[-#0 +]*\d*(?:\.\d+)?[sdrifeEgGxXoc%]|\{[^{}]*\}/)) if (piece) fragments.push(piece);
      }
      const after = masked.slice(close + 1, close + 40);
      // The object looked up on: getattr's first argument, the `x` of
      // `x.__getattribute__(` / `x.__dict__[`; none for methodcaller/attrgetter.
      let receiver = null;
      if (/getattr|hasattr|setattr|delattr/.test(m[0]) && args[0]) receiver = args[0].masked;
      else if (/__getattribute__|__dict__/.test(m[0])) receiver = (/([A-Za-z_]\w*)\s*\.\s*$/.exec(masked.slice(Math.max(0, m.index - 80), m.index)) || [])[1] || null;
      const lineStart = masked.lastIndexOf('\n', m.index) + 1;
      // Is the name chosen by a request or other outside input — in the
      // expression itself, or in a name bound from one within the 40 lines
      // before it (`name = request.GET["m"]`; review of #6980 round 2, py8)?
      let fromInput = INPUT_RE.test(nameArg.raw);
      if (!fromInput && /^[A-Za-z_]\w*$/.test(nameArg.masked)) {
        const window = src.text.slice(Math.max(0, src.text.lastIndexOf('\n', Math.max(0, m.index - 4000))), m.index);
        fromInput = new RegExp(`(?<![\\w.])${escapeRe(nameArg.masked)}\\s*=(?!=)[^\\n]*(?:${INPUT_RE.source})`).test(window.split('\n').slice(-40).join('\n'));
      }
      out.push({ src, fragments, receiver, fromInput, inClass: enclosingClass(masked, lineStart), called: /^\s*\(/.test(after) || /methodcaller|attrgetter/.test(m[0]) });
    }
  }
  repo._pyDynamic = out;
  return out;
}

/**
 * Could a computed attribute name reach `name`, defined in `defSrc` by
 * class `className`? Yes when (a) anywhere in the repo, every string
 * fragment of a computed name is a piece of `name` (`getattr(self, "_get_" +
 * kind)`, `methodcaller("_get" + "_func", x)`), or (b) a computed name is
 * called on the spot (`getattr(obj, request.GET["m"])(…)`, any
 * methodcaller/attrgetter of one) in the defining file or in any file that
 * names the class or imports the defining module — the files that can hold
 * an instance by name. Review of #6980: the literal-only proof could not see
 * a call that never spells the name.
 */
function dynamicallyReachable(repo, name, defSrc, className) {
  const moduleName = defSrc.rel.replace(/\.pyi?$/, '').split('/').pop();
  const classRe = className ? new RegExp(`(?<![\\w])${escapeRe(className)}(?![\\w])`) : null;
  const importRe = new RegExp(`\\bimport\\b[^\\n]*(?<![\\w])${escapeRe(moduleName)}(?![\\w])|(?<![\\w])${escapeRe(moduleName)}\\s+import\\b`);
  // One answer per FILE, not per lookup: a file can hold thousands of them.
  const answers = new Map();
  const holder = (src) => {
    if (!answers.has(src)) answers.set(src, src === defSrc || (classRe !== null && classRe.test(src.text)) || importRe.test(src.text));
    return answers.get(src);
  };
  return computedNameCouldBe(repo, name, className) || dynamicLookups(repo).some((d) => d.called && holder(d.src));
}

/**
 * (a) alone: does any computed attribute name in the repo — including a
 * `setattr`/`delattr` that could REPLACE the function — consist only of
 * pieces of `name`?
 */
function computedNameCouldBe(repo, name, className = null) {
  return dynamicLookups(repo).some((d) => d.fragments.length > 0 && d.fragments.every((f) => name.includes(f))
    && !selfLookupCannotReach(repo, d, className));
}

/**
 * A lookup on `self`/`cls` inside class C reaches only objects of C's
 * hierarchy: it cannot reach a method of class D unless C is D, one
 * inherits from the other, or some class in the repo inherits from both (a
 * mixin). Every other receiver, an unknown class, or an unknown D: it can.
 * (django forms/widgets.py:233 `getattr(self, "_" + name)` in `Media` cannot
 * reach `PostGISOperations._get_postgis_func`.)
 */
function selfLookupCannotReach(repo, lookup, className) {
  if (!className || !lookup.inClass || !/^\s*(?:self|cls)\s*$/.test(lookup.receiver || '')) return false;
  const c = lookup.inClass;
  if (c === className) return false;
  const anc = classAncestry(repo);
  if (anc.get(c)?.has(className) || anc.get(className)?.has(c)) return false;
  for (const set of anc.values()) if (set.has(c) && set.has(className)) return false;
  return true;
}

/** Every class name in the repo's Python → itself plus all its ancestors (simple names, merged by name). One pass per run. */
function classAncestry(repo) {
  if (repo._pyAncestry) return repo._pyAncestry;
  const bases = new Map();
  for (const src of repo.texts().sources) {
    if (!/\.pyi?$/.test(src.rel) || !/\bclass\b/.test(src.text)) continue;
    for (const m of maskedOf(repo, src).matchAll(/^[^\S\n]*class\s+([A-Za-z_]\w*)\s*(?:\(([^)]*)\))?\s*:/gm)) {
      const list = (m[2] || '').split(',').map((b) => b.trim()).filter((b) => b && !b.includes('=')).map((b) => b.split('.').pop().replace(/\[.*$/, ''));
      if (!bases.has(m[1])) bases.set(m[1], new Set());
      for (const b of list) bases.get(m[1]).add(b);
    }
  }
  const anc = new Map();
  const visit = (n, seen) => {
    if (anc.has(n)) return anc.get(n);
    const out = new Set([n]);
    seen.add(n);
    for (const b of bases.get(n) || []) if (!seen.has(b)) for (const a of visit(b, seen)) out.add(a);
    seen.delete(n);
    anc.set(n, out);
    return out;
  };
  for (const n of bases.keys()) visit(n, new Set());
  repo._pyAncestry = anc;
  return anc;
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
  const { blind } = repo.texts();
  let answer = blind ? null : { defs: [], calls: [] };
  const word = new RegExp(`(?<![\\w])${escapeRe(name)}(?![\\w])`, 'g');
  for (const src of blind ? [] : filesNaming(repo, name)) {
    if (!/\.pyi?$/.test(src.rel)) { answer = null; break; }
    const masked = maskedOf(repo, src);
    word.lastIndex = 0;
    let m;
    while (answer && (m = word.exec(src.text)) !== null) {
      const at = m.index;
      if (masked.slice(at, at + name.length) !== name) { answer = null; break; }
      const before = masked.slice(Math.max(0, at - 200), at);
      OPEN_PAREN_RE.lastIndex = at + name.length;
      const call = OPEN_PAREN_RE.exec(masked);
      if (/(?:^|[^\w.])def\s+$/.test(before)) {
        const lineStart = masked.lastIndexOf('\n', at) + 1;
        if (isDecorated(masked, lineStart) || !call) { answer = null; break; }
        answer.defs.push({ src, masked, at: lineStart, open: at + name.length + call[0].length - 1 });
        continue;
      }
      if (!call) { answer = null; break; }
      const recv = /(?:(\bsuper\s*\(\s*\))|([A-Za-z_][\w]*(?:\s*\.\s*[A-Za-z_]\w*)*))\s*\.\s*$/.exec(before);
      if (!recv && /\.\s*$/.test(before)) { answer = null; break; }
      const open = at + name.length + call[0].length - 1;
      const close = closing(masked, open);
      if (close === -1) { answer = null; break; }
      const receiver = recv ? (recv[1] ? 'super()' : recv[2].replace(/\s+/g, '')) : null;
      answer.calls.push({ src, at, receiver, args: splitArgs(masked.slice(open + 1, close), src.text.slice(open + 1, close)) });
    }
    if (!answer) break;
  }
  repo._pySites.set(name, answer);
  return answer;
}

/**
 * The name of the innermost class whose body holds the line starting at
 * `lineStart` (through any enclosing defs), or null at module level. Reads
 * upward from that line only, never past the first enclosing class header.
 */
function enclosingClass(masked, lineStart) {
  let indent = indentOf(masked.slice(lineStart, lineStart + 200));
  let end = lineStart - 1;
  while (end > 0 && indent > 0) {
    const start = masked.lastIndexOf('\n', end - 1) + 1;
    const line = masked.slice(start, end);
    end = start - 1;
    if (!line.trim() || indentOf(line) >= indent) continue;
    const c = /^\s*class\s+([A-Za-z_]\w*)/.exec(line);
    if (c) return c[1];
    indent = indentOf(line);
  }
  return null;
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

/** Verify every def in `sites` takes `param` at the same positional index/boundness with no default. */
function sharedParamSpec(sites, param) {
  let index = null, bound = null;
  for (const d of sites.defs) {
    const params = defParams(d.masked, d.open);
    const k = params ? params.findIndex((p) => p.name === param) : -1;
    if (k === -1 || params[k].kind !== 'positional' || params[k].hasDefault) return null;
    const b = params[0].name === 'self' || params[0].name === 'cls';
    if (index === null) { index = k; bound = b; } else if (index !== k || bound !== b) return null;
  }
  return index === null ? null : { index, bound };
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
  const spec = sharedParamSpec(sites, param);
  if (!spec || sites.defs.some((d) => dynamicallyReachable(repo, fnName, d.src, enclosingClass(d.masked, d.at)))) return false;
  // A method name chosen by outside input and called anywhere in the repo
  // (`getattr(connection.ops, request.GET["m"])(…)`, py8) can reach any
  // method of any object that code holds: no literal-only proof stands.
  if (dynamicLookups(repo).some((d) => d.fromInput && d.called)) return false;
  return sites.calls.every((c) => {
    const args = argumentFor(c, param, spec.index, spec.bound);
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
function methodNeverMutatesArg(repo, method, argIndex, className = null) {
  const sites = nameSites(repo, method);
  if (!sites || sites.defs.length === 0 || computedNameCouldBe(repo, method, className)) return false;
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

const DDL_SUFFIX_CALL_RE = /^self\s*\.\s*(_?(?:sql_table_creation_suffix|get_database_create_suffix|[a-z_]*creation_suffix|[a-z_]*create_suffix))\s*\(/;

function isDdlSuffixHelperCall(expr, repo, className) {
  const e = expr.trim();
  if (e === '""' || e === "''") return true;
  const m = repo && !INPUT_RE.test(e) && DDL_SUFFIX_CALL_RE.exec(e);
  const sites = m && closing(e, m[0].length - 1) === e.length - 1 && nameSites(repo, m[1]);
  return Boolean(sites && sites.defs.length > 0 && !computedNameCouldBe(repo, m[1], className)
    && sites.defs.every((d) => !INPUT_RE.test(defBody(d.masked, d.at).join('\n'))));
}

function dictParamAlwaysQuoted(lines, at, ident, keys, repo, opts, helpers) {
  const masked = repo && keys.length > 0 ? helpers.maskedLinesOf(lines) : null;
  const scope = masked && helpers.scopeOf(masked, at);
  const def = scope && scope.defLine >= 0 && /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(masked[scope.defLine]);
  const fnName = def && /^_[A-Za-z]/.test(def[1]) && !/^__.*__$/.test(def[1]) ? def[1] : null;
  const selfB = fnName ? helpers.bindingSites(masked, scope, ident) : [];
  const sites = selfB.length === 1 && selfB[0] === scope.defLine ? nameSites(repo, fnName) : null;
  const spec = sites && sites.defs.length > 0 && sites.calls.length > 0 ? sharedParamSpec(sites, ident) : null;
  if (!spec || sites.defs.some((d) => dynamicallyReachable(repo, fnName, d.src, enclosingClass(d.masked, d.at)))
    || dynamicLookups(repo).some((d) => d.fromInput && d.called)
    || (spec.bound && !methodNeverMutatesArg(repo, fnName, spec.index - 1, helpers.classOf(masked, scope.defLine)))) return false;
  let rootCalls = 0;
  for (const c of sites.calls) {
    const args = argumentFor(c, ident, spec.index, spec.bound);
    if (!args || args.length === 0) return false;
    const cLines = c.src.text.split('\n'), cMasked = maskedOf(repo, c.src).split('\n');
    const cIdx = c.src.text.slice(0, c.at).split('\n').length - 1, cScope = helpers.scopeOf(cMasked, cIdx);
    if (c.receiver === 'super()') {
      const inOv = cScope.defLine >= 0 && new RegExp(`^\\s*(?:async\\s+)?def\\s+${escapeRe(fnName)}\\s*\\(`).test(cMasked[cScope.defLine]);
      const ovB = inOv ? helpers.bindingSites(cMasked, cScope, ident) : [];
      if (!inOv || args.length !== 1 || args[0].trim() !== ident || ovB.length !== 1 || ovB[0] !== cScope.defLine) return false;
      continue;
    }
    rootCalls += 1;
    const ok = args.every((argExpr) => { const a = argExpr.trim(); return IDENT_RE.test(a) ? helpers.quotedDictOperand(cLines, cIdx, a, keys, repo, opts, cMasked) : a.startsWith('{') && helpers.inlineDictIsSafe(a, keys, repo, cMasked, cScope.defLine, opts); });
    if (!ok) return false;
  }
  return rootCalls > 0;
}

module.exports = { nameSites, paramIsAlwaysLiteral, methodNeverMutatesArg, computedNameCouldBe, dynamicLookups, enclosingClass, defParams, defBody, isDdlSuffixHelperCall, dictParamAlwaysQuoted, closingBracket: closing, INPUT_RE, STRING_LITERAL_RE, IDENT_RE };
