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
 *   - The medic never adds load to a struggling box: `decide` (live signals every tick, the stored measurement expiring through a canary).
 */

const store = require('./store');
const inventory = require('./inventory');
const { QUEUE_STUCK_MINUTES } = require('./cases');

const { MEDIC_CAP_MS } = require('../watch-tick-calls');

const SLICES_PER_CYCLE = 6;
const CONCURRENCY = 8;
const PROBE_TIMEOUT_MS = 2500;
const SLICE_BUDGET_MS = 4000;
/** Kept free of the cap for the verdict write and the cursor release. */
const WRITE_MARGIN_MS = 500;
/**
 * The worst case, stated: a slice's last request may START at `deadline` and
 * runs at most PROBE_TIMEOUT_MS, where
 *   deadline = min(start + SLICE_BUDGET_MS, sweepStart + MEDIC_CAP_MS - WRITE_MARGIN_MS - PROBE_TIMEOUT_MS)
 * (the deep-health check runs before the pool and takes at most PROBE_TIMEOUT_MS,
 * and the deadline is computed AFTER it). So the slice ends by
 * sweepStart + MEDIC_CAP_MS - WRITE_MARGIN_MS whatever the cases sweep cost
 * and however many probes hang. tests/medic-site-probes.test.js asserts it.
 * A slice with no time left says so and probes nothing.
 */
/**
 * A back-off from the box's OWN last measurement (median or timeout share) must
 * expire and re-measure, or one stall disables site monitoring until someone
 * edits the row. After such a back-off the next eligible tick runs a CANARY:
 * CANARY_PROBES probes, one at a time, from the cursor, inside the same time
 * bound. Its result REPLACES the stored measurement: healthy, and the next tick
 * is a full slice; still slow, and the next canary waits CANARY_SPACING_TICKS
 * [strikes - 1] ticks (1, 2, 4, then 6, about 30 minutes), so a permanently
 * slow box costs at most CANARY_PROBES cheap requests per interval.
 */
const CANARY_PROBES = 3;
const CANARY_SPACING_TICKS = Object.freeze([1, 2, 4, 6]);
/** A previous slice where at least this share of probes timed out backs the next one off. */
const BACKOFF_TIMEOUT_SHARE = 0.5;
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

/** An entry behind a feature flag expects its flag-off answer while the flag (read from env) is not exactly "1". */
function forEnv(entry, env) {
  // off-by-default: 2026-11-24 not a switch of its own: it reads the OTHER features' flags to predict their probe answer; each flag has its own row in docs/ops/FEATURE-SWITCHES.md
  if (entry.gate && (env || {})[entry.gate.env] !== '1') return { ...entry, expect: entry.expectGateOff };
  return entry;
}

async function probeEntry(rawEntry, request, signal, env) {
  const entry = forEnv(rawEntry, env);
  const judge = JUDGES[entry.probe];
  if (!judge) return verdict('not_checked', `class ${entry.probe} is never requested`);
  const res = await request(entry.request, { signal });
  if (res.timedOut) return verdict('not_checked', res.aborted ? 'aborted by the tick budget' : `no answer within ${PROBE_TIMEOUT_MS} ms`);
  if (res.error) return verdict('fail', `unreachable: ${res.error}`, { class: 'unreachable' });
  const v = judge(entry, res);
  return { ...v, evidence: { ...v.evidence, ms: res.ms } };
}

