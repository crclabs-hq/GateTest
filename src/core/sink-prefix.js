'use strict';
/**
 * Is the request value preceded, inside the expression that builds the path, by
 * a PROVEN-CONSTANT prefix? Only then can an absolute value (`/etc/passwd`,
 * `C:\x`) not take over the whole path. (This gates ONLY the absolute-path
 * probes; the `..` probes apply to every sink.)
 *
 * A prefix (or a `{ root }` option) is credited only when PROVEN constant, never
 * because it merely is not visibly request data. Proven constant:
 *   (a) a non-empty string literal or a substitution-free template;
 *   (b) __dirname, path.dirname(__filename), import.meta.dirname, process.cwd(),
 *       os.tmpdir() (and `os`, `process`, `__dirname` not redeclared in the file);
 *   (c) an identifier declared exactly once as `const X = <proven>` (see
 *       decl-index.js; never assigned again), or one hop through a relative
 *       import of such a const (target judged the same way, no second hop);
 *   (d) a `+` chain, a template with proven holes, or Node's path.join /
 *       path.resolve (path bound to Node's module in this file) of proven constants.
 * At least one non-empty proven segment must precede the value and NOTHING
 * unproven may precede it. A prefix whose statically known value is the filesystem
 * root ('', '/', '//', '\\', 'C:\\', 'C:/', 'c:', only separators) confines nothing
 * and never counts, however it is written, held in a const, imported, or produced
 * by path.join('/') / path.resolve('/'). A value that is not statically known
 * (__dirname, process.cwd()) counts. The same rule decides a sendFile root.
 *
 * Everything is answered from the per-file index (decl-index.js): the work per
 * sink does not scan the file's lines.
 */

const nodePath = require('path').posix;
const { esc, closeParen } = require('./guard-text');
const { nodePathBindings } = require('./guard-proofs');
const { fileIndex, declarationCount } = require('./decl-index');

