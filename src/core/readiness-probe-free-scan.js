'use strict';

/**
 * Free-scan preview probe (`product/scan`) for the production readiness probe.
 *
 * Extracted from `src/core/readiness-probe.js` so the enqueue-and-poll
 * preview check (GT-F.116 / ADR-010 stage 3, issue #32786) lives in a
 * focused, pure module with injected fetch/sleep/step helpers.
 */

// The free preview is enqueue-and-poll (GT-F.116): poll its pollUrl this often, for at most this long.
const SCAN_POLL_INTERVAL_MS = 5_000;
const SCAN_POLL_DEADLINE_MS = 120_000;

const STEP_NAME = 'product/scan';

/**
 * Poll a 202 `{ id, pollUrl }` free-scan preview response until it leaves
 * `queued` / `running` or hits the poll deadline.
 *
 * Returns `{ ok: true, response }` with the terminal HTTP response, or
 * `{ ok: false, step }` with a CRITICAL failure step ready to return.
 */
async function pollQueuedFreeScan({ fetchFn, base, posted, poll = {}, helpers }) {
  const { request, parseJson, fail, CRITICAL } = helpers;
  const queued = parseJson(posted.body);
  const pollUrl = queued && typeof queued.pollUrl === 'string' ? queued.pollUrl : '';
  if (!pollUrl) {
    return {
      ok: false,
      step: fail(STEP_NAME, 'free scan answered 202 with no pollUrl: the result cannot be read', CRITICAL,
        'POST /api/scan/preview must answer 202 { id, pollUrl } (website/app/lib/scan-request-handlers.js).',
        { status: posted.status, body: String(posted.body || '').slice(0, 300) }),
    };
  }

  const intervalMs = poll.intervalMs ?? SCAN_POLL_INTERVAL_MS;
  const deadlineMs = poll.deadlineMs ?? SCAN_POLL_DEADLINE_MS;
  const sleepFn = poll.sleepFn || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const target = /^https?:\/\//.test(pollUrl) ? pollUrl : `${base}${pollUrl}`;

  let r = posted;
  let waited = 0;
  let state = 'queued';
  while (state === 'queued' || state === 'running') {
    if (waited >= deadlineMs) {
      return {
        ok: false,
        step: fail(STEP_NAME, `free scan still ${state} after ${Math.round(deadlineMs / 1000)}s: no result to read`, CRITICAL,
          'A visitor waiting this long sees nothing. Check the scan worker lanes draining scan_queue and /api/scan/worker/tick.',
          { pollUrl }),
      };
    }
    await sleepFn(intervalMs);
    waited += intervalMs;
    r = await request(fetchFn, target);
    if (!r.ok) {
      return {
        ok: false,
        step: fail(STEP_NAME, `free scan result unreachable: ${r.error}`, CRITICAL,
          `The scan was queued but GET ${pollUrl} did not answer.`),
      };
    }
    const polled = parseJson(r.body);
    state = r.status === 200 && polled && typeof polled.state === 'string' ? polled.state : 'answered';
  }
  return { ok: true, response: r };
}

/**
 * Exercise `POST /api/scan/preview` against our own public canary repo,
 * following 202 enqueue-and-poll responses through `pollUrl`, and verify
 * the returned result actually scanned something (honest three-state reporting).
 */
