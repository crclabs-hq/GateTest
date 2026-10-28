'use strict';

/**
 * SSRF across redirects: the hosted URL scan must not fetch an internal address
 * because a public URL told it to.
 *
 * The route-level validator (src/core/ssrf-guard.js) checked the FIRST URL only.
 * Every fetcher that followed redirects (`fetch(url, { redirect: 'follow' })`)
 * would have fetched `http://169.254.169.254/latest/meta-data/` or
 * `http://127.0.0.1:...` from the production box when an attacker's public URL
 * answered `302 Location: <that>`. src/core/guarded-fetch.js is now the one way
 * a hosted fetcher follows a redirect: it re-runs the validator on every hop.
 *
 * Control pairs (Doctrine #3): each refusal sits beside the input that must
 * still be followed, and each "never requested" claim has a positive control
 * showing the same fixture IS reached when the guard is off. Network-free: a
 * local http server answers for fixture names (`pub-a.example.org` is "public"
 * through an injected resolver; the fetch is steered to the local server), and
 * the injected resolver is the only way a fixture counts as public: the
 * production defaults are never weakened.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const dns = require('node:dns');
const net = require('node:net');

const { guardedFetch, GuardedFetchError } = require('../src/core/guarded-fetch');
const { fetchLivePage } = require('../src/core/live-scan-config');
const { loadTsRoute } = require('./helpers/load-ts-route');

const PUBLIC_IP = '93.184.216.34';
/** Public names resolve to a public address; `evil` is a public-looking name that resolves inward (DNS rebinding). */
const RESOLVER = {
  // Like the OS resolver: an IP literal answers with itself.
  lookup: async (host) => {
    if (net.isIP(host)) return [{ address: host, family: net.isIP(host) }];
    return host === 'evil.example.org' ? [{ address: '10.0.0.5', family: 4 }] : [{ address: PUBLIC_IP, family: 4 }];
  },
};
const FIXTURE_HOSTS = new Set(['pub-a.example.org', 'pub-b.example.org', 'evil.example.org']);

let server;
let port;
let hits;
let seen;

function body(res, status, text, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'text/plain', ...headers });
  res.end(text);
}

function handle(req, res) {
  const p = req.url.split('?')[0];
  hits[p] = (hits[p] || 0) + 1;
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    seen.push({ path: p, method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString() });
    const to = (status, location) => body(res, status, '', { Location: location });
    switch (p) {
      case '/to-loopback': return to(302, `http://127.0.0.1:${port}/secret`);
      case '/to-metadata': return to(302, 'http://169.254.169.254/latest/meta-data/');
      case '/to-ipv6': return to(302, `http://[::1]:${port}/secret`);
      case '/to-file': return to(302, 'file:///etc/passwd');
      case '/to-ftp': return to(302, 'ftp://example.org/x');
      case '/to-data': return to(302, 'data:text/plain,hello');
      case '/to-rebind': return to(302, `http://evil.example.org:${port}/secret`);
      case '/to-public-b': return to(302, `http://pub-b.example.org:${port}/landing`);
      case '/loop': return to(302, '/loop');
      case '/auth-same': return to(302, '/echo');
      case '/auth-cross': return to(302, `http://pub-b.example.org:${port}/echo`);
      case '/auth-roundtrip': return to(302, `http://pub-b.example.org:${port}/back`);
      case '/back': return to(302, `http://pub-a.example.org:${port}/echo`);
      case '/post-303': return to(303, '/echo');
      case '/post-307': return to(307, '/echo');
      case '/echo': return body(res, 200, JSON.stringify({ method: req.method, headers: req.headers, got: Buffer.concat(chunks).toString() }), { 'Content-Type': 'application/json' });
      case '/landing': return body(res, 200, 'landed');
      case '/secret': return body(res, 200, 'secret');
      default: return body(res, 404, 'nope');
    }
  });
}

