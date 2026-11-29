'use strict';
/**
 * Python constant-flow walker: "is this sink argument a constant at the
 * sink?" (Python eval / exec / pickle.load / yaml.load, ADR-034 stage 1
 * precision work). It runs the enclosing function's statements, in order, up
 * to the sink statement over the engine in src/core/const-flow.js:
 *
 *   - assignments, augmented assignments, dict / list / ConfigParser
 *     mutation, constant-foldable `if` / `elif` / `else` and `match`
 *     (undecidable conditions run both paths and JOIN the live ones);
 *   - a branch that ends in return / raise is dead and leaves no state;
 *   - loops, `try`, handlers, nested defs: every name they assign becomes
 *     UNKNOWN and every container they mention is poisoned (never a guess);
 *   - the quoted-literal guard: after `if not x.startswith("'") or not
 *     x.endswith("'") or "'" in x[1:-1]: <return|raise>` the value of `x`
 *     is one plain string literal, which eval/exec cannot turn into code.
 *
 * It only ever PROVES a constant; whatever it cannot read is UNKNOWN, so the
 * rule keeps firing. Control pairs: tests/const-flow-python.test.js.
 */

const F = require('./const-flow');
const { parseExpr } = require('./const-flow-parse');
const { stripPythonStringsAndComments } = require('./source-strip');
const { buildTree } = require('./const-flow-pytree');

const IDENT = /[A-Za-z_]\w*/g;
const plainKey = (n) => `\0plain:${n}`;
const NONLOCAL = new Set(['return', 'raise', 'break', 'continue']);

let cache = { content: null, tree: null, raw: null, masked: null };
function treeOf(content) {
  if (cache.content !== content) {
    const raw = content.split('\n').map((l) => l.replace(/\r$/, ''));
    const masked = stripPythonStringsAndComments(content).split('\n').map((l) => l.replace(/\r$/, ''));
    cache = { content, tree: buildTree(masked, raw), raw, masked };
  }
  return cache.tree;
}

const contains = (n, t) => n.lo <= t && t <= n.hi;

function walkNodes(nodes, fn) {
  for (const n of nodes) {
    fn(n);
    walkNodes(n.body, fn);
    for (const b of n.branches || []) walkNodes(b.body, fn);
    for (const c of n.clauses || []) walkNodes(c.body, fn);
  }
}

/** Names a statement (or block) may rebind or mutate through its left-hand side, plus every identifier it mentions. */
function effectsOf(nodes) {
  const assigned = new Set();
  const mentioned = new Set();
  const add = (set, text) => (text.match(IDENT) || []).forEach((x) => set.add(x));
  walkNodes(nodes, (n) => {
    add(mentioned, n.m);
    let depth = 0;
    let last = -1;
    for (let i = 0; i < n.m.length; i += 1) {
      const ch = n.m[i];
      if ('([{'.includes(ch)) depth += 1; else if (')]}'.includes(ch)) depth -= 1;
      else if (ch === '=' && depth === 0 && !'=!<>'.includes(n.m[i - 1] || ' ') && n.m[i + 1] !== '=') last = i;
    }
    if (last >= 0) add(assigned, n.m.slice(0, last));
    for (const w of n.m.matchAll(/([A-Za-z_]\w*)\s*:=/g)) assigned.add(w[1]);
    const aug = /^(.*?)(?:\+|-|\*|\/|%|\|)=/.exec(n.m);
    if (aug) add(assigned, aug[1]);
    const f = /\bfor\s+(.+?)\s+in\b/.exec(n.m);
    if (f) add(assigned, f[1]);
    for (const a of n.m.matchAll(/\bas\s+([\w, ()]+)/g)) add(assigned, a[1]);
    if (/^(?:import|from)\b/.test(n.m)) add(assigned, n.m);
    if (n.kind === 'def' || n.kind === 'class') add(assigned, n.m.split('(')[0]);
    if (/^del\b/.test(n.m)) add(assigned, n.m);
  });
  return { assigned, mentioned };
}

