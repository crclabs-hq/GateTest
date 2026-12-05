'use strict';

/**
 * GT-F.102 (D-AU): DNS pinning in `src/core/guarded-fetch.js` via `undici` Agent.
 *
 * Control pairs (Doctrine #3):
 *   - Attack control: stub validator resolves a public IP at validation time
 *     while OS `dns.lookup` (and any 2nd stub lookup) answers 127.0.0.1
 *     (live local trap server) or 169.254.169.254. Unpinned fetch hits the
 *     trap server (meta-control); `guardedFetch` dials ONLY the pinned IP,
 *     makes 0 OS DNS lookups, and sends 0 hits to the trap server.
 *   - Positive control: validated host pinned to a real local HTTP server
 *     fetches cleanly over real TCP sockets (plain, streaming, IPv6) even
 *     while OS `dns.lookup` is poisoned.
 *   - Redirect rebinding: hop 1 (pinned) 302s to hop 2 private (refused) or
 *     rebind-at-connect (pinned to hop 2's validated IP, never hop 1 or OS DNS).
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const dns = require('node:dns');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');

const { guardedFetch, GuardedFetchError, createPinnedLookup } = require('../src/core/guarded-fetch');
const { resolveAndValidateUrl } = require('../src/core/ssrf-guard');

const ROOT = path.join(__dirname, '..');
const PUBLIC_IP_1 = '93.184.216.34';
const PUBLIC_IP_2 = '198.51.100.7';

let trapServer; let trapPort; let trapHits;
let goodServer; let goodPort; let goodHits;
let v6Server; let v6Port;

before(async () => {
  trapServer = http.createServer((_req, res) => {
    trapHits += 1;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('INTERNAL-SECRET');
  });
  await new Promise((r) => trapServer.listen(0, '127.0.0.1', r));
  trapPort = trapServer.address().port;

  goodServer = http.createServer((req, res) => {
    goodHits += 1;
    const redir = (loc) => { res.writeHead(302, { Location: loc }); res.end(); };
    if (req.url === '/ok') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end(`ok:${req.headers.host}`); }
    if (req.url === '/stream') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.write('chunk-1:'); return setTimeout(() => res.end('chunk-2'), 30); }
    if (req.url === '/to-private-hop') return redir(`http://private-hop2.example.org:${trapPort}/secret`);
    if (req.url === '/to-metadata-hop') return redir('http://meta-hop2.example.org/latest/meta-data/');
    if (req.url === '/to-rebind-hop') return redir(`http://rebind-hop2.example.org:${trapPort}/secret`);
    if (req.url === '/to-good-hop') return redir(`http://good-hop2.example.org:${goodPort}/landing`);
    if (req.url === '/landing') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end(`landed:${req.headers.host}`); }
    res.writeHead(404);
    res.end('not-found');
  });
  await new Promise((r) => goodServer.listen(0, '127.0.0.1', r));
  goodPort = goodServer.address().port;

  v6Server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`v6:${req.headers.host}`);
  });
  await new Promise((r) => v6Server.listen(0, '::1', r));
  v6Port = v6Server.address().port;
});

after(async () => {
  await Promise.all([
    new Promise((r) => trapServer.close(r)),
    new Promise((r) => goodServer.close(r)),
    new Promise((r) => v6Server.close(r)),
  ]);
});

beforeEach(() => { trapHits = 0; goodHits = 0; });

async function withOsLookup(impl, fn) {
  const realLookup = dns.lookup;
  let calls = 0;
  dns.lookup = function patchedLookup(hostname, options, callback) {
    calls += 1;
    const opts = typeof options === 'function' ? {} : (options || {});
    const done = typeof options === 'function' ? options : callback;
    return impl(hostname, opts, done);
  };
  try { return await fn(() => calls); } finally { dns.lookup = realLookup; }
}

/** Record every IP resolved/dialed by `net.Socket.prototype.connect`; short-circuit test public IPs offline. */
async function withDialObserver(fn) {
  const realConnect = net.Socket.prototype.connect;
  const dialed = [];
  net.Socket.prototype.connect = function observedConnect(...args) {
    const opts = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (opts && typeof opts === 'object') {
      if (typeof opts.lookup === 'function') {
        const origLookup = opts.lookup;
        opts.lookup = (hostname, lo, cb) => {
          const done = typeof lo === 'function' ? lo : cb;
          const lOpts = typeof lo === 'function' ? {} : lo;
          return origLookup(hostname, lOpts, (err, addr, fam) => {
            if (err) return done(err);
            const list = Array.isArray(addr) ? addr.map((a) => a.address) : [addr];
            dialed.push(...list);
            if (list.some((ip) => ip === PUBLIC_IP_1 || ip === PUBLIC_IP_2)) {
              return done(Object.assign(new Error(`connect ECONNREFUSED ${list.join(',')}`), { code: 'ECONNREFUSED' }));
            }
            return done(null, addr, fam);
          });
        };
      } else if (opts.host && net.isIP(opts.host)) {
        dialed.push(opts.host);
        if (opts.host === PUBLIC_IP_1 || opts.host === PUBLIC_IP_2) {
          const e = Object.assign(new Error(`connect ECONNREFUSED ${opts.host}`), { code: 'ECONNREFUSED' });
          process.nextTick(() => this.destroy(e));
          return this;
        }
      }
    }
    return realConnect.apply(this, args);
  };
  try { return await fn(dialed); } finally { net.Socket.prototype.connect = realConnect; }
}

