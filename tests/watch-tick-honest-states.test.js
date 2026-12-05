'use strict';
// The watchdog tick under a spent or hung budget: what it writes, and what it
// must NOT write. Route run for real with injected collaborators; no network,
// no database, no wall clock.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { loadTsRoute, ROOT } = require('./helpers/load-ts-route');
const realCalls = require(path.join(ROOT, 'website/app/lib/watch-tick-calls.js'));
const intelligence = require(path.join(ROOT, 'website/app/lib/watchdog-intelligence.js'));

const WATCH = { id: 7, owner_login: 'o', target_type: 'repo', target: 'o/r', interval_minutes: 5, enabled: true, last_checked_at: null, last_status: 'healthy', last_issue_count: 0, auto_fix_enabled: true };
const FAILING = { totalIssues: 2, status: 'degraded', cut: false, modules: [{ name: 'lint', status: 'failed', details: ['src/a.ts:4: Missing return type'] }] };

async function runTick({ remaining = 50_000, scan = async () => FAILING, fix, inFlight = false, watch = WATCH, serverKey = 'a-server-key', anomalies = [] } = {}) {
  const writes = [];
  const sql = async (strings, ...vals) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    if (/FROM watches WHERE enabled/.test(text)) return [watch];
    if (/INSERT|UPDATE/.test(text)) writes.push({ text, vals });
    return [];
  };
  let fixCalls = 0;
  const calls = {
    ...realCalls,
    createDeadline: ({ totalMs } = {}) => ({ remaining: () => (totalMs ? 56_000 : remaining) }),
    scanRepo: scan,
    scanServer: scan,
    fixRequestInFlight: async () => inFlight,
    requestAutoFix: async () => { fixCalls++; return fix; },
  };
  const route = loadTsRoute('app/api/watches/tick/route.ts', {
    'next/server': { NextResponse: { json: (body, init = {}) => ({ body, status: init.status || 200 }) } },
    '../../../lib/db': { getDb: () => sql },
    '../../../lib/admin-auth': { deriveAdminToken: () => 'tok' },
    '@/app/lib/admin-guard': { requireAdminRouteAsync: async () => null },
    '@/app/lib/site-url': { SITE_URL: 'https://site.example' },
    '@/app/lib/control/stores/heartbeats': { beat: async () => ({ state: 'ok' }) },
    // Ticks do not migrate: the route asserts the console schema read-only before its heartbeat.
    '@/app/lib/control/migrate': { consoleSchemaState: async () => ({ state: 'ok' }) },
    '@/app/lib/engine-models': { CHEAP_MODEL: 'm' },
    '@/app/lib/anthropic-config': { apiUrl: () => 'http://127.0.0.1:9/x', apiVersion: () => 'x' },
    '@/app/lib/server-spend-guard': { checkServerSpend: async () => ({ allowed: true }), recordServerSpend: async () => ({}), describeNotChecked: () => ({ code: 'c', message: 'm' }), AUTOMATIC_CALLER_HEADER: 'x-auto', WATCH_AUTO_FIX_CALLER: 'watch' },
    '@/app/lib/watchdog-intelligence': { detectAnomalies: () => anomalies, diagnoseWatchEvent: async () => ({ ok: false }) },
    '@/app/lib/watch-tick-calls': calls,
    '@/app/lib/gluecron-client': { gluecronWebBase: () => 'x' },
    '@/app/lib/medic/run': { runMedicSweep: async () => ({ ran: true }) },
    '@/app/lib/adoption-retention-job': { runAdoptionRetention: async () => ({ ran: true }) },
    '@/app/lib/mail-transport': { deliver: async () => ({}) },
  });
  process.env.CRON_SECRET = 'sekret';
  process.env.ANTHROPIC_API_KEY = serverKey;
  const res = await route.GET({ headers: { get: (k) => (k.toLowerCase() === 'authorization' ? 'Bearer sekret' : null) } });
  return { res, writes, fixCalls: () => fixCalls };
}
const wrote = (writes, re) => writes.filter((w) => re.test(w.text));

test('a watch reached after the deadline is not written at all and is counted', async () => {
  const { res, writes } = await runTick({ remaining: 0 });
  assert.equal(res.body.unattempted, 1);
  assert.equal(res.body.checked, 0);
  assert.equal(res.body.results[0].outcome, 'not-attempted');
  assert.deepEqual(wrote(writes, /watches|heal_history/), [], 'last_status and last_checked_at stay as they were');
});

test('a call that finds the deadline spent mid-way (notAttempted) writes nothing either', async () => {
  const { res, writes } = await runTick({ scan: async () => ({ notChecked: 'scan/run: tick time budget already spent, not attempted', notAttempted: true }) });
  assert.equal(res.body.unattempted, 1);
  assert.deepEqual(wrote(writes, /heal_history|UPDATE watches/), []);
});

