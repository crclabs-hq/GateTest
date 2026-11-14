'use strict';

/**
 * One exit code per run, whatever the output mode. The console path and
 * `--format json` both end in src/core/json-output.js `scanExitCode`; this
 * runs the real CLI both ways, with and without --strict, on four fixtures,
 * and pins each row to the value origin/main gives where main has the row.
 *
 *   clean              syntax only                          main: 0 / strict 0
 *   licensed gap only  syntax + noSlop, no entitlement      main: 0 / strict 0  (listed, changes nothing)
 *   budget cut         --budget 0 (nothing started)         main: 3 / strict 2
 *   could not look     --module noSlop, no entitlement      main: 3 / strict 2
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { makeTempDir, tempDirEnv } = require('./helpers/tmp-dir');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest.js');

function fixture() {
  const root = makeTempDir('gt-exit-parity-');
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"fx","version":"1.0.0"}\n');
  fs.writeFileSync(path.join(root, 'a.js'), "'use strict';\nmodule.exports = { add: (a, b) => a + b };\n");
  fs.writeFileSync(path.join(root, '.gatetest.json'), JSON.stringify({ suites: { cleanonly: ['syntax'], gaponly: ['syntax', 'noSlop'] } }));
  return root;
}

function run(root, args, { json, strict }) {
  const env = { ...process.env, ...tempDirEnv(makeTempDir('gt-exit-parity-tmp-')), GATETEST_NO_TELEMETRY: '1' };
  for (const k of ['CI', 'GITHUB_ACTIONS', 'GATETEST_API_KEY', 'GATETEST_ADMIN', 'GATETEST_BUDGET_S']) delete env[k];
  const argv = [CLI, ...args, '--project', root, ...(json ? ['--format', 'json'] : []), ...(strict ? ['--strict'] : [])];
  const r = spawnSync(process.execPath, argv, { env, encoding: 'utf8', timeout: 120000 });
  let doc = null;
  if (json) { try { doc = JSON.parse(r.stdout); } catch { doc = null; } }
  return { code: r.status, doc, stderr: r.stderr };
}

const ROWS = [
  { name: 'clean', args: ['--suite', 'cleanonly'], plain: 0, strict: 0, status: 'PASSED' },
  { name: 'licensed gap only', args: ['--suite', 'gaponly'], plain: 0, strict: 0, status: 'PASSED' },
  { name: 'budget cut', args: ['--suite', 'cleanonly', '--budget', '0'], plain: 3, strict: 2, status: 'NOT_CHECKED' },
  { name: 'could not look (licensed module asked for by name)', args: ['--module', 'noSlop'], plain: 3, strict: 2, status: 'NOT_CHECKED' },
];

describe('the console path and --format json exit with the same code', () => {
  const root = fixture();
  for (const row of ROWS) {
    for (const strict of [false, true]) {
      it(`${row.name}${strict ? ' --strict' : ''}: console === json === ${strict ? row.strict : row.plain}`, () => {
        const want = strict ? row.strict : row.plain;
        const con = run(root, row.args, { json: false, strict });
        const js = run(root, row.args, { json: true, strict });
        assert.equal(con.code, want, `console exit; stderr: ${con.stderr.slice(-300)}`);
        assert.equal(js.code, want, `json exit; stderr: ${js.stderr.slice(-300)}`);
        assert.ok(js.doc, 'the json document parsed');
        assert.equal(js.doc.exitCode, want, 'the document carries the same code');
        assert.equal(js.doc.gateStatus, row.status);
      });
    }
  }

  it('the licensed gap is listed in the json document and unaffected otherwise', () => {
    const js = run(root, ['--suite', 'gaponly'], { json: true, strict: true });
    assert.equal(js.doc.licensedNotRun.length, 1);
    assert.equal(js.doc.licensedNotRun[0].module, 'noSlop');
    const clean = run(root, ['--suite', 'cleanonly'], { json: true, strict: true });
    assert.deepEqual(clean.doc.licensedNotRun, [], 'control: a suite without the licensed module lists nothing');
  });

  it('a strict usage failure names its real cause, not a budget it never had', () => {
    const noLicence = run(root, ['--module', 'noSlop'], { json: false, strict: true });
    assert.match(noLicence.stderr, /noSlop was asked for but could not run/);
    assert.doesNotMatch(noLicence.stderr, /--budget/);
    const cut = run(root, ['--suite', 'cleanonly', '--budget', '0'], { json: false, strict: true });
    assert.match(cut.stderr, /--budget 0s was exhausted/);
  });
});