before(async () => {
  server = http.createServer(handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});
after(() => { server.close(); });
beforeEach(() => { hits = {}; seen = []; });

/**
 * A fetch that steers fixture names to the local server (real HTTP), lets a literal
 * 127.0.0.1 reach it too (so a guard failure would show as a hit on /secret), and answers
 * any other host (169.254.169.254, [::1]) with a stub that never touches a network. `calls`
 * is every URL the fetch was asked for.
 */
function makeFetch() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    calls.push(String(url));
    if (FIXTURE_HOSTS.has(u.hostname)) {
      u.hostname = '127.0.0.1';
      return fetch(u, init);
    }
    if (u.hostname === '127.0.0.1') return fetch(u, init);
    return new Response('stub', { status: 200 });
  };
  return { fetchImpl, calls };
}

const A = () => `http://pub-a.example.org:${port}`;
const B = () => `http://pub-b.example.org:${port}`;

function refusal(expected) {
  return (err) => {
    assert.ok(err instanceof GuardedFetchError, `expected GuardedFetchError, got ${err && err.name}: ${err && err.message}`);
    for (const [k, v] of Object.entries(expected)) assert.equal(err[k], v, `GuardedFetchError.${k}`);
    return true;
  };
}

describe('guardedFetch: a public URL that redirects inward is refused', () => {
  it('302 to 127.0.0.1 is refused, and the loopback target is never requested', async () => {
    const { fetchImpl, calls } = makeFetch();
    await assert.rejects(
      guardedFetch(`${A()}/to-loopback`, {}, { fetchImpl, dnsAdapter: RESOLVER }),
      refusal({ blocked: true, hop: 1, reason: 'domain-loopback' }),
    );
    assert.equal(hits['/secret'] || 0, 0, 'the fixture\'s /secret must never be requested');
    assert.ok(!calls.some((c) => c.includes('127.0.0.1')), `requested: ${calls.join(' ')}`);
  });

  it('positive control: with the guard off the same redirect IS followed to /secret', async () => {
    const { fetchImpl } = makeFetch();
    const { response } = await guardedFetch(`${A()}/to-loopback`, {}, { fetchImpl, allowPrivateNetwork: true });
    assert.equal(await response.text(), 'secret');
    assert.equal(hits['/secret'], 1);
  });

  it('302 to the cloud metadata address 169.254.169.254 is refused', async () => {
    const { fetchImpl, calls } = makeFetch();
    await assert.rejects(
      guardedFetch(`${A()}/to-metadata`, {}, { fetchImpl, dnsAdapter: RESOLVER }),
      refusal({ blocked: true, hop: 1, reason: 'domain-metadata-endpoint' }),
    );
    assert.ok(!calls.some((c) => c.includes('169.254.169.254')), `requested: ${calls.join(' ')}`);
  });

  it('positive control: with the guard off the metadata address IS requested', async () => {
    const { fetchImpl, calls } = makeFetch();
    await guardedFetch(`${A()}/to-metadata`, {}, { fetchImpl, allowPrivateNetwork: true });
    assert.ok(calls.some((c) => c.includes('169.254.169.254')));
  });

  it('302 to [::1] is refused', async () => {
    const { fetchImpl, calls } = makeFetch();
    await assert.rejects(
      guardedFetch(`${A()}/to-ipv6`, {}, { fetchImpl, dnsAdapter: RESOLVER }),
      refusal({ blocked: true, hop: 1 }),
    );
    assert.ok(!calls.some((c) => c.includes('[::1]')), `requested: ${calls.join(' ')}`);
  });

  it('positive control: with the guard off [::1] IS requested', async () => {
    const { fetchImpl, calls } = makeFetch();
    await guardedFetch(`${A()}/to-ipv6`, {}, { fetchImpl, allowPrivateNetwork: true });
    assert.ok(calls.some((c) => c.includes('[::1]')));
  });

  it('a public-looking name that resolves to a private address (DNS rebinding at a hop) is refused', async () => {
    const { fetchImpl, calls } = makeFetch();
    await assert.rejects(
      guardedFetch(`${A()}/to-rebind`, {}, { fetchImpl, dnsAdapter: RESOLVER }),
      refusal({ blocked: true, hop: 1, reason: 'resolves-to-private-address' }),
    );
    assert.ok(!calls.some((c) => c.includes('evil.example.org')));
  });

  it('every spelling of an internal address is refused as a redirect target; a public literal is followed', async () => {
    const internal = [
      'http://[::ffff:127.0.0.1]/', 'http://[::ffff:7f00:1]/', 'http://[::]/', 'http://[0:0:0:0:0:0:0:1]/',
      'http://2130706433/', 'http://0x7f.1/', 'http://127.1/', 'http://0.0.0.0/', 'http://100.64.0.1/',
      'http://10.1.2.3/', 'http://172.16.0.1/', 'http://192.168.1.1/', 'http://localhost/', 'http://[fe80::1]/',
      'http://[fd00::1]/',
    ];
    for (const target of internal) {
      const calls = [];
      let step = 0;
      const fetchImpl = async (url) => {
        calls.push(String(url));
        step += 1;
        return step === 1
          ? new Response(null, { status: 302, headers: { location: target } })
          : new Response('stub', { status: 200 });
      };
      await assert.rejects(
        guardedFetch('https://pub-a.example.org/', {}, { fetchImpl, dnsAdapter: RESOLVER }),
        refusal({ blocked: true, hop: 1 }),
        `${target} must be refused`,
      );
      assert.equal(calls.length, 1, `${target} must never be requested`);
    }
    const calls = [];
    let step = 0;
    const fetchImpl = async (url) => {
      calls.push(String(url));
      step += 1;
      return step === 1
        ? new Response(null, { status: 302, headers: { location: `http://${PUBLIC_IP}/` } })
        : new Response('stub', { status: 200 });
    };
    const got = await guardedFetch('https://pub-a.example.org/', {}, { fetchImpl, dnsAdapter: RESOLVER });
    assert.equal(got.response.status, 200);
    assert.equal(calls.length, 2);
  });

  it('a first URL that is itself internal is refused at hop 0', async () => {
    const { fetchImpl } = makeFetch();
    await assert.rejects(
      guardedFetch(`http://127.0.0.1:${port}/secret`, {}, { fetchImpl, dnsAdapter: RESOLVER }),
      refusal({ blocked: true, hop: 0, reason: 'domain-loopback' }),
    );
    assert.equal(hits['/secret'] || 0, 0);
  });

  it('an injected validator replaces the default (the seam tests use; production passes none)', async () => {
    const { fetchImpl } = makeFetch();
    const seenByValidator = [];
    const { response } = await guardedFetch(`${A()}/to-public-b`, {}, {
      fetchImpl,
      validate: async (u) => { seenByValidator.push(u); return { ok: true }; },
    });
    assert.equal(await response.text(), 'landed');
    assert.deepEqual(seenByValidator, [`${A()}/to-public-b`, `${B()}/landing`]);
  });
});

