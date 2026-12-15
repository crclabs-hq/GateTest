'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { resolvePrBase } = require('../src/core/pr-base');

function repo() {
  const d = makeTempDir('prbase-');
  const g = (...a) => execFileSync('git', a, { cwd: d, stdio: 'ignore' });
  g('init', '-q', '-b', 'main');
  g('-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'one');
  g('branch', 'origin-main');
  g('-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'two');
  return d;
}

test('unsafe base ref is refused: no scope, no git call, nothing written', () => {
  const d = repo();
  const out = path.join(d, 'pwned');
  const env = { GATETEST_PR_BASE: `--output=${out}` };
  assert.strictEqual(resolvePrBase({ projectRoot: d, env }), null);
  const env2 = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_BASE_REF: `--output=${out}` };
  assert.strictEqual(resolvePrBase({ projectRoot: d, env: env2 }), null);
  assert.strictEqual(fs.existsSync(out), false);
});

test('control: a normal ref still resolves', () => {
  const d = repo();
  const r = resolvePrBase({ projectRoot: d, env: { GATETEST_PR_BASE: 'origin-main' } });
  assert.deepStrictEqual(r, { ref: 'origin-main', source: 'GATETEST_PR_BASE' });
});
