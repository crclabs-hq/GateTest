'use strict';

// Every customer-facing place that prints a module's skipped / reason / details / error text routes it
// through the one function (website/app/lib/not-checked-copy.js). Token-based: the files are parsed and a
// property access named skipped, reason, details or error must sit inside a call to a router, or be used
// only as a condition / length. A new unrouted use fails here. Operator-facing readers (admin/, medic,
// ops-app, the signed JSON, server logs, the support mailto body) are not in this list on purpose.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WEB = path.join(__dirname, '../website');
const ts = require(path.join(WEB, 'node_modules/typescript'));

const CUSTOMER_FILES = [
  'app/scan/status/page.tsx',
  'app/r/[owner]/[repo]/page.tsx',
  'app/lib/github-callback.js',
  'app/lib/gate-verdict.js',
  'app/lib/scan-progress.js',
  'app/lib/fix-report-comment.js',
  'app/components/report/CheckTable.tsx',
  'app/components/url-scan-flow-cards.tsx',
  'app/components/url-scan-flow-export.tsx',
  'app/components/url-scan-flow-progress.tsx',
  'app/components/UrlScanFlow.tsx',
  'app/components/SiteGradeCard.tsx',
];
const WATCHED = new Set(['skipped', 'reason', 'details', 'error']);
const ROUTERS = new Set(['customerReason', 'customerDetail', 'customerFixError', 'customerCoverageReason', 'customerRootCause', 'customerScanError', 'customerSummary', 'summarizeNotChecked', 'describeNotChecked']);
// Operator-bound or authored-by-us uses, each with the reason it is allowed.
const ALLOWED_LINES = [
  { file: 'app/scan/status/page.tsx', text: 'scanResult?.error || "?"', why: 'the mailto body is the customer writing to support; operators need the raw error' },
  { file: 'app/scan/status/page.tsx', text: 'm.details', why: 'sent to /api/scan/fix as the findings to repair; not displayed' },
  { file: 'app/lib/github-callback.js', text: 'w.reason', why: "ignore-file warnings are authored by the engine about the customer's own ignore line" },
  { file: 'app/lib/github-callback.js', text: 'result.reason', why: 'comment write results go to the server log, not the comment' },
  { file: 'app/lib/github-callback.js', text: 'statusResult.reason', why: 'delivery bookkeeping returned to the caller, not printed' },
  { file: 'app/lib/github-callback.js', text: 'commentResult.reason', why: 'delivery bookkeeping returned to the caller, not printed' },
  { file: 'app/lib/github-callback.js', text: 'Array.isArray(mod.details)', why: 'the list is iterated on the next lines and each line goes through customerDetail' },
  { file: 'app/lib/gate-verdict.js', text: 'd.reason', why: 'matched against the budget regex to count cut modules; never printed' },
  { file: 'app/lib/scan-progress.js', text: 'd.skipped', why: 'copied into the row; the row is rendered only through moduleOutcome, which routes it' },
  { file: 'app/components/UrlScanFlow.tsx', text: 'j?.error', why: 'becomes the thrown message; setError() prints it only through customerScanError' },
  { file: 'app/components/UrlScanFlow.tsx', text: 'data?.error', why: 'becomes the thrown message; setError() prints it only through customerScanError' },
  { file: 'app/components/UrlScanFlow.tsx', text: 'result.runtime.reason', why: 'a reason CODE; RuntimeUnavailable words it through describeRuntimeReason' },
  { file: 'app/components/UrlScanFlow.tsx', text: 'd.reason', why: 'stored in ticker state; url-scan-flow-progress renders it only through customerReason' },
];

function insideRouter(node) {
  for (let n = node.parent; n; n = n.parent) {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && ROUTERS.has(n.expression.text)) return true;
    if (ts.isStatement(n) || ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) return false;
  }
  return false;
}
function usedAsConditionOnly(node) {
  const p = node.parent;
  if (!p) return false;
  if (ts.isPropertyAccessExpression(p) && p.expression === node) return true; // details.length, details.map, error.message
  if (ts.isPrefixUnaryExpression(p)) return true;
  if (ts.isBinaryExpression(p)) {
    const op = p.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken && p.left === node) return true;
    // `a && x && <jsx/>`: x is a guard when the && it sits in is itself the left side of another &&.
    if (op === ts.SyntaxKind.AmpersandAmpersandToken && ts.isBinaryExpression(p.parent) && p.parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && p.parent.left === p) return true;
    if ([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken].includes(op)) return true;
  }
  if (ts.isConditionalExpression(p) && p.condition === node) return true;
  if (ts.isIfStatement(p) && p.expression === node) return true;
  // x inside `if (a || x)`: a condition made of && / ||.
  if (ts.isBinaryExpression(p) && (p.operatorToken.kind === ts.SyntaxKind.BarBarToken || p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)) {
    let cur = p;
    while (cur.parent && (ts.isBinaryExpression(cur.parent) || ts.isParenthesizedExpression(cur.parent))) cur = cur.parent;
    if (cur.parent && ts.isIfStatement(cur.parent) && cur.parent.expression === cur) return true;
    if (cur.parent && ts.isConditionalExpression(cur.parent) && cur.parent.condition === cur) return true;
  }
  if (ts.isTypeOfExpression(p)) return true;
  if (ts.isElementAccessExpression(p) || ts.isCallExpression(p) && p.expression === node) return true;
  return false;
}
function allowedByList(file, node) {
  const line = node.getText();
  const stmtText = (() => { let n = node; while (n.parent && !ts.isStatement(n.parent) && !ts.isJsxElement(n.parent)) n = n.parent; return n.parent ? n.parent.getText() : line; })();
  return ALLOWED_LINES.some((a) => a.file === file && (line === a.text || stmtText.includes(a.text)));
}

function unrouted(file) {
  const full = path.join(WEB, file);
  const src = ts.createSourceFile(full, fs.readFileSync(full, 'utf8'), ts.ScriptTarget.ES2020, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.JS);
  const found = [];
  const visit = (n) => {
    if (ts.isPropertyAccessExpression(n) && WATCHED.has(n.name.text) && !insideRouter(n) && !usedAsConditionOnly(n) && !allowedByList(file, n)) {
      const { line } = src.getLineAndCharacterOfPosition(n.getStart());
      found.push(`${file}:${line + 1} ${n.getText()}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(src);
  return found;
}

for (const file of CUSTOMER_FILES) {
  test(`${file}: every skipped/reason/details/error read is routed through not-checked-copy`, () => {
    assert.deepEqual(unrouted(file), []);
  });
}

test('positive control: the walker flags an unrouted read', () => {
  const tmp = path.join(WEB, 'app/lib/__walker_control.js');
  fs.writeFileSync(tmp, "module.exports = (m) => `not checked: ${m.skipped}`;\n");
  try { assert.equal(unrouted('app/lib/__walker_control.js').length, 1); } finally { fs.unlinkSync(tmp); }
});
test('the /web flow prints a failed scan only through customerScanError', () => {
  const t = fs.readFileSync(path.join(WEB, 'app/components/UrlScanFlow.tsx'), 'utf8');
  assert.match(t, /setError\(customerScanError\(/);
  assert.doesNotMatch(t, /setError\((?!customerScanError)(?!null)/);
});
test('routers are imported by every file that calls them', () => {
  for (const file of CUSTOMER_FILES) {
    const t = fs.readFileSync(path.join(WEB, file), 'utf8');
    if (/\b(customerReason|customerDetail|customerFixError|customerSummary|customerScanError|summarizeNotChecked)\(/.test(t)) assert.match(t, /not-checked-copy/, file);
  }
});
