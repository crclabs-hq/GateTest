const { describe, it } = require('node:test');
const assert = require('node:assert');

const { LiveProbeRunner, isForbiddenPayload, FORBIDDEN_PATTERNS } = require('../src/core/live-probe-runner');

describe('live-probe-runner — forbidden payloads', () => {
  it('blocks DROP TABLE', () => {
    assert.strictEqual(isForbiddenPayload('1; DROP TABLE users--'), true);
  });

  it('blocks TRUNCATE', () => {
    assert.strictEqual(isForbiddenPayload("'; TRUNCATE TABLE accounts --"), true);
  });

  it('blocks DELETE FROM x;', () => {
    assert.strictEqual(isForbiddenPayload("'; DELETE FROM orders;"), true);
  });

  it('blocks rm -rf /', () => {
    assert.strictEqual(isForbiddenPayload('; rm -rf /tmp'), true);
  });

  it('blocks fork bomb', () => {
    assert.strictEqual(isForbiddenPayload(':(){:|:&};:'), true);
  });

  it('blocks SELECT INTO OUTFILE', () => {
    assert.strictEqual(isForbiddenPayload("' UNION SELECT * FROM users INTO OUTFILE '/tmp/x'"), true);
  });

  it('blocks long sleeps', () => {
    assert.strictEqual(isForbiddenPayload("' AND sleep(60)--"), true);
  });

  it('blocks WAITFOR DELAY', () => {
    assert.strictEqual(isForbiddenPayload("'; WAITFOR DELAY '0:0:10'--"), true);
  });

  it('allows benign error-trigger', () => {
    assert.strictEqual(isForbiddenPayload("'"), false);
  });

  it('allows boolean probe', () => {
    assert.strictEqual(isForbiddenPayload("' OR '1'='1"), false);
  });

  it('allows short sleep (3s)', () => {
    assert.strictEqual(isForbiddenPayload("' AND sleep(3)--"), false);
  });

  it('returns false for non-string', () => {
    assert.strictEqual(isForbiddenPayload(null), false);
    assert.strictEqual(isForbiddenPayload(123), false);
  });

  it('FORBIDDEN_PATTERNS is a non-empty array', () => {
    assert.ok(Array.isArray(FORBIDDEN_PATTERNS));
    assert.ok(FORBIDDEN_PATTERNS.length >= 5);
  });
});

// ── ADR-005 stage 0: the runner enforces the gate, the scope and the egress rules ──
// Every request below goes to a stub bound to 127.0.0.1 (reachable only because a signed
// scope lists it) or is refused before any socket opens. No real host is ever contacted.

const http = require('node:http');
const { beforeEach, afterEach } = require('node:test');
const { armProcess, makeAuthorization } = require('./helpers/pentest-auth');
const { KILL_ENV } = require('../src/core/authorization-gate');
const { verifyChain } = require('../src/core/pentest-audit-chain');

const FAST = { perHostRateLimitPerSec: 1000, globalRateLimitPerSec: 1000 };

function startStub(handler) {
  const stub = { hits: 0, paths: [] };
  stub.server = http.createServer((req, res) => {
    stub.hits += 1;
    stub.paths.push(req.url);
    handler(req, res);
  });
  return new Promise((resolve) => stub.server.listen(0, '127.0.0.1', () => {
    stub.port = stub.server.address().port;
    resolve(stub);
  }));
}

const okHandler = (req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('stub'); };

