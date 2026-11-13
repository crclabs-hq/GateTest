'use strict';
/**
 * What a guard is WORTH (split from guard-coverage.js): executing a regex
 * guard on the strings it must keep out, deciding whether a `.has()` / `in`
 * list is visible and clean, finding the same-file helpers a guard calls and
 * judging whether their bodies really check their parameter, and the probes
 * and helper proofs for each rule (traversal, prototype pollution).
 */

const { esc, references } = require('./guard-text');

const BUILTIN_CALLS = /^(?:typeof|String|Number|Boolean|parseInt|parseFloat|isNaN|isFinite|Array\.isArray|Number\.isNaN|Number\.isFinite|Number\.isInteger|JSON\.\w+|Object\.\w+|decodeURIComponent|encodeURIComponent|require|console\.\w+|log|Buffer\.\w+|path\.(?:join|resolve|normalize|basename|dirname|extname))$/;

// ---- what a test is worth: regexes, lists, helpers ---------------------

const POISON_WORD_RE = /__proto__|\bconstructor\b|\bprototype\b/;
const ALLOW_NAME_RE = /allow|safe|white|valid|known|permit/i;
const REGEX_LITERAL_RE = /\/(?![*/])((?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\n\\[])+)\/([a-z]*)(?=\s*\.\s*test\s*\()/g;
const MAX_REGEX_LEN = 120;

/**
 * Examine the regex literal a `/…/.test(x)` guard uses by EXECUTING it on the
 * strings it must keep out. It is a guard only if it is fully anchored (^…$,
 * no `m` flag) and matches none of `probes`: for a path, `..` steps; for a
 * key, `__proto__` (and `constructor`/`prototype` two levels deep).
 * `/^[\w./-]+$/` lets `../..` through, `/\.txt$/` is not anchored, `/^\w+$/`
 * matches `__proto__`: none of those is a guard. A computed or non-literal
 * regex cannot be examined and does not count.
 */
function regexGuards(raw, probes) {
  if (!probes || probes.length === 0) return false;
  const re = new RegExp(REGEX_LITERAL_RE.source, 'g');
  let m;
  while ((m = re.exec(raw)) !== null) {
    const [, source, flags] = m;
    if (source.length > MAX_REGEX_LEN || flags.includes('m')) continue;
    if (!source.startsWith('^') || !/(?<!\\)\$$/.test(source)) continue;
    try {
      const rx = new RegExp(source, flags.replace(/[gy]/g, ''));
      if (!probes.some((p) => rx.test(p))) return true;
    } catch { /* an unparseable regex proves nothing */ }
  }
  return false;
}

const declCache = new WeakMap();

/** Where `const|let|var NAME =` is declared in the file (line index), cached per file. */
function declarations(masked) {
  let map = declCache.get(masked);
  if (map) return map;
  map = new Map();
  for (let j = 0; j < masked.length; j++) {
    const m = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/.exec(masked[j] || '');
    if (m && !map.has(m[1])) map.set(m[1], j);
  }
  declCache.set(masked, map);
  return map;
}

/**
 * Is `name` a list whose members are VISIBLE in this file and hold no poison
 * word and no `..`? An undeclared name counts only when it names an allow-list
 * (it is then imported or injected, and its contents are unknowable); a name
 * declared as anything but a literal collection does not.
 */
function isVisibleAllowList(name, ctx) {
  const last = name.split('.').pop();
  const at = name.includes('.') ? undefined : declarations(ctx.masked).get(name);
  if (at === undefined) return ALLOW_NAME_RE.test(last);
  const text = ctx.lines.slice(at, at + 20).join('\n');
  const body = /=\s*(?:Object\.freeze\(\s*)?(?:new\s+(?:Set|Map)\(\s*)?(\[[\s\S]*?\]|\{[\s\S]*?\})/.exec(text);
  return !!body && !POISON_WORD_RE.test(body[1]) && !/['"`]\.\.['"`]/.test(body[1]);
}

/** `NAME.has(x)` / `NAME.includes(x)` / `x in NAME` / `['a','b'].includes(x)` that is a real allow-list. */
function listAllows(m, r, ctx) {
  const lit = /\[([^\]]*)\]\s*\.\s*includes\s*\(/.exec(r);
  if (lit) return !POISON_WORD_RE.test(lit[1]);
  const re = /([A-Za-z_$][\w$.]*)\s*\.\s*(?:has|includes)\s*\(|\bin\s+([A-Za-z_$][\w$.]*)/g;
  let x;
  while ((x = re.exec(m)) !== null) if (isVisibleAllowList(x[1] || x[2], ctx)) return true;
  return false;
}

const defCache = new WeakMap();

/** Functions defined in this file: name -> {params, body (raw text)}. */
function functionDefs(masked, lines) {
  let defs = defCache.get(masked);
  if (defs) return defs;
  defs = new Map();
  const sigRe = /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)|\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\s*\(([^)]*)\)|\(([^)]*)\)\s*=>|([A-Za-z_$][\w$]*)\s*=>)/;
  for (let j = 0; j < masked.length; j++) {
    const m = sigRe.exec(masked[j] || '');
    if (!m) continue;
    const name = m[1] || m[3];
    const params = (m[2] ?? m[4] ?? m[5] ?? m[6] ?? '').split(',').map((p) => (p.trim().match(/^[A-Za-z_$][\w$]*/) || [''])[0]);
    const text = masked.slice(j, j + 60).join('\n');
    const rawText = lines.slice(j, j + 60).join('\n');
    const from = m.index + m[0].length;
    const brace = /^\s*(?::\s*[\w<>[\]|. ]+)?\s*\{/.exec(text.slice(from));
    let end;
    if (brace) {
      let depth = 0;
      const open = from + brace[0].length - 1;
      end = text.length;
      for (let k = open; k < text.length; k++) {
        if (text[k] === '{') depth++;
        else if (text[k] === '}' && --depth === 0) { end = k; break; }
      }
      if (!defs.has(name)) defs.set(name, { params, body: rawText.slice(open, end), code: text.slice(open, end) });
    } else if (!defs.has(name)) {
      const stop = text.slice(from).search(/;|\n/);
      const to = from + (stop === -1 ? text.length : stop);
      defs.set(name, { params, body: rawText.slice(from, to), code: text.slice(from, to) });
    }
  }
  defCache.set(masked, defs);
  return defs;
}

/** Calls `name(args)` in a masked condition whose arguments reference the guarded value. */
function callsOn(masked, refs) {
  const out = [];
  const re = /(?<![\w$.])([A-Za-z_$][\w$.]*)\s*\(([^()]*)\)/g;
  let m;
  while ((m = re.exec(masked)) !== null) {
    if (BUILTIN_CALLS.test(m[1])) continue;
    const args = m[2].split(',');
    const at = args.findIndex((a) => refs.some((e) => references(a, e)));
    if (at !== -1) out.push({ name: m[1], argIndex: at });
  }
  return out;
}

/**
 * A call of a helper counts only when it is PROVABLY a check: the helper is
 * defined in this file and `proveHelper(body, parameterName)` finds a real
 * check of its own parameter in the body. A helper that returns its input,
 * always returns true, or cannot be found (imported, a method) proves nothing.
 */
function provenHelperCall(masked, refs, ctx) {
  if (!ctx.proveHelper) return false;
  const defs = functionDefs(ctx.masked, ctx.lines);
  return callsOn(masked, refs).some((c) => {
    const def = defs.get(c.name);
    const param = def && def.params[c.argIndex];
    return !!param && ctx.proveHelper(def.body, param);
  });
}

// ---- presets: what proves a helper / regex for each rule ---------------

const TRAVERSAL_PROBES = ['..', '../x', 'a/../b', '../..', '..\\x'];
const KEY_PROBES = ['__proto__'];
const KEY_PROBES_DEEP = ['__proto__', 'constructor', 'prototype'];

const paramRef = (param) => new RegExp(`(?<![\\w$.])${esc(param)}(?![\\w$])`);

/** A same-file helper's body really checks its own parameter as a path. */
function traversalHelperProves(body, param) {
  if (!param || !paramRef(param).test(body)) return false;
  const p = esc(param);
  const prefixed = new RegExp(`${p}\\s*\\.\\s*startsWith\\s*\\(\\s*(?:[A-Za-z_$][\\w$.]*|['"\`][^'"\`]{2,}['"\`])`).test(body)
    && !new RegExp(`${p}\\s*\\.\\s*startsWith\\s*\\(\\s*${p}\\b`).test(body);
  const dotdot = new RegExp(`${p}\\s*\\.\\s*(?:includes|indexOf)\\s*\\(\\s*['"\`]\\.\\.['"\`]`).test(body);
  const contained = /\bstartsWith\s*\(/.test(body) && /\b(?:resolve|normalize|join|relative|realpath\w*)\s*\([^)]*/.test(body);
  return prefixed || dotdot || contained
    || new RegExp(`\\bbasename\\s*\\(\\s*${p}\\b`).test(body)
    || new RegExp(`\\.\\s*(?:has|includes)\\s*\\(\\s*${p}\\b`).test(body)
    || (new RegExp(`\\.test\\s*\\(\\s*${p}\\b`).test(body) && regexGuards(body, TRAVERSAL_PROBES));
}

/** A same-file helper's body really checks its own parameter as an object key. */
function pollutionHelperProves(body, param) {
  if (!param || !paramRef(param).test(body)) return false;
  const p = esc(param);
  return /['"`](?:__proto__|constructor|prototype)['"`]/.test(body)
    || new RegExp(`hasOwn(?:Property)?\\b[^;]*\\b${p}\\b`).test(body)
    || (new RegExp(`\\.test\\s*\\(\\s*${p}\\b`).test(body) && regexGuards(body, KEY_PROBES));
}


module.exports = {
  regexGuards, listAllows, functionDefs, callsOn, provenHelperCall,
  TRAVERSAL_PROBES, KEY_PROBES, KEY_PROBES_DEEP, traversalHelperProves, pollutionHelperProves,
};