test('control: a scan that timed out (attempted) IS recorded not_checked / unknown', async () => {
  const { res, writes } = await runTick({ scan: async () => ({ notChecked: 'scan/run: no answer within 30000 ms (aborted)' }) });
  assert.equal(res.body.unattempted, 0);
  assert.equal(wrote(writes, /'scan', 'not_checked'/).length, 1);
  assert.equal(wrote(writes, /last_status = 'unknown'/).length, 1);
});

test('fix request that outlives the tick is recorded as requested (in progress), with no pr_url', async () => {
  const { writes, fixCalls } = await runTick({ fix: { notChecked: 'scan/fix: no answer within 25000 ms (aborted)' } });
  assert.equal(fixCalls(), 1);
  const rows = wrote(writes, /'auto_fix_pr'/);
  assert.equal(rows.length, 1);
  assert.match(rows[0].text, /'requested'/);
  assert.doesNotMatch(rows[0].text, /pr_url/);
  assert.equal(wrote(writes, /'auto_fix_pr', 'not_checked'/).length, 0);
});

test('control: a fix that answers in time keeps its success row with pr_url', async () => {
  const { writes } = await runTick({ fix: { status: 200, data: { prUrl: 'https://pr/1', issuesFixed: 2 } } });
  const row = wrote(writes, /'auto_fix_pr'/)[0];
  assert.match(row.text, /pr_url/);
  assert.ok(row.vals.includes('success') && row.vals.includes('https://pr/1'));
});

test('no server AI key (BYOK): no fix is requested and the skips are recorded as not checked, never as failed', async () => {
  const critical = [{ kind: 'down', severity: 'critical', detail: 'x' }];
  const off = await runTick({ serverKey: '', anomalies: critical, fix: { status: 503, data: { error: 'unavailable' } } });
  assert.equal(off.res.status, 200, 'the tick itself is not failed');
  assert.equal(off.fixCalls(), 0);
  for (const re of [/'auto_fix_pr'/, /'diagnosis'/]) {
    const rows = wrote(off.writes, re);
    assert.equal(rows.length, 1, String(re));
    assert.match(rows[0].text, /'skipped'/);
    assert.match(JSON.stringify(rows[0].vals), /not checked: no server AI key/);
  }
  // Control: with a key both run, and neither row says so.
  const on = await runTick({ anomalies: critical, fix: { status: 200, data: { prUrl: 'x' } } });
  assert.equal(on.fixCalls(), 1);
  assert.doesNotMatch(JSON.stringify(on.writes), /no server AI key/);
});

test('a second fix is not requested while an earlier request may still be running', async () => {
  const { writes, fixCalls } = await runTick({ inFlight: true, fix: { status: 200, data: { prUrl: 'x' } } });
  assert.equal(fixCalls(), 0);
  const row = wrote(writes, /'auto_fix_pr'/)[0];
  assert.match(row.text, /'skipped'/);
  assert.match(String(row.vals.find((v) => typeof v === 'string' && v.includes('may still be running'))), /earlier fix request/);
});

test('a fix the deadline never let start is a recorded skip, not requested', async () => {
  const { writes } = await runTick({ fix: { notChecked: 'scan/fix: tick time budget already spent, not attempted', notAttempted: true } });
  assert.match(wrote(writes, /'auto_fix_pr'/)[0].text, /'skipped'/);
});

// fixRequestInFlight against a fake tagged template
test('fixRequestInFlight: true on a row, false on none, and the query is bound to the watch and the 300 s budget', async () => {
  let seen;
  const mk = (rows) => async (strings, ...vals) => { seen = { text: strings.join('?'), vals }; return rows; };
  assert.equal(await realCalls.fixRequestInFlight(mk([{ '?column?': 1 }]), 7), true);
  assert.equal(await realCalls.fixRequestInFlight(mk([]), 7), false);
  assert.deepEqual(seen.vals, [7, 300]);
  assert.match(seen.text, /status = 'requested'/);
});

// the briefing shows `requested` as in progress
test('briefing: requested is its own line, counted neither as opened nor as failed', () => {
  const ev = (status) => ({ action: 'auto_fix_pr', status, watch_id: 1, target: 'o/r', pr_url: null, details: {} });
  const { markdown, stats } = intelligence.composeBriefing({ watches: [], events: [ev('requested')], diagnoses: [] });
  assert.equal(stats.fixesRequested24h, 1);
  assert.equal(stats.prsOpened24h, 0);
  assert.equal(stats.fixesFailed24h, 0);
  assert.match(markdown, /Auto-fix in progress/);
  const none = intelligence.composeBriefing({ watches: [], events: [ev('failed')], diagnoses: [] });
  assert.doesNotMatch(none.markdown, /Auto-fix in progress/);
});

test('the deadline helpers: whole tick sits inside maxDuration 60, medic and retention are capped', () => {
  assert.ok(realCalls.TICK_TOTAL_MS + 4_000 <= 60_000);
  assert.ok(realCalls.MEDIC_CAP_MS < realCalls.TICK_TOTAL_MS - realCalls.TICK_DEADLINE_MS + 1);
  assert.equal(realCalls.FIX_ROUTE_BUDGET_S, 300);
});
