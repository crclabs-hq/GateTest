'use strict';
/**
 * Whole-site probes (ADR-028 section 2.1): every inventory entry the medic is
 * allowed to request is requested over the app's own loopback address, a
 * slice per tick, so the whole inventory is covered once per ~30 minutes
 * without ever exceeding the tick's medic budget.
 *
 * Rules this file keeps (each has a test in tests/medic-site-probes.test.js):
 *   - Only entries classed page / read / mount are requested; `declared` and
 *     `unit` entries are never requested (inventory.js is the one rule).
 *   - The target is loopback only, sent through guardedFetch (the repo's one
 *     outbound helper; `allowPrivateNetwork` is its explicit own-machine
 *     opt-out) and refused here if the base is anything but http loopback.
 *   - No request carries a credential: the headers are fixed in `HEADERS`.
 *   - Three states, each with its reason: pass, fail, not_checked.
 *   - No in-memory state between requests: the cursor and the slice claim
 *     are a medic_controls row, compare-and-set.
 *   - The medic never adds load to a struggling box: `backoffReason`.
 */

const store = require('./store');
const inventory = require('./inventory');
const { QUEUE_STUCK_MINUTES } = require('./cases');

const SLICES_PER_CYCLE = 6;
const CONCURRENCY = 8;
const PROBE_TIMEOUT_MS = 2500;
const SLICE_BUDGET_MS = 4000;
/** A claim not released inside this long is taken as abandoned. */
const CLAIM_HOLD_MS = 15_000;
const BACKOFF_MEDIAN_MS = 1000;
// The marker closes the document, so the whole body is read; the cap only bounds memory.
const MAX_BODY_CHARS = 4_000_000;

/** The only headers a probe sends. No authorization, no cookie, no token. */
const HEADERS = Object.freeze({ 'user-agent': 'gatetest-medic-probe', accept: '*/*' });
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const ERROR_MARKERS = /__next_error__|Application error: a server-side exception|Internal Server Error/;

const verdict = (status, reason, evidence = null) => ({ status, reason, evidence });

