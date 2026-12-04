'use strict';

// CLIENT IP — the one definition (lib/client-ip.js) and the guard that keeps
// it the only one.
//
// The defect (2026-10-25): five readers took the FIRST X-Forwarded-For entry,
// which the client writes. `X-Forwarded-For: 1.2.3.4` moved every per-IP key:
// rate limits, admin lockout, password sign-in throttling, finding feedback,
// recipes. Production has ONE proxy in front of the app (Caddy on gatetest-1 —
// docs/deploy/PULL-DEPLOY.md "Restarts are in place, behind Caddy"); Cloudflare
// is DNS-only. So the address that proxy appended — the RIGHTMOST entry — is
// the only one that can be believed, and that is the default.
//
// Every attack below is a control pair: the spoofed request and the honest one
// must produce the SAME key, and a request from a different real client must
// produce a DIFFERENT one (so "always unknown" cannot pass).

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const {
  clientIp, clientKey, normaliseIp, parseCidr, resolveTrustConfig,
  TRUSTED_PROXY_HOPS_ENV, TRUSTED_PROXY_CIDRS_ENV, DEFAULT_TRUSTED_PROXY_HOPS,
  UNKNOWN_CLIENT_IP, MAX_HEADER_CHARS, _resetForTests,
} = require('../lib/client-ip');

/** A fetch-style request whose X-Forwarded-For is `xff` (undefined = absent). */
function req(xff, extra = {}) {
  const h = new Headers();
  if (xff !== undefined) h.set('x-forwarded-for', xff);
  for (const [k, v] of Object.entries(extra)) h.set(k, v);
  return { headers: h };
}
const HOPS = (n) => ({ env: { [TRUSTED_PROXY_HOPS_ENV]: String(n) } });
const CIDRS = (list) => ({ env: { [TRUSTED_PROXY_CIDRS_ENV]: list } });
const DEFAULT = { env: {} };

// What Traefik produces for a client at REAL that sent `sent` (or nothing):
// it appends the TCP peer. (With its default entrypoint config it first
// deletes the incoming header; with forwardedHeaders.insecure it keeps it —
// the box's setting is not measured, so both shapes must give REAL.)
const REAL = '203.0.113.7';
const OTHER = '198.51.100.9';
const viaTraefik = (sent, peer = REAL) => (sent ? `${sent}, ${peer}` : peer);

beforeEach(() => _resetForTests());

describe('client-ip — the spoofed leftmost entry does not move the key (default: one trusted hop)', () => {
  it('CONTROL PAIR — spoofed and honest requests from the same client get the same key; another client gets another', () => {
    const honest = clientIp(req(viaTraefik()), DEFAULT);
    const spoofed = clientIp(req(viaTraefik('1.2.3.4')), DEFAULT);
    const spoofedAdmin = clientIp(req(viaTraefik(OTHER)), DEFAULT);
    const other = clientIp(req(viaTraefik(undefined, OTHER)), DEFAULT);
    assert.equal(honest, REAL);
    assert.equal(spoofed, REAL, 'a typed X-Forwarded-For must not become the key');
    assert.equal(spoofedAdmin, REAL, 'naming someone else (an admin) must not charge their bucket');
    assert.equal(other, OTHER, 'control: a different real client is a different key');
  });

  it('a fresh spoof per request cannot mint fresh buckets', () => {
    const keys = new Set();
    for (let i = 0; i < 50; i += 1) keys.add(clientIp(req(viaTraefik(`10.0.${i}.1, 172.16.0.${i}`)), DEFAULT));
    assert.deepEqual([...keys], [REAL]);
  });

  it('the default is one hop, and an unset/blank env means the default', () => {
    assert.equal(DEFAULT_TRUSTED_PROXY_HOPS, 1);
    assert.deepEqual(resolveTrustConfig({}), { mode: 'hops', hops: 1, problems: [], declared: false });
    assert.equal(resolveTrustConfig({ [TRUSTED_PROXY_HOPS_ENV]: '  ' }).hops, 1);
    assert.equal(clientIp(req('9.9.9.9, 8.8.8.8')), '8.8.8.8', 'no options → process.env (the suite does not set the vars)');
  });
});

