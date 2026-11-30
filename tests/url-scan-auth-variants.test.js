'use strict';

/**
 * GT-F.43 — every hosted URL-scan variant takes the same per-request session
 * auth as /api/web/scan.
 *
 * Before: only /api/web/scan accepted `auth: { headers, cookie }`. A caller who
 * sent it to /api/web/scan/stream, /api/wp/scan or /api/wp/scan/stream had it
 * silently ignored, so the crawl hit the login wall and the report read as if
 * it covered the logged-in pages (the "reports success while doing nothing"
 * bug, Doctrine #1).
 *
 * Control pairs (Doctrine #3), run against the REAL route handlers with only
 * the network edges replaced (page fetch, TLS probe, engine, rate limiter), so
 * nothing here needs the network:
 *   - no credential     -> the scan runs, authenticatedScan:false, no session
 *                          reaches the engine config (the free/anonymous tier);
 *   - invalid credential -> HTTP 400 with the same message as /api/web/scan,
 *                          and the engine is never started;
 *   - valid credential  -> the scan runs, authenticatedScan:true, the session is
 *                          threaded into modules.liveCrawler, never echoed and
 *                          never logged;
 *   - SSRF target (cloud metadata, loopback) -> refused with the same 400 on
 *                          every variant, with or without a credential, the
 *                          engine is never started.
 * Every case runs on all four routes and is compared against /api/web/scan.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsRoute, ROOT } = require('./helpers/load-ts-route');
const { sanitizeAuth, AUTH_MAX_HEADERS, AUTH_MAX_VALUE_LEN } = require('../website/app/lib/web-scan-auth');
const realSsrf = require('../website/app/lib/ssrf-guard');
const realLiveScan = require('../website/app/lib/live-scan-config');

const ROUTES = [
  { name: 'web/scan (main)', rel: 'app/api/web/scan/route.ts', stream: false, suite: 'web' },
  { name: 'web/scan/stream', rel: 'app/api/web/scan/stream/route.ts', stream: true, suite: 'web' },
  { name: 'wp/scan', rel: 'app/api/wp/scan/route.ts', stream: false, suite: 'wp' },
  { name: 'wp/scan/stream', rel: 'app/api/wp/scan/stream/route.ts', stream: true, suite: 'wp' },
];

const TARGET = 'https://target.example';
const SECRET_COOKIE = 'session=SECRET-COOKIE-VALUE-123';
const SECRET_TOKEN = 'Bearer SECRET-TOKEN-VALUE-456';
const GOOD_AUTH = { headers: { Authorization: SECRET_TOKEN }, cookie: SECRET_COOKIE };

// ── harness ──────────────────────────────────────────────────────────────────

/** What the fake engine saw, reset per call. */
let seen;

class FakeGateTest {
  constructor(root, opts) {
    seen.constructed += 1;
    this.opts = opts;
    this.config = {
      set: (k, v) => { seen.config[k] = v; },
      data: {},
      getSuite: () => [],
    };
    this.registry = { list: () => [] };
  }
  init() { return this; }
  async runSuite(name) {
    seen.suites.push(name);
    return { results: [], gateStatus: 'passed', totalErrors: 0, totalWarnings: 0 };
  }
}

function mocksFor() {
  return {
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
    '@/app/lib/full-report-auth': { resolveFullReportAccess: async () => false, checkFullReportAccessState: async () => ({ access: 'denied', reason: 'no_session' }) },
    // Real guard for anything but the one fixture host, so the SSRF cases
    // exercise the shipped code; the fixture host is accepted without DNS.
    '@/app/lib/ssrf-guard': {
      resolveAndValidateUrl: async (input) => {
        seen.ssrfChecked.push(input);
        if (String(input).startsWith(TARGET)) return { ok: true, url: new URL(input) };
        return realSsrf.resolveAndValidateUrl(input);
      },
    },
    '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
    '@/app/lib/engine-entry-resolver.js': { resolveEngineEntry: () => 'fake-engine' },
    'fake-engine': { GateTest: FakeGateTest },
    // Real wiring of the session onto the engine config; only the page fetch is faked.
    '@/app/lib/live-scan-config': { fetchLivePage: async () => null, applyLiveScanConfig: realLiveScan.applyLiveScanConfig, resolvePageContent: realLiveScan.resolvePageContent },
    '@/app/lib/site-grade-probe': { probeTls: async () => ({ status: 'not-checked', reason: 'test' }) },
    '@/app/lib/reliability/url-prober': { probeUrl: async (args) => { seen.probe.push(args); return { findings: [], durationMs: 1, status: 200 }; } },
    '@/app/lib/web-runtime-gate': {
      gateRuntimeScan: async (args) => {
        seen.runtimeArgs.push(args);
        return { status: 'unavailable', reason: 'not_configured', checked: false, jobId: null, pollUrl: null };
      },
    },
  };
}

function fakeReq(body) {
  return {
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => body,
  };
}

const logged = [];
const realConsole = {};