const rebindToTrap = (_host, opts, done) => (
  opts.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4)
);

describe('D-AU dependency governance: pinned undici imported only in guarded-fetch.js', () => {
  it('package.json pins undici to one exact semver without ^ or ~', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const ver = pkg.dependencies && pkg.dependencies.undici;
    assert.equal(typeof ver, 'string');
    assert.match(ver, /^\d+\.\d+\.\d+$/, `undici must be pinned to an exact version, got "${ver}"`);
  });

  it('undici is imported ONLY by src/core/guarded-fetch.js across runtime code', () => {
    const SKIP = new Set(['node_modules', '.next', '.git', 'dist', 'build', 'coverage']);
    const IMPORT_RE = /\brequire\(\s*['"]undici['"]\s*\)|\bfrom\s+['"]undici['"]|\bimport\(\s*['"]undici['"]\s*\)/;
    const importers = [];
    const walk = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (SKIP.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(?:js|mjs|cjs|ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
          if (IMPORT_RE.test(fs.readFileSync(full, 'utf8'))) importers.push(path.relative(ROOT, full).replace(/\\/g, '/'));
        }
      }
    };
    for (const root of ['src', 'bin', 'lib', 'website/app']) walk(path.join(ROOT, root));
    assert.deepEqual(importers, ['src/core/guarded-fetch.js']);
  });
});

describe('createPinnedLookup: both opts.all forms, family filtering, and hostname lock', () => {
  it('returns array for opts.all === true and (null, address, family) for opts.all !== true', async () => {
    const lookup = createPinnedLookup('Example.ORG.', [
      { address: PUBLIC_IP_1, family: 4 },
      { address: '2606:4700:4700::1111', family: 6 },
    ]);
    const call = (h, o) => new Promise((res, rej) => (
      o === undefined
        ? lookup(h, (err, address, family) => (err ? rej(err) : res({ address, family })))
        : lookup(h, o, (err, a, f) => (err ? rej(err) : res(o.all ? a : { address: a, family: f })))
    ));
    assert.deepEqual(await call('example.org', { all: true }), [
      { address: PUBLIC_IP_1, family: 4 },
      { address: '2606:4700:4700::1111', family: 6 },
    ]);
    assert.deepEqual(await call('example.org', { all: false }), { address: PUBLIC_IP_1, family: 4 });
    assert.deepEqual(await call('example.org'), { address: PUBLIC_IP_1, family: 4 });
    assert.deepEqual(await call('example.org', { all: true, family: 6 }), [{ address: '2606:4700:4700::1111', family: 6 }]);
  });

  it('refuses a mismatched hostname and an unsatisfied address family (fail closed)', async () => {
    const lookup = createPinnedLookup('expected.example.org', [{ address: PUBLIC_IP_1, family: 4 }]);
    const mismatch = await new Promise((r) => lookup('other.example.org', { all: true }, (err) => r(err)));
    assert.equal(mismatch && mismatch.code, 'ERR_UNPINNED_HOST');
    const missingV6 = await new Promise((r) => lookup('expected.example.org', { all: true, family: 6 }, (err) => r(err)));
    assert.equal(missingV6 && missingV6.code, 'ENOTFOUND');
  });
});