describe('client-ip — the hop count picks the right position (1 / 2; 0 is refused)', () => {
  const chain = '192.0.2.1, 198.51.100.2, 203.0.113.3';
  it('0 is not a hop count: it means the default (1), with a warning — never "everyone is unknown" (review B2)', () => {
    const orig = console.warn;
    const lines = [];
    console.warn = (m) => lines.push(String(m));
    try {
      assert.deepEqual(resolveTrustConfig({ [TRUSTED_PROXY_HOPS_ENV]: '0' }).hops, 1);
      assert.equal(clientIp(req(chain), HOPS(0)), '203.0.113.3');
    } finally { console.warn = orig; }
    assert.ok(lines.some((l) => l.includes(TRUSTED_PROXY_HOPS_ENV) && l.includes('1-16')));
  });
  it('1 hop → the last entry', () => {
    assert.equal(clientIp(req(chain), HOPS(1)), '203.0.113.3');
  });
  it('2 hops → the second from the right; a spoof added on the left changes nothing', () => {
    assert.equal(clientIp(req(chain), HOPS(2)), '198.51.100.2');
    assert.equal(clientIp(req(`6.6.6.6, ${chain}`), HOPS(2)), '198.51.100.2');
  });
  it('fewer entries than hops → the leftmost (every entry came through our proxies)', () => {
    assert.equal(clientIp(req('203.0.113.3'), HOPS(2)), '203.0.113.3');
  });
  it('a malformed hop count is not guessed at: default (1) with a warning naming only the variable', () => {
    const lines = [];
    const orig = console.warn;
    console.warn = (m) => lines.push(String(m));
    try {
      for (const bad of ['0', '00', '-1', 'two', '1.5', '17', '999']) {
        _resetForTests();
        const cfg = resolveTrustConfig({ [TRUSTED_PROXY_HOPS_ENV]: bad });
        assert.equal(cfg.hops, 1, bad);
        assert.equal(cfg.problems.length, 1, bad);
      }
    } finally { console.warn = orig; }
    assert.ok(lines.length >= 7 && lines.every((l) => l.includes(TRUSTED_PROXY_HOPS_ENV)));
    assert.ok(lines.every((l) => !/two|999/.test(l)), 'the value is never printed');
  });
});

describe('client-ip — trusted-CIDR mode', () => {
  const ours = '10.0.0.0/8, 2001:db8:ffff::/48';
  it('skips our proxies from the right and answers the first address outside them', () => {
    assert.equal(clientIp(req(`6.6.6.6, ${REAL}, 10.0.1.5, 10.2.3.4`), CIDRS(ours)), REAL);
    assert.equal(clientIp(req(`${REAL}, 2001:db8:ffff::1`), CIDRS(ours)), REAL);
  });
  it('CONTROL PAIR — a spoofed entry left of the first untrusted one changes nothing; an untrusted proxy is the answer', () => {
    assert.equal(clientIp(req(`${OTHER}, ${REAL}, 10.0.0.1`), CIDRS(ours)), REAL);
    assert.equal(clientIp(req(`${REAL}, ${OTHER}`), CIDRS(ours)), OTHER, 'an address we do not run is never skipped');
  });
  it('a junk entry stops the walk at unknown instead of stepping past it', () => {
    assert.equal(clientIp(req(`${REAL}, not-an-ip, 10.0.0.1`), CIDRS(ours)), UNKNOWN_CLIENT_IP);
  });
  it('every entry ours → the furthest one; the trust boundary is the header\'s right end, not a socket', () => {
    assert.equal(clientIp(req('10.9.9.9, 10.0.0.1'), CIDRS(ours)), '10.9.9.9');
    // The rightmost entry is the peer our outermost proxy (or Next, from the
    // socket) wrote. Not ours → it is the answer; nothing to its left counts.
    assert.equal(clientIp(req(`1.2.3.4, ${REAL}`), CIDRS(ours)), REAL);
    // A socket, when a caller has one, never overrides the header (behind a
    // proxy the socket is the proxy) — review B2: no decision may need one.
    assert.equal(clientIp(req(`1.2.3.4, ${REAL}`), { ...CIDRS(ours), remoteAddress: OTHER }), REAL);
  });
  it('the CIDR list wins over the hop count; an IPv4-mapped peer matches an IPv4 range', () => {
    const env = { [TRUSTED_PROXY_CIDRS_ENV]: '10.0.0.0/8', [TRUSTED_PROXY_HOPS_ENV]: '0' };
    assert.equal(clientIp(req(`${REAL}, ::ffff:10.0.0.7`), { env }), REAL);
  });
  it('parses ranges strictly: host bits set, bad prefixes and junk are refused; a malformed list falls back to one hop', () => {
    assert.ok(parseCidr('10.0.0.0/8'));
    assert.ok(parseCidr('2001:db8::/32'));
    assert.ok(parseCidr('192.0.2.1'));
    assert.ok(parseCidr('::ffff:10.0.0.0/104'));
    for (const bad of ['10.0.0.1/8', '10.0.0.0/33', '2001:db8::/129', '10.0.0.0/', 'example.com', '10.0.0.0/8/8', '']) {
      assert.equal(parseCidr(bad), null, bad);
    }
    const orig = console.warn;
    console.warn = () => {};
    try {
      const cfg = resolveTrustConfig({ [TRUSTED_PROXY_CIDRS_ENV]: '10.0.0.0/8, nonsense' });
      assert.deepEqual([cfg.mode, cfg.hops, cfg.problems.length], ['hops', 1, 1]);
    } finally { console.warn = orig; }
  });
});

