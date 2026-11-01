/**
 * retiredHosts (#17804): Tallrig's retired box address sat in YAML defaults and every source scan
 * was green (hardcodedUrl reads JS/TS string literals only). Control pair per rule: the retired
 * host fires in YAML / .env / JSON / code, and the lookalike beside it stays quiet.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const HardcodedUrlModule = require('../src/modules/hardcoded-url');
const { compileRetiredHosts, findRetiredHostHits } = require('../src/core/retired-hosts');

const ROOT = path.join(__dirname, '..');
const LIST = ['149.28.119.158', { host: 'gatetest.ai', replacement: 'gatetest.io' }];

function result() {
  return { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
}
async function run(root, retiredHosts) {
  const r = result();
  await new HardcodedUrlModule().run(r, { projectRoot: root, get: (k) => (k === 'retiredHosts' ? retiredHosts : undefined) });
  return r;
}
const retired = (r) => r.checks.filter((c) => c.name.startsWith('hardcoded-url:retired-host:'));
const blocking = (r) => retired(r).filter((c) => !c.passed);

function hitsOf(line, entries = LIST) {
  const { compiled } = compileRetiredHosts(entries);
  return findRetiredHostHits(line, compiled).map((h) => h.text);
}

describe('retiredHosts — matcher (tokens, not substrings)', () => {
  it('matches the host, a subdomain, a URL and an IP with port', () => {
    assert.deepStrictEqual(hitsOf('url: http://149.28.119.158:3000/health'), ['149.28.119.158']);
    assert.deepStrictEqual(hitsOf('mail: ops@gatetest.ai'), ['gatetest.ai']);
    assert.deepStrictEqual(hitsOf('base: https://api.gatetest.ai/v1'), ['api.gatetest.ai']);
    assert.deepStrictEqual(hitsOf('x: GateTest.AI'), ['GateTest.AI']);
  });
  it('CONTROL: lookalikes stay quiet', () => {
    assert.deepStrictEqual(hitsOf('a: notgatetest.ai'), []);
    assert.deepStrictEqual(hitsOf('a: gatetest.air'), []);
    assert.deepStrictEqual(hitsOf('a: gatetest.ai.evil.com'), []);
    assert.deepStrictEqual(hitsOf('a: 1149.28.119.158'), []);
    assert.deepStrictEqual(hitsOf('a: 149.28.119.1580'), []);
    assert.deepStrictEqual(hitsOf('a: gatetest.io'), []);
  });
  it('retired-ok: skips its line; a skipLine predicate drops comment lines', () => {
    assert.deepStrictEqual(hitsOf('old: gatetest.ai # retired-ok: redirect source'), []);
    const { compiled } = compileRetiredHosts(LIST);
    assert.deepStrictEqual(findRetiredHostHits('# gatetest.ai\nreal: gatetest.ai', compiled, (l) => l.trim().startsWith('#')).map((h) => h.line), [2]);
  });
  it('invalid entries are returned, never dropped silently', () => {
    const { compiled, invalid } = compileRetiredHosts(['ok.example.org', 'not a host', 42, { nohost: 1 }]);
    assert.strictEqual(compiled.length, 1);
    assert.strictEqual(invalid.length, 3);
  });
});

describe('retiredHosts — module over a Tallrig-shaped tree', () => {
  let tmp;
  const put = (rel, body) => {
    fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
    fs.writeFileSync(path.join(tmp, rel), body);
  };
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rh-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('flags the retired box in a YAML default, an env file, JSON and shell: every file kind', async () => {
    put('deploy/compose.yml', 'services:\n  web:\n    environment:\n      API_URL: ${API_URL:-http://149.28.119.158:3000}\n');
    put('.env.production', 'DB_HOST=149.28.119.158\n');
    put('config/hosts.json', '{ "mail": "ops@gatetest.ai" }\n');
    put('scripts/ship.sh', '#!/bin/sh\nscp build root@149.28.119.158:/srv\n');
    const r = await run(tmp, LIST);
    const files = blocking(r).map((c) => c.file).sort();
    assert.deepStrictEqual(files, ['.env.production', 'config/hosts.json', 'deploy/compose.yml', 'scripts/ship.sh']);
    assert.ok(blocking(r).every((c) => c.severity === 'error'));
    assert.match(blocking(r).find((c) => c.file === 'config/hosts.json').suggestion, /gatetest\.io/);
  });

  it('CONTROL: the same files with the live host, comments, retired-ok and lookalikes are clean', async () => {
    put('deploy/compose.yml', 'environment:\n  API_URL: ${API_URL:-http://64.177.13.38:3000}\n');
    put('.env.production', '# was 149.28.119.158 until the move\nDB_HOST=db.internal\n');
    put('config/hosts.json', '{ "old": "x@gatetest.ai", "n": "notgatetest.ai" }\n'.replace('"old": "x@gatetest.ai"', '"old": "x@gatetest.io"'));
    put('scripts/ship.sh', 'echo gatetest.ai # retired-ok: redirect test\n');
    const r = await run(tmp, LIST);
    assert.deepStrictEqual(blocking(r), []);
  });

  it('no retiredHosts configured: nothing is read, nothing fires', async () => {
    put('deploy/compose.yml', 'API_URL: http://149.28.119.158:3000\n');
    for (const cfg of [undefined, []]) {
      const r = await run(tmp, cfg);
      assert.deepStrictEqual(retired(r), []);
      assert.ok(!r.checks.some((c) => c.name === 'hardcoded-url:retired-hosts-summary'));
    }
  });

  it('prose and tests are on record at info, never blocking', async () => {
    put('README.md', 'we used to run on 149.28.119.158\n');
    put('tests/deploy.test.js', "const old = 'http://149.28.119.158';\n");
    const r = await run(tmp, LIST);
    assert.deepStrictEqual(blocking(r), []);
    assert.strictEqual(retired(r).filter((c) => c.passed && c.severity === 'info').length, 2);
  });

  it('an invalid entry is a warning, and the valid ones still run', async () => {
    put('a.yml', 'u: 149.28.119.158\n');
    const r = await run(tmp, ['not a host', '149.28.119.158']);
    assert.ok(r.checks.some((c) => c.name.startsWith('hardcoded-url:retired-host-invalid:') && !c.passed));
    assert.strictEqual(blocking(r).length, 1);
  });
});

describe('retiredHosts — this repository ships its own list from the one definition', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, '.gatetest.json'), 'utf8'));
  const listed = new Set(cfg.retiredHosts.map((e) => (typeof e === 'string' ? e : e.host)));
  it('every host-shaped entry of config/retired-names.json is listed (no second, divergent list)', () => {
    const names = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'retired-names.json'), 'utf8')).retired;
    const hosts = names.filter((e) => ['box-158', 'gluecron-vapron-remote'].includes(e.id));
    assert.strictEqual(hosts.length, 2, 'the two host-shaped entries moved or were renamed: update this test');
    for (const e of hosts) {
      const literal = e.regex.replace(/\\\./g, '.');
      assert.ok(listed.has(literal), `${e.id} (${literal}) missing from .gatetest.json retiredHosts`);
    }
  });
  it('lists the retired domain and the retired deploy hosts named in CLAUDE.md', () => {
    for (const h of ['gatetest.ai', 'vercel.app', 'onrender.com']) assert.ok(listed.has(h), h);
  });
  it('every listed entry compiles', () => {
    assert.deepStrictEqual(compileRetiredHosts(cfg.retiredHosts).invalid, []);
  });
});
