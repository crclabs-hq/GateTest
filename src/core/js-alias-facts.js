'use strict';

/**
 * Who else can change a value? Bindings that may hold the same object (aliases,
 * arguments, returned containers) are one class; a class records every value put
 * into it after the fact (`dirs.push(x)`, `dirs[0] = x`) and whether it escapes to
 * code this file does not show. Flow-insensitive: one pass over the calls and
 * writes `js-binding-index.js` collected.
 */

const { memberPath } = require('./cfg-taint-domain');
const { childrenOf, FN_TYPES } = require('./js-binding-index');
const {
  ITERATION_METHODS, PURE_VALUE_METHODS, READ_METHODS, isListingCall, moduleRootIs, methodName, calleesOf,
} = require('./js-call-facts');

const RESPONSE_WRITERS_RE = /\.(?:send|end|write|html)$/;
const HARMLESS_GLOBALS = new Set([
  'String', 'Number', 'Boolean', 'parseInt', 'parseFloat', 'encodeURIComponent', 'encodeURI', 'require', 'isNaN',
  'JSON.stringify', 'Array.isArray', 'Object.keys', 'Object.values', 'Object.entries', 'URL', 'Set', 'Map', 'Date', 'RegExp', 'Error',
]);
const CONTAINER_WRITES = new Set(['push', 'unshift', 'splice', 'fill', 'add', 'set']);
const GENERIC_METHODS = new Set(['get', 'set', 'then', 'catch', 'on', 'use', 'post', 'put', 'push', 'add', 'call', 'apply', 'bind', 'run']);

class AliasFacts {
  constructor(program, index) {
    this.index = index;
    this.up = new Map();
    this.info = new Map();
    this.tokens = new Map();
    this.methodFns = new Map();
    this.methodCalls = new Map();
    this.markExports(program);
    this.collectMethods();
    for (const a of index.assignments) this.assignment(a);
    for (const [fn, info] of index.fns) this.join([this.token(fn)], info.returns.flatMap((r) => this.roots(r)));
    for (const call of index.calls) this.call(call);
    for (const leak of index.leaks) this.escape(this.roots(leak));
  }

  // ---- classes ----

  find(b) {
    let r = b;
    while (this.up.has(r)) r = this.up.get(r);
    for (let c = b; c !== r;) { const next = this.up.get(c); this.up.set(c, r); c = next; }
    return r;
  }

  facts(b) {
    const r = this.find(b);
    if (!this.info.has(r)) this.info.set(r, { opaque: false, values: [] });
    return this.info.get(r);
  }

  join(...groups) {
    const all = groups.flat();
    for (let i = 1; i < all.length; i += 1) {
      const a = this.find(all[0]);
      const b = this.find(all[i]);
      if (a === b) continue;
      const into = this.facts(a);
      const from = this.facts(b);
      into.opaque = into.opaque || from.opaque;
      for (const v of from.values) into.values.push(v);
      this.info.delete(b);
      this.up.set(b, a);
    }
  }

  escape(bindings) { for (const b of bindings) this.facts(b).opaque = true; }

  put(bindings, values) { for (const b of bindings.slice(0, 1)) this.facts(b).values.push(...values); }

  token(fn) {
    if (!this.tokens.has(fn)) this.tokens.set(fn, { token: fn });
    return this.tokens.get(fn);
  }

  /** The bindings whose object `expr` may be (or may be part of). */
  roots(expr) {
    if (!expr) return [];
    switch (expr.type) {
      case 'Identifier': return this.index.refOf.has(expr) ? [this.index.refOf.get(expr)] : [];
      case 'MemberExpression': return this.roots(expr.object);
      case 'ConditionalExpression': return [...this.roots(expr.consequent), ...this.roots(expr.alternate)];
      case 'LogicalExpression': return [...this.roots(expr.left), ...this.roots(expr.right)];
      case 'AssignmentExpression': return [...this.roots(expr.left), ...this.roots(expr.right)];
      case 'SequenceExpression': return this.roots(expr.expressions[expr.expressions.length - 1]);
      case 'AwaitExpression': case 'SpreadElement': return this.roots(expr.argument);
      case 'ChainExpression': return this.roots(expr.expression);
      case 'ArrayExpression': return (expr.elements || []).flatMap((e) => this.roots(e));
      case 'ObjectExpression': return (expr.properties || []).flatMap((p) => this.roots(p.type === 'Property' ? p.value : p.argument));
      case 'CallExpression': case 'NewExpression': return this.callRoots(expr);
      default: return [];
    }
  }

