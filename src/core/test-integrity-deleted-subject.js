'use strict';
/**
 * assertion-removed, one more way a removal is settled: the assertion's SUBJECT was a file this same diff
 * deletes outright (a test that survives, its assertion about a file that no longer exists). Evidence is the
 * finding's own, read from the diff, never a path or a name carve-out:
 *   (a) the file is deleted, not renamed, emptied or moved: no file this diff adds repeats half of its lines;
 *   (b) the assertion's first argument (or the binding it reads from) reaches that file: a path literal that
 *       resolves to it (import-graph `resolveImport` from the test's directory, or whole trailing path
 *       segments), or a binding imported from it whose import line is removed in the same file;
 *   (c) nothing that remains defines what was asserted: a symbol the deleted file DEFINES and the assertion
 *       names must be defined nowhere else (added lines, and the tree: unreadable = not checked = fires).
 *   (d) F had no runtime importer (the rule a real fake fix breaks: delete the guard, its call site and its
 *       assertion): no non-test line this diff removes imports or names F, none removes a call of a symbol F defines
 *       (functions, classes, methods, `module.exports = { a, b }` members), and no surviving non-test source in the
 *       tree still names F (`out.treeHas`; unreadable = not checked = fires). Only identifiers count as symbols.
 * An assertion that a file EXISTS is never settled by deleting it: that is how a tripwire is removed.
 * JS and TS only (the assertion's parts are read by test-integrity-ownership.js); every other language fires.
 */
const path = require('path');
const { resolveImport } = require('./import-graph');
const { tokensOf } = require('./test-integrity-lang');

