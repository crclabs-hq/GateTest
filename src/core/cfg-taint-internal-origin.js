'use strict';

/**
 * Where does a value come from? Two questions over one program, both answered on
 * the value-flow graph of `js-binding-index.js`:
 *
 *   internal  the value is PROVEN to come only from a filesystem listing, a
 *             build-time constant or a literal. Every write to every binding on
 *             the way must itself be proven, so one unknown source, escape or
 *             mutation makes the value "not internal" and the prover keeps firing.
 *   request   the value MAY come from a request: some write on the way reads a
 *             request source.
 *
 * axios `examples/server.js` builds its index page from `fs.readdirSync(__dirname)`:
 * that value is internal. Reading a local variable named `url` is not a request
 * source.
 *
 * Both answers are reachability ("is a non-internal source / a request source
 * reachable?"), so each graph node is expanded once per program, however many
 * questions are asked and whatever cycles (`html = html + x`) it holds.
 */

const { memberPath, REQUEST_SOURCE_RE } = require('./cfg-taint-domain');
const { bindingIndex, childrenOf, FN_TYPES } = require('./js-binding-index');
const { aliasFacts } = require('./js-alias-facts');
const {
  BUILD_CONSTANTS, PATH_CALLS, ITERATION_METHODS, PURE_VALUE_METHODS, RESULT_METHODS,
  isListingCall, moduleRootIs, methodName, calleesOf,
} = require('./js-call-facts');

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

class OriginFacts {
  constructor(program) {
    this.program = program;
    this.index = bindingIndex(program);
    this.notInternal = new Reach((n) => this.expandInternal(n));
    this.request = new Reach((n) => this.expandRequest(n));
    this.returnNodes = new Map();
  }

  get alias() {
    if (!this.aliasCache) this.aliasCache = aliasFacts(this.program, this.index);
    return this.aliasCache;
  }

  returnsOf(fn) {
    if (!this.returnNodes.has(fn)) this.returnNodes.set(fn, { type: '#returns', fn });
    return this.returnNodes.get(fn);
  }

  isInternal(expr) {
    if (!expr || this.program.tsDialect || this.index.dynamic) return false;
    return !this.notInternal.reaches(expr);
  }

  fromRequest(expr) { return Boolean(expr) && this.request.reaches(expr); }

  // ---- proven internal: anything not modelled here is a hit ----

  expandInternal(n) {
    switch (n.type) {
      case 'Literal': case 'MetaProperty': return flow([]);
      case 'TemplateLiteral': return flow(n.expressions || []);
      case 'BinaryExpression': case 'LogicalExpression': return flow([n.left, n.right]);
      case 'ConditionalExpression': return flow([n.consequent, n.alternate]);
      case 'ChainExpression': return flow([n.expression]);
      case 'AwaitExpression': case 'SpreadElement': return flow([n.argument]);
      case 'SequenceExpression': return flow([n.expressions[n.expressions.length - 1]]);
      case 'AssignmentExpression': return flow([n.right, n.operator === '=' ? null : n.left]);
      case 'ArrayExpression': return flow(n.elements || []);
      case 'ObjectExpression': return this.objectInternal(n);
      case 'Identifier': return flow([this.index.refOf.get(n)].map((b) => b || { type: '#unknown' }));
      case 'MemberExpression': return REQUEST_SOURCE_RE.test(memberPath(n) || '') ? HIT : flow([n.object]);
      case 'CallExpression': return this.callInternal(n);
      case '#returns': return this.returnsInternal(n.fn);
      case undefined: return this.bindingInternal(n);
      default: return HIT;
    }
  }

  objectInternal(n) {
    if ((n.properties || []).some((p) => p.type === 'Property' && (p.computed || (p.kind && p.kind !== 'init')))) return HIT;
    return flow((n.properties || []).map((p) => (p.type === 'Property' ? p.value : p.argument)));
  }

  returnsInternal(fn) {
    const info = this.index.fns.get(fn);
    if (!info || fn.generator) return HIT;
    return flow(info.returns);
  }

