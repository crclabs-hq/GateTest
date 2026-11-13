'use strict';
/**
 * Polarity of a guard condition (split from guard-coverage.js): when a test is
 * TRUE, was the value rejected or accepted? And what is a helper predicate
 * worth, judged from what it RETURNS rather than from words in its body.
 *
 * A same-file helper (or one imported from a relative file, ONE hop) is:
 *   - an ACCEPTING predicate when every `return` is the constant `false` or an
 *     expression the SAME polarity logic accepts, and at least one is the latter
 *     (`return !p.includes('..') && p.startsWith(root)`);
 *   - a REJECTING predicate when every `return` is `false` or a rejecting
 *     expression (`return !p.startsWith(root)`);
 *   - an ASSERT when its body has `if (<rejecting test on the parameter>) throw`.
 * `|| true`, a constant `return true`, a ternary, a check whose result is
 * ignored or sits in a branch that does not affect the return, a weak prefix
 * (`startsWith('./')`), a check on another parameter or on a property of the
 * parameter: none of those proves anything.
 */

const { norm, word, references, closeParen, REQUEST_DATA_RE } = require('./guard-text');
const { regexGuards, listAllows, functionDefs, callsOn, nodeBasenameCallee } = require('./guard-proofs');

const WEAK_PREFIXES = new Set(['', '/', '\\', '.', './']);
const MAX_HELPER_DEPTH = 1;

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

// ---- helpers: judged by what they return -------------------------------

/** Is there a `?` ternary at the top level of this expression? */
function hasTopLevelTernary(m) {
  let depth = 0;
  for (const ch of m) {
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (ch === '?' && depth === 0) return true;
  }
  return false;
}

/** Every `return <expr>` in a helper, as {m, r} (masked, raw); an arrow expression body is its own return. */
function returnsOf(def) {
  if (def.expr) {
    const lead = def.code.length - def.code.trimStart().length;
    return [{ m: def.code.trim(), r: def.body.slice(lead, lead + def.code.trim().length) }];
  }
  const out = [];
  const re = /\breturn\b/g;
  let hit;
  while ((hit = re.exec(def.code)) !== null) {
    const start = hit.index + hit[0].length;
    let depth = 0;
    let k = start;
    for (; k < def.code.length; k++) {
      const ch = def.code[k];
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') { if (--depth < 0) break; }
      else if (depth === 0 && (ch === ';' || ch === '\n')) break;
    }
    out.push({ m: def.code.slice(start, k), r: def.body.slice(start, k) });
  }
  return out;
}

