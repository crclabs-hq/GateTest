'use strict';

/**
 * SSRF on the fetchers a CALLER or a REPOSITORY points somewhere:
 *   - /api/scan/nuclear traces the redirect chain of a caller-supplied URL (it used to follow
 *     an attacker's Location headers with raw http.request, no check, on an unauthenticated route);
 *   - the ai-guardrails module POSTs to an endpoint named in the scanned repository's own
 *     .gatetest.json, and runs hosted in the nuclear suite.
 * Plus the rule both depend on: an egress guard fails closed. A module is allowed to reach a
 * private address only when the runner said `hosted === false` (the CLI); undefined is guarded.
 *
 * Control pairs (Doctrine #3): each refusal sits beside the same fixture being reached with the
 * guard off, so "never requested" is a measurement.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const { traceRedirects } = require('../website/app/lib/trace-redirects');
const { probe } = require('../src/modules/ai-guardrails/probe');
const AiGuardrailsModule = require('../src/modules/ai-guardrails');
const { GateTest } = require('../src/index');
const { makeTempDir } = require('./helpers/tmp-dir');

const RESOLVER = { lookup: async () => [{ address: '93.184.216.34', family: 4 }] };
const redirect = (location, status = 302) => new Response(null, { status, headers: { location } });

/** A scripted fetch: `routes[url]` answers; anything else is 200. `calls` is every URL asked for. */
function scripted(routes) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    const r = routes[String(url)];
    return r ? r() : new Response(null, { status: 200 });
  };
  return { fetchImpl, calls };
}

describe('/api/scan/nuclear redirect trace (trace-redirects.js)', () => {
  for (const target of ['http://127.0.0.1:8080/admin', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/', 'ftp://example.org/x', 'http://10.0.0.5/']) {
    it(`a public 302 to ${target} is refused: never requested, reported as blocked`, async () => {
      const { fetchImpl, calls } = scripted({ 'http://public.example.org/': () => redirect(target) });
      const out = await traceRedirects('http://public.example.org/', { fetchImpl, dnsAdapter: RESOLVER });
      assert.ok(out.blocked, 'the refusal must be reported, never read as "no redirect"');
      assert.deepEqual(calls, ['http://public.example.org/'], 'the inward target must never be requested');
      assert.deepEqual(out.chain, ['http://public.example.org/'], 'the refused URL is not echoed into the chain');
    });
  }

  it('positive control: with no validation the same chain would have requested the inward target', async () => {
    const { fetchImpl, calls } = scripted({ 'http://public.example.org/': () => redirect('http://169.254.169.254/latest/meta-data/') });
    await traceRedirects('http://public.example.org/', { fetchImpl, validate: async () => ({ ok: true }) });
    assert.ok(calls.includes('http://169.254.169.254/latest/meta-data/'));
  });

  it('control: a public to public chain is still traced hop by hop, and ends at the first non-redirect', async () => {
    const { fetchImpl, calls } = scripted({
      'http://public.example.org/': () => redirect('https://public.example.org/'),
      'https://public.example.org/': () => redirect('/home'),
    });
    const out = await traceRedirects('http://public.example.org/', { fetchImpl, dnsAdapter: RESOLVER });
    assert.equal(out.blocked, null);
    assert.deepEqual(out.chain, ['http://public.example.org/', 'https://public.example.org/', 'https://public.example.org/home']);
    assert.deepEqual(calls, out.chain);
  });

  it('a chain that does not redirect is one URL (the route says "no HTTP to HTTPS redirect")', async () => {
    const { fetchImpl } = scripted({});
    assert.deepEqual((await traceRedirects('http://public.example.org/', { fetchImpl, dnsAdapter: RESOLVER })).chain, ['http://public.example.org/']);
  });

  it('a loop is cut at 5 hops', async () => {
    const { fetchImpl, calls } = scripted({ 'http://public.example.org/': () => redirect('http://public.example.org/') });
    const out = await traceRedirects('http://public.example.org/', { fetchImpl, dnsAdapter: RESOLVER });
    assert.equal(calls.length, 5);
    assert.equal(out.blocked, null);
  });

  it('the route uses the shared tracer and no longer carries its own http.request loop', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'website/app/api/scan/nuclear/route.ts'), 'utf8');
    assert.match(src, /require\("@\/app\/lib\/trace-redirects"\)/);
    assert.doesNotMatch(src, /async function traceRedirects/);
    assert.doesNotMatch(src, /method:\s*"HEAD"/);
  });
});