describe('guardedFetch: schemes', () => {
  for (const [path, label] of [['/to-file', 'file:'], ['/to-ftp', 'ftp:'], ['/to-data', 'data:']]) {
    it(`a redirect to ${label} is refused`, async () => {
      const { fetchImpl, calls } = makeFetch();
      await assert.rejects(
        guardedFetch(`${A()}${path}`, {}, { fetchImpl, dnsAdapter: RESOLVER }),
        refusal({ blocked: true, hop: 1, reason: 'unsupported-protocol' }),
      );
      assert.equal(calls.length, 1);
    });

    it(`a redirect to ${label} is refused even with the private-network opt-out`, async () => {
      const { fetchImpl, calls } = makeFetch();
      await assert.rejects(
        guardedFetch(`${A()}${path}`, {}, { fetchImpl, allowPrivateNetwork: true }),
        refusal({ blocked: true, hop: 1, reason: 'unsupported-protocol' }),
      );
      assert.equal(calls.length, 1);
    });
  }
});

describe('guardedFetch: public redirects, loops, credentials', () => {
  it('control: a 302 to another public host is followed', async () => {
    const { fetchImpl } = makeFetch();
    const got = await guardedFetch(`${A()}/to-public-b`, {}, { fetchImpl, dnsAdapter: RESOLVER });
    assert.equal(got.response.status, 200);
    assert.equal(await got.response.text(), 'landed');
    assert.equal(got.hops, 1);
    assert.equal(got.url, `${B()}/landing`);
  });

  it('a redirect loop is cut at 5 hops (6 requests) by default', async () => {
    const { fetchImpl } = makeFetch();
    await assert.rejects(
      guardedFetch(`${A()}/loop`, {}, { fetchImpl, dnsAdapter: RESOLVER }),
      refusal({ blocked: false, reason: 'too-many-redirects', hop: 6 }),
    );
    assert.equal(hits['/loop'], 6);
  });

  it('the hop limit is configurable', async () => {
    const { fetchImpl } = makeFetch();
    await assert.rejects(
      guardedFetch(`${A()}/loop`, {}, { fetchImpl, dnsAdapter: RESOLVER, maxRedirects: 2 }),
      refusal({ reason: 'too-many-redirects' }),
    );
    assert.equal(hits['/loop'], 3);
  });

  const CREDENTIALS = { Authorization: 'Bearer secret-token', Cookie: 'sid=abc', 'X-Api-Key': 'key-123', 'User-Agent': 'ua-test', Accept: 'text/html' };

  async function echoed(path) {
    const { fetchImpl } = makeFetch();
    const { response } = await guardedFetch(`${A()}${path}`, { headers: CREDENTIALS }, { fetchImpl, dnsAdapter: RESOLVER });
    return JSON.parse(await response.text()).headers;
  }

  it('control: credentials are kept on a same-origin redirect', async () => {
    const h = await echoed('/auth-same');
    assert.equal(h.authorization, 'Bearer secret-token');
    assert.equal(h.cookie, 'sid=abc');
    assert.equal(h['x-api-key'], 'key-123');
  });

  it('Authorization, Cookie and a custom key header are dropped on a cross-origin redirect; harmless headers stay', async () => {
    const h = await echoed('/auth-cross');
    assert.equal(h.authorization, undefined);
    assert.equal(h.cookie, undefined);
    assert.equal(h['x-api-key'], undefined);
    assert.equal(h['user-agent'], 'ua-test');
    assert.equal(h.accept, 'text/html');
  });

  it('credentials stay dropped when the chain comes back to the original origin', async () => {
    const h = await echoed('/auth-roundtrip');
    assert.equal(h.authorization, undefined);
    assert.equal(h.cookie, undefined);
  });

  it('a 303 turns a POST into a body-less GET; a 307 keeps the method and body', async () => {
    const { fetchImpl } = makeFetch();
    const init = { method: 'POST', body: 'payload', headers: { 'Content-Type': 'text/plain' } };
    const seeOther = JSON.parse(await (await guardedFetch(`${A()}/post-303`, init, { fetchImpl, dnsAdapter: RESOLVER })).response.text());
    assert.equal(seeOther.method, 'GET');
    assert.equal(seeOther.got, '');
    const temporary = JSON.parse(await (await guardedFetch(`${A()}/post-307`, init, { fetchImpl, dnsAdapter: RESOLVER })).response.text());
    assert.equal(temporary.method, 'POST');
    assert.equal(temporary.got, 'payload');
  });

  it('a redirect with no usable Location is the final answer, not an error', async () => {
    const fetchImpl = async () => new Response(null, { status: 302 });
    const got = await guardedFetch('https://pub-a.example.org/', {}, { fetchImpl, dnsAdapter: RESOLVER });
    assert.equal(got.response.status, 302);
    assert.equal(got.hops, 0);
  });
});

