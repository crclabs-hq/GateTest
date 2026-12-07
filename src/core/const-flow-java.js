'use strict';
/**
 * Java constant-flow walker: "is this expression a constant at this
 * statement?" (java:sql-concat, ADR-034 precision work). It reads the
 * enclosing method's statements from a token stream (comments cut using the
 * masked text, string content kept) and runs them in order up to the target
 * statement over the engine in src/core/const-flow.js:
 *
 *   - declarations, assignments, `+=`, HashMap put/get, ArrayList add/get/
 *     remove, casts, `?:`, constant-foldable `if`/`else` and `switch` on a
 *     constant (fall-through and `break` honoured);
 *   - loops, `try`, `synchronized`, anything else: every name they mention
 *     becomes UNKNOWN (and every container mentioned is poisoned).
 *
 * It only PROVES a constant; whatever it cannot read is UNKNOWN, so the rule
 * keeps firing. Control pairs: tests/const-flow-java.test.js.
 */

const F = require('./const-flow');
const { tokenize, parseTokens } = require('./const-flow-parse');

const isOp = (t, v) => Boolean(t) && t.t === 'op' && t.v === v;
const isId = (t, v) => Boolean(t) && t.t === 'id' && (v === undefined || t.v === v);
const OPEN = new Set(['(', '[', '{']);
const CLOSE = new Set([')', ']', '}']);
const COMPOUND_OPS = new Set(['+=', '-=', '*=', '/=', '%=']);

/** Raw text with comments blanked: string and char literal content is kept (the masked text keeps their quotes). */
function withoutComments(raw, masked) {
  let out = '';
  let quote = null;
  for (let i = 0; i < raw.length; i += 1) {
    const m = masked[i];
    if (quote) { out += raw[i]; if (m === quote) quote = null; continue; }
    if (m === '"' || m === "'") { quote = m; out += raw[i]; continue; }
    out += m === ' ' && raw[i] !== '\n' ? ' ' : raw[i];
  }
  return out;
}

class Cursor {
  constructor(toks) { this.toks = toks; this.i = 0; }
  peek(o = 0) { return this.toks[this.i + o]; }
  next() { const t = this.toks[this.i]; this.i += 1; return t; }
  done() { return this.i >= this.toks.length; }
  /** Tokens up to (not including) the depth-0 `stop` op; consumes `stop`. */
  until(stop) {
    const out = [];
    let depth = 0;
    while (!this.done()) {
      const t = this.peek();
      if (t.t === 'op') {
        if (t.v === stop && depth === 0) { this.i += 1; return out; }
        if (OPEN.has(t.v)) depth += 1;
        else if (CLOSE.has(t.v)) { if (depth === 0) break; depth -= 1; }
      }
      out.push(this.next());
    }
    return out;
  }
  /** `( ... )` contents. */
  parens() { this.i += 1; const inner = this.until(')'); return inner; }
}

function parseStatement(c) {
  const t = c.peek();
  const lo = t.line;
  const done = (node) => ({ ...node, lo, hi: (c.toks[c.i - 1] || t).line });
  if (isOp(t, '{')) { c.i += 1; return done({ kind: 'block', body: parseBlock(c) }); }
  if (isOp(t, ';')) { c.i += 1; return done({ kind: 'empty' }); }
  if (isId(t, 'if')) {
    c.i += 1;
    const cond = c.parens();
    const then = parseStatement(c);
    let other = null;
    if (isId(c.peek(), 'else')) { c.i += 1; other = parseStatement(c); }
    return done({ kind: 'if', cond, then, other, hdrHi: cond.length ? cond[cond.length - 1].line : lo });
  }
  if (isId(t, 'switch') && isOp(c.peek(1), '(')) {
    c.i += 1;
    const subject = c.parens();
    return done({ kind: 'switch', subject, groups: parseSwitchBody(c), hdrHi: subject.length ? subject[subject.length - 1].line : lo });
  }
  if (isId(t) && ['for', 'while', 'do', 'try', 'synchronized'].includes(t.v)) return parseCompound(c, t.v, lo);
  const toks = c.until(';');
  if (isId(t, 'return') || isId(t, 'throw')) return done({ kind: 'exit', how: t.v, toks });
  if (isId(t, 'break') || isId(t, 'continue')) return done({ kind: 'exit', how: t.v, toks });
  return done({ kind: 'simple', toks });
}

