'use strict';

// Every place a module's skipped / reason / details / error / message / summary text can reach a page, a
// PR comment, a commit status, an e-mail or an API body goes through the one function family
// (website/app/lib/not-checked-copy.js, api-error.js), or is on the justified allowlist below.
//
// Method: the TypeScript compiler parses every .ts/.tsx/.js file under website/app (operator surfaces
// excluded, below) plus the shared comment builders. A WATCHED name is read three ways: property access
// (`m.reason`), element access with a string literal (`m["reason"]`) and an object binding pattern
// (`const { reason } = m`, `({ reason }) =>`; later uses of the bound name are tracked). A read is a leak when
// it reaches a SINK: JSX text or attribute, a `set*(…)` state setter, a template/concatenation/array/return in
// a comment or status builder, or an `error:`/`message:`/`reason:` property of an API response. A read inside
// a router call, or used only as a condition (`x && …`, `x ? …`, `typeof x`, `x.length`), passes. Anything
// else must be allowlisted with its reason; an allowlist entry that matches nothing fails the test.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const WEB = path.join(ROOT, 'website');
const ts = require(path.join(WEB, 'node_modules/typescript'));

const WATCHED = new Set(['skipped', 'reason', 'details', 'error', 'message', 'notCheckedReason', 'summary', 'stack']);
const ROUTERS = new Set(['customerReason', 'customerDetail', 'customerFixError', 'customerCoverageReason', 'customerRootCause', 'customerScanError', 'customerSummary', 'customerApiError', 'customerScanSummary', 'customerFailure', 'customerNotCheckedList', 'customerModuleChecks', 'customerModules', 'customerModule', 'loggedFailure', 'publicError', 'summarizeNotChecked', 'describeNotChecked', 'moduleLabel']);

