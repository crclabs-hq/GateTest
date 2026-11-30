// envIntegrity: "inspected, found nothing in this change" and "inspected nothing" are different answers
// (audit 2026-11-30 A5: 308 of 2920 diff scans filed it "produced no checks").

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { GateTestConfig } = require('../src/core/config');
const { GateTestRunner } = require('../src/core/runner');
const EnvIntegrityModule = require('../src/modules/env-integrity');

async function runEnv(files, options) {
  const dir = makeTempDir('gt-env-int-');
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  const runner = new GateTestRunner(new GateTestConfig(dir), options);
  let summary;
  runner.on('suite:end', (s) => { summary = s; });
  runner.register('envIntegrity', new EnvIntegrityModule());
  await runner.run(['envIntegrity']);
  return summary.results[0];
}

const DUP = 'A=1\nB=2\nA=3\n';

describe('envIntegrity records what it did', () => {
  it('a diff scan whose changed files miss the env file keeps an inspected record (was: zero checks)', async () => {
    const r = await runEnv({ '.env.example': DUP, 'src/a.js': 'x\n' }, { diffOnly: true, changedFiles: ['src/a.js'] });
    assert.notEqual(r.status, 'skipped');
    assert.ok(r.checks.length >= 1, 'a module that inspected files records a check');
    assert.ok(r.checks.some((c) => c.name === 'env-integrity-inspected' && /1 env file\(s\) inspected/.test(c.message)));
    assert.equal(r.checks.filter((c) => c.passed === false).length, 0, 'the finding in the untouched file is scoped out');
  });
  it('control: the same env file in the changed set still reports its finding', async () => {
    const r = await runEnv({ '.env.example': DUP }, { diffOnly: true, changedFiles: ['.env.example'] });
    assert.ok(r.checks.some((c) => c.passed === false));
  });
  it('a repo with no env file says NOT CHECKED (not applicable) with its reason', async () => {
    const r = await runEnv({ 'src/a.js': 'x\n' });
    assert.equal(r.status, 'skipped');
    assert.equal(r.skipKind, 'not_applicable');
    assert.match(String(r.error), /no \.env files in this repository/);
  });
  it('control: a clean env file passes and says how many it inspected', async () => {
    const r = await runEnv({ '.env.example': 'A=1\nB=2\n' });
    assert.equal(r.status, 'passed');
    assert.ok(r.checks.some((c) => c.name === 'env-integrity-inspected'));
  });
});
