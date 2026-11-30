'use strict';

/**
 * May a value come from a request? The structural provers (`cfg-taint-patterns.js`)
 * fire on a shape; this says whether the value in the shape traces to a request
 * source, over the value-flow graph of `js-binding-index.js` and `js-alias-facts.js`:
 * every write (any operator, destructuring, for-of/in, closures), parameters,
 * containers written after the fact, callbacks and returned objects.
 *
 * It never silences a finding: an untraced shape is still reported, unproven. The
 * answer is reachability, so each node is expanded once per program whatever cycles
 * (`html = html + x`) it holds.
 */

const { memberPath, REQUEST_SOURCE_RE } = require('./cfg-taint-domain');
const { bindingIndex, childrenOf, FN_TYPES } = require('./js-binding-index');
const { aliasFacts } = require('./js-alias-facts');

const STREAM_ROOT_RE = /^(?:this\.)?(?:req|request)$|^(?:ctx|c|context|event)\.(?:req|request)$/;
const REQUEST_READ_RE = /^(?:req|request|ctx\.req|ctx\.request|c\.req|event\.request)\.(?:json|text|formData|arrayBuffer|read|param)$/;
const STREAM_EVENTS = new Set(['data', 'readable', 'line', 'field', 'file']);

/** Lazy reachability: `expand(node)` gives { hit, deps }; a node is marked when a hit is reachable. */
class Reach {
  constructor(expand) { this.expand = expand; this.seen = new Set(); this.back = new Map(); this.marked = new Set(); this.visits = 0; }

  mark(node) {
    const queue = [node];
    while (queue.length) {
      const n = queue.pop();
      if (this.marked.has(n)) continue;
      this.marked.add(n);
      for (const up of this.back.get(n) || []) queue.push(up);
    }
  }

  reaches(root) {
    const queue = [root];
    while (queue.length) {
      const n = queue.pop();
      if (this.seen.has(n)) continue;
      this.seen.add(n);
      this.visits += 1;
      const { hit, deps } = this.expand(n);
      if (hit) this.mark(n);
      for (const d of deps || []) {
        if (!this.back.has(d)) this.back.set(d, []);
        this.back.get(d).push(n);
        if (this.marked.has(d)) this.mark(n);
        else queue.push(d);
      }
    }
    return this.marked.has(root);
  }
}

const HIT = { hit: true, deps: [] };
const flow = (deps) => ({ hit: false, deps: deps.filter(Boolean) });
const isFn = (n) => Boolean(n) && FN_TYPES.has(n.type);

class RequestOrigin {
  constructor(program) {
    this.index = bindingIndex(program);
    this.alias = aliasFacts(this.index);
    this.graph = new Reach((n) => this.expand(n));
    this.returnNodes = new Map();
  }

  fromRequest(expr) { return Boolean(expr) && this.graph.reaches(expr); }

  returnsOf(fn) {
    if (!this.returnNodes.has(fn)) this.returnNodes.set(fn, { type: '#returns', fn });
    return this.returnNodes.get(fn);
  }

  expand(n) {
    if (n.type === undefined) return this.binding(n);
    if (n.type === '#class') return flow(n.values);
    if (n.type === '#returns') return flow((this.index.fns.get(n.fn) || { returns: [] }).returns);
    if (FN_TYPES.has(n.type)) return flow([]);
    switch (n.type) {
      case 'Identifier': return flow([this.index.refOf.get(n)]);
      case 'ThisExpression': return flow([this.alias.own(this.alias.thisObject)]);
      case 'MemberExpression': return REQUEST_SOURCE_RE.test(this.resolvedPath(n) || '') ? HIT : flow([n.object, ...this.getters(n)]);
      case 'UnaryExpression': return flow([]);
      case 'ConditionalExpression': return flow([n.consequent, n.alternate]);
      case 'BinaryExpression': return flow(n.operator === '+' || n.operator === ',' ? [n.left, n.right] : []);
      case 'CallExpression': case 'NewExpression': return this.call(n);
      case 'ObjectExpression': return flow([...childrenOf(n), ...(n.tsMethods || [])]);
      case 'Property': return flow([isFn(n.value) ? this.returnsOf(n.value) : n.value, n.computed ? n.key : null]);
      default: return flow(childrenOf(n));
    }
  }

  /** `o.link` where `link` is a getter or a method this file defines: what it returns. */
  getters(n) {
    const name = !n.computed && n.property && n.property.name;
    return [...(this.alias.methodFns.get(name) || []).map((f) => this.returnsOf(f)), ...this.alias.hubOf(n).map((h) => this.alias.own(h))];
  }

  /** `q.body.u` with `const q = req`: the path with its leading alias spelled out. */
  resolvedPath(n) {
    const own = memberPath(n);
    if (!own || REQUEST_SOURCE_RE.test(own)) return own;
    let root = n;
    while (root.type === 'MemberExpression') root = root.object;
    const b = root.type === 'Identifier' && this.index.refOf.get(root);
    for (const w of (b && b.writes) || []) {
      const init = w.expr && !w.each ? memberPath(w.expr) : null;
      const full = init && [init, ...(w.path || []), own.slice(root.name.length + 1)].join('.');
      if (full && REQUEST_SOURCE_RE.test(full)) return full;
    }
    return own;
  }