describe('fetchLivePage (the hosted web / wp scan page fetch) is guarded by default', () => {
  it('a public URL that 302s to loopback leaves no page, and the loopback target is never requested', async () => {
    const { fetchImpl } = makeFetch();
    const page = await fetchLivePage(`${A()}/to-loopback`, { fetchImpl, dnsAdapter: RESOLVER });
    assert.equal(page, null);
    assert.equal(hits['/secret'] || 0, 0);
  });

  it('control: a 302 to another public host yields that page, with its final URL', async () => {
    const { fetchImpl } = makeFetch();
    const page = await fetchLivePage(`${A()}/to-public-b`, { fetchImpl, dnsAdapter: RESOLVER });
    assert.ok(page);
    assert.equal(page.html, 'landed');
    assert.match(page.url, /\/landing$/); // the fixture steers the fetch to loopback, so res.url is the steered one
  });

  it('the default refuses a loopback target even when it is asked for directly; the opt-out reads it', async () => {
    assert.equal(await fetchLivePage(`http://127.0.0.1:${port}/landing`), null);
    assert.equal(hits['/landing'] || 0, 0);
    const page = await fetchLivePage(`http://127.0.0.1:${port}/landing`, { allowPrivateNetwork: true });
    assert.equal(page.html, 'landed');
  });

  it('a session header is not forwarded to the host a redirect leads to', async () => {
    const { fetchImpl } = makeFetch();
    const page = await fetchLivePage(`${A()}/auth-cross`, {
      fetchImpl, dnsAdapter: RESOLVER, headers: { Authorization: 'Bearer secret-token', 'X-Session': 's1' },
    });
    const received = JSON.parse(page.html).headers;
    assert.equal(received.authorization, undefined);
    assert.equal(received['x-session'], undefined);
  });
});

