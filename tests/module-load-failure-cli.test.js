'use strict';
/**
 * GT-F.152: `--module <name>` for a module that is registered but throws on
 * load says it failed to load (NOT CHECKED, with the error); a misspelled
 * name keeps the unknown-module usage error.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest.js');

function project() {
  const dir = makeTempDir('gt-loadfail-');
  fs.mkdirSync(path.join(dir, '.gatetest', 'modules'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.gatetest', 'modules', 'boom.js'), "throw new TypeError('planted load error');\n");
  fs.writeFileSync(path.join(dir, 'package.json'), '{}\n');
  return dir;
}

function run(dir, name) {
  const r = spawnSync(process.execPath, [CLI, '--module', name, '--project', dir], {
    encoding: 'utf8', timeout: 50000, env: { ...process.env, GATETEST_NO_TELEMETRY: '1' },
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

test('a registered module that throws on load is reported as failed to load, NOT CHECKED, with the error', () => {
  const r = run(project(), 'boom');
  assert.notStrictEqual(r.status, 0);
  assert.match(r.out, /failed to load/);
  assert.match(r.out, /NOT CHECKED/);
  assert.match(r.out, /TypeError: planted load error/);
  assert.doesNotMatch(r.out, /Unknown module/);
});

test('control: a misspelled name still gives the unknown-module usage error', () => {
  const r = run(project(), 'booom');
  assert.strictEqual(r.status, 2);
  assert.match(r.out, /Unknown module "booom"/);
  assert.doesNotMatch(r.out, /failed to load/);
});
