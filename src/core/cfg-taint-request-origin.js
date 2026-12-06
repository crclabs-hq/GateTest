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

const { memberPath, ORIGIN_REQUEST_SOURCE_RE, isRequestSourceCall } = require('./cfg-taint-domain');
const { bindingIndex, childrenOf, FN_TYPES } = require('./js-binding-index');
const { aliasFacts } = require('./js-alias-facts');

const STREAM_ROOT_RE = /^(?:this\.)?(?:req|request)$|^(?:this\.)?(?:ctx|c|context|event)\.(?:req|request)$/;
const REQUEST_URL_RE = /^(?:this\.)?(?:req|request|ctx|context|ctx\.req|ctx\.request|event\.request)\.(?:url|originalUrl)$|^event\.(?:rawQueryString|rawPath)$/;
const REQUEST_READ_RE = /^(?:this\.)?(?:req|request|(?:ctx|c|context|event)\.(?:req|request))\.(?:json|text|formData|arrayBuffer|blob|bytes|read|param|get|header|parseBody|valid|queries|cookie)$|^(?:this\.)?(?:ctx|context)\.(?:get|cookies\.get)$|^c\.req\.(?:header|query|queries|param|parseBody|valid|json|text|formData|arrayBuffer|blob)$|^formData\.(?:get|getAll|entries|values)$/;
const STREAM_CONSUMER_RE = /^(?:(?:consumers|streamConsumers)\.)?(?:text|json|buffer|arrayBuffer|blob)$|^(?:rawBody|getRawBody|parseBody|parseurl|parseurl\.original)$/;
const URL_PARSE_RE = /^(?:(?:url|querystring|qs)\.)?parse$|^URL(?:SearchParams)?$/;
const NEXT_HEADERS_RE = /^(?:headers|cookies)$/;
const HANDLER_SECOND_PARAM_RE = /^(?:res|response|reply|next|cb|callback|context)$/;
const UNAMBIGUOUS_REQ_KEY_RE = /^(?:queryStringParameters|multiValueQueryStringParameters|pathParameters|signedCookies|rawBody|rawHeaders|nextUrl|searchParams)$/;
const HANDLER_CTX_KEY_RE = /^(?:req|res|request|reply)$/;
const STREAM_EVENTS = new Set(['data', 'readable', 'line', 'field', 'file']);

/** Lazy reachability: `expand(node)` gives { hit, deps }; a node is marked when a hit is reachable. */
class Reach {
  constructor(expand) { this.expand = expand; this.seen = new Set(); this.back = new Map(); this.marked = new Set(); this.visits = 0; this.edges = 0; }

  mark(node) {
    const queue = [node];
    while (queue.length) {
      const n = queue.pop();
      if (this.marked.has(n)) continue;
      this.marked.add(n);
      for (const up of this.back.get(n) || []) { this.edges += 1; queue.push(up); }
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
        this.edges += 1;
        if (!this.back.has(d)) this.back.set(d, []);
        this.back.get(d).push(n);
        if (this.marked.has(d)) this.mark(n);
        else if (!this.seen.has(d)) queue.push(d);
      }
    }
    return this.marked.has(root);
  }
}

