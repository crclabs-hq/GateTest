'use strict';
// GT-F.263: a scan killed by SIGTERM / SIGINT used to vanish (no report, a
// half-run that read like nothing happened). A kill is now a cut: the report
// is written with the completed modules as they are, the module in flight is
// NOT CHECKED (interrupted), unreached modules are NOT CHECKED, and the exit
// is 128 + the signal, never 0.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest.js');
const MODULE = (body) => `'use strict';
const BaseModule = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'modules', 'base-module.js'))});
module.exports = class extends BaseModule {
  constructor() { super('x', 'fixture'); }
  async run(result) { ${body} }
};
`;

function fixture(slowBody) {
  const root = makeTempDir('gt-sigterm-');
  fs.mkdirSync(path.join(root, '.gatetest', 'modules'), { recursive: true });
  fs.writeFileSync(path.join(root, 'index.js'), 'module.exports = 1;\n');
  const put = (n, body) => fs.writeFileSync(path.join(root, '.gatetest', 'modules', `${n}.js`), MODULE(body));
  put('firstDone', "result.addCheck('first-ran', true);");
  put('slowOne', slowBody);
  put('neverReached', "result.addCheck('never', true);");
  return root;
}

function runUntilStarted(root, signal, extra = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, '--project', root, '--module', 'firstDone,slowOne,neverReached', '--format', 'json', '--no-artifacts', ...extra],
      { env: { ...process.env, GATETEST_NO_TELEMETRY: '1' } });
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`timed out\n${err}`)); }, 40000);
    const started = path.join(root, 'started');
    const poll = setInterval(() => { if (fs.existsSync(started)) { clearInterval(poll); child.kill(signal); } }, 50);
    child.on('close', (code) => { clearTimeout(timer); clearInterval(poll); resolve({ code, out, err }); });
  });
}

const SLOW = (root) => `require('fs').writeFileSync(${JSON.stringify(path.join(root, 'started'))}, '1'); await new Promise((r) => setTimeout(r, 30000));`;

describe('a killed scan still reports', () => {
  for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130]]) {
    test(`${signal}: JSON written, in-flight module interrupted, rest not checked, exit ${code}`, async () => {
      const dir = fixture('');
      fs.writeFileSync(path.join(dir, '.gatetest', 'modules', 'slowOne.js'), MODULE(SLOW(dir)));
      const { code: exit, out, err } = await runUntilStarted(dir, signal);
      assert.equal(exit, code, err);
      const doc = JSON.parse(out);
      assert.notEqual(doc.gateStatus, 'PASSED');
      const ran = doc.modules.list.map((m) => m.module);
      assert.ok(ran.includes('firstDone'), `completed module reported as is: ${JSON.stringify(ran)}`);
      const deferred = JSON.stringify(doc.deferred);
      assert.match(deferred, /slowOne/);
      assert.match(deferred, /interrupted by .* while running/);
      assert.match(deferred, /neverReached/);
      assert.match(deferred, /interrupted by .* before it started/);
    });
  }

  test('CONTROL: the same fixture left alone completes, nothing interrupted, exit 0', () => {
    const dir = fixture("result.addCheck('slow-ran', true);");
    const r = spawnSync(process.execPath, [CLI, '--project', dir, '--module', 'firstDone,slowOne,neverReached', '--format', 'json', '--no-artifacts'],
      { encoding: 'utf8', timeout: 60000, env: { ...process.env, GATETEST_NO_TELEMETRY: '1' } });
    assert.equal(r.status, 0, r.stderr);
    const doc = JSON.parse(r.stdout);
    assert.doesNotMatch(r.stdout, /interrupted/);
    assert.equal(doc.gateStatus, 'PASSED');
  });
});
