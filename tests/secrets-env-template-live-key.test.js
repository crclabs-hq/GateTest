/**
 * A dotenv template stays exempt for placeholders, but a live-format
 * credential in one still blocks (src/modules/secrets-env-template.js).
 * Values are assembled at runtime so push protection does not read this
 * file as a leak.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');

const SecretsModule = require('../src/modules/secrets');

const STRIPE = ['sk', 'live', 'Zq8xK2mP9vL4nR7tW3yB6cD1'].join('_');
const GH = ['ghp', 'q7Hk2Zp9Lm4Xr8Tv3Bn6Wc1Dy5Fs0Ja2Gh4K'].join('_');
const AKIA_REAL = 'AKIA' + 'Q7HK2ZP9LM4XR8TV';
const AWS_SECRET = 'k3Jf8Qm2Zx7Lp9Rt4Vb6Ny1Wc5Dh0Sa8Ge2Uo4I';

async function scanTemplate(name, body) {
  const dir = makeTempDir('gt-envtpl-');
  try {
    fs.writeFileSync(path.join(dir, name), body);
    const checks = [];
    const result = { checks, addCheck(n, p, d = {}) { checks.push({ name: n, passed: p, ...d }); } };
    await new SecretsModule().run(result, { projectRoot: dir });
    return checks.filter((c) => !c.passed && c.name === `secrets:${name}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('secrets: live-format credential in a dotenv template', () => {
  for (const name of ['.env.example', '.env.sample']) {
    it(`FIRES on a real-shaped sk_live in ${name}`, async () => {
      const hits = await scanTemplate(name, `STRIPE_SECRET_KEY=${STRIPE}\n`);
      assert.strictEqual(hits.length, 1);
      assert.strictEqual(hits[0].severity, 'error');
      assert.strictEqual(hits[0].liveFormatCredential, true);
      assert.ok(!JSON.stringify(hits[0]).includes(STRIPE), 'the value is never echoed');
    });
  }

  it('FIRES on a full AKIA key pair and on ghp_ plus 36', async () => {
    const hits = await scanTemplate('.env.example', `AWS_ACCESS_KEY_ID=${AKIA_REAL}\nAWS_SECRET_ACCESS_KEY=${AWS_SECRET}\nGITHUB_TOKEN=${GH}\n`);
    assert.strictEqual(hits.length, 1);
    const types = hits[0].details.map((d) => d.type);
    assert.ok(types.includes('AWS Access Key ID'), types.join());
    assert.ok(types.some((t) => /GitHub/.test(t)), types.join());
  });

  it('QUIET on placeholders, the AWS docs example and a test key', async () => {
    const body = [
      'STRIPE_KEY=sk_live_xxx', 'STRIPE_KEY2=sk_live_your_key_here', 'STRIPE_KEY3=<YOUR_KEY>',
      'SECRET=changeme', 'AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE',
      'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      `STRIPE_TEST=${['sk', 'test', 'Zq8xK2mP9vL4nR7tW3yB6cD1'].join('_')}`,
      `# commented: ${STRIPE}`,
      `STRIPE_SYNTH=${['sk', 'live', 'A'.repeat(28)].join('_')}`,
      'GITHUB_TOKEN=ghp_' + '1234567890abcdefghijklmnopqrstuvwxyz',
    ].join('\n');
    assert.deepStrictEqual(await scanTemplate('.env.example', body), []);
  });

  it('QUIET for a non-template dotenv-like name and for a template under tests/', async () => {
    assert.deepStrictEqual(await scanTemplate('.envrc.example', `K=${STRIPE}\n`), []);
    const dir = makeTempDir('gt-envtpl-');
    try {
      fs.mkdirSync(path.join(dir, 'tests'));
      fs.writeFileSync(path.join(dir, 'tests', '.env.example'), `K=${STRIPE}\n`);
      const checks = [];
      await new SecretsModule().run({ checks, addCheck(n, p, d = {}) { checks.push({ name: n, passed: p, ...d }); } }, { projectRoot: dir });
      assert.deepStrictEqual(checks.filter((c) => !c.passed && /env\.example/.test(c.name)), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