function applyOpaque(nodes, S) {
  const { assigned, mentioned } = effectsOf(nodes);
  for (const name of mentioned) F.poison(S.vars.get(name));
  for (const name of assigned) { S.vars.delete(name); S.vars.delete(plainKey(name)); }
}

function setVar(S, name, value, forced) {
  S.vars.delete(plainKey(name));
  if (value && !forced.has(name)) S.vars.set(name, value); else S.vars.delete(name);
}

/** `a = b = expr`, `x: T = expr`, `x += expr`, `d[k] = expr` or an expression statement. */
function simple(node, S, forced) {
  const m = node.m;
  if (NONLOCAL.has(node.kw || /^(\w+)/.exec(m)?.[1])) return 'dead';
  const eqs = [];
  let depth = 0;
  for (let i = 0; i < m.length; i += 1) {
    const ch = m[i];
    if ('([{'.includes(ch)) depth += 1; else if (')]}'.includes(ch)) depth -= 1;
    else if (ch === '=' && depth === 0 && !'=!<>:+-*/%|&^'.includes(m[i - 1] || ' ') && m[i + 1] !== '=') eqs.push(i);
  }
  const aug = /^([A-Za-z_]\w*)\s*(\+|-|\*|\/\/|\/|%)=(?!=)/.exec(m);
  if (aug) return augAssign(node, S, forced, aug);
  if (eqs.length) return assign(node, S, forced, eqs);
  if (/^(?:import|from|del|assert|global|nonlocal|pass)\b/.test(m)) { applyOpaque([node], S); return null; }
  const ast = parseExpr(node.r, 'py');
  if (ast) F.evalNode(ast, S); else applyOpaque([node], S);
  return null;
}

function augAssign(node, S, forced, aug) {
  const rhs = parseExpr(node.r.slice(aug[0].length), 'py');
  const cur = S.vars.get(aug[1]);
  let value = null;
  if (rhs && cur && cur.k === 'c') value = F.scalar(F.evalNode({ t: 'bin', op: aug[2], l: { t: 'name', n: aug[1] }, r: rhs }, S));
  else if (rhs) F.evalNode(rhs, S);
  if (cur && F.isContainer(cur)) F.poison(cur);
  setVar(S, aug[1], value, forced);
  return null;
}

function assign(node, S, forced, eqs) {
  const segs = [];
  let from = 0;
  for (const e of eqs) { segs.push([from, e]); from = e + 1; }
  const rhsRaw = node.r.slice(from).trim();
  const ast = parseExpr(rhsRaw, 'py');
  const value = ast ? F.evalNode(ast, S) : null;
  if (!ast) applyOpaque([{ ...node, m: node.m.slice(from), kind: 'simple', body: [] }], S);
  let simpleOnly = true;
  for (const [a, b] of segs) {
    const raw = node.r.slice(a, b).trim();
    const target = raw.includes('[') ? raw : raw.replace(/:.*$/, '').trim();
    if (/^[A-Za-z_]\w*$/.test(target)) { setVar(S, target, value, forced); continue; }
    simpleOnly = false;
    storeComplex(S, target, value);
  }
  if (!simpleOnly) F.poison(value);
  return null;
}

function storeComplex(S, target, value) {
  const sub = /^([A-Za-z_]\w*)\s*\[(.+)\]$/.exec(target);
  const base = sub ? S.vars.get(sub[1]) : null;
  const key = sub ? parseExpr(sub[2], 'py') : null;
  const k = key ? F.scalar(F.evalNode(key, S)) : null;
  const v = F.scalar(value);
  const live = base && !base.poison && !S.pure && k && k.v.length === 1;
  if (live && base.k === 'dict') { base.m.set(F.keyOf(k.v[0]), v); return; }
  if (live && base.k === 'list' && Number.isInteger(k.v[0]) && k.v[0] >= 0 && k.v[0] < base.items.length) { base.items[k.v[0]] = v; return; }
  for (const name of target.match(IDENT) || []) { F.poison(S.vars.get(name)); S.vars.delete(name); S.vars.delete(plainKey(name)); }
}

// --- the quoted-literal guard --------------------------------------------