/** for / while / do / try / synchronized: header tokens, then body statements, kept whole for the opaque effect. */
function parseCompound(c, kw, lo) {
  const start = c.i;
  c.i += 1;
  const hdrStart = c.i;
  if (isOp(c.peek(), '(')) c.parens();
  const hdrToks = c.toks.slice(hdrStart, c.i);
  const body = [];
  const bodyHdrToks = [];
  if (!c.done()) { bodyHdrToks.push([]); body.push(parseStatement(c)); }
  while (kw === 'try' && (isId(c.peek(), 'catch') || isId(c.peek(), 'finally'))) {
    c.i += 1;
    bodyHdrToks.push(isOp(c.peek(), '(') ? c.parens() : []);
    body.push(parseStatement(c));
  }
  if (kw === 'do' && isId(c.peek(), 'while')) { c.i += 1; c.parens(); c.until(';'); }
  const toks = c.toks.slice(start, c.i);
  const hdrHi = hdrToks.length ? hdrToks[hdrToks.length - 1].line : lo - 1;
  return { kind: kw, lo, hi: (c.toks[c.i - 1] || { line: lo }).line, toks, hdrToks, body, bodyHdrToks, hdrHi };
}

function parseSwitchBody(c) {
  if (!isOp(c.peek(), '{')) return null;
  c.i += 1;
  const groups = [];
  let cur = null;
  while (!c.done() && !isOp(c.peek(), '}')) {
    if (isId(c.peek(), 'case') || isId(c.peek(), 'default')) {
      const isDefault = c.next().v === 'default';
      const label = c.until(':');
      if (label.some((x) => isOp(x, '->'))) return null;
      if (!cur || cur.stmts.length) { cur = { labels: [], isDefault: false, stmts: [] }; groups.push(cur); }
      if (isDefault) cur.isDefault = true; else cur.labels.push(label);
    } else if (cur) cur.stmts.push(parseStatement(c));
    else return null;
  }
  c.i += 1;
  return groups;
}

function parseBlock(c) {
  const out = [];
  while (!c.done() && !isOp(c.peek(), '}')) out.push(parseStatement(c));
  c.i += 1;
  return out;
}

/** Method bodies of a file: [{ lo, hi, body }], found by `) [throws X] {` at member level. */
function parseMethods(toks) {
  const methods = [];
  const c = new Cursor(toks);
  const members = (end) => {
    while (!c.done() && !(end && isOp(c.peek(), '}'))) {
      const t = c.next();
      if (!isOp(t, '{')) continue;
      const prev = c.toks[c.i - 2];
      let k = c.i - 2;
      while (k >= 0 && !isOp(c.toks[k], ')') && !isOp(c.toks[k], ';') && !isOp(c.toks[k], '}') && !isOp(c.toks[k], '{')) k -= 1;
      const isMethod = prev && (isOp(prev, ')') || (k >= 0 && isOp(c.toks[k], ')') && c.toks.slice(k + 1, c.i - 1).some((x) => isId(x, 'throws'))));
      if (isMethod) {
        const lo = t.line;
        const body = parseBlock(c);
        methods.push({ lo, hi: (c.toks[c.i - 1] || t).line, body });
      } else members(true);
    }
    if (end) c.i += 1;
  };
  members(false);
  return methods;
}

let cache = { key: null, methods: null };
function methodsOf(rawLines, maskedLines) {
  if (cache.key !== maskedLines) {
    const raw = rawLines.join('\n');
    const masked = maskedLines.join('\n');
    const clean = withoutComments(raw, masked);
    cache = { key: maskedLines, methods: parseMethods(tokenize(clean, 'java') || []) };
  }
  return cache.methods;
}