const HIT = { hit: true, deps: [] };
const EMPTY = { hit: false, deps: [] };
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
    if (FN_TYPES.has(n.type)) return EMPTY;
    switch (n.type) {
      case 'Identifier': return flow([this.index.refOf.get(n)]);
      case 'ThisExpression': return flow([this.alias.own(this.alias.thisObject)]);
      case 'MemberExpression': return (ORIGIN_REQUEST_SOURCE_RE.test(this.resolvedPath(n) || '') || (!n.computed && n.property && n.property.name === 'searchParams')) ? HIT : flow([n.object, ...this.getters(n)]);
      case 'Literal': case 'UnaryExpression': return EMPTY;
      case 'ConditionalExpression': return flow([n.consequent, n.alternate]);
      case 'BinaryExpression': return n.operator === '+' || n.operator === ',' ? flow([n.left, n.right]) : EMPTY;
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

  /** `q.body.u` with `const q = req`: the path with leading aliases spelled out. */
  resolvedPath(n, seen = new Set()) {
    const own = memberPath(n);
    if (!own || ORIGIN_REQUEST_SOURCE_RE.test(own) || REQUEST_READ_RE.test(own) || STREAM_ROOT_RE.test(own) || REQUEST_URL_RE.test(own)) return own;
    let root = n;
    while (root && root.type === 'ChainExpression') root = root.expression;
    while (root && root.type === 'MemberExpression') root = root.object;
    while (root && root.type === 'ChainExpression') root = root.expression;
    const b = root && root.type === 'Identifier' && this.index.refOf.get(root);
    if (!b || seen.has(b) || seen.size >= 4) return own;
    seen.add(b);
    const tail = own.length > root.name.length ? own.slice(root.name.length + 1) : '';
    for (const w of b.writes || []) {
      const init = w.expr && !w.each ? this.resolvedPath(w.expr, seen) : null;
      if (!init) continue;
      const parts = [init, ...(w.path || []), ...(tail ? [tail] : [])];
      const full = parts.join('.');
      if (ORIGIN_REQUEST_SOURCE_RE.test(full) || REQUEST_READ_RE.test(full) || STREAM_ROOT_RE.test(full) || REQUEST_URL_RE.test(full)) return full;
    }
    return own;
  }

  hasRequestUrlArg(args) {
    return args.some((a) => {
      if (!a) return false;
      const p = this.resolvedPath(a) || '';
      if (REQUEST_URL_RE.test(p)) return true;
      if (a.type === 'CallExpression' && a.callee && a.callee.type === 'MemberExpression') return this.hasRequestUrlArg([a.callee.object]);
      if (a.type === 'MemberExpression') return this.hasRequestUrlArg([a.object]);
      if (a.type === 'Identifier') {
        const b = this.index.refOf.get(a);
        return Boolean(b && b.writes.some((w) => w.expr && REQUEST_URL_RE.test(this.resolvedPath(w.expr) || '')));
      }
      return false;
    });
  }

  call(n) {
    const path = this.resolvedPath(n.callee) || '';
    const args = n.arguments || [];
    if (REQUEST_READ_RE.test(path) || ORIGIN_REQUEST_SOURCE_RE.test(path) || isRequestSourceCall(n)) return HIT;
    if (STREAM_CONSUMER_RE.test(path) && args.some((a) => STREAM_ROOT_RE.test(this.resolvedPath(a) || ''))) return HIT;
    if (URL_PARSE_RE.test(path) && this.hasRequestUrlArg(args)) return HIT;
    if (n.type === 'CallExpression' && n.callee && n.callee.type === 'Identifier' && args.length === 0
        && NEXT_HEADERS_RE.test(n.callee.name) && this.alias.mayCall(n).length === 0) return HIT;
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
        if (w.each && STREAM_ROOT_RE.test(this.resolvedPath(w.expr) || '')) return HIT;
        if (w.path && w.path.length && ORIGIN_REQUEST_SOURCE_RE.test([this.resolvedPath(w.expr), ...w.path].join('.'))) return HIT;
        deps.push(w.expr);
      } else if (w.param) {
        const got = this.param(w.param, w.path);
        if (got === true) return HIT;
        deps.push(...got);
      }
    }
    return flow(deps);
  }

  isDestructuredRequestParam(fn, index, path) {
    if (index !== 0 || !path || path.length === 0) return false;
    const joined = (root) => ORIGIN_REQUEST_SOURCE_RE.test([root, ...path].join('.'));
    if (UNAMBIGUOUS_REQ_KEY_RE.test(path[0])) return true;
    const p0 = (fn.params || [])[0];
    const p1 = (fn.params || [])[1];
    const hasHandlerSecond = Boolean(p1 && p1.type === 'Identifier' && HANDLER_SECOND_PARAM_RE.test(p1.name));
    const hasCtxKey = Boolean(p0 && p0.type === 'ObjectPattern' && (p0.properties || []).some((p) => p.type === 'Property' && p.key && HANDLER_CTX_KEY_RE.test(p.key.name || '')));
    if (hasHandlerSecond || hasCtxKey || this.alias.mayReceivers(fn).length > 0) {
      return joined('req') || joined('ctx') || joined('event');
    }
    return false;
  }

  /** Values a parameter may receive, or true when it is itself a request source. */
  param({ fn, index, rest }, path) {
    if (this.isDestructuredRequestParam(fn, index, path)) return true;
    const out = [];
    for (const call of this.alias.mayReceivers(fn)) {
      const recv = call.callee && call.callee.type === 'MemberExpression' ? call.callee.object : null;
      const first = (call.arguments || [])[0];
      if (recv && STREAM_ROOT_RE.test(this.resolvedPath(recv) || '') && first && first.type === 'Literal' && STREAM_EVENTS.has(first.value)) return true;
      out.push(recv, ...(call.arguments || []).filter((a) => a && !isFn(a)));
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

/** Deterministic work totals for `program`: expanded nodes, traversed edges, and alias steps. */
function originWork(program) {
  const o = originOf(program);
  const { visits, edges } = o.graph;
  const aliasSteps = o.alias.steps;
  return { visits, edges, aliasSteps, total: visits + edges + aliasSteps };
}

module.exports = { anyOperandFromRequest, fromRequest, originVisits, originWork };
