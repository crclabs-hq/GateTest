'use strict';

// Differential: whatever `strict` (every error blocks) BLOCKS and is a complete live credential,
// report-first must BLOCK too. Kinds x shapes x suites, plus quiet controls, plus the file types
// another module reports. Keys are built at run time; no key-shaped literal sits in this file.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const { isBlockingCheck } = require(path.join(ROOT, 'src', 'core', 'confidence.js'));
const BLOCK_THRESHOLD = 0.7;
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
  jwt: { v: ['eyJ' + rand(40, 'jh'), 'eyJ' + rand(90, 'jp'), rand(43, 'js')].join('.'), fake: ['eyJ' + 'A'.repeat(40), 'eyJ' + 'A'.repeat(40), 'A'.repeat(43)].join('.') },
  glpat: { v: ['glpat', rand(20, 'gl')].join('-'), fake: ['glpat', 'A'.repeat(20)].join('-') },
  aiza: { v: `AI${'za'}${rand(34, 'gz')}-`, fake: `AI${'za'}${'A'.repeat(35)}` },
  slackhook: { v: `https://hooks.slack${'.com'}/services/T${rand(9, 'h1', UP)}/B${rand(10, 'h2', UP)}/${rand(24, 'h3')}`, fake: `https://hooks.slack${'.com'}/services/TAAAAAAAAA/BAAAAAAAAA/${'A'.repeat(24)}` },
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