describe('client-ip — no header → the socket address', () => {
  it('absent header: socket peer from an IncomingMessage-shaped request, else unknown', () => {
    assert.equal(clientIp({ headers: {}, socket: { remoteAddress: '::ffff:192.0.2.44' } }, DEFAULT), '192.0.2.44');
    assert.equal(clientIp(req(undefined), DEFAULT), UNKNOWN_CLIENT_IP);
    assert.equal(clientIp(req(''), { ...DEFAULT, remoteAddress: '192.0.2.5' }), '192.0.2.5');
    assert.equal(clientIp(req(' , ,'), { ...DEFAULT, remoteAddress: '192.0.2.5' }), '192.0.2.5');
  });
  it('accepts a Headers object, a plain header dict (Node), and repeated header lines as one list', () => {
    const h = new Headers();
    h.append('x-forwarded-for', '6.6.6.6');
    h.append('x-forwarded-for', REAL);
    assert.equal(clientIp(h, DEFAULT), REAL);
    assert.equal(clientIp({ headers: { 'x-forwarded-for': ['6.6.6.6', REAL] } }, DEFAULT), REAL);
    assert.equal(clientIp({ headers: { 'x-forwarded-for': `6.6.6.6, ${REAL}` } }, DEFAULT), REAL);
    assert.equal(clientIp(null), UNKNOWN_CLIENT_IP);
    assert.equal(clientIp({}), UNKNOWN_CLIENT_IP);
  });
  it('ignores CF-Connecting-IP, True-Client-IP and X-Real-IP (Cloudflare is DNS-only: client-settable)', () => {
    const r = req(REAL, { 'cf-connecting-ip': '1.1.1.1', 'true-client-ip': '2.2.2.2', 'x-real-ip': '3.3.3.3' });
    assert.equal(clientIp(r, DEFAULT), REAL);
    assert.equal(clientIp(req(undefined, { 'cf-connecting-ip': '1.1.1.1', 'x-real-ip': '3.3.3.3' }), DEFAULT), UNKNOWN_CLIENT_IP);
  });
});

