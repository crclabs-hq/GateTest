'use strict';

/**
 * Local guard helpers recognised by what they DO (GT-S.0, measured on PR #11834).
 *
 * `async function owner() { const a = await sessionAccount(); if (a.state === "verified") return {...};
 *  return { refusal: json({...}, 401) }; }` is an auth guard whatever it is called. A same-file helper
 * (function declaration or const arrow/function) counts as one when
 *   (1) it calls a session / auth primitive, and
 *   (2) after that call it returns or throws a 401/403 refusal, and
 * the HANDLER (3) calls it and early-returns (or throws) on the helper's refusal before doing anything
 * else with the result. A helper that never refuses, or a handler that drops the refusal, proves nothing.
 * Read from the AST (src/core/ast-auth-exports.js parse, src/core/ast-walk.js), never a regex over source.
 */

const { parseEstreeWithRanges, isFunctionNode } = require('./ast-auth-exports');
const { walkAst } = require('./ast-walk');
const { AUTH_MIDDLEWARE, AUTH_HEURISTIC_RE } = require('./auth-signal-vocabulary');

const NEXT_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const SESSION_PRIMITIVE = /^(?:\w*[Ss]ession\w*|currentUser|getUser|getAuth|auth|verifyJwt|getAccount\w*)$/;
const REFUSAL_FN = /^(?:unauthori[sz]ed|forbidden|notSignedIn|signInRequired)$/i;
const AUTH_PRIMITIVES = new Set(AUTH_MIDDLEWARE);

const calleeName = (call) => {
  const c = call.callee;
  if (c.type === 'Identifier') return c.name;
  if (c.type === 'MemberExpression' && !c.computed && c.property.type === 'Identifier') return c.property.name;
  return null;
};

const isPrimitive = (name) => Boolean(name) && (AUTH_PRIMITIVES.has(name) || SESSION_PRIMITIVE.test(name) || AUTH_HEURISTIC_RE.test(name));

const isRefusalNode = (n) => (n.type === 'Literal' && (n.value === 401 || n.value === 403))
  || (n.type === 'CallExpression' && REFUSAL_FN.test(calleeName(n) || ''));

const hasRefusal = (node) => { let hit = false; walkAst(node, (m) => { if (isRefusalNode(m)) hit = true; }); return hit; };

/** Keys of a returned object literal whose value is the refusal (`{ refusal: json(.., 401) }` -> `refusal`). */
function refusalKeysOf(arg) {
  if (!arg || arg.type !== 'ObjectExpression') return [];
  return arg.properties
    .filter((p) => p.type === 'Property' && !p.computed && p.value && hasRefusal(p.value))
    .map((p) => (p.key.type === 'Identifier' ? p.key.name : String(p.key.value)));
}

/** Returns `{ primitiveAt, returns, throws }` when `fn` is a guard by shape, else null. */
function guardShape(fn) {
  if (!fn.body || fn.body.type !== 'BlockStatement') return null;
  let primitiveAt = -1;
  walkAst(fn.body, (n) => {
    if (n.type === 'CallExpression' && isPrimitive(calleeName(n)) && (primitiveAt < 0 || n.start < primitiveAt)) primitiveAt = n.start;
  }, { skipNestedFns: true, isRoot: false });
  if (primitiveAt < 0) return null;
  const shape = { returns: false, throws: false, refusalKeys: new Set() };
  walkAst(fn.body, (n) => {
    if ((n.type !== 'ReturnStatement' && n.type !== 'ThrowStatement') || !n.argument || n.start < primitiveAt) return;
    let refuses = false;
    walkAst(n.argument, (m) => { if (isRefusalNode(m)) refuses = true; });
    if (!refuses) return;
    if (n.type === 'ThrowStatement') { shape.throws = true; return; }
    shape.returns = true;
    for (const key of refusalKeysOf(n.argument)) shape.refusalKeys.add(key);
  }, { skipNestedFns: true, isRoot: false });
  return shape.returns || shape.throws ? shape : null;
}

function localGuards(program) {
  const guards = new Map();
  const add = (name, fn) => { const s = isFunctionNode(fn) ? guardShape(fn) : null; if (s) guards.set(name, s); };
  for (const st of program.body || []) {
    if (st.type === 'FunctionDeclaration' && st.id) add(st.id.name, st);
    const decl = st.type === 'ExportNamedDeclaration' && st.declaration ? st.declaration : st;
    if (decl.type === 'FunctionDeclaration' && decl.id) add(decl.id.name, decl);
    if (decl.type === 'VariableDeclaration') {
      for (const d of decl.declarations) if (d.id.type === 'Identifier' && d.init) add(d.id.name, d.init);
    }
  }
  return guards;
}