// --- effects and execution -------------------------------------------------

function mentionedIn(toks, set) {
  for (const t of toks) if (isId(t)) set.add(t.v);
}

function collectTokens(node, out) {
  if (!node) return;
  if (node.toks) out.push(...node.toks);
  if (node.cond) out.push(...node.cond);
  if (node.subject) out.push(...node.subject);
  for (const k of ['then', 'other']) collectTokens(node[k], out);
  for (const b of node.body || []) collectTokens(b, out);
  for (const g of node.groups || []) {
    g.labels.forEach((l) => out.push(...l));
    g.stmts.forEach((s) => collectTokens(s, out));
  }
}

function applyOpaque(node, S) {
  const toks = [];
  collectTokens(node, toks);
  const names = new Set();
  mentionedIn(toks, names);
  for (const n of names) { F.poison(S.vars.get(n)); S.vars.delete(n); }
}

const contains = (n, t) => n.lo <= t && t <= n.hi;

function hasSideEffectOp(toks) {
  for (let i = 0; i < toks.length; i += 1) {
    const t = toks[i];
    if (t.t !== 'op') continue;
    if (t.v === '=' || COMPOUND_OPS.has(t.v) || (t.v.endsWith('=') && t.v !== '==' && t.v !== '!=' && t.v !== '<=' && t.v !== '>=')) {
      return true;
    }
    const next = toks[i + 1];
    if (next && next.t === 'op' && ((t.v === '+' && next.v === '+') || (t.v === '-' && next.v === '-'))) return true;
  }
  return false;
}

/**
 * Evaluate a Java 14+ arrow switch expression (`switch (x) { case 0 -> "a"; default -> "b"; }`)
 * when every branch yields a compile-time scalar constant and no trailing tokens follow `}`.
 * Side effects in the switch subject (e.g. `switch (tbl = userInput)`) are invalidated in `S`
 * before evaluating branches so outer constants are never falsely preserved.
 */
function evalArrowSwitchExpr(toks, S) {
  if (!isId(toks[0], 'switch') || !isOp(toks[1], '(')) return null;
  const c = new Cursor(toks);
  c.i = 1;
  const subjectToks = c.parens();
  if (!isOp(c.peek(), '{')) return null;
  const subjectAst = hasSideEffectOp(subjectToks) ? null : parseTokens(subjectToks, 'java');
  if (subjectAst) F.evalNode(subjectAst, S);
  else applyOpaque({ toks: subjectToks }, S);
  c.i += 1;
  const values = [];
  let hasDefault = false;
  const wasPure = S.pure;
  S.pure = true;
  try {
    while (!c.done() && !isOp(c.peek(), '}')) {
      const kw = c.peek();
      if (!isId(kw, 'case') && !isId(kw, 'default')) return null;
      if (isId(kw, 'default')) hasDefault = true;
      c.i += 1;
      const lbl = c.until('->');
      if (!isId(kw, 'default') && lbl.length === 0) return null;
      if (hasSideEffectOp(lbl)) applyOpaque({ toks: lbl }, S);
      if (isOp(c.peek(), '{')) return null;
      const exprToks = c.until(';');
      if (exprToks.length === 0 || hasSideEffectOp(exprToks)) return null;
      const ast = parseTokens(exprToks, 'java');
      const v = ast ? F.scalar(F.evalNode(ast, S)) : null;
      if (!v || v.k !== 'c') return null;
      values.push(...v.v);
    }
  } finally {
    S.pure = wasPure;
  }
  if (!isOp(c.peek(), '}') || c.i !== toks.length - 1 || !hasDefault || values.length === 0) return null;
  return F.cset(values);
}

