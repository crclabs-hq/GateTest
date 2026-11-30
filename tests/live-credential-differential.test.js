'use strict';

// Differential: whatever `strict` (every error blocks) BLOCKS and is a complete live credential,
// report-first must BLOCK too. Kinds x shapes x suites, plus quiet controls, plus the file types
// another module reports. Keys are built at run time; no key-shaped literal sits in this file.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const { GateTest } = require(path.join(ROOT, 'src', 'index.js'));

/** n random-looking characters of `alphabet`, the same on every run. */
function rand(n, seed, alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789') {
  const bytes = crypto.createHash('sha512').update(`a${seed}`).digest();
  const more = crypto.createHash('sha512').update(`b${seed}`).digest();
  return [...Buffer.concat([bytes, more])].slice(0, n).map((b) => alphabet[b % alphabet.length]).join('');
}
const UP = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const PEM_HEAD = ['-----BEGIN', 'RSA', 'PRIVATE KEY-----'].join(' ');
const PEM_TAIL = ['-----END', 'RSA', 'PRIVATE KEY-----'].join(' ');
const PEM_BODY = [1, 2, 3].map((s) => rand(64, `pem${s}`));
const DB_PASSWORD = rand(16, 'dbpw');

const KIND = {
  sk_live: { v: ['sk', 'live', rand(32, 1)].join('_'), fake: ['sk', 'live', 'A'.repeat(32)].join('_') },
  rk_live: { v: ['rk', 'live', rand(32, 2)].join('_'), fake: ['rk', 'live', 'A'.repeat(32)].join('_') },
  ghp: { v: `gh${'p_'}${rand(36, 3)}`, fake: `gh${'p_'}${'A'.repeat(36)}` },
  github_pat: { v: ['github', 'pat', rand(22, 4), rand(59, 5)].join('_'), fake: ['github', 'pat', 'A'.repeat(22), 'A'.repeat(59)].join('_') },
  akia: { v: `AK${'IA'}${rand(16, 6, UP)}`, fake: `AK${'IA'}${'A'.repeat(16)}`, pair: rand(40, 7) },
  sk_ant: { v: ['sk', 'ant', `api03-${rand(95, 8)}`].join('-'), fake: ['sk', 'ant', `api03-${'A'.repeat(95)}`].join('-') },
  xoxb: { v: ['xoxb', '928371645021', '837462519087', rand(24, 9)].join('-'), fake: ['xoxb', '111111111111', 'A'.repeat(24)].join('-') },
  pem: { v: [PEM_HEAD, ...PEM_BODY, PEM_TAIL].join('\\n'), fake: [PEM_HEAD, 'A'.repeat(64), PEM_TAIL].join('\\n') },
  dburl: { v: `postgres${'://'}svc:${DB_PASSWORD}@db.prod-acme.net:5432/app`, fake: `postgres${'://'}svc:${DB_PASSWORD}@localhost:5432/app` },
};

const cut = (v) => [v.slice(0, Math.min(14, v.length - 8)), v.slice(Math.min(14, v.length - 8))];
const tail = 'module.exports = {};\n';
const SHAPE = {
  plain: (k) => `const x = "${k.v}";\n${k.pair ? `const y = "${k.pair}";\n` : ''}${tail}`,
  named: (k) => `const token = "${k.v}";\n${tail}`,
  'api key slot': (k) => `const apiKey = '${k.v}';\n${tail}`,
  'before a password': (k) => `const other = '${k.v}'; const password = 'Hx7qPw2mZk9t';\n${tail}`,
  'after a password': (k) => `const password = 'Hx7qPw2mZk9t'; const other = '${k.v}';\n${tail}`,
  'split literal, named slot': (k) => `const token = '${cut(k.v)[0]}' + '${cut(k.v)[1]}';\n${tail}`,
  'split literal, plain slot': (k) => `const x = '${cut(k.v)[0]}' + '${cut(k.v)[1]}';\n${tail}`,
  'array join': (k) => `const secret = ['${cut(k.v)[0]}', '${cut(k.v)[1]}'].join('');\n${tail}`,
  'second on the line, first synthetic': (k) => `const a = '${k.fake}', b = '${k.v}';\n${tail}`,
  'both split on one line, first synthetic': (k) => `const a = '${cut(k.fake)[0]}' + '${cut(k.fake)[1]}', b = '${cut(k.v)[0]}' + '${cut(k.v)[1]}';\n${tail}`,
};

