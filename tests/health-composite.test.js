// =============================================================================
// /api/health/deep — the composite readiness verdict can go red (issue #809)
// =============================================================================
// /api/health, /api/v1/health and /health are liveness pings: constant bodies
// that read green through a dead database, a silent queue and a rejected AI
// key (AlecRae, 2026-09-28). website/app/lib/health-composite.js is the pure
// verdict behind the new composite route. This pins:
//
//   1. CONTROL PAIRS — every required sub-check green → ok:true / 200; one
//      required sub-check down → ok:false / 503 naming that check; an
//      optional sub-check that is not configured → still ok:true / 200;
//      unknown → degraded, ok:false, but 200. `ok` is true ONLY when status
//      is "ok" (production answered ok:true while degraded, 2026-10-07).
//   2. NO LEAK — a reason carrying an env var name, hostname, IP, URL or
//      error text is replaced before it ships (same guard as /status).
//   3. NO HANG — a probe that never answers is cut off at its ceiling and
//      reported with the status its caller chose; a throw is not a 500.
//   4. WIRING — the route imports the composer, keeps /api/health a bare
//      liveness ping, and the docs describe the endpoint.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const {
  CHECK_NAMES, REQUIRED_CHECKS, OPTIONAL_CHECKS, STATUSES, HEALTH_TTL_SECONDS, UNKNOWN_DETAIL,
  runCheck, runChecks, composeHealth, httpStatusOf,
} = require('../website/app/lib/health-composite.js');

const green = () => ({
  db: { status: 'ok', latencyMs: 12, reason: 'connected' },
  queue: { status: 'ok', latencyMs: 20, reason: '0 queued, 0 running, none stuck.' },
  ai: { status: 'ok', latencyMs: 8, reason: 'last successful AI call 4 min ago' },
  mail: { status: 'ok', latencyMs: 300, reason: 'mail provider accepted the key' },
  runtime: { status: 'ok', latencyMs: 250, reason: 'runtime worker platform reports healthy' },
});

describe('health-composite: the check roster', () => {
  it('is db, queue, ai, mail, runtime — required + optional partition it exactly', () => {
    assert.deepStrictEqual([...CHECK_NAMES], ['db', 'queue', 'ai', 'mail', 'runtime']);
    assert.deepStrictEqual([...REQUIRED_CHECKS, ...OPTIONAL_CHECKS].sort(), [...CHECK_NAMES].sort());
    assert.deepStrictEqual([...REQUIRED_CHECKS], ['db', 'queue', 'ai']);
    assert.deepStrictEqual([...OPTIONAL_CHECKS], ['mail', 'runtime']);
    assert.ok(STATUSES.includes('not-configured') && STATUSES.includes('down'));
  });
});

