'use strict';

/**
 * Which bindings may hold the same object, and every value put into it after the
 * fact (`l.push(x)`, `o[key] = x`, an unknown call that sees both). Flow-insensitive,
 * one pass over the calls and writes `js-binding-index.js` collected.
 *
 * It errs towards MORE flow: a call nothing here explains joins its receiver and its
 * arguments and may move any of them into any other. Only calls known not to store
 * anything are left out.
 */

const { memberPath, REQUEST_SOURCE_RE } = require('./cfg-taint-domain');
const { childrenOf, FN_TYPES } = require('./js-binding-index');

const READ_ONLY_METHODS = new Set([
  'map', 'forEach', 'filter', 'flatMap', 'find', 'some', 'every', 'reduce', 'slice', 'sort', 'reverse', 'concat', 'join', 'toString',
  'trim', 'toLowerCase', 'toUpperCase', 'replace', 'replaceAll', 'split', 'at', 'flat', 'includes', 'indexOf', 'startsWith', 'endsWith',
  'has', 'keys', 'values', 'entries', 'charAt', 'charCodeAt', 'substring', 'match', 'test', 'padStart', 'padEnd',
]);
const PURE_CALLS_RE = /^(?:String|Number|Boolean|parseInt|parseFloat|encodeURIComponent|encodeURI|require|JSON\.stringify|Array\.isArray|console\.\w+|path\.\w+|url\.\w+|process\.cwd)$/;
const RESPONSE_CALLS_RE = /^(?:this\.)?(?:res|response|reply)\.\w+$/;
// A runtime object stores nothing for the program; any other undeclared name is an import the TypeScript adapter drops.
const RUNTIME_GLOBAL_RE = /^(?:[A-Z]\w*|console|process|window|document|globalThis|undefined|require|module|exports|__dirname|__filename)$/;
const MAX_HIGHER_ORDER = 6;
const MAX_METHOD_PAIRS = 4096; // definitions x calls of one property name followed pair by pair

const isFn = (n) => Boolean(n) && FN_TYPES.has(n.type);
const methodName = (callee) => (callee && callee.type === 'MemberExpression' && !callee.computed && callee.property ? callee.property.name : null);

class AliasFacts {
  constructor(index) {
    this.index = index;
    this.up = new Map();
    this.values = new Map();
    this.tokens = new Map();
    this.methodFns = new Map();
    this.methodCalls = new Map();
    this.hubs = new Map();
    this.thisObject = { name: 'this', writes: [], refs: [] };
    this.collectMethods();
    for (const a of index.assignments) this.assignment(a);
    for (const [fn, info] of index.fns) this.join([this.token(fn), ...info.returns.flatMap((r) => this.roots(r))]);
    for (const call of index.calls) this.call(call);
    for (const [ref, fn] of index.argumentsUses) this.argumentsOf(ref, fn);
  }

  find(b) {
    let r = b;
    while (this.up.has(r)) r = this.up.get(r);
    for (let c = b; c !== r;) { const next = this.up.get(c); this.up.set(c, r); c = next; }
    return r;
  }

  join(all) {
    for (let i = 1; i < all.length; i += 1) {
      const a = this.find(all[0]);
      const b = this.find(all[i]);
      if (a !== b) this.up.set(b, a);
    }
  }

  put(bindings, values) {
    const b = bindings[0];
    if (!b) return;
    if (!this.values.has(b)) this.values.set(b, []);
    this.values.get(b).push(...values.filter(Boolean));
  }

  /** Every value put into anything `b` may be. Grouped by class once, after all joins. */
  own(b) {
    if (!this.byClass) {
      this.byClass = new Map();
      for (const [holder, list] of this.values) {
        const root = this.find(holder);
        if (!this.byClass.has(root)) this.byClass.set(root, { type: '#class', values: [] });
        for (const v of list) this.byClass.get(root).values.push(v);
      }
    }
    return this.byClass.get(this.find(b)) || null;
  }

  token(fn) {
    if (!this.tokens.has(fn)) this.tokens.set(fn, { token: fn, writes: [], refs: [] });
    return this.tokens.get(fn);
  }

  /** The bindings whose object `expr` may be, or may be part of. */
  roots(expr) {
    if (!expr || isFn(expr)) return [];
    if (expr.type === 'ThisExpression') return [this.thisObject];
    if (expr.type === 'Identifier') return [this.index.refOf.get(expr)].filter((b) => b && !(b.kind === 'global' && b.writes.length === 0 && RUNTIME_GLOBAL_RE.test(b.name)));
    if (expr.type === 'MemberExpression') return REQUEST_SOURCE_RE.test(memberPath(expr) || '') ? [] : this.roots(expr.object);
    if (expr.type === 'CallExpression' || expr.type === 'NewExpression') return this.callRoots(expr);
    if (/^(?:BinaryExpression|TemplateLiteral|UnaryExpression|Literal)$/.test(expr.type)) return [];
    return childrenOf(expr).flatMap((c) => this.roots(c));
  }