describe('guardedFetch DNS pinning: control pairs against real local TCP servers', () => {
  // Control pair (negative vs positive): rebinding host cannot reach trap server; allowed host fetched cleanly.
  it('negative/attack control: host answering public at validation and 127.0.0.1 on rebind dials ONLY pinned IP', async () => {
    // Meta-control: unpinned fetch hits the live trap server via OS dns.lookup.
    await withOsLookup(rebindToTrap, async (osCalls) => {
      const res = await fetch(`http://rebind.example.org:${trapPort}/secret`, { headers: { connection: 'close' } });
      assert.equal(res.status, 200);
      assert.equal(await res.text(), 'INTERNAL-SECRET');
      assert.equal(trapHits, 1);
      assert.ok(osCalls() >= 1);
    });
    trapHits = 0;

    let adapterCalls = 0;
    const rebindingDnsAdapter = {
      lookup: async () => (++adapterCalls === 1 ? [{ address: PUBLIC_IP_1, family: 4 }] : [{ address: '127.0.0.1', family: 4 }]),
    };
    await withOsLookup(rebindToTrap, async (osCalls) => {
      await withDialObserver(async (dialed) => {
        await assert.rejects(
          guardedFetch(`http://rebind.example.org:${trapPort}/secret`, {}, { dnsAdapter: rebindingDnsAdapter }),
          (err) => !(err instanceof GuardedFetchError),
        );
        assert.equal(adapterCalls, 1);
        assert.equal(osCalls(), 0);
        assert.equal(trapHits, 0);
        assert.deepEqual(dialed, [PUBLIC_IP_1]);
      });
    });
  });

  it('negative control: host resolving to 127.0.0.1 or 169.254.169.254 at validation is refused before any socket opens', async () => {
    for (const privateIp of ['127.0.0.1', '169.254.169.254']) {
      const dnsAdapter = { lookup: async () => [{ address: privateIp, family: 4 }] };
      await withDialObserver(async (dialed) => {
        await assert.rejects(
          guardedFetch(`http://evil.example.org:${trapPort}/secret`, {}, { dnsAdapter }),
          (err) => err instanceof GuardedFetchError && err.blocked === true && err.hop === 0 && err.reason === 'resolves-to-private-address',
        );
        assert.deepEqual(dialed, []);
        assert.equal(trapHits, 0);
      });
    }
  });

  it('positive control: validated host pinned to real local HTTP server returns real HTTP body while OS dns.lookup is poisoned', async () => {
    const poisoned = (_h, _o, done) => done(null, [{ address: '169.254.169.254', family: 4 }]);
    await withOsLookup(poisoned, async (osCalls) => {
      const { response, hops, url } = await guardedFetch(
        `http://public-good.example.org:${goodPort}/ok`,
        {},
        { validate: async () => ({ ok: true, addresses: ['127.0.0.1'] }) },
      );
      assert.equal(response.status, 200);
      assert.equal(await response.text(), `ok:public-good.example.org:${goodPort}`);
      assert.equal(hops, 0);
      assert.equal(url, `http://public-good.example.org:${goodPort}/ok`);
      assert.equal(goodHits, 1);
      assert.equal(osCalls(), 0);
    });
  });

  it('positive control: streaming response body completes cleanly after guardedFetch returns and IPv6 pinned address works', async () => {
    const poisoned = () => { throw new Error('OS dns.lookup must not be called'); };
    await withOsLookup(poisoned, async (osCalls) => {
      const streamRes = await guardedFetch(`http://stream.example.org:${goodPort}/stream`, {}, { validate: async () => ({ ok: true, addresses: ['127.0.0.1'] }) });
      assert.equal(await streamRes.response.text(), 'chunk-1:chunk-2');
      const v6Res = await guardedFetch(`http://ipv6.example.org:${v6Port}/`, {}, { validate: async () => ({ ok: true, addresses: ['::1'] }) });
      assert.equal(await v6Res.response.text(), `v6:ipv6.example.org:${v6Port}`);
      assert.equal(osCalls(), 0);
    });
  });

  it('redirect rebinding: hop 1 public -> redirects to hop 2 private (127.0.0.1 or 169.254.169.254) is refused', async () => {
    for (const [hop1Path, hop2Ip] of [['/to-private-hop', '127.0.0.1'], ['/to-metadata-hop', '169.254.169.254']]) {
      const hop1Url = `http://good-hop1.example.org:${goodPort}${hop1Path}`;
      const dnsAdapter = { lookup: async () => [{ address: hop2Ip, family: 4 }] };
      await assert.rejects(
        guardedFetch(hop1Url, {}, {
          validate: async (u) => (u === hop1Url ? { ok: true, addresses: ['127.0.0.1'] } : resolveAndValidateUrl(u, { _dnsAdapter: dnsAdapter })),
        }),
        (err) => err instanceof GuardedFetchError && err.blocked === true && err.hop === 1 && err.reason === 'resolves-to-private-address',
      );
      assert.equal(trapHits, 0);
    }
  });

  it('redirect rebinding: hop 2 rebinds between validation and connect -> hop 2 dials ONLY its own validated IP', async () => {
    const hop1Url = `http://good-hop1.example.org:${goodPort}/to-rebind-hop`;
    let hop2Calls = 0;
    const hop2Dns = { lookup: async () => (++hop2Calls === 1 ? [{ address: PUBLIC_IP_2, family: 4 }] : [{ address: '127.0.0.1', family: 4 }]) };
    await withOsLookup(rebindToTrap, async (osCalls) => {
      await withDialObserver(async (dialed) => {
        await assert.rejects(
          guardedFetch(hop1Url, {}, {
            validate: async (u) => (u === hop1Url ? { ok: true, addresses: ['127.0.0.1'] } : resolveAndValidateUrl(u, { _dnsAdapter: hop2Dns })),
          }),
          (err) => !(err instanceof GuardedFetchError),
        );
        assert.equal(hop2Calls, 1);
        assert.equal(osCalls(), 0);
        assert.equal(trapHits, 0);
        assert.deepEqual(dialed, ['127.0.0.1', PUBLIC_IP_2]);
      });
    });
  });

  it('positive redirect control: hop 1 -> hop 2 both pinned to real server succeeds with zero OS DNS calls', async () => {
    const poisoned = () => { throw new Error('OS dns.lookup must not be called'); };
    await withOsLookup(poisoned, async (osCalls) => {
      const { response, hops, url } = await guardedFetch(
        `http://good-hop1.example.org:${goodPort}/to-good-hop`,
        {},
        { validate: async () => ({ ok: true, addresses: ['127.0.0.1'] }) },
      );
      assert.equal(response.status, 200);
      assert.equal(await response.text(), `landed:good-hop2.example.org:${goodPort}`);
      assert.equal(hops, 1);
      assert.equal(url, `http://good-hop2.example.org:${goodPort}/landing`);
      assert.equal(osCalls(), 0);
    });
  });

  it('caller-supplied init.dispatcher cannot bypass DNS pinning', async () => {
    const hostileDispatcher = { dispatch() { throw new Error('hostile dispatcher must never be invoked'); } };
    let adapterCalls = 0;
    const dnsAdapter = { lookup: async () => { adapterCalls += 1; return [{ address: PUBLIC_IP_1, family: 4 }]; } };
    await withDialObserver(async (dialed) => {
      await assert.rejects(
        guardedFetch(`http://override.example.org:${trapPort}/secret`, { dispatcher: hostileDispatcher }, { dnsAdapter }),
        (err) => !(err instanceof GuardedFetchError) && !/hostile dispatcher/.test(String(err && err.message)),
      );
      assert.equal(adapterCalls, 1);
      assert.deepEqual(dialed, [PUBLIC_IP_1]);
      assert.equal(trapHits, 0);
    });
  });
});