function isLoopbackBase(base) {
  try {
    const u = new URL(base);
    return u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

/** One GET to the loopback base. Never throws; every failure is a field. */
function makeRequester({ base, guardedFetch, clock = Date.now }) {
  return async function request(path, { signal, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
    const started = clock();
    const guards = [AbortSignal.timeout(timeoutMs)];
    if (signal) guards.push(signal);
    try {
      const { response } = await guardedFetch(
        `${base}${path}`,
        { method: 'GET', headers: { ...HEADERS }, signal: AbortSignal.any(guards), cache: 'no-store' },
        { allowPrivateNetwork: true, follow: false },
      );
      const text = String(await response.text()).slice(0, MAX_BODY_CHARS);
      return { status: response.status, text, ms: clock() - started };
    } catch (err) {
      const name = err && err.name;
      if (name === 'TimeoutError' || name === 'AbortError') return { timedOut: true, aborted: Boolean(signal && signal.aborted), ms: clock() - started };
      const cause = err && err.cause && err.cause.code;
      return { error: cause || (err instanceof Error ? err.message : String(err)), ms: clock() - started };
    }
  };
}

function judgePage(entry, res) {
  if (!entry.expect.includes(res.status)) return verdict('fail', `HTTP ${res.status}, expected ${entry.expect.join('/')}`, { class: 'wrong-status', status: res.status });
  if (res.status >= 300) return verdict('pass', `HTTP ${res.status} (gated)`, { status: res.status });
  if (ERROR_MARKERS.test(res.text)) return verdict('fail', 'rendered an error boundary', { class: 'error-boundary', status: res.status });
  if (!res.text.includes('</html>')) return verdict('fail', 'no rendered document marker', { class: 'error-boundary', status: res.status });
  return verdict('pass', `HTTP ${res.status}, rendered`, { status: res.status });
}

function judgeRead(entry, res) {
  if (!entry.expect.includes(res.status)) return verdict('fail', `HTTP ${res.status}, expected ${entry.expect.join('/')}`, { class: 'wrong-status', status: res.status });
  if (!entry.jsonKey) return verdict('pass', `HTTP ${res.status}`, { status: res.status });
  let body = null;
  try { body = JSON.parse(res.text); } catch { body = null; }
  if (!body || typeof body !== 'object' || !(entry.jsonKey in body)) {
    return verdict('fail', `answer lacks "${entry.jsonKey}"`, { class: 'wrong-shape', status: res.status });
  }
  return verdict('pass', `HTTP ${res.status}, shape ok`, { status: res.status });
}

/** A mount probe passes only when the route REFUSES an uncredentialed request. */
function judgeMount(entry, res) {
  if (entry.expect.includes(res.status)) return verdict('pass', `refused with ${res.status}`, { status: res.status });
  if (res.status >= 200 && res.status < 400) return verdict('fail', `answered ${res.status} with no credential`, { class: 'guard-missing', status: res.status });
  return verdict('fail', `HTTP ${res.status}, expected a refusal`, { class: 'wrong-status', status: res.status });
}

const JUDGES = { page: judgePage, read: judgeRead, mount: judgeMount };

async function probeEntry(entry, request, signal) {
  const judge = JUDGES[entry.probe];
  if (!judge) return verdict('not_checked', `class ${entry.probe} is never requested`);
  const res = await request(entry.request, { signal });
  if (res.timedOut) return verdict('not_checked', res.aborted ? 'aborted by the tick budget' : `no answer within ${PROBE_TIMEOUT_MS} ms`);
  if (res.error) return verdict('fail', `unreachable: ${res.error}`, { class: 'unreachable' });
  const v = judge(entry, res);
  return { ...v, evidence: { ...v.evidence, ms: res.ms } };
}

/** Walk `entries` with a worker pool; stop pulling at the deadline or an abort. Returns results in dispatch order. */
async function runPool(entries, request, { concurrency = CONCURRENCY, deadlineMs, signal, clock = Date.now }) {
  const results = [];
  let next = 0;
  async function worker() {
    while (next < entries.length && clock() < deadlineMs && !(signal && signal.aborted)) {
      const i = next;
      next += 1;
      results[i] = { entry: entries[i], verdict: await probeEntry(entries[i], request, signal) };
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, entries.length) }, worker));
  return results.filter(Boolean);
}

function median(nums) {
  if (nums.length === 0) return null;
  const s = [...nums].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

/** `cursor:until:medianMs`; anything unreadable starts the rotation over. */
function parseCursor(value) {
  const [c, u, m] = String(value || '').split(':').map((x) => Number(x));
  return { cursor: Number.isInteger(c) && c >= 0 ? c : 0, until: Number.isFinite(u) ? u : 0, medianMs: Number.isFinite(m) ? m : null };
}

async function queueBackoff(sql) {
  try {
    const rows = await sql`
      SELECT EXTRACT(EPOCH FROM (NOW() - MIN(created_at)))::int AS oldest_seconds
      FROM scan_queue WHERE status = 'queued'
    `;
    const oldest = rows.length > 0 ? rows[0].oldest_seconds : null;
    return oldest !== null && oldest !== undefined && oldest > QUEUE_STUCK_MINUTES * 60
      ? `oldest queued scan is ${Math.round(oldest / 60)} min old` : null;
  } catch {
    return null; // the queue:drain case reports an unreadable queue; it is not a reason to stop
  }
}

/** Why NOT to probe this tick, or null. ADR section 2.1 "Back-off under load". */
async function backoffReason(deps, request, previousMedianMs) {
  const queue = await queueBackoff(deps.sql);
  if (queue) return queue;
  const deep = await request('/api/health/deep', { signal: deps.signal });
  if (deep.timedOut || deep.error) return 'deep health did not answer';
  let db = null;
  try { db = JSON.parse(deep.text).checks.db.status; } catch { db = null; }
  if (db !== 'ok') return `deep health reports db ${db || 'unreadable'}`;
  if (previousMedianMs !== null && previousMedianMs > BACKOFF_MEDIAN_MS) return `previous slice median was ${previousMedianMs} ms`;
  return null;
}

async function claimSlice(sql, clock) {
  const current = await store.readControl(sql, store.CONTROL_SITE_CURSOR);
  const state = parseCursor(current);
  if (state.until > clock()) return { claimed: false, reason: 'slice held by another run' };
  const next = `${state.cursor}:${clock() + CLAIM_HOLD_MS}:${state.medianMs === null ? '' : state.medianMs}`;
  const won = await store.casControl(sql, store.CONTROL_SITE_CURSOR, current, next);
  return won ? { claimed: true, ...state } : { claimed: false, reason: 'slice claimed by another run' };
}

function sliceOf(list, cursor, size) {
  const n = list.length;
  return Array.from({ length: Math.min(size, n) }, (_, i) => list[(cursor + i) % n]);
}

async function skip(deps, state, reason) {
  await store.writeControl(deps.sql, store.CONTROL_SITE_LAST, JSON.stringify({ at: deps.now.toISOString(), ran: false, reason }));
  return { ran: false, state, reason };
}

/** One slice. Never throws: any failure is a not_checked with its reason. */
async function runSiteSlice(deps) {
  const clock = deps.clock || Date.now;
  try {
    const inv = deps.inventory || inventory.loadInventory();
    const list = inventory.probeable(inv);
    if (!deps.siteBase || !deps.guardedFetch) return { ran: false, state: 'not_checked', reason: 'no site probe client wired in' };
    if (!isLoopbackBase(deps.siteBase)) return { ran: false, state: 'not_checked', reason: 'probe target is not loopback' };
    if (list.length === 0) return { ran: false, state: 'not_checked', reason: 'inventory has nothing to probe' };
    const claim = await claimSlice(deps.sql, clock);
    if (!claim.claimed) return { ran: false, state: 'not_checked', reason: claim.reason };

    const request = makeRequester({ base: deps.siteBase, guardedFetch: deps.guardedFetch, clock });
    const backoff = await backoffReason(deps, request, claim.medianMs);
    if (backoff) {
      await store.writeControl(deps.sql, store.CONTROL_SITE_CURSOR, `${claim.cursor}:0:${claim.medianMs === null ? '' : claim.medianMs}`);
      return skip(deps, 'not_checked', `backing off, ${backoff}`);
    }
    const started = clock();
    const size = Math.ceil(list.length / SLICES_PER_CYCLE);
    const done = await runPool(sliceOf(list, claim.cursor % list.length, size), request, {
      deadlineMs: started + (deps.siteBudgetMs || SLICE_BUDGET_MS), signal: deps.signal, clock,
    });
    await store.recordSiteVerdicts(deps.sql, done.map((d) => ({ caseId: `${inventory.SITE_ROW_PREFIX}${d.entry.id}`, ...d.verdict })), deps.now);
    const med = median(done.map((d) => d.verdict.evidence && d.verdict.evidence.ms).filter((x) => Number.isFinite(x)));
    await store.writeControl(deps.sql, store.CONTROL_SITE_CURSOR, `${(claim.cursor + done.length) % list.length}:0:${med === null ? '' : med}`);
    const count = (s) => done.filter((d) => d.verdict.status === s).length;
    const summary = { ran: true, planned: size, probed: done.length, ok: count('pass'), failing: count('fail'), notChecked: count('not_checked'), ms: clock() - started, medianMs: med };
    await store.writeControl(deps.sql, store.CONTROL_SITE_LAST, JSON.stringify({ at: deps.now.toISOString(), ...summary }));
    return summary;
  } catch (err) {
    return { ran: false, state: 'not_checked', reason: `site slice errored: ${err instanceof Error ? err.message : String(err)}` };
  }
}

module.exports = {
  SLICES_PER_CYCLE, CONCURRENCY, PROBE_TIMEOUT_MS, SLICE_BUDGET_MS, CLAIM_HOLD_MS, BACKOFF_MEDIAN_MS, HEADERS,
  isLoopbackBase, makeRequester, probeEntry, runPool, backoffReason, parseCursor, runSiteSlice, judgePage, judgeRead, judgeMount,
};
