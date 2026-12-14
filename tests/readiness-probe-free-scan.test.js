'use strict';

/**
 * Free-scan enqueue-and-poll (GT-F.116 / ADR-010 stage 3) tests for the
 * production readiness probe (`src/core/readiness-probe-free-scan.js`).
 *
 * POST /api/scan/preview enqueues and answers 202 { id, pollUrl }, and
 * GET /api/scan/request/:id carries the result. Reading 202 itself as
 * "free scan failed: HTTP 202" held the Estate Probe red with the scan
 * working (issue #32786, run 55d8d21e, 2026-12-13).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');

const { runReadinessProbe } = require('../src/core/readiness-probe');

function stubFetch(routes) {
  return async (url, init = {}) => {
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    const key = `${init.method || 'GET'} ${path}`;
    const hit = routes[key] ?? routes[path];
    if (hit === undefined) {
      return { status: 200, text: async () => '<html>id="pricing"</html>' };
    }
    if (hit.throws) throw new Error(hit.throws);
    return { status: hit.status, text: async () => hit.body ?? '' };
  };
}

const HEALTHY = {
  '/api/platform-status': { status: 200, body: JSON.stringify({ commit: 'abc123def4567', version: '1.60.0' }) },
  '/api/status': { status: 200, body: JSON.stringify({ missing_required: [], missing_important: [] }) },
  '/': { status: 200, body: '<html><section id="pricing"></section></html>' },
  '/billing': { status: 200, body: 'ok' },
  '/checkout': { status: 200, body: 'ok' },
  '/mcp': { status: 200, body: 'ok' },
  'GET /api/watches/tick': { status: 401, body: '' },
  'POST /api/watches/tick': { status: 401, body: '' },
  'GET /api/scan/worker/tick': { status: 401, body: '' },
  'POST /api/scan/worker/tick': { status: 401, body: '' },
  'POST /api/scan/preview': { status: 200, body: JSON.stringify({ ok: true, modules: [{ name: 'secret' }], filesScanned: 42 }) },
};

const run = (routes, extra = {}) =>
  runReadinessProbe({ baseUrl: 'https://example.test', fetchFn: stubFetch(routes), ...extra });

const stepNamed = (report, name) => report.steps.find((s) => s.name === name);

describe('readiness probe — enqueue-and-poll preview (202 + pollUrl)', () => {
  const POLL = '/api/scan/request/req:preview:abc';
  const QUEUED = { status: 202, body: JSON.stringify({ ok: true, state: 'queued', id: 'req:preview:abc', pollUrl: POLL }) };
  const DONE = { status: 200, body: JSON.stringify({ ok: true, state: 'completed', moduleSummary: [{ module: 'a' }, { module: 'b' }], findings: [], total: 0 }) };
  const RUNNING = { status: 200, body: JSON.stringify({ ok: true, state: 'running' }) };

  const pollRun = (pollReplies, extra = {}) => {
    const base = stubFetch({ ...HEALTHY, 'POST /api/scan/preview': QUEUED });
    let polls = 0;
    const fetchFn = async (url, init = {}) => {
      if (url.endsWith(POLL)) {
        const hit = pollReplies[Math.min(polls, pollReplies.length - 1)];
        polls += 1;
        if (hit.throws) throw new Error(hit.throws);
        return { status: hit.status, text: async () => hit.body };
      }
      return base(url, init);
    };
    const slept = [];
    const sleepFn = async (ms) => { slept.push(ms); };
    return runReadinessProbe({ baseUrl: 'https://example.test', fetchFn, sleepFn, ...extra }).then((report) => ({ report, polls: () => polls, slept }));
  };

  it('a 202 that completes on the poll passes, reading the polled result', async () => {
    const { report, polls } = await pollRun([RUNNING, DONE]);
    const step = stepNamed(report, 'product/scan');
    assert.strictEqual(step.ok, true, JSON.stringify(step));
    assert.match(step.detail, /2 module result/);
    assert.strictEqual(polls(), 2);
  });

  it('a polled result that is not_checked (503) stays CRITICAL', async () => {
    const notChecked = { status: 503, body: JSON.stringify({ ok: false, state: 'not_checked', code: 'not_checked', reason: 'busy' }) };
    const { report } = await pollRun([notChecked]);
    const step = stepNamed(report, 'product/scan');
    assert.strictEqual(step.ok, false);
    assert.strictEqual(step.severity, 'critical');
  });

  it('a scan still queued at the poll deadline is CRITICAL, naming the wait, never a pass', async () => {
    const { report, slept } = await pollRun([RUNNING], { scanPollDeadlineMs: 30_000, scanPollIntervalMs: 10_000 });
    const step = stepNamed(report, 'product/scan');
    assert.strictEqual(step.ok, false);
    assert.strictEqual(step.severity, 'critical');
    assert.match(step.detail, /still running after 30s/);
    assert.deepStrictEqual(slept, [10_000, 10_000, 10_000]);
  });

  it('a 202 without a pollUrl is CRITICAL (nothing to read the result from)', async () => {
    const report = await run({ ...HEALTHY, 'POST /api/scan/preview': { status: 202, body: JSON.stringify({ ok: true, state: 'queued' }) } });
    const step = stepNamed(report, 'product/scan');
    assert.strictEqual(step.ok, false);
    assert.strictEqual(step.severity, 'critical');
    assert.match(step.detail, /no pollUrl/);
  });

  it('a network failure while polling pollUrl is CRITICAL', async () => {
    const { report } = await pollRun([{ throws: 'ECONNRESET' }]);
    const step = stepNamed(report, 'product/scan');
    assert.strictEqual(step.ok, false);
    assert.strictEqual(step.severity, 'critical');
    assert.match(step.detail, /free scan result unreachable: ECONNRESET/);
  });
});
