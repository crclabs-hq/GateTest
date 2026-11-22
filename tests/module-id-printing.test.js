'use strict';

// A customer page or component never prints a raw engine module id where a customer label exists
// (website/app/lib/module-label.js is the one home). Two checks, both parsed with the TypeScript compiler:
//   1. JSX text/attributes and template text that print `.module`, `.moduleId` or `moduleName` without moduleLabel().
//   2. Prose strings (with spaces) in pages and catalogues that contain a bare camelCase registry id.
// CLI output samples and ignore-file syntax legitimately show the id (it is what a customer types in
// .gatetestignore); those files are listed with the reason, and an entry that matches nothing fails.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WEB = path.join(__dirname, '../website');
const ts = require(path.join(WEB, 'node_modules/typescript'));
const IDS = Object.keys(require('../src/core/registry').BUILT_IN_MODULES).filter((i) => /[a-z][A-Z]/.test(i));
const ID_RE = new RegExp(`\\b(${IDS.join('|')})\\b`);

const OPERATOR = /^app\/(admin|api)\//;
const CODE_SAMPLES = [
  { file: 'app/components/v2/Artifacts.tsx', why: 'a sample PR comment: shows the ignore syntax with a real id' },
  { file: 'app/developers/page.tsx', why: 'a sample CLI run: the CLI prints ids' },
  { file: 'app/docs/api/page.tsx', why: 'a sample API response' },
  { file: 'app/docs/configuration/page.tsx', why: 'the .gatetestignore and noise-report syntax: ids are what a customer types' },
  { file: 'app/lib/checkout-tiers.ts', why: 'the machine list of a tier\'s module ids (scan-outcome.ts splits it on commas); never printed' },
  { file: 'app/mcp/tools-data.ts', why: 'the MCP tool description lists the CLI suite by id' },
  { file: 'app/preview/_components/LiveRun.tsx', why: 'a sample CLI run and ignore line' },
];

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.next') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else if (/\.(tsx|ts)$/.test(e.name) && !/\.d\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}
const parse = (file, text) => ts.createSourceFile(file, text, ts.ScriptTarget.ES2020, true, /x$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

function printedIds(text, file) {
  const src = parse(file, text);
  const out = [];
  const inLabelCall = (n) => { for (let p = n.parent; p; p = p.parent) { if (ts.isCallExpression(p) && ts.isIdentifier(p.expression) && p.expression.text === 'moduleLabel') return true; if (ts.isStatement(p)) return false; } return false; };
  const visit = (n) => {
    const name = ts.isPropertyAccessExpression(n) ? n.name.text : ts.isIdentifier(n) ? n.text : null;
    if (name && /^(module|moduleId|moduleName)$/.test(name) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.expression === n && !(name === 'module' && ts.isPropertyAccessExpression(n)))) {
      let jsxOrTemplate = false;
      let inKeyAttr = false;
      // A CLI flag sample (`--module <id>`) shows the id on purpose, and an `id:`/`key:` property is an identifier, not text.
      for (let p = n.parent; p; p = p.parent) { if (ts.isJsxElement(p) && /--module\s/.test(p.getText())) { inKeyAttr = true; break; } if ((ts.isPropertyAssignment(p) && /^(id|key)$/.test(p.name.getText())) || (ts.isVariableDeclaration(p) && /(Id|Key)$/.test(p.name.getText()))) { inKeyAttr = true; break; } if (ts.isStatement(p)) break; }
      for (let p = n.parent; p; p = p.parent) { if (ts.isJsxAttribute(p) && !/^(aria-label|aria-describedby|title|alt|placeholder|label)$/.test(p.name.getText())) { inKeyAttr = true; break; } if (ts.isJsxExpression(p) || ts.isTemplateExpression(p)) jsxOrTemplate = true; if (ts.isStatement(p)) break; }
      const isDecl = ts.isBindingElement(n.parent) || ts.isParameter(n.parent) || (ts.isPropertyAssignment(n.parent) && n.parent.name === n) || (ts.isPropertyAccessExpression(n.parent) && n.parent.name === n && false);
      const isKeyUse = ts.isCallExpression(n.parent) || ts.isElementAccessExpression(n.parent) || ts.isBinaryExpression(n.parent) || (ts.isJsxAttribute(n.parent) && /^(key|data-module)$/.test(n.parent.name.getText()));
      if (jsxOrTemplate && !inKeyAttr && !isDecl && !isKeyUse && !inLabelCall(n) && !ts.isPropertyAccessExpression(n.parent)) out.push(`${src.getLineAndCharacterOfPosition(n.getStart()).line + 1}: ${n.getText()}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(src);
  return out;
}
function proseIds(text, file) {
  const src = parse(file, text);
  const out = [];
  const visit = (n) => {
    if (ts.isStringLiteralLike(n) || ts.isJsxText(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
      const t = (n.text !== undefined ? n.text : n.getText()).trim();
      const m = ID_RE.exec(t);
      if (m && /\s/.test(t)) out.push(`${src.getLineAndCharacterOfPosition(n.getStart()).line + 1}: ${m[1]}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(src);
  return out;
}

const files = walk(path.join(WEB, 'app')).map((f) => ({ f, rel: path.relative(WEB, f) })).filter(({ rel }) => !OPERATOR.test(rel));

test('positive controls: the checks flag a printed .module and a bare id in prose, and pass the routed forms', () => {
  assert.equal(printedIds('export const A = ({ f }) => <span>{f.module}</span>;', 'x.tsx').length, 1);
  assert.equal(printedIds('export const A = ({ f }) => <span>{`${f.module} · ${f.rule}`}</span>;', 'x.tsx').length, 1);
  assert.equal(printedIds('export const A = ({ f }) => <span>{moduleLabel(f.module)}</span>;', 'x.tsx').length, 0);
  assert.equal(printedIds('export const A = ({ f }) => <li key={f.module}>x</li>;', 'x.tsx').length, 0, 'a key is not printed');
  assert.equal(proseIds('export const t = "Yes. The nPlusOne module covers Prisma.";', 'x.ts').length, 1);
  assert.equal(proseIds('export const t = "nPlusOne";', 'x.ts').length, 0, 'a bare id with no prose is data');
});
test('no page or component prints a raw module id (.module / .moduleId / moduleName) without moduleLabel', () => {
  const bad = [];
  for (const { f, rel } of files) for (const hit of printedIds(fs.readFileSync(f, 'utf8'), f)) bad.push(`${rel}:${hit}`);
  assert.deepEqual(bad, []);
});
test('no page copy names a module by its camelCase id (code samples excepted, with reasons)', () => {
  const allowed = new Set(CODE_SAMPLES.map((c) => c.file));
  const bad = [];
  for (const { f, rel } of files) {
    if (allowed.has(rel)) continue;
    for (const hit of proseIds(fs.readFileSync(f, 'utf8'), f)) bad.push(`${rel}:${hit}`);
  }
  assert.deepEqual(bad, []);
  for (const c of CODE_SAMPLES) assert.ok(proseIds(fs.readFileSync(path.join(WEB, c.file), 'utf8'), c.file).length > 0, `${c.file} no longer shows an id: remove it from the list`);
});
