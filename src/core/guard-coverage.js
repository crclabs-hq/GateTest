'use strict';
/**
 * Does a guard cover THIS value before THIS sink? One definition (Doctrine 4).
 *
 * The shape it replaces is a window of lines around a sink in which any guard
 * KEYWORD clears the finding:
 *
 *     if (req.query.mode.startsWith('x')) { ... }
 *     fs.readFile('/data/' + req.query.name, cb);     // "guarded" by startsWith
 *
 * A guard counts only when all of these hold:
 *   1. its CONDITION references the tainted expression that reaches the sink
 *      (the expression itself, an alias of it through a value-preserving
 *      wrapper, a variable derived from it by resolve/normalize/join/relative/
 *      realpath/basename, or a variable holding a check on it), and that alias
 *      was assigned BEFORE the guard and not reassigned between guard and sink;
 *   2. it performs a guard operation (the caller's `isGuardOp`, tested on the
 *      raw text because the operand is often a string: includes('..')), or is
 *      a call of a helper predicate on the value;
 *   3. it DOMINATES the sink and has the right polarity: an `if` that STARTS
 *      on its own line whose body exits (return/throw/continue/break/
 *      process.exit) when the condition REJECTS, with the enclosing block still
 *      open at the sink; or an `if` whose body contains the sink when the
 *      condition ACCEPTS; a `switch` with an exiting default; an assert-style
 *      call; or a guard on the sink's own line. A response call without a
 *      `return` is not an exit. A guard in a block that closed before the
 *      sink, in a callback, or in a try that swallows its throw covers nothing.
 *
 * Inline wrapping (`basename(<expr>)` inside the sink) is `wrappedBy`.
 *
 * Pure functions over `lines` (raw) and `masked` (BaseModule._maskedLines:
 * strings blanked, comments removed, offsets preserved).
 */

