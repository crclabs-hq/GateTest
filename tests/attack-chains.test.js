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
