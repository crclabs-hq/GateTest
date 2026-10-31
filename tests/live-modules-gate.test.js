const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const { armProcess, makeAuthorization } = require('./helpers/pentest-auth');
const tok = require('../src/core/pentest-auth-token');
const { makeTempDir } = require('./helpers/tmp-dir');

// ADR-005 stage 0: the live modules do not call the gate, the runner does; a refusal reads
// "not tested" (an unchecked, non-passing check), never a pass. Local stub only; no real host.

const MODULES = {
  liveSqlInjection: ['../src/modules/live-sql-injection', 'live-sql-injection'],
  liveXss: ['../src/modules/live-xss', 'live-xss'],
  livePathTraversal: ['../src/modules/live-path-traversal', 'live-path-traversal'],
  liveAuthBypass: ['../src/modules/live-auth-bypass', 'live-auth-bypass'],
  liveIdor: ['../src/modules/live-idor', 'live-idor'],
};
const FAST = { perHostRateLimitPerSec: 1000, globalRateLimitPerSec: 1000 };
const makeResult = () => ({ checks: [], addCheck(n, p, d = {}) { this.checks.push({ name: n, passed: p, ...d }); } });

function cfgFor(name, baseUrl, extra) {
  const target = { url: `${baseUrl}/users?id=5`, method: 'GET', paramName: 'id', paramLocation: 'query', paramValue: '5' };
  return { [name]: { baseUrl, targets: [target], runnerOpts: FAST, ...extra } };
}

describe('live modules — refusal is "not tested", never a pass', () => {
  let restore;
  beforeEach(() => { restore = armProcess(); });
  afterEach(() => restore());

  for (const [name, [rel, prefix]] of Object.entries(MODULES)) {
    it(`${name}: a forged token reports not tested (control: no pass, no info "refused")`, async () => {
      const Mod = require(rel);
      const base = 'https://a.example.com';
      const forged = 'f'.repeat(40);
      const r = makeResult();
      await new Mod().run(r, cfgFor(name, base, {
        auditDir: path.join(makeTempDir('gt-lm-'), 'a'),
        dnsResolver: async () => [forged],
        consent: { url: base, acknowledgedAt: new Date().toISOString(), customerToken: forged, scope: { hosts: ['a.example.com'] } },
      }));
      const c = r.checks.find((x) => x.name === `${prefix}:not-checked`);
      assert.ok(c, 'a not-checked entry exists');
      assert.strictEqual(c.passed, false);
      assert.strictEqual(c.notChecked, true);
      assert.match(c.message, /^not tested: /);
      assert.ok(!r.checks.some((x) => x.name === `${prefix}:refused`), 'the old passing "refused" check is gone');
      assert.ok(!r.checks.some((x) => x.passed === true && /refus/i.test(x.name)), 'no refusal is recorded as passed');
    });
  }

  it('liveIdor with no key reads exactly "not tested: authorization key not configured"', async () => {
    delete process.env[tok.KEY_ENV];
    const Mod = require('../src/modules/live-idor');
    const base = 'https://a.example.com';
    const f = makeAuthorization({ url: base, scope: { hosts: ['a.example.com'] } });
    const r = makeResult();
    await new Mod().run(r, cfgFor('liveIdor', base, { consent: f.consent, dnsResolver: f.dnsResolver, auditDir: f.auditDir }));
    const c = r.checks.find((x) => x.name === 'live-idor:not-checked');
    assert.strictEqual(c.message, 'not tested: authorization key not configured');
    assert.strictEqual(c.passed, false);
  });
});

describe('live modules — config cannot weaken the gate', () => {
  let restore;
  beforeEach(() => { restore = armProcess(); });
  afterEach(() => restore());

  it('a runner object without the gate is refused, not trusted (control: a real runner is accepted)', async () => {
    const Mod = require('../src/modules/live-idor');
    const base = 'https://a.example.com';
    const r = makeResult();
    await new Mod().run(r, cfgFor('liveIdor', base, { runner: { probe: async () => ({ ok: true, status: 200, body: '{"id":1}' }), summary: () => ({}) } }));
    const c = r.checks.find((x) => x.name === 'live-idor:not-checked');
    assert.match(c.message, /^not tested: /);
    const { prepareLiveRunner, LiveProbeRunner } = require('../src/core/live-probe-runner');
    const real = await prepareLiveRunner({ runner: new LiveProbeRunner({ benign: true }) }, 'liveIdor', base);
    assert.ok(real.runner);
  });

  it('auditDir / revocationFile from repo config are ignored and disclosed', async () => {
    const Mod = require('../src/modules/live-idor');
    const base = 'https://a.example.com';
    const r = makeResult();
    await new Mod().run(r, cfgFor('liveIdor', base, { auditDir: '/nonexistent/x', revocationFile: '/nonexistent/y.json' }));
    const d = r.checks.find((x) => x.name === 'live-idor:config-ignored');
    assert.match(d.message, /auditDir, revocationFile/);
    assert.ok(!fs.existsSync('/nonexistent/x'));
  });
});

describe('live modules — control: a valid authorization probes the local stub through the runner', () => {
  let restore; let server; let hits;
  beforeEach(async () => {
    restore = armProcess();
    hits = 0;
    server = http.createServer((req, res) => { hits += 1; res.writeHead(404); res.end('nope'); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
  });
  afterEach(async () => { restore(); await new Promise((r) => server.close(r)); });

  it('liveIdor sends probes only when the gate passes', async () => {
    const Mod = require('../src/modules/live-idor');
    const base = `http://127.0.0.1:${server.address().port}`;
    const f = makeAuthorization({ url: base, scope: { hosts: ['127.0.0.1'], allowIps: ['127.0.0.1'] } });
    const r = makeResult();
    await new Mod().run(r, cfgFor('liveIdor', base, { consent: f.consent, dnsResolver: f.dnsResolver, auditDir: f.auditDir }));
    assert.ok(hits > 0, 'requests reached the stub');
    assert.ok(!r.checks.some((x) => x.name === 'live-idor:not-checked'));
  });
});

describe('live modules — none can bypass the runner', () => {
  const dir = path.join(__dirname, '..', 'src', 'modules');
  for (const [name, [, prefix]] of Object.entries(MODULES)) {
    it(`${name}: no direct HTTP client, no direct gate call; it goes through prepareLiveRunner`, () => {
      const src = fs.readFileSync(path.join(dir, `${prefix}.js`), 'utf8');
      assert.doesNotMatch(src, /require\(['"](node:)?(https?|net|tls|undici)['"]\)/);
      assert.doesNotMatch(src, /\bfetch\(/);
      assert.doesNotMatch(src, /require\(['"][^'"]*authorization-gate['"]\)|\bauthorize\(/);
      assert.match(src, /prepareLiveRunner\(/);
    });
  }

  it('control: the detector fires on a module that does bypass', () => {
    const bypass = "const http = require('http'); authorize({});";
    assert.match(bypass, /require\(['"](node:)?(https?|net|tls|undici)['"]\)/);
  });
});