// Operator surfaces: read by Craig and the medic, never by a customer.
const OPERATOR_DIRS = ['app/admin/', 'app/api/admin/', 'app/api/control/'];
// Files that build a comment, a status, an e-mail, a report or a PR body: any watched read inside them that
// reaches a statement unrouted is a sink. DERIVED by name pattern (not listed), so a new file is covered on arrival.
const BUILDER_PATTERN = /(composer|report|mailer|digest|notifier|callback|comment|gate-verdict|scan-progress)/;
const BUILDER = BUILDER_PATTERN;
// Shared builders outside website/app: every root lib/ file matching the pattern, plus the CI comment script.
const EXTRA_FILES = [...fs.readdirSync(path.join(ROOT, 'lib')).filter((f) => /\.(js|mjs)$/.test(f) && BUILDER_PATTERN.test(f)).map((f) => `lib/${f}`), 'scripts/post-scan-summary-comment.js'];

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.next') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else if (/\.(tsx?|js|mjs)$/.test(e.name) && !/\.d\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}
// Libraries a customer-facing route imports (one level): a function there whose return value reaches a response is in scope.
function routeLibs() {
  const out = new Set();
  const routes = walk(path.join(WEB, 'app/api')).filter((f) => /route\.(ts|js)$/.test(f) && !OPERATOR_DIRS.some((d) => path.relative(WEB, f).startsWith(d)));
  for (const f of routes) {
    const text = fs.readFileSync(f, 'utf8');
    for (const m of text.matchAll(/(?:from\s+|require\()\s*["'](@\/app\/lib\/[\w./-]+|(?:\.\.\/)+lib\/[\w./-]+)["']/g)) {
      const spec = m[1].startsWith('@/') ? path.join(WEB, m[1].slice(2)) : path.resolve(path.dirname(f), m[1]);
      for (const ext of ['', '.js', '.ts', '.mjs']) { const c = spec + ext; if (fs.existsSync(c) && fs.statSync(c).isFile()) { out.add(path.relative(WEB, c)); break; } }
    }
  }
  return out;
}
// Named controls: reached through scan-executor / scan-engine-dispatch (two levels from a route), so they are added by name.
const FIRST_LEVEL = routeLibs();
function secondLevel(first) {
  const out = new Set();
  for (const rel of first) {
    const f = path.join(WEB, rel);
    if (!/\.(js|ts|cjs|mjs)$/.test(f) || !fs.existsSync(f)) continue;
    const text = fs.readFileSync(f, 'utf8');
    for (const m of text.matchAll(/(?:from\s+|require\()\s*["'](\.\.?\/[\w./-]+|@\/app\/lib\/[\w./-]+)["']/g)) {
      const spec = m[1].startsWith('@/') ? path.join(WEB, m[1].slice(2)) : path.resolve(path.dirname(f), m[1]);
      for (const ext of ['', '.js', '.ts', '.cjs', '.mjs']) { const c = spec + ext; if (fs.existsSync(c) && fs.statSync(c).isFile() && c.startsWith(path.join(WEB, 'app/lib'))) { out.add(path.relative(WEB, c)); break; } }
    }
  }
  return out;
}
// Libraries a route imports, and the libraries those import (two imports deep), plus the named controls.
const ROUTE_LIBS = new Set([...FIRST_LEVEL, ...secondLevel(FIRST_LEVEL), 'app/lib/cli-engine-runner.js', 'app/lib/usage-ledger.js']);

function customerFiles() {
  const files = walk(path.join(WEB, 'app')).filter((f) => !OPERATOR_DIRS.some((d) => path.relative(WEB, f).startsWith(d)));
  return [...files, ...EXTRA_FILES.map((f) => path.join(ROOT, f))].filter((f) => fs.existsSync(f));
}

function nameOf(n) {
  if (ts.isPropertyAccessExpression(n)) return n.name.text;
  if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression)) return n.argumentExpression.text;
  return null;
}
const isRouterCall = (p) => ts.isCallExpression(p) && ts.isIdentifier(p.expression) && ROUTERS.has(p.expression.text);
const isConsole = (p) => ts.isCallExpression(p) && ts.isPropertyAccessExpression(p.expression) && ts.isIdentifier(p.expression.expression) && ['console', 'logger', 'log'].includes(p.expression.expression.text);

const TRANSFORMS = /^(slice|substring|substr|trim|trimEnd|trimStart|toString|toLowerCase|toUpperCase|replace|replaceAll|split|concat|padEnd|padStart|join|toJSON|at|normalize)$/;

function conditionOnly(node) {
  const p = node.parent;
  if (!p) return false;
  // `err.message.slice(0, 80)` still carries the text; `details.length` and other member reads are conditions.
  if (ts.isPropertyAccessExpression(p) && p.expression === node) return !TRANSFORMS.test(p.name.text);
  if (ts.isPrefixUnaryExpression(p) || ts.isTypeOfExpression(p) || ts.isElementAccessExpression(p) || ts.isNonNullExpression(p) && conditionOnly(p)) return true;
  if (ts.isBinaryExpression(p)) {
    const op = p.operatorToken.kind;
    const T = ts.SyntaxKind;
    if ([T.EqualsEqualsEqualsToken, T.ExclamationEqualsEqualsToken, T.EqualsEqualsToken, T.ExclamationEqualsToken, T.InstanceOfKeyword, T.InKeyword].includes(op)) return true;
    if (op === T.AmpersandAmpersandToken && p.left === node) return true;
    if (op === T.AmpersandAmpersandToken && ts.isBinaryExpression(p.parent) && p.parent.operatorToken.kind === T.AmpersandAmpersandToken && p.parent.left === p) return true;
    if ((op === T.BarBarToken || op === T.AmpersandAmpersandToken) && !ts.isJsxExpression(p.parent)) {
      let cur = p;
      while (cur.parent && (ts.isBinaryExpression(cur.parent) || ts.isParenthesizedExpression(cur.parent))) cur = cur.parent;
      if (cur.parent && ((ts.isIfStatement(cur.parent) && cur.parent.expression === cur) || (ts.isConditionalExpression(cur.parent) && cur.parent.condition === cur))) return true;
    }
  }
  if (ts.isConditionalExpression(p) && p.condition === node) return true;
  if (ts.isIfStatement(p) && p.expression === node) return true;
  if (ts.isCallExpression(p) && p.expression === node) return true;
  return false;
}

function rootIdentifier(node) {
  let cur = node;
  while (cur && (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur) || ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isNonNullExpression(cur))) cur = cur.expression;
  return cur && ts.isIdentifier(cur) ? cur.text : null;
}
const CAUGHT = new Set(['err', 'e', 'error', 'ex', 'caught', 'cause']);

function inResponseCall(p) {
  for (let q = p; q; q = q.parent) {
    if (ts.isCallExpression(q) && /(^|\.)(json|send|emit|end)$/.test(q.expression.getText())) return true;
    if (ts.isNewExpression(q) && /Response$/.test(q.expression.getText())) return true;
    if (ts.isStatement(q)) return false;
  }
  return false;
}

const isResponseItself = (q) => (ts.isCallExpression(q) && /(^|\.)(json|send|emit|end)$/.test(q.expression.getText())) || (ts.isNewExpression(q) && /Response$/.test(q.expression.getText()));

function sinkOf(node, isBuilder, isApi, watched, isRouteLib, label) {
  // A read inside a console/log call is a server log line, never a sink.
  for (let p = node.parent; p; p = p.parent) { if (isConsole(p)) return null; if (ts.isStatement(p)) break; }
  let child = node;
  let crossedCall = false; // a function call between the read and the response is the author's own mapping of it
  for (let p = node.parent; p; child = p, p = p.parent) {
    if (p !== node.parent && (ts.isCallExpression(child) || ts.isNewExpression(child)) && !(ts.isCallExpression(child) && (/^(String|JSON\.stringify)$/.test(child.expression.getText()) || (ts.isPropertyAccessExpression(child.expression) && TRANSFORMS.test(child.expression.name.text))))) crossedCall = true;
    if (isRouterCall(p)) return null;
    if (isConsole(p)) return null;
    if (ts.isThrowStatement(p)) return null;
    if (ts.isJsxExpression(p)) return 'jsx';
    if (ts.isCallExpression(p) && ts.isIdentifier(p.expression) && /^set[A-Z]/.test(p.expression.text)) return `state:${p.expression.text}`;
    // API bodies: a watched read that flows into an `error|message|reason|detail|details|summary` field of a response is a sink,
    // whether it is a caught exception, a provider's error or an internal call's `.error`.
    // Any property of a response body is a sink (not a key list): `info: err.message` leaks as well as `error:` does.
    if (isApi && (ts.isPropertyAssignment(p) || ts.isSpreadAssignment(p)) && inResponseCall(p)) return 'api-body';
    // `body.error = err.message`: a property assigned on a body object in a route file.
    if (isApi && ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.right === child && ts.isPropertyAccessExpression(p.left)) return 'api-body';
    // `new Response(err.message)`, `NextResponse.json(err)`: the read is itself an argument of a response.
    if (isApi && (ts.isCallExpression(p) || ts.isNewExpression(p)) && (p.arguments || []).some((a) => a === child) && isResponseItself(p) && (!crossedCall || /^[\w$]+\([\w$]+\)$/.test(label || ''))) return 'api-body';
    // `return fail(err)` in a route file hands the helper's result to the caller of the handler.
    if (isApi && ts.isReturnStatement(p) && /^[\w$]+\([\w$]+\)$/.test(label || '') && !/^(String|JSON\.stringify)\(/.test(label)) return 'api-body';
    // Object.assign(body, err) copies the whole exception into a body.
    if (isApi && ts.isCallExpression(p) && /^Object\.assign$/.test(p.expression.getText())) return 'api-body';
    // A route library's returned object reaches a response: any property of it is a sink.
    // Only a CAUGHT exception's text (`err.message`, `String(err)`, `err.stack`) counts here: authored result fields are the contract.
    if (isRouteLib && (ts.isPropertyAssignment(p) || ts.isSpreadAssignment(p)) && ts.isObjectLiteralExpression(p.parent) && (/^(String|JSON\.stringify)\(|^\.\.\./.test(label || '') || CAUGHT.has(rootIdentifier(node)) && /^(message|stack)$/.test(watched))) { for (let q = p.parent; q; q = q.parent) { if (ts.isReturnStatement(q)) return 'route-lib'; if (ts.isFunctionLike(q)) break; } }
    if (isBuilder && (ts.isTemplateExpression(p) || (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.PlusToken) || ts.isReturnStatement(p) || ts.isArrayLiteralExpression(p))) return 'builder';
    // A comment/status builder: a watched read that reaches any statement unrouted is a sink.
    if (ts.isStatement(p)) return isBuilder ? 'builder' : null;
  }
  return null;
}

function hitsIn(file, text) {
  const rel = path.relative(ROOT, file).replace(/^website\//, '');
  const kind = /x$/.test(file) ? ts.ScriptKind.TSX : file.endsWith('.js') || file.endsWith('.mjs') ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const src = ts.createSourceFile(file, text, ts.ScriptTarget.ES2020, true, kind);
  const isBuilder = BUILDER.test(rel);
  const isApi = rel.startsWith('app/api/');
  const isRouteLib = ROUTE_LIBS.has(rel);
  const bound = new Map(); // identifier name -> watched name, from destructuring
  const collect = (n) => {
    if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
      const watched = n.propertyName && ts.isIdentifier(n.propertyName) ? n.propertyName.text : ts.isIdentifier(n.name) ? n.name.text : null;
      if (watched && WATCHED.has(watched) && ts.isIdentifier(n.name)) bound.set(n.name.text, watched);
    }
    ts.forEachChild(n, collect);
  };
  collect(src);
  // Single-assignment locals: `const msg = err.message;` / `let m; m = x.reason;`. The local becomes a watched
  // read for every use inside the same function, so `return json({ error: msg })` is caught.
  const fnOf = (n) => { for (let p = n.parent; p; p = p.parent) if (ts.isFunctionLike(p)) return p; return src; };
  const aliases = new Map(); // `${fnPos}:${name}` -> true
  const containsUnroutedRead = (root) => {
    let found = false;
    const look = (n) => {
      if (found) return;
      const w = nameOf(n);
      if (w && WATCHED.has(w) && !conditionOnly(n)) {
        let routed = false;
        for (let p = n.parent; p && p !== root.parent; p = p.parent) { if (isRouterCall(p) || isConsole(p)) { routed = true; break; } }
        if (!routed) { found = true; return; }
      }
      ts.forEachChild(n, look);
    };
    look(root);
    return found;
  };
  const collectAliases = (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && containsUnroutedRead(n.initializer)) aliases.set(`${fnOf(n).pos}:${n.name.text}`, true);
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left) && containsUnroutedRead(n.right)) aliases.set(`${fnOf(n).pos}:${n.left.text}`, true);
    ts.forEachChild(n, collectAliases);
  };
  collectAliases(src);
  const aliasOf = (id) => { for (let f = fnOf(id); ; f = f === src ? null : fnOf(f)) { if (!f) return false; if (aliases.has(`${f.pos}:${id.text}`)) return true; if (f === src) return false; } };
  // `String(err)`, `${err}`, `JSON.stringify(err)` of a caught exception, and a helper that returns watched text.
  const catchVars = new Map(); // catch block pos -> name
  const collectCatch = (n) => { if (ts.isCatchClause(n) && n.variableDeclaration && ts.isIdentifier(n.variableDeclaration.name)) catchVars.set(n.block, n.variableDeclaration.name.text); ts.forEachChild(n, collectCatch); };
  collectCatch(src);
  const isCaughtDirect = (id) => { for (let p = id.parent; p; p = p.parent) if (ts.isBlock(p) && catchVars.get(p) === id.text) return true; return false; };
  // `const e = err;` inside a catch block: the alias is the caught exception too.
  const caughtAlias = new Set();
  const collectCaughtAlias = (n) => { if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && ts.isIdentifier(n.initializer) && isCaughtDirect(n.initializer)) caughtAlias.add(n.name.text); ts.forEachChild(n, collectCaughtAlias); };
  collectCaughtAlias(src);
  const isCaught = (id) => isCaughtDirect(id) || (caughtAlias.has(id.text) && !ts.isVariableDeclaration(id.parent));
  // Names this file imports (a helper in ANOTHER file); a function defined here is read by this same walk.
  const imported = new Set();
  const collectImports = (n) => {
    if (ts.isImportDeclaration(n) && n.importClause) {
      if (n.importClause.name) imported.add(n.importClause.name.text);
      const nb = n.importClause.namedBindings;
      if (nb && ts.isNamedImports(nb)) for (const e of nb.elements) imported.add(e.name.text);
    }
    if (ts.isVariableDeclaration(n) && n.initializer && /require\(/.test(n.initializer.getText()) && ts.isObjectBindingPattern(n.name)) for (const e of n.name.elements) if (ts.isIdentifier(e.name)) imported.add(e.name.text);
    ts.forEachChild(n, collectImports);
  };
  collectImports(src);
  const helperFns = new Set();
  const collectHelpers = (n) => {
    const fn = ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer)) ? n.initializer : ts.isFunctionDeclaration(n) && n.name ? n : null;
    const name = fn ? (ts.isFunctionDeclaration(fn) ? fn.name.text : n.name.text) : null;
    if (fn && name) {
      let ret = false;
      if (ts.isArrowFunction(fn) && !ts.isBlock(fn.body) && containsUnroutedRead(fn.body)) ret = true;
      const scan = (m) => { if (ts.isReturnStatement(m) && m.expression && containsUnroutedRead(m.expression)) ret = true; if (!ts.isFunctionLike(m) || m === fn) ts.forEachChild(m, scan); };
      if (!ret) scan(fn);
      if (ret) helperFns.add(name);
    }
    ts.forEachChild(n, collectHelpers);
  };
  collectHelpers(src);
  // The nearest named function (or `(module)`), so an allowlist entry for a library names an export, not the whole file.
  const enclosingFn = (n) => {
    for (let p = n.parent; p; p = p.parent) {
      if (ts.isFunctionDeclaration(p) && p.name) return p.name.text;
      if (ts.isMethodDeclaration(p) && p.name) return p.name.getText();
      if ((ts.isArrowFunction(p) || ts.isFunctionExpression(p)) && p.parent) {
        if (ts.isVariableDeclaration(p.parent) && ts.isIdentifier(p.parent.name)) return p.parent.name.text;
        if (ts.isPropertyAssignment(p.parent)) return p.parent.name.getText();
      }
    }
    return '(module)';
  };
  // The root identifier of `a.b?.c.d` / `a.toJSON()` (property chain and method call on it), or null.
  const chainRoot = (n) => {
    let cur = n;
    while (cur) {
      if (ts.isCallExpression(cur)) cur = cur.expression;
      else if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur) || ts.isNonNullExpression(cur) || ts.isParenthesizedExpression(cur)) cur = cur.expression;
      else break;
    }
    return cur && ts.isIdentifier(cur) && cur !== n ? cur : null;
  };
  // True when this node is only the inner part of a longer chain (the outer node is the one to judge).
  const continuesChain = (n) => {
    const p = n.parent;
    if (!p) return false;
    if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === n) return true;
    if (ts.isCallExpression(p) && p.expression === n) return true;
    if (ts.isNonNullExpression(p) || ts.isParenthesizedExpression(p)) return true;
    return false;
  };
  const hits = [];
  const visit = (n) => {
    let watched = nameOf(n);
    // `publicError(...).error` is the authored sentence: a read on a router call's result is routed.
    if (watched && ts.isPropertyAccessExpression(n) && ts.isCallExpression(n.expression) && ts.isIdentifier(n.expression.expression) && ROUTERS.has(n.expression.expression.text)) watched = null;
    let label = null;
    if (watched && WATCHED.has(watched) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.expression === n && WATCHED.has(n.parent.name.text) === false && false)) label = n.getText();
    else if (ts.isIdentifier(n) && !bound.has(n.text) && aliasOf(n) && !ts.isVariableDeclaration(n.parent) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n) && !(ts.isBinaryExpression(n.parent) && n.parent.left === n && n.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken)) { watched = 'error'; label = `{local:${n.text}}`; }
    else if (ts.isIdentifier(n) && bound.has(n.text) && !ts.isBindingElement(n.parent) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)) { watched = bound.get(n.text); label = `{${n.text}}`; }
    if (!label && ts.isIdentifier(n) && isCaught(n)) {
      const p = n.parent;
      if (ts.isCallExpression(p) && p.arguments.includes(n) && /^(String|JSON\.stringify)$/.test(p.expression.getText())) { watched = 'error'; label = `${p.expression.getText()}(${n.text})`; }
      else if (ts.isTemplateSpan(p) && p.expression === n) { watched = 'error'; label = `\${${n.text}}`; }
      else if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.PlusToken) { watched = 'error'; label = `+${n.text}`; }
    }
    // `{ ...err }`, `Object.assign(body, err)`: the whole exception object lands in a body.
    if (!label && ts.isIdentifier(n) && isCaught(n)) {
      if (ts.isSpreadAssignment(n.parent)) { watched = 'error'; label = `...${n.text}`; }
      else if (ts.isCallExpression(n.parent) && /^Object\.assign$/.test(n.parent.expression.getText()) && n.parent.arguments.slice(1).includes(n)) { watched = 'error'; label = `Object.assign(…, ${n.text})`; }
    }
    // ANY member of a caught binding that is not already a watched name (`err.errors`, `err.sqlMessage`,
    // `err.response?.data`, `err.toJSON()`): the chain is read at its outermost node. `.length` and friends are conditions.
    if (!label && (ts.isPropertyAccessExpression(n) || ts.isCallExpression(n)) && chainRoot(n) && isCaught(chainRoot(n)) && !continuesChain(n)) {
      const last = ts.isCallExpression(n) ? (ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : '') : n.name.text;
      if (!WATCHED.has(last) && !/^(name|cause|code|length|toString)$/.test(last) && !(ts.isCallExpression(n) && last !== 'toJSON' && !TRANSFORMS.test(last))) { watched = 'error'; label = n.getText(); }
    }
    // `err.name`, `err.cause`, `err.code` read off a caught value, under any key.
    if (!label && ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && isCaught(n.expression) && /^(name|cause|code)$/.test(n.name.text)) { watched = 'error'; label = n.getText(); }
    // `err.toString()`, and the whole exception handed to a response: `NextResponse.json(err)`, `new Response(err)`.
    if (!label && ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'toString' && ts.isIdentifier(n.expression.expression) && isCaught(n.expression.expression)) { watched = 'error'; label = `${n.expression.expression.text}.toString()`; }
    if (!label && ts.isIdentifier(n) && isCaught(n) && (ts.isCallExpression(n.parent) || ts.isNewExpression(n.parent)) && (n.parent.arguments || []).includes(n) && inResponseCall(n)) { watched = 'error'; label = `${n.parent.expression.getText()}(${n.text})`; }
    // A helper handed the caught exception whose result is returned or put in a response (`return fail(err)`): the helper may live in another file.
    if (!label && isApi && ts.isIdentifier(n) && isCaught(n) && ts.isCallExpression(n.parent) && n.parent.arguments.includes(n) && ts.isIdentifier(n.parent.expression) && imported.has(n.parent.expression.text) && !ROUTERS.has(n.parent.expression.text) && !/^(String|Boolean|Number|log|warn|captureException)$/.test(n.parent.expression.text) && (inResponseCall(n.parent) || ts.isReturnStatement(n.parent.parent))) { watched = 'error'; label = `${n.parent.expression.text}(${n.text})`; }
    if (!label && ts.isCallExpression(n) && ts.isIdentifier(n.expression) && helperFns.has(n.expression.text)) { watched = 'error'; label = `${n.expression.text}()`; }
    if (label && !conditionOnly(n)) {
      const sink = sinkOf(n, isBuilder, isApi, watched, isRouteLib, label);
      if (sink) hits.push({ rel, line: src.getLineAndCharacterOfPosition(n.getStart()).line + 1, sink, label: label.length > 80 ? label.slice(0, 80) : label, fn: enclosingFn(n) });
    }
    ts.forEachChild(n, visit);
  };
  visit(src);
  return hits;
}
module.exports = { hitsIn, ROUTE_LIBS };