const CONTAINER_MODULES = ['secrets', 'security', 'dockerfile', 'terraform', 'kubernetes', 'shell', 'secretRotation', 'ciSecurity'];
const STRICT_BLOCKS = { quick: 111, standard: 115, containers: 128, operands: 70, divisions: 78 };
const SUITES = { quick: ['secrets'], standard: ['secrets', 'security'] };
const FRAME = { 'package.json': '{"name":"x","version":"1.0.0"}', '.gitignore': '.env\n*.pem\n*.key\n' };
/** One scan of `files` under one standing mode: which of them hold a blocking finding. */
async function scan(files, modules, mode) {
  const dir = makeTempDir('gt-diff-');
  for (const [rel, body] of Object.entries({ ...FRAME, ...files })) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  const saved = process.env.GATETEST_STANDING_MODE;
  const prev = process.exitCode;
  process.env.GATETEST_STANDING_MODE = mode;
  try {
    const r = await new GateTest(dir, { silent: true }).init().runModules(modules, { suite: modules.length > 1 ? 'standard' : 'quick', deferred: [] });
    const checks = r.results.flatMap((m) => m.checks || []);
    const blocking = checks.filter((c) => isBlockingCheck(c, BLOCK_THRESHOLD));
    assert.equal(r.gateStatus === 'BLOCKED', blocking.length > 0, 'the gate and the blocking list agree');
    return { checks, blocked: new Set(blocking.map((c) => String(c.file || '').split(path.sep).join('/'))) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    process.exitCode = prev;
    if (saved === undefined) delete process.env.GATETEST_STANDING_MODE; else process.env.GATETEST_STANDING_MODE = saved;
  }
}

/** Run every cell (name -> { rel, body }) in one project per mode. */
async function compare(cells, modules) {
  const files = {};
  Object.values(cells).forEach((c, i) => { c.at = c.rel.replace('%', `c${i}`); files[c.at] = c.body; });
  const strict = await scan(files, modules, 'strict');
  const first = await scan(files, modules, 'report-first');
  const of = (side) => Object.entries(cells).filter(([, c]) => side.blocked.has(c.at)).map(([name]) => name);
  return { strict: of(strict), first: of(first), checks: first.checks };
}

// Cells strict itself does not block (not this change): a URL or webhook spelled in pieces or in an unnamed slot,
// formats a suite has no pattern for, and a PEM laid out one array element a line (confidence 0.4). Their number is pinned.
async function assertNotWeaker(cells, modules, blocks) {
  const { strict, first } = await compare(cells, modules);
  assert.deepEqual(strict.filter((c) => !first.includes(c)), [], 'strict blocks these, report-first does not');
  assert.equal(strict.length, blocks, 'control: how many cells strict blocks');
}

const PEM_SHAPES = {
  'array of lines': `const k = [\n  '${PEM_HEAD}',\n${PEM_BODY.map((b) => `  '${b}',\n`).join('')}  '${PEM_TAIL}',\n].join('\\n');\n${tail}`,
  'array of short lines': `const k = [\n  '${PEM_HEAD}',\n${PEM_BODY.join('').match(/.{1,32}/g).map((b) => `  '${b}',\n`).join('')}  '${PEM_TAIL}',\n].join('\\n');\n${tail}`,
  'array on one line': `const k = ['${PEM_HEAD}', ${PEM_BODY.join('').match(/.{1,32}/g).map((b) => `'${b}'`).join(', ')}, '${PEM_TAIL}'].join('\\n');\n${tail}`,
  'split header': `const k = '${PEM_HEAD.slice(0, 11)}' + '${PEM_HEAD.slice(11)}\\n' + '${PEM_BODY.join('\\n')}\\n${PEM_TAIL}';\n${tail}`,
  'template literal': `const k = \`${PEM_HEAD}\n${PEM_BODY.join('\n')}\n${PEM_TAIL}\`;\n${tail}`,
  'encrypted headers first': `const k = \`${PEM_HEAD}\nProc-Type: 4,ENCRYPTED\n\n${PEM_BODY.join('\n')}\n${PEM_TAIL}\`;\n${tail}`,
};
// Containers whose finding sits on one line and whose credential sits on another.
const CONTAINERS = {
  'ENV continuation': (v) => ['%/Dockerfile', `FROM node:22\nENV A=1 \\\n    API_TOKEN=${v}\nUSER node\n`],
  'RUN continuation': (v) => ['%/Dockerfile', `FROM node:22\nRUN set -e \\\n # why\n && curl -H "Authorization: Bearer ${v}" https://api.acme.dev\nUSER node\n`],
  'RUN heredoc': (v) => ['%/Dockerfile', `FROM node:22\nRUN <<EOF\nexport API_TOKEN=${v}\nEOF\nUSER node\n`],
  'PEM pieces in RUN': (v) => ['%/Dockerfile', `FROM node:22\nRUN printf '%s' "${v.split('\\n').join('" \\\n  "')}" > /k\nUSER node\n`],
  'one-line ENV': (v) => ['%/Dockerfile', `FROM node:22\nENV API_TOKEN=${v}\nUSER node\n`],
  'shell continuation': (v) => ['%/a.sh', `#!/bin/bash\nset -euo pipefail\nAPI_TOKEN=${v} \\\n  curl https://api.acme.dev\n`],
  'tf attribute': (v) => ['%/main.tf', `resource "x" "y" {\n  password = "${v}"\n}\n`],
  'tf heredoc': (v) => ['%/main.tf', `resource "x" "y" {\n  password = <<EOF\n${v}\nEOF\n}\n`],
  'tf.json': (v) => ['%/main.tf.json', `{"variable":{"api_token":{"default":"${v}"}},"locals":{"password":"${v}"}}\n`],
  'compose block scalar': (v) => ['%/docker-compose.yml', `services:\n  a:\n    image: a:1.0\n    environment:\n      API_TOKEN: >-\n        ${v}\n      API_KEY: "${v}"\n`],
  'k8s env': (v) => ['%/deploy.yaml', `apiVersion: v1\nkind: Pod\nmetadata:\n  name: a\nspec:\n  containers:\n    - name: a\n      image: a:1.0\n      env:\n        - name: API_TOKEN\n          value: "${v}"\n`],
  'k8s secret stringData': (v) => ['%/secret.yaml', `apiVersion: v1\nkind: Secret\nmetadata:\n  name: a\nstringData:\n  token: "${v}"\n`],
  'helm template': (v) => ['%/templates/secret.yaml', `apiVersion: v1\nkind: Secret\nmetadata:\n  name: {{ .Release.Name }}\nstringData:\n{{- if .Values.on }}\n  token: "${v}"\n{{- end }}\n`],
};
const OPERANDS = {
  'if ===': (v) => ['src/%.js', `if (token === "${v}") { go(); }\n${tail}`],
  'reversed ==': (v) => ['src/%.js', `if ("${v}" == token) { go(); }\n${tail}`],
  'named slot !==': (v) => ['src/%.js', `const ok = token !== "${v}"; const password = "${v}";\n${tail}`],
  'ternary': (v) => ['src/%.js', `const k = env === 'production' ? "${v}" : token;\n${tail}`],
  'python ==': (v) => ['src/%.py', `if token == "${v}":\n    go()\n`],
  'python split literal': (v) => ['src/%.py', `token = "${cut(v)[0]}" + "${cut(v)[1]}"\n`],
  'long line': (v) => ['src/%.js', `const a = "${'ab '.repeat(6000)}"; const token = "${v}";\n${tail}`],
};
// A `/` that divides is not the start of a regex: the key before the next `/` on the line is judged.
const DIVISIONS = {
  'i++ /': (v) => ['src/%.js', `let i = 1; i++ / 2; const token = "${v}"; const q = i / 3;\n${tail}`],
  'i-- /': (v) => ['src/%.js', `let i = 1; i-- / 2; const token = "${v}"; const q = i / 3;\n${tail}`],
  '{} /': (v) => ['src/%.js', `const o = {} / 2; const token = "${v}"; const q = o / 3;\n${tail}`],
  ') /': (v) => ['src/%.js', `const o = (1 + 2) / 2; const token = "${v}"; const q = o / 3;\n${tail}`],
  'ts n! /': (v) => ['src/%.ts', `export const a = n! / 2; export const token = "${v}"; export const b = n! / 3;\n`],
  'a file that does not parse': (v) => ['src/%.js', `const = ; i++ / 2; const token = "${v}"; const q = i / 3;\n${tail}`],
};
const DB = (rest, scheme = 'mongodb') => `const u = "${scheme}${'://'}${rest}";\n${tail}`;
const DB_LIVE = {
  'second host': DB(`app:${DB_PASSWORD}@localhost:27017,db2.acme.net:27017/app`),
  'last of three hosts': DB(`app:${DB_PASSWORD}@127.0.0.1,[::1]:27017,db3.acme.net/app?replicaSet=a`),
  'first host': DB(`app:${DB_PASSWORD}@db2.acme.net:27017,localhost/app`),
  'host.docker.internal': DB(`app:${DB_PASSWORD}@host.docker.internal:5432/app`, 'postgres'),
  'the query names the host': DB(`app:${DB_PASSWORD}@localhost/app?host=db2.acme.net`, 'postgres'),
  'no host before the query': DB(`app:${DB_PASSWORD}@/app?host=db2.acme.net`, 'postgres'),
  'a slash in the password': DB(`app:${DB_PASSWORD}/x@db2.acme.net/app`, 'postgres'),
};
const DB_QUIET = {
  'every host is this machine': DB(`app:${DB_PASSWORD}@localhost:27017,127.0.0.1:27018,[::1]:27019/app`),
  'one host, this machine': DB(`app:${DB_PASSWORD}@localhost:27017/app`),
  'a host list with a stand-in password': DB('app:changeme@localhost:27017,db2.acme.net:27017/app'),
  'a host list and no password': DB('localhost:27017,db2.acme.net:27017/app'),
};
const table = (writers, kinds = Object.keys(KIND)) => Object.fromEntries(Object.entries(writers).flatMap(([shape, write]) => kinds.map((kind) => {
  const [rel, body] = write(KIND[kind].v);
  return [`${kind}/${shape}`, { rel, body }];
})));

describe('a live credential strict blocks is never PASSED under report-first', () => {
  const shapes = {};
  for (const [shape, write] of Object.entries(SHAPE)) for (const [kind, k] of Object.entries(KIND)) shapes[`${kind}/${shape}`] = { rel: 'src/%.js', body: write(k) };
  for (const [shape, body] of Object.entries(PEM_SHAPES)) shapes[`PEM/${shape}`] = { rel: 'src/%.js', body };
  it('quick: every kind, every shape', () => assertNotWeaker(shapes, SUITES.quick, STRICT_BLOCKS.quick));
  it('standard: every kind, every shape', () => assertNotWeaker(shapes, SUITES.standard, STRICT_BLOCKS.standard));
  it('containers: the finding on one line, the credential on another', () => assertNotWeaker(table(CONTAINERS), CONTAINER_MODULES, STRICT_BLOCKS.containers));
  it('comparison operands and long lines', () => assertNotWeaker(table(OPERANDS), SUITES.standard, STRICT_BLOCKS.operands));

  it('a division is not a regex: every kind after one', () => assertNotWeaker(table(DIVISIONS), SUITES.standard, STRICT_BLOCKS.divisions));
  it('every host of a database URL is judged, and a list of this machine only stays quiet', async () => {
    const cells = (set) => Object.fromEntries(Object.entries(set).map(([name, body]) => [name, { rel: 'src/%.js', body }]));
    for (const suite of Object.values(SUITES)) {
      const live = await compare(cells(DB_LIVE), suite);
      assert.deepEqual([live.strict, live.first], [Object.keys(DB_LIVE), Object.keys(DB_LIVE)]);
      assert.deepEqual((await compare(cells(DB_QUIET), suite)).first, []);
    }
  });

  it('every vendor-format kind in a dotenv template, plain, commented, exported, after a synthetic one', async () => {
    const vendor = Object.entries(KIND).filter(([kind]) => !['dburl', 'jwt', 'glpat', 'aiza', 'slackhook'].includes(kind)); // a template's own rule covers the vendor-shaped types
    const cells = Object.fromEntries(vendor.flatMap(([kind, k]) => [`K="${k.v}"`, `# K=${k.v}`, `export A='${k.v}'`, `A=${k.fake} K=${k.v}`]
      .map((body, n) => [`${kind}/${n}`, { rel: '%/.env.example', body: `${body}\n` }])));
    for (const suite of Object.values(SUITES)) assert.deepEqual((await compare(cells, suite)).first, Object.keys(cells));
  });

  it('a tracked id_rsa, .npmrc or .env with a live value blocks', async () => {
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
  for (const suite of Object.keys(SUITES)) {
    it(`${suite}: every quiet control`, async () => {
      const cells = Object.fromEntries(Object.entries(QUIET).map(([name, body]) => [name, { rel: 'src/%.js', body: body + tail }]));
      assert.deepEqual((await compare(cells, SUITES[suite])).first, []);
    });
  }
  it('every kind inside a test tree', async () => {
    const cells = Object.fromEntries(Object.entries(KIND).map(([kind, k]) => [kind, { rel: 'tests/%.test.js', body: SHAPE.named(k) }]));
    assert.deepEqual((await compare(cells, SUITES.standard)).first, []);
  });
  it('the logical line: a node, a block scalar, a bracket, a continuation, an open statement, and nothing beside it', () => {
    const { logicalSpans } = require(path.join(ROOT, 'src', 'core', 'logical-spans.js'));
    const span = (rel, text, i) => logicalSpans(text.split('\n'), rel)(i);
    const yaml = 'env:\n  - name: A\n    value: b\n  - name: C\nkey: |\n  one\n\n  two\nlist:\n- x\n- y\nnext: z';
    assert.deepEqual([1, 3, 4, 8, 11].map((i) => span('a.yaml', yaml, i)), [[1, 2], [3, 3], [4, 7], [8, 10], [11, 11]]);
    assert.deepEqual(span('t/a.yaml', 'data:\n{{- if .x }}\n  k: v\n{{- end }}\nz: 1', 0), [0, 2], 'a Helm directive ends no node');
    assert.deepEqual([0, 1].map((i) => span('main.tf.json', '{"a": {\n"b": 1\n},\n"c": 2}', i)), [[0, 3], [1, 1]]);
    assert.deepEqual(span('main.tf.json', '{"a": "}",\n"b": 1}', 0), [0, 1], 'a closing bracket inside a string never ends the span');
    assert.deepEqual(span('a.jsonc', '{\n/* } */\n"b": 1\n}', 0), [0, 3], 'a closing bracket inside a comment never ends the span');
    assert.deepEqual([0, 1, 2, 3].map((i) => span('a.sh', 'a \\\nb \\\nc\nd', i)), [[0, 2], [0, 2], [0, 2], [3, 3]]);
    assert.deepEqual([0, 3].map((i) => span('src/a.js', "const a =\n  'x';\nb();\nif (c) {\n  d();\n}", i)), [[0, 1], [3, 3]], 'a code block is not its first line');
    assert.deepEqual(span('a.py', 'p = """\nx\n"""\nq', 0), [0, 2]);
  });
  it('a file the run cache does not hold is read directly; one that cannot be read keeps blocking', () => {
    const { stampLiveFormat } = require(path.join(ROOT, 'src', 'core', 'live-format-line.js'));
    const dir = makeTempDir('gt-diff-null-');
    fs.writeFileSync(path.join(dir, 'a.js'), SHAPE.named(KIND.sk_live));
    fs.writeFileSync(path.join(dir, 'b.js'), "const password = 'Hx7qPw2mZk9t';\n");
    const stamped = (file) => { const c = { file, line: 1 }; stampLiveFormat(c, 'secrets', 'dockerfile', { projectRoot: dir, read: () => null }); return c.liveFormatCredential === true; };
    assert.deepEqual(['a.js', 'b.js', 'gone.js'].map(stamped), [true, false, true]);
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
    const { checks } = await scan({ 'src/a.js': `const password = 'Hx7qPw2mZk9t';\nconst x = '${KIND.sk_live.v}';\n${tail}`,
      'src/b.js': `const password = 'Hx7qPw2mZk9t'; const re = /${KIND.sk_live.v}/;\n${tail}` }, SUITES.standard, 'report-first');
    const at = (n) => checks.find((c) => c.name === n);
    assert.ok(at('security:secret:src/a.js:1') && at('security:secret:src/b.js:1'), 'control: both passwords are reported');
    assert.equal(at('security:secret:src/a.js:1').liveFormatCredential, undefined);
    assert.equal(at('security:secret:src/b.js:1').liveFormatCredential, undefined);
    assert.equal(at('security:secret:src/a.js:2').liveFormatCredential, true);
  });
});

// The real command line: what a customer's CI reads is the exit code.
const BIN = path.join(__dirname, '..', 'bin', 'gatetest.js');
const CLI_KEY = ['sk', 'live', 'aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY'].join('_');
const CLI_FAKE = ['sk', 'live', 'A'.repeat(32)].join('_');

function project(body) {
  const dir = makeTempDir('gt-live-cli-');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@example.com', ...args], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x","version":"1.0.0","license":"UNLICENSED"}\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.env\n*.pem\n*.key\nnode_modules\n');
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'one');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), body);
  git('add', '-A');
  git('commit', '-q', '-m', 'two');
  return dir;
}

