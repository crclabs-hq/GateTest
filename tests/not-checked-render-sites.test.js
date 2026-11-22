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

const WATCHED = new Set(['skipped', 'reason', 'details', 'error', 'message', 'notCheckedReason', 'summary']);
const ROUTERS = new Set(['customerReason', 'customerDetail', 'customerFixError', 'customerCoverageReason', 'customerRootCause', 'customerScanError', 'customerSummary', 'customerApiError', 'publicError', 'summarizeNotChecked', 'describeNotChecked', 'moduleLabel']);

// Operator surfaces: read by Craig and the medic, never by a customer.
const OPERATOR_DIRS = ['app/admin/', 'app/api/admin/', 'app/api/control/'];
const EXTRA_FILES = ['lib/pr-comment.js', 'lib/public-pr-comment.js', 'scripts/post-scan-summary-comment.js'];
// Files that build a comment, a status or an e-mail: any watched read inside a template, concatenation,
// array or return is a sink.
const BUILDER = /(github-callback|gluecron-callback|gate-verdict|pr-comment|fix-report-comment|digest-mailer|post-scan-summary-comment|scan-progress|weekly-digest|release-notifier|slack-notifier)/;

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.next') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else if (/\.(tsx?|js|mjs)$/.test(e.name) && !/\.d\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}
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

function conditionOnly(node) {
  const p = node.parent;
  if (!p) return false;
  if (ts.isPropertyAccessExpression(p) && p.expression === node) return true; // details.length, error.message chain handled by the outer read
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

function sinkOf(node, isBuilder, isApi, watched) {
  // A read inside a console/log call is a server log line, never a sink.
  for (let p = node.parent; p; p = p.parent) { if (isConsole(p)) return null; if (ts.isStatement(p)) break; }
  for (let p = node.parent; p; p = p.parent) {
    if (isRouterCall(p)) return null;
    if (isConsole(p)) return null;
    if (ts.isThrowStatement(p)) return null;
    if (ts.isJsxExpression(p)) return 'jsx';
    if (ts.isCallExpression(p) && ts.isIdentifier(p.expression) && /^set[A-Z]/.test(p.expression.text)) return `state:${p.expression.text}`;
    // API bodies: only a CAUGHT exception's message (or a provider error) is a leak; authored `error` strings are the contract.
    if (isApi && ts.isPropertyAssignment(p) && /^(error|message|reason|hint|detail)$/.test(p.name.getText()) && watched === 'message' && CAUGHT.has(rootIdentifier(node))) return 'api-body';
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
  const bound = new Map(); // identifier name -> watched name, from destructuring
  const collect = (n) => {
    if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
      const watched = n.propertyName && ts.isIdentifier(n.propertyName) ? n.propertyName.text : ts.isIdentifier(n.name) ? n.name.text : null;
      if (watched && WATCHED.has(watched) && ts.isIdentifier(n.name)) bound.set(n.name.text, watched);
    }
    ts.forEachChild(n, collect);
  };
  collect(src);
  const hits = [];
  const visit = (n) => {
    let watched = nameOf(n);
    let label = null;
    if (watched && WATCHED.has(watched) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.expression === n && WATCHED.has(n.parent.name.text) === false && false)) label = n.getText();
    else if (ts.isIdentifier(n) && bound.has(n.text) && !ts.isBindingElement(n.parent) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)) { watched = bound.get(n.text); label = `{${n.text}}`; }
    if (label && !conditionOnly(n)) {
      const sink = sinkOf(n, isBuilder, isApi, watched);
      if (sink) hits.push({ rel, line: src.getLineAndCharacterOfPosition(n.getStart()).line + 1, sink, label: label.length > 80 ? label.slice(0, 80) : label });
    }
    ts.forEachChild(n, visit);
  };
  visit(src);
  return hits;
}
module.exports = { hitsIn };

// Allowlist: { file, label (exact), why }. Every entry must match at least one hit.
const ALLOWED = require('./fixtures/not-checked-render-allowlist.js');

const all = [];
for (const f of customerFiles()) for (const h of hitsIn(f, fs.readFileSync(f, 'utf8'))) all.push(h);
if (process.env.DUMP_HITS) fs.writeFileSync(process.env.DUMP_HITS, JSON.stringify(all, null, 0));
const allowedKey = (a) => `${a.file}::${a.label}`;
const covered = (h) => ALLOWED.some((a) => a.file === h.rel && a.label === h.label);

test('no unrouted read of a module skipped/reason/details/error/message/summary reaches a page, comment, status or API body', () => {
  assert.deepEqual(all.filter((h) => !covered(h)).map((h) => `${h.rel}:${h.line} [${h.sink}] ${h.label}`), []);
});
test('every allowlist entry matches a real read and carries a reason (stale entries fail)', () => {
  for (const a of ALLOWED) {
    assert.ok(typeof a.why === 'string' && a.why.length > 12, `${allowedKey(a)} needs a reason`);
    assert.ok(all.some((h) => h.rel === a.file && h.label === a.label), `${allowedKey(a)} matches nothing: remove it`);
  }
});
test('positive control: the walker flags property access, element access and destructuring', () => {
  const sample = 'export const A = (m) => `x ${m.reason}`;\nexport const B = (m) => `x ${m["reason"]}`;\nexport const C = (m) => { const { reason } = m; return `x ${reason}`; };\nexport const D = ({ error }) => `y ${error}`;';
  const hits = hitsIn(path.join(WEB, 'app/lib/gate-verdict.js'), sample);
  assert.equal(hits.length, 4, JSON.stringify(hits));
  assert.equal(hitsIn(path.join(WEB, 'app/lib/gate-verdict.js'), 'export const E = (m) => `x ${customerReason(m.reason)}`;').length, 0, 'a routed read passes');
  assert.equal(hitsIn(path.join(WEB, 'app/lib/gate-verdict.js'), 'export const F = (m) => (m.reason ? 1 : 2);').length, 0, 'a condition passes');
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
