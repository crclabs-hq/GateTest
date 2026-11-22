'use strict';

// One home for the customer's name of an engine module (Doctrine #4): website/app/lib/module-label.js.
// Every registry module has a label that is not its camelCase id, and no second table of module labels
// exists in website/app.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WEB = path.join(__dirname, '../website');
const ts = require(path.join(WEB, 'node_modules/typescript'));
const { moduleLabel, CUSTOMER_LABELS } = require('../website/app/lib/module-label');
const { BUILT_IN_MODULES } = require('../src/core/registry');
const IDS = Object.keys(BUILT_IN_MODULES);

test('every registry module has a customer label that is not its id and has no camelCase join', () => {
  assert.ok(IDS.length >= 125, `registry has ${IDS.length} modules`);
  for (const id of IDS) {
    const label = moduleLabel(id);
    assert.ok(label && label.length > 1, id);
    assert.doesNotMatch(label, /^[a-z]+[A-Z][A-Za-z]*$/, `${id} -> ${label} reads as a camelCase id`);
    if (/[a-z][A-Z]/.test(id)) assert.notEqual(label, id, id);
  }
});
test('the website scan modules read as the check, not the id (control pair)', () => {
  assert.equal(moduleLabel('webHeaders'), 'Web Headers');
  assert.equal(moduleLabel('cookieSecurity'), 'Cookie Security', 'a wording change is the owner\'s call: main\'s humanised label stays');
  assert.equal(moduleLabel('consoleErrors'), 'Console Errors');
  assert.equal(moduleLabel('syntax'), 'Syntax validation', 'the four /scan/status wordings');
  assert.equal(moduleLabel('claudeCompliance'), 'AI Output Compliance', 'a vendor in the id is never printed');
  assert.ok(Object.keys(CUSTOMER_LABELS).every((id) => IDS.includes(id)), 'an override names a module that exists');
});

function files(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.next') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) files(p, out); else if (/\.(tsx?|js)$/.test(e.name)) out.push(p);
  }
  return out;
}

function labelTables(file, text) {
  const ids = new Set(IDS);
  const out = [];
  const src = ts.createSourceFile(file, text, ts.ScriptTarget.ES2020, true, /x$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const visit = (n) => {
    if (ts.isObjectLiteralExpression(n)) {
      const keys = n.properties.filter((p) => ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && ids.has(p.name.text) && ts.isStringLiteralLike(p.initializer) && p.initializer.text.length <= 32);
      if (keys.length >= 6) out.push(src.getLineAndCharacterOfPosition(n.getStart()).line + 1);
    }
    ts.forEachChild(n, visit);
  };
  visit(src);
  return out;
}
test('positive control: the detector flags a page-local label table', () => {
  assert.equal(labelTables('x.ts', 'const L = { syntax: "Syntax validation", lint: "Linting", secrets: "Secrets", codeQuality: "Code quality", security: "Security", accessibility: "A11y" };').length, 1);
});
test('no second table of module labels: no object literal in website/app keys six or more registry modules to short display names', () => {
  const found = [];
  for (const f of files(path.join(WEB, 'app'))) {
    const rel = path.relative(WEB, f);
    if (rel === 'app/lib/module-label.js') continue;
    for (const line of labelTables(f, fs.readFileSync(f, 'utf8'))) found.push(`${rel}:${line}`);
  }
  assert.deepEqual(found, []);
});
test('a label-table constant name is not declared outside module-label.js', () => {
  for (const f of files(path.join(WEB, 'app'))) {
    const rel = path.relative(WEB, f);
    if (rel === 'app/lib/module-label.js') continue;
    assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /\b(?:const|let|var|export const)\s+MODULE_LABELS\b/, rel);
  }
});

test('no label spells an acronym in Title case, and the listed bad labels read right', () => {
  const ACR = ['TLS', 'SQL', 'CSS', 'API', 'CVE', 'XSS', 'SSRF', 'CSRF', 'PII', 'JWT', 'CORS', 'DNS', 'HTTP', 'SEO', 'CI', 'IaC', 'SBOM', 'OWASP', 'MCP', 'AI', 'URL', 'HTML', 'JSON', 'YAML', 'PR', 'WP', 'PHP', 'IDOR', 'EOL', 'ReDoS', 'OpenAPI', 'tRPC', 'XML-RPC', 'C#', 'TypeScript'];
  const wrong = new Map(ACR.map((a) => [a.toLowerCase(), a]));
  for (const id of IDS) {
    for (const word of moduleLabel(id).split(/[\s/+-]+/).filter(Boolean)) {
      const right = wrong.get(word.toLowerCase());
      if (right && word !== right && word !== word.toLowerCase()) assert.fail(`${id}: "${word}" in "${moduleLabel(id)}" should read "${right}"`);
    }
  }
  const expect = { csharp: 'C#', typescriptStrictness: 'TypeScript Strictness', nPlusOne: 'N+1 Queries', openapiDrift: 'OpenAPI Drift', redos: 'ReDoS', logPii: 'Log PII', liveIdor: 'Live IDOR', trpcContract: 'tRPC Contract', wpXmlrpcExposed: 'WP XML-RPC Exposed', wpPhpVersionEol: 'WP PHP Version EOL' };
  for (const [id, label] of Object.entries(expect)) assert.equal(moduleLabel(id), label, id);
  // The override table holds only the four status wordings and these ten casing corrections; any other entry is a wording change (the owner's call).
  assert.deepEqual(Object.keys(CUSTOMER_LABELS).sort(), ['syntax', 'lint', 'aiReview', 'performance', ...Object.keys(expect)].sort());
});
test('positive control: the acronym check would catch "Tls" and "Sql"', () => {
  const hit = (label) => label.split(/[\s/+-]+/).some((w) => ({ tls: 'TLS', sql: 'SQL' })[w.toLowerCase()] && w !== w.toUpperCase() && w !== w.toLowerCase());
  assert.equal(hit('Tls Security'), true);
  assert.equal(hit('SQL Migrations'), false);
});