describe('client-ip — malformed, oversized and IPv6 forms', () => {
  it('normalises IPv4, ports, IPv6, brackets and IPv4-mapped IPv6 to one canonical text', () => {
    const cases = [
      ['192.0.2.1', '192.0.2.1'],
      ['  192.0.2.1  ', '192.0.2.1'],
      ['192.0.2.1:56789', '192.0.2.1'],
      ['2001:DB8:0:0:0:0:0:1', '2001:db8::1'],
      ['2001:0db8::0001', '2001:db8::1'],
      ['[2001:db8::1]', '2001:db8::1'],
      ['[2001:db8::1]:443', '2001:db8::1'],
      ['::1', '::1'],
      ['[::1]:3000', '::1'],
      ['::', '::'],
      ['::ffff:192.0.2.1', '192.0.2.1'],
      ['[::ffff:c000:0201]:80', '192.0.2.1'],
      ['2001:db8:0:0:1:0:0:1', '2001:db8::1:0:0:1'],
      ['2001:db8:0:1:1:1:1:1', '2001:db8:0:1:1:1:1:1'],
      ['64:ff9b::192.0.2.1', '64:ff9b::c000:201'],
    ];
    for (const [input, want] of cases) assert.equal(normaliseIp(input), want, input);
  });

  it('refuses junk and obfuscated forms (never returns attacker text)', () => {
    const junk = [
      '', 'unknown', 'localhost', '1.2.3', '1.2.3.4.5', '256.1.1.1', '01.2.3.4', '0x7f.0.0.1', '2130706433',
      '1.2.3.4:99999', '1.2.3.4:', '1.2.3.4:a', '[1.2.3.4]', '[::1', '[::1]x', '[::1]:', 'fe80::1%eth0',
      '1::2::3', ':::', '12345::', '1:2:3:4:5:6:7:8:9', 'g::1', '"[::1]"', '<script>', '1.2.3.4\r\nSet-Cookie: x',
      'a'.repeat(200), 'for=192.0.2.1',
    ];
    for (const j of junk) assert.equal(normaliseIp(j), null, JSON.stringify(j));
    for (const j of junk) {
      const got = clientIp(req(undefined), { ...DEFAULT, remoteAddress: j });
      assert.equal(got, UNKNOWN_CLIENT_IP, `socket ${JSON.stringify(j)}`);
    }
  });

  it('a junk rightmost entry is unknown, not the junk and not the entry to its left', () => {
    assert.equal(clientIp({ headers: { 'x-forwarded-for': `${REAL}, <img src=x>` } }, DEFAULT), UNKNOWN_CLIENT_IP);
    assert.equal(clientIp(req(`${REAL}, 999.1.1.1`), DEFAULT), UNKNOWN_CLIENT_IP);
  });

  it('an oversized header is cut from the attacker (left) end; the proxy-written right end still decides', () => {
    const huge = `${'6.6.6.6, '.repeat(5000)}${REAL}`;
    assert.ok(huge.length > MAX_HEADER_CHARS * 5);
    assert.equal(clientIp(req(huge), DEFAULT), REAL);
    assert.equal(clientIp(req(`${'x'.repeat(100000)}, ${REAL}`), DEFAULT), REAL);
    assert.equal(clientIp(req(huge), HOPS(2)), '6.6.6.6', 'control: the hop count still counts from the right');
  });
});

describe('client-ip — header-injection attempts with commas and spaces', () => {
  it('commas, empty slots and spaces in the client part never reach the key', () => {
    const attempts = [
      '1.2.3.4,', ',1.2.3.4', '1.2.3.4 , , ,', ' , ,', '1.2.3.4,,,,,,,,,,', '1.2.3.4, 5.6.7.8 ,  9.9.9.9',
      `${OTHER}, ${OTHER}`, '1.2.3.4 5.6.7.8', `${REAL},`, '0.0.0.0, ::, 255.255.255.255',
    ];
    for (const a of attempts) {
      assert.equal(clientIp(req(viaTraefik(a)), DEFAULT), REAL, JSON.stringify(a));
    }
  });
  it('a raw dict header carrying a CR/LF or a second header is junk, not an address', () => {
    assert.equal(clientIp({ headers: { 'x-forwarded-for': `${REAL}\r\nX-Admin: 1` } }, DEFAULT), UNKNOWN_CLIENT_IP);
  });
});

// ─── The production request shape (review B2) ────────────────────────────────

// Every caller is a Next App Router handler: its request is a NextRequest,
// a fetch Request with NO socket. The earlier socket-shaped tests passed
// while hops=0 keyed every real visitor on 'unknown'. These use the real
// class from the website's own Next install (CI installs website/ deps).
// eslint-disable-next-line import/no-dynamic-require
const { NextRequest } = require(path.join(ROOT, 'website', 'node_modules', 'next', 'server'));

