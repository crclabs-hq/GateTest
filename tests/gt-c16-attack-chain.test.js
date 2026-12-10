'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { buildAttackChains } = require('../src/core/attack-chain');
const { buildRootCause } = require('../src/core/root-cause');
const { ConsoleReporter } = require('../src/reporters/console-reporter');

const chk = (name, file, extra = {}) => ({ name, passed: false, severity: 'error', file, line: 3, message: name, ...extra });
const results = (files) => [
  { module: 'authBypass', checks: [chk(`auth-bypass:${files.route}`, files.route)] },
  { module: 'security', checks: [chk('security:sql-injection', files.sqli)] },
  { module: 'secrets', checks: [chk(`secrets:${files.secret}`, files.secret)] },
];

test('unauth route + SQLi in its handler + secret = one ranked chain', () => {
  const chains = buildAttackChains({ results: results({ route: 'api/users.js', sqli: 'api/users.js', secret: 'api/users.js' }), graph: new Map() });
  assert.strictEqual(chains.length, 1);
  assert.deepStrictEqual(chains[0].steps.map((s) => s.kind), ['entry', 'sink', 'secret']);
});

test('control: same findings in unrelated files produce no chain', () => {
  const chains = buildAttackChains({ results: results({ route: 'api/a.js', sqli: 'lib/b.js', secret: 'config/c.js' }), graph: new Map() });
  assert.deepStrictEqual(chains, []);
});

test('import-graph link: route imports the sink file', () => {
  const graph = new Map([['api/a.js', new Set(['lib/db.js'])]]);
  const chains = buildAttackChains({ results: results({ route: 'api/a.js', sqli: 'lib/db.js', secret: 'config/c.js' }), graph });
  assert.strictEqual(chains.length, 1);
  assert.deepStrictEqual(chains[0].steps.map((s) => s.kind), ['entry', 'sink']);
});

test('real import graph on disk drives reachability (and its control)', () => {
  const dir = makeTempDir('gt-c16-');
  fs.writeFileSync(path.join(dir, 'route.js'), "const db = require('./db');\nmodule.exports = db;\n");
  fs.writeFileSync(path.join(dir, 'db.js'), 'module.exports = {};\n');
  fs.writeFileSync(path.join(dir, 'other.js'), 'module.exports = {};\n');
  assert.strictEqual(buildAttackChains({ results: results({ route: 'route.js', sqli: 'db.js', secret: 'db.js' }), projectRoot: dir }).length, 1);
  assert.strictEqual(buildAttackChains({ results: results({ route: 'route.js', sqli: 'other.js', secret: 'other.js' }), projectRoot: dir }).length, 0);
});

test('passed/suppressed findings never form chains; ranking orders richer chains first', () => {
  const r = results({ route: 'a.js', sqli: 'a.js', secret: 'a.js' });
  r[1].checks[0].passed = true;
  r.push({ module: 'authBypass', checks: [chk('auth-bypass:b.js', 'b.js')] });
  r.push({ module: 'security', checks: [chk('security:sql-injection', 'b.js')] });
  r.push({ module: 'secrets', checks: [chk('secrets:b.js', 'b.js')] });
  r[1].checks[0].passed = false;
  r[2].checks[0].passed = true; // a.js loses its secret
  const chains = buildAttackChains({ results: r, graph: new Map() });
  assert.strictEqual(chains.length, 2);
  assert.ok(chains[0].score > chains[1].score);
  assert.strictEqual(chains[0].id, 'chain:b.js');
});

test('root cause carries chains and the console prints them before blocking findings', () => {
  const rs = results({ route: 'api/u.js', sqli: 'api/u.js', secret: 'api/u.js' });
  const rc = buildRootCause({ results: rs, failedModules: [], diffOnly: false, changedFiles: null, confidenceThreshold: 0, projectRoot: null, suite: 'quick', env: {} });
  assert.strictEqual(rc.attackChains.length, 1);
  const lines = [];
  const orig = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try {
    new ConsoleReporter(new (require('events'))())._whatMatters({ results: rs, gateStatus: 'BLOCKED', rootCause: rc, confidenceThreshold: 0 });
  } finally { console.log = orig; }
  const out = lines.join('\n');
  assert.ok(out.indexOf('Attack chains') !== -1);
  assert.ok(out.indexOf('Attack chains') < out.indexOf("What's blocking you"));
});