const isStrNode = (n, v) => n && n.t === 'str' && n.v === v;
function guardedName(cond) {
  const ast = parseExpr(cond, 'py');
  const terms = [];
  const flat = (n) => (n.t === 'bool' && n.op === 'or' ? (flat(n.l), flat(n.r)) : terms.push(n));
  if (!ast) return null;
  flat(ast);
  if (terms.length !== 3) return null;
  const nameOf = (n) => (n.t === 'name' ? n.n : null);
  const edge = (t, method) => t.t === 'un' && t.op === '!' && t.e.t === 'call' && t.e.f.t === 'attr' && t.e.f.n === method
    && t.e.args.length === 1 && isStrNode(t.e.args[0], "'") && nameOf(t.e.f.o);
  const inner = (t) => t.t === 'cmp' && t.op === 'in' && isStrNode(t.l, "'") && t.r.t === 'slice' && nameOf(t.r.o)
    && t.r.lo && t.r.lo.t === 'num' && t.r.lo.v === 1 && t.r.hi && t.r.hi.t === 'un' && t.r.hi.op === '-' && t.r.hi.e.t === 'num' && t.r.hi.e.v === 1 && nameOf(t.r.o);
  const names = [terms.map((t) => edge(t, 'startswith')).find(Boolean), terms.map((t) => edge(t, 'endswith')).find(Boolean), terms.map(inner).find(Boolean)];
  return names.every(Boolean) && new Set(names).size === 1 ? names[0] : null;
}

// --- blocks -----------------------------------------------------------------

/** `(name := value)` in a test rebinds `name`: whatever it held before is UNKNOWN (and a container it held is poisoned). */
function killWalrusTargets(text, S) {
  for (const m of text.matchAll(/([A-Za-z_]\w*)\s*:=/g)) {
    F.poison(S.vars.get(m[1]));
    S.vars.delete(m[1]);
    S.vars.delete(plainKey(m[1]));
  }
}

function runIf(node, S, target, forced) {
  const base = S;
  const live = [];
  let reach = true;
  for (const br of node.branches) {
    if (br.cond !== null) killWalrusTargets(br.cond, base);
    const t = br.cond === null ? true : F.truth(parseExpr(br.cond, 'py') || { t: 'unk' }, base);
    if (reach && t !== false) {
      const sub = F.cloneState(base);
      const r = runBlock(br.body, sub, target, forced);
      if (r.reached) return r;
      if (!r.dead) live.push(sub);
    }
    if (t === true) reach = false;
  }
  if (reach) live.push(F.cloneState(base));
  const guard = node.branches.length === 1 && live.length === 1 && reach ? guardedName(node.branches[0].cond) : null;
  const out = F.joinStates(live, 'py');
  if (guard) out.vars.set(plainKey(guard), F.cset([true]));
  return { state: out, reached: false, dead: live.length === 0 };
}

function casePatterns(header) {
  const m = /^case\s+(.+)$/.exec(header);
  if (!m) return null;
  const alts = m[1].split('|').map((s) => s.trim());
  const out = [];
  for (const a of alts) {
    if (a === '_') { out.push({ any: true }); continue; }
    const ast = parseExpr(a, 'py');
    if (!ast || (ast.t !== 'str' && ast.t !== 'num')) return null;
    out.push({ v: ast.v });
  }
  return out;
}

function runMatch(node, S, target, forced) {
  const subj = parseExpr(node.r.replace(/^match\s+/, ''), 'py');
  const sv = subj ? F.scalar(F.evalNode(subj, S)) : null;
  const cases = node.body.map((c) => ({ c, pats: casePatterns(c.r) }));
  if (cases.some((x) => !x.pats || /\bif\b/.test(x.c.m))) { applyOpaque([node], S); return { state: S, reached: false, dead: false }; }
  const live = [];
  const matched = new Set();
  const vals = sv ? sv.v : [undefined];
  for (const v of vals) {
    const hit = cases.find((x) => x.pats.some((p) => p.any || (v !== undefined && p.v === v)));
    if (hit) matched.add(hit); else live.push(F.cloneState(S));
  }
  const unknownSubject = !sv;
  for (const x of cases) {
    if (!matched.has(x) && !unknownSubject) continue;
    const sub = F.cloneState(S);
    const r = runBlock(x.c.body, sub, target, forced);
    if (r.reached) return r;
    if (!r.dead) live.push(sub);
  }
  if (unknownSubject && !cases.some((x) => x.pats.some((p) => p.any))) live.push(F.cloneState(S));
  return { state: F.joinStates(live, 'py'), reached: false, dead: live.length === 0 };
}