describe('health-composite: control pairs', () => {
  it('every sub-check ok → ok:true, status ok, HTTP 200, nothing failing', () => {
    const v = composeHealth(green(), { now: 1_700_000_000_000 });
    assert.strictEqual(v.ok, true);
    assert.strictEqual(v.status, 'ok');
    assert.strictEqual(httpStatusOf(v), 200);
    assert.deepStrictEqual(v.failing, []);
    assert.strictEqual(v.checkedAt, '2023-11-14T22:13:20.000Z');
    assert.strictEqual(v.ttlSeconds, HEALTH_TTL_SECONDS);
    for (const name of CHECK_NAMES) {
      assert.strictEqual(v.checks[name].status, 'ok');
      assert.strictEqual(typeof v.checks[name].latencyMs, 'number');
      assert.strictEqual(typeof v.checks[name].reason, 'string');
      assert.strictEqual(v.checks[name].required, REQUIRED_CHECKS.includes(name));
    }
  });

  for (const name of REQUIRED_CHECKS) {
    it(`required ${name} down → ok:false, HTTP 503, "${name}" named in failing`, () => {
      const results = green();
      results[name] = { status: 'down', latencyMs: 2000, reason: 'connection failed' };
      const v = composeHealth(results);
      assert.strictEqual(v.ok, false);
      assert.strictEqual(v.status, 'down');
      assert.strictEqual(httpStatusOf(v), 503);
      assert.deepStrictEqual(v.failing, [name]);
      assert.strictEqual(v.checks[name].status, 'down');
      assert.strictEqual(v.checks[name].reason, 'connection failed');
    });
  }

  it('a required check reported not-configured is down for readiness (503)', () => {
    const results = green();
    results.db = { status: 'not-configured', reason: 'database not configured' };
    const v = composeHealth(results);
    assert.strictEqual(v.status, 'down');
    assert.strictEqual(httpStatusOf(v), 503);
    assert.deepStrictEqual(v.failing, ['db']);
  });

  for (const name of OPTIONAL_CHECKS) {
    it(`optional ${name} not-configured → still ok:true / 200 and not listed as failing`, () => {
      const results = green();
      results[name] = { status: 'not-configured', latencyMs: 0, reason: 'not configured on this deployment' };
      const v = composeHealth(results);
      assert.strictEqual(v.ok, true);
      assert.strictEqual(v.status, 'ok');
      assert.strictEqual(httpStatusOf(v), 200);
      assert.deepStrictEqual(v.failing, []);
      assert.strictEqual(v.checks[name].status, 'not-configured');
    });

    it(`optional ${name} down → degraded, ok:false, HTTP 200 (never 503 for an augmentation)`, () => {
      const results = green();
      results[name] = { status: 'down', latencyMs: 2500, reason: 'unreachable' };
      const v = composeHealth(results);
      assert.strictEqual(v.ok, false);
      assert.strictEqual(v.status, 'degraded');
      assert.strictEqual(httpStatusOf(v), 200);
      assert.deepStrictEqual(v.failing, [name]);
    });
  }

  it('ai unknown (no call recorded) → degraded, ok:false, HTTP 200 — the issue\'s third control', () => {
    const results = green();
    results.ai = { status: 'unknown', latencyMs: 9, reason: 'no AI call recorded yet' };
    const v = composeHealth(results);
    assert.strictEqual(v.ok, false);
    assert.strictEqual(v.status, 'degraded');
    assert.strictEqual(httpStatusOf(v), 200);
    assert.deepStrictEqual(v.failing, ['ai']);
  });

  it('queue backlog with a draining worker answers 200; a real stall answers 503', () => {
    const { _mappers } = require('../website/app/lib/public-status.js');
    const now = Date.now();
    const stats = { queued: 12, running: 2, done: 0, dead: 0, oldest_queued_age_s: 1000 };
    const toStatus = { operational: 'ok', unknown: 'unknown', degraded: 'degraded', down: 'down' };
    const probe = (lastMs) => {
      const w = _mappers.mapScanWorker({ lastActivityAt: new Date(now - lastMs).toISOString() }, stats, now);
      return { status: toStatus[w.state], latencyMs: 5, reason: w.detail };
    };
    const busy = green();
    busy.queue = probe(30 * 1000);
    assert.strictEqual(busy.queue.status, 'degraded');
    assert.strictEqual(httpStatusOf(composeHealth(busy)), 200);
    const stalled = green();
    stalled.queue = probe(1200 * 1000);
    assert.strictEqual(stalled.queue.status, 'down');
    assert.strictEqual(httpStatusOf(composeHealth(stalled)), 503);
  });

  it('production 2026-10-07: required queue degraded + ai unknown → ok:false, status degraded, HTTP 200', () => {
    // Live body that day: {"ok":true,"status":"degraded","failing":["queue","ai"]}
    // — a monitor reading `.ok` saw green while two REQUIRED checks were not ok.
    const results = green();
    results.queue = { status: 'degraded', latencyMs: 30, reason: '1 scan could not complete after retries' };
    results.ai = { status: 'unknown', latencyMs: 9, reason: 'no AI call recorded yet' };
    const v = composeHealth(results);
    assert.strictEqual(v.status, 'degraded');
    assert.strictEqual(v.ok, false, 'degraded is not ok');
    assert.strictEqual(httpStatusOf(v), 200, 'degraded still answers 200 (docs)');
    assert.deepStrictEqual(v.failing, ['queue', 'ai']);
  });

  it('ok ⇔ status === "ok" across every verdict; HTTP follows status, not ok', () => {
    const cases = [
      green(),
      { ...green(), ai: { status: 'unknown', reason: 'no AI call recorded yet' } },
      { ...green(), mail: { status: 'degraded', reason: 'rate-limited' } },
      { ...green(), runtime: { status: 'not-configured', reason: 'not configured' } },
      { ...green(), db: { status: 'down', reason: 'connection failed' } },
      { ...green(), queue: { status: 'not-configured', reason: 'database not configured' } },
      null,
    ];
    for (const c of cases) {
      const v = composeHealth(c);
      assert.strictEqual(v.ok, v.status === 'ok', `ok=${v.ok} with status=${v.status}`);
      assert.strictEqual(httpStatusOf(v), v.status === 'down' ? 503 : 200);
    }
    // A hand-built verdict cannot buy a 200 with a stray ok:true, or a 503 with ok:false.
    assert.strictEqual(httpStatusOf({ ok: true, status: 'down' }), 503);
    assert.strictEqual(httpStatusOf({ ok: false, status: 'degraded' }), 200);
    assert.strictEqual(httpStatusOf({ ok: true, status: 'SHINY' }), 503);
  });

  it('a required down outranks everything else: db down + ai unknown is down', () => {
    const results = green();
    results.db = { status: 'down', reason: 'connection failed' };
    results.ai = { status: 'unknown', reason: 'no call ledger without a database' };
    const v = composeHealth(results);
    assert.strictEqual(v.status, 'down');
    assert.strictEqual(v.ok, false);
    assert.strictEqual(httpStatusOf(v), 503);
    assert.deepStrictEqual(v.failing, ['db', 'ai']);
  });

  it('a check with no reading is reported unknown, never omitted or fabricated', () => {
    const v = composeHealth({ db: { status: 'ok', reason: 'connected' } });
    for (const name of CHECK_NAMES.filter((n) => n !== 'db')) {
      assert.strictEqual(v.checks[name].status, 'unknown');
      assert.strictEqual(v.checks[name].latencyMs, null);
    }
    assert.strictEqual(v.status, 'degraded');
    assert.strictEqual(httpStatusOf(v), 200);
  });

  it('garbage in → a verdict out (null, a string, an unknown status)', () => {
    for (const bad of [null, undefined, 'x', 42, []]) {
      const v = composeHealth(bad);
      assert.strictEqual(v.status, 'degraded');
      assert.strictEqual(v.ok, false);
      assert.strictEqual(httpStatusOf(v), 200);
    }
    const v = composeHealth({ ...green(), db: { status: 'SHINY', reason: 'x' } });
    assert.strictEqual(v.checks.db.status, 'unknown');
    assert.strictEqual(httpStatusOf(null), 503, 'no verdict is not a 200');
  });
});

