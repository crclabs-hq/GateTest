/**
 * Unit tests for integrations/smoke/empire-smoke.js
 *
 * Run with: node --test tests/empire-smoke.test.js
 *
 * MOVED HERE 2026-08-29, and the move is part of the fix. This file used to
 * sit next to the module in integrations/smoke/, where NOTHING RAN IT: every
 * sweep and every CI job globs `tests/*.test.js`. So the probe rotted for two
 * months behind a test suite that was never executed — the module was
 * invisible AND its tests were invisible. Living in tests/ means the next
 * rename breaks a build instead of waiting to be discovered.
 *
 * All network primitives (fetch, DNS resolve, TLS connect) are injected as
 * mocks; these tests never touch the network.
 *
 * TARGETS CORRECTED 2026-08-29 — and the corrections are what these tests
 * mostly guard. The platform was renamed (Crontech -> Vapron 2026-06-12,
 * Vapron -> Tallrig 2026-09-14); this probe was never updated and, because
 * nothing ever ran it, nothing said so. Three of its five probes could not
 * have passed: hosts that no longer resolved, a homepage keyword naming the
 * old brand, and a health probe demanding `ok:true` from a platform that
 * answers `{"status":"ok","checks":[...]}` — right host, still red.
 *
 * A probe nobody runs is worse than no probe: it rots in place and you find
 * out the day you need it. Hence the assertions below on BOTH health-payload
 * shapes and on the brand keyword.
 *
 * 2026-10-07: the `crontech-redirect` probe and its tests were removed.
 * Reason: crontech.ai retired (Craig, 2026-10-07). The test below now pins
 * that no probe targets a retired platform domain at all.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  runEmpireSmoke,
  probeApiHealth,
  probePlatformStatus,
  DEFAULT_URLS,
  SLOW_MS,
  DEFAULT_TIMEOUT_MS,
} = require('../integrations/smoke/empire-smoke');

/**
 * Build a mock fetch that dispatches on URL prefix. Responses are plain
 * objects shaped like the subset of the Fetch Response contract our probes
 * actually consume.
 */
function makeFetch(responses) {
  return async (url) => {
    // An exact URL wins over a shorter prefix: 'https://tallrig.com/api/health'
    // is a prefix of '.../api/health/status', which has its own handler.
    if (Object.prototype.hasOwnProperty.call(responses, url)) return responses[url]();
    for (const [prefix, builder] of Object.entries(responses)) {
      if (url.startsWith(prefix)) {
        return builder();
      }
    }
    throw new Error(`mock fetch: no handler for ${url}`);
  };
}

function okText(body, { httpVersion = '2.0' } = {}) {
  return {
    status: 200,
    httpVersion,
    text: async () => body,
    headers: { get: () => null },
  };
}

function okJson(obj) {
  return {
    status: 200,
    httpVersion: '2.0',
    json: async () => obj,
    headers: { get: () => null },
  };
}

function status(code) {
  return {
    status: code,
    httpVersion: '2.0',
    text: async () => '',
    json: async () => ({}),
    headers: { get: () => null },
  };
}

// A resolve() that always succeeds (apex DNS exists).
const resolveOk = async () => ['1.2.3.4'];

// A resolve() that simulates NXDOMAIN.
const resolveNxdomain = async () => {
  const err = new Error('ENOTFOUND gluecron.com');
  err.code = 'ENOTFOUND';
  throw err;
};

// Build a TLS mock that reports a cert expiring N days from now.
function tlsConnectInDays(days) {
  return async () => {
    const notAfter = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    return { valid_to: notAfter.toUTCString() };
  };
}