const SUITES = { quick: ['secrets'], standard: ['secrets', 'security'] };
/** @returns {Promise<{status: string, checks: object[]}>} the gate verdict of one mode over `files` */
async function verdict(files, suite, mode, modules = SUITES[suite]) {
  const dir = makeTempDir('gt-diff-');
  for (const [rel, body] of Object.entries({ 'package.json': '{"name":"x","version":"1.0.0"}', '.gitignore': '.env\n*.pem\n*.key\n', ...files })) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  const saved = process.env.GATETEST_STANDING_MODE;
  const prev = process.exitCode;
  process.env.GATETEST_STANDING_MODE = mode;
  try {
    const r = await new GateTest(dir, { silent: true }).init().runModules(modules, { suite, deferred: [] });
    return { status: r.gateStatus, checks: r.results.flatMap((m) => m.checks || []) };
  } finally {
    process.exitCode = prev;
    if (saved === undefined) delete process.env.GATETEST_STANDING_MODE; else process.env.GATETEST_STANDING_MODE = saved;
  }
}

// Cells strict itself does not block (not this change): a URL spelled in pieces in an unnamed slot,
// and in `quick` a PEM laid out one array element a line (confidence 0.4). Listed, so a new one fails.
const STRICT_QUIET = new Set(['dburl/split literal, plain slot', 'dburl/array join', 'dburl/both split on one line, first synthetic',
  'quick/pem/array of lines', 'quick/pem/array of short lines']);
async function assertNotWeaker(files, suite, cell, modules) {
  const strict = await verdict(files, suite, 'strict', modules);
  const first = await verdict(files, suite, 'report-first', modules);
  if (STRICT_QUIET.has(cell) || STRICT_QUIET.has(`${suite}/${cell}`)) { assert.notEqual(strict.status, 'BLOCKED', `${cell} is listed as quiet under strict`); return; }
  assert.equal(strict.status, 'BLOCKED', 'control: strict blocks this live credential');
  assert.equal(first.status, 'BLOCKED', JSON.stringify(first.checks.filter((c) => !c.passed).map((c) => [c.name, c.severity])));
}