function simple(node, S) {
  const toks = node.toks;
  let depth = 0;
  let eq = -1;
  for (let i = 0; i < toks.length; i += 1) {
    const t = toks[i];
    if (t.t !== 'op') continue;
    if (OPEN.has(t.v)) depth += 1; else if (CLOSE.has(t.v)) depth -= 1;
    else if (depth === 0 && (t.v === '=' || COMPOUND_OPS.has(t.v))) { eq = i; break; }
  }
  if (eq < 0) {
    const ast = parseTokens(toks, 'java');
    if (ast) F.evalNode(ast, S); else applyOpaque(node, S);
    return;
  }
  const lhs = toks.filter((x, i) => i < eq && !isId(x, 'final'));
  const name = lhs.length && isId(lhs[lhs.length - 1]) && lhs.every((x) => isId(x) || isOp(x, '.') || isOp(x, '<') || isOp(x, '>') || isOp(x, ',') || isOp(x, '[') || isOp(x, ']')) ? lhs[lhs.length - 1].v : null;
  const decl = name && (lhs.length === 1 || isId(lhs[lhs.length - 2]) || isOp(lhs[lhs.length - 2], '>') || isOp(lhs[lhs.length - 2], ']'));
  const rhsToks = toks.slice(eq + 1);
  const op = toks[eq].v;
  if (name && decl && op === '=' && !(lhs.length > 1 && lhs.some((x) => isOp(x, '['))) && isId(rhsToks[0], 'switch')) {
    const swVal = evalArrowSwitchExpr(rhsToks, S);
    if (swVal) S.vars.set(name, swVal); else applyOpaque(node, S);
    return;
  }
  const rhs = parseTokens(rhsToks, 'java');
  if (!name || !decl || !rhs || (lhs.length > 1 && lhs.some((x) => isOp(x, '[')))) { applyOpaque(node, S); return; }
  let value;
  if (op === '=') value = F.evalNode(rhs, S);
  else value = F.scalar(F.evalNode({ t: 'bin', op: op[0], l: { t: 'name', n: name }, r: rhs }, S));
  if (!decl && op === '=' && lhs.length > 1) { applyOpaque(node, S); return; }
  if (value) S.vars.set(name, value); else S.vars.delete(name);
}

function runIf(node, S, target) {
  const cond = parseTokens(node.cond, 'java');
  const t = cond ? F.truth(cond, S) : null;
  const live = [];
  const run = (stmt) => {
    const sub = F.cloneState(S);
    const r = runBlock(stmt ? [stmt] : [], sub, target);
    if (r.reached || !r.dead || r.how === 'break' || r.how === 'continue') live.push({ r, sub });
    return r;
  };
  if (t !== false) { const r = run(node.then); if (r.reached) return r; }
  if (t !== true) { const r = run(node.other); if (r.reached) return r; }
  return { state: F.joinStates(live.map((x) => x.sub), 'java'), reached: false, dead: live.length === 0 };
}

function matchGroups(groups, S, subject) {
  const sv = subject ? F.scalar(F.evalNode(subject, S)) : null;
  const labelsOf = (g) => g.labels.map((l) => { const a = parseTokens(l, 'java'); const v = a ? F.scalar(F.evalNode(a, S)) : null; return v; });
  if (!sv) return null;
  const entry = new Set();
  for (const v of sv.v) {
    let hit = groups.findIndex((g) => labelsOf(g).some((lv) => lv && lv.v.includes(v)));
    if (hit < 0) hit = groups.findIndex((g) => g.isDefault);
    entry.add(hit);
  }
  return entry;
}

function runSwitch(node, S, target) {
  if (!node.groups) { applyOpaque(node, S); return { state: S, reached: false, dead: false }; }
  const subject = hasSideEffectOp(node.subject) ? null : parseTokens(node.subject, 'java');
  if (!subject) applyOpaque({ toks: node.subject }, S);
  const entries = matchGroups(node.groups, S, subject) || new Set([...node.groups.keys(), -1]);
  const live = [];
  for (const e of entries) {
    if (e < 0) { live.push(F.cloneState(S)); continue; }
    const sub = F.cloneState(S);
    let leaves = true;
    for (let g = e; g < node.groups.length; g += 1) {
      const r = runBlock(node.groups[g].stmts, sub, target);
      if (r.reached) return r;
      if (r.dead) { leaves = r.how === 'break'; break; }
    }
    if (leaves) live.push(sub);
  }
  return { state: F.joinStates(live, 'java'), reached: false, dead: live.length === 0 };
}

