'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { buildAttackChains } = require('../src/core/attack-chain');
const { attackChainCommentLines } = require('../lib/public-pr-comment');

const chk = (name, file) => ({ name, passed: false, severity: 'error', file, line: 3, message: name });
const results = (route, sqli) => [
  { module: 'authBypass', checks: [chk(`auth-bypass:${route}`, route)] },
  { module: 'security', checks: [chk('security:sql-injection', sqli)] },
];

test('PR comment lists a chain first, with its steps', () => {
  const attackChains = buildAttackChains({ results: results('api/u.js', 'api/u.js'), graph: new Map() });
  const lines = attackChainCommentLines({ attackChains });
  assert.ok(lines.includes('**Attack chains** (ranked first)'));
  assert.ok(lines.some((l) => l.includes('entry: `api/u.js:3`')));
  assert.ok(lines.some((l) => l.includes('sink: `api/u.js:3`')));
});

test('control: unrelated findings give no chain and no comment lines', () => {
  const attackChains = buildAttackChains({ results: results('api/a.js', 'lib/b.js'), graph: new Map() });
  assert.deepStrictEqual(attackChainCommentLines({ attackChains }), []);
  assert.deepStrictEqual(attackChainCommentLines(null), []);
});

const { buildSummaryBody } = require('../scripts/post-scan-summary-comment');

const report = (rootCause) => ({
  gatetest: { gateStatus: 'BLOCKED' },
  summary: { modules: { total: 2, passed: 0 }, checks: { errors: 2, warnings: 0, blockingErrors: 2 }, rootCause },
  findings: [{ module: 'security', name: 'security:sql-injection', severity: 'error', confidence: 'high', file: 'api/u.js', line: 3, message: 'sqli-finding-marker', blocking: true }],
});
const render = (rc) => buildSummaryBody(report(rc), { env: {}, owner: 'o', repo: 'r' });

test('full PR comment: chains render before the finding list', () => {
  const attackChains = buildAttackChains({ results: results('api/u.js', 'api/u.js'), graph: new Map() });
  const body = render({ attackChains });
  const at = body.indexOf('**Attack chains** (ranked first)');
  assert.ok(at >= 0, 'chain block present');
  assert.ok(at < body.indexOf('sqli-finding-marker'), 'chain precedes findings');
});

test('control: full PR comment without a chain has no chain block', () => {
  assert.ok(!render({ attackChains: [] }).includes('Attack chains'));
});