describe('client-ip — a real NextRequest (no socket): no configuration collapses distinct clients to one key', () => {
  const shapes = {
    NextRequest: (xff) => new NextRequest('https://gatetest.io/api/admin/auth', { method: 'POST', headers: xff === undefined ? {} : { 'x-forwarded-for': xff } }),
    Request: (xff) => new Request('https://gatetest.io/api/admin/auth', { method: 'POST', headers: xff === undefined ? {} : { 'x-forwarded-for': xff } }),
  };
  // Every hop/CIDR value an operator could type, valid or not.
  const CONFIGS = [
    {}, { [TRUSTED_PROXY_HOPS_ENV]: '' }, { [TRUSTED_PROXY_HOPS_ENV]: '0' }, { [TRUSTED_PROXY_HOPS_ENV]: '1' },
    { [TRUSTED_PROXY_HOPS_ENV]: '2' }, { [TRUSTED_PROXY_HOPS_ENV]: '16' }, { [TRUSTED_PROXY_HOPS_ENV]: '-3' },
    { [TRUSTED_PROXY_HOPS_ENV]: 'none' }, { [TRUSTED_PROXY_CIDRS_ENV]: '10.0.0.0/8' },
    { [TRUSTED_PROXY_CIDRS_ENV]: '10.0.0.0/8, 2001:db8:ffff::/48' }, { [TRUSTED_PROXY_CIDRS_ENV]: 'not-a-cidr' },
    { [TRUSTED_PROXY_CIDRS_ENV]: '10.0.0.0/8', [TRUSTED_PROXY_HOPS_ENV]: '0' },
  ];
  const quiet = (fn) => { const o = console.warn; console.warn = () => {}; try { return fn(); } finally { console.warn = o; } };

  for (const [shapeName, make] of Object.entries(shapes)) {
    it(`${shapeName}: the request really has no socket (control)`, () => {
      const r = make(REAL);
      assert.equal(r.socket, undefined);
      assert.equal(r.headers.get('x-forwarded-for'), REAL);
    });

    it(`${shapeName}: two clients through Traefik (with and without a spoof) get two distinct real keys under every configuration`, () => {
      for (const env of CONFIGS) {
        _resetForTests();
        quiet(() => {
          for (const fn of [clientIp, clientKey]) {
            const a = fn(make(viaTraefik(undefined, REAL)), { env });
            const b = fn(make(viaTraefik(undefined, OTHER)), { env });
            const label = `${fn.name} ${JSON.stringify(env)}`;
            assert.notEqual(a, UNKNOWN_CLIENT_IP, label);
            assert.notEqual(b, UNKNOWN_CLIENT_IP, label);
            assert.notEqual(a, b, `${label}: distinct clients must not share a key`);
          }
        });
      }
    });

    it(`${shapeName}: the review's exact B2 repro — hops '0' now gives two keys, not one 'unknown'`, () => {
      quiet(() => {
        const env = { [TRUSTED_PROXY_HOPS_ENV]: '0' };
        assert.equal(clientIp(make('203.0.113.9'), { env }), '203.0.113.9');
        assert.equal(clientIp(make('198.51.100.7'), { env }), '198.51.100.7');
      });
    });

    it(`${shapeName}: default config — a spoof cannot move the key, and IPv6 clients key on their /64`, () => {
      assert.equal(clientKey(make(viaTraefik('1.2.3.4'))), REAL);
      assert.equal(clientKey(make('6.6.6.6, 2001:db8:1:2:aaaa::1')), '2001:db8:1:2::/64');
      assert.equal(clientIp(make('6.6.6.6, 2001:db8:1:2:aaaa::1')), '2001:db8:1:2:aaaa::1');
    });
  }
});

// ─── IPv6 /64 keys (review N2) ───────────────────────────────────────────────

