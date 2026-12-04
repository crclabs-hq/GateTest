'use strict';

// GT-F.306 / KI 249 control-pair verification:
//   1. module-id-printing checks both camelCase and kebab-case module ids (positive + negative controls).
//   2. Stale `noSlop:banned-line@website/app/find/cwe-catalog.ts` entry is removed from `.gatetestignore`
//      and live `noSlop` produces zero `banned-line` violations on `website/app/find/cwe-catalog.ts`
//      while still flagging a genuine banned line (control pair).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { proseIds, toKebab, CAMEL_IDS, KEBAB_IDS } = require('./helpers/module-id-printing');
const { scanFiles } = require('./helpers/no-slop-scan');

const REPO = path.resolve(__dirname, '..');
const IGNORE_PATH = path.join(REPO, '.gatetestignore');
const CWE_CATALOG_REL = 'website/app/find/cwe-catalog.ts';

test('GT-F.306: registry derives both camelCase and kebab-case ids for multi-word modules', () => {
  for (const [camel, kebab] of [['errorSwallow', 'error-swallow'], ['authBypass', 'auth-bypass'], ['noSlop', 'no-slop']]) {
    assert.ok(CAMEL_IDS.includes(camel), `expected camelCase id ${camel}`);
    assert.ok(KEBAB_IDS.includes(kebab), `expected kebab-case id ${kebab}`);
    assert.equal(toKebab(camel), kebab);
  }
});

test('GT-F.306 control pair: camelCase and kebab-case module ids both fail in prose/JSX while customer labels stay quiet', () => {
  const positiveCases = [
    ['camelCase errorSwallow in prose', 'export const m = "The errorSwallow check found an empty catch.";', 'x.ts'],
    ['kebab-case error-swallow in prose', 'export const m = "The error-swallow check found an empty catch.";', 'x.ts'],
    ['camelCase authBypass in JSX text', 'export const A = () => <span>authBypass</span>;', 'x.tsx'],
    ['kebab-case auth-bypass in JSX text', 'export const A = () => <span>auth-bypass</span>;', 'x.tsx'],
    ['camelCase noSlop in aria-label', 'export const A = () => <button aria-label="Run noSlop">Go</button>;', 'x.tsx'],
    ['kebab-case no-slop in aria-label', 'export const A = () => <button aria-label="Run no-slop">Go</button>;', 'x.tsx'],
    ['kebab-case rule-prefixed message', 'export const m = "Blocked by error-swallow: empty catch block.";', 'x.ts'],
  ];
  for (const [label, src, file] of positiveCases) {
    assert.equal(proseIds(src, file).length, 1, `POSITIVE failed to catch: ${label}`);
  }

  const negativeCases = [
    ['customer labels in prose', 'export const m = "Error Swallow, Auth Bypass, and No Slop ran cleanly.";', 'x.ts'],
    ['route links', 'export const A = () => <a href="/modules/error-swallow">Error Swallow</a>;', 'x.tsx'],
    ['CLI --module kebab flag', 'export const m = "Run gatetest --module error-swallow to scan locally.";', 'x.ts'],
    ['CLI --suite kebab flag', 'export const m = "Run gatetest --suite no-slop --diff in CI.";', 'x.ts'],
    ['CSS class name', 'export const A = () => <div className="auth-bypass-badge no-slop">Clean</div>;', 'x.tsx'],
  ];
  for (const [label, src, file] of negativeCases) {
    assert.equal(proseIds(src, file).length, 0, `NEGATIVE false-positived on: ${label}`);
  }
});

test('GT-F.306: .gatetestignore removes stale cwe-catalog entry while keeping glossary-catalog', () => {
  const ignoreLines = fs.readFileSync(IGNORE_PATH, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));

  assert.equal(
    ignoreLines.some((l) => l.includes(CWE_CATALOG_REL)),
    false,
    '.gatetestignore must not contain a stale entry for website/app/find/cwe-catalog.ts',
  );
  assert.equal(
    ignoreLines.includes('noSlop:banned-line@website/app/glossary/glossary-catalog.ts'),
    true,
    '.gatetestignore should retain the still-needed glossary-catalog.ts entry',
  );
});

test('GT-F.306 control pair: live noSlop passes website/app/find/cwe-catalog.ts with zero findings and still catches real banned lines', async () => {
  const cweSource = fs.readFileSync(path.join(REPO, CWE_CATALOG_REL), 'utf8');
  const markerWord = 'TO' + 'DO';
  const plantedRel = 'src/gt-f306-positive-control.js';
  const plantedSource = `// ${markerWord}: wire up real handler\nmodule.exports = () => 1;\n`;

  const byFile = await scanFiles([
    [CWE_CATALOG_REL, cweSource],
    [plantedRel, plantedSource],
  ]);

  assert.deepEqual(
    byFile.get(CWE_CATALOG_REL),
    [],
    'website/app/find/cwe-catalog.ts must produce 0 noSlop:banned-line findings without an ignore entry',
  );
  assert.ok(
    byFile.get(plantedRel).length >= 1,
    'positive control: a real banned line must still trigger noSlop:banned-line',
  );
});