/** Run one route with one body; returns { status, json } and what the engine saw. */
async function call(route, body) {
  seen = { constructed: 0, suites: [], config: {}, ssrfChecked: [], probe: [], runtimeArgs: [] };
  const { POST } = loadTsRoute(route.rel, mocksFor());
  const res = await POST(fakeReq(body));
  let json;
  if (route.stream) {
    const text = res.status === 200 ? await res.text() : null;
    if (text === null) json = await res.json();
    else {
      const events = [...text.matchAll(/event: (\w[\w:]*)\ndata: (.*)\n\n/g)].map((m) => ({ event: m[1], data: JSON.parse(m[2]) }));
      const complete = events.find((e) => e.event === 'complete');
      const error = events.find((e) => e.event === 'error');
      assert.ok(complete, `stream completed (events: ${events.map((e) => e.event).join(',')}${error ? `; error: ${error.data.error}` : ''})`);
      json = complete.data;
      json.__raw = text;
    }
  } else {
    json = await res.json();
  }
  return { status: res.status, json, seen };
}

before(() => {
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    realConsole[level] = console[level];
    console[level] = (...args) => { logged.push(args.map(String).join(' ')); };
  }
});
after(() => {
  for (const level of Object.keys(realConsole)) console[level] = realConsole[level];
});

// ── the shared validator ─────────────────────────────────────────────────────

describe('sanitizeAuth — the one validator (web-scan-auth.js)', () => {
  it('absent auth is the anonymous scan: null, not an error', () => {
    assert.equal(sanitizeAuth(undefined), null);
    assert.equal(sanitizeAuth(null), null);
    assert.equal(sanitizeAuth({}), null);
  });

  it('accepts headers and a cookie, and returns a copy', () => {
    const out = sanitizeAuth(GOOD_AUTH);
    assert.deepEqual(out, GOOD_AUTH);
    assert.notEqual(out.headers, GOOD_AUTH.headers);
  });

  it('refuses malformed auth rather than scanning unauthenticated', () => {
    const bad = [
      'a string',
      ['array'],
      { headers: 'x' },
      { headers: { 'Bad Name': 'v' } },
      { headers: { Authorization: '' } },
      { headers: { Authorization: 'v\r\nX-Injected: 1' } },
      { headers: { Authorization: 'x'.repeat(AUTH_MAX_VALUE_LEN + 1) } },
      { headers: Object.fromEntries(Array.from({ length: AUTH_MAX_HEADERS + 1 }, (_, i) => [`H${i}`, 'v'])) },
      { cookie: '' },
      { cookie: 'a=1\nb=2' },
      { cookie: 42 },
    ];
    for (const b of bad) assert.ok(sanitizeAuth(b) && 'error' in sanitizeAuth(b), `refused: ${JSON.stringify(b).slice(0, 60)}`);
  });
});

// ── the four routes, same answers ────────────────────────────────────────────

const BAD_BODIES = [
  ['a string', 'not-an-object'],
  ['CR/LF in a header value', { headers: { Authorization: 'v\r\nX-Injected: 1' } }],
  ['CR/LF in the cookie', { cookie: 'a=1\r\nb=2' }],
  ['an invalid header name', { headers: { 'Bad Name': 'v' } }],
];