/** The all-healthy world, mirroring what the live estate actually returns. */
function healthyFetch(overrides = {}) {
  return makeFetch(
    Object.assign(
      {
        'https://tallrig.com/api/health': () =>
          okJson({ status: 'ok', checks: [{ name: 'database', ok: true }] }),
        'https://api.tallrig.com/api/health': () =>
          okJson({ status: 'ok', checks: [{ name: 'database', ok: true }] }),
        // Measured 2026-10-08 (the shape, not the timestamp).
        'https://tallrig.com/api/platform-status': () =>
          okJson({ product: 'tallrig', version: 'dev', commit: '7f3ec48', healthy: true }),
        'https://tallrig.com/': () => okText('<html>Welcome to Tallrig</html>'),
        'https://gluecron.com/api/platform-status': () =>
          okJson({ product: 'gluecron', healthy: true, commit: 'unknown' }),
        'https://gluecron.com/': () => okText('<html>Gluecron</html>'),
        'https://gatetest.io/api/platform-status': () =>
          okJson({ product: 'gatetest', healthy: true, commit: '37d3ba20596eac' }),
      },
      overrides
    )
  );
}

function run(overrides = {}, opts = {}) {
  return runEmpireSmoke({
    fetch: healthyFetch(overrides),
    resolve: opts.resolve || resolveOk,
    tlsConnect: opts.tlsConnect || tlsConnectInDays(90),
    timeoutMs: 1000,
    ...(opts.urls ? { urls: opts.urls } : {}),
  });
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

test('all probes pass -> green', async () => {
  const report = await run();
  assert.equal(report.status, 'green', JSON.stringify(report.probes, null, 2));
  assert.equal(report.probes.length, 7);
  assert.ok(report.probes.every((p) => p.status === 'pass'));
});

test('a dead host -> red', async () => {
  const report = await run({ 'https://api.tallrig.com/api/health': () => status(503) });
  assert.equal(report.status, 'red');
  const probe = report.probes.find((p) => p.name === 'platform-api-health');
  assert.equal(probe.status, 'fail');
});

test('gluecron apex NXDOMAIN -> skip (soft info), overall still green', async () => {
  const report = await run({}, { resolve: resolveNxdomain });
  const apex = report.probes.find((p) => p.name === 'gluecron-apex');
  assert.equal(apex.status, 'skip');
  assert.equal(report.status, 'green', 'a skip must not degrade the rollup');
});

test('cert expiring inside the warning window -> warn -> yellow', async () => {
  const report = await run({}, { tlsConnect: tlsConnectInDays(7) });
  assert.equal(report.status, 'yellow');
  // The exact day count is floor()'d against elapsed ms, so 7 can render as
  // 6 — pin the behaviour (a warning inside the window), not the rounding.
  assert.match(report.probes.find((p) => p.name === 'cert-platform').detail, /expires in \d+d/);
});

test('an already-expired cert fails rather than warns', async () => {
  const report = await run({}, { tlsConnect: tlsConnectInDays(-3) });
  assert.equal(report.status, 'red');
  assert.match(report.probes.find((p) => p.name === 'cert-platform').detail, /expired/);
});

test('markdown report shape includes table header and all probes', async () => {
  const report = await run();
  assert.match(report.markdown, /\| Probe \| Status \| Latency \| Detail \|/);
  for (const p of report.probes) {
    assert.ok(report.markdown.includes(p.name), `markdown missing ${p.name}`);
  }
});

// ---------------------------------------------------------------------------
// SLOW IS NOT DOWN
//
// Measured 2026-08-29: the platform's 365KB homepage (pre-rename host) took 1.5s / 9.2s / 19.8s
// from a New Zealand dev box and ~300ms from a GitHub runner — the same page,
// the same minute, with TTFB fast (0.5-3.7s) in both. The server answers
// promptly; bulk transfer over one network path drags.
//
// So under the original 5s hard timeout, a perfectly healthy site read as
// FAIL depending only on WHERE you probed from. Latency belongs to the path
// as much as the server and must not mean "outage" — a monitor that cries
// wolf gets muted, and a muted monitor protects nobody.
// ---------------------------------------------------------------------------

test('a successful but slow probe warns instead of passing', async () => {
  const slowFetch = async (url) => {
    await new Promise((r) => setTimeout(r, 60));
    return healthyFetch()(url);
  };
  const report = await runEmpireSmoke({
    fetch: slowFetch,
    resolve: resolveOk,
    tlsConnect: tlsConnectInDays(90),
    timeoutMs: 2000,
    slowMs: 30, // everything is "slow" at this budget
  });
  assert.equal(report.status, 'yellow');
  // cert-platform goes through the TLS mock, not fetch, so it is not delayed
  // and legitimately still passes — every fetch-backed probe must warn.
  const fetchBacked = report.probes.filter((p) => p.name !== 'cert-platform');
  assert.ok(
    fetchBacked.every((p) => p.status === 'warn'),
    JSON.stringify(report.probes.map((p) => [p.name, p.status]))
  );
  assert.match(report.probes[0].detail, /slow: \d+ms > 30ms/);
});

test('slow does not mask a real failure', async () => {
  // A failing probe stays red no matter how the latency budget is set.
  const report = await runEmpireSmoke({
    fetch: healthyFetch({ 'https://api.tallrig.com/api/health': () => status(500) }),
    resolve: resolveOk,
    tlsConnect: tlsConnectInDays(90),
    timeoutMs: 2000,
    slowMs: 1,
  });
  assert.equal(report.status, 'red');
  assert.equal(report.probes.find((p) => p.name === 'platform-api-health').status, 'fail');
});

test('the hard timeout is well above the slow budget', () => {
  // If these ever cross, "slow" becomes unreachable and every slow site is
  // reported as down again — the exact bug this split fixed.
  assert.ok(
    DEFAULT_TIMEOUT_MS > SLOW_MS * 2,
    `hard timeout ${DEFAULT_TIMEOUT_MS}ms must leave room above the ${SLOW_MS}ms slow budget`
  );
});

// ---------------------------------------------------------------------------
// THE RENAME — the reason this file was wrong for two months.
// ---------------------------------------------------------------------------

test('no probe targets the retired crontech.ai domain', () => {
  // crontech.ai retired (Craig, 2026-10-07). The redirect probe that used to
  // be the one legitimate crontech reference is gone. (vapron.ai is a live
  // legacy alias, not retired; the probes simply use the current names.)
  const targets = Object.entries(DEFAULT_URLS)
    .filter(([, v]) => typeof v === 'string' && /crontech/i.test(v));
  assert.deepEqual(targets.map(([k]) => k), []);
});

test('the crontech-redirect probe is gone from the report', async () => {
  const report = await run();
  assert.equal(report.probes.find((p) => p.name === 'crontech-redirect'), undefined);
  assert.deepEqual(
    report.probes.map((p) => p.name),
    ['platform-home', 'platform-api-health', 'platform-status', 'gluecron-apex', 'gluecron-status', 'gatetest-status', 'cert-platform'],
  );
});

test('the homepage keyword matches the CURRENT brand, not the old one', async () => {
  // The exact stale-target failure: a healthy site whose body says "Vapron"
  // was failed for not saying "Crontech".
  const report = await run({ 'https://tallrig.com/': () => okText('<html>Welcome to Tallrig</html>') });
  assert.equal(report.probes.find((p) => p.name === 'platform-home').status, 'pass');

  // Negative control: a parked page or misrouted vhost is still caught.
  const parked = await run({ 'https://tallrig.com/': () => okText('<html>Default Web Page</html>') });
  assert.equal(parked.probes.find((p) => p.name === 'platform-home').status, 'fail');

  // And the PREVIOUS brand is not the current one: tallrig.com's body has no
  // "vapron" in it (measured 2026-09-15), so a page that only says the old
  // name is a misrouted vhost, not a healthy platform.
  const oldBrand = await run({ 'https://tallrig.com/': () => okText('<html>Welcome to Vapron</html>') });
  const oldProbe = oldBrand.probes.find((p) => p.name === 'platform-home');
  assert.equal(oldProbe.status, 'fail');
  assert.match(oldProbe.detail, /missing "Tallrig"/);
});

// ---------------------------------------------------------------------------
// Health payload shapes — both are in use across the estate.
// ---------------------------------------------------------------------------

test('probeApiHealth accepts BOTH {status:"ok"} and {ok:true}', async () => {
  const shapes = [{ status: 'ok' }, { ok: true }, { healthy: true }];
  for (const body of shapes) {
    const res = await probeApiHealth(makeFetch({ 'https://x/': () => okJson(body) }), 'https://x/');
    assert.equal(res.status, 'pass', JSON.stringify(body));
  }
});

test('probeApiHealth rejects a payload that claims nothing', async () => {
  const res = await probeApiHealth(
    makeFetch({ 'https://x/': () => okJson({ status: 'degraded' }) }),
    'https://x/'
  );
  assert.equal(res.status, 'fail');
});

test('a failing subcheck degrades to warn, not pass', async () => {
  // The service answers, but its database is down. Neither green nor red.
  const res = await probeApiHealth(
    makeFetch({
      'https://x/': () => okJson({ status: 'ok', checks: [{ name: 'database', ok: false }] }),
    }),
    'https://x/'
  );
  assert.equal(res.status, 'warn');
  assert.match(res.detail, /database/);
});

// ---------------------------------------------------------------------------
// platform-status contract
// ---------------------------------------------------------------------------

test('the platform is probed through the shared /api/platform-status contract (2026-10-08)', async () => {
  const platform = require('../website/app/lib/platform-config');
  assert.equal(DEFAULT_URLS.platformStatus, platform.platformStatusUrl());
  assert.equal(DEFAULT_URLS.platformStatus, 'https://tallrig.com/api/platform-status');
  const report = await run();
  const probe = report.probes.find((p) => p.name === 'platform-status');
  assert.equal(probe.status, 'pass', probe.detail);
  assert.match(probe.detail, /healthy @ 7f3ec48/);

  const degraded = await run({ 'https://tallrig.com/api/platform-status': () => okJson({ product: 'tallrig', healthy: false, commit: '7f3ec48' }) });
  assert.equal(degraded.probes.find((p) => p.name === 'platform-status').status, 'fail');
  assert.equal(degraded.status, 'red');
});

test('platform-status reads `overall` when an override points at /api/health/status', async () => {
  const ok = await probePlatformStatus(makeFetch({ 'https://x/': () => okJson({ overall: 'ok', checks: [] }) }), 'https://x/');
  assert.equal(ok.status, 'pass');
  const bad = await probePlatformStatus(makeFetch({ 'https://x/': () => okJson({ overall: 'degraded', checks: [] }) }), 'https://x/');
  assert.equal(bad.status, 'fail');
  assert.match(bad.detail, /overall=degraded/);
  // The boolean wins when both are present.
  const both = await probePlatformStatus(makeFetch({ 'https://x/': () => okJson({ healthy: false, overall: 'ok' }) }), 'https://x/');
  assert.equal(both.status, 'fail');
});

// 2026-11-17: Tallrig said healthy:false for 24 h while every check it ran
// passed; the only cause was stripe "unknown" (no key set, pre-launch).
// Unverified is yellow and names the cause; anything observed broken, or a
// cause list nobody can read, stays red.
function healthStatus(cause, ageMs = 0) {
  return () => okJson({
    timestamp: new Date(Date.now() - ageMs).toISOString(),
    overall: 'degraded',
    checks: [{ name: 'stripe', ok: false }],
    cause,
  });
}

test('platform-status: healthy:false with only unverified causes warns, naming them', async () => {
  const report = await run({
    'https://tallrig.com/api/platform-status': () => okJson({ product: 'tallrig', healthy: false, commit: 'b98d3f8' }),
    'https://tallrig.com/api/health/status': healthStatus([{ name: 'stripe', status: 'unknown', summary: 'state unverified' }]),
  });
  const probe = report.probes.find((p) => p.name === 'platform-status');
  assert.equal(probe.status, 'warn', probe.detail);
  assert.match(probe.detail, /unverified stripe/);
  assert.equal(report.status, 'yellow');
});

test('platform-status: any degraded or down cause stays red', async () => {
  for (const status of ['degraded', 'down']) {
    const report = await run({
      'https://tallrig.com/api/platform-status': () => okJson({ product: 'tallrig', healthy: false, commit: 'b98d3f8' }),
      'https://tallrig.com/api/health/status': healthStatus([
        { name: 'stripe', status: 'unknown', summary: 'state unverified' },
        { name: 'database', status, summary: 'x' },
      ]),
    });
    assert.equal(report.probes.find((p) => p.name === 'platform-status').status, 'fail', status);
    assert.equal(report.status, 'red');
  }
});

test('platform-status: an unreadable, empty or stale cause list stays red', async () => {
  const unverified = [{ name: 'stripe', status: 'unknown' }];
  const cases = {
    'no causes': healthStatus([]),
    'cause missing': () => okJson({ timestamp: new Date().toISOString(), overall: 'degraded' }),
    'stale snapshot': healthStatus(unverified, 10 * 60 * 1000),
    'no timestamp': () => okJson({ overall: 'degraded', cause: unverified }),
    'http 503': () => ({ status: 503, json: async () => ({}), headers: { get: () => null } }),
    'bad json': () => ({ status: 200, json: async () => { throw new Error('bad'); }, headers: { get: () => null } }),
    'network error': () => { throw new Error('ECONNRESET'); },
  };
  for (const [name, builder] of Object.entries(cases)) {
    const report = await run({
      'https://tallrig.com/api/platform-status': () => okJson({ product: 'tallrig', healthy: false, commit: 'b98d3f8' }),
      'https://tallrig.com/api/health/status': builder,
    });
    assert.equal(report.probes.find((p) => p.name === 'platform-status').status, 'fail', name);
  }
});

test('platform-status: the cause lookup targets the platform\'s /api/health/status', () => {
  assert.equal(DEFAULT_URLS.platformCauses, 'https://tallrig.com/api/health/status');
});

test('platform-status requires healthy:true', async () => {
  const res = await probePlatformStatus(
    makeFetch({ 'https://x/': () => okJson({ healthy: false }) }),
    'https://x/'
  );
  assert.equal(res.status, 'fail');
});

// Issue #22082 and its repeats: the Empire red said only "healthy=false",
// so each repair issue had to re-measure production to learn why. The
// platform-status contract publishes `healthReasons`; a red names them.
test('platform-status: a red names the healthReasons the platform published', async () => {
  const res = await probePlatformStatus(
    makeFetch({ 'https://x/': () => okJson({ healthy: false, healthReasons: ['deep_queue_not_ok', 'backups_stale'] }) }),
    'https://x/'
  );
  assert.equal(res.status, 'fail');
  assert.equal(res.detail, 'healthy=false (reasons: deep_queue_not_ok, backups_stale)');
});

test('platform-status: no usable healthReasons leaves the red detail unchanged', async () => {
  for (const healthReasons of [undefined, [], 'deep_queue_not_ok', [42, null, ''], [{ name: 'x' }]]) {
    const res = await probePlatformStatus(
      makeFetch({ 'https://x/': () => okJson({ healthy: false, healthReasons }) }),
      'https://x/'
    );
    assert.equal(res.status, 'fail');
    assert.equal(res.detail, 'healthy=false', `healthReasons=${JSON.stringify(healthReasons)}`);
  }
});

test('a deployment that cannot name its own commit warns (KI #79 class)', async () => {
  // Healthy, serving traffic, and nobody can tell what build it is.
  const res = await probePlatformStatus(
    makeFetch({ 'https://x/': () => okJson({ healthy: true, commit: 'unknown' }) }),
    'https://x/',
    { requireCommit: true }
  );
  assert.equal(res.status, 'warn');
  assert.match(res.detail, /unknown/);
});

test('requireCommit is off by default, so a known-open gap is not noise', async () => {
  // Gluecron reports commit "unknown" today (KI #81). That is tracked there;
  // failing this probe on it every run would train everyone to ignore it.
  const res = await probePlatformStatus(
    makeFetch({ 'https://x/': () => okJson({ healthy: true, commit: 'unknown' }) }),
    'https://x/'
  );
  assert.equal(res.status, 'pass');
});