const MAX_BACK = 40;
const MAX_SPAN = 12;
const EXIT_RE = /\b(?:return|throw|continue|break)\b|\bprocess\s*\.\s*exit\b/;
const ASSERT_RE = /\b(?:assert|invariant|expect|ensure|check)\w*\s*\(/;
const DERIVE_RE = /\b(?:resolve|normalize|join|relative|realpath|realpathSync|basename)\s*\(/;
// Transforms that can re-introduce `..` or `/` after a check made on the raw value.
const DECODE_RE = /\bdecodeURI(?:Component)?\b|\bunescape\b|\batob\b|\bBuffer\s*\.\s*from\b|\bJSON\s*\.\s*parse\b/;
const REPLACE_CALL_RE = /\.\s*replace(?:All)?\s*\(/;
const ASSIGN_RE = /(?:\b(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=(?![=>])\s*(.*)$/;
const DESTRUCTURE_RE = /\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*([^;]*?)\s*;?\s*$/;
const WEAK_PREFIXES = new Set(['', '/', '\\', '.', './']);
const BUILTIN_CALLS = /^(?:typeof|String|Number|Boolean|parseInt|parseFloat|isNaN|isFinite|Array\.isArray|Number\.isNaN|Number\.isFinite|Number\.isInteger|JSON\.\w+|Object\.\w+|decodeURIComponent|encodeURIComponent|require|console\.\w+|log|Buffer\.\w+|path\.(?:join|resolve|normalize|basename|dirname|extname))$/;

const norm = (s) => String(s || '').replace(/\s*\.\s*/g, '.').replace(/\s+/g, ' ');
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const word = (name) => new RegExp(`(?<![\\w$.])${esc(name)}(?![\\w$])`);

/** Normalised request-data expressions found on a masked line. */
function taintedExpressions(maskedLine, rootRe) {
  const out = new Set();
  const re = new RegExp(rootRe.source, 'g');
  let m;
  const text = maskedLine || '';
  while ((m = re.exec(text)) !== null) {
    let expr = norm(m[0]);
    // `req.query.name.trim()`: the method is not part of the value.
    if (/^\s*\(/.test(text.slice(m.index + m[0].length)) && expr.includes('.', expr.indexOf('.') + 1)) expr = expr.slice(0, expr.lastIndexOf('.'));
    out.add(expr);
  }
  return [...out];
}

/** Does normalised text reference `expr` as a whole token path? */
function references(text, expr) {
  return new RegExp(`(?<![\\w$.])${esc(expr)}(?![\\w$])`).test(norm(text));
}

/** Index of the `)` closing the `(` at `open` in `text`, or -1. */
function closeParen(text, open) {
  let depth = 0;
  for (let k = open; k < text.length; k++) {
    if (text[k] === '(') depth++;
    else if (text[k] === ')' && --depth === 0) return k;
  }
  return -1;
}

/**
 * The value a wrapper passes through: `String(x)`, `x.toString()`,
 * `decodeURIComponent(x)`, `(x || '').trim()`, `x as string`, `x!`. A
 * wrapped alias carries the same attacker value, so a guard on it counts.
 */
function unwrapValue(rhs) {
  let s = norm(rhs).replace(/;\s*$/, '').trim();
  for (let k = 0; k < 8; k++) {
    const before = s;
    s = s.replace(/\s+as\s+[\w.<>[\]| ]+$/, '').replace(/!$/, '').trim();
    if (s.startsWith('(') && closeParen(s, 0) === s.length - 1) s = s.slice(1, -1).trim();
    const call = s.match(/^(?:String|decodeURIComponent|decodeURI|unescape)\(/);
    if (call && closeParen(s, call[0].length - 1) === s.length - 1) s = s.slice(call[0].length, -1).trim();
    s = s.replace(/\.(?:toString|trim|toLowerCase|toUpperCase|normalize)\(\s*\)$/, '');
    s = s.replace(/\s*(?:\|\||\?\?)\s*(?:''|""|``)$/, '');
    if (s === before) break;
  }
  return s;
}

/** Is `expr` an argument inside a call to one of `fnRe`'s functions on this line? */
function wrappedBy(maskedLine, expr, fnRe) {
  const text = maskedLine || '';
  const re = new RegExp(`(?:${fnRe.source})\\s*\\(`, 'g');
  let m;
  while ((m = re.exec(text)) !== null) {
    const open = m.index + m[0].length - 1;
    const close = closeParen(text, open);
    if (references(text.slice(open, close === -1 ? text.length : close), expr)) return true;
  }
  return false;
}

/**
 * Names that carry `exprs` toward the sink, each with the line it was assigned
 * on: plain aliases (through value-preserving wrappers and destructuring),
 * path derivations, and "check" variables that hold a guard result.
 * @returns {{recs: {name: string, line: number, kind: string, rhs: string, raw: string}[], assigns: Map<string, number[]>}}
 */
function carriers(masked, lines, sinkIdx, exprs, isGuardOp) {
  const recs = [];
  const assigns = new Map();
  const live = [...exprs];
  for (let j = Math.max(0, sinkIdx - MAX_BACK); j < sinkIdx; j++) {
    const code = masked[j] || '';
    if (!code.includes('=')) continue;
    const dm = DESTRUCTURE_RE.exec(code);
    if (dm) {
      const parent = unwrapValue(dm[2]);
      for (const part of dm[1].split(',')) {
        const [key, alias] = part.split('=')[0].split(':').map((x) => x.trim());
        const name = alias || key;
        if (name && exprs.includes(`${parent}.${key}`)) { recs.push({ name, line: j, kind: 'alias', rhs: '', raw: '' }); live.push(name); }
      }
      continue;
    }
    const m = ASSIGN_RE.exec(code);
    if (!m) continue;
    const name = m[1];
    (assigns.get(name) || assigns.set(name, []).get(name)).push(j);
    const start = m.index + m[0].length - m[2].length;
    const rhs = norm(m[2]).replace(/;\s*$/, '');
    const raw = (lines[j] || '').slice(start).replace(/;\s*$/, '');
    const hits = live.some((e) => references(rhs, e));
    if (!hits) continue;
    if (live.includes(unwrapValue(rhs))) recs.push({ name, line: j, kind: 'alias', rhs, raw });
    else if (DERIVE_RE.test(rhs)) recs.push({ name, line: j, kind: 'derived', rhs, raw });
    else if (isGuardOp(rhs, raw)) recs.push({ name, line: j, kind: 'check', rhs, raw });
    if (recs.length && recs[recs.length - 1].line === j && recs[recs.length - 1].kind !== 'check') live.push(name);
  }
  return { recs, assigns };
}

// ---- condition polarity -------------------------------------------------

/** Split `{m, r}` (masked, raw; same offsets) at top-level `op`. */
function splitTop(m, r, op) {
  const parts = [];
  let depth = 0;
  let from = 0;
  for (let k = 0; k < m.length; k++) {
    const ch = m[k];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (depth === 0 && m.startsWith(op, k)) {
      parts.push({ m: m.slice(from, k), r: r.slice(from, k) });
      from = k + op.length;
      k += op.length - 1;
    }
  }
  parts.push({ m: m.slice(from), r: r.slice(from) });
  return parts;
}

/** Trim whitespace and strip balanced outer parentheses (keeping offsets in step). */
function strip(p) {
  let { m, r } = p;
  for (;;) {
    const lead = m.length - m.trimStart().length;
    m = m.trim(); r = r.slice(lead, lead + m.length);
    if (m.startsWith('(') && closeParen(m, 0) === m.length - 1) { m = m.slice(1, -1); r = r.slice(1, -1); } else return { m, r };
  }
}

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

/** Names of helpers called on the guarded value that could NOT be shown to validate it. */
function unprovenHelpers(lines, masked, sinkIdx, tainted, proveHelper) {
  const ctx = { lines, masked, proveHelper, refs: tainted };
  const names = [];
  for (let g = sinkIdx - 1; g >= Math.max(0, sinkIdx - MAX_BACK); g--) {
    const stmt = /\bif\s*\(/.test(masked[g] || '') ? ifAt(masked, lines, g) : null;
    if (!stmt) continue;
    for (const c of callsOn(stmt.m, tainted)) {
      if (!provenHelperCall(stmt.m, tainted, ctx) && !names.includes(c.name)) names.push(c.name);
    }
  }
  return names;
}

/** Kind and polarity of one leaf test: deny-list style or allow-list style. */
function leafKind(p, ctx) {
  let { m, r } = strip(p);
  let neg = false;
  while (m.startsWith('!') && m[1] !== '=') { neg = !neg; ({ m, r } = strip({ m: m.slice(1), r: r.slice(1) })); }
  if (/\)\s*===?\s*false\s*$/.test(r)) { neg = !neg; r = r.replace(/\s*===?\s*false\s*$/, ''); m = m.replace(/\s*===?\s*false\s*$/, ''); }
  else if (/\)\s*===?\s*true\s*$/.test(r)) { r = r.replace(/\s*===?\s*true\s*$/, ''); m = m.replace(/\s*===?\s*true\s*$/, ''); }
  if (/indexOf\s*\([^)]*\)\s*(?:===?|<)\s*(?:-1|0)\b/.test(r) && !/indexOf\s*\([^)]*\)\s*===?\s*0\b/.test(r)) neg = !neg;
  if (/(?:!==|!=)\s*['"`](?:__proto__|constructor|prototype)['"`]|['"`](?:__proto__|constructor|prototype)['"`]\s*(?:!==|!=)/.test(r)) neg = !neg;
  const deny = ctx.denyNames.some((n) => word(n).test(m)) || /['"`]\.\.['"`]/.test(r)
    || /['"`](?:__proto__|constructor|prototype)['"`]/.test(r);
  if (deny) return { kind: 'deny', neg };
  if (/\bstartsWith\s*\(/.test(r) && weakPrefix(r, ctx)) return { kind: 'none', neg };
  const allow = /\b(?:hasOwnProperty|hasOwn)\b|\.startsWith\s*\(/.test(m)
    || (/\.test\s*\(/.test(m) && regexGuards(r, ctx.probes))
    || listAllows(m, r, ctx)
    || provenHelperCall(m, ctx.refs, ctx);
  return allow ? { kind: 'allow', neg } : { kind: 'none', neg };
}

/** `x.startsWith('/')`, `startsWith('')`, `startsWith(<attacker value>)` prove nothing. */
function weakPrefix(raw, ctx) {
  const arg = (raw.match(/\bstartsWith\s*\(\s*([^,)]*)/) || [])[1];
  if (arg === undefined) return false;
  const lit = arg.trim().match(/^(['"`])(.*)\1$/);
  if (lit) return WEAK_PREFIXES.has(lit[2]);
  return ctx.refs.some((e) => references(arg, e));
}

/** `!( … )` around a group: its polarity is the group's, inverted. */
function negatedGroup(p) {
  const s = strip(p);
  if (!s.m.startsWith('!') || s.m[1] === '=') return null;
  const inner = { m: s.m.slice(1).trim(), r: s.r.slice(1).trim() };
  return inner.m.startsWith('(') && closeParen(inner.m, 0) === inner.m.length - 1 ? inner : null;
}

/** True when the condition, being TRUE, means the value was rejected. */
function rejects(p, ctx) {
  const group = negatedGroup(p);
  if (group) return accepts(group, ctx);
  const s = strip(p);
  const ors = splitTop(s.m, s.r, '||');
  if (ors.length > 1) return ors.some((o) => rejects(o, ctx));
  if (splitTop(s.m, s.r, '&&').length > 1) return false;
  const k = leafKind(p, ctx);
  return (k.kind === 'deny' && !k.neg) || (k.kind === 'allow' && k.neg);
}

/** True when the condition, being TRUE, means the value was accepted. */
function accepts(p, ctx) {
  const group = negatedGroup(p);
  if (group) return rejects(group, ctx);
  const s = strip(p);
  const ors = splitTop(s.m, s.r, '||');
  if (ors.length > 1) return ors.every((o) => accepts(o, ctx));
  const ands = splitTop(s.m, s.r, '&&');
  if (ands.length > 1) return ands.some((o) => accepts(o, ctx));
  const k = leafKind(p, ctx);
  return (k.kind === 'deny' && k.neg) || (k.kind === 'allow' && !k.neg);
}

// ---- statements ---------------------------------------------------------

const ifCache = new WeakMap();

/** The `if` statement that STARTS on line g: its condition, body and body line range. */
function ifAt(masked, lines, g) {
  let byLine = ifCache.get(masked);
  if (!byLine) { byLine = new Map(); ifCache.set(masked, byLine); }
  if (byLine.has(g)) return byLine.get(g);
  const found = parseIf(masked, lines, g);
  byLine.set(g, found);
  return found;
}

function parseIf(masked, lines, g) {
  const fm = /\bif\s*\(/.exec(masked[g] || '');
  if (!fm) return null;
  const text = masked.slice(g, g + MAX_SPAN).join('\n');
  const rawText = lines.slice(g, g + MAX_SPAN).join('\n');
  const open = fm.index + fm[0].length - 1;
  const close = closeParen(text, open);
  if (close === -1) return null;
  let bodyStart = close + 1;
  while (/\s/.test(text[bodyStart] || '')) bodyStart++;
  let bodyEnd = text.indexOf('\n', bodyStart);
  if (text[bodyStart] === '{') {
    let depth = 0;
    bodyEnd = text.length;
    for (let k = bodyStart; k < text.length; k++) {
      if (text[k] === '{') depth++;
      else if (text[k] === '}' && --depth === 0) { bodyEnd = k; break; }
    }
  }
  if (bodyEnd === -1) bodyEnd = text.length;
  const lineOf = (pos) => g + (text.slice(0, pos).match(/\n/g) || []).length;
  return {
    startCol: fm.index,
    m: text.slice(open, close + 1),
    r: rawText.slice(open, close + 1),
    body: text.slice(bodyStart, bodyEnd),
    first: lineOf(bodyStart),
    last: lineOf(bodyEnd),
  };
}

/** Is the guard's enclosing block still open at the sink? Counted from the statement itself. */
function scopeStaysOpen(masked, g, s, startCol) {
  let depth = 0;
  for (let j = g; j < s; j++) {
    const text = j === g ? (masked[j] || '').slice(startCol) : (masked[j] || '');
    for (const ch of text) {
      if (ch === '{') depth++;
      else if (ch === '}' && --depth < 0) return false;
    }
  }
  return true;
}

/** Carriers usable by a guard on line g: assigned before it, not reassigned before the sink. */
function refsAt(ctx, g) {
  const out = ctx.tainted.filter((e) => !reassignedBetween(ctx, e, g));
  const checks = [];
  const latest = new Map();
  for (const rec of ctx.recs) {
    if (rec.line < g && (!latest.has(rec.name) || latest.get(rec.name).line < rec.line)) latest.set(rec.name, rec);
  }
  for (const rec of latest.values()) {
    // Any other assignment of the name between the alias and the sink makes it a different value.
    if ((ctx.assigns.get(rec.name) || []).some((l) => l > rec.line && l < ctx.sinkIdx)) continue;
    (rec.kind === 'check' ? checks : out).push(rec.kind === 'check' ? rec : rec.name);
  }
  return { refs: out, checks };
}

/** Is the tainted expression itself assigned between the guard and the sink? */
function reassignedBetween(ctx, expr, g) {
  const re = new RegExp(`(?<![\\w$.])${esc(expr)}\\s*=(?![=>])`);
  for (let l = g + 1; l < ctx.sinkIdx; l++) if (re.test(norm(ctx.masked[l] || ''))) return true;
  return false;
}

/** Replace check variables in a condition by the check they hold. */
function expandChecks(cond, checks) {
  let m = cond.m;
  let r = cond.r;
  for (const c of checks) {
    if (!word(c.name).test(m)) continue;
    m = m.replace(new RegExp(`(?<![\\w$.])${esc(c.name)}(?![\\w$])`, 'g'), `(${c.rhs})`);
    r = r.replace(new RegExp(`(?<![\\w$.])${esc(c.name)}(?![\\w$])`, 'g'), `(${c.raw})`);
  }
  return { m, r };
}

/** The context leafKind judges a test in. */
function kindContext(ctx, refs) {
  return { refs, denyNames: ctx.denyNames, lines: ctx.lines, masked: ctx.masked, probes: ctx.probes, proveHelper: ctx.proveHelper };
}

function ifCovers(ctx, g, stmt) {
  const { refs, checks } = refsAt(ctx, g);
  const { m, r } = expandChecks(stmt, checks);
  if (!refs.some((e) => references(m, e))) return false;
  const kctx = kindContext(ctx, refs);
  if (!(ctx.isGuardOp(m, r) || provenHelperCall(m, refs, kctx) || checks.length)) return false;
  if (ctx.decodes && !(DECODE_RE.test(r) || REPLACE_CALL_RE.test(r))) return false;
  const cond = { m, r };
  if (ctx.sinkIdx >= stmt.first && ctx.sinkIdx <= stmt.last) return accepts(cond, kctx);
  return rejects(cond, kctx) && EXIT_RE.test(stmt.body) && stmt.last < ctx.sinkIdx
    && scopeStaysOpen(ctx.masked, g, ctx.sinkIdx, stmt.startCol);
}

/** `switch (x) { … default: return … }` narrows x to the listed cases. */
function switchCovers(ctx, g, names) {
  const { masked, sinkIdx } = ctx;
  const sm = /\bswitch\s*\(/.exec(masked[g] || '');
  if (!sm) return false;
  const text = masked.slice(g, g + MAX_SPAN * 3).join('\n');
  const open = sm.index + sm[0].length - 1;
  const close = closeParen(text, open);
  if (close === -1 || !names.some((e) => references(text.slice(open, close + 1), e))) return false;
  const bs = text.indexOf('{', close);
  let depth = 0;
  let end = -1;
  for (let k = bs; k >= 0 && k < text.length; k++) {
    if (text[k] === '{') depth++;
    else if (text[k] === '}' && --depth === 0) { end = k; break; }
  }
  if (end === -1) return false;
  const last = g + (text.slice(0, end).match(/\n/g) || []).length;
  const def = /\bdefault\s*:([\s\S]*)$/.exec(text.slice(bs, end));
  return !!def && EXIT_RE.test(def[1]) && last < sinkIdx && scopeStaysOpen(masked, g, sinkIdx, sm.index);
}

function assertCovers(ctx, g) {
  const code = ctx.masked[g] || '';
  const am = ASSERT_RE.exec(code);
  if (!am) return false;
  const { refs } = refsAt(ctx, g);
  const close = closeParen(code, am.index + am[0].length - 1);
  const inner = { m: code.slice(am.index + am[0].length, close === -1 ? code.length : close), r: '' };
  inner.r = (ctx.lines[g] || '').slice(am.index + am[0].length, am.index + am[0].length + inner.m.length);
  return refs.some((e) => references(inner.m, e)) && ctx.isGuardOp(inner.m, inner.r)
    && accepts(inner, kindContext(ctx, refs)) && scopeStaysOpen(ctx.masked, g, ctx.sinkIdx, am.index);
}

/** `A || abort(res);` — continues only when A holds, if `abort` is a function in this file that throws or exits. */
function orExitCovers(ctx, g) {
  const code = ctx.masked[g] || '';
  const m = /^(\s*)(.+?)\s*\|\|\s*([A-Za-z_$][\w$]*)\s*\(([^()]*)\)\s*;?\s*$/.exec(code);
  if (!m) return false;
  const def = functionDefs(ctx.masked, ctx.lines).get(m[3]);
  if (!def || !/\bthrow\b|\bprocess\s*\.\s*exit\b/.test(def.code)) return false;
  const { refs } = refsAt(ctx, g);
  const cond = { m: m[2], r: (ctx.lines[g] || '').slice(m[1].length, m[1].length + m[2].length) };
  return refs.some((e) => references(cond.m, e)) && ctx.isGuardOp(cond.m, cond.r)
    && accepts(cond, kindContext(ctx, refs)) && scopeStaysOpen(ctx.masked, g, ctx.sinkIdx, m[1].length);
}

/**
 * @param {object} a
 * @param {string[]} a.lines       raw lines
 * @param {string[]} a.masked      masked lines (same indexing)
 * @param {number}   a.sinkIdx     0-based sink line
 * @param {string[]} a.tainted     expressions reaching the sink (taintedExpressions)
 * @param {(condMasked: string, condRaw: string) => boolean} a.isGuardOp
 *        does this condition perform the guard operation?
 * @param {string[]} [a.denyNames] identifiers that name a deny-list (a hit
 *        means REJECT), e.g. a `BLOCKED` array of `__proto__`/`constructor`
 * @param {string[]} [a.probes] strings a `/^…$/.test(x)` guard must reject
 *        (path steps, poison keys); with none, no regex counts as a guard
 * @param {(body: string, param: string) => boolean} [a.proveHelper] does a
 *        same-file helper's body really check its parameter? Without it, no
 *        helper call counts as a guard
 * @returns {boolean} true when a guard on the SAME value dominates the sink
 */
function guardCoversSink({ lines, masked, sinkIdx, tainted, isGuardOp, denyNames = [], probes = null, proveHelper = null }) {
  if (!tainted || tainted.length === 0) return false;
  const sinkCode = masked[sinkIdx] || '';
  const sameLine = isGuardOp(sinkCode, lines[sinkIdx] || '') && /&&|\?|\|\|/.test(sinkCode)
    && tainted.some((e) => references(sinkCode, e));
  if (sameLine) return true;
  const from = Math.max(0, sinkIdx - MAX_BACK);
  let ctx = null;
  for (let g = sinkIdx - 1; g >= from; g--) {
    const code = masked[g] || '';
    if (!/\b(?:if|switch)\s*\(|\w\s*\(/.test(code)) continue;
    if (!ctx) {
      const { recs, assigns } = carriers(masked, lines, sinkIdx, tainted, isGuardOp);
      const decodes = tainted.some((e) => wrappedBy(sinkCode, e, DECODE_RE) || new RegExp(`(?<![\\w$.])${esc(e)}\\s*${REPLACE_CALL_RE.source}`).test(norm(sinkCode)));
      ctx = { lines, masked, sinkIdx, tainted, isGuardOp, denyNames, probes, proveHelper, recs, assigns, decodes };
    }
    const stmt = ifAt(masked, lines, g);
    const covered = stmt ? ifCovers(ctx, g, stmt)
      : /\bswitch\s*\(/.test(code) ? switchCovers(ctx, g, refsAt(ctx, g).refs) : (assertCovers(ctx, g) || orExitCovers(ctx, g));
    if (covered) return true;
  }
  return false;
}

/** For other rules: does an earlier `switch` with an exiting default narrow one of `names` before line `idx`? */
function narrowedBySwitch(lines, masked, idx, names) {
  const ctx = { lines, masked, sinkIdx: idx };
  for (let g = idx - 1; g >= Math.max(0, idx - MAX_BACK); g--) {
    if (/\bswitch\s*\(/.test(masked[g] || '') && switchCovers(ctx, g, names)) return true;
  }
  return false;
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
  guardCoversSink, taintedExpressions, wrappedBy, references, carriers, unwrapValue, narrowedBySwitch,
  functionDefs, unprovenHelpers, regexGuards,
  TRAVERSAL_PROBES, KEY_PROBES, KEY_PROBES_DEEP, traversalHelperProves, pollutionHelperProves,
};