  isPure(call) {
    const p = memberPath(call.callee) || '';
    return PURE_CALLS_RE.test(p) || RESPONSE_CALLS_RE.test(p);
  }

  callRoots(call) {
    if (!call.callee || this.isPure(call)) return [];
    const recv = call.callee.type === 'MemberExpression' ? this.roots(call.callee.object) : [];
    return [...recv, ...(call.arguments || []).flatMap((a) => this.roots(a)), ...this.mayCall(call).map((f) => this.token(f)), ...this.hubOf(call.callee)];
  }

  collectMethods() {
    const add = (map, key, value) => { if (!map.has(key)) map.set(key, []); map.get(key).push(value); };
    for (const fn of this.index.fns.keys()) {
      const p = this.index.parents.get(fn);
      let name = null;
      if (p && (p.type === 'Property' || p.type === 'MethodDefinition' || p.type === 'PropertyDefinition') && p.value === fn && p.key && !p.computed) name = p.key.name;
      else if (p && p.type === 'AssignmentExpression' && p.right === fn) name = methodName(p.left);
      else if (p && p.type === 'ClassBodyContainer' && fn.id) name = fn.id.name;
      if (name) add(this.methodFns, name, fn);
    }
    for (const c of this.index.calls) {
      const name = methodName(c.callee);
      if (name && this.methodFns.has(name)) add(this.methodCalls, name, c);
    }
    for (const [name, calls] of this.methodCalls) if (calls.length * this.methodFns.get(name).length > MAX_METHOD_PAIRS) this.collapse(name);
  }

  /** A name with too many definitions and calls to pair up: one object every argument and result passes through. */
  collapse(name) {
    const hub = { hub: name, writes: [], refs: [] };
    const fns = this.methodFns.get(name);
    this.join([hub, ...fns.flatMap((f) => [this.token(f), ...this.paramsOf(f)])]);
    this.put([hub], fns.flatMap((f) => this.index.fns.get(f).returns));
    this.methodFns.delete(name);
    this.methodCalls.delete(name);
    this.hubs.set(name, hub);
  }

  hubOf(callee) { const hub = this.hubs.get(methodName(callee)); return hub ? [hub] : []; }

  assignment({ binding, member, value }) {
    const from = this.roots(value);
    if (binding) { this.join([binding, ...from]); return; }
    const into = this.roots(member);
    this.join([...into, ...from]);
    const keys = [];
    for (let m = member; m && m.type === 'MemberExpression'; m = m.object) if (m.computed) keys.push(m.property);
    this.put(into, [value, ...keys]);
  }

  call(call) {
    const { callee } = call;
    const args = call.arguments || [];
    if (!callee || this.isPure(call)) return;
    const fns = this.mayCall(call);
    for (const f of fns) this.pass(f, args);
    const name = methodName(callee);
    const recv = callee.type === 'MemberExpression' ? this.roots(callee.object) : this.boundTo(callee, fns);
    const thisFns = callee.type === 'MemberExpression' && callee.object.type === 'Identifier' ? this.functionsIn(callee.object) : [];
    if (/^(?:call|apply|bind)$/.test(name || '')) for (const f of thisFns) this.pass(f, name === 'apply' ? [{ type: 'SpreadElement', argument: args[1] || { type: 'Literal' } }] : args.slice(1));
    const params = args.flatMap((a) => (isFn(a) ? [a] : a && a.type === 'Identifier' ? this.functionsIn(a) : [])).flatMap((f) => this.paramsOf(f));
    if (name && READ_ONLY_METHODS.has(name) && fns.length === 0 && !this.hubs.has(name)) {
      this.join([...recv, ...params]);
      if (args.length > 1 && args[0] && (isFn(args[0]) || args[0].type === 'Identifier')) this.join([this.thisObject, ...this.roots(args[1])]);
      return;
    }
    if (fns.length > 0 && callee.type !== 'MemberExpression') return; // followed into the function itself
    const data = args.filter((a) => a && !isFn(a));
    const group = [...recv, ...this.hubOf(callee), ...data.flatMap((a) => this.roots(a))];
    this.join([...params, ...group.slice(recv.length)]);
    this.join(group);
    this.put(group, data);
  }

