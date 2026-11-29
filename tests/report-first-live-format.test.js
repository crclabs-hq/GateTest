'use strict';

// Report-first safety invariant 1: a live-format credential blocks whatever the rule's standing.
// The stamp comes from the secrets module's own matched evidence (vendor-shaped, not a published
// example, not synthetic, outside a test tree), never from a rule name. Control pair: the live key
// fires; the test-format key and the vendor docs example stay quiet.

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const standing = require(path.join(ROOT, 'src', 'core', 'rule-standing.js'));
const { TestResult } = require(path.join(ROOT, 'src', 'core', 'runner.js'));
const SecretsModule = require(path.join(ROOT, 'src', 'modules', 'secrets.js'));

afterEach(() => standing._resetCache());

// Built from parts so no scanner reads this file as a leaked key.
const STRIPE_LIVE = ['sk', 'live', '4eC39HqLyjWDarjtT1zdp7dhQ2mZ'].join('_');
const STRIPE_TEST = ['sk', 'test', '4eC39HqLyjWDarjtT1zdp7dhQ2mZ'].join('_');
const AWS_LIVE = 'AKIA' + 'QZ7MX4PL9TR2WK8N';
const GH_LIVE = 'ghp_' + 'aB3dE5fG7hJ9kL2mN4pQ6rS8tU0vW2xY4zA6';
const AWS_DOCS = 'AKIAIOSFODNN7' + 'EXAMPLE';

async function scan(body, mode = 'report-first') {
  const dir = makeTempDir('gt-livefmt-');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x","version":"1.0.0"}');
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), body);
  const r = new TestResult('secrets', { blockThreshold: 0.7, standingMode: mode });
  await new SecretsModule().run(r, { projectRoot: dir });
  return r;
}

describe('report-first: live-format credentials block (invariant 1)', () => {
  for (const [name, key] of [['Stripe', STRIPE_LIVE], ['AWS', AWS_LIVE], ['GitHub', GH_LIVE]]) {
    it(`FIRE: a live-format ${name} key blocks under report-first, stamped from its evidence`, async () => {
      const r = await scan(`const k = "${key}";\n`);
      const c = r.checks.find((x) => x.name.startsWith('secrets:src/'));
      assert.equal(c.liveFormatCredential, true);
      assert.equal(r.blockingErrorChecks.length, 1);
    });
  }

  it('FIRE: still blocks in strict', async () => {
    assert.equal((await scan(`const k = "${STRIPE_LIVE}";\n`, 'strict')).blockingErrorChecks.length, 1);
  });

  it('QUIET: a test-format key and the vendor docs example carry no stamp and do not block', async () => {
    const r = await scan(`const t = "${STRIPE_TEST}";\nconst e = "${AWS_DOCS}";\n`);
    assert.equal(r.checks.some((x) => x.liveFormatCredential === true), false);
    assert.equal(r.blockingErrorChecks.length, 0);
  });

  it('QUIET: an identifier-keyed password is not a live-format credential', async () => {
    const r = await scan('const password = "hunter2hunter2xyz";\n');
    assert.equal(r.checks.some((x) => x.liveFormatCredential === true), false);
    assert.equal(r.blockingErrorChecks.length, 0);
  });
});
