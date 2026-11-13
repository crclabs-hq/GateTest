'use strict';
/**
 * Is the request value preceded, inside the expression that builds the path, by
 * a PROVEN-CONSTANT prefix? Only then can an absolute value (`/etc/passwd`,
 * `C:\x`) not take over the whole path. (This gates ONLY the absolute-path
 * probes; the `..` probes apply to every sink.)
 *
 * A prefix (or a `{ root }` option) is credited only when PROVEN constant, never
 * because it merely is not visibly request data. Proven constant:
 *   (a) a non-empty string literal, or a template with no substitutions;
 *   (b) __dirname, path.dirname(__filename), import.meta.dirname, process.cwd(), os.tmpdir();
 *   (c) an identifier this file declares exactly once as `const X = <proven>`
 *       (and never assigns again), or one hop through a relative import of such a
 *       const (target judged the same way, no second hop);
 *   (d) a `+` concatenation, a template with proven holes, or path.join /
 *       path.resolve (Node's path, unshadowed) of proven constants.
 * Everything else is NOT a prefix: an alias or destructuring of request data, a
 * free identifier or parameter, `this.x`, any other call, a `let`/`var`, an
 * empty literal. At least one non-empty proven segment must precede the value
 * and NOTHING unproven may precede it. A sendFile/download/send `{ root }` option
 * counts the same way, and `''` and `'/'` confine nothing, so they never count.
 */

const { esc, closeParen } = require('./guard-text');
const { nodePathBindings, declarationCount } = require('./guard-proofs');

const MAX_DEPTH = 4;
const NON_EMPTY_STRING = /^(?:'(?:[^'\\]|\\.)+'|"(?:[^"\\]|\\.)+"|`[^`$\\]+`)$/;
const EMPTY_STRING = /^(?:''|""|``)$/;
const KNOWN_CONSTANTS = /^(?:__dirname|import\s*\.\s*meta\s*\.\s*dirname|process\s*\.\s*cwd\s*\(\s*\)|os\s*\.\s*tmpdir\s*\(\s*\)|path\s*\.\s*dirname\s*\(\s*__filename\s*\))$/;

/** Split `text` (raw) at top-level `sep`, using the same-offset `code` for structure. */
function splitTop(code, raw, sep) {
  const parts = [];
  let depth = 0;
  let from = 0;
  for (let k = 0; k < code.length; k++) {
    const ch = code[k];
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth--;
    else if (ch === sep && depth === 0) { parts.push([code.slice(from, k), raw.slice(from, k)]); from = k + 1; }
  }
  parts.push([code.slice(from), raw.slice(from)]);
  return parts;
}