function run(dir, args) {
  const env = { ...process.env, GATETEST_NO_TELEMETRY: '1' };
  for (const k of ['GATETEST_STANDING_MODE', 'GITHUB_ACTIONS', 'CI', 'GATETEST_ADMIN']) delete env[k];
  return new Promise((resolve) => {
    let out = '';
    const child = spawn(process.execPath, [BIN, ...args, '--parallel'], { cwd: dir, env });
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
  });
}

const MODES = { full: ['--suite', 'full'], quick: ['--suite', 'quick'], standard: ['--suite', 'standard'], since: ['--suite', 'quick', '--since', 'HEAD~1'], json: ['--suite', 'quick', '--json'], 'module security': ['--module', 'security'] };
const write = (v) => `const token = "${v}";\nif (token === "${v}") { module.exports = token; }\n`;

describe('the exit code under the default standing mode', () => {
  for (const [name, args] of Object.entries(MODES)) {
    it(`${name}: a live key exits 1, a synthetic one is not what blocks`, async () => {
      const [live, fake] = await Promise.all([run(project(write(CLI_KEY)), args), run(project(write(CLI_FAKE)), args)]);
      assert.equal(live.code, 1, live.out.slice(-1500));
      assert.equal(fake.code, 0, fake.out.slice(-1500));
    });
  }
});