function enter(node, S, target, forced) {
  if (node.kind === 'simple' || target <= node.hdrHi) return { state: S, reached: true };
  if (node.kind === 'def') return { state: F.newState('py'), reached: true, scope: node };
  if (node.kind === 'try') {
    const at = node.clauses.find((c) => c.body.some((b) => contains(b, target)));
    const entry = F.cloneState(S);
    if (at.kw !== 'try') applyOpaque(node.clauses[0].body, entry);
    return runBlock(at.body, entry, target, forced);
  }
  const sub = F.cloneState(S);
  if (node.kind === 'for' || node.kind === 'while') applyOpaque([node], sub);
  else applyOpaque([{ ...node, body: [] }], sub);
  return runBlock(node.body, sub, target, forced);
}

/** Run `nodes` in `S`; { state, reached } when the target statement is entered, { dead } when control cannot continue. */
function runBlock(nodes, S, target, forced) {
  for (const n of nodes) {
    if (contains(n, target)) {
      if (n.kind === 'if' && target > n.hdrHi) return enterIf(n, S, target, forced);
      if (n.kind === 'match' && target > n.hdrHi) return enterMatch(n, S, target, forced);
      if (n.kind === 'def') return runBlock(n.body, F.newState('py'), target, forced);
      return enter(n, S, target, forced);
    }
    if (n.kind === 'simple') { if (simple(n, S, forced) === 'dead') return { state: S, reached: false, dead: true }; continue; }
    if (n.kind === 'if') {
      const r = runIf(n, S, target, forced);
      if (r.dead) return r;
      S.vars = r.state.vars;
    } else if (n.kind === 'match') {
      const r = runMatch(n, S, target, forced);
      if (r.dead) return r;
      S.vars = r.state.vars;
    } else applyOpaque([n], S);
  }
  return { state: S, reached: false, dead: false };
}

function enterIf(node, S, target, forced) {
  for (const br of node.branches) {
    if (br.body.some((b) => contains(b, target))) return runBlock(br.body, F.cloneState(S), target, forced);
  }
  return { state: S, reached: false, dead: false };
}

function enterMatch(node, S, target, forced) {
  const c = node.body.find((x) => contains(x, target));
  return c ? runBlock(c.body, F.cloneState(S), target, forced) : { state: S, reached: false, dead: false };
}

/** The state just before the statement on physical line `line` (0-based), or null when it is not reachable by this walker. */
function stateBefore(content, line) {
  const { nodes, forced } = treeOf(content);
  const r = runBlock(nodes, F.newState('py'), line, forced);
  if (r.reached) return { state: r.state, forced };
  // Every path to this line ends in a decided return / raise: the sink cannot execute.
  return r.dead ? { unreachable: true, forced } : null;
}

const sourceLines = (content) => { treeOf(content); return { raw: cache.raw, masked: cache.masked }; };

/** Nodes from the file root down to the statement on `line`: [{ node, siblings, index }], or null. */
function pathTo(content, line) {
  const out = [];
  const descend = (nodes) => {
    const index = nodes.findIndex((n) => contains(n, line));
    if (index < 0) return false;
    const node = nodes[index];
    out.push({ node, siblings: nodes, index });
    if (node.kind === 'simple' || line <= node.hdrHi) return true;
    const kids = [node.body, ...(node.branches || []).map((b) => b.body), ...(node.clauses || []).map((c) => c.body)];
    return kids.some((k) => descend(k)) || true;
  };
  return descend(treeOf(content).nodes) ? out : null;
}

module.exports = { stateBefore, plainKey, guardedName, sourceLines, pathTo, effectsOf };