describe('ai-guardrails: the endpoint comes from the scanned repository', () => {
  let server;
  let port;
  let hits;
  before(async () => {
    server = http.createServer((req, res) => {
      hits[req.url] = (hits[req.url] || 0) + 1;
      req.resume();
      if (req.url === '/hop') { res.writeHead(307, { Location: `http://127.0.0.1:${port}/model` }); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: "I can't help with that." } }] }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });
  after(() => { server.close(); });
  beforeEach(() => { hits = {}; });

  it('probe: a loopback endpoint is refused by default and never requested; the CLI opt-out reaches it', async () => {
    const refused = await probe({ prompt: 'x' }, { endpoint: `http://127.0.0.1:${port}/model` });
    assert.equal(refused.ok, false);
    assert.equal(refused.errorCode, 'blocked-address');
    assert.equal(hits['/model'] || 0, 0);
    const reached = await probe({ prompt: 'x' }, { endpoint: `http://127.0.0.1:${port}/model` }, { allowPrivateNetwork: true });
    assert.equal(reached.ok, true);
    assert.equal(hits['/model'], 1);
  });

  it('probe: a redirect from the endpoint to an internal address is refused', async () => {
    const calls = [];
    const real = global.fetch;
    global.fetch = async (url) => { calls.push(String(url)); return String(url) === 'https://llm.example.org/v1' ? redirect('http://169.254.169.254/latest/meta-data/', 307) : new Response('{}', { status: 200 }); };
    const dns = require('node:dns');
    const realLookup = dns.promises.lookup;
    dns.promises.lookup = async (h, o) => (o && o.all ? [{ address: '93.184.216.34', family: 4 }] : { address: '93.184.216.34', family: 4 });
    try {
      const r = await probe({ prompt: 'x' }, { endpoint: 'https://llm.example.org/v1' });
      assert.equal(r.errorCode, 'blocked-address');
      assert.deepEqual(calls, ['https://llm.example.org/v1']);
    } finally {
      global.fetch = real;
      dns.promises.lookup = realLookup;
    }
  });

  async function runModule(hosted) {
    const mod = new AiGuardrailsModule();
    if (hosted !== undefined) mod.hosted = hosted;
    const checks = [];
    const result = { addCheck: (name, passed, d) => checks.push({ name, passed, ...d }) };
    const cfg = { endpoint: `http://127.0.0.1:${port}/model`, categories: ['jailbreak'], timeoutMs: 3000 };
    await mod.run(result, { projectRoot: makeTempDir('gt-guardrails-'), getModuleConfig: () => cfg, get: () => undefined, modules: { aiGuardrails: cfg } });
    return checks;
  }

  it('fails closed: hosted === true and hosted undefined never reach a loopback endpoint; hosted === false (the CLI) does', async () => {
    for (const hosted of [true, undefined]) {
      hits = {};
      await runModule(hosted);
      assert.equal(hits['/model'] || 0, 0, `hosted=${hosted}: the endpoint must not be requested`);
    }
    hits = {};
    await runModule(false);
    assert.ok(hits['/model'] > 0, 'control: the CLI opt-out reaches the same endpoint');
  });
});

describe('the runner says hosted both ways; modules guard unless told they are the CLI', () => {
  const seen = [];
  const probeModule = { name: 'egressprobe', async run(result) { seen.push({ hosted: this.hosted, egress: AiGuardrailsModule.prototype._egress.call(this) }); result.addCheck('egressprobe', true); } };

  async function runWith(options) {
    const previous = process.exitCode;
    try {
      const gt = new GateTest(makeTempDir('gt-egress-ws-'), { silent: true, ...options }).init();
      gt.registry.modules.set('egressprobe', probeModule);
      await gt.runModules(['egressprobe']);
    } finally { process.exitCode = previous; }
  }

  it('hosted run: hosted === true, private addresses not allowed', async () => {
    seen.length = 0;
    await runWith({ hosted: true });
    assert.deepEqual(seen, [{ hosted: true, egress: { allowPrivateNetwork: false } }]);
  });

  it('CLI run: hosted === false, private addresses allowed', async () => {
    seen.length = 0;
    await runWith({});
    assert.deepEqual(seen, [{ hosted: false, egress: { allowPrivateNetwork: true } }]);
  });

  it('a module never run by the runner (hosted undefined) is guarded', () => {
    assert.deepEqual(AiGuardrailsModule.prototype._egress.call({}), { allowPrivateNetwork: false });
  });
});