  callRoots(call) {
    const { callee } = call;
    if (!callee) return [];
    if (FN_TYPES.has(callee.type)) return [this.token(callee)];
    const fns = callee.type === 'Identifier' && calleesOf(callee, this.index);
    if (fns) return fns.map((f) => this.token(f));
    const args = () => (call.arguments || []).flatMap((a) => this.roots(a));
    if (callee.type === 'MemberExpression') return [...this.roots(callee.object), ...args()];
    return args();
  }

  // ---- facts ----

  markExports(program) {
    for (const s of program.body || []) {
      if (!/^Export/.test(s.type)) continue;
      const d = s.declaration;
      const names = d ? (d.declarations || [d]).map((x) => x.id) : (s.specifiers || []).map((x) => x.local);
      for (const id of names) for (const name of this.namesIn(id)) {
        const b = this.index.root.find(name);
        if (b) b.exported = true;
      }
      if (s.type === 'ExportDefaultDeclaration' && d) this.escapeLater = d;
    }
    if (this.escapeLater) this.index.leaks.push(this.escapeLater);
  }

  namesIn(node) {
    if (!node) return [];
    if (node.type === 'Identifier') return [node.name];
    return childrenOf(node).flatMap((c) => this.namesIn(c));
  }

  collectMethods() {
    const add = (map, key, value) => { if (!map.has(key)) map.set(key, []); map.get(key).push(value); };
    for (const fn of this.index.fns.keys()) {
      const p = this.index.parents.get(fn);
      if (!p) continue;
      let name = null;
      if ((p.type === 'Property' || p.type === 'MethodDefinition') && p.value === fn && p.key && !p.computed) name = p.key.name;
      else if (p.type === 'AssignmentExpression' && p.right === fn) name = methodName(p.left);
      else if (p.type === 'ClassBodyContainer' && fn.id) name = fn.id.name;
      if (name && !GENERIC_METHODS.has(name) && !PURE_VALUE_METHODS.has(name) && !ITERATION_METHODS.has(name) && !READ_METHODS.has(name)) add(this.methodFns, name, fn);
    }
    for (const c of this.index.calls) {
      const name = c.type === 'CallExpression' && methodName(c.callee);
      if (name && this.methodFns.has(name)) add(this.methodCalls, name, c);
    }
  }

  assignment({ binding, member, value }) {
    const from = this.roots(value);
    if (binding) { this.join([binding], from); return; }
    const into = this.roots(member.object);
    if (into.length === 0 || into.some((b) => b.kind === 'global')) this.escape(from);
    this.join(into, from);
    if (value) this.put(into, [value]);
    if (member.object && member.object.type !== 'Identifier' && into.length === 0) this.escape(from);
  }

  call(call) {
    const { callee } = call;
    const args = call.arguments || [];
    if (!callee) { this.escape(args.flatMap((a) => this.roots(a))); return; }
    const fns = FN_TYPES.has(callee.type) ? [callee] : (callee.type === 'Identifier' && calleesOf(callee, this.index));
    if (fns) { for (const f of fns) this.pass(f, args); return; }
    if (this.isHarmless(call)) return;
    const name = methodName(callee);
    const recv = callee.type === 'MemberExpression' ? this.roots(callee.object) : [];
    if (name && (PURE_VALUE_METHODS.has(name) || ITERATION_METHODS.has(name) || READ_METHODS.has(name))) { this.iteration(recv, args); return; }
    const values = args.filter((a) => a && !FN_TYPES.has(a.type));
    const from = values.flatMap((a) => this.roots(a));
    if (name && CONTAINER_WRITES.has(name) && recv.length > 0 && recv.every((b) => this.isOwnContainer(b))) {
      this.join(recv, from);
      this.put(recv, values);
      return;
    }
    this.put(recv, values);
    this.escape([...recv, ...from]);
  }

  pass(fn, args) {
    const list = args.some((a) => a && a.type === 'SpreadElement') ? (fn.params || []).map(() => ({ type: 'ArrayExpression', elements: args })) : args;
    (fn.params || []).forEach((p, i) => {
      const given = p.type === 'RestElement' ? list.slice(i) : [list[i]];
      this.join(given.flatMap((a) => this.roots(a)), this.namesIn(p).map((n) => this.paramBinding(fn, n)).filter(Boolean));
    });
  }

  iteration(recv, args) {
    for (const a of args) {
      if (!a) continue;
      if (FN_TYPES.has(a.type)) this.join(recv, (a.params || []).flatMap((p) => this.namesIn(p)).map((n) => this.paramBinding(a, n)).filter(Boolean));
      else if (a.type === 'Identifier') {
        const fns = calleesOf(a, this.index);
        if (fns) for (const f of fns) this.join(recv, (f.params || []).flatMap((p) => this.namesIn(p)).map((n) => this.paramBinding(f, n)).filter(Boolean));
        else if (this.mayBeFunction(a)) this.escape(recv);
      } else if (a.type === 'MemberExpression' || a.type === 'CallExpression') this.escape(recv);
    }
  }

