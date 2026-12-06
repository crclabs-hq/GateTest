'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { GateTest } = require('../src/index');
const { isEnvTemplate } = require('../src/modules/secrets-env-template');
const { crc32, base62x6 } = require('../src/core/live-credential-format');

// Constructed at runtime so no static credential literal lives in this test file.
const RAND = (n, seed) => {
  let s = seed;
  let o = '';
  const A = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  for (let i = 0; i < n; i += 1) { s = (s * 1103515245 + 12345) & 0x7fffffff; o += A[s % A.length]; }
  return o;
};
const STRIPE_LIVE = ['sk', 'live', RAND(32, 7)].join('_');
const STRIPE_TEST = ['sk', 'test', RAND(32, 7)].join('_');
const GH_RAND = RAND(30, 11);
const GH_VALID = `ghp_${GH_RAND}${base62x6(crc32(GH_RAND))}`;
const GH_BAD_CRC = `ghp_${GH_RAND}${base62x6((crc32(GH_RAND) + 1) >>> 0)}`;
const AKIA_REAL = ['AKIA', 'Q7M2R9V4W8X3L6N1'].join('');
const AWS_SECRET = ['wJ7rK2mP9vX4nC8q', 'L3tB6fD1zY0aH5eG', '8uM2sW7k'].join('');
const SLACK_LIVE = ['xoxb', '482910482910', '918273645123', RAND(24, 19)].join('-');
const PEM_LIVE = [
  `${'-----BEGIN '}PRIVATE KEY-----`,
  'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKjMzEfYyjiWA4R4/M2bS1GB4t',
  `${'-----END '}PRIVATE KEY-----`,
].join('\n');