// ---------------------------------------------------------------------------
// The other fetchers on the hosted path, each driven with a scripted network
// (no sockets): a public URL that 302s inward must never be followed.
// ---------------------------------------------------------------------------

const INWARD = ['http://169.254.169.254/latest/meta-data/', 'http://127.0.0.1:8080/admin', 'http://[::1]/'];
const redirect = (location) => () => new Response(null, { status: 302, headers: { location } });
const page = (html) => () => new Response(html, { status: 200, headers: { 'content-type': 'text/html' } });

/** Run `fn` with a scripted global fetch and a resolver that calls every name public. `calls` is every URL fetched. */
async function withNetwork(routes, fn) {
  const calls = [];
  const realFetch = global.fetch;
  const realLookup = dns.promises.lookup;
  global.fetch = async (url) => {
    calls.push(String(url));
    const route = routes[String(url)];
    return route ? route() : new Response('stub', { status: 200, headers: { 'content-type': 'text/html' } });
  };
  dns.promises.lookup = async (host, opts) => {
    const rec = { address: PUBLIC_IP, family: 4 };
    return opts && opts.all ? [rec] : rec;
  };
  try { return await fn(calls); } finally {
    global.fetch = realFetch;
    dns.promises.lookup = realLookup;
  }
}

describe('/api/scan/url fetcher (website-scanner.ts)', () => {
  const { scanWebsite } = loadTsRoute('app/lib/website-scanner.ts', {
    './platform-detector': { detectPlatform: () => ({ platform: 'generic', label: 'Generic', confidence: 'low', canAutoFix: false }) },
    './platform-fix-generator': { generatePlatformFix: () => ({ canAutoFix: false, files: [], steps: [], summary: '' }) },
    './html-extract': { matchTitleTag: () => 'T', matchMetaDescriptionTag: () => 'D' },
  });

  for (const target of INWARD) {
    it(`a public URL that 302s to ${target} is not fetched`, async () => {
      await withNetwork({ 'https://public.example.org/': redirect(target) }, async (calls) => {
        const out = await scanWebsite('https://public.example.org/');
        assert.equal(out.ok, false);
        assert.match(out.error, /refused to fetch/);
        assert.deepEqual(calls, ['https://public.example.org/']);
      });
    });
  }

  it('control: a 302 to another public host is followed and scanned', async () => {
    await withNetwork({
      'https://public.example.org/': redirect('https://other.example.org/'),
      'https://other.example.org/': page('<html><head><title>T</title></head><body>hi</body></html>'),
    }, async (calls) => {
      const out = await scanWebsite('https://public.example.org/');
      assert.equal(out.ok, true);
      assert.equal(out.finalUrl, 'https://other.example.org/');
      assert.deepEqual(calls, ['https://public.example.org/', 'https://other.example.org/']);
    });
  });
});

