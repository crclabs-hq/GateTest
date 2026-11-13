'use strict';
/**
 * What a guard is WORTH (split from guard-coverage.js): executing a regex
 * guard on the strings it must keep out, deciding whether a `.has()` / `in`
 * list is visible and clean, finding the same-file helpers a guard calls and
 * (the helpers' MEANING is judged from what they return, in guard-coverage.js),
 * and the probes for each rule (traversal, prototype pollution).
 */

const { references } = require('./guard-text');
const { regexAdmissible } = require('./regex-admission');

const BUILTIN_CALLS = /^(?:typeof|String|Number|Boolean|parseInt|parseFloat|isNaN|isFinite|Array\.isArray|Number\.isNaN|Number\.isFinite|Number\.isInteger|JSON\.\w+|Object\.\w+|decodeURIComponent|encodeURIComponent|require|console\.\w+|log|Buffer\.\w+|path\.(?:join|resolve|normalize|basename|dirname|extname))$/;

// ---- what a test is worth: regexes, lists, helpers ---------------------

const POISON_WORD_RE = /__proto__|\bconstructor\b|\bprototype\b/;
const REGEX_LITERAL_RE = /\/(?![*/])((?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\n\\[])+)\/([a-z]*)(?=\s*\.\s*test\s*\()/g;

/** Every regex literal that is the receiver of a `.test(`, with its source and flags. */
function regexLiterals(raw) {
  const re = new RegExp(REGEX_LITERAL_RE.source, 'g');
  const out = [];
  let m;
  while ((m = re.exec(raw)) !== null) out.push({ source: m[1], flags: m[2] });
  return out;
}

const defaultExecute = (rx, probe) => rx.test(probe);

/**
 * Examine the regex literal a `/…/.test(x)` guard uses by EXECUTING it on the
 * strings it must keep out. It is a guard only if it is fully anchored (^…$,
 * no `m` flag), ADMITTED by the static check in regex-admission.js, and
 * matches none of `probes`. Nothing from a scanned repository is executed
 * until it is shown cheap: V8 cannot time out a synchronous regex, so an
 * unadmitted pattern is "not verifiable" and does not count. `/^[\w./-]+$/`
 * lets `../..` through, `/\.txt$/` is not anchored, `/^\w+$/` matches
 * `__proto__`: none of those is a guard. A computed regex is never executed.
 *
 * @param {string} raw condition text
 * @param {string[]} probes strings the guard must reject
 * @param {(rx: RegExp, probe: string) => boolean} [execute] injected for tests
 */
function regexGuards(raw, probes, execute = defaultExecute) {
  if (!probes || probes.length === 0) return false;
  for (const { source, flags } of regexLiterals(raw)) {
    if (flags.includes('m') || !source.startsWith('^') || !/(?<!\\)\$$/.test(source)) continue;
    if (!regexAdmissible(source)) continue;
    try {
      const rx = new RegExp(source, flags.replace(/[gy]/g, ''));
      if (!probes.some((probe) => execute(rx, probe))) return true;
    } catch { /* an unparseable regex proves nothing */ }
  }
  return false;
}

/** Does a `/…/.test(` guard in `raw` use a regex too complex to verify (so it cannot count)? */
function hasUnverifiableRegex(raw) {
  return regexLiterals(raw).some(({ source, flags }) => flags.includes('m') || !regexAdmissible(source));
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
 * Is `name` a list whose members are VISIBLE and hold no poison word and no
 * `..`? A name counts only when it is declared in this file as a literal
 * collection, or is imported from a relative file (ONE hop, `ctx.resolve`)
 * where it is declared as one. An undeclared, unresolvable, non-literal or
 * runtime-filled list does not count, whatever it is called.
 */
function isVisibleAllowList(name, ctx) {
  const at = name.includes('.') ? undefined : declarations(ctx.masked).get(name);
  if (at === undefined) {
    const t = !name.includes('.') && ctx.resolve ? ctx.resolve(name) : null;
    return !!t && isVisibleAllowList(t.name, { lines: t.lines, masked: t.masked, resolve: null });
  }
  const first = ctx.lines[at] || '';
  const text = [first.slice(first.indexOf('=')), ...ctx.lines.slice(at + 1, at + 20)].join('\n');
  // Anchored at the declaration's own `=`: `new Set()` (filled at runtime) is not a literal.
  const body = /^=\s*(?:Object\.freeze\(\s*)?(?:new\s+(?:Set|Map)\(\s*)?(\[[\s\S]*?\]|\{[\s\S]*?\})/.exec(text);
  return !!body && !POISON_WORD_RE.test(body[1]) && !/\.\./.test(body[1]);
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
      defs.set(name, { params, body: rawText.slice(from, to), code: text.slice(from, to), expr: true });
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

// ---- presets: what proves a helper / regex for each rule ---------------

// A path guard must keep out every way of stepping up: leading, trailing, repeated, dotted and backslash forms.
const TRAVERSAL_PROBES = ['..', '../x', 'a/../b', '../..', 'a/..', 'a/../..', 'x/../y/..', 'a/./../b', '..\\x', 'a\\..', 'a\\..\\b'];
// Absolute paths: only a threat when the sink uses the value as the WHOLE path.
const ABSOLUTE_PROBES = ['/etc/passwd', 'C:\\x', '\\\\srv\\x'];
const KEY_PROBES = ['__proto__'];
const KEY_PROBES_DEEP = ['__proto__', 'constructor', 'prototype'];

module.exports = {
  regexGuards, hasUnverifiableRegex, listAllows, functionDefs, callsOn,
  TRAVERSAL_PROBES, ABSOLUTE_PROBES, KEY_PROBES, KEY_PROBES_DEEP,
};