async function scanTemplate(rel, body, extraFiles = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-env-tpl-'));
  const prev = process.exitCode;
  try {
    const writeFile = (p, content) => {
      const abs = path.join(dir, p);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
    };
    if (rel !== null) writeFile(rel, body);
    for (const [p, content] of Object.entries(extraFiles)) writeFile(p, content);
    writeFile('package.json', '{"name":"x","version":"1.0.0"}\n');
    const gt = new GateTest(dir, { silent: true, enforceStanding: true }).init();
    const summary = await gt.runModules(['secrets']);
    const checks = summary.results.flatMap((r) => r.checks);
    const mod = gt.registry.get('secrets');
    const filesRead = [...((mod && mod._filesRead && mod._filesRead.get('secrets')) || [])];
    return {
      summary,
      checks,
      filesRead,
      failed: checks.filter((c) => c.passed === false && /^secrets:/.test(c.name) && c.file),
      blocking: checks.filter((c) => c.passed === false && c.severity === 'error' && c.wouldBlock === true && c.file),
    };
  } finally {
    process.exitCode = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function assertBlocks(res, expectedFile) {
  assert.equal(res.summary.gateStatus, 'BLOCKED');
  assert.ok(res.summary.checks.blockingErrors > 0, `expected blockingErrors > 0, got ${res.summary.checks.blockingErrors}`);
  assert.equal(res.blocking.length, 1);
  assert.equal(res.blocking[0].wouldBlock, true);
  assert.equal(res.blocking[0].confidence, 1);
  assert.equal(res.blocking[0].severity, 'error');
  assert.equal(res.blocking[0].liveCredential, true);
  if (expectedFile) assert.equal(res.blocking[0].file, expectedFile);
}

describe('secrets: live-format credentials in dotenv templates (#10902)', () => {
  it('control pair: isEnvTemplate accepts dotenv templates and rejects lookalikes', () => {
    for (const name of ['.env.example', '.ENV.Local.SAMPLE', '.env.dist', '.env.a-b_1.template', '.env.example.example']) {
      assert.equal(isEnvTemplate(name), true, name);
    }
    for (const name of ['.env.a b.example', '.env..example', '.env.x.example\n', '.env.example.bak', 'x.env.example', '.envrc.example', '.env', '.env.', 'env.example', '.env.local', '']) {
      assert.equal(isEnvTemplate(name), false, name);
    }
  });

  for (const name of ['.env.example', '.env.sample', '.env.local.template', '.env.dist']) {
    it(`BLOCKS a live Stripe key in ${name} under standing enforcement`, async () => {
      assertBlocks(await scanTemplate(name, `STRIPE_SECRET_KEY=${STRIPE_LIVE}\n`), name);
    });
  }

  it('BLOCKS valid-checksum GitHub, paired AWS, Slack, PEM, exported/quoted, and commented live keys', async () => {
    assertBlocks(await scanTemplate('.env.example', `GITHUB_TOKEN=${GH_VALID}\n`), '.env.example');
    assertBlocks(await scanTemplate('.env.example', `AWS_ACCESS_KEY_ID=${AKIA_REAL}\nAWS_SECRET_ACCESS_KEY=${AWS_SECRET}\n`), '.env.example');
    assertBlocks(await scanTemplate('.env.example', `SLACK_BOT_TOKEN=${SLACK_LIVE}\n`), '.env.example');
    assertBlocks(await scanTemplate('.env.example', `${PEM_LIVE}\n`), '.env.example');
    assertBlocks(await scanTemplate('.env.example', `export STRIPE_KEY='${STRIPE_LIVE}'\n`), '.env.example');
    assertBlocks(await scanTemplate('.env.example', `# STRIPE_KEY=${STRIPE_LIVE}\n`), '.env.example');
  });

  it('BLOCKS double-commented template lines (# # and ; #) without ReDoS', async () => {
    assertBlocks(await scanTemplate('.env.example', `# # STRIPE_KEY=${STRIPE_LIVE}\n`), '.env.example');
    assertBlocks(await scanTemplate('.env.example', `; # STRIPE_KEY=${STRIPE_LIVE}\n`), '.env.example');
  });

  it('never silently downgrades live keys below image/* MIME globs or inside docs/.env.example', async () => {
    assertBlocks(
      await scanTemplate('.env.example', `UPLOAD_MIME=image/*\nSTRIPE_SECRET_KEY=${STRIPE_LIVE}\n`),
      '.env.example',
    );
    assertBlocks(
      await scanTemplate('docs/.env.example', `STRIPE_SECRET_KEY=${STRIPE_LIVE}\n`),
      'docs/.env.example',
    );
  });

  it('control: placeholders, test keys, bad-checksum GitHub token, tests/ templates, and fixtures/ stay quiet', async () => {
    const safeBody = [
      'STRIPE_SECRET_KEY=<your-stripe-key>',
      'API_KEY=${API_KEY}',
      'DB_PASSWORD=changeme',
      'TOKEN=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
      'SECRET=your_key_here',
      `STRIPE_TEST_KEY=${STRIPE_TEST}`,
      `GH_FAKE=${GH_BAD_CRC}`,
      `AWS_ONLY=${AKIA_REAL}`,
      'AWS_EXAMPLE=AKIAIOSFODNN7EXAMPLE',
    ].join('\n');
    assert.deepEqual((await scanTemplate('.env.example', `${safeBody}\n`)).failed, []);
    assert.deepEqual((await scanTemplate('tests/.env.example', `STRIPE_SECRET_KEY=${STRIPE_LIVE}\n`)).failed, []);
    assert.deepEqual((await scanTemplate('fixtures/.env.example', `STRIPE_SECRET_KEY=${STRIPE_LIVE}\n`)).failed, []);
  });

  it('unrelated oversize .dist/.sample files never pollute notChecked or _filesRead', async () => {
    const res = await scanTemplate(null, '', {
      '.gatetest.json': JSON.stringify({ maxFileSize: 1024 }),
      'assets/bundle.dist': 'x'.repeat(2048),
      'data/dump.sample': 'small=1\n',
      'tests/.env.example': `PAD=${'x'.repeat(2048)}\n`,
      'fixtures/.env.example': `PAD=${'x'.repeat(2048)}\n`,
    });
    const tooLarge = (res.summary.notChecked || []).filter((n) => n.kind === 'file-too-large').map((n) => n.path);
    assert.deepEqual(tooLarge, []);
    assert.ok(!res.filesRead.includes('assets/bundle.dist'), `unexpected in _filesRead: ${res.filesRead}`);
    assert.ok(!res.filesRead.includes('data/dump.sample'), `unexpected in _filesRead: ${res.filesRead}`);
    assert.ok(!res.filesRead.includes('tests/.env.example'), `unexpected in _filesRead: ${res.filesRead}`);
    assert.ok(!res.filesRead.includes('fixtures/.env.example'), `unexpected in _filesRead: ${res.filesRead}`);
  });

  it('reports an oversize .env.example as honest NOT CHECKED via ScanLimits', async () => {
    const res = await scanTemplate('.env.example', `PAD=${'x'.repeat(2048)}\nSTRIPE_SECRET_KEY=${STRIPE_LIVE}\n`, {
      '.gatetest.json': JSON.stringify({ maxFileSize: 1024 }),
    });
    const tooLarge = (res.summary.notChecked || []).filter((n) => n.kind === 'file-too-large');
    assert.equal(tooLarge.length, 1);
    assert.equal(tooLarge[0].path, '.env.example');
    assert.match(tooLarge[0].message, /not checked: \.env\.example/i);
  });

  it('reports an unreadable template as NOT CHECKED with its path and reason, never a silent clean', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-env-tpl-unreadable-'));
    const origRead = fs.readFileSync;
    const prev = process.exitCode;
    try {
      fs.writeFileSync(path.join(dir, '.env.example'), 'STRIPE_SECRET_KEY=placeholder\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x","version":"1.0.0"}\n');
      fs.readFileSync = function patchedRead(p, ...rest) {
        if (String(p).endsWith('.env.example')) throw Object.assign(new Error('EACCES: denied'), { code: 'EACCES' });
        return origRead.call(this, p, ...rest);
      };
      const gt = new GateTest(dir, { silent: true, enforceStanding: true }).init();
      const summary = await gt.runModules(['secrets']);
      const nc = summary.results.flatMap((r) => r.checks).find((c) => c.name === 'secrets:env-template-not-checked:.env.example');
      assert.ok(nc, 'expected NOT CHECKED entry for unreadable .env.example');
      assert.equal(nc.notChecked, true);
      assert.equal(nc.partial, true);
      assert.match(nc.message, /EACCES/);
    } finally {
      process.exitCode = prev;
      fs.readFileSync = origRead;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