// Allowlist: { file, label (exact), why }. Every entry must match at least one hit.
const ALLOWED = require('./fixtures/not-checked-render-allowlist.js');

const all = [];
for (const f of customerFiles()) for (const h of hitsIn(f, fs.readFileSync(f, 'utf8'))) all.push(h);
if (process.env.DUMP_HITS) fs.writeFileSync(process.env.DUMP_HITS, JSON.stringify(all, null, 0));
const allowedKey = (a) => `${a.file}::${a.label}`;
const covered = (h) => ALLOWED.some((a) => a.file === h.rel && a.label === h.label && (a.fn === undefined || a.fn === h.fn));

test('no unrouted read of a module skipped/reason/details/error/message/summary reaches a page, comment, status or API body', () => {
  assert.deepEqual(all.filter((h) => !covered(h)).map((h) => `${h.rel}:${h.line} [${h.sink}] ${h.label}`), []);
});
test('every allowlist entry matches a real read and carries a reason (stale entries fail)', () => {
  for (const a of ALLOWED) {
    assert.ok(typeof a.why === 'string' && a.why.length > 12, `${allowedKey(a)} needs a reason`);
    assert.ok(all.some((h) => h.rel === a.file && h.label === a.label && (a.fn === undefined || a.fn === h.fn)), `${allowedKey(a)}${a.fn ? ' in ' + a.fn : ''} matches nothing: remove it`);
  }
});
test('a route-library or builder entry names the export (fn): no blanket per-file entry', () => {
  const blanket = ALLOWED.filter((a) => a.fn === undefined && all.some((h) => h.rel === a.file && h.label === a.label && (h.sink === 'route-lib')));
  assert.deepEqual(blanket.map(allowedKey), []);
  for (const f of ['app/lib/scan-worker.js', 'app/lib/multi-agent-consensus.ts', 'app/lib/static-runtime-correlator.js', 'app/lib/vapron-dispatch.js']) {
    assert.deepEqual(ALLOWED.filter((a) => a.file === f && a.fn === undefined).map(allowedKey), [], `${f} must not be allowed as a whole file`);
  }
});
test('every route-library entry names the auth check that guards its route (verified at file:line) or says it is internal', () => {
  for (const a of ALLOWED.filter((e) => e.fn !== undefined)) {
    if (a.internal === true) { assert.ok(a.auth === undefined, `${allowedKey(a)}: internal entries carry no auth`); continue; }
    assert.ok(typeof a.auth === 'string' && /^[\w./-]+:\d+$/.test(a.auth) && typeof a.guard === 'string', `${allowedKey(a)} in ${a.fn} needs auth: 'file:line' and guard`);
    const [file, line] = [a.auth.replace(/:\d+$/, ''), Number(a.auth.split(':').pop())];
    const text = fs.readFileSync(path.join(WEB, file), 'utf8').split('\n')[line - 1] || '';
    assert.match(text, new RegExp(`\\b${a.guard}\\s*\\(`), `${a.auth} is not a call to ${a.guard}: ${text.trim().slice(0, 80)}`);
  }
});
test('positive control: the walker flags property access, element access and destructuring', () => {
  const sample = 'export const A = (m) => `x ${m.reason}`;\nexport const B = (m) => `x ${m["reason"]}`;\nexport const C = (m) => { const { reason } = m; return `x ${reason}`; };\nexport const D = ({ error }) => `y ${error}`;';
  const hits = hitsIn(path.join(WEB, 'app/lib/gate-verdict.js'), sample);
  assert.equal(hits.length, 4, JSON.stringify(hits));
  assert.equal(hitsIn(path.join(WEB, 'app/lib/gate-verdict.js'), 'export const E = (m) => `x ${customerReason(m.reason)}`;').length, 0, 'a routed read passes');
  assert.equal(hitsIn(path.join(WEB, 'app/lib/gate-verdict.js'), 'export const F = (m) => (m.reason ? 1 : 2);').length, 0, 'a condition passes');
});
test('mutation controls: a value copied to a local first, a result.error in an API body, element access and destructuring each fail; the routed forms pass', () => {
  const API = path.join(WEB, 'app/api/x/route.ts');
  const BUILD = path.join(WEB, 'app/lib/github-callback.js');
  const flagged = (file, code) => hitsIn(file, code).length;
  assert.equal(flagged(API, 'export async function G() { try { f(); } catch (err) { const msg = err.message; return NextResponse.json({ error: msg }); } }'), 1, 'local copy of a caught message');
  assert.equal(flagged(API, 'export async function G() { try { f(); } catch (err) { const msg = err instanceof Error ? err.message : "x"; return NextResponse.json({ error: msg }, { status: 500 }); } }'), 1, 'local copy through a conditional');
  assert.equal(flagged(API, 'export async function G() { const r = await run(); return NextResponse.json({ error: r.error }); }'), 1, 'an awaited internal call\'s .error');
  assert.equal(flagged(API, 'export async function G() { const r = await run(); return NextResponse.json({ ok: false, message: r["error"] }); }'), 1, 'element access');
  assert.equal(flagged(API, 'export async function G() { const r = await run(); const { error } = r; return NextResponse.json({ detail: error }); }'), 1, 'destructuring');
  assert.equal(flagged(API, 'export async function G() { try { f(); } catch (err) { return NextResponse.json(publicError(err, "scan_failed")); } }'), 0, 'routed through publicError');
  assert.equal(flagged(API, 'export async function G() { try { f(); } catch (err) { console.error(err.message); return NextResponse.json({ ok: false }); } }'), 0, 'a log line');
  assert.ok(flagged(BUILD, 'function b(m) { const why = m.reason; return `x ${why}`; }') >= 1, 'a local copy in a builder');
  assert.equal(flagged(BUILD, 'function b(m) { const why = customerReason(m.reason); return `x ${why}`; }'), 0, 'a routed local');
  assert.ok(flagged(BUILD, 'function b(m) { let why = ""; why = m.reason; return why; }') >= 1, 'a reassigned local');
});
test('every comment/report/e-mail/composer/digest/notifier/callback lib file, in website/app/lib and lib/, is walked as a builder', () => {
  const walked = new Set(customerFiles().map((f) => path.relative(ROOT, f)));
  const expected = [
    ...fs.readdirSync(path.join(WEB, 'app/lib')).filter((f) => /\.(js|mjs|ts)$/.test(f) && BUILDER_PATTERN.test(f)).map((f) => `website/app/lib/${f}`),
    ...fs.readdirSync(path.join(ROOT, 'lib')).filter((f) => /\.(js|mjs)$/.test(f) && BUILDER_PATTERN.test(f)).map((f) => `lib/${f}`),
  ];
  assert.ok(expected.length >= 15, `the pattern found ${expected.length} files`);
  for (const f of expected) { assert.ok(walked.has(f), `${f} is not walked`); assert.ok(BUILDER.test(f), f); }
  assert.ok(expected.includes('website/app/lib/pr-composer.js') && expected.includes('lib/pr-composer.js'), 'the composer copies are in the set');
});
test('mutation controls, the six forms the first walker missed: String(err), ${err}, .stack, JSON.stringify(err), a helper returning text, a key outside any list', () => {
  const API = path.join(WEB, 'app/api/x/route.ts');
  const flagged = (code) => hitsIn(API, code).length;
  assert.ok(flagged('export async function G() { try { f(); } catch (err) { return NextResponse.json({ error: String(err) }); } }') >= 1, 'String(err)');
  assert.ok(flagged('export async function G() { try { f(); } catch (err) { return NextResponse.json({ error: `failed: ${err}` }); } }') >= 1, '${err}');
  assert.ok(flagged('export async function G() { try { f(); } catch (err) { return NextResponse.json({ debug: err.stack }); } }') >= 1, '.stack');
  assert.ok(flagged('export async function G() { try { f(); } catch (err) { return NextResponse.json({ error: JSON.stringify(err) }); } }') >= 1, 'JSON.stringify(err)');
  assert.ok(flagged('const text = (e) => e.message; export async function G() { try { f(); } catch (err) { return NextResponse.json({ error: text(err) }); } }') >= 1, 'a helper that returns the message');
  assert.ok(flagged('export async function G() { try { f(); } catch (err) { return NextResponse.json({ info: err.message }); } }') >= 1, 'a key outside the watched list');
  assert.equal(flagged('export async function G() { try { f(); } catch (err) { console.error(String(err)); return NextResponse.json({ ok: false }); } }'), 0, 'a log line passes (control)');
  assert.equal(flagged('export async function G() { try { f(); } catch (err) { return NextResponse.json(publicError(err, "scan_failed")); } }'), 0, 'routed passes (control)');
});
test('mutation controls, the four forms the second walker missed: spread, Object.assign, err.name/err.cause under any key, a library two imports deep', () => {
  const API = path.join(WEB, 'app/api/x/route.ts');
  const flagged = (code, file = API) => hitsIn(file, code).length;
  assert.ok(flagged('export async function G() { try { f(); } catch (err) { return NextResponse.json({ ...err }); } }') >= 1, '{...err}');
  assert.ok(flagged('export async function G() { const body = {}; try { f(); } catch (err) { Object.assign(body, err); return NextResponse.json(body); } }') >= 1, 'Object.assign(body, err)');
  assert.ok(flagged('export async function G() { try { f(); } catch (err) { return NextResponse.json({ kind: err.name }); } }') >= 1, 'err.name under a key outside any list');
  assert.ok(flagged('export async function G() { try { f(); } catch (err) { return NextResponse.json({ why: err.cause }); } }') >= 1, 'err.cause');
  const deep = path.join(WEB, 'app/lib/scan-worker.js');
  assert.ok(flagged("'use strict'; async function claim() { try { f(); } catch (e) { return { ok: false, error: e.message }; } }", deep) >= 1, 'a library two imports deep returning { error: e.message }');
  assert.ok(ROUTE_LIBS.has('app/lib/scan-worker.js') || ROUTE_LIBS.has('app/lib/multi-agent-consensus.ts'), 'the named two-deep libraries are in the walked set');
  assert.equal(flagged("'use strict'; async function claim() { try { f(); } catch (e) { return { ok: false, error: loggedFailure('x', e, 'claim failed') }; } }", deep), 0, 'routed passes (control)');
});
test('mutation controls, seventh review: Response bodies, toString, whole-exception args, a caught alias, a helper in another file', () => {
  const API = path.join(WEB, 'app/api/x/route.ts');
  const n = (code) => hitsIn(API, code).length;
  assert.ok(n('export async function G() { try { f(); } catch (err) { return new Response(err.message); } }') >= 1, 'new Response(err.message)');
  assert.ok(n('export async function G() { try { f(); } catch (err) { return new NextResponse(err.message, { status: 500 }); } }') >= 1, 'new NextResponse(err.message, …)');
  assert.ok(n('export async function G() { try { f(); } catch (err) { return new Response(String(err)); } }') >= 1, 'new Response(String(err))');
  assert.ok(n('export async function G() { try { f(); } catch (err) { return NextResponse.json({ why: err.toString() }); } }') >= 1, 'err.toString()');
  assert.ok(n('export async function G() { try { f(); } catch (err) { return NextResponse.json(err); } }') >= 1, 'NextResponse.json(err)');
  assert.ok(n('export async function G() { try { f(); } catch (err) { const e = err; return NextResponse.json({ ...e }); } }') >= 1, 'an alias: const e = err; {...e}');
  assert.ok(n('import { fail } from "@/app/lib/fail"; export async function G() { try { f(); } catch (err) { return NextResponse.json(fail(err)); } }') >= 1, 'a helper fail(err) from another file');
  assert.ok(n('import { fail } from "@/app/lib/fail"; export async function G() { try { f(); } catch (err) { return fail(err); } }') >= 1, 'return fail(err)');
  // controls: routed forms stay quiet
  assert.equal(n('export async function G() { try { f(); } catch (err) { return NextResponse.json(publicError(err, "x")); } }'), 0, 'publicError(err)');
  assert.equal(n('export async function G() { try { f(); } catch (err) { console.error(err); return new Response("This scan could not complete."); } }'), 0, 'an authored sentence');
  assert.equal(n('export async function G() { try { f(); } catch (err) { const m = loggedFailure("x", err, "failed"); return new Response(m); } }'), 0, 'loggedFailure result');
});
test('mutation controls, eighth review: assignment, chained transforms, err.response?.data, err.errors, err.sqlMessage, err.toJSON()', () => {
  const API = path.join(WEB, 'app/api/x/route.ts');
  const n = (code) => hitsIn(API, code).length;
  const wrap = (body) => `export async function G() { try { f(); } catch (err) { ${body} } }`;
  assert.ok(n(wrap('const body = {}; body.error = err.message; return NextResponse.json(body);')) >= 1, 'body.error = err.message');
  assert.ok(n(wrap('return NextResponse.json({ e: err.message.slice(0, 100) });')) >= 1, 'err.message.slice(…) in a body');
  assert.ok(n(wrap('return new Response(err.message.slice(0, 100));')) >= 1, 'new Response(err.message.slice(…))');
  assert.ok(n(wrap('return NextResponse.json({ d: err.response?.data });')) >= 1, 'err.response?.data');
  assert.ok(n(wrap('return NextResponse.json({ d: err.errors });')) >= 1, 'err.errors');
  assert.ok(n(wrap('return NextResponse.json({ d: err.sqlMessage });')) >= 1, 'err.sqlMessage');
  assert.ok(n(wrap('return NextResponse.json(err.toJSON());')) >= 1, 'err.toJSON()');
  assert.ok(n(wrap('return NextResponse.json({ d: err.toJSON() });')) >= 1, 'err.toJSON() in a body');
  // controls: conditions, logs and routed forms stay quiet
  assert.equal(n(wrap('if (err.errors) { console.error(err.errors); } return NextResponse.json({ error: "x" });')), 0, 'a condition and a log');
  assert.equal(n(wrap('return NextResponse.json({ n: err.errors.length });')), 0, '.length is a count');
  assert.equal(n(wrap('const body = {}; body.error = publicError(err, "x"); return NextResponse.json(body);')), 0, 'a routed assignment');
  assert.equal(n(wrap('return NextResponse.json({ d: loggedFailure("x", err.response?.data, "failed") });')), 0, 'a routed read');
});
test('route libraries are in scope: usage-ledger.js and cli-engine-runner.js are named controls', () => {
  assert.ok(ROUTE_LIBS.has('app/lib/usage-ledger.js'), 'usage-ledger.js is reached by /api/v1/usage');
  assert.ok(ROUTE_LIBS.has('app/lib/cli-engine-runner.js'), 'cli-engine-runner.js is reached by the web scan routes');
  const libText = "'use strict'; function f(err) { return { status: 503, body: { error: err.message } }; }";
  assert.equal(hitsIn(path.join(WEB, 'app/lib/usage-ledger.js'), libText).length >= 1, true, 'a raw err.message in a returned body fails in a route lib');
  assert.equal(hitsIn(path.join(WEB, 'app/lib/usage-ledger.js'), "'use strict'; function f(err) { return { status: 503, body: { error: publicError(err, 'database_unavailable').error } }; }").length, 0);
});
test('the operator exclusions are the three operator trees', () => {
  assert.deepEqual(OPERATOR_DIRS, ['app/admin/', 'app/api/admin/', 'app/api/control/']);
  for (const d of OPERATOR_DIRS) assert.ok(fs.existsSync(path.join(WEB, d)), d);
});
test('the /web flow prints a failed scan only through customerScanError', () => {
  const t = fs.readFileSync(path.join(WEB, 'app/components/UrlScanFlow.tsx'), 'utf8');
  assert.match(t, /setError\(customerScanError\(/);
  assert.doesNotMatch(t, /setError\((?!customerScanError)(?!null)/);
});