async function checkFreeScanPreview(fetchFn, base, repoUrl, poll = {}, helpers = {}) {
  const { request, parseJson, ok, fail, notChecked, CRITICAL } = helpers;
  const posted = await request(fetchFn, `${base}/api/scan/preview`, {
    method: 'POST',
    json: { repoUrl },
    // A real scan does real work — the 10s default would report our own
    // impatience as an outage.
    timeoutMs: 45_000,
  });

  if (!posted.ok) {
    return fail(STEP_NAME, `free scan unreachable: ${posted.error}`, CRITICAL,
      'The free preview is the top of the funnel. If it does not answer, no visitor can ever become a customer.');
  }

  // GT-F.116 (ADR-010 stage 3): the preview enqueues and answers 202 { id, pollUrl };
  // GET pollUrl carries the result. Reading the 202 itself as the answer held the
  // Estate Probe red with the scan working (issue #32786).
  let r = posted;
  if (posted.status === 202) {
    const polled = await pollQueuedFreeScan({ fetchFn, base, posted, poll, helpers });
    if (!polled.ok) return polled.step;
    r = polled.response;
  }

  const data = parseJson(r.body);
  const excerpt = String(r.body || '').slice(0, 300);
  // The visitor got NOTHING: every scanner slot was held (or the budget was spent), so the preview says not_checked.
  // That is the product failing its funnel, not a quiet probe: CRITICAL, never a pass (doctrine 1).
  if (r.status === 503 && data && data.code === 'not_checked') {
    return fail(STEP_NAME, `free scan not checked: scanners busy (reason: ${data.reason || 'unspecified'})`, CRITICAL,
      'A visitor scanning a public repo is told nothing was scanned. Check the queue drain lanes holding both engine slots (queue scans may use all but one), the box memory plan, and /api/scan/preview timing in the proxy log.',
      { status: r.status, body: excerpt });
  }
  if (r.status === 429 || (data && typeof data.error === 'string' && /rate limit/i.test(data.error))) {
    // Our own per-visitor limiter answered, so NO scan ran: self-inflicted, not an outage, but also not a pass.
    // Reported as NOT CHECKED (a warning), never as a green tick.
    return notChecked(STEP_NAME,
      'free scan not checked: the per-visitor rate limit answered before any scan ran (probe ran too soon after the last one)',
      'Re-run the probe after the limiter window; a 429 proves nothing about whether the scan works.',
      { status: r.status, body: excerpt });
  }
  if (r.status !== 200 || !data) {
    const why = data && data.error ? data.error : `HTTP ${r.status}`;
    return fail(STEP_NAME, `free scan failed: ${why}`, CRITICAL,
      'Run it yourself: POST /api/scan/preview {"repoUrl":"' + repoUrl + '"}. If it reports the repo is empty or unreachable, check config/placeholders above — a dead GitHub credential surfaces here as a lie about the customer\'s repository.',
      { status: r.status, body: excerpt });
  }
  if (data.ok === false) {
    return fail(STEP_NAME, `free scan returned an error: ${data.error || 'unspecified'}`, CRITICAL,
      'The endpoint answered but refused to scan a known-good public repo. This is the exact shape of the 2026-08-16 outage.',
      { body: excerpt });
  }

  // A 200 that says it was cut or not checked is not a pass either (the preview's own `checked` / `partial` fields).
  if (data.checked === 'not_checked') {
    return fail(STEP_NAME, 'free scan returned 200 but reports not_checked: nothing was scanned', CRITICAL,
      'The preview must answer 503 not_checked when it scanned nothing; a 200 with checked:not_checked is the old empty-success shape.',
      { body: excerpt });
  }

  // Answered 200 but found nothing in a repo we know has findings — that is
  // an empty scan dressed as a successful one, which is the failure mode a
  // naive "did it return 200" check would wave through.
  // /api/scan/preview answers { moduleSummary: [...], findings: [...], total }
  // — not { modules, filesScanned }. Reading only the latter made a HEALTHY
  // funnel read as "scanned nothing" the moment it came back (2026-08-18).
  const moduleCount = Array.isArray(data.modules) ? data.modules.length
    : Array.isArray(data.moduleSummary) ? data.moduleSummary.length : 0;
  const fileCount = Number(data.filesScanned || data.files || 0);
  const findingCount = Array.isArray(data.findings) ? data.findings.length : Number(data.total || 0);
  if (moduleCount === 0 && fileCount === 0 && findingCount > 0) {
    return ok(STEP_NAME, `free scan works (${findingCount} finding(s))`);
  }
  if (moduleCount === 0 && fileCount === 0) {
    return fail(STEP_NAME, 'free scan returned 200 but scanned nothing (no modules, no files)', CRITICAL,
      'A scan that reads zero files is a failure wearing a success status code. Check that the git host credential can read the tree.',
      { body: excerpt });
  }
  const cut = data.checked === 'partial' || (data.partial && typeof data.partial === 'object') ? ' — partial: the budget cut the run' : '';
  return ok(STEP_NAME, `free scan works (${moduleCount} module result(s)${fileCount ? `, ${fileCount} files` : ''})${cut}`);
}

module.exports = {
  SCAN_POLL_INTERVAL_MS,
  SCAN_POLL_DEADLINE_MS,
  pollQueuedFreeScan,
  checkFreeScanPreview,
};
