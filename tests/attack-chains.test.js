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

test('GT-C.16: a failing import graph reports NOT CHECKED instead of vanishing silently', () => {
  const igPath = require.resolve('../src/core/import-graph');
  const { buildAttackChains, chainLines } = require('../src/core/attack-chain');
  const chk = (name, file) => ({ name, passed: false, severity: 'error', file, line: 1, message: name });
  const results = [
    { module: 'authBypass', checks: [chk('auth-bypass:a.js', 'a.js')] },
    { module: 'security', checks: [chk('security:sql-injection', 'b.js')] },
  ];
  const real = require.cache[igPath];
  require(igPath);
  const saved = require.cache[igPath].exports;
  require.cache[igPath].exports = { buildImportGraph() { throw new Error('boom'); } };
  try {
    const chains = buildAttackChains({ results, projectRoot: '/x' });
    assert.strictEqual(chains.length, 0);
    assert.match(chains.notChecked, /import graph unavailable \(boom\)/);
    assert.ok(chainLines({ attackChains: chains }).join('\n').includes('NOT CHECKED'));
  } finally {
    require.cache[igPath].exports = saved;
    if (!real) delete require.cache[igPath];
  }
  // control: working injected graph leaves notChecked unset
  const ok = buildAttackChains({ results, graph: new Map([['a.js', new Set(['b.js'])]]) });
  assert.strictEqual(ok.length, 1);
  assert.strictEqual(ok.notChecked, undefined);
});