describe('/api/scan/recommend fetcher (url-stack-detector.js)', () => {
  const { detectStackForUrl, fetchProbe } = require('../website/app/lib/url-stack-detector');

  for (const target of INWARD) {
    it(`a public URL that 302s to ${target} is not fetched`, async () => {
      await withNetwork({ 'https://public.example.org/': redirect(target) }, async (calls) => {
        const out = await detectStackForUrl('https://public.example.org/');
        assert.equal(out.ok, false);
        assert.match(out.error, /refused to fetch/);
        assert.deepEqual(calls, ['https://public.example.org/']);
      });
    });
  }

  it('control: a 302 to another public host is followed and classified', async () => {
    await withNetwork({
      'https://public.example.org/': redirect('https://other.example.org/'),
      'https://other.example.org/': page('<html><body><script src="/wp-content/x.js"></script></body></html>'),
    }, async () => {
      const out = await detectStackForUrl('https://public.example.org/');
      assert.equal(out.ok, true);
      assert.equal(out.probe.redirected, true);
      assert.equal(out.probe.finalUrl, 'https://other.example.org/');
      assert.equal(out.profile.cms, 'WordPress');
    });
  });

  it('an endless redirect chain stops (it used to recurse without a limit)', async () => {
    await withNetwork({ 'https://public.example.org/': redirect('https://public.example.org/') }, async (calls) => {
      await assert.rejects(fetchProbe('https://public.example.org/'), /too-many-redirects/);
      assert.equal(calls.length, 6);
    });
  });
});

describe('repo link checker (scan-modules/web.ts, URLs written in the customer\'s repository)', () => {
  const { links } = loadTsRoute('app/lib/scan-modules/web.ts');
  const ctx = (url) => ({ files: ['README.md'], fileContents: [{ path: 'README.md', content: `See [docs](${url}) for more.\n` }] });

  for (const target of INWARD) {
    it(`a link that 302s to ${target} is not requested, and is reported as not checked`, async () => {
      await withNetwork({ 'https://public.example.org/docs': redirect(target) }, async (calls) => {
        const out = await links(ctx('https://public.example.org/docs'));
        assert.deepEqual(calls, ['https://public.example.org/docs'], 'one HEAD, no GET retry, no inward request');
        assert.ok(out.details.some((d) => /Link not checked/.test(d)), out.details.join('\n'));
      });
    });
  }

  it('a link written as an internal address is never requested at all', async () => {
    await withNetwork({}, async (calls) => {
      const out = await links(ctx('http://10.0.0.5/admin'));
      assert.deepEqual(calls, []);
      assert.ok(out.details.some((d) => /Link not checked/.test(d)));
    });
  });

  it('control: a link that 302s to another public host is followed and is fine', async () => {
    await withNetwork({
      'https://public.example.org/docs': redirect('https://other.example.org/docs'),
      'https://other.example.org/docs': page('ok'),
    }, async (calls) => {
      const out = await links(ctx('https://public.example.org/docs'));
      assert.deepEqual(calls, ['https://public.example.org/docs', 'https://other.example.org/docs']);
      assert.ok(!out.details.some((d) => /Link/.test(d)), out.details.join('\n'));
    });
  });
});

