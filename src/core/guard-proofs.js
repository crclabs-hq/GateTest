'use strict';
/**
 * What a guard is WORTH (split from guard-coverage.js): executing a regex
 * guard on the strings it must keep out, deciding whether a `.has()` / `in`
 * list is visible and clean, finding the same-file helpers a guard calls and
 * (the helpers' MEANING is judged from what they return, in guard-coverage.js),
 * and the probes for each rule (traversal, prototype pollution).
 */

const { references } = require('./guard-text');
const { compileRegex } = require('./safe-regex-match');

const BUILTIN_CALLS = /^(?:typeof|String|Number|Boolean|parseInt|parseFloat|isNaN|isFinite|Array\.isArray|Number\.isNaN|Number\.isFinite|Number\.isInteger|JSON\.\w+|Object\.\w+|decodeURIComponent|encodeURIComponent|require|console\.\w+|log|Buffer\.\w+|path\.(?:join|resolve|normalize|basename|dirname|extname))$/;

// ---- what a test is worth: regexes, lists, helpers ---------------------

const POISON_WORD_RE = /__proto__|\bconstructor\b|\bprototype\b/;
const REGEX_LITERAL_RE = /\/(?![*/])((?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\n\\[])+)\/([a-z]*)(?=\s*\.\s*test\s*\()/g;

const MAX_CONDITION_TEXT = 4000;

/** Every regex literal that is the receiver of a `.test(`, with its source and flags. */
function regexLiterals(raw) {
  // A pathological line is "not verifiable" rather than scanned for literals.
  if (raw.length > MAX_CONDITION_TEXT) return [{ source: '', flags: '' }];
  const re = new RegExp(REGEX_LITERAL_RE.source, 'g');
  const out = [];
  let m;
  while ((m = re.exec(raw)) !== null) out.push({ source: m[1], flags: m[2] });
  return out;
}

/**
 * Examine the regex literal a `/…/.test(x)` guard uses on the strings it must
 * keep out. The pattern is NEVER handed to the JavaScript regex engine (V8
 * cannot time out a synchronous regex): src/core/safe-regex-match.js parses it
 * strictly and simulates it as an NFA, linear in the input. It is a guard only
 * if it is verifiable, fully anchored (every alternative `^…$`, no `m` flag)
 * and matches none of `probes`. `/^[\w./-]+$/` lets `../..` through, `/\.txt$/`
 * is not anchored, `/^\w+$/` matches `__proto__`: none of those is a guard. A
 * computed regex, back-references, lookaround and the rest are "not verifiable".
 *
 * @param {string} raw condition text
 * @param {string[]} probes strings the guard must reject
 */
function regexGuards(raw, probes) {
  if (!probes || probes.length === 0) return false;
  for (const { source, flags } of regexLiterals(raw)) {
    const matcher = flags.includes('m') ? null : compileRegex(source, flags);
    if (matcher && matcher.anchored && !probes.some((probe) => matcher.test(probe) !== false)) return true;
  }
  return false;
}

/** Does a `/…/.test(` guard in `raw` use a regex that cannot be verified (so it cannot count)? */
function hasUnverifiableRegex(raw) {
  return regexLiterals(raw).some(({ source, flags }) => flags.includes('m') || compileRegex(source, flags) === null);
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
  return !!body && !POISON_WORD_RE.test(body[1]) && !/\.\./.test(body[1]) && listIsClosed(name, at, ctx.masked);
}

const closedCache = new WeakMap();

/**
 * A literal list is a CLOSED allow-list only if nothing in the file grows it:
 * no `.add(` / `.push(` / `.unshift(` / `.splice(` / `.set(` ..., no index
 * assignment, no `Object.assign(NAME`, no reassignment, and it is not handed
 * whole to a function (which may mutate it). `NAME.has(x)` and
 * `Object.freeze(NAME)` are reads.
 */
function listIsClosed(name, declLine, masked) {
  let byName = closedCache.get(masked);
  if (!byName) { byName = new Map(); closedCache.set(masked, byName); }
  if (byName.has(name)) return byName.get(name);
  const n = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mutates = new RegExp(`(?<![\\w$.])${n}\\s*\\.\\s*(?:add|push|unshift|splice|set|delete|clear|pop|shift|fill|sort|reverse|copyWithin)\\s*\\(|(?<![\\w$.])${n}\\s*\\[[^\\]]*\\]\\s*=(?!=)|Object\\s*\\.\\s*assign\\s*\\(\\s*${n}\\b`);
  const reassigned = new RegExp(`(?<![\\w$.])${n}\\s*=(?![=>])`);
  const passed = new RegExp(`\\(\\s*${n}\\s*[,)]|,\\s*${n}\\s*[,)]`, 'g');
  let closed = true;
  for (let j = 0; j < masked.length && closed; j++) {
    const line = masked[j] || '';
    if (!line.includes(name)) continue;
    if (mutates.test(line) || (j !== declLine && reassigned.test(line))) closed = false;
    else if (j !== declLine) for (const m of line.matchAll(passed)) if (!/\bfreeze\s*$/.test(line.slice(0, m.index))) closed = false;
  }
  byName.set(name, closed);
  return closed;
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


const pathBindCache = new WeakMap();

/** How many lines declare `name` (variable, function, class, parameter, import, destructuring). */
function declarationCount(masked, name) {
  const n = name.replace(/\$/g, '\\$');
  const res = [
    new RegExp(`\\b(?:const|let|var|function|class)\\s+${n}\\b`),
    new RegExp(`\\{[^}]*(?<![\\w$.])${n}(?![\\w$])[^}]*\\}\\s*=`),
    new RegExp(`\\([^)]*(?<![\\w$.])${n}(?![\\w$])[^)]*\\)\\s*(?:=>|\\{)`),
    new RegExp(`(?<![\\w$.])${n}\\s*=>`),
    new RegExp(`\\bimport\\s+(?:\\*\\s+as\\s+)?${n}\\b|\\bimport\\s*\\{[^}]*(?<![\\w$.])${n}(?![\\w$])[^}]*\\}`),
  ];
  // An assignment after the declaration (`path = { ... }`, `basename += ''`) is a re-binding too.
  const assign = new RegExp(`(?<![\\w$.])${n}\\s*(?:[-+*/%|&^]|\\?\\?|\\*\\*)?=(?![=>])`);
  let count = 0;
  for (const line of masked) {
    if (line && (res.some((re) => re.test(line)) || assign.test(line))) count++;
  }
  return count;
}

/** Names Node's `path` module is bound to in this file, and names `basename` is bound to; unshadowed only. */
function nodePathBindings(masked, lines) {
  let cached = pathBindCache.get(masked);
  if (cached) return cached;
  const text = lines.join('\n');
  const pathNames = new Set();
  const basenameNames = new Set();
  const MOD = "['\"](?:node:)?path(?:\\/posix|\\/win32)?['\"]";
  for (const m of text.matchAll(new RegExp(`\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*require\\(\\s*${MOD}\\s*\\)`, 'g'))) pathNames.add(m[1]);
  for (const m of text.matchAll(new RegExp(`\\bimport\\s+(?:\\*\\s+as\\s+)?([A-Za-z_$][\\w$]*)\\s+from\\s+${MOD}`, 'g'))) pathNames.add(m[1]);
  const bindList = (list) => {
    for (const [exported, local] of list.split(',').map((x) => x.trim().split(/\s*:\s*|\s+as\s+/)).filter((x) => x[0])) {
      if (exported === 'basename') basenameNames.add(local || exported);
      else if (exported === 'posix' || exported === 'win32') pathNames.add(local || exported);
    }
  };
  for (const m of text.matchAll(new RegExp(`\\b(?:const|let|var)\\s*\\{([^}]*)\\}\\s*=\\s*require\\(\\s*${MOD}\\s*\\)`, 'g'))) bindList(m[1]);
  for (const m of text.matchAll(new RegExp(`\\bimport\\s*\\{([^}]*)\\}\\s*from\\s*${MOD}`, 'g'))) bindList(m[1]);
  const unshadowed = (set) => new Set([...set].filter((name) => declarationCount(masked, name) === 1));
  cached = { pathNames: unshadowed(pathNames), basenameNames: unshadowed(basenameNames) };
  pathBindCache.set(masked, cached);
  return cached;
}

/**
 * Source of a regex matching a call target that is Node's path.basename in THIS file:
 * `path.basename` / `path.posix.basename` / `path.win32.basename` with `path` imported or
 * required from `path` / `node:path` and not redeclared, or a `basename` destructured or
 * imported from there and not redeclared. null when the file binds neither: a local
 * `const basename = (s) => s` or `{ basename: (s) => s }` is not a sanitiser.
 */
function nodeBasenameCallee(masked, lines) {
  const { pathNames, basenameNames } = nodePathBindings(masked, lines);
  const parts = [];
  if (pathNames.size) parts.push(`(?<![\\w$.])(?:${[...pathNames].join('|').replace(/\$/g, '\\$')})\\s*\\.\\s*(?:(?:posix|win32)\\s*\\.\\s*)?basename`);
  if (basenameNames.size) parts.push(`(?<![\\w$.])(?:${[...basenameNames].join('|').replace(/\$/g, '\\$')})`);
  return parts.length ? parts.join('|') : null;
}

const defCache = new WeakMap();

/** Functions defined in this file: name -> {params, body (raw text)}. */
/** An async function, or one that returns a Promise, answers a Promise: always truthy unless awaited. */
function withPromise(def, isAsync) {
  return { ...def, promising: isAsync || /\bnew\s+Promise\b|\.\s*then\s*\(|\bPromise\s*\./.test(def.code) };
}

function functionDefs(masked, lines) {
  let defs = defCache.get(masked);
  if (defs) return defs;
  defs = new Map();
  const sigRe = /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)|\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\s*\(([^)]*)\)|\(([^)]*)\)\s*=>|([A-Za-z_$][\w$]*)\s*=>)/;
  for (let j = 0; j < masked.length; j++) {
    const m = sigRe.exec(masked[j] || '');
    if (!m) continue;
    const name = m[1] || m[3];
    const isAsync = /\basync\s+$/.test((masked[j] || '').slice(0, m.index)) || /=\s*async\b/.test(m[0]);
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
      if (!defs.has(name)) defs.set(name, withPromise({ params, body: rawText.slice(open, end), code: text.slice(open, end) }, isAsync));
    } else if (!defs.has(name)) {
      const stop = text.slice(from).search(/;|\n/);
      const to = from + (stop === -1 ? text.length : stop);
      defs.set(name, withPromise({ params, body: rawText.slice(from, to), code: text.slice(from, to), expr: true }, isAsync));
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
    if (at !== -1) out.push({ name: m[1], argIndex: at, args, awaited: /\bawait\s+$/.test(masked.slice(0, m.index).replace(/[(\s]+$/, ' ')) });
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
  regexGuards, hasUnverifiableRegex, listAllows, functionDefs, callsOn, nodeBasenameCallee, nodePathBindings, declarationCount,
  TRAVERSAL_PROBES, ABSOLUTE_PROBES, KEY_PROBES, KEY_PROBES_DEEP,
};
