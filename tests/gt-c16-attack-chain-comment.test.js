'use strict';
// GT-C.16: the PR comment renders the ranked attack chain built from real correlated findings.
const test = require('node:test');
const assert = require('node:assert');
const { buildAttackChains } = require('../src/core/attack-chain');
const { buildRootCause } = require('../src/core/root-cause');
const { attackChainCommentLines } = require('../lib/public-pr-comment');

const chk = (name, file) => ({ name, passed: false, severity: 'error', file, line: 3, message: name });
const results = (route, sqli, secret) => [
  { module: 'authBypass', checks: [chk(`auth-bypass:${route}`, route)] },
  { module: 'security', checks: [chk('security:sql-injection', sqli)] },
  { module: 'secrets', checks: [chk(`secrets:${secret}`, secret)] },
];
const rootCause = (rs) => buildRootCause({ results: rs, failedModules: [], diffOnly: false, changedFiles: null, confidenceThreshold: 0, projectRoot: null, suite: 'quick', env: {} });

test('real chain from correlated findings is rendered once, ahead of nothing else, with its steps', () => {
  const rs = results('api/u.js', 'api/u.js', 'api/u.js');
  assert.strictEqual(buildAttackChains({ results: rs, graph: new Map() }).length, 1);
  const lines = attackChainCommentLines(rootCause(rs));
  const text = lines.join('\n');
  assert.ok(lines.includes('**Attack chains** (ranked first)'));
  assert.strictEqual(lines.filter((l) => l.startsWith('- ')).length, 1);
  for (const kind of ['entry', 'sink', 'secret']) assert.match(text, new RegExp(`  - ${kind}: \`api/u\\.js:3\``));
  assert.ok(text.indexOf('entry:') < text.indexOf('sink:') && text.indexOf('sink:') < text.indexOf('secret:'));
});

test('control: findings in unrelated files render nothing', () => {
  const rc = rootCause(results('api/a.js', 'lib/b.js', 'config/c.js'));
  assert.deepStrictEqual(rc.attackChains || [], []);
  assert.deepStrictEqual(attackChainCommentLines(rc), []);
  assert.deepStrictEqual(attackChainCommentLines(null), []);
});