/** `if (<rejecting test on the parameter>) throw …` somewhere in the body. */
function throwsOnReject(def, hctx) {
  const re = /\bif\s*\(/g;
  let hit;
  while ((hit = re.exec(def.code)) !== null) {
    const open = hit.index + hit[0].length - 1;
    const close = closeParen(def.code, open);
    if (close === -1) continue;
    if (!/^\s*\{?\s*throw\b/.test(def.code.slice(close + 1))) continue;
    const cond = { m: def.code.slice(open, close + 1), r: def.body.slice(open, close + 1) };
    if (rejects(cond, hctx)) return true;
  }
  return false;
}

/** The helper definition for `name`: this file's, else ONE hop through a relative import. */
function findDefinition(name, ctx) {
  const own = functionDefs(ctx.masked, ctx.lines).get(name);
  if (own) return { def: own, lines: ctx.lines, masked: ctx.masked, external: false };
  const t = ctx.resolve ? ctx.resolve(name) : null;
  const def = t && functionDefs(t.masked, t.lines).get(t.name);
  return def ? { def, lines: t.lines, masked: t.masked, external: true } : null;
}

/** Does the helper assign to (or increment) the parameter it is supposed to be checking? */
function parameterIsOverwritten(def, param) {
  const n = param.replace(/\$/g, '\\$');
  return new RegExp(`(?<![\\w$.])${n}\\s*(?:[-+*/%|&^]|\\?\\?|\\*\\*)?=(?!=)|(?:\\+\\+|--)\\s*${n}\\b|${n}\\s*(?:\\+\\+|--)`).test(def.code);
}

/**
 * What the call `name(args)` is worth as a guard of the argument at `argIndex`:
 * 'accepting' (true means accepted), 'rejecting' (true means rejected),
 * 'asserting' (throws on a bad value), or null (proves nothing).
 */
function helperVerdict(name, argIndex, ctx, call = {}) {
  if ((ctx.depth || 0) > MAX_HELPER_DEPTH) return null;
  const found = findDefinition(name, ctx);
  const param = found && found.def.params[argIndex];
  if (!param) return null;
  // A Promise is always truthy: an async predicate counts only when awaited.
  if (found.def.promising && !call.awaited) return null;
  // The checked parameter must not be overwritten, and no OTHER argument (a root) may come from the request.
  if (parameterIsOverwritten(found.def, param)) return null;
  if ((call.args || []).some((a, i) => i !== argIndex && REQUEST_DATA_RE.test(a))) return null;
  const hctx = {
    refs: [param], denyNames: [], lines: found.lines, masked: found.masked, probes: ctx.probes,
    resolve: found.external ? null : ctx.resolve, depth: (ctx.depth || 0) + 1,
  };
  const rets = returnsOf(found.def);
  let accepting = false;
  let rejecting = false;
  let unknown = rets.length === 0;
  for (const ret of rets) {
    if (/^false$/.test(ret.m.trim())) continue;
    if (hasTopLevelTernary(ret.m)) unknown = true;
    else if (accepts(ret, hctx) && everyDisjunctSufficient(ret, hctx)) accepting = true;
    else if (rejects(ret, hctx)) rejecting = true;
    else unknown = true;
  }
  if (!unknown && accepting !== rejecting) return accepting ? 'accepting' : 'rejecting';
  return throwsOnReject(found.def, hctx) ? 'asserting' : null;
}

/**
 * With `||`, EVERY disjunct must be sufficient by itself: either disjunct alone
 * decides the answer. For a path guard "sufficient" means rejecting `..` AND
 * containing the path (or an examined regex); `!p.includes('..') || p.startsWith(root)`
 * is satisfied by an absolute path, or by '/data/../..'.
 */
function everyDisjunctSufficient(ret, ctx) {
  const s = strip(ret);
  const ors = splitTop(s.m, s.r, '||');
  if (ors.length < 2 || !(ctx.probes && ctx.probes.includes('..'))) return true;
  return ors.every((d) => (/['"`]\.\.['"`]/.test(d.r) && /\bstartsWith\s*\(/.test(d.m)) || regexGuards(d.r, ctx.probes));
}

/** Verdicts of the helper calls in a masked condition whose argument is the guarded value. */
function helperCalls(masked, ctx) {
  return callsOn(masked, ctx.refs).map((c) => ({ ...c, verdict: helperVerdict(c.name, c.argIndex, ctx, c) }));
}

/** Does a condition call a helper that is a PROVEN accepting or rejecting predicate on the value? */
function provenHelperCall(masked, refs, ctx) {
  return helperCalls(masked, { ...ctx, refs }).some((c) => c.verdict === 'accepting' || c.verdict === 'rejecting');
}

/** A bare statement `assertSafe(value);` of a helper that throws on a bad value. */
function assertingCall(code, refs, ctx) {
  const m = /^\s*(?:await\s+)?([A-Za-z_$][\w$]*)\s*\(([^()]*)\)\s*;?\s*$/.exec(code);
  if (!m) return false;
  const argIndex = m[2].split(',').findIndex((a) => refs.some((e) => references(a, e)));
  const args = m[2].split(',');
  return argIndex !== -1 && helperVerdict(m[1], argIndex, { ...ctx, refs }, { awaited: /^\s*await\b/.test(code), args }) === 'asserting';
}

// ---- one leaf test -------------------------------------------------------

/** A receiver that is not the guarded value (`root.startsWith`) or only a property of it (`p.name.startsWith`) proves nothing. */
function receiverIsValue(m, refs) {
  const hit = /([\w$.]+|\))\s*\.\s*startsWith\s*\(/.exec(m);
  if (!hit || hit[1] === ')') return true; // a call result (path.resolve(...).startsWith) is judged by its derivation
  return refs.some((e) => e === norm(hit[1]));
}

/** `x.startsWith('/')`, `startsWith('')`, `startsWith(<attacker value>)` prove nothing. */
function weakPrefix(raw, ctx) {
  const arg = (raw.match(/\bstartsWith\s*\(\s*([^,)]*)/) || [])[1];
  if (arg === undefined) return false;
  const lit = arg.trim().match(/^(['"`])(.*)\1$/);
  if (lit) return WEAK_PREFIXES.has(lit[2]);
  return ctx.refs.some((e) => references(arg, e));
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
  if (deny) return ctx.refs.some((e) => references(m, e)) ? { kind: 'deny', neg } : { kind: 'none', neg };
  if (/\bstartsWith\s*\(/.test(r) && (weakPrefix(r, ctx) || !receiverIsValue(m, ctx.refs))) return { kind: 'none', neg };
  // A test that never mentions the guarded value (`other.includes('..')`, `root.startsWith('/')`) proves nothing about it.
  if (!ctx.refs.some((e) => references(m, e))) return { kind: 'none', neg };
  const calls = helperCalls(m, ctx).filter((c) => c.verdict === 'accepting' || c.verdict === 'rejecting');
  if (calls.length) return { kind: calls[0].verdict === 'accepting' ? 'allow' : 'deny', neg };
  const allow = /\b(?:hasOwnProperty|hasOwn)\b|\.startsWith\s*\(/.test(m)
    || (/\.test\s*\(/.test(m) && regexGuards(r, ctx.probes))
    || listAllows(m, r, ctx);
  return allow ? { kind: 'allow', neg } : { kind: 'none', neg };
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

/**
 * Is every occurrence of `expr` on this sink line passed through a same-file
 * helper that returns `basename(<parameter>)` on every path (a sanitising
 * wrapper)? \`'/data/' + clean(req.query.name)\` with \`clean = p => path.basename(p)\`.
 */
function sanitisedBy(code, expr, ctx) {
  const re = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(([^()]*)\)/g;
  let rest = code;
  let m;
  while ((m = re.exec(code)) !== null) {
    const argIndex = m[2].split(',').findIndex((a) => references(a, expr));
    const found = argIndex === -1 ? null : findDefinition(m[1], ctx);
    const param = found && found.def.params[argIndex];
    // An async helper answers a Promise; one that overwrites its parameter sanitises something else.
    const usable = param && !found.def.promising && !parameterIsOverwritten(found.def, param);
    const rets = usable ? returnsOf(found.def) : [];
    // basename counts only when it is Node's path.basename in the HELPER's own file.
    const callee = found && nodeBasenameCallee(found.masked, found.lines);
    const basename = param && callee && rets.length > 0 && rets.every((r) => new RegExp(`^(?:${callee})\\s*\\(\\s*${param.replace(/\$/g, '\\$')}\\s*\\)$`).test(r.m.trim()));
    const at = rest.indexOf(m[0]);
    if (basename && at !== -1) rest = `${rest.slice(0, at)} ${rest.slice(at + m[0].length)}`;
  }
  return rest !== code && !references(rest, expr);
}

module.exports = { splitTop, strip, rejects, accepts, provenHelperCall, helperCalls, assertingCall, sanitisedBy, everyDisjunctSufficient };