  /** `const add = l.push.bind(l); add(x)`: a call through a value some other call or member made. */
  boundTo(callee, fns) {
    const b = fns.length === 0 && callee.type === 'Identifier' ? this.index.refOf.get(callee) : null;
    return b && b.writes.some((w) => w.expr && /^(?:Call|Member)Expression$/.test(w.expr.type)) ? [b] : [];
  }

  argumentsOf(ref, fn) {
    const b = this.index.refOf.get(ref);
    this.join([b, ...this.paramsOf(fn)]);
    for (const c of this.mayCallers(fn)) { this.put([b], c.arguments || []); this.join([b, ...(c.arguments || []).flatMap((a) => this.roots(a))]); }
  }

  paramsOf(fn) {
    const info = this.index.fns.get(fn);
    return info ? [...info.scope.names.values()].filter((b) => b.kind === 'param') : [];
  }

  paramBinding(fn, name) {
    const info = this.index.fns.get(fn);
    return (info && info.scope.names.get(name)) || null;
  }

  pass(fn, args) {
    const spread = args.some((a) => a && a.type === 'SpreadElement');
    (fn.params || []).forEach((p, i) => {
      const given = spread ? args : (p.type === 'RestElement' ? args.slice(i) : args.slice(i, i + 1));
      const names = this.paramsOf(fn).filter((b) => b.writes.some((w) => w.param && w.param.index === i));
      this.join([...given.flatMap((a) => this.roots(a)), ...names]);
    });
  }

  ownerRefs(fn) { return ((this.index.fns.get(fn) || {}).owners || []).flatMap((b) => b.refs); }

  /** Calls that may enter `fn`: by name, by property name, immediately, or through a parameter it was passed as. */
  mayCallers(fn, depth = 0) {
    const out = [];
    const uses = [...this.ownerRefs(fn), fn];
    for (const ref of uses) {
      const p = this.index.parents.get(ref);
      if (!p || (p.type !== 'CallExpression' && p.type !== 'NewExpression')) continue;
      if (p.callee === ref) out.push(p);
      else if (depth < MAX_HIGHER_ORDER) out.push(...this.callsOfParam(p, (p.arguments || []).indexOf(ref), depth));
    }
    for (const [name, fns] of this.methodFns) if (fns.includes(fn)) out.push(...(this.methodCalls.get(name) || []));
    return out;
  }

  /** `load((u) => ...)`: the calls `load` makes of the parameter that receives the callback. */
  callsOfParam(call, index, depth) {
    const out = [];
    for (const f of this.mayCall(call, depth + 1)) {
      const p = (f.params || [])[index];
      const b = p && p.type === 'Identifier' ? this.paramBinding(f, p.name) : null;
      for (const ref of b ? b.refs : []) {
        const parent = this.index.parents.get(ref);
        if (parent && parent.type === 'CallExpression' && parent.callee === ref) out.push(parent);
      }
    }
    return out;
  }

  /** Calls `fn` is handed to, by value or by name (`items.map(render)`). */
  mayReceivers(fn) {
    return [...this.ownerRefs(fn), fn].map((ref) => [ref, this.index.parents.get(ref)])
      .filter(([ref, p]) => p && (p.type === 'CallExpression' || p.type === 'NewExpression') && (p.arguments || []).includes(ref)).map(([, p]) => p);
  }

  mayCall(call, depth = 0) {
    const { callee } = call;
    if (!callee) return [];
    if (isFn(callee)) return [callee];
    if (callee.type === 'Identifier') return this.functionsIn(callee, depth);
    return this.methodFns.get(methodName(callee)) || [];
  }

  /** Local functions an identifier may be, including ones passed in as a parameter. */
  functionsIn(ident, depth = 0) {
    const b = this.index.refOf.get(ident);
    const out = [];
    for (const w of (b && b.writes) || []) {
      if (w.expr && this.index.fns.has(w.expr)) out.push(w.expr);
      else if (w.param && depth < MAX_HIGHER_ORDER) {
        for (const ref of this.ownerRefs(w.param.fn)) {
          const p = this.index.parents.get(ref);
          const arg = p && p.callee === ref ? (p.arguments || [])[w.param.index] : null;
          if (isFn(arg)) out.push(arg);
          else if (arg && arg.type === 'Identifier' && arg !== ident) out.push(...this.functionsIn(arg, depth + 2));
        }
      }
    }
    return [...new Set(out)];
  }
}

function aliasFacts(index) { return new AliasFacts(index); }

module.exports = { aliasFacts };