describe('client-ip — clientKey keys IPv6 on the /64; clientIp keeps the full address', () => {
  it('CONTROL PAIR — rotating inside one /64 is one key; a different /64 is another; IPv4 is unchanged', () => {
    const keys = new Set();
    for (let i = 1; i <= 40; i += 1) keys.add(clientKey(req(`2001:db8:aa:bb:${i.toString(16)}::${i}`), DEFAULT));
    assert.deepEqual([...keys], ['2001:db8:aa:bb::/64']);
    assert.equal(clientKey(req('2001:db8:aa:bc::1'), DEFAULT), '2001:db8:aa:bc::/64');
    assert.equal(clientKey(req(REAL), DEFAULT), REAL);
    assert.equal(clientKey(req('::ffff:203.0.113.7'), DEFAULT), REAL, 'IPv4-mapped is IPv4, not a /64');
    assert.equal(clientIp(req('2001:db8:aa:bb:1::1'), DEFAULT), '2001:db8:aa:bb:1::1', 'the record keeps the full address');
    assert.equal(clientKey(req('garbage'), DEFAULT), UNKNOWN_CLIENT_IP);
  });
  it('the /64 text is canonical (RFC 5952) whatever spelling arrives', () => {
    assert.equal(clientKey(req('[2001:0DB8:0000:0001:FFFF:0:0:1]:443'), DEFAULT), '2001:db8:0:1::/64');
    assert.equal(clientKey(req('2001:db8::1'), DEFAULT), '2001:db8::/64');
  });
});

// ─── The topology safety net (review N1) ─────────────────────────────────────

describe('client-ip — a private/loopback/unknown key warns once, naming the variables, never the address', () => {
  function capture(fn) {
    const lines = [];
    const o = console.warn;
    console.warn = (m) => lines.push(String(m));
    try { fn(); } finally { console.warn = o; }
    return lines;
  }
  it('CONTROL PAIR — a public client key is silent; each suspicious kind warns exactly once', () => {
    _resetForTests();
    assert.deepEqual(capture(() => { clientKey(req(REAL), DEFAULT); clientIp(req(OTHER), DEFAULT); }), []);
    const cases = [
      ['172.17.0.1', /Docker/], ['10.0.1.1', /private/], ['127.0.0.1', /loopback/], ['::1', /loopback/],
      ['100.64.0.9', /carrier-grade NAT/], ['fd00::1', /unique-local/], ['fe80::1', /link-local/], ['junk', /'unknown'/],
    ];
    for (const [addr, kind] of cases) {
      _resetForTests();
      const first = capture(() => { clientKey(req(addr), DEFAULT); clientIp(req(addr), DEFAULT); clientKey(req(addr), DEFAULT); });
      assert.equal(first.length, 1, `${addr}: once per kind per process`);
      assert.match(first[0], kind, addr);
      assert.ok(first[0].includes(TRUSTED_PROXY_HOPS_ENV) && first[0].includes(TRUSTED_PROXY_CIDRS_ENV), 'names both variables');
      assert.ok(!first[0].includes(addr === 'junk' ? 'junk' : addr), 'never the address');
    }
  });
  it('the Cloudflare-turned-orange shape: hops=1 keys on the edge (the documented failure); hops=2 recovers the client', () => {
    _resetForTests();
    // A public edge address is indistinguishable from a client here — that is
    // why PULL-DEPLOY.md makes the hop count part of any front-door change and
    // the PR's post-deploy live check compares two real clients.
    const edge = '172.70.1.1';
    assert.equal(clientKey(req(`${REAL}, ${edge}`), DEFAULT), edge);
    assert.equal(clientKey(req(`${REAL}, ${edge}`), HOPS(2)), REAL, 'control: hops=2 recovers the client');
  });
});

// ─── The guard: one reader ───────────────────────────────────────────────────

// Header names and accessors that carry a client address. Anything that reads
// one of them outside lib/client-ip.js is a second definition of "the client".
// The RFC 7239 `Forwarded` header is matched as an accessor in every shape
// (`get('forwarded')`, `headers["forwarded"]`, `headers.forwarded`) — the bare
// word is everywhere in prose, so the word alone is not a reader.
const READER_RE = /x-forwarded-for|x-real-ip|cf-connecting-ip|true-client-ip|x-vercel-forwarded-for|x-client-ip|x-cluster-client-ip|fly-client-ip|fastly-client-ip|x-originating-ip|socket\.remoteAddress|connection\.remoteAddress|get\(\s*["'`]forwarded["'`]\s*\)|\[\s*["'`]forwarded["'`]\s*\]|headers\??\.forwarded\b|\brequest\.ip\b|\breq\.ip\b/i;

// The one definition may name these headers anywhere in its file.
const DEFINITION = 'lib/client-ip.js';

