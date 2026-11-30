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

// --- The judge is linear ---
{
  // The judge is handed at most a bounded slice a match: the characters it handles double when the line doubles.
  // `work` counts every character handed to a helper, so the number is the same on every machine.

  const assert = require('node:assert/strict');
  const path = require('node:path');

  const JUDGE = path.join(__dirname, '..', 'src', 'core', 'live-format-line.js');
  const { anyLineLive, work } = require(JUDGE);
  const { buildSecretPatterns, VENDOR_SHAPED_TYPES } = require('../src/modules/secrets');
  const { CREDENTIAL_PATTERNS, EXTRA_PROVIDER_FORMATS } = require('../src/core/credential-formats');
  const { VENDOR_SECRET_PATTERNS } = require('../src/core/ast-dockerfile');

  const A = (n) => 'A'.repeat(n);
  const DB = `postgres${'://'}`;
  const HEAD = ['-----BEGIN', 'RSA', 'PRIVATE KEY-----'].join(' ');
  const END = ['-----END', 'RSA', 'PRIVATE KEY-----'].join(' ');
  // One synthetic value (so no match ends the line early) that each pattern of each list matches.
  const UNITS = {
    db: `${DB}a:b@localhost:5432/d`, 'db real password': `${DB}a:Hx7qPw2mZk9t@localhost:5432/d`, 'db joined': `"${DB}a:b@"+"localhost:5432/d"`,
    'db comma run': `${DB}a:b@localhost/d,${DB}a:b@localhost/d`, pem: HEAD, 'pem pair': `${HEAD}AAAABBBB${END}`,
    ghp: `gh${'p_'}${A(36)}`, gho: `gh${'o_'}${A(36)}`, ghs: `gh${'s_'}${A(36)}`, pat: ['github', 'pat', A(30)].join('_'),
    'sk-': `s${'k-'}${A(40)}`, 'sk-proj': ['sk', 'proj', A(60)].join('-'), 'sk-ant': ['sk', 'ant', `api03-${A(60)}`].join('-'),
    sk_live: ['sk', 'live', A(30)].join('_'), rk_live: ['rk', 'live', A(30)].join('_'), whsec: ['whsec', A(40)].join('_'),
    xoxb: ['xoxb', '1111111111', A(24)].join('-'), npm: ['npm', A(36)].join('_'), sg: ['SG', A(22), A(43)].join('.'),
    pypi: ['pypi', `AgEIcHlwaS5vcmc${A(60)}`].join('-'), akia: `AK${'IA'}${A(16)}`, aiza: `AI${'za'}${A(35)}`, hf: ['hf', A(40)].join('_'),
    groq: ['gsk', A(52)].join('_'), xai: ['xai', A(52)].join('-'), r8: ['r8', A(40)].join('_'), jwt: [`eyJ${A(40)}`, A(40), A(40)].join('.'),
    glpat: ['glpat', A(24)].join('-'), hook: `https://hooks.slack${'.com'}/services/${A(30)}`,
  };
  // Shapes that only start to match, the classic backtracking cases.
  const NEAR = { 'jwt no dot': `eyJ${A(12)}-`, 'jwt dots': `eyJ${A(12)}.`, quotes: `"'+'`, 'open literal': '"   +', heredoc: '<<EOF ', dashes: 'a-', brackets: '{[(' };

  function cost(unit, n, rel, sep) {
    work.chars = 0;
    anyLineLive(`const a = ${Array(n).fill(unit).join(sep)}\n`, rel, [1]);
    return work.chars;
  }

  describe('the live-format judge is linear', () => {
    it('every pattern of every list has a unit that matches it', () => {
      const all = [...buildSecretPatterns().filter((p) => p.type === 'Database URL' || VENDOR_SHAPED_TYPES.has(p.type)).map((p) => [p.type, p.regex]),
        ...[...CREDENTIAL_PATTERNS, ...EXTRA_PROVIDER_FORMATS].filter((p) => p.kind !== 'aws-secret').map((p) => [p.kind, p.re]),
        ...VENDOR_SECRET_PATTERNS.map((p) => [p.name, p.pattern])];
      const text = Object.values(UNITS).join(' \n');
      assert.deepEqual(all.filter(([, re]) => !new RegExp(re.source, re.flags.replace('g', '')).test(text)).map(([name]) => name), []);
    });
    for (const rel of ['src/a.js', 'config.yml', '.env.example']) {
      for (const [layout, sep] of Object.entries({ 'one long line': ' ', 'one a line': '\n' })) {
        it(`${rel}, ${layout}: n, 2n, 4n cost 1, 2, 4`, () => {
          for (const [name, unit] of Object.entries({ ...UNITS, ...NEAR })) {
            const [one, two, four] = [400, 800, 1600].map((n) => cost(unit, n, rel, sep));
            assert.ok(two <= one * 2.2 + 2000 && four <= one * 4.4 + 4000, `${name}: ${one}, ${two}, ${four}`);
            assert.ok(four <= (unit.length + 700) * 1600, `${name}: ${four} characters for 1600 values`);
          }
        });
      }
    }
    it('control: the counter moves, and a live value still answers on a long line', () => {
      assert.ok(cost(UNITS.sk_live, 400, 'src/a.js', ' ') > 400 * 30);
      const live = ['sk', 'live', 'aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY'].join('_');
      assert.equal(anyLineLive(`const a = "${A(30)} ${Array(2000).fill(UNITS.sk_live).join(' ')} ${live}"\n`, 'src/a.js', [1]), true);
      assert.equal(anyLineLive(`const a = "${Array(2000).fill(UNITS.sk_live).join(' ')}"\n`, 'src/a.js', [1]), false);
    });
  });
}