// Structural nesting plus const links (about three levels per link); cycles end at the visited set first.
const MAX_DEPTH = 16;
const NO = Object.freeze({ ok: false, empty: false, value: null });
const NON_EMPTY_STRING = /^(?:'(?:[^'\\]|\\.)+'|"(?:[^"\\]|\\.)+"|`[^`$\\]+`)$/;
const EMPTY_STRING = /^(?:''|""|``)$/;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const JOIN_CALL = /^([A-Za-z_$][\w$]*)\s*\.\s*(?:(?:posix|win32)\s*\.\s*)?(join|resolve)\s*\(/;
const OS_BOUND = /\b(?:const|let|var)\s+os\s*=\s*require\(\s*['"](?:node:)?os['"]\s*\)|\bimport\s+(?:\*\s+as\s+)?os\s+from\s+['"](?:node:)?os['"]/;
const FILESYSTEM_ROOT = /^(?:[\\/]*|[A-Za-z]:[\\/]*)$/;
const TRAILING_PLUS = /\+\s*$/;
const TEMPLATE_HOLE_END = /\$\{\s*$/;
// A cache keyed by scanned text must not grow without bound across scans of a long-lived worker: cleared past this many entries.
const VALUE_REGEX_CACHE_MAX = 256;
const valueRegexCache = new Map();
const osCache = new WeakMap();

/**
 * Is `value` (statically known) a filesystem root: nothing a request value could be confined
 * under? THE one place a static prefix is judged, for `+` chains, templates, consts, imported
 * consts, path.join and sendFile roots alike: backslashes are read as separators and the value
 * is path-normalised first, so '/./', '/.', '/../', '/srv/..' and '/srv/x/../../' are all the
 * root, while './', '.', '../' and '/srv/data/../public/' (really /srv/public/) are not.
 */
function isFilesystemRoot(value) {
  if (value === null) return false;
  if (value === '') return true;
  return FILESYSTEM_ROOT.test(nodePath.normalize(value.replace(/\\/g, '/')));
}

/** Does `os` in this file name Node's os module (declared exactly once that way)? Answered once per file. */
function osIsNode(ctx) {
  let known = osCache.get(ctx.masked);
  if (known === undefined) {
    known = declarationCount(ctx.masked, 'os') === 1 && ctx.lines.some((l) => OS_BOUND.test(l));
    osCache.set(ctx.masked, known);
  }
  return known;
}

/** __dirname & friends, credited only if the file does not redeclare the global/module they come from. */
function knownConstant(t, ctx) {
  if (t === '__dirname') return declarationCount(ctx.masked, '__dirname') === 0;
  if (/^import\s*\.\s*meta\s*\.\s*dirname$/.test(t)) return true;
  if (/^process\s*\.\s*cwd\s*\(\s*\)$/.test(t)) return declarationCount(ctx.masked, 'process') === 0;
  if (/^os\s*\.\s*tmpdir\s*\(\s*\)$/.test(t)) return osIsNode(ctx);
  const dirname = /^([A-Za-z_$][\w$]*)\s*\.\s*dirname\s*\(\s*__filename\s*\)$/.exec(t);
  return !!dirname && nodePathBindings(ctx.masked, ctx.lines).pathNames.has(dirname[1]) && declarationCount(ctx.masked, '__filename') === 0;
}

/** Split `raw` at top-level `sep`, using the same-offset `code` for structure. */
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

/** `{ ok, empty, value }`: ok = proven constant, empty = certainly '', value = the statically known string (or null). */
function constant(code, raw, ctx, depth = 0, seen = new Map()) {
  const t = raw.trim();
  if (depth > MAX_DEPTH || t === '') return NO;
  if (EMPTY_STRING.test(t)) return { ok: true, empty: true, value: '' };
  if (NON_EMPTY_STRING.test(t)) return { ok: true, empty: false, value: t.slice(1, -1) };
  if (knownConstant(t, ctx)) return { ok: true, empty: false, value: null };
  if (IDENTIFIER.test(t)) return identifierConstant(t, ctx, depth, seen);
  const c = code.trim();
  if (t.length > 1 && t.startsWith('`') && t.endsWith('`') && t.includes('${')) {
    const parts = templateParts(t.slice(1, -1), false);
    return parts ? sequence(parts, ctx, depth, seen, 'concat') : NO;
  }
  if (c.startsWith('(') && closeParen(c, 0) === c.length - 1) return constant(c.slice(1, -1), t.slice(t.indexOf('(') + 1, t.lastIndexOf(')')), ctx, depth + 1, seen);
  const plus = splitTop(c, t, '+');
  if (plus.length > 1) return sequence(plus, ctx, depth, seen, 'concat');
  const join = JOIN_CALL.exec(c);
  if (join && nodePathBindings(ctx.masked, ctx.lines).pathNames.has(join[1]) && closeParen(c, join[0].length - 1) === c.length - 1) {
    return sequence(splitTop(c.slice(join[0].length, -1), t.slice(join[0].length, -1), ','), ctx, depth, seen, join[2]);
  }
  return NO;
}

/** The statically known value of parts combined as `concat`, `join` or `resolve`; null if any part is unknown. */
function combine(results, mode) {
  if (results.some((r) => r.value === null)) return null;
  const values = results.map((r) => r.value);
  if (mode === 'concat') return values.join('');
  if (mode === 'join') return nodePath.join(...values);
  return values.every((v) => v.startsWith('/')) ? nodePath.resolve(...values) : null;
}

/** Every part must be proven; non-empty if any part is; the value is known only if every part's is. */
function sequence(parts, ctx, depth, seen, mode = 'concat') {
  const results = parts.map(([c, r]) => constant(c, r, ctx, depth + 1, seen));
  return { ok: results.every((x) => x.ok), empty: results.every((x) => x.empty), value: combine(results, mode) };
}

/** An identifier declared exactly once as `const X = <proven>`; else one hop through a relative import. Cycles end at the visited set. */
function identifierConstant(name, ctx, depth, seen) {
  const index = fileIndex(ctx.masked);
  const init = index.constInit.get(name);
  if (init) {
    let names = seen.get(ctx.masked);
    if (!names) { names = new Set(); seen.set(ctx.masked, names); }
    if (names.has(name) || index.count.get(name) !== 1) return NO;
    names.add(name);
    const [code, raw] = splitTop(ctx.masked[init.line].slice(init.offset), ctx.lines[init.line].slice(init.offset), ';')[0];
    const result = constant(code, raw, ctx, depth + 1, seen);
    names.delete(name);
    return result;
  }
  const hop = ctx.resolve ? ctx.resolve(name) : null;
  if (!hop) return NO;
  return identifierConstant(hop.name, { lines: hop.lines, masked: hop.masked, resolve: null }, depth + 1, new Map());
}

/** The value's first occurrence on the masked line, as a regex tolerant of spaces around dots (built once per expression). */
function valueRegex(expr) {
  let re = valueRegexCache.get(expr);
  if (!re) {
    re = new RegExp(esc(expr).replace(/\\\./g, '\\s*\\.\\s*'));
    if (valueRegexCache.size >= VALUE_REGEX_CACHE_MAX) valueRegexCache.clear();
    valueRegexCache.set(expr, re);
  }
  return re;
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

/** Is this callee Node's path.join (path bound to the module in this file, unshadowed)? */
function isNodeJoin(callee, ctx) {
  const m = /^([A-Za-z_$][\w$]*)\s*\.\s*(?:(?:posix|win32)\s*\.\s*)?join$/.exec(callee);
  return !!m && nodePathBindings(ctx.masked, ctx.lines).pathNames.has(m[1]);
}

/** `a + b +` -> its operands as [code, raw]; null when text precedes the value that is not "<operand> +". */
function concatOperands(codeBefore, rawBefore) {
  if (rawBefore.trim() === '') return [];
  if (!TRAILING_PLUS.test(rawBefore)) return null;
  return splitTop(codeBefore.replace(TRAILING_PLUS, ''), rawBefore.replace(TRAILING_PLUS, ''), '+');
}

/** Static text and `${hole}` expressions before the value's own hole, as [code, raw] parts. */
function templateParts(rawBefore, openHole = true) {
  const body = openHole ? rawBefore.replace(TEMPLATE_HOLE_END, '') : rawBefore;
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
    const isJoin = !!callee && isNodeJoin(callee[1], ctx);
    const inTemplate = !isJoin && template !== -1 && template > argStart;
    const from = isJoin ? open + 1 : (inTemplate ? template : argStart);
    const kind = isJoin ? 'join' : (inTemplate ? 'template' : 'concat');
    const parts = precedingParts(code, raw, from, at, kind);
    if (parts === null) return false;
    if (parts.length > 0 || isJoin) {
      if (parts.length === 0) return false;
      const seq = sequence(parts, ctx, 0, new Map(), kind === 'join' ? 'join' : 'concat');
      return seq.ok && !seq.empty && !isFilesystemRoot(seq.value);
    }
    if (!callee) return false;
    at = open - callee[1].length;
  }
  return false;
}

/** Extract `{ ... }` body of a local options variable declared shortly before `sinkIdx` (never reassigned). */
function resolveOptionsObjectBody(ident, ctx, callCol = Infinity) {
  if (!ctx || !Array.isArray(ctx.lines) || !Array.isArray(ctx.masked)) return null;
  const endLine = typeof ctx.sinkIdx === 'number' ? ctx.sinkIdx : ctx.lines.length - 1;
  const declRe = new RegExp(`\\b(?:const|let|var)\\s+${esc(ident)}\\s*=\\s*\\{`);
  const reassignRe = new RegExp(`(?<!\\.)\\b${esc(ident)}\\s*(?:\\.\\s*root\\s*)?=(?!=)`);
  let foundLine = -1, openCol = -1;
  for (let ln = endLine; ln >= Math.max(0, endLine - 30); ln--) {
    const lineMask = ln === endLine ? (ctx.masked[ln] || '').slice(0, callCol) : (ctx.masked[ln] || '');
    const dm = declRe.exec(lineMask);
    if (dm) { foundLine = ln; openCol = dm.index + dm[0].length - 1; break; }
    if (reassignRe.test(lineMask)) return null;
  }
  if (foundLine < 0) return null;
  const spanM = ctx.masked.slice(foundLine, Math.min(endLine + 1, foundLine + 16)).join('\n');
  const spanR = ctx.lines.slice(foundLine, Math.min(endLine + 1, foundLine + 16)).join('\n');
  let depth = 0;
  for (let k = openCol; k < spanM.length; k++) {
    if (spanM[k] === '{') depth++;
    else if (spanM[k] === '}' && --depth === 0) return { code: spanM.slice(openCol + 1, k), raw: spanR.slice(openCol + 1, k) };
  }
  return null;
}

/** `res.sendFile(v, { root })` / `res.download` / `send`: Express confines `v` to a proven non-root constant dir. */
function sendFileRootIsConstant(raw, expr, ctx) {
  if (!raw.includes('sendFile') && !raw.includes('download') && !raw.includes('send(')) return false;
  const callRe = /\b(?:sendFile|download|send)\s*\(/g;
  const exprRe = valueRegex(expr);
  let cm;
  while ((cm = callRe.exec(raw)) !== null) {
    const open = cm.index + cm[0].length - 1;
    const codeLine = (ctx && typeof ctx.sinkIdx === 'number' && ctx.masked && ctx.masked[ctx.sinkIdx]) || raw;
    const srcCode = codeLine.length === raw.length ? codeLine : raw;
    const end = closeParen(srcCode, open);
    const args = splitTop(srcCode.slice(open + 1, end >= 0 ? end : raw.length), raw.slice(open + 1, end >= 0 ? end : raw.length), ',');
    const pathIdx = args.findIndex(([, r]) => exprRe.test(r));
    if (pathIdx < 0 || pathIdx + 1 >= args.length) continue;
    const [optCode, optRaw] = args[pathIdx + 1];
    const optTrim = optRaw.trim();
    const resolved = (optTrim.startsWith('{') && optTrim.endsWith('}'))
      ? { code: optCode.trim().slice(1, -1), raw: optTrim.slice(1, -1) }
      : (IDENTIFIER.test(optTrim) ? resolveOptionsObjectBody(optTrim, ctx, cm.index) : null);
    if (!resolved) continue;
    const entry = splitTop(resolved.code, resolved.raw, ',').find(([, r]) => /^root\s*(?::|$)/.test(r.trim()));
    if (!entry) continue;
    const eCode = entry[0].trim(), eRaw = entry[1].trim();
    const val = constant(eCode.includes(':') ? eCode.slice(eCode.indexOf(':') + 1).trim() : 'root', eRaw.includes(':') ? eRaw.slice(eRaw.indexOf(':') + 1).trim() : 'root', ctx, 0);
    if (val.ok && !val.empty && !isFilesystemRoot(val.value)) return true;
  }
  return false;
}

/** Unit-test seam: is this expression a proven constant in this file? (`value` is its known string, if any.) */
function provenConstant(text, ctx) { return constant(text, text, ctx, 0); }

/** Test seam: entries currently held by the (bounded) per-expression regex cache. */
function valueRegexCacheSize() { return valueRegexCache.size; }

/** First argument of a call opened at `openIdx` in masked `codeStr` (balanced parens/brackets/braces). */
function firstCallArg(codeStr, openIdx) {
  let depth = 1;
  for (let k = openIdx + 1; k < codeStr.length; k++) {
    const ch = codeStr[k];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') { if (--depth === 0) return codeStr.slice(openIdx + 1, k); }
    else if (ch === ',' && depth === 1) return codeStr.slice(openIdx + 1, k);
  }
  return codeStr.slice(openIdx + 1);
}

/** True when an enclosing Express route regex strictly constrains req.params[0] (no `..` or wildcard `.`). */
function isRouteRegexSafeParam0(lines, sinkIdx, pathArg, tainted) {
  if (tainted.length !== 1 || !/\b(?:req|request)\.params\[\s*0\s*\]/.test(pathArg)) return false;
  const rxRoute = lines.slice(Math.max(0, sinkIdx - 6), sinkIdx + 1).join('\n').match(/\.\s*(?:get|post|put|delete|all|use)\s*\(\s*\/((?:\\\/|[^/\n])+)\/[a-z]*\s*,/);
  const cap = rxRoute && rxRoute[1].match(/\(([^()]+)\)/);
  return Boolean(cap && /^(?:[a-zA-Z0-9_/-]|\\\/|\\\.|\\w|\\d|\[\s*[a-zA-Z0-9_-]+\s*\]|[+*?])+$/.test(cap[1]) && !cap[1].includes('..'));
}

/** True when every tainted expr is verified via `const idx = allowlist.indexOf(expr); if (idx === -1) return;`. */
function isAllowlistIndexOfGuarded(masked, sinkIdx, tainted, sinkCol = Infinity) {
  if (!tainted.length) return false;
  const fullWin = [...masked.slice(Math.max(0, sinkIdx - 12), sinkIdx), (masked[sinkIdx] || '').slice(0, sinkCol)].join('\n');
  return tainted.every((e) => {
    const idxDeclRe = new RegExp(`\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*[A-Za-z_$][\\w$.]*\\.indexOf\\s*\\(\\s*${esc(e).replace(/\\\./g, '\\s*\\.\\s*')}\\s*\\)`, 'g');
    let dm;
    while ((dm = idxDeclRe.exec(fullWin)) !== null) {
      if (new RegExp(`\\bif\\s*\\(\\s*${esc(dm[1])}\\s*(?:===?|==|<)\\s*(?:-\\s*1|0)\\s*\\)[\\s\\S]{0,180}?(?:\\breturn\\b|\\bthrow\\b|\\.sendStatus\\s*\\()`).test(fullWin.slice(dm.index + dm[0].length))) return true;
    }
    return false;
  });
}

module.exports = {
  valueIsPrefixed, sendFileRootIsConstant, provenConstant, valueRegexCacheSize, VALUE_REGEX_CACHE_MAX,
  firstCallArg, isRouteRegexSafeParam0, isAllowlistIndexOfGuarded,
};