  call(n) {
    const path = memberPath(n.callee) || '';
    if (REQUEST_READ_RE.test(path) || REQUEST_SOURCE_RE.test(path)) return HIT;
    const args = n.arguments || [];
    const deps = args.filter((a) => a && !isFn(a));
    if (n.callee) deps.push(n.callee.type === 'MemberExpression' ? n.callee.object : n.callee);
    const passed = args.flatMap((a) => (isFn(a) ? [a] : a && a.type === 'Identifier' ? this.alias.functionsIn(a) : []));
    for (const f of [...this.alias.mayCall(n), ...passed]) deps.push(this.returnsOf(f));
    if (n.type === 'NewExpression' && path === 'Promise') for (const f of passed) deps.push(...this.resolvedValues(f));
    return flow(deps);
  }

  resolvedValues(executor) {
    return (executor.params || []).flatMap((p) => {
      const b = p.type === 'Identifier' ? this.alias.paramBinding(executor, p.name) : null;
      return (b ? b.refs : []).flatMap((r) => {
        const call = this.index.parents.get(r);
        return call && call.type === 'CallExpression' && call.callee === r ? call.arguments : [];
      });
    });
  }

  binding(b) {
    const deps = [this.alias.own(b)];
    if (b.kind === 'catch') deps.push(...this.index.thrown);
    for (const w of b.writes || []) {
      if (w.expr) {
        if (w.each && STREAM_ROOT_RE.test(memberPath(w.expr) || '')) return HIT;
        if (w.path && w.path.length && REQUEST_SOURCE_RE.test([this.resolvedPath(w.expr), ...w.path].join('.'))) return HIT;
        deps.push(w.expr);
      } else if (w.param) {
        const got = this.param(w.param, w.path);
        if (got === true) return HIT;
        deps.push(...got);
      }
    }
    return flow(deps);
  }

  /** Values a parameter may receive, or true when it is itself a request source. */
  param({ fn, index, rest }, path) {
    const out = [];
    for (const call of this.alias.mayReceivers(fn)) {
      if (index === 0 && path && REQUEST_SOURCE_RE.test(['req', ...path].join('.'))) return true; // ({ query }, res) => ...
      const recv = call.callee && call.callee.type === 'MemberExpression' ? call.callee.object : null;
      const first = call.arguments[0];
      if (recv && STREAM_ROOT_RE.test(memberPath(recv) || '') && first.type === 'Literal' && STREAM_EVENTS.has(first.value)) return true;
      out.push(recv, ...call.arguments.filter((a) => a && !isFn(a)));
    }
    for (const c of this.alias.mayCallers(fn)) {
      const args = c.arguments || [];
      const shifted = c.callee && c.callee.type === 'MemberExpression' && /^(?:call|apply|bind)$/.test((c.callee.property || {}).name || '');
      out.push(...(rest || shifted || args.some((a) => a && a.type === 'SpreadElement') ? args : args.slice(index, index + 1)));
    }
    for (const ref of this.alias.ownerRefs(fn)) {
      const m = this.index.parents.get(ref);
      const call = m && m.type === 'MemberExpression' && m.object === ref ? this.index.parents.get(m) : null;
      if (call && call.type === 'CallExpression' && call.callee === m) out.push(...call.arguments);
    }
    return out.filter((a) => a && !isFn(a));
  }
}

const cache = new WeakMap();

function originOf(program) {
  if (!cache.has(program)) cache.set(program, new RequestOrigin(program));
  return cache.get(program);
}

const RESPONSE_WRITERS_RE = /(?:^|\.)(?:send|end|write|html)$/;

/** The values spliced into an HTML string: `+` operands, template holes, response-writer arguments. */
function operandsOf(expr) {
  const out = [];
  const stack = [expr];
  while (stack.length) {
    const e = stack.pop();
    if (!e || e.type === 'Literal') continue;
    if (e.type === 'BinaryExpression' && e.operator === '+') stack.push(e.right, e.left);
    else if (e.type === 'TemplateLiteral') stack.push(...(e.expressions || []));
    else if (e.type === 'CallExpression' && RESPONSE_WRITERS_RE.test(memberPath(e.callee) || '')) stack.push(...(e.arguments || []));
    else out.push(e);
  }
  return out;
}

/** True when some value spliced into `expr` traces to a request source. */
function anyOperandFromRequest(expr, program) {
  return Boolean(program) && operandsOf(expr).some((operand) => originOf(program).fromRequest(operand));
}

/** True when this one value traces to a request source. */
function fromRequest(expr, program) {
  return Boolean(expr && program) && originOf(program).fromRequest(expr);
}

/** Graph nodes expanded so far for `program`: the deterministic cost of every question asked. */
function originVisits(program) { return originOf(program).graph.visits; }

module.exports = { anyOperandFromRequest, fromRequest, originVisits };
