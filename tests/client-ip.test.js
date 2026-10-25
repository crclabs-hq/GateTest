'use strict';

// CLIENT IP — the one definition (lib/client-ip.js) and the guard that keeps
// it the only one.
//
// The defect (2026-10-25): five readers took the FIRST X-Forwarded-For entry,
// which the client writes. `X-Forwarded-For: 1.2.3.4` moved every per-IP key:
// rate limits, admin lockout, password sign-in throttling, finding feedback,
// recipes. Production has ONE proxy in front of the app (coolify-proxy,
// Traefik v3.6 — docs/deploy/PULL-DEPLOY.md "The real front door"); Cloudflare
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
  clientIp, normaliseIp, parseCidr, resolveTrustConfig,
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
    assert.deepEqual(resolveTrustConfig({}), { mode: 'hops', hops: 1, problems: [] });
    assert.equal(resolveTrustConfig({ [TRUSTED_PROXY_HOPS_ENV]: '  ' }).hops, 1);
    assert.equal(clientIp(req('9.9.9.9, 8.8.8.8')), '8.8.8.8', 'no options → process.env (the suite does not set the vars)');
  });
});

describe('client-ip — the hop count picks the right position (0 / 1 / 2)', () => {
  const chain = '192.0.2.1, 198.51.100.2, 203.0.113.3';
  it('0 hops ignores the header: socket peer, else unknown', () => {
    assert.equal(clientIp(req(chain), HOPS(0)), UNKNOWN_CLIENT_IP);
    assert.equal(clientIp(req(chain), { ...HOPS(0), remoteAddress: '10.0.1.1' }), '10.0.1.1');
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
      for (const bad of ['-1', 'two', '1.5', '17', '999']) {
        _resetForTests();
        const cfg = resolveTrustConfig({ [TRUSTED_PROXY_HOPS_ENV]: bad });
        assert.equal(cfg.hops, 1, bad);
        assert.equal(cfg.problems.length, 1, bad);
      }
    } finally { console.warn = orig; }
    assert.ok(lines.length >= 5 && lines.every((l) => l.includes(TRUSTED_PROXY_HOPS_ENV)));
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
  it('every entry ours → the furthest one; a direct untrusted socket peer cannot vouch for a header', () => {
    assert.equal(clientIp(req('10.9.9.9, 10.0.0.1'), CIDRS(ours)), '10.9.9.9');
    assert.equal(clientIp(req('1.2.3.4'), { ...CIDRS(ours), remoteAddress: OTHER }), OTHER);
    assert.equal(clientIp(req(`1.2.3.4, ${REAL}`), { ...CIDRS(ours), remoteAddress: '10.0.1.1' }), REAL);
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

// ─── The guard: one reader ───────────────────────────────────────────────────

// Header names and accessors that carry a client address. Anything that reads
// one of them outside lib/client-ip.js is a second definition of "the client".
const READER_RE = /x-forwarded-for|x-real-ip|cf-connecting-ip|true-client-ip|x-vercel-forwarded-for|x-client-ip|x-cluster-client-ip|fly-client-ip|fastly-client-ip|x-originating-ip|socket\.remoteAddress|connection\.remoteAddress|get\(\s*["'`]forwarded["'`]\s*\)|\brequest\.ip\b|\breq\.ip\b/i;

// Files judged NOT to be readers (each line says why). Nothing else may match.
const NOT_READERS = new Map([
  ['lib/client-ip.js', 'the one definition'],
  ['src/core/payload-library.js', 'scanner payloads: headers the auth-bypass probes SEND to a customer target'],
  ['src/modules/live-auth-bypass.js', 'scanner rule: a doc comment describing the probe it sends'],
  ['website/app/lib/pentest/probes.js', 'pentest probe payloads the scanner SENDS to a customer target'],
  ['website/app/components/howitworks/modules-data.ts', 'marketing copy describing the liveAuthBypass module'],
]);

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

function readersIn(roots) {
  const hits = [];
  for (const r of roots) {
    const abs = path.join(ROOT, r);
    if (!fs.existsSync(abs)) continue;
    const files = fs.statSync(abs).isDirectory() ? walk(abs) : [abs];
    for (const f of files) {
      if (READER_RE.test(fs.readFileSync(f, 'utf8'))) hits.push(path.relative(ROOT, f).split(path.sep).join('/'));
    }
  }
  return hits.sort();
}

describe('client-ip — no second reader of the forwarding headers', () => {
  const ROOTS = ['lib', 'src', 'bin', 'scripts', 'website'];

  it('every file that names a client-address header is the one definition or a judged non-reader', () => {
    const hits = readersIn(ROOTS);
    const unexpected = hits.filter((f) => !NOT_READERS.has(f));
    assert.deepEqual(unexpected, [], 'read the client IP through lib/client-ip.js clientIp() instead');
    assert.ok(hits.includes('lib/client-ip.js'), 'control: the walk sees the one definition');
  });

  it('the allowlist has no stale entry', () => {
    const hits = new Set(readersIn(ROOTS));
    for (const f of NOT_READERS.keys()) assert.ok(hits.has(f), `${f} no longer matches — remove it from NOT_READERS`);
  });

  it('POSITIVE CONTROL — the pattern catches each shape the old readers used', () => {
    for (const src of [
      'req.headers.get("x-forwarded-for")?.split(",")[0]',
      "headers.get('X-Real-IP')",
      'h.get("cf-connecting-ip")',
      'getHeader("x-vercel-forwarded-for")',
      'req.socket.remoteAddress',
      'headers.get("forwarded")',
    ]) assert.match(src, READER_RE, src);
    assert.doesNotMatch('const forwarded = true; // forwarded to the worker', READER_RE);
  });
});

describe('client-ip — wiring: every per-IP decision goes through the one definition', () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const IMPORT = /from\s+["']@lib\/client-ip["']|require\(\s*["'](?:\.\/client-ip|@lib\/client-ip)["']\s*\)/;
  for (const rel of [
    'lib/rate-limit.js',
    'website/app/api/admin/auth/route.ts',
    'website/app/lib/secrets/http.ts',
    'website/app/api/auth/password/login/route.ts',
    'website/app/api/feedback/route.ts',
    'website/app/api/finding/dismiss/route.ts',
    'website/app/api/recipes/route.ts',
  ]) {
    it(`${rel} takes clientIp from lib/client-ip`, () => {
      const src = read(rel);
      assert.match(src, IMPORT);
      assert.match(src, /\bclientIp\(/);
    });
  }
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