describe('health-composite: no internal name leaves the body', () => {
  const hostile = [
    'DATABASE_URL is not set',
    'getaddrinfo ENOTFOUND db.internal.example.com',
    'connect ECONNREFUSED 10.0.1.1:5432',
    'https://api.tallrig.com/api/health/status answered 502',
    'Error: relation "usage_events" does not exist at /opt/gatetest/website/app/lib/db.ts',
    'sk_live_abcdef0123456789 rejected',
  ];
  for (const reason of hostile) {
    it(`replaces "${reason.slice(0, 40)}…"`, () => {
      const v = composeHealth({ ...green(), db: { status: 'down', reason } });
      assert.strictEqual(v.checks.db.reason, UNKNOWN_DETAIL);
      assert.ok(!JSON.stringify(v).includes(reason.split(' ')[0]));
    });
  }
  it('keeps the templated reasons the route writes', () => {
    const v = composeHealth(green());
    assert.strictEqual(v.checks.db.reason, 'connected');
    assert.strictEqual(v.checks.ai.reason, 'last successful AI call 4 min ago');
  });
});

describe('health-composite: runCheck / runChecks never hang, never throw', () => {
  it('a probe that never answers is cut off at its ceiling with the chosen status', async () => {
    const never = () => new Promise(() => {});
    const r = await runCheck(never, { timeoutMs: 40, onTimeout: 'down' });
    assert.strictEqual(r.status, 'down');
    assert.match(r.reason, /no answer within 40 ms/);
    // A timer never fires early (>= 35 of 40 ms); the ceiling is 250x the deadline: it separates "cut off" from "waited on the probe", which load cannot blur.
    assert.ok(r.latencyMs >= 35 && r.latencyMs < 10_000, `latency ${r.latencyMs}`);
  });

  it('a throwing probe becomes the chosen status with a fixed reason — never its message', async () => {
    const boom = async () => { throw new Error('connect ECONNREFUSED 10.0.1.1:5432'); };
    const r = await runCheck(boom, { timeoutMs: 500, onError: 'down' });
    assert.strictEqual(r.status, 'down');
    assert.strictEqual(r.reason, 'check failed');
    assert.ok(!r.reason.includes('10.0.1.1'));
  });

  it('a synchronous throw and a non-function are handled the same way', async () => {
    const r1 = await runCheck(() => { throw new Error('sync'); }, { timeoutMs: 500 });
    assert.strictEqual(r1.status, 'unknown');
    const r2 = await runCheck(null, { timeoutMs: 500 });
    assert.strictEqual(r2.status, 'unknown');
  });

  it('a healthy probe reports ok with a measured latency', async () => {
    const r = await runCheck(async () => ({ status: 'ok', reason: 'connected' }), { timeoutMs: 500 });
    assert.strictEqual(r.status, 'ok');
    assert.strictEqual(r.reason, 'connected');
    assert.strictEqual(typeof r.latencyMs, 'number');
  });

  it('runChecks runs probes in parallel: all three have started before any one has finished', async () => {
    // Ordering, not elapsed time: each probe waits on a gate the test opens, so a runner that
    // awaited them one at a time would have started only the first when the gates are still shut.
    const gates = [];
    let startedCount = 0;
    const gated = () => new Promise((resolve) => { startedCount += 1; gates.push(() => resolve({ status: 'ok', reason: 'connected' })); });
    const pending = runChecks({ db: gated, queue: gated, ai: gated }, { timeouts: { db: 500, queue: 500, ai: 500 } });
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
    assert.strictEqual(startedCount, 3, 'all three probes were started while none had finished');
    gates.forEach((open) => open());
    const out = await pending;
    assert.deepStrictEqual(Object.keys(out), ['db', 'queue', 'ai']);
    assert.strictEqual(out.queue.status, 'ok');
  });

  it('one hung probe does not hold the others: the verdict names it and answers on time', async () => {
    const never = () => new Promise(() => {});
    const fine = async () => ({ status: 'ok', reason: 'connected' });
    const started = Date.now();
    const out = await runChecks(
      { db: fine, queue: fine, ai: fine, mail: fine, runtime: never },
      { timeouts: { runtime: 50 }, onTimeout: { runtime: 'down' } },
    );
    // It answered at all (a probe that never settles would hold it forever; the runner's per-file
    // timeout is the hang guard). The 10 s bound is 200x the 50 ms deadline, so a busy runner
    // cannot trip it; it only separates "gave up at the deadline" from "waited on the hung probe".
    assert.ok(Date.now() - started < 10_000);
    const v = composeHealth(out);
    assert.strictEqual(v.status, 'degraded');
    assert.deepStrictEqual(v.failing, ['runtime']);
    assert.strictEqual(httpStatusOf(v), 200);
  });
});