/** Run `nodes` in `S`; { state, reached } at the target statement, { dead, how } when control leaves. */
function runBlock(nodes, S, target) {
  for (const n of nodes) {
    if (contains(n, target)) return enter(n, S, target);
    let r = { dead: false };
    if (n.kind === 'simple') simple(n, S);
    else if (n.kind === 'exit') return { state: S, reached: false, dead: true, how: n.how };
    else if (n.kind === 'block') r = runBlock(n.body, S, target);
    else if (n.kind === 'if') r = runIf(n, S, target);
    else if (n.kind === 'switch') r = runSwitch(n, S, target);
    else if (n.kind !== 'empty') applyOpaque(n, S);
    if (n.kind === 'if' || n.kind === 'switch') { if (r.dead) return r; S.vars = r.state.vars; } else if (r.dead) return r;
  }
  return { state: S, reached: false, dead: false };
}

function enter(n, S, target) {
  if (n.kind === 'simple' || n.kind === 'exit' || target <= (n.hdrHi || n.lo - 1)) return { state: S, reached: true };
  if (n.kind === 'block') return runBlock(n.body, S, target);
  if (n.kind === 'if') {
    for (const branch of [n.then, n.other]) if (branch && contains(branch, target)) return runBlock([branch], F.cloneState(S), target);
  }
  if (n.kind === 'switch' && n.groups) {
    const sub = F.cloneState(S);
    const subject = hasSideEffectOp(n.subject) ? null : parseTokens(n.subject, 'java');
    if (subject) F.evalNode(subject, sub);
    else applyOpaque({ toks: n.subject }, sub);
    const g = n.groups.find((x) => x.stmts.some((s) => contains(s, target)));
    if (g) return runBlock(g.stmts, sub, target);
  }
  const sub = F.cloneState(S);
  const body = n.body || [];
  let innerIdx = -1;
  for (let i = body.length - 1; i >= 0; i -= 1) if (contains(body[i], target)) { innerIdx = i; break; }
  const inner = innerIdx >= 0 ? body[innerIdx] : null;
  if (n.kind === 'try' || n.kind === 'synchronized') {
    applyOpaque({ toks: n.hdrToks || [] }, sub);
    for (let i = 0; i < innerIdx; i += 1) applyOpaque(body[i], sub);
    for (let i = 0; i <= innerIdx; i += 1) applyOpaque({ toks: (n.bodyHdrToks && n.bodyHdrToks[i]) || [] }, sub);
  } else {
    applyOpaque(n, sub);
  }
  return inner ? runBlock([inner], sub, target) : { state: sub, reached: false, dead: false };
}

/** State before the statement that starts on physical line `line` (0-based), or null. */
function stateBefore(rawLines, maskedLines, line) {
  const t = line + 1;
  const m = methodsOf(rawLines, maskedLines).find((x) => x.lo <= t && t <= x.hi);
  if (!m) return null;
  const r = runBlock(m.body, F.newState('java'), t);
  return r.reached ? r.state : null;
}

/** AST of the right-hand side of the assignment statement at `line`, or null. */
function statementRhs(rawLines, maskedLines, line) {
  const t = line + 1;
  const m = methodsOf(rawLines, maskedLines).find((x) => x.lo <= t && t <= x.hi);
  if (!m) return null;
  let found = null;
  const visit = (nodes) => {
    for (const n of nodes) {
      if (found) return;
      if (n.kind === 'simple' && n.lo === t) { found = n; return; }
      if (contains(n, t)) {
        visit(n.body || []);
        visit([n.then, n.other].filter(Boolean));
        for (const g of n.groups || []) visit(g.stmts);
      }
    }
  };
  visit(m.body);
  if (!found) return null;
  const eq = found.toks.findIndex((x) => isOp(x, '='));
  return eq < 0 ? null : parseTokens(found.toks.slice(eq + 1), 'java');
}

module.exports = { stateBefore, statementRhs, withoutComments };
