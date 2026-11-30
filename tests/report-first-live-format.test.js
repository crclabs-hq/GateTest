'use strict';

// Report-first safety invariant 1: a live-format credential blocks whatever the rule's standing.
// The stamp comes from the secrets module's own matched evidence (vendor-shaped, not a published
// example, not synthetic, outside a test tree), never from a rule name. Control pair: the live key
// fires; the test-format key and the vendor docs example stay quiet.

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const standing = require(path.join(ROOT, 'src', 'core', 'rule-standing.js'));
const { TestResult } = require(path.join(ROOT, 'src', 'core', 'runner.js'));
const { GateTest } = require(path.join(ROOT, 'src', 'index.js'));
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

  // A tracked root dotenv is skipped by the content walk; its own verdict reads the values.
  async function scanTrackedEnv(name, body) {
    const dir = makeTempDir('gt-livefmt-env-');
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x","version":"1.0.0"}');
    fs.writeFileSync(path.join(dir, name), body);
    const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
    git('init', '-q');
    git('add', '-f', '.');
    const r = new TestResult('secrets', { blockThreshold: 0.7, standingMode: 'report-first' });
    await new SecretsModule().run(r, { projectRoot: dir });
    return r;
  }

  for (const name of ['.env', '.env.production']) {
    it(`FIRE: a tracked ${name} holding a live-format key blocks under report-first`, async () => {
      const r = await scanTrackedEnv(name, `STRIPE_KEY=${STRIPE_LIVE}\nAWS_ID=${AWS_LIVE}\n`);
      const c = r.checks.find((x) => x.name === `secrets:tracked-${name}`);
      assert.equal(c.liveFormatCredential, true);
      assert.ok(r.blockingErrorChecks.some((x) => x.name === `secrets:tracked-${name}`));
    });
  }

  it('QUIET: a tracked .env with only a test key and the docs example is not stamped and does not block', async () => {
    const r = await scanTrackedEnv('.env', `STRIPE_KEY=${STRIPE_TEST}\nAWS_ID=${AWS_DOCS}\n`);
    assert.equal(r.checks.some((x) => x.liveFormatCredential === true), false);
    assert.equal(r.blockingErrorChecks.some((x) => x.name === 'secrets:tracked-.env'), false);
  });

  // A suite that holds `security` and `secrets` reports a credential-named line once, as `security:secret`
  // (secrets.js `_linesSecurityReports`). The stamp must be on the finding that is reported.
  async function scanSuite(files) {
    const dir = makeTempDir('gt-livefmt-suite-');
    for (const [rel, body] of Object.entries({ 'package.json': '{"name":"x","version":"1.0.0"}', '.gitignore': '.env\n*.pem\n*.key\n', ...files })) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), body);
    }
    const saved = process.env.GATETEST_STANDING_MODE;
    const prev = process.exitCode;
    delete process.env.GATETEST_STANDING_MODE;
    try {
      const gt = new GateTest(dir, { hosted: true, trust: 'untrusted', silent: true }).init();
      const r = await gt.runModules(['secrets', 'security'], { suite: 'standard', deferred: [] });
      return { status: r.gateStatus, checks: r.results.flatMap((m) => m.checks || []) };
    } finally {
      process.exitCode = prev; // a BLOCKED in-process scan sets it; the assertions below are the verdict
      if (saved === undefined) delete process.env.GATETEST_STANDING_MODE; else process.env.GATETEST_STANDING_MODE = saved;
    }
  }

  it('FIRE: a live-format key in a credential-named slot blocks when security owns the line', async () => {
    const { status, checks } = await scanSuite({ 'src/a.js': `const stripeKey = '${STRIPE_LIVE}';\nmodule.exports = { stripeKey };\n` });
    const c = checks.find((x) => x.name === 'security:secret:src/a.js:1');
    assert.equal(c.liveFormatCredential, true);
    assert.equal(c.severity, 'error');
    assert.equal(status, 'BLOCKED');
  });

  it('QUIET: a test-format key, a plain password, or the same live key in a test tree does not block', async () => {
    const { status, checks } = await scanSuite({
      'src/a.js': `const stripeKey = '${STRIPE_TEST}';\nconst password = 'hunter2hunter2xyz';\nmodule.exports = { stripeKey, password };\n`,
      'tests/a.test.js': `const stripeKey = '${STRIPE_LIVE}';\nmodule.exports = { stripeKey };\n`,
    });
    assert.equal(checks.some((x) => x.name.startsWith('security:secret:src/a.js')), true, 'control: security does report the line');
    assert.equal(checks.some((x) => x.liveFormatCredential === true), false);
    assert.notEqual(status, 'BLOCKED');
  });
});
