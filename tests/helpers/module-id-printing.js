'use strict';

// Shared AST checks for tests/module-id-printing.test.js and tests/gt-f306-module-id-and-ignore.test.js.
// Ensures customer pages/components never print raw engine module ids (camelCase, kebab-case, or snake_case)
// where a customer label exists (website/app/lib/module-label.js is the one home).

const fs = require('node:fs');
const path = require('node:path');

const WEB = path.join(__dirname, '../../website');
const ts = require(path.join(WEB, 'node_modules/typescript'));
const CAMEL_IDS = Object.keys(require('../../src/core/registry').BUILT_IN_MODULES)
  .filter((i) => /[a-z][A-Z]/.test(i));
const toKebab = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
const toSnake = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
const KEBAB_IDS = CAMEL_IDS.map(toKebab);
const SNAKE_IDS = CAMEL_IDS.map(toSnake);
const ALL_ID_SHAPES = [...new Set([...CAMEL_IDS, ...KEBAB_IDS, ...SNAKE_IDS])]
  .sort((a, b) => b.length - a.length);

// Boundaries exclude letters, digits, hyphens, underscores, and slashes so longer identifiers,
// CSS class names (e.g. `auth-bypass-card`), and URL route segments (`/no-slop`, `/modules/auth-bypass`)
// do not false-positive while standalone module ids in prose/JSX text always match.
const ID_RE = new RegExp(`(?<![A-Za-z0-9_/-])(${ALL_ID_SHAPES.join('|')})(?![A-Za-z0-9_/-])`, 'g');
const PRINTED_JSX_ATTR = /^(aria-label|aria-describedby|title|alt|placeholder|label)$/;

// Standard-English hyphenated compound adjectives that happen to share spelling with a kebab-case
// module id. Allowed ONLY in multi-word prose when not naming a module (`... module`);
// camelCase (`codeQuality`), snake_case (`code_quality`), and bare JSX text (`<code>code-quality</code>`)
// still fail unconditionally.
const ENGLISH_COMPOUNDS = new Set(['cross-browser', 'code-quality']);

const OPERATOR = /^app\/(admin|api)\//;
const CODE_SAMPLES = [
  { file: 'app/docs/api/page.tsx', why: 'a sample API response' },
  { file: 'app/docs/configuration/page.tsx', why: 'the .gatetestignore and noise-report syntax: ids are what a customer types' },
  { file: 'app/lib/checkout-tiers.ts', why: 'the machine list of a tier\'s module ids (scan-outcome.ts splits it on commas); never printed' },
  { file: 'app/mcp/tools-data.ts', why: 'the MCP tool description lists the CLI suite by id' },
  { file: 'app/product/signed-reports/signed-reports-data.ts', why: 'verbatim output of a real run (dated evidence): the ids are the engine\'s own, never edited' },
];

// Narrow single-snippet exemptions so the rest of each file stays enforced (an entry matching nothing fails).
const ALLOWED_MATCHES = [
  {
    file: 'app/blog/blog-catalog.ts',
    token: 'money-float',
    contains: '// money-float: error',
    why: 'inline TypeScript code sample illustrating a GateTest rule finding comment',
  },
  {
    file: 'app/components/v2/Pricing.tsx',
    token: 'no-slop',
    contains: 'no-slop suite',
    why: 'names the CLI "no-slop suite" in the pricing table Scope column (pricing copy is a Zero-Touch zone)',
  },
];

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.next') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(tsx|ts)$/.test(e.name) && !/\.d\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}

const parse = (file, text) => ts.createSourceFile(
  file,
  text,
  ts.ScriptTarget.ES2020,
  true,
  /x$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
);

function flowsToText(n) {
  let cur = n;
  for (let p = n.parent; p; cur = p, p = p.parent) {
    if (
      ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p)
      || ts.isArrayLiteralExpression(p) || ts.isTemplateSpan(p) || ts.isTemplateExpression(p)
    ) continue;
    if (ts.isPropertyAccessExpression(p) && p.expression === cur) continue;
    if (ts.isCallExpression(p)) { if (p.expression === cur) continue; return false; }
    if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind;
      if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.PlusToken) continue;
      if (op === ts.SyntaxKind.AmpersandAmpersandToken && p.right === cur) continue;
      return false;
    }
    if (ts.isConditionalExpression(p)) { if (p.condition === cur) return false; continue; }
    if (ts.isJsxExpression(p)) return !(ts.isJsxAttribute(p.parent) && !PRINTED_JSX_ATTR.test(p.parent.name.getText()));
    return false;
  }
  return false;
}