  callInternal(n) {
    const args = n.arguments || [];
    const { callee } = n;
    if (!callee) return HIT; // not provable: stays untrusted
    if (isListingCall(n, this.index)) return flow(args.filter((a) => !FN_TYPES.has(a.type)));
    if (callee.type === 'Identifier') {
      const fns = calleesOf(callee, this.index);
      return fns ? flow(fns.map((f) => this.returnsOf(f))) : HIT;
    }
    if (callee.type !== 'MemberExpression') return HIT;
    if (PATH_CALLS.has(memberPath(callee)) && moduleRootIs(callee, this.index, ['path', 'url', 'process'])) return flow(args);
    const name = methodName(callee);
    if (!PURE_VALUE_METHODS.has(name)) return HIT;
    const deps = [callee.object];
    for (const a of args) {
      const fns = FN_TYPES.has(a.type) ? [a] : (a.type === 'Identifier' && calleesOf(a, this.index));
      if (!fns) deps.push(a);
      else if (RESULT_METHODS.has(name)) deps.push(...fns.map((f) => this.returnsOf(f)));
    }
    return flow(deps);
  }

  bindingInternal(b) {
    if (!b.writes) return HIT;
    const changed = this.alias.of(b);
    if (changed.opaque || b.exported) return HIT;
    if (b.kind === 'global') return b.writes.length === 0 && BUILD_CONSTANTS.has(b.name) ? flow([]) : HIT;
    if (b.writes.length === 0) return HIT;
    const deps = [];
    for (const w of b.writes) {
      if (w.opaque) return HIT;
      const got = w.param ? this.paramInternal(w.param) : [w.expr];
      if (!got) return HIT;
      deps.push(...got);
    }
    return flow([...deps, ...changed.values]);
  }

  /** Every value the parameter can receive, or null when some caller is unknown. */
  paramInternal({ fn, index, rest }) {
    const call = this.index.parents.get(fn);
    if (call && call.type === 'CallExpression' && (call.arguments || []).includes(fn)) return this.callbackInternal(call, index);
    const calls = this.alias.callsOf(fn);
    if (!calls || calls.length === 0) return null;
    const out = [];
    for (const c of calls) {
      const args = c.arguments || [];
      if (args.some((a) => a && a.type === 'SpreadElement')) return null;
      out.push(...(rest ? args.slice(index) : args.slice(index, index + 1)));
    }
    return out;
  }

  callbackInternal(call, index) {
    const { callee } = call;
    if (!callee || callee.type !== 'MemberExpression') return null;
    const name = methodName(callee);
    if (!ITERATION_METHODS.has(name) || call.arguments[0] === undefined || !FN_TYPES.has(call.arguments[0].type)) return null;
    if (name !== 'reduce') return index === 1 ? [] : [callee.object];
    if (index === 2) return [];
    return index === 0 ? [callee.object, call.arguments[1], this.returnsOf(call.arguments[0])].filter(Boolean) : [callee.object];
  }

  // ---- may come from a request: follow every value that can flow in ----

  expandRequest(n) {
    if (n.type === undefined) return this.bindingRequest(n);
    if (n.type === '#returns') return this.returnsRequest(n.fn);
    if (FN_TYPES.has(n.type)) return flow([]);
    if (n.type === 'Identifier') return flow([this.index.refOf.get(n)]);
    if (n.type === 'MemberExpression') return this.memberRequest(n);
    if (n.type === 'AssignmentExpression') return flow([n.right, n.operator === '=' ? null : n.left]);
    if (n.type === 'UnaryExpression') return flow([]);
    if (n.type === 'ConditionalExpression') return flow([n.consequent, n.alternate]);
    if (n.type === 'BinaryExpression' && n.operator !== '+') return flow([]);
    if (n.type === 'CallExpression' || n.type === 'NewExpression') return this.callRequest(n);
    if (n.type === 'ObjectExpression') return flow((n.properties || []).map((p) => (p.type === 'Property' ? p.value : p.argument)));
    return flow(childrenOf(n));
  }

  memberRequest(n) {
    if (REQUEST_SOURCE_RE.test(this.resolvedPath(n) || '')) return HIT;
    return flow([n.object]);
  }

  /** `q.body.u` with `const q = req`: the path with its leading alias spelled out. */
  resolvedPath(n) {
    const own = memberPath(n);
    if (!own || REQUEST_SOURCE_RE.test(own)) return own;
    let root = n;
    while (root.type === 'MemberExpression') root = root.object;
    const b = root.type === 'Identifier' && this.index.refOf.get(root);
    const single = b && b.writes && b.writes.length === 1 && b.writes[0];
    const init = single && single.expr && !single.each ? memberPath(single.expr) : null;
    return init ? [init, ...(single.path || []), own.slice(root.name.length + 1)].join('.') : own;
  }