function handlerFunction(program, method) {
  for (const st of program.body || []) {
    if (st.type !== 'ExportNamedDeclaration' || !st.declaration) continue;
    const d = st.declaration;
    if (d.type === 'FunctionDeclaration' && d.id && d.id.name === method) return d;
    if (d.type === 'VariableDeclaration') {
      const hit = d.declarations.find((x) => x.id.type === 'Identifier' && x.id.name === method && x.init && isFunctionNode(x.init));
      if (hit) return hit.init;
    }
  }
  return null;
}

const unwrap = (e) => (e && e.type === 'AwaitExpression' ? unwrap(e.argument) : e);

/** The guard call a statement makes, with the names its result is bound to (`const who = await owner()`). */
const calleeIdent = (c) => (c && c.type === 'CallExpression' && c.callee.type === 'Identifier' ? c.callee.name : null);

function guardCallOf(stmt, guards) {
  let expr = null;
  let bound = [];
  let destructured = false;
  if (stmt.type === 'ExpressionStatement') expr = stmt.expression;
  if (stmt.type === 'VariableDeclaration' && stmt.declarations.length === 1) {
    expr = stmt.declarations[0].init;
    const id = stmt.declarations[0].id;
    if (id.type === 'Identifier') bound = [id.name];
    else if (id.type === 'ObjectPattern') {
      destructured = true;
      const keys = guards.get(calleeIdent(unwrap(expr)))?.refusalKeys || new Set();
      bound = id.properties
        .filter((p) => p.type === 'Property' && !p.computed && p.key.type === 'Identifier' && keys.has(p.key.name) && p.value.type === 'Identifier')
        .map((p) => p.value.name);
    }
  }
  const call = unwrap(expr);
  const name = call && call.type === 'CallExpression' && call.callee.type === 'Identifier' ? call.callee.name : null;
  return name && guards.has(name) ? { name, bound, destructured, refusalKeys: guards.get(name).refusalKeys } : null;
}

const OK_PROPS = new Set(['ok', 'authenticated', 'authorized', 'success', 'verified']);

/**
 * True when `test` is true exactly on the guard's REFUSAL path. `"refusal" in who`, `who instanceof Response`,
 * `who.refusal`, `!who.ok` qualify; `if (who)`, `!("refusal" in who)` and `who.ok` are the success path.
 * `!who` / `who === null` never qualify: a helper that refuses with a 401/403 value is never falsy.
 */
function refusalPolarity(test, g) {
  const neg = test.type === 'UnaryExpression' && test.operator === '!';
  const t = neg ? test.argument : test;
  const isName = (n) => n && n.type === 'Identifier' && g.bound.includes(n.name);
  if (isName(t)) return !neg && g.destructured;
  if (t.type === 'MemberExpression') {
    if (!isName(t.object)) return false;
    const prop = !t.computed && t.property.type === 'Identifier' ? t.property.name : null;
    if (OK_PROPS.has(prop)) return neg;
    const keys = g.refusalKeys;
    return keys.size > 0 && !keys.has(prop) ? false : !neg;
  }
  if (t.type === 'BinaryExpression' && !neg) {
    if (t.operator === 'in') return isName(t.right);
    if (t.operator === 'instanceof') return isName(t.left);
  }
  return false;
}

/** The refusal itself: the bound result, a member of it, or a 401/403 response. */
function isRefusalValue(arg, g) {
  if (!arg) return false;
  if (arg.type === 'Identifier') return g.bound.includes(arg.name);
  if (arg.type === 'MemberExpression') {
    let o = arg;
    while (o.type === 'MemberExpression') o = o.object;
    return o.type === 'Identifier' && g.bound.includes(o.name);
  }
  let refuses = false;
  walkAst(arg, (m) => { if (isRefusalNode(m)) refuses = true; });
  return refuses;
}

function exitsWithRefusal(c, g) {
  const stmts = c && c.type === 'BlockStatement' ? c.body : [c];
  return stmts.some((s) => s && (s.type === 'ReturnStatement' || s.type === 'ThrowStatement') && isRefusalValue(s.argument, g));
}

function handlerGated(fn, guards) {
  if (!fn.body || fn.body.type !== 'BlockStatement') return false;
  const stmts = fn.body.body;
  for (let i = 0; i < stmts.length; i += 1) {
    const g = guardCallOf(stmts[i], guards);
    if (!g) continue;
    const shape = guards.get(g.name);
    if (shape.throws && !shape.returns) return true;
    const next = stmts[i + 1];
    if (g.bound.length > 0 && next && next.type === 'IfStatement' && refusalPolarity(next.test, g) && exitsWithRefusal(next.consequent, g)) return true;
  }
  return false;
}

/** True when the exported `method` handler in `content` is gated by a same-file guard recognised by shape. */
function localGuardProtects(file, content, method, parseIndex) {
  if (!NEXT_METHODS.has(method)) return false;
  const { ast } = parseEstreeWithRanges(file, content, parseIndex);
  if (!ast) return false;
  const guards = localGuards(ast);
  if (guards.size === 0) return false;
  const fn = handlerFunction(ast, method);
  return Boolean(fn) && handlerGated(fn, guards);
}

module.exports = { localGuardProtects };