// --- Dotenv templates ---
{
  /**
   * A dotenv template stays exempt for placeholders, but a live-format
   * credential in one still blocks (src/modules/secrets-env-template.js).
   * Values are assembled at runtime so push protection does not read this
   * file as a leak.
   */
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
    it('control pair: a template name is taken, a lookalike is not, and both agree with the pattern this replaced', () => {
      const { isEnvTemplate } = require('../src/modules/secrets-env-template');
      for (const name of ['.env.example', '.ENV.Local.SAMPLE', '.env.dist', '.env.a-b_1.template', '.env.example.example']) assert.equal(isEnvTemplate(name), true, name);
      for (const name of ['.env.a b.example', '.env..example', '.env.\u212A.example', '.env.x.example\n', '.env.example.bak', 'x.env.example', '.envrc.example', '.env', '.env.', 'env.example', '.env.local', '']) assert.equal(isEnvTemplate(name), false, name);
      const replaced = /^\.env(?:\.[\w-]+)*\.(?:example|sample|template|dist)$/i;
      const parts = ['', '.', 'env', 'ENV', 'example', 'dist', 'a-b', 'a b', '\u212A', '\n', 'x'];
      for (const a of parts) for (const b of parts) for (const c of parts) for (const d of ['example', 'Dist', 'bak', 'example\n', '']) {
        for (const name of [`${a}.${b}.${c}.${d}`, `.env${a}.${b}${c}.${d}`]) assert.equal(isEnvTemplate(name), replaced.test(name), JSON.stringify(name));
      }
    });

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

    it('FIRES on a live key whose random run happens to spell xxx or todo (the quiet `export A=` line)', async () => {
      for (const chance of ['xXx', 'XXX', 'xxxx', 'ToDo', 'todo']) {
        const key = ['sk', 'live', `Zq8${chance}K2mP9vL4nR7tW3yB6cD1`].join('_');
        assert.strictEqual((await scanTemplate('.env.example', `export A='${key}'\n`)).length, 1, chance);
      }
      const wordy = ['ghp', 'todo', 'xxxxxxxx', 'q7Hk2Zp9Lm4Xr8Tv3Bn6Wc1Dy5Fs0'].join('_');
      assert.deepStrictEqual(await scanTemplate('.env.example', `export A='${wordy}'\n`), [], 'control: the word, or a long run of x, is a stand-in');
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
}