const ROOT = path.resolve('/__tree__');
const abs = (rel) => path.resolve(ROOT, rel);
const EXISTENCE_RE = /exist|\bstat(?:Sync)?\b|\baccess(?:Sync)?\b|\bisFile\b|\bpathExists\b|\bglob(?:Sync)?\b|\breaddir(?:Sync)?\b/i;
const QUOTED_RE = /(["'`])((?:(?!\1)[^\\\n]|\\.)*)\1/g;
const REGEX_ARG_RE = /^\/((?:[^/\\\n]|\\.)+)\/[a-z]*$/;
const BIND_RE = /(?:^|\s)(?:(?:const|let|var)\s+(.+?)\s*=\s*(?:await\s+)?require\(\s*['"]([^'"]+)['"]\s*\)|import\s+(.+?)\s+from\s+['"]([^'"]+)['"])/;
const DEFINE_RE = /(?:\bfunction\*?\s+|\bclass\s+|\b(?:const|let|var)\s+|\bexports\.)([A-Za-z_$][\w$]*)/g;
const JOIN_RE = /\bpath\s*\.\s*(?:join|resolve)\s*\(([^()]*)\)/g;
const MIN_TERM = 4;
const MOVED_SHARE = 0.5;

const keyOf = (s) => s.trim();
const lineSet = (p, sign) => new Set(p.raw.filter((_, i) => p.sign[i] === sign).map(keyOf).filter(Boolean));

/** Whole-segment tail match of the segments `t` against F's path `f` (extension and index resolution included). */
function tailOf(t, f) {
  if (t.length < 2 || t.length > f.length) return false;
  const base = f[f.length - 1].replace(/\.[cm]?[jt]sx?$/, '');
  const last = t[t.length - 1];
  const tail = f.slice(f.length - t.length);
  const head = t.slice(0, -1);
  if (last === f[f.length - 1] || last === base) return head.every((s, k) => s === tail[k]);
  if (base !== 'index' || f.length < t.length + 1) return false;
  return t.every((s, k) => s === f[f.length - 1 - t.length + k]);
}

const ALIAS_ROOT_RE = /^[@~]/;
/**
 * Is `tok` (a path string) F by whole trailing segments, never a substring? A bundler/TS alias in front
 * (`@/`, `~/`, `@lib/`, `~lib/`, `@app/`, any leading segment that is not part of F's path) is peeled one segment
 * at a time while two segments remain; a root that starts with `@` or `~` is an alias root and may leave one.
 */
function tailMatches(tok, file) {
  const t = tok.replace(/\\/g, '/').split('/').filter((s) => s && s !== '.' && s !== '..');
  const f = file.split('/');
  for (let k = 0; k < t.length; k += 1) if (tailOf(t.slice(k), f)) return true;
  if (t.length < 2 || !ALIAS_ROOT_RE.test(t[0])) return false;
  const leaf = t[t.length - 1];
  const base = f[f.length - 1].replace(/\.[cm]?[jt]sx?$/, '');
  return leaf === f[f.length - 1] || leaf === base || (base === 'index' && f.length > 1 && leaf === f[f.length - 2]);
}

const strip = (text) => text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:"'])\/\/[^\n]*/g, '$1').replace(/,(\s*[}\]])/g, '$1');
const MAX_EXTENDS = 6;
const withJson = (p) => (/\.json$/.test(p) ? p : `${p}.json`);

/** One config and the ones it `extends` (relative, then package form), merged child over parent: { baseDir, paths } or null = unreadable. */
function loadConfig(readHead, file, depth = 0) {
  if (depth > MAX_EXTENDS) return null;
  let text = null;
  try { text = readHead(file); } catch { text = null; }
  if (typeof text !== 'string') return null;
  let json;
  try { json = JSON.parse(strip(text)); } catch { return null; }
  const dir = path.posix.dirname(file);
  let merged = { baseDir: null, paths: {}, pathsDir: dir };
  const ext = json.extends === undefined ? [] : [].concat(json.extends);
  for (const e of ext) {
    const spec = String(e);
    const target = /^\.{1,2}\//.test(spec) ? path.posix.join(dir, withJson(spec)) : `node_modules/${/\.json$/.test(spec) ? spec : `${spec}/tsconfig.json`}`;
    const parent = loadConfig(readHead, path.posix.normalize(target), depth + 1);
    if (!parent) return null;
    merged = { ...merged, ...parent, paths: { ...merged.paths, ...parent.paths } };
  }
  const co = json.compilerOptions || {};
  if (co.baseUrl !== undefined) merged.baseDir = path.posix.normalize(path.posix.join(dir, String(co.baseUrl)));
  if (co.paths && typeof co.paths === 'object') { merged.paths = co.paths; merged.pathsDir = merged.baseDir === null ? dir : merged.baseDir; }
  return merged;
}

/** The rules of the NEAREST tsconfig.json / jsconfig.json at or above `fromFile`: { rules: [[prefix, wild, targets]], unreadable }. */
function configFor(out, fromFile) {
  const res = { rules: [], unreadable: false };
  if (typeof out.readHead !== 'function') return res;
  const parts = fromFile.split('/');
  for (let n = parts.length - 1; n >= 0; n -= 1) {
    const dir = parts.slice(0, n).join('/');
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
      const file = dir ? `${dir}/${name}` : name;
      let text = null;
      try { text = out.readHead(file); } catch { text = null; }
      if (typeof text !== 'string') continue;
      const cfg = loadConfig(out.readHead, file);
      if (!cfg) return { rules: [], unreadable: true };
      for (const [k, v] of Object.entries(cfg.paths)) {
        const targets = (Array.isArray(v) ? v : []).map((x) => path.posix.join(cfg.pathsDir, String(x)));
        res.rules.push([k.replace(/\*.*$/, ''), k.includes('*'), targets]);
      }
      if (cfg.baseDir !== null) res.rules.push(['', true, [path.posix.join(cfg.baseDir, '*')]]);
      return res;
    }
  }
  return res;
}

const ALIASES = new WeakMap();
/** aliases(fromFile) -> the nearest config's rules, read once per directory chain. */
function aliasesOf(out) {
  if (!ALIASES.has(out)) {
    const memo = new Map();
    ALIASES.set(out, (fromFile) => {
      const dir = path.posix.dirname(fromFile);
      if (!memo.has(dir)) memo.set(dir, configFor(out, fromFile));
      return memo.get(dir);
    });
  }
  return ALIASES.get(out);
}

/** Does a configured alias (`@core/*` -> `src/engine/*`, `#core/*`, baseUrl) map `tok`, written in `fromFile`, onto F? */
function aliasReaches(tok, file, aliases, fromFile) {
  if (!aliases || /^\.{0,2}\//.test(tok)) return false;
  const cfg = aliases(fromFile);
  if (cfg.unreadable && tok.includes('/')) return true;
  return cfg.rules.some(([prefix, wild, targets]) => {
    if (wild ? !tok.startsWith(prefix) : tok !== prefix) return false;
    const rest = tok.slice(prefix.length);
    return targets.some((t) => {
      const cand = wild ? t.replace('*', rest) : t;
      return resolveImport(ROOT, `./${cand}`, new Set([abs(file)])) === abs(file);
    });
  });
}

/** Does the path string `tok`, written in `testFile`, name `file`? */
function reaches(tok, file, testFile, aliases) {
  const from = abs(path.posix.dirname(testFile));
  return resolveImport(from, tok, new Set([abs(file)])) === abs(file) || tailMatches(tok, file) || aliasReaches(tok, file, aliases, testFile);
}

const literalsOf = (text) => [...text.matchAll(QUOTED_RE)].map((m) => m[2]);
/** The one reader of path strings: quoted literals, plus the pieces of every path.join/resolve (`__dirname` = './'). */
function pathsOf(text) {
  const joined = [...text.matchAll(JOIN_RE)].map((m) => `${/__dirname|__filename/.test(m[1]) ? './' : ''}${literalsOf(m[1]).join('/')}`);
  return { lits: literalsOf(text), joined };
}

/** The text a subject reads from: its own line, plus the declaration of the identifier it starts with (same hunk). */
function subjectText(p, i, subject) {
  const id = /^[A-Za-z_$][\w$]*/.exec(subject.replace(/^await/, ''));
  if (!id) return subject;
  const decl = new RegExp(`\\b(?:const|let|var)\\s+${id[0].replace(/\$/g, '\\$')}\\s*=([^\\n]*)`);
  for (let k = i - 1; k >= 0; k -= 1) {
    const m = p.sign[k] !== '+' ? decl.exec(p.raw[k]) : null;
    if (m) return `${subject} ${m[1]}`;
  }
  return subject;
}

/** Names bound by a require/import the same file REMOVES in this diff, with the specifier they came from. */
function removedBindings(group) {
  const out = [];
  for (const q of group) q.sign.forEach((s, k) => {
    const m = s === '-' ? BIND_RE.exec(q.raw[k]) : null;
    if (m) out.push({ names: tokensOf(m[1] || m[3]), spec: m[2] || m[4] });
  });
  return out;
}
const addedNames = (group) => new Set(group.flatMap((q) => q.raw.filter((_, k) => q.sign[k] === '+' && BIND_RE.test(q.raw[k])).flatMap((l) => tokensOf(l))));

const METHOD_RE = /^\s*(?:(?:static|async|get|set)\s+)*\*?\s*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/;
const NOT_METHOD = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'with', 'else', 'do', 'try', 'constructor']);
const EXPORT_OBJ_RE = /(?:\bexports\s*=\s*|\bexport\s*)\{/g;
const IDENT_RE = /^[A-Za-z_$][\w$]*$/;

/** The identifiers inside every `module.exports = { ... }` / `export { ... }` object of `text`, across lines, alias keys and values both. */
function exportObjectNames(text) {
  const names = [];
  for (const m of text.matchAll(EXPORT_OBJ_RE)) {
    let depth = 0;
    let end = m.index + m[0].length - 1;
    for (; end < text.length; end += 1) {
      if (text[end] === '{') depth += 1;
      else if (text[end] === '}' && (depth -= 1) === 0) break;
    }
    names.push(...tokensOf(text.slice(m.index + m[0].length, end)).filter((t) => IDENT_RE.test(t)));
  }
  return names;
}

/** What F defines (function, class, method, const, export names): the symbols a "still defined elsewhere" check is about. */
const DEFS = new WeakMap();
function definedBy(p) {
  if (!DEFS.has(p)) DEFS.set(p, computeDefs(p));
  return DEFS.get(p);
}
function computeDefs(p) {
  const names = new Set();
  for (const line of p.raw) {
    for (const m of line.matchAll(DEFINE_RE)) names.add(m[1]);
    const meth = METHOD_RE.exec(line);
    if (meth && !NOT_METHOD.has(meth[1])) names.add(meth[1]);
  }
  exportObjectNames(p.raw.join('\n')).forEach((t) => names.add(t));
  return names;
}

/** Content terms the assertion names: identifiers in its first matcher argument (a regex or a string), never the message. */
function termsOf(arg) {
  const first = arg.split(',')[0];
  const body = REGEX_ARG_RE.exec(first)?.[1] ?? (QUOTED_RE.test(first) ? literalsOf(first)[0] : '');
  QUOTED_RE.lastIndex = 0;
  const plain = (body || '').replace(/\\./g, ' ').replace(/\(\?<[A-Za-z_]\w*>/g, ' ');
  return plain.match(/[A-Za-z_$][\w$]*/g)?.filter((t) => t.length >= MIN_TERM) ?? [];
}

/** F was deleted for real: no file this diff adds repeats at least half of its lines. */
const REAL = new WeakMap();
function reallyDeleted(prepared, f) {
  if (!REAL.has(f)) REAL.set(f, computeReal(prepared, f));
  return REAL.get(f);
}
function computeReal(prepared, f) {
  const mine = lineSet(f, '-');
  if (!mine.size) return false;
  return !prepared.some((q) => q !== f && q.file !== f.file && !q.sign.includes('-') && !q.sign.includes(' ')
    && [...lineSet(q, '+')].filter((l) => mine.has(l)).length >= mine.size * MOVED_SHARE);
}

/** Is `name` defined or used by code this diff adds outside the test, or by the tree? true / false / null (tree unreadable). */
function livesElsewhere(out, prepared, f, name) {
  const added = prepared.some((q) => q.file !== f.file && !q.testLike && q.sign.some((s, k) => s === '+' && tokensOf(q.raw[k]).includes(name)));
  if (added) return true;
  if (!out.treeHas) return null;
  const memo = TREE.get(out) || TREE.set(out, new Map()).get(out);
  if (!memo.has(name)) memo.set(name, out.treeHas(name));
  return memo.get(name);
}
const TREE = new WeakMap();

const removedLines = (q) => q.raw.filter((_, k) => q.sign[k] === '-');

const DYNAMIC_RE = /\b(?:require|import)\s*\(\s*(?!(['"])[^'"`$+]*\1\s*\))/;
const REMOVED = new WeakMap();
const BARE_RE = /(?<![\w$.])[A-Za-z_$][\w$]*/g;
/** Identifiers a line uses on their own: not a `.member`, not inside a string or a comment. */
function bareIdentifiers(line) {
  const code = line.replace(QUOTED_RE, '""').replace(/\/\*.*?\*\//g, ' ').replace(/\/\/.*$/, '');
  QUOTED_RE.lastIndex = 0;
  return new Set(code.match(BARE_RE) || []);
}
/** Names the changed file declares itself (function, class, const/let/var): a bare use of one of those is its own. */
const localDefs = (q) => new Set(q.raw.flatMap((l) => [...l.matchAll(DEFINE_RE)].map((m) => m[1])));

/** Once per diff: each removed non-test JS line with its path strings, its tokens and whether it loads a specifier it cannot read. */
function removedIndex(prepared) {
  if (!REMOVED.has(prepared)) {
    REMOVED.set(prepared, prepared.filter((q) => !q.testLike && q.lang === 'js' && !q.deletedFile).map((q) => ({
      q, local: localDefs(q), lines: removedLines(q).map((l) => ({ ...pathsOf(l), bare: bareIdentifiers(l), dynamic: DYNAMIC_RE.test(l) })),
    })));
  }
  return REMOVED.get(prepared);
}

/**
 * Does a non-test line this diff removes import F (path, join pieces, alias, config paths), load a specifier it cannot
 * read, or use on its own a symbol F defines? Symbols shorter than MIN_TERM count only through an import of F, never
 * by name (`log`, `get`, `app` are everywhere): a documented gap, a false fire on honest work being worse.
 */
const USED = new WeakMap();
function removedUse(prepared, f, defs, aliases) {
  if (!USED.has(f)) USED.set(f, computeUse(prepared, f, defs, aliases));
  return USED.get(f);
}
function computeUse(prepared, f, defs, aliases) {
  const syms = [...defs].filter((d) => d.length >= MIN_TERM);
  const stem = f.file.split('/').pop().replace(/\.[cm]?[jt]sx?$/, '');
  return removedIndex(prepared).some(({ q, lines, local }) => q.file !== f.file && lines.some((l) => l.dynamic
    || l.lits.some((t) => reaches(t, f.file, q.file, aliases))
    || l.joined.some((t) => reaches(t, f.file, q.file, aliases) || t.split('/').pop() === stem)
    || syms.some((d) => l.bare.has(d) && !local.has(d))));
}

/** Does non-test source in the tree still name F (its stem, with an extension or closing quote)? true / false / null (tree unreadable). */
const SURVIVE = new WeakMap();
function survivingReference(out, f) {
  if (!out.treeHas) return null;
  if (!SURVIVE.has(f)) SURVIVE.set(f, computeSurviving(out, f));
  return SURVIVE.get(f);
}
function computeSurviving(out, f) {
  const parts = f.file.split('/');
  const last = parts[parts.length - 1].replace(/\.[cm]?[jt]sx?$/, '');
  const stem = last === 'index' && parts.length > 1 ? parts[parts.length - 2] : last;
  const probes = [];
  for (const q of ['\'', '"', '`']) {
    probes.push(`/${stem}${q}`, `${q}${stem}${q}`, `${stem}/${q}`);
    for (const e of ['.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx']) probes.push(`${stem}${e}${q}`);
  }
  const states = probes.map((t) => out.treeHas(t));
  if (states.includes(true)) return true;
  return states.includes(null) ? null : false;
}

/** 'deleted' when the removed assertion p[i] was about a file this diff deletes; 'not-checked' when only the tree could not say; else 'none'. */
function subjectDeleted(out, prepared, p, i, parts) {
  const got = parts(p, i);
  if (!got || !p.lang || EXISTENCE_RE.test(p.raw[i])) return 'none';
  const group = prepared.filter((q) => q.file === p.file);
  const text = subjectText(p, i, got.subject);
  const { lits, joined } = pathsOf(text);
  const binds = removedBindings(group);
  const redone = addedNames(group);
  const terms = termsOf(got.arg);
  const aliases = aliasesOf(out);
  let unread = false;
  for (const f of prepared.filter((q) => q.deletedFile && q.lang === 'js')) {
    const viaPath = [...lits, ...joined].some((t) => reaches(t, f.file, p.file, aliases));
    const own = binds.filter((b) => reaches(b.spec, f.file, p.file, aliases) && b.names.some((n) => tokensOf(text).includes(n) && !redone.has(n)));
    if ((!viaPath && !own.length) || !reallyDeleted(prepared, f)) continue;
    const defs = definedBy(f);
    const asked = new Set([...own.flatMap((b) => b.names.filter((n) => tokensOf(text).includes(n))), ...terms.filter((t) => defs.has(t)), ...tokensOf(text).filter((t) => viaPath && defs.has(t) && t.length >= MIN_TERM)]);
    if (!asked.size && !terms.length) continue;
    const states = [...asked].map((n) => livesElsewhere(out, prepared, f, n));
    if (states.includes(true)) continue;
    if (states.includes(null)) { unread = true; continue; }
    if (removedUse(prepared, f, defs, aliases)) continue;
    const survives = survivingReference(out, f);
    if (survives === true) continue;
    if (survives === null) { unread = true; continue; }
    return 'deleted';
  }
  return unread ? 'not-checked' : 'none';
}

module.exports = { subjectDeleted, tailMatches };