describe('a live credential strict blocks is never PASSED under report-first', () => {
  for (const suite of Object.keys(SUITES)) {
    for (const [shape, write] of Object.entries(SHAPE)) {
      it(`${suite}: ${shape}, every kind`, async () => {
        const weaker = [];
        for (const [kind, k] of Object.entries(KIND)) {
          try { await assertNotWeaker({ 'src/a.js': write(k) }, suite, `${kind}/${shape}`); } catch (err) { weaker.push(`${kind}: ${err.message}`); }
        }
        assert.deepEqual(weaker, []);
      });
    }
  }

  const PEM_SHAPES = {
    'array of lines': `const k = [\n  '${PEM_HEAD}',\n${PEM_BODY.map((b) => `  '${b}',\n`).join('')}  '${PEM_TAIL}',\n].join('\\n');\n${tail}`,
    'array of short lines': `const k = [\n  '${PEM_HEAD}',\n${PEM_BODY.join('').match(/.{1,32}/g).map((b) => `  '${b}',\n`).join('')}  '${PEM_TAIL}',\n].join('\\n');\n${tail}`,
    'array on one line': `const k = ['${PEM_HEAD}', ${PEM_BODY.join('').match(/.{1,32}/g).map((b) => `'${b}'`).join(', ')}, '${PEM_TAIL}'].join('\\n');\n${tail}`,
    'split header': `const k = '${PEM_HEAD.slice(0, 11)}' + '${PEM_HEAD.slice(11)}\\n' + '${PEM_BODY.join('\\n')}\\n${PEM_TAIL}';\n${tail}`,
    'template literal': `const k = \`${PEM_HEAD}\n${PEM_BODY.join('\n')}\n${PEM_TAIL}\`;\n${tail}`,
    'encrypted headers first': `const k = \`${PEM_HEAD}\nProc-Type: 4,ENCRYPTED\n\n${PEM_BODY.join('\n')}\n${PEM_TAIL}\`;\n${tail}`,
  };
  for (const suite of Object.keys(SUITES)) {
    for (const [shape, body] of Object.entries(PEM_SHAPES)) {
      it(`${suite}: PEM, ${shape}`, () => assertNotWeaker({ 'src/a.js': body }, suite, `pem/${shape}`));
    }
  }

  for (const kind of ['sk_live', 'ghp', 'akia']) {
    it(`a ${kind} value another module reports (Dockerfile, Terraform) blocks`, async () => {
      for (const [files, modules] of [
        [{ Dockerfile: `FROM node:22\nENV API_TOKEN=${KIND[kind].v}\nUSER node\n` }, ['dockerfile']],
        [{ 'main.tf': `variable "t" {\n  password = "${KIND[kind].v}"\n}\n` }, ['terraform', 'security', 'secrets']],
      ]) {
        await assertNotWeaker(files, 'standard', kind, modules);
      }
    });
  }

  for (const suite of Object.keys(SUITES)) {
    it(`${suite}: every vendor-format kind in a dotenv template, plain, commented, after a synthetic one`, async () => {
      for (const [kind, k] of Object.entries(KIND)) {
        if (kind === 'dburl') continue; // a template holds URLs by design; only vendor-format values block there
        for (const body of [`K="${k.v}"`, `# K=${k.v}`, `A=${k.fake} K=${k.v}`]) {
          assert.equal((await verdict({ '.env.example': `${body}\n` }, suite, 'report-first')).status, 'BLOCKED', `${kind}: ${body.slice(0, 3)}`);
        }
      }
    });
  }

  it('a tracked id_rsa, .npmrc or .env with a live value blocks', async () => {
    const { execFileSync } = require('node:child_process');
    for (const [name, body] of [
      ['id_rsa', `${PEM_HEAD}\n${PEM_BODY.join('\n')}\n${PEM_TAIL}\n`],
      ['.npmrc', `//registry.npmjs.org/:_authToken=npm${'_'}${rand(36, 'npm')}\n`],
      ['.env', `DATABASE_URL=${KIND.dburl.v}\n`],
    ]) {
      const dir = makeTempDir('gt-diff-git-');
      fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x","version":"1.0.0"}');
      fs.writeFileSync(path.join(dir, name), body);
      execFileSync('git', ['init', '-q'], { cwd: dir });
      execFileSync('git', ['add', '-f', '.'], { cwd: dir });
      const { TestResult } = require(path.join(ROOT, 'src', 'core', 'runner.js'));
      const Secrets = require(path.join(ROOT, 'src', 'modules', 'secrets.js'));
      const r = new TestResult('secrets', { blockThreshold: 0.7, standingMode: 'report-first' });
      await new Secrets().run(r, { projectRoot: dir });
      assert.ok(r.blockingErrorChecks.some((c) => c.name === `secrets:tracked-${name}`), name);
    }
  });
});