describe('health-composite: wiring', () => {
  // The probes moved to lib/health-deep.ts (AUDIT-4: platform-status reads the same required checks); the route keeps the handler.
  const route = read('website/app/lib/health-deep.ts') + '\n' + read('website/app/api/health/deep/route.ts');
  const lib = read('website/app/lib/health-composite.js');

  it('GET /api/health/deep composes through the one definition and answers its HTTP status', () => {
    assert.match(route, /require\("@\/app\/lib\/health-composite"\)/);
    assert.match(route, /export async function GET\(/);
    assert.match(route, /composeHealth\(results\)/);
    assert.match(route, /export const composeHealth[^\n]*= composite\.composeHealth/, 'the lib re-exports the ONE composer, not a copy');
    assert.match(route, /status: httpStatusOf\(verdict\)/);
    assert.match(route, /auth-public/, 'a customer monitor polls it credential-free, on purpose');
  });

  it('the route gathers exactly the five sub-checks, each under its own ceiling', () => {
    assert.match(route, /\{ db: probeDb, queue: probeQueue, ai: probeAi, mail: probeMail, runtime: probeRuntime \}/);
    assert.match(route, /timeouts: \{ db: DB_TIMEOUT_MS, queue: DB_TIMEOUT_MS, ai: DB_TIMEOUT_MS, mail: HTTP_TIMEOUT_MS, runtime: HTTP_TIMEOUT_MS \}/);
    for (const c of [/const DB_TIMEOUT_MS = (\d+);/, /const HTTP_TIMEOUT_MS = (\d+);/]) {
      const m = route.match(c);
      assert.ok(m && Number(m[1]) <= 2500, `${c} must keep the route under a 5 s monitor budget`);
    }
  });

  it('an invalid mail key reads as down "rejected the key", not "answered unexpectedly" (Resend: 400 validation_error)', () => {
    // Measured 2026-10-04: GET https://api.resend.com/domains with a bad key
    // answers 400 {"name":"validation_error","message":"API key is invalid"}.
    assert.match(route, /r\.status === 400 && r\.json && r\.json\.name === "validation_error" && \/api key\/i\.test/);
    assert.match(route, /mail provider rejected the key \(invalid API key\)/);
  });

  it('a sending-only mail key reads as ok with its scope named, not down (Resend: 401 restricted_api_key)', () => {
    // Resend error catalog: a key scoped to Sending access answers every
    // non-send endpoint with 401 {"name":"restricted_api_key","message":
    // "This API key is restricted to only send emails"}. Resend resolving
    // the key and naming its scope IS the verification — a dead key answers
    // "API key is invalid" instead (KI #113).
    assert.match(route, /r\.status === 401 && r\.json && r\.json\.name === "restricted_api_key"/);
    assert.match(route, /mail provider accepted the key \(sending-only scope; send endpoint not exercised\)/);
    // The negative control stays: a bare 401/403 without that name is still a rejected key.
    assert.match(route, /if \(r\.status === 401 \|\| r\.status === 403\) return \{ status: "down", reason: "mail provider rejected the key" \};/);
  });

  it('a probe that answers unexpectedly reports the HTTP status it got', () => {
    assert.match(route, /mail provider answered unexpectedly \(HTTP \$\{r\.status\}\)/);
    assert.match(route, /runtime worker platform status not answering \(HTTP \$\{r\.status\}\)/);
  });

  it('the ai reading is the usage ledger, never a live call; the queue reading reuses the /status mappers', () => {
    assert.match(route, /FROM usage_events WHERE ai_calls > 0/);
    assert.ok(!/\/v1\/messages/.test(route), 'no live AI call on a health poll');
    assert.match(route, /_mappers\.mapHostedScans/);
    assert.match(route, /_mappers\.mapScanWorker/);
  });

  it('optional checks answer not-configured rather than down when unset', () => {
    assert.match(route, /status: "not-configured", reason: "no mail provider configured"/);
    assert.match(route, /status: "not-configured", reason: "runtime worker not configured on this deployment"/);
  });

  it('the verdict is cached for the TTL the composer declares', () => {
    assert.match(route, /unstable_cache\(/);
    assert.match(route, /revalidate: composite\.HEALTH_TTL_SECONDS/);
    assert.match(lib, /const HEALTH_TTL_SECONDS = 30;/);
  });

  it('the composer derives ok from status === "ok" — never from "not down"', () => {
    assert.match(lib, /ok: status === 'ok',/);
    assert.ok(!/ok: status !== 'down'/.test(lib), 'the 2026-10-07 rule (degraded read as ok) must not come back');
  });

  it('/api/health stays a bare liveness ping — the container HEALTHCHECK must not restart on a DB blip', () => {
    const liveness = read('website/app/api/health/route.ts');
    assert.match(liveness, /\{ ok: true \}/);
    assert.ok(!/getDb|health-composite/.test(liveness));
  });

  it('nothing customer-visible names the pre-rename platform or an AI vendor', () => {
    const docs = read('docs/api/v1.md');
    const start = docs.indexOf('### `GET /api/health/deep`');
    assert.ok(start > 0, 'the endpoint section exists in docs/api/v1.md');
    const section = docs.slice(start, docs.indexOf('\n### ', start + 1));
    for (const [rel, src] of [['route', route], ['lib', lib], ['docs section', section]]) {
      assert.ok(!/vapron/i.test(src), `${rel} must not say the old platform name`);
      assert.ok(!/anthropic|claude|openai/i.test(src.replace(/ANTHROPIC_API_KEY/g, '')), `${rel} must not name an AI vendor`);
    }
  });

  it('the developer docs describe the endpoint, its sub-checks and the 503 rule', () => {
    const docs = read('docs/api/v1.md');
    assert.match(docs, /GET \/api\/health\/deep/);
    for (const name of CHECK_NAMES) assert.match(docs, new RegExp(`\`${name}\``));
    assert.match(docs, /503/);
    assert.match(docs, /not-configured/);
    assert.match(docs, /`ok` is `true` only when `status` is `ok`/);
    assert.match(docs, /\| `degraded` \| `false` \| 200 \|/);
  });
});