/** `{ ok, empty }` for an expression: ok = proven constant, empty = it is certainly the empty string. */
function constant(code, raw, ctx, depth = 0) {
  const t = raw.trim();
  if (depth > MAX_DEPTH || t === '') return { ok: false, empty: false };
  if (EMPTY_STRING.test(t)) return { ok: true, empty: true };
  if (NON_EMPTY_STRING.test(t) || KNOWN_CONSTANTS.test(t)) return { ok: true, empty: false };
  if (/^[A-Za-z_$][\w$]*$/.test(t)) return identifierConstant(t, ctx, depth);
  const c = code.trim();
  if (c.startsWith('(') && closeParen(c, 0) === c.length - 1) return constant(c.slice(1, -1), t.slice(t.indexOf('(') + 1, t.lastIndexOf(')')), ctx, depth + 1);
  const plus = splitTop(c, t, '+');
  if (plus.length > 1) return sequence(plus, ctx, depth);
  const join = /^([A-Za-z_$][\w$]*)\s*\.\s*(?:(?:posix|win32)\s*\.\s*)?(?:join|resolve)\s*\(/.exec(c);
  if (join && nodePathBindings(ctx.masked, ctx.lines).pathNames.has(join[1]) && closeParen(c, join[0].length - 1) === c.length - 1) {
    return sequence(splitTop(c.slice(join[0].length, -1), t.slice(join[0].length, -1), ','), ctx, depth);
  }
  return { ok: false, empty: false };
}

/** Every part must be proven; the result is non-empty if any part is. */
function sequence(parts, ctx, depth) {
  const results = parts.map(([c, r]) => constant(c, r, ctx, depth + 1));
  return { ok: results.every((x) => x.ok), empty: results.every((x) => x.empty) };
}

/** An identifier declared exactly once, as `const X = <proven>`; else one hop through a relative import. */
function identifierConstant(name, ctx, depth) {
  const declared = ctx.masked.findIndex((l) => new RegExp(`\\bconst\\s+${esc(name)}\\s*=`).test(l || ''));
  if (declared !== -1) {
    if (declarationCount(ctx.masked, name) !== 1) return { ok: false, empty: false };
    const raw = ctx.lines[declared];
    const code = ctx.masked[declared];
    const eq = code.indexOf('=', code.search(new RegExp(`\\bconst\\s+${esc(name)}\\s*=`)));
    const end = code.endsWith(';') ? code.length - 1 : code.length;
    return constant(code.slice(eq + 1, end), raw.slice(eq + 1, end), ctx, depth + 1);
  }
  const hop = ctx.resolve ? ctx.resolve(name) : null;
  if (!hop) return { ok: false, empty: false };
  return identifierConstant(hop.name, { lines: hop.lines, masked: hop.masked, resolve: null }, depth + 1);
}

/** Index of the value's first occurrence on the masked line, as a regex tolerant of spaces around dots. */
function valueRegex(expr) {
  return new RegExp(esc(expr).replace(/\\\./g, '\\s*\\.\\s*'));
}

/** Walk back from `at` to the start of its own argument, the enclosing call's `(`, and a template's opening backtick. */
function enclosing(code, at) {
  let depth = 0;
  let argStart = -1;
  let template = -1;
  for (let k = at - 1; k >= 0; k--) {
    const ch = code[k];
    if (ch === ')' || ch === ']' || ch === '}') depth++;
    else if (ch === '(' || ch === '[' || ch === '{') {
      if (depth === 0 && ch === '{' && code[k - 1] === '$') continue; // the value's own `${` hole
      if (depth === 0) return { argStart: argStart === -1 ? k + 1 : argStart, open: ch === '(' ? k : -1, template };
      depth--;
    } else if (ch === ',' && depth === 0 && argStart === -1) argStart = k + 1;
    else if (ch === '`' && depth === 0 && template === -1) template = k + 1;
  }
  return { argStart: argStart === -1 ? 0 : argStart, open: -1, template };
}

/** `a + b +` -> its operands as [code, raw]; null when text precedes the value that is not "<operand> +". */
function concatOperands(codeBefore, rawBefore) {
  if (rawBefore.trim() === '') return [];
  if (!/\+\s*$/.test(rawBefore)) return null;
  return splitTop(codeBefore.replace(/\+\s*$/, ''), rawBefore.replace(/\+\s*$/, ''), '+');
}

/** The parts that precede the value, each as [code, raw]; null when the shape is not understood. */
function precedingParts(code, raw, from, at, kind) {
  const codeBefore = code.slice(from, at);
  const rawBefore = raw.slice(from, at);
  if (kind === 'template') return templateParts(rawBefore);
  if (kind === 'concat') return concatOperands(codeBefore, rawBefore);
  // path.join(a, b, <own argument prefix> VALUE): the earlier arguments, then the value's own prefix.
  const args = splitTop(codeBefore, rawBefore, ',');
  const own = args.pop();
  const ownParts = concatOperands(own[0], own[1]);
  return ownParts === null ? null : args.concat(ownParts);
}

/** Static text and `${hole}` expressions before the value's own hole, as [code, raw] parts. */
function templateParts(rawBefore) {
  const body = rawBefore.replace(/\$\{\s*$/, '');
  const out = [];
  let k = 0;
  while (k < body.length) {
    const hole = body.indexOf('${', k);
    const stop = hole === -1 ? body.length : hole;
    if (stop > k) { const lit = `\`${body.slice(k, stop)}\``; out.push([lit, lit]); }
    if (hole === -1) break;
    const close = body.indexOf('}', hole);
    if (close === -1) return null;
    const inner = body.slice(hole + 2, close);
    out.push([inner, inner]);
    k = close + 1;
  }
  return out;
}

/**
 * @param {string} code masked sink line (strings blanked, offsets preserved)
 * @param {string} raw the same line, unmasked
 * @param {string} expr the request expression (normalised, e.g. `req.query.name`)
 * @param {{lines: string[], masked: string[], resolve?: Function}} ctx the file
 */
function valueIsPrefixed(code, raw, expr, ctx) {
  const hit = valueRegex(expr).exec(code);
  if (!hit) return false;
  let at = hit.index;
  // A value passed straight through a wrapper (path.normalize(v), String(v)) is judged where the wrapper sits.
  for (let hops = 0; hops < 6; hops++) {
    const { argStart, open, template } = enclosing(code, at);
    const callee = open > 0 ? /([\w$.]+)\s*$/.exec(code.slice(0, open)) : null;
    const isJoin = !!callee && /(?:^|\.)join$/.test(callee[1]);
    const inTemplate = !isJoin && template !== -1 && template > argStart;
    const from = isJoin ? open + 1 : (inTemplate ? template : argStart);
    const parts = precedingParts(code, raw, from, at, isJoin ? 'join' : (inTemplate ? 'template' : 'concat'));
    if (parts === null) return false;
    if (parts.length > 0 || isJoin) {
      const seq = sequence(parts, ctx, 0);
      return parts.length > 0 && seq.ok && !seq.empty;
    }
    if (!callee) return false;
    at = open - callee[1].length;
  }
  return false;
}

/**
 * `res.sendFile(v, { root })`, `res.download(v, { root: X })`, `send(req, v, { root: X })`:
 * Express confines the value to a PROVEN-CONSTANT, non-trivial root. An absent option,
 * `''`, `'/'`, a request alias, a free identifier or a call confines nothing.
 */
function sendFileRootIsConstant(raw, expr, ctx) {
  const m = new RegExp(`(?:sendFile|download|send)\\s*\\((?:[^;]*?,)?\\s*${esc(expr).replace(/\\\./g, '\\s*\\.\\s*')}\\s*,\\s*\\{([^}]*)\\}`).exec(raw);
  if (!m) return false;
  const prop = /(?:^|,)\s*root\s*(?::\s*([^,]+?))?\s*(?=,|$)/.exec(m[1]);
  if (!prop) return false;
  const text = (prop[1] === undefined ? 'root' : prop[1]).trim();
  const value = constant(text, text, ctx, 0);
  if (!value.ok || value.empty) return false;
  return !/^(?:'\/'|"\/"|`\/`)$/.test(text) && !trivialRootConstant(text, ctx);
}

/** A const that resolves to '/' (or '') confines nothing either. */
function trivialRootConstant(name, ctx) {
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) return false;
  const at = ctx.masked.findIndex((l) => new RegExp(`\\bconst\\s+${esc(name)}\\s*=`).test(l || ''));
  return at !== -1 && /=\s*(?:'\/'|"\/"|`\/`|''|""|``)\s*;?\s*$/.test(ctx.lines[at] || '');
}

module.exports = { valueIsPrefixed, sendFileRootIsConstant };