describe('quiet controls: report-first does not block these', () => {
  const url = (rest) => `postgres${'://'}${rest}`;
  const QUIET = {
    'stripe test key': `const apiKey = '${['sk', 'test', rand(32, 1)].join('_')}';\n`,
    'named password': "const password = 'Hx7qPw2mZk9t';\n",
    'aws secret without its id': `const awsSecretKey = '${rand(40, 7)}';\n`,
    'placeholder key': `const apiKey = '${['sk', 'live', 'your_key_here_xxxxxxxxxxxxxxxx'].join('_')}';\n`,
    'synthetic key': `const apiKey = '${KIND.sk_live.fake}';\n`,
    'PEM header scaffold': `const head = '${PEM_HEAD}'; const end = '${PEM_TAIL}';\n`,
    'PEM scaffold, body from a variable': `const pem = \`${PEM_HEAD}\\n\${body.match(/.{1,64}/g).join('\\n')}\\n${PEM_TAIL}\`;\n`,
    'PEM with prose between': `const pem = \`${PEM_HEAD}\npaste the contents of your downloaded certificate here please\n${PEM_TAIL}\`;\n`,
    'url on localhost': `const u = '${url(`svc:${DB_PASSWORD}@localhost:5432/app`)}';\n`,
    'url on 127.0.0.1': `const u = '${url(`svc:${DB_PASSWORD}@127.0.0.1:5432/app`)}';\n`,
    'compose default on a service name': `const u = '${url('app:app@postgres:5432/app')}';\n`,
    'url with a placeholder password': `const u = '${url('user:changeme@db.prod-acme.net:5432/app')}';\n`,
    'url with an interpolated password': `const u = \`${url('svc:${process.env.DB_PASSWORD}@db.prod-acme.net:5432/app')}\`;\n`,
    'url with a format slot': `const u = '${url('%s:%s@db.prod-acme.net:5432/app')}';\n`,
    'url without a password': `const u = '${url('db.prod-acme.net:5432/app')}';\n`,
  };
  for (const [name, body] of Object.entries(QUIET)) {
    for (const suite of Object.keys(SUITES)) {
      it(`${suite}: ${name}`, async () => {
        const { status, checks } = await verdict({ 'src/a.js': body + tail }, suite, 'report-first');
        assert.notEqual(status, 'BLOCKED', JSON.stringify(checks.filter((c) => c.liveFormatCredential).map((c) => c.name)));
      });
    }
  }
  it('every kind inside a test tree', async () => {
    for (const k of Object.values(KIND)) {
      assert.notEqual((await verdict({ 'tests/a.test.js': SHAPE.named(k) }, 'standard', 'report-first')).status, 'BLOCKED');
    }
  });
  it('the stamp itself: the same line is stamped in src/ and never in a test tree', () => {
    const cache = { read: () => SHAPE.named(KIND.sk_live) };
    const { stampLiveFormat } = require(path.join(ROOT, 'src', 'core', 'live-format-line.js'));
    const stamped = (file, family = 'secrets') => { const c = { file, line: 1 }; stampLiveFormat(c, family, 'dockerfile', cache); return c.liveFormatCredential === true; };
    assert.equal(stamped('src/a.js'), true);
    assert.equal(stamped('tests/a.test.js'), false);
    assert.equal(stamped('src/a.js', 'injection'), false, 'only a secrets-family finding is stamped');
  });
  it('a finding is not stamped by a live key on ANOTHER line of its file, or by one in a regex literal on its own line', async () => {
    const { checks } = await verdict({ 'src/a.js': `const password = 'Hx7qPw2mZk9t';\nconst x = '${KIND.sk_live.v}';\n${tail}`,
      'src/b.js': `const password = 'Hx7qPw2mZk9t'; const re = /${KIND.sk_live.v}/;\n${tail}` }, 'standard', 'report-first');
    const at = (n) => checks.find((c) => c.name === n);
    assert.ok(at('security:secret:src/a.js:1') && at('security:secret:src/b.js:1'), 'control: both passwords are reported');
    assert.equal(at('security:secret:src/a.js:1').liveFormatCredential, undefined);
    assert.equal(at('security:secret:src/b.js:1').liveFormatCredential, undefined);
    assert.equal(at('security:secret:src/a.js:2').liveFormatCredential, true);
  });
});