  callRequest(n) {
    const path = memberPath(n.callee) || '';
    if (REQUEST_READ_RE.test(path) || REQUEST_SOURCE_RE.test(path)) return HIT;
    const args = n.arguments || [];
    const deps = args.filter((a) => a && !FN_TYPES.has(a.type));
    if (n.callee && n.callee.type === 'MemberExpression') deps.push(n.callee.object);
    const fns = n.callee ? this.alias.mayCall(n) : [];
    const passed = args.flatMap((a) => (a && FN_TYPES.has(a.type) ? [a] : a && a.type === 'Identifier' ? this.alias.functionsIn(a) : []));
    for (const f of [...fns, ...passed]) deps.push(this.returnsOf(f));
    if (n.type === 'NewExpression' && path === 'Promise' && args[0] && FN_TYPES.has(args[0].type)) deps.push(...this.promiseValues(args[0]));
    return flow(deps);
  }

  promiseValues(executor) {
    const resolve = executor.params && executor.params[0];
    const b = resolve && this.alias.paramBinding(executor, resolve.name);
    return (b ? b.refs : []).flatMap((r) => {
      const call = this.index.parents.get(r);
      return call && call.type === 'CallExpression' && call.callee === r ? call.arguments : [];
    });
  }

  returnsRequest(fn) {
    const info = this.index.fns.get(fn);
    return flow(info ? info.returns : []);
  }

  bindingRequest(b) {
    const deps = [];
    for (const w of b.writes || []) {
      if (w.expr) {
        if (w.each && STREAM_ROOT_RE.test(memberPath(w.expr) || '')) return HIT;
        if (w.path && w.path.length && REQUEST_SOURCE_RE.test([this.resolvedPath(w.expr), ...w.path].join('.'))) return HIT;
        deps.push(w.expr);
      } else if (w.param) {
        const got = this.paramRequest(w.param, w.path);
        if (got === true) return HIT;
        deps.push(...got);
      }
    }
    return flow([...deps, ...this.alias.own(b)]);
  }

  /** Values a parameter may receive, or true when it is itself a request source. */
  paramRequest({ fn, index }, path) {
    const call = this.index.parents.get(fn);
    const isCallback = call && call.type === 'CallExpression' && (call.arguments || []).includes(fn);
    if (isCallback && index === 0 && path && REQUEST_SOURCE_RE.test(['req', ...path].join('.'))) return true; // ({ query }, res) => ...
    const out = [];
    if (isCallback && call.callee) {
      const recv = call.callee.type === 'MemberExpression' ? call.callee.object : null;
      const first = call.arguments[0];
      if (recv && STREAM_ROOT_RE.test(memberPath(recv) || '') && first.type === 'Literal' && STREAM_EVENTS.has(first.value)) return true;
      if (recv) out.push(recv);
      for (const a of call.arguments) if (a && !FN_TYPES.has(a.type)) out.push(a);
    }
    for (const c of this.alias.mayReceivers(fn)) {
      if (c.callee.type === 'MemberExpression') out.push(c.callee.object);
      out.push(...c.arguments.filter((a) => a && a.type !== 'Identifier'));
    }
    for (const c of this.alias.mayCallers(fn)) if (c.arguments && c.arguments[index]) out.push(c.arguments[index]);
    return out;
  }
}

const factsCache = new WeakMap();

function factsFor(program) {
  if (!factsCache.has(program)) factsCache.set(program, new OriginFacts(program));
  return factsCache.get(program);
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

/** True only when every value spliced into the markup is proven internal; unknown stays false. */
function allOperandsInternal(expr, program) {
  return Boolean(program) && operandsOf(expr).every((operand) => factsFor(program).isInternal(operand));
}

/** True when some value spliced into `expr` traces to a request source. */
function anyOperandFromRequest(expr, program) {
  return Boolean(program) && operandsOf(expr).some((operand) => factsFor(program).fromRequest(operand));
}

/** True when this one value traces to a request source. */
function fromRequest(expr, program) {
  return Boolean(expr && program) && factsFor(program).fromRequest(expr);
}

/** Graph nodes expanded so far for `program`: the deterministic cost of every question asked. */
function originVisits(program) {
  const f = factsFor(program);
  return f.notInternal.visits + f.request.visits;
}

module.exports = { allOperandsInternal, anyOperandFromRequest, fromRequest, originVisits };