function inLabelCall(n) {
  for (let p = n.parent; p; p = p.parent) {
    if (ts.isCallExpression(p) && ts.isIdentifier(p.expression) && p.expression.text === 'moduleLabel') return true;
    if (ts.isStatement(p)) return false;
  }
  return false;
}

function printedIds(text, file) {
  const src = parse(file, text);
  const out = [];
  const visit = (n) => {
    const name = ts.isPropertyAccessExpression(n) ? n.name.text : ts.isIdentifier(n) ? n.text : null;
    const isValue = name && /^(module|moduleId|moduleName)$/.test(name)
      && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)
      && !ts.isBindingElement(n.parent) && !ts.isParameter(n.parent)
      && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)
      && !(ts.isIdentifier(n) && ts.isPropertyAccessExpression(n.parent) && n.parent.expression !== n);
    if (isValue && !(ts.isIdentifier(n) && ts.isPropertyAccessExpression(n.parent))) {
      let skip = false;
      for (let p = n.parent; p; p = p.parent) {
        if (ts.isJsxElement(p) && /--module\s/.test(p.getText())) { skip = true; break; }
        if ((ts.isPropertyAssignment(p) && /^(id|key)$/.test(p.name.getText())) || (ts.isVariableDeclaration(p) && /(Id|Key)$/.test(p.name.getText()))) { skip = true; break; }
        if (ts.isStatement(p)) break;
      }
      if (!skip && !inLabelCall(n) && flowsToText(n)) {
        out.push(`${src.getLineAndCharacterOfPosition(n.getStart()).line + 1}: ${n.getText()}`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(src);
  return out;
}

function scanNodeProse(n, src, allowForFile, opts, out) {
  const t = (n.text !== undefined ? n.text : n.getText()).trim();
  const isKey = ts.isStringLiteralLike(n) && n.parent && ts.isPropertyAssignment(n.parent) && n.parent.name === n;
  const inJsxAttr = ts.isStringLiteralLike(n) && n.parent && ts.isJsxAttribute(n.parent);
  const isPrintedAttr = inJsxAttr && PRINTED_JSX_ATTR.test(n.parent.name.getText());
  if (isKey || (inJsxAttr && !isPrintedAttr)) return;
  if (!(/\s/.test(t) || ts.isJsxText(n) || isPrintedAttr)) return;
  ID_RE.lastIndex = 0;
  let m;
  while ((m = ID_RE.exec(t)) !== null) {
    const hit = m[1];
    const before = t.slice(0, m.index);
    const after = t.slice(m.index + hit.length);
    if (/--(?:module|suite)(?:=|\s+)$/.test(before)) continue;
    if (ENGLISH_COMPOUNDS.has(hit) && /\s/.test(t) && !/^\s+modules?\b/i.test(after)) continue;
    const allowed = allowForFile.find((a) => a.token === hit && t.includes(a.contains));
    if (allowed) {
      if (opts.matchedAllowed) opts.matchedAllowed.add(allowed);
      continue;
    }
    out.push(`${src.getLineAndCharacterOfPosition(n.getStart()).line + 1}: ${hit}`);
  }
}

function proseIds(text, file, opts = {}) {
  const src = parse(file, text);
  const out = [];
  const allowForFile = opts.rel ? ALLOWED_MATCHES.filter((a) => a.file === opts.rel) : [];
  const visit = (n) => {
    if (ts.isStringLiteralLike(n) || ts.isJsxText(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
      scanNodeProse(n, src, allowForFile, opts, out);
    }
    ts.forEachChild(n, visit);
  };
  visit(src);
  return out;
}

module.exports = {
  WEB,
  OPERATOR,
  CAMEL_IDS,
  KEBAB_IDS,
  SNAKE_IDS,
  ALL_ID_SHAPES,
  CODE_SAMPLES,
  ALLOWED_MATCHES,
  toKebab,
  toSnake,
  walk,
  printedIds,
  proseIds,
};