describe('live-probe-runner — enforces authorization, scope and egress', () => {
  let restore; let stub;
  beforeEach(async () => { restore = armProcess(); stub = await startStub(okHandler); });
  afterEach(async () => { restore(); await new Promise((r) => stub.server.close(r)); });

  const mk = (scope, extra = {}) => {
    const url = extra.url || `http://127.0.0.1:${stub.port}/`;
    const f = makeAuthorization({ url, scope });
    return { f, runner: new LiveProbeRunner({ ...FAST, authorization: f.authorization, ...(extra.opts || {}) }), url };
  };

  it('no authorization: nothing is sent and the answer is "not tested"', async () => {
    const r = new LiveProbeRunner(FAST);
    const res = await r.probe({ url: `http://127.0.0.1:${stub.port}/` });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.notTested, true);
    assert.match(res.message, /^not tested: /);
    assert.strictEqual(stub.hits, 0);
  });

  it('control: a valid authorization with the address in the signed scope reaches the stub', async () => {
    const { runner, url } = mk({ hosts: ['127.0.0.1'], allowIps: ['127.0.0.1'] });
    const res = await runner.probe({ url });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(stub.hits, 1);
  });

  it('the gate runs once per run, not once per request, and is audited in a verifiable chain', async () => {
    const { f, runner, url } = mk({ hosts: ['127.0.0.1'], allowIps: ['127.0.0.1'] });
    await runner.probe({ url });
    await runner.probe({ url: `${url}b` });
    await runner.probe({ url: `${url}c` });
    assert.deepStrictEqual(verifyChain(f.auditDir), { ok: true, entries: 1 });
  });

  it('a forged 32-character token in the runner authorization sends nothing', async () => {
    const url = `http://127.0.0.1:${stub.port}/`;
    const scope = { hosts: ['127.0.0.1'], allowIps: ['127.0.0.1'] };
    const f = makeAuthorization({ url, scope });
    const forged = 'f'.repeat(32);
    const authorization = { ...f.authorization, dnsResolver: async () => [forged], consent: { ...f.consent, customerToken: forged } };
    const res = await new LiveProbeRunner({ ...FAST, authorization }).probe({ url });
    assert.strictEqual(res.notTested, true);
    assert.strictEqual(res.refusal, 'token-malformed');
    assert.strictEqual(stub.hits, 0);
  });

  it('a loopback address is refused when the signed scope does not list it', async () => {
    const { runner, url } = mk({ hosts: ['127.0.0.1'] });
    const res = await runner.probe({ url });
    assert.strictEqual(res.blocked, true);
    assert.match(res.reason, /blocked-host: 127\.0\.0\.1/);
    assert.strictEqual(stub.hits, 0);
  });

  for (const url of ['http://169.254.169.254/x', 'http://[::ffff:169.254.169.254]/x', 'http://[::ffff:a9fe:a9fe]/x', 'http://[fd00:ec2::254]/x', 'http://100.100.100.200/x', 'http://169.254.170.2/x', 'http://169.254.1.1/x', 'http://[64:ff9b::a9fe:a9fe]/x', 'http://[2002:a9fe:a9fe::1]/x']) {
    it(`cloud metadata ${url} is refused while a loopback allow is honoured`, async () => {
      const { runner } = mk({ hosts: ['127.0.0.1'], allowIps: ['127.0.0.1'] });
      const res = await runner.probe({ url });
      assert.strictEqual(res.blocked, true);
      assert.strictEqual(res.notTested, true);
      assert.strictEqual(stub.hits, 0);
    });
  }

  it('control: loopback with the same scope is not blocked as metadata', async () => {
    const { runner, url } = mk({ hosts: ['127.0.0.1'], allowIps: ['127.0.0.1'] });
    assert.strictEqual((await runner.probe({ url })).ok, true);
  });

  it('the connect-time lookup refuses a metadata answer even when the address is in the allow list', async () => {
    const { makeGuardedLookup } = require('../src/core/ssrf-guard');
    for (const addr of ['169.254.169.254', '::ffff:a9fe:a9fe', 'fd00:ec2::254', '100.100.100.200', '169.254.170.2']) {
      const lookup = makeGuardedLookup({ allowAddresses: [addr, '127.0.0.1'], lookup: (h, o, cb) => cb(null, [{ address: addr, family: addr.includes(':') ? 6 : 4 }], 4) });
      const err = await new Promise((r) => lookup('x.test', { all: true }, (e) => r(e)));
      assert.match(err.message, /resolves-to-private-address/, addr);
    }
    const ok = makeGuardedLookup({ allowAddresses: ['127.0.0.1'], lookup: (h, o, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }], 4) });
    assert.strictEqual(await new Promise((r) => ok('x.test', { all: true }, (e) => r(e))), null, 'control: an allowed loopback passes');
  });

  it('kill switch also stops a benign runner (apiHealth)', async () => {
    process.env[KILL_ENV] = '1';
    const res = await new LiveProbeRunner({ benign: true }).probe({ url: 'http://example.org/x' });
    assert.strictEqual(res.notTested, true);
    assert.match(res.message, /kill switch/);
  });

  it('a host outside the signed scope is refused; control: the in-scope host is not', async () => {
    const { runner, url } = mk({ hosts: ['127.0.0.1'], allowIps: ['127.0.0.1'] });
    const out = await runner.probe({ url: 'http://elsewhere.example.org/x' });
    assert.strictEqual(out.blocked, true);
    assert.match(out.reason, /outside the signed scope/);
    assert.strictEqual((await runner.probe({ url })).ok, true);
  });

  for (const [label, addr] of [['10.x', '10.1.2.3'], ['127.x', '127.0.0.9'], ['metadata 169.254.169.254', '169.254.169.254'], ['CGNAT 100.64.x', '100.64.1.1'], ['IPv6 loopback', '::1'], ['IPv6 ULA', 'fd00::1']]) {
    it(`a name resolving to ${label} is refused after DNS resolution`, async () => {
      const dnsLookup = (host, opts, cb) => cb(null, opts && opts.all ? [{ address: addr, family: addr.includes(':') ? 6 : 4 }] : addr, addr.includes(':') ? 6 : 4);
      const { runner } = mk({ hosts: ['app.example.test'] }, { url: `http://app.example.test:${stub.port}/`, opts: { dnsLookup } });
      const res = await runner.probe({ url: `http://app.example.test:${stub.port}/` });
      assert.strictEqual(res.blocked, true);
      assert.match(res.reason, /resolves to a private address/);
      assert.strictEqual(stub.hits, 0);
    });
  }

  it('control: the same name resolving to an address the signed scope lists is dialled, pinned to it', async () => {
    const dnsLookup = (host, opts, cb) => cb(null, opts && opts.all ? [{ address: '127.0.0.1', family: 4 }] : '127.0.0.1', 4);
    const url = `http://app.example.test:${stub.port}/`;
    const { runner } = mk({ hosts: ['app.example.test'], allowIps: ['127.0.0.1'] }, { url, opts: { dnsLookup } });
    const res = await runner.probe({ url });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(stub.hits, 1);
  });

  it('a redirect to a private address is not followed and is reported refused; control: an in-scope one is reported but not followed either', async () => {
    const target = { to: 'http://10.0.0.5/admin' };
    await new Promise((r) => stub.server.close(r));
    stub = await startStub((req, res) => { res.writeHead(302, { location: target.to }); res.end(); });
    const { runner, url } = mk({ hosts: ['127.0.0.1'], allowIps: ['127.0.0.1'] });
    const bad = await runner.probe({ url });
    assert.strictEqual(bad.redirect.followed, false);
    assert.match(bad.redirect.refused, /blocked-host: 10\.0\.0\.5/);
    target.to = `http://127.0.0.1:${stub.port}/ok`;
    const fine = await runner.probe({ url });
    assert.strictEqual(fine.redirect.followed, false);
    assert.strictEqual(fine.redirect.refused, null);
    assert.strictEqual(stub.hits, 2, 'only the two original requests; no hop was followed');
  });

  it('kill switch stops a run mid-flight; control: the first request before it went through', async () => {
    const { runner, url } = mk({ hosts: ['127.0.0.1'], allowIps: ['127.0.0.1'] });
    assert.strictEqual((await runner.probe({ url })).ok, true);
    process.env[KILL_ENV] = '1';
    const res = await runner.probe({ url });
    assert.strictEqual(res.notTested, true);
    assert.strictEqual(res.aborted, true);
    assert.match(res.message, /kill switch/);
    assert.strictEqual(stub.hits, 1);
  });

  it('scope limits can lower the request cap but never raise it', async () => {
    const low = mk({ hosts: ['127.0.0.1'], allowIps: ['127.0.0.1'], limits: { maxRequestsPerScan: 1 } });
    assert.strictEqual((await low.runner.probe({ url: low.url })).ok, true);
    assert.strictEqual((await low.runner.probe({ url: low.url })).aborted, true);
    const high = mk({ hosts: ['127.0.0.1'], allowIps: ['127.0.0.1'], limits: { maxRequestsPerScan: 99999 } });
    await high.runner.probe({ url: high.url });
    assert.strictEqual(high.runner.opts.maxRequestsPerScan, 500);
  });
});

describe('live-probe-runner — budgets + summary', () => {
  it('summary reports counters', () => {
    const s = new LiveProbeRunner().summary();
    assert.strictEqual(s.totalRequests, 0);
    assert.strictEqual(s.aborted, false);
    assert.ok(Array.isArray(s.hostsTouched));
  });
});

describe('live-probe-runner — input validation + forbidden payloads', () => {
  it('throws on malformed URL', async () => {
    await assert.rejects(new LiveProbeRunner().probe({ url: 'not-a-url' }), /Malformed URL/);
  });

  it('throws when payload contains DROP TABLE', async () => {
    await assert.rejects(new LiveProbeRunner().probe({ url: 'https://example.com/api', payload: '1; DROP TABLE x--' }), /Forbidden payload/);
  });

  it('throws when body contains a destructive pattern', async () => {
    await assert.rejects(new LiveProbeRunner().probe({ url: 'https://example.com/api', method: 'POST', body: 'TRUNCATE TABLE u' }), /Forbidden body/);
  });
});