describe('WordPress suite fetchers (hosted: every redirect hop validated)', () => {
  const FOLLOWING = ['wp-version-leak', 'wp-plugin-cve-check', 'wp-malware-patterns', 'wp-php-version-eol', 'wp-theme-abandonment', 'wp-backup-validation', 'wp-user-enumerate', 'wp-admin-protection'];

  for (const name of FOLLOWING) {
    it(`${name}: hosted, and a run that never said, refuse a redirect inward; the CLI (hosted === false) follows it`, async () => {
      const Mod = require(`../src/modules/${name}`);
      await withNetwork({ 'https://public.example.org/': redirect('http://169.254.169.254/latest/meta-data/') }, async (calls) => {
        const hosted = new Mod();
        hosted.hosted = true;
        await assert.rejects(hosted._defaultFetch('https://public.example.org/', { timeoutMs: 2000 }), refusal({ blocked: true, hop: 1 }));
        assert.deepEqual(calls, ['https://public.example.org/']);

        // Fail closed: a module whose runner never said (hosted undefined) is guarded too.
        calls.length = 0;
        await assert.rejects(new Mod()._defaultFetch('https://public.example.org/', { timeoutMs: 2000 }), refusal({ blocked: true, hop: 1 }));
        assert.deepEqual(calls, ['https://public.example.org/']);

        calls.length = 0;
        const local = new Mod();
        local.hosted = false; // the runner's explicit answer for the CLI
        const res = await local._defaultFetch('https://public.example.org/', { timeoutMs: 2000 });
        assert.equal(res.status, 200, 'control: the same redirect is followed when the scan is not hosted');
        assert.ok(calls.includes('http://169.254.169.254/latest/meta-data/'));
      });
    });
  }

  for (const name of ['wp-user-enumerate', 'wp-admin-protection']) {
    it(`${name}: a manual probe reports the 3xx itself and never follows it`, async () => {
      const Mod = require(`../src/modules/${name}`);
      await withNetwork({ 'https://public.example.org/x': redirect('http://169.254.169.254/') }, async (calls) => {
        const mod = new Mod();
        mod.hosted = true;
        const res = await mod._defaultFetch('https://public.example.org/x', { timeoutMs: 2000, redirect: 'manual' });
        assert.equal(res.status, 302);
        assert.deepEqual(calls, ['https://public.example.org/x']);
      });
    });
  }
});

describe('estate module (robots.txt / sitemap / start-page fetches)', () => {
  const EstateModule = require('../src/modules/estate');
  const { defaultFetchText } = require('../src/modules/estate-helpers');

  it('a sitemap URL that 302s inward answers null (not checked) and the inward URL is never requested', async () => {
    await withNetwork({ 'https://public.example.org/sitemap.xml': redirect('http://169.254.169.254/') }, async (calls) => {
      assert.equal(await defaultFetchText('https://public.example.org/sitemap.xml'), null);
      assert.deepEqual(calls, ['https://public.example.org/sitemap.xml']);
    });
  });

  it('control: allowPrivate (an operator mapping an internal estate) follows it; a public redirect is followed', async () => {
    await withNetwork({
      'https://public.example.org/sitemap.xml': redirect('http://169.254.169.254/'),
      'https://public.example.org/robots.txt': redirect('https://other.example.org/robots.txt'),
    }, async (calls) => {
      const internal = await defaultFetchText('https://public.example.org/sitemap.xml', { allowPrivate: true });
      assert.equal(internal.status, 200);
      assert.ok(calls.includes('http://169.254.169.254/'));
      const pub = await defaultFetchText('https://public.example.org/robots.txt');
      assert.equal(pub.status, 200);
    });
  });

  it('a hosted scan never honours allowPrivate from config; a local run does', async () => {
    const run = async (hosted) => {
      const received = [];
      const mod = new EstateModule({
        resolve: async () => ({ addresses: [{ address: '203.0.113.7', family: 4 }], errors: {} }),
        probe: async () => ({ status: 200, headers: {}, body: { length: 10, text: '<html>' } }),
        fetchText: async (url, opts) => { received.push(opts); return { status: 404, text: '' }; },
        tlsSans: async (host, opts) => { received.push(opts); return { san: '' }; },
      });
      const result = { checks: [], addCheck(n, p, d = {}) { this.checks.push({ name: n, passed: p, ...d }); } };
      await mod.run(result, { modules: { estate: { allowPrivate: true } }, targetUrl: 'https://app.example.com/', ...(hosted ? { _runnerOptions: { hosted: true } } : {}) });
      return received;
    };
    const hosted = await run(true);
    assert.ok(hosted.length >= 2 && hosted.every((o) => o && o.allowPrivate === false), JSON.stringify(hosted));
    const local = await run(false);
    assert.ok(local.length >= 2 && local.every((o) => o && o.allowPrivate === true), JSON.stringify(local));
  });
});