/** Walk `entries` with a worker pool; stop pulling at the deadline or an abort. Returns results in dispatch order. */
async function runPool(entries, request, { concurrency = CONCURRENCY, deadlineMs, signal, clock = Date.now, env }) {
  const results = [];
  let next = 0;
  async function worker() {
    while (next < entries.length && clock() < deadlineMs && !(signal && signal.aborted)) {
      const i = next;
      next += 1;
      results[i] = { entry: entries[i], verdict: await probeEntry(entries[i], request, signal, env) };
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

const numOrNull = (x) => (x === '' || x === undefined || !Number.isFinite(Number(x)) ? null : Number(x));
const intOr0 = (x) => (Number.isInteger(Number(x)) && Number(x) > 0 ? Number(x) : 0);

/**
 * `cursor:until:medianMs:timeoutShare:strikes:skip`. A row in the older shape
 * (fewer fields) reads with strikes 0 and skip 0; anything unreadable starts
 * the rotation over.
 */
function parseCursor(value) {
  const [c, u, m, t, k, w] = String(value || '').split(':');
  const cursor = Number(c);
  return {
    cursor: Number.isInteger(cursor) && cursor >= 0 ? cursor : 0, until: numOrNull(u) || 0,
    medianMs: numOrNull(m), timeoutShare: numOrNull(t), strikes: intOr0(k), skip: intOr0(w),
  };
}

const orEmpty = (x) => (x === null || x === undefined ? '' : x);
const cursorValue = (st) => `${st.cursor}:${st.until || 0}:${orEmpty(st.medianMs)}:${orEmpty(st.timeoutShare)}:${st.strikes || 0}:${st.skip || 0}`;

/** The box's own last measurement says it is struggling. */
const storedBad = (st) => (st.medianMs !== null && st.medianMs > BACKOFF_MEDIAN_MS)
  || (st.timeoutShare !== null && st.timeoutShare >= BACKOFF_TIMEOUT_SHARE);

const describeStored = (st) => (st.medianMs !== null && st.medianMs > BACKOFF_MEDIAN_MS
  ? `previous slice median was ${st.medianMs} ms`
  : `${Math.round(st.timeoutShare * 100)}% of the previous slice timed out`);

/** A probe that timed out or was aborted took at least the timeout: it counts as that, never as nothing. */
const isTimeout = (v) => v.status === 'not_checked' && /^(no answer within|aborted)/.test(v.reason);
const probeMs = (v) => (isTimeout(v) ? PROBE_TIMEOUT_MS : v.evidence && v.evidence.ms);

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

/** A live signal read over HTTP every tick, or null. */
async function deepBackoff(deps, request) {
  const deep = await request('/api/health/deep', { signal: deps.signal });
  if (deep.timedOut || deep.error) return 'deep health did not answer';
  let db = null;
  try { db = JSON.parse(deep.text).checks.db.status; } catch { db = null; }
  return db === 'ok' ? null : `deep health reports db ${db || 'unreadable'}`;
}

async function claimSlice(sql, clock) {
  const current = await store.readControl(sql, store.CONTROL_SITE_CURSOR);
  const state = parseCursor(current);
  if (state.until > clock()) return { claimed: false, reason: 'slice held by another run' };
  const next = cursorValue({ ...state, until: clock() + CLAIM_HOLD_MS });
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

const notChecked = (reason) => ({ ran: false, state: 'not_checked', reason });

/** Why the whole site sweep must not run at all, or null. Needs no database. */
function refusalReason(deps, list) {
  if (!deps.siteBase || !deps.guardedFetch) return 'no site probe client wired in';
  // authorizedTick / admin/learning/cron authorize with no credential outside
  // production, so a mount probe in a dev process would EXECUTE them.
  const nodeEnv = deps.nodeEnv === undefined ? process.env.NODE_ENV : deps.nodeEnv;
  if (nodeEnv !== 'production' && deps.allowNonProduction !== true) return 'not production: the mount probes could run a tick that has a dev bypass';
  if (!isLoopbackBase(deps.siteBase)) return 'probe target is not loopback';
  if (list.length === 0) return 'inventory has nothing to probe';
  return null;
}

/** The pool's stop-launching time; see the worst-case note at the top. */
function poolDeadline(deps, started, sweepStart) {
  const capMs = deps.capMs || MEDIC_CAP_MS;
  const byCap = sweepStart + capMs - WRITE_MARGIN_MS - PROBE_TIMEOUT_MS;
  return Math.min(started + (deps.siteBudgetMs || SLICE_BUDGET_MS), byCap);
}

async function probeSlice(deps, claim, list, request, clock, { size, concurrency }) {
  const started = clock();
  const sweepStart = Number.isFinite(deps.sweepStartedMs) ? deps.sweepStartedMs : started;
  const deadlineMs = poolDeadline(deps, started, sweepStart);
  if (deadlineMs <= started) return null;
  const done = await runPool(sliceOf(list, claim.cursor % list.length, size), request, { concurrency, deadlineMs, signal: deps.signal, clock, env: deps.env });
  await store.recordSiteVerdicts(deps.sql, done.map((d) => ({ caseId: `${inventory.SITE_ROW_PREFIX}${d.entry.id}`, ...d.verdict })), deps.now);
  const timedOut = done.filter((d) => isTimeout(d.verdict)).length;
  const count = (st) => done.filter((d) => d.verdict.status === st).length;
  return {
    probed: done.length, med: median(done.map((d) => probeMs(d.verdict)).filter((x) => Number.isFinite(x))),
    share: done.length === 0 ? null : timedOut / done.length,
    summary: { ran: true, planned: size, probed: done.length, ok: count('pass'), failing: count('fail'), notChecked: count('not_checked'), timedOut, ms: clock() - started },
  };
}

/**
 * The next stored state after a slice. A slice that probed nothing keeps the old
 * measurement; a canary that is still slow schedules the next canary further out.
 */
function nextState(claim, r, listLength, canary) {
  if (r.probed === 0) return { ...claim, until: 0 };
  const st = { cursor: (claim.cursor + r.probed) % listLength, until: 0, medianMs: r.med, timeoutShare: r.share, strikes: 0, skip: 0 };
  if (canary && storedBad(st)) {
    st.strikes = claim.strikes + 1;
    st.skip = CANARY_SPACING_TICKS[Math.min(st.strikes - 1, CANARY_SPACING_TICKS.length - 1)];
  }
  return st;
}

/** Every stored-signal decision, in one place. Returns { stop: reason } or { canary: boolean }. */
async function decide(deps, claim, request) {
  const queue = await queueBackoff(deps.sql);
  if (queue) return { stop: `backing off, ${queue}` };
  const bad = storedBad(claim);
  if (bad && claim.skip > 0) {
    return { stop: `backing off, ${describeStored(claim)}; next canary in ${claim.skip} tick${claim.skip === 1 ? '' : 's'}`, spend: { skip: claim.skip - 1 } };
  }
  const deep = await deepBackoff(deps, request);
  if (deep) return { stop: `backing off, ${deep}` };
  return { canary: bad };
}

/** One slice. Never throws: any failure is a not_checked with its reason. */
async function runSiteSlice(deps) {
  const clock = deps.clock || Date.now;
  try {
    const list = inventory.probeable(deps.inventory || inventory.loadInventory());
    const refused = refusalReason(deps, list);
    if (refused) return notChecked(refused);
    const claim = await claimSlice(deps.sql, clock);
    if (!claim.claimed) return notChecked(claim.reason);

    const request = makeRequester({ base: deps.siteBase, guardedFetch: deps.guardedFetch, clock });
    const save = (st) => store.writeControl(deps.sql, store.CONTROL_SITE_CURSOR, cursorValue(st));
    const verdict = await decide(deps, claim, request);
    // A back-off records no probes, so it leaves the stored measurement exactly as it found it.
    if (verdict.stop) {
      await save({ ...claim, until: 0, ...(verdict.spend || {}) });
      return skip(deps, 'not_checked', verdict.stop);
    }
    const size = verdict.canary ? CANARY_PROBES : Math.ceil(list.length / SLICES_PER_CYCLE);
    const r = await probeSlice(deps, claim, list, request, clock, { size, concurrency: verdict.canary ? 1 : CONCURRENCY });
    if (!r) {
      await save({ ...claim, until: 0 });
      return skip(deps, 'not_checked', 'no tick time left for site probes');
    }
    const next = nextState(claim, r, list.length, verdict.canary);
    await save(next);
    const summary = { ...r.summary, medianMs: r.med, canary: verdict.canary, strikes: next.strikes, nextCanaryInTicks: storedBad(next) ? next.skip : null };
    await store.writeControl(deps.sql, store.CONTROL_SITE_LAST, JSON.stringify({ at: deps.now.toISOString(), ...summary }));
    return summary;
  } catch (err) {
    return notChecked(`site slice errored: ${err instanceof Error ? err.message : String(err)}`);
  }
}

module.exports = {
  SLICES_PER_CYCLE, CONCURRENCY, PROBE_TIMEOUT_MS, SLICE_BUDGET_MS, WRITE_MARGIN_MS, CLAIM_HOLD_MS, BACKOFF_MEDIAN_MS, BACKOFF_TIMEOUT_SHARE, CANARY_PROBES, CANARY_SPACING_TICKS, cursorValue, HEADERS,
  isLoopbackBase, makeRequester, probeEntry, runPool, deepBackoff, parseCursor, runSiteSlice, judgePage, judgeRead, judgeMount,
};