// Every OTHER matching line must be listed here, by file AND exact (trimmed)
// line text, with why it is not a reader (review N4: a whole-file exemption
// would let a real reader added later to one of these files pass unseen).
// Editing one of these lines makes the test fail until it is judged again.
const NOT_READER_LINES = [
  ['src/core/payload-library.js', "{ class: 'forwarded', headers: { 'X-Forwarded-For': '127.0.0.1' }, detect: 'spoofed-internal-ip' },", 'scanner payload the auth-bypass probe SENDS to a customer target'],
  ['src/core/payload-library.js', "{ class: 'forwarded', headers: { 'X-Real-IP': '127.0.0.1' }, detect: 'spoofed-internal-ip' },", 'scanner payload it SENDS'],
  ['src/core/payload-library.js', "{ class: 'forwarded', headers: { 'X-Originating-IP': '127.0.0.1' }, detect: 'spoofed-internal-ip' },", 'scanner payload it SENDS'],
  ['src/modules/live-auth-bypass.js', '*   2. Sending AUTH_BYPASS_HEADERS (X-Forwarded-For: 127.0.0.1, X-Admin: true,', 'doc comment describing the probe it sends'],
  ['website/app/lib/pentest/probes.js', '{ name: "X-Forwarded-For", value: "127.0.0.1", payloadClass: "xff-localhost" },', 'pentest probe payload the scanner SENDS'],
  ['website/app/components/howitworks/modules-data.ts', '{ name: "liveAuthBypass", description: "Live authentication bypass probe — tests whether injected headers grant unauthenticated access.", example: "X-Forwarded-For: 127.0.0.1 unlocked /admin without a session" },', 'marketing copy describing the liveAuthBypass module'],
];

function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    if (name === 'node_modules' || name === '.next' || name === 'public' || name.startsWith('.')) continue;
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|js|mjs|cjs|jsx)$/.test(name)) out.push(full);
  }
  return out;
}

/** Every matching line in the scanned roots, as { file, line, text }. */
function readerLines(roots) {
  const hits = [];
  for (const r of roots) {
    const abs = path.join(ROOT, r);
    if (!fs.existsSync(abs)) continue;
    const files = fs.statSync(abs).isDirectory() ? walk(abs) : [abs];
    for (const f of files) {
      const rel = path.relative(ROOT, f).split(path.sep).join('/');
      fs.readFileSync(f, 'utf8').split('\n').forEach((text, i) => {
        if (READER_RE.test(text)) hits.push({ file: rel, line: i + 1, text: text.trim() });
      });
    }
  }
  return hits;
}
const exempt = (h) => h.file === DEFINITION || NOT_READER_LINES.some(([f, t]) => f === h.file && t === h.text);

describe('client-ip — no second reader of the forwarding headers', () => {
  const ROOTS = ['lib', 'src', 'bin', 'scripts', 'website'];

  it('every line that names a client-address header is in the one definition or individually judged', () => {
    const hits = readerLines(ROOTS);
    const unexpected = hits.filter((h) => !exempt(h)).map((h) => `${h.file}:${h.line}: ${h.text}`);
    assert.deepEqual(unexpected, [], 'read the client IP through lib/client-ip.js clientIp()/clientKey() instead');
    assert.ok(hits.some((h) => h.file === DEFINITION), 'control: the walk sees the one definition');
  });

  it('every judged line still exists exactly as judged (no stale exemption)', () => {
    const hits = readerLines(ROOTS);
    for (const [f, t] of NOT_READER_LINES) {
      assert.ok(hits.some((h) => h.file === f && h.text === t), `${f}: "${t.slice(0, 60)}…" no longer matches — remove or re-judge it`);
    }
  });

  it('POSITIVE CONTROL — the pattern catches each reader shape, including Forwarded in every accessor form', () => {
    for (const src of [
      'req.headers.get("x-forwarded-for")?.split(",")[0]',
      "headers.get('X-Real-IP')",
      'h.get("cf-connecting-ip")',
      'getHeader("x-vercel-forwarded-for")',
      'req.socket.remoteAddress',
      'headers.get("forwarded")',
      "headers.get('Forwarded')",
      'req.headers["forwarded"]',
      "req.headers['forwarded']",
      'req.headers.forwarded',
    ]) assert.match(src, READER_RE, src);
    assert.doesNotMatch('const forwarded = true; // forwarded to the worker', READER_RE);
  });

  it('POSITIVE CONTROL — a reader planted in an exempted FILE is still caught (exemptions are per line)', () => {
    const planted = { file: 'src/core/payload-library.js', line: 999, text: "const ip = req.headers['x-forwarded-for'];" };
    assert.match(planted.text, READER_RE);
    assert.equal(exempt(planted), false);
  });
});

