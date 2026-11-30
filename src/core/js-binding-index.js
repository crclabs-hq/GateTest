'use strict';

/**
 * Lexical binding index for one ESTree program: which declaration each identifier
 * refers to, and EVERY write that declaration receives (initialiser, any
 * assignment operator, destructuring, for-of/in, closures, parameters). Built once
 * per program, in one walk, so a question about a value never re-reads the tree.
 *
 * Patterns are declarations: a destructured or defaulted name shadows like any
 * other. Names nothing declares become one global binding each, so a write to an
 * undeclared name is still a write.
 */

const FN_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const SKIP_KEYS = new Set(['loc', 'range', 'type', 'start', 'end']);
const SCOPED = new Set(['BlockStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'SwitchStatement', 'CatchClause', 'StaticBlock', 'LoopStatement']);

function childrenOf(node) {
  const out = [];
  for (const key of Object.keys(node)) {
    if (SKIP_KEYS.has(key)) continue;
    const val = node[key];
    if (Array.isArray(val)) { for (const c of val) if (c && typeof c === 'object' && c.type) out.push(c); }
    else if (val && typeof val === 'object' && val.type) out.push(val);
  }
  return out;
}

class Binding {
  constructor(name, kind) {
    this.name = name;
    this.kind = kind;
    this.writes = []; // { expr, path, each } | { param: { fn, index, rest }, path } | { opaque: true }
    this.refs = [];
    this.fn = null;
    this.from = null; // module specifier of an import / require
  }
}

class Scope {
  constructor(parent, isFunction) { this.parent = parent; this.isFunction = isFunction; this.names = new Map(); }

  declare(name, kind) {
    if (!this.names.has(name)) this.names.set(name, new Binding(name, kind));
    return this.names.get(name);
  }

  find(name) {
    for (let s = this; s; s = s.parent) if (s.names.has(name)) return s.names.get(name);
    return null;
  }
}

/** Every name a pattern binds. */
function patternNames(p, out = []) {
  if (!p) return out;
  if (p.type === 'Identifier') out.push(p.name);
  else if (p.type === 'AssignmentPattern') patternNames(p.left, out);
  else if (p.type === 'RestElement' || p.type === 'SpreadElement') patternNames(p.argument, out);
  else if (p.type === 'ObjectPattern') for (const x of p.properties || []) patternNames(x.type === 'Property' ? x.value : x, out);
  else if (p.type === 'ArrayPattern') for (const x of p.elements || []) patternNames(x, out);
  return out;
}

function propertyKey(prop) {
  if (prop.computed || !prop.key) return '*';
  return prop.key.name !== undefined ? prop.key.name : String(prop.key.value);
}

class Builder {
  constructor(program) {
    this.program = program;
    this.root = new Scope(null, true);
    this.refOf = new Map();
    this.parents = new Map();
    this.fns = new Map();
    this.calls = [];
    this.assignments = []; // { binding | member, value }: alias and mutation facts
    this.leaks = []; // values handed to code this walk does not follow
    this.dynamic = false; // eval / with / arguments: writes cannot be enumerated
    this.globals = new Scope(null, true);
    this.root.parent = this.globals;
    this.declareLexical(program.body || [], this.root);
    this.declareVars(program, this.root);
    for (const s of program.body || []) this.visit(s, program, this.root, null);
  }

  declareLexical(stmts, scope) {
    for (const raw of stmts || []) {
      const s = raw && (raw.type === 'ExportNamedDeclaration' || raw.type === 'ExportDefaultDeclaration') ? raw.declaration : raw;
      if (!s) continue;
      if (s.type === 'VariableDeclaration' && s.kind !== 'var') {
        for (const d of s.declarations) for (const n of patternNames(d.id)) scope.declare(n, s.kind);
      } else if (s.type === 'FunctionDeclaration' && s.id) scope.declare(s.id.name, 'function');
      else if (s.type === 'ClassDeclaration' && s.id) scope.declare(s.id.name, 'class').writes.push({ opaque: true });
      else if (s.type === 'ImportDeclaration') {
        for (const sp of s.specifiers || []) {
          const b = scope.declare(sp.local.name, 'import');
          b.from = s.source && s.source.value;
          b.imported = sp.imported ? sp.imported.name : null;
          b.writes.push({ opaque: true });
        }
      }
    }
  }

  declareVars(node, scope) {
    const stack = childrenOf(node);
    while (stack.length) {
      const n = stack.pop();
      if (FN_TYPES.has(n.type)) continue;
      if (n.type === 'VariableDeclaration' && n.kind === 'var') for (const d of n.declarations) for (const name of patternNames(d.id)) scope.declare(name, 'var');
      if (n.tsHead) stack.push(...n.tsHead.filter(Boolean));
      stack.push(...childrenOf(n));
    }
  }

  resolve(name, scope) { return scope.find(name) || this.globals.declare(name, 'global'); }

  reference(node, scope) {
    const b = this.resolve(node.name, scope);
    this.refOf.set(node, b);
    b.refs.push(node);
    if (node.name === 'arguments' || node.name === 'eval') this.dynamic = true;
  }

  /** Record what each name (or member) of a pattern receives. */
  bind(target, write, scope) {
    if (!target) return;
    const step = (key) => ({ ...write, path: [...(write.path || []), key] });
    if (target.type === 'Identifier') {
      const binding = this.resolve(target.name, scope);
      binding.writes.push(write);
      if (write.expr) this.assignments.push({ binding, value: write.expr });
    } else if (target.type === 'MemberExpression') this.assignments.push({ member: target, value: write.expr || null });
    if (target.type === 'AssignmentPattern') {
      this.bind(target.left, write, scope);
      this.bind(target.left, { expr: target.right }, scope);
    } else if (target.type === 'RestElement' || target.type === 'SpreadElement') this.bind(target.argument, write, scope);
    else if (target.type === 'ObjectPattern' || target.type === 'ObjectExpression') {
      for (const p of target.properties || []) {
        if (p.type === 'Property') this.bind(p.value, step(propertyKey(p)), scope);
        else this.bind(p, write, scope);
      }
    } else if (target.type === 'ArrayPattern' || target.type === 'ArrayExpression') {
      for (const e of target.elements || []) this.bind(e, step('*'), scope);
    }
  }

  enterFunction(fn, scope) {
    const inner = new Scope(scope, true);
    this.fns.set(fn, { returns: [], owners: [], scope: inner });
    if (fn.type === 'FunctionExpression' && fn.id) { inner.declare(fn.id.name, 'function').fn = fn; this.own(fn, inner.names.get(fn.id.name)); }
    for (const p of fn.params || []) for (const n of patternNames(p)) inner.declare(n, 'param');
    const body = fn.body && fn.body.type === 'BlockStatement' ? fn.body : null;
    if (body) { this.declareLexical(body.body, inner); this.declareVars(body, inner); }
    (fn.params || []).forEach((p, index) => {
      this.visitPattern(p, fn, inner, fn);
      const rest = p && p.type === 'RestElement';
      this.bind(p, { param: { fn, index, rest } }, inner);
    });
    if (!fn.body) return;
    this.parents.set(fn.body, fn);
    if (body) for (const s of body.body || []) this.visit(s, body, inner, fn);
    else { this.fns.get(fn).returns.push(fn.body); this.visit(fn.body, fn, inner, fn); }
  }

  /** `fn` is the value of `binding`: the binding's references are the function's uses. */
  own(fn, binding) {
    const info = this.fns.get(fn);
    if (info) info.owners.push(binding);
  }

  /** The identifiers inside a pattern that are READ: defaults and computed keys. */
  visitPattern(p, parent, scope, fn) {
    if (!p) return;
    this.parents.set(p, parent);
    if (p.type === 'AssignmentPattern') { this.visitPattern(p.left, p, scope, fn); this.visit(p.right, p, scope, fn); }
    else if (p.type === 'RestElement') this.visitPattern(p.argument, p, scope, fn);
    else if (p.type === 'ObjectPattern') {
      for (const x of p.properties || []) {
        if (x.computed) this.visit(x.key, x, scope, fn);
        this.visitPattern(x.type === 'Property' ? x.value : x, p, scope, fn);
      }
    } else if (p.type === 'ArrayPattern') for (const x of p.elements || []) this.visitPattern(x, p, scope, fn);
    else if (p.type === 'MemberExpression') this.visit(p, parent, scope, fn);
  }

  visitLoopHead(left, right, node, scope, fn) {
    const pattern = left && left.type === 'VariableDeclaration' ? left.declarations[0] && left.declarations[0].id : left;
    this.visitPattern(pattern, node, scope, fn);
    this.visit(right, node, scope, fn);
    this.bind(pattern, { expr: right, each: true }, scope);
  }

  visitScoped(node, scope, fn) {
    const inner = new Scope(scope, false);
    if (node.type === 'CatchClause') {
      for (const n of patternNames(node.param)) inner.declare(n, 'catch').writes.push({ opaque: true });
    } else if (node.type === 'SwitchStatement') this.declareLexical((node.cases || []).flatMap((c) => c.consequent || []), inner);
    else if (node.type === 'LoopStatement') this.declareLexical(node.tsHead || [], inner);
    else if (node.body && Array.isArray(node.body)) this.declareLexical(node.body, inner);
    else this.declareLexical([node.init, node.left], inner);
    if (node.type === 'ForOfStatement' || node.type === 'ForInStatement') {
      this.visitLoopHead(node.left, node.right, node, inner, fn);
      this.visit(node.body, node, inner, fn);
      return;
    }
    if (node.type === 'LoopStatement' && node.tsHead) {
      if (node.tsEach) this.visitLoopHead(node.tsHead[0], node.tsHead[1], node, inner, fn);
      else for (const h of node.tsHead) this.visit(h, node, inner, fn);
    }
    for (const c of childrenOf(node)) if (c !== node.param) this.visit(c, node, inner, fn);
  }

  visit(node, parent, scope, fn) {
    if (!node || typeof node !== 'object' || !node.type) return;
    this.parents.set(node, parent);
    if (FN_TYPES.has(node.type)) {
      this.enterFunction(node, scope);
      if (node.type === 'FunctionDeclaration' && node.id) {
        const b = this.resolve(node.id.name, scope);
        b.fn = node;
        b.writes.push({ expr: node });
        this.own(node, b);
      }
      return;
    }
    if (SCOPED.has(node.type)) { this.visitScoped(node, scope, fn); return; }
    switch (node.type) {
      case 'Identifier': this.reference(node, scope); return;
      case 'ImportDeclaration': return;
      case 'WithStatement': this.dynamic = true; break;
      case 'VariableDeclarator':
        this.visitPattern(node.id, node, scope, fn);
        this.visit(node.init, node, scope, fn);
        if (node.init) this.bindValue(node.id, node.init, scope);
        return;
      case 'AssignmentExpression':
        if (/Expression$|Identifier/.test(node.left.type) && node.left.type !== 'ObjectExpression' && node.left.type !== 'ArrayExpression') this.visit(node.left, node, scope, fn);
        else this.visitPattern(node.left, node, scope, fn);
        this.visit(node.right, node, scope, fn);
        this.bindValue(node.left, node.right, scope);
        return;
      case 'MemberExpression':
        this.visit(node.object, node, scope, fn);
        if (node.computed) this.visit(node.property, node, scope, fn);
        return;
      case 'Property': case 'MethodDefinition': case 'PropertyDefinition':
        if (node.computed) this.visit(node.key, node, scope, fn);
        this.visit(node.value, node, scope, fn);
        if (node.type === 'PropertyDefinition' && node.value) this.leaks.push(node.value);
        return;
      case 'ReturnStatement':
        if (fn && node.argument) this.fns.get(fn).returns.push(node.argument);
        break;
      case 'CallExpression': case 'NewExpression': this.calls.push(node); break;
      case 'ThrowStatement': case 'YieldExpression': if (node.argument) this.leaks.push(node.argument); break;
      case 'TaggedTemplateExpression': this.leaks.push(...((node.quasi && node.quasi.expressions) || [])); break;
      case 'LabeledStatement': this.visit(node.body, node, scope, fn); return;
      case 'BreakStatement': case 'ContinueStatement': return;
      case 'ExportSpecifier': this.visit(node.local, node, scope, fn); return;
      default: break;
    }
    for (const c of childrenOf(node)) this.visit(c, node, scope, fn);
  }

  bindValue(target, value, scope) {
    this.bind(target, { expr: value }, scope);
    if (target.type !== 'Identifier' || !FN_TYPES.has(value.type)) return;
    const b = this.resolve(target.name, scope);
    b.fn = value;
    this.own(value, b);
  }
}

const cache = new WeakMap();

function bindingIndex(program) {
  if (!cache.has(program)) cache.set(program, new Builder(program));
  return cache.get(program);
}

module.exports = { bindingIndex, childrenOf, FN_TYPES };