describe('GT-F.43 — per-request auth parity across the hosted URL-scan routes', () => {
  for (const route of ROUTES) {
    describe(route.name, () => {
      it('no credential: the scan runs, flagged unauthenticated, no session reaches the engine', async () => {
        const r = await call(route, { url: TARGET });
        assert.equal(r.status, 200);
        assert.equal(r.seen.constructed, 1);
        assert.deepEqual(r.seen.suites, [route.suite]);
        assert.equal(r.seen.config['modules.liveCrawler.headers'], undefined);
        assert.equal(r.seen.config['modules.liveCrawler.cookie'], undefined);
        // /api/web/scan carries the honesty flag already; the variants now carry it too.
        assert.equal(r.json.authenticatedScan, false);
        for (const a of r.seen.runtimeArgs) assert.equal(a.auth, undefined);
      });

      it('control: an empty auth object is the same as none', async () => {
        const r = await call(route, { url: TARGET, auth: {} });
        assert.equal(r.status, 200);
        assert.equal(r.json.authenticatedScan, false);
      });

      for (const [label, auth] of BAD_BODIES) {
        it(`invalid credential (${label}): refused with HTTP 400, the engine never starts`, async () => {
          const r = await call(route, { url: TARGET, auth });
          assert.equal(r.status, 400);
          assert.equal(typeof r.json.error, 'string');
          assert.equal(r.seen.constructed, 0);
          assert.deepEqual(r.seen.ssrfChecked, [], 'auth is validated before any target is touched');
          const main = await call(ROUTES[0], { url: TARGET, auth });
          assert.equal(r.status, main.status, 'same status as /api/web/scan');
          assert.equal(r.json.error, main.json.error, 'same message as /api/web/scan');
        });
      }

      it('valid credential: the scan runs, the session is threaded into the crawl, flagged authenticated', async () => {
        const r = await call(route, { url: TARGET, auth: GOOD_AUTH });
        assert.equal(r.status, 200);
        assert.equal(r.seen.constructed, 1);
        assert.deepEqual(r.seen.config['modules.liveCrawler.headers'], GOOD_AUTH.headers);
        assert.equal(r.seen.config['modules.liveCrawler.cookie'], SECRET_COOKIE);
        assert.equal(r.json.authenticatedScan, true);
      });

      it('valid credential is never echoed back and never logged', async () => {
        logged.length = 0;
        const r = await call(route, { url: TARGET, auth: GOOD_AUTH });
        assert.equal(r.status, 200);
        const wire = r.json.__raw || JSON.stringify(r.json);
        assert.ok(!wire.includes('SECRET-COOKIE-VALUE-123'), 'cookie not in the response');
        assert.ok(!wire.includes('SECRET-TOKEN-VALUE-456'), 'token not in the response');
        assert.ok(!logged.join('\n').includes('SECRET-'), 'no auth material in any log line');
      });

      it('valid credential forwarded the same way as /api/web/scan where the route dispatches the runtime pass', async () => {
        const r = await call(route, { url: TARGET, auth: GOOD_AUTH });
        const main = await call(ROUTES[0], { url: TARGET, auth: GOOD_AUTH });
        if (route.name === 'wp/scan') {
          assert.equal(r.seen.runtimeArgs.length, 0, 'wp/scan has no runtime dispatch (unchanged)');
        } else {
          assert.equal(r.seen.runtimeArgs.length, 1);
          assert.deepEqual(r.seen.runtimeArgs[0].auth, main.seen.runtimeArgs[0].auth);
          assert.deepEqual(r.seen.runtimeArgs[0].auth, GOOD_AUTH);
        }
      });

      for (const [label, target] of [
        ['cloud metadata', 'http://169.254.169.254/'],
        ['cloud metadata with a path', 'http://169.254.169.254/latest/meta-data/'],
        ['loopback', 'http://127.0.0.1:3000/'],
        ['localhost', 'http://localhost/'],
        ['a private range', 'http://10.0.0.5/'],
        ['IPv6 loopback', 'http://[::1]/'],
      ]) {
        it(`SSRF target (${label}): refused, with or without a credential, engine never starts`, async () => {
          for (const auth of [undefined, GOOD_AUTH]) {
            const r = await call(route, { url: target, ...(auth ? { auth } : {}) });
            assert.equal(r.status, 400, `${target} refused`);
            assert.match(r.json.error, /blocked|valid public/i);
            assert.equal(r.seen.constructed, 0);
            assert.equal(r.seen.probe.length, 0, 'no probe went out');
            assert.equal(r.seen.ssrfChecked.length, 1, 'the SSRF guard ran');
            const main = await call(ROUTES[0], { url: target, ...(auth ? { auth } : {}) });
            assert.equal(r.status, main.status);
          }
        });
      }

      it('control: the SSRF guard is positive on a public fixture host (the refusals above are not a blanket 400)', async () => {
        const r = await call(route, { url: TARGET });
        assert.equal(r.status, 200);
        assert.equal(r.seen.ssrfChecked.length, 1);
      });
    });
  }
});

// ── one definition, imported (Doctrine #4) ───────────────────────────────────

describe('GT-F.43 — one definition, imported by all four routes', () => {
  for (const route of ROUTES) {
    const src = fs.readFileSync(path.join(ROOT, 'website', route.rel), 'utf8');
    it(`${route.name} imports sanitizeAuth and never redefines it`, () => {
      assert.match(src, /require\("@\/app\/lib\/web-scan-auth"\)/);
      assert.doesNotMatch(src, /function sanitizeAuth|AUTH_MAX_HEADERS|AUTH_HEADER_NAME_RE/);
      assert.match(src, /sanitizeAuth\(body\.auth\)/);
      assert.match(src, /sanitizedAuth && "error" in sanitizedAuth/);
    });
    it(`${route.name} hands the session to applyLiveScanConfig and states authenticatedScan`, () => {
      assert.match(src, /applyLiveScanConfig\(gt,\s*\{\s*targetUrl,\s*livePage,\s*sanitizedAuth\s*\}\)/);
      assert.match(src, /authenticatedScan: Boolean\(sanitizedAuth\)/);
    });
    it(`${route.name} validates the target with the shared SSRF guard`, () => {
      assert.match(src, /require\("@\/app\/lib\/ssrf-guard"\)/);
      assert.match(src, /resolveAndValidateUrl\(/);
    });
    it(`${route.name} validates auth before it validates the target URL`, () => {
      assert.ok(src.indexOf('sanitizeAuth(body.auth)') < src.indexOf('resolveAndValidateUrl('));
    });
  }

  it('control: the shipped validator source has exactly one home', () => {
    const lib = path.join(ROOT, 'website', 'app', 'lib');
    const homes = fs.readdirSync(lib).filter((f) => /\.(js|ts)$/.test(f)
      && /function sanitizeAuth\b/.test(fs.readFileSync(path.join(lib, f), 'utf8')));
    assert.deepEqual(homes, ['web-scan-auth.js']);
  });
});