describe('client-ip — wiring: every per-IP decision goes through the one definition', () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const IMPORT = /from\s+["']@lib\/client-ip["']|require\(\s*["'](?:\.\/client-ip|@lib\/client-ip)["']\s*\)/;
  // Limits and the lockout key on clientKey (IPv6 /64); records keep the full
  // address from clientIp. The feedback row's ip is the limiter's key on
  // purpose: its Postgres count backs that limiter. (recipes keyed itself with
  // clientKey until 2026-10-27; it now takes a dbLimiter, whose guard keys on
  // clientKey inside lib/rate-limit.js, the first row above.)
  for (const [rel, fn] of [
    ['lib/rate-limit.js', 'clientKey'],
    ['website/app/api/admin/auth/route.ts', 'clientKey'],
    ['website/app/api/admin/auth/route.ts', 'clientIp'],
    ['website/app/lib/secrets/http.ts', 'clientIp'],
    ['website/app/api/auth/password/login/route.ts', 'clientKey'],
    ['website/app/api/feedback/route.ts', 'clientKey'],
    ['website/app/api/finding/dismiss/route.ts', 'clientIp'],
  ]) {
    it(`${rel} takes ${fn} from lib/client-ip`, () => {
      const src = read(rel);
      assert.match(src, IMPORT);
      assert.match(src, new RegExp(`\\b${fn}\\(`));
    });
  }
  it('the admin lockout counts the key and audits the full address', () => {
    const src = read('website/app/api/admin/auth/route.ts');
    assert.match(src, /checkLockout\(key\)/);
    assert.match(src, /recordFailure\(key, userAgent, ip\)/);
    assert.match(src, /recordSuccess\(key, userAgent, ip\)/);
    assert.match(src, /recordLockedRejection\(ip, userAgent\)/);
  });
  it('the deleted duplicates stay deleted', () => {
    assert.doesNotMatch(read('website/app/lib/admin-lockout.ts'), /function\s+clientIp\b/);
    assert.doesNotMatch(read('website/app/lib/finding-feedback-store.ts'), /function\s+clientIp\b/);
    assert.doesNotMatch(read('website/app/lib/password-auth-http.ts'), /function\s+clientIp\b|extractClientIp/);
    assert.doesNotMatch(read('website/app/api/recipes/route.ts'), /function\s+getIp\b/);
    assert.doesNotMatch(read('lib/rate-limit.js'), /function\s+extractClientIp\b|_normaliseIp/);
  });
});

describe('client-ip — configuration is catalogued (names only)', () => {
  const catalogue = require(path.join(ROOT, 'website', 'app', 'lib', 'env-catalogue.js'));
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'client-ip.js'), 'utf8');
  it('every env name the module reads is OPTIONAL in the env catalogue with a why, and documented empty in both .env.example files', () => {
    const names = [...new Set([...src.matchAll(/\benv\.([A-Z_][A-Z0-9_]*)/g)].map((m) => m[1]))].sort();
    assert.deepEqual(names, [TRUSTED_PROXY_CIDRS_ENV, TRUSTED_PROXY_HOPS_ENV].sort(), 'control: the scan sees both reads');
    for (const n of names) {
      assert.ok(catalogue.OPTIONAL.includes(n), `${n} in OPTIONAL`);
      assert.ok(catalogue.OPTIONAL_WHY[n] && catalogue.OPTIONAL_WHY[n].length > 20, `${n} has a why`);
      for (const ex of ['.env.example', 'website/.env.example']) {
        assert.match(fs.readFileSync(path.join(ROOT, ex), 'utf8'), new RegExp(`^${n}=$`, 'm'), `${n}= in ${ex}`);
      }
    }
  });
});