  /** An identifier handed to an iteration method that this file cannot show is plain data. */
  mayBeFunction(ident) {
    const b = this.index.refOf.get(ident);
    if (!b || b.kind === 'global') return true;
    return b.writes.some((w) => !w.expr || !/^(?:Literal|TemplateLiteral|BinaryExpression|ArrayExpression)$/.test(w.expr.type));
  }

  isOwnContainer(b) {
    const writes = b.writes || [];
    return writes.length > 0 && writes.every((w) => w.expr && !w.each && (w.expr.type === 'ArrayExpression'
      || (w.expr.type === 'NewExpression' && /^(?:Set|Map|Array)$/.test(memberPath(w.expr.callee) || ''))));
  }

  isHarmless(call) {
    const path = memberPath(call.callee) || '';
    const root = call.callee.type === 'Identifier' || call.callee.type === 'MemberExpression' ? this.roots(call.callee)[0] : null;
    if (HARMLESS_GLOBALS.has(path) && root && root.kind === 'global' && root.writes.length === 0) return true;
    if (path.startsWith('console.') && root && root.kind === 'global') return true;
    if (RESPONSE_WRITERS_RE.test(path)) return true;
    if (call.callee.type === 'MemberExpression' && moduleRootIs(call.callee, this.index, ['path', 'url', 'process', 'fs', 'fs/promises'])) return true;
    return isListingCall(call, this.index);
  }

  // ---- questions ----

  of(b) { return this.facts(b); }

  own(b) { return this.facts(b).values; }

  paramBinding(fn, name) {
    const info = this.index.fns.get(fn);
    return (info && info.scope && info.scope.names.get(name)) || null;
  }

  /** Every call of `fn`, or null when some use of it is not a plain call in this file. */
  callsOf(fn) {
    const parent = this.index.parents.get(fn);
    if (parent && parent.type === 'CallExpression' && parent.callee === fn) return [parent];
    const owners = (this.index.fns.get(fn) || {}).owners || [];
    if (owners.length === 0 || !this.isOnlyNamed(fn, parent)) return null;
    const out = [];
    for (const b of owners) {
      if (b.exported) return null;
      for (const ref of b.refs) {
        const p = this.index.parents.get(ref);
        if (p && (p.type === 'CallExpression' || p.type === 'NewExpression') && p.callee === ref) out.push(p);
        else if (!(p && p.type === 'AssignmentExpression' && p.left === ref)) return null;
      }
    }
    return out;
  }

  /** The function value goes to its own name and nowhere else. */
  isOnlyNamed(fn, parent) {
    if (fn.type === 'FunctionDeclaration') return true;
    if (!parent) return false;
    if (parent.type === 'VariableDeclarator') return parent.init === fn;
    const grand = this.index.parents.get(parent);
    return parent.type === 'AssignmentExpression' && parent.left.type === 'Identifier' && Boolean(grand) && grand.type === 'ExpressionStatement';
  }

  ownerRefs(fn) { return ((this.index.fns.get(fn) || {}).owners || []).flatMap((b) => b.refs); }

  /** Calls that may reach `fn`: by name, by its own property name, or immediately. */
  mayCallers(fn) {
    const out = [];
    for (const ref of this.ownerRefs(fn)) {
      const p = this.index.parents.get(ref);
      if (p && (p.type === 'CallExpression' || p.type === 'NewExpression') && p.callee === ref) out.push(p);
    }
    const parent = this.index.parents.get(fn);
    if (parent && parent.type === 'CallExpression' && parent.callee === fn) out.push(parent);
    for (const [name, fns] of this.methodFns) if (fns.length === 1 && fns[0] === fn) out.push(...(this.methodCalls.get(name) || []));
    return out;
  }

  /** Calls `fn` is handed to by name (`items.map(render)`). */
  mayReceivers(fn) {
    return this.ownerRefs(fn).map((ref) => [ref, this.index.parents.get(ref)])
      .filter(([ref, p]) => p && p.type === 'CallExpression' && (p.arguments || []).includes(ref)).map(([, p]) => p);
  }

  /** Local functions a call may enter. */
  mayCall(call) {
    const { callee } = call;
    if (FN_TYPES.has(callee.type)) return [callee];
    if (callee.type === 'Identifier') return this.functionsIn(callee);
    const fns = this.methodFns.get(methodName(callee));
    return fns && fns.length === 1 ? fns : [];
  }

  functionsIn(ident) {
    const b = this.index.refOf.get(ident);
    return (b && b.writes ? b.writes : []).map((w) => w.expr).filter((e) => e && this.index.fns.has(e));
  }
}

function aliasFacts(program, index) { return new AliasFacts(program, index); }

module.exports = { aliasFacts };
