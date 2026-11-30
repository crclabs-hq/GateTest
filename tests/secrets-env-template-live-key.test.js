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
const crypto = require('crypto');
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

  it('FIRES on a commented live key (published is live, comment or not)', async () => {
    for (const body of [`# STRIPE_KEY=${STRIPE}\n`, `#STRIPE_KEY=${STRIPE}\n`, `  ; STRIPE_KEY=${STRIPE}\n`]) {
      assert.strictEqual((await scanTemplate('.env.example', body)).length, 1, body.slice(0, 4));
    }
  });

  const HEAD = ['-----BEGIN', 'RSA', 'PRIVATE KEY-----'].join(' ');
  const TAIL = HEAD.replace('BEGIN', 'END');
  const PEM = [1, 2, 3].map((n) => crypto.createHash('sha384').update(`pem${n}`).digest('base64'));
  it('FIRES on a multi-line PEM: plain, quoted, commented, with headers before the body, in short lines, on one line', async () => {
    const short = PEM.join('').match(/.{1,32}/g);
    for (const [name, body] of Object.entries({
      plain: [`PRIVATE_KEY=${HEAD}`, ...PEM, TAIL].join('\n'),
      quoted: [`PRIVATE_KEY="${HEAD}`, ...PEM, `${TAIL}"`].join('\n'),
      commented: ['# PRIVATE_KEY=', HEAD, ...PEM, TAIL].join('\n# '),
      headers: [`PRIVATE_KEY="${HEAD}`, 'Proc-Type: 4,ENCRYPTED', '', ...PEM, `${TAIL}"`].join('\n'),
      short: [`PRIVATE_KEY="${HEAD}`, ...short, `${TAIL}"`].join('\n'),
      oneLine: `PRIVATE_KEY="${[HEAD, ...PEM, TAIL].join('\\n')}"`,
    })) assert.strictEqual((await scanTemplate('.env.example', `${body}\n`)).length, 1, name);
  });
  it('QUIET on a PEM scaffold with no key material', async () => {
    for (const body of [`K="${HEAD}\nyour key here\n${TAIL}"`, `K="${HEAD}\\nMIIE...\\n${TAIL}"`, `K="${HEAD}"`, `K="${HEAD}\n${'A'.repeat(64)}\n${TAIL}"`]) {
      assert.deepStrictEqual(await scanTemplate('.env.example', `${body}\n`), [], body.length);
    }
  });

  it('FIRES on a live key after a synthetic one, or beside a published example, on the same line', async () => {
    const synthetic = ['sk', 'live', 'A'.repeat(28)].join('_');
    const example = 'AKIAIOSFODNN7' + 'EXAMPLE';
    for (const body of [`A=${synthetic} B=${STRIPE}`, `A=${example} B=${AKIA_REAL}`, `A=${example} B=${STRIPE}`, `A=${STRIPE} # not ${example}`]) {
      assert.strictEqual((await scanTemplate('.env.example', `${body}\n`)).length, 1);
    }
  });

  it('an unreadable template is NOT CHECKED with its path and reason, never a silent clean', async () => {
    const dir = makeTempDir('gt-envtpl-unread-');
    const file = path.join(dir, '.env.example');
    fs.writeFileSync(file, `K=${STRIPE}\n`);
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x","version":"1.0.0"}');
    const real = fs.readFileSync;
    fs.readFileSync = (p, ...rest) => {
      if (String(p).endsWith('.env.example')) throw Object.assign(new Error('EACCES: denied'), { code: 'EACCES' });
      return real.call(fs, p, ...rest);
    };
    const prev = process.exitCode;
    try {
      const { GateTest } = require('../src/index');
      const summary = await new GateTest(dir, { silent: true }).init().runModules(['secrets'], { suite: 'quick', deferred: [] });
      const said = summary.results.flatMap((r) => r.checks).find((c) => c.name === 'secrets:env-template-not-checked:.env.example');
      assert.ok(said && said.notChecked === true, 'the skip is a not-checked record');
      assert.match(said.message, /^\.env\.example was NOT CHECKED .*EACCES/);
      assert.ok((summary.skippedNotChecked || []).some((r) => /\.env\.example was NOT CHECKED/.test(r.reason)), 'and the summary lists it');
    } finally {
      fs.readFileSync = real;
      process.exitCode = prev;
    }
  });

  it('QUIET on placeholders, the AWS docs example and a test key', async () => {
    const body = [
      'STRIPE_KEY=sk_live_xxx', 'STRIPE_KEY2=sk_live_your_key_here', 'STRIPE_KEY3=<YOUR_KEY>',
      'SECRET=changeme', 'AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE',
      'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      `STRIPE_TEST=${['sk', 'test', 'Zq8xK2mP9vL4nR7tW3yB6cD1'].join('_')}`,
      '# commented placeholder: sk_live_your_key_here',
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
