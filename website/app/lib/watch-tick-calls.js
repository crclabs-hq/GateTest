/**
 * The three internal calls the watchdog tick makes (scan/server, scan/run,
 * scan/fix), each bounded by an abort, plus the shared deadline they draw on.
 *
 * Why (2026-11-14): the tick route has maxDuration 60 s and these fetches had
 * no timeout, so one hung call consumed the whole tick and every watch behind
 * it was never checked. Now every call has a per-call cap AND draws on ONE
 * shared deadline (remaining time is the tighter of the two), so the worst
 * sequential case is bounded by the deadline, not by 10 watches x caps.
 *
 * A call that hits its budget is reported as { notChecked: reason }, never as
 * a healthy scan and never as a silent skip (Doctrine #1, #6).
 *
 * Dependencies (fetch, timers, clock, admin token) are injected so the tests
 * run with no network and no wall clock.
 */

// Per-call caps. scan/server and scan/run are quick-tier health checks
// ("<15s" in the route comments), so 30 s is 2x headroom; scan/fix opens a PR
// and is the last call for its watch, so 25 s. The shared deadline is 50 s of
// the route's 60 s, leaving ~10 s for the medic sweep and the response.
const SCAN_SERVER_CAP_MS = 30_000;
const SCAN_RUN_CAP_MS = 30_000;
const SCAN_FIX_CAP_MS = 25_000;
const TICK_DEADLINE_MS = 50_000;
// The whole tick (maxDuration 60 s): the watch loop ends by TICK_DEADLINE_MS,
// the medic sweep and the retention job share what is left of TICK_TOTAL_MS
// under their own caps. Worst case = TICK_TOTAL_MS plus two small heartbeat
// writes, about 56 s, never the sum of the caps.
const TICK_TOTAL_MS = 56_000;
const MEDIC_CAP_MS = 6_000;
const RETENTION_CAP_MS = 3_000;
// An AI diagnosis is bounded at 15 s (askClaudeBounded); with less than that
// left on the watch deadline it is skipped, not started.
const DIAGNOSIS_MIN_MS = 15_000;
// /api/scan/fix has maxDuration 300 and a 240 s work budget. A fix request a
// tick has not heard back from may still be running for that long.
const FIX_ROUTE_BUDGET_S = 300;

function createDeadline({ totalMs = TICK_DEADLINE_MS, now = Date.now } = {}) {
  const end = now() + totalMs;
  return { remaining: () => Math.max(0, end - now()) };
}

/**
 * Run fn(signal) bounded by min(capMs, deadline remaining). Resolves to
 * { value } or { notChecked: reason }. The timer is cleared in finally. The
 * race means a fetch that ignores the signal is still bounded.
 */
async function runWithBudget(fn, { label, capMs, deadline, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const remaining = deadline ? deadline.remaining() : capMs;
  const budget = Math.min(capMs, remaining);
  if (budget <= 0) return { notChecked: `${label}: tick time budget already spent, not attempted`, notAttempted: true };
  const controller = new AbortController();
  let timer;
  const timedOut = new Promise((resolve) => {
    timer = setTimer(() => {
      controller.abort();
      resolve({ notChecked: `${label}: no answer within ${budget} ms (aborted)` });
    }, budget);
  });
  try {
    return await Promise.race([fn(controller.signal).then((value) => ({ value })), timedOut]);
  } catch (err) {
    if (controller.signal.aborted) return { notChecked: `${label}: no answer within ${budget} ms (aborted)` };
    throw err;
  } finally {
    clearTimer(timer);
  }
}

function jsonHeaders(deriveAdminToken) {
  const headers = { 'Content-Type': 'application/json' };
  const token = deriveAdminToken();
  if (token) headers['x-admin-token'] = token;
  return headers;
}

// Returns a ScanResult, null (the call failed: unchanged behaviour) or
// { notChecked } (the budget ran out).
async function scanServer(target, baseUrl, deps) {
  const { fetch = globalThis.fetch, deriveAdminToken, deadline, timers = {} } = deps;
  try {
    const out = await runWithBudget(async (signal) => {
      const res = await fetch(`${baseUrl}/api/scan/server`, {
        method: 'POST',
        headers: jsonHeaders(deriveAdminToken),
        body: JSON.stringify({ url: target }),
        signal,
      });
      if (!res.ok) return null;
      return await res.json();
    }, { label: 'scan/server', capMs: SCAN_SERVER_CAP_MS, deadline, ...timers });
    if (out.notChecked) return { notChecked: out.notChecked, notAttempted: out.notAttempted === true };
    const data = out.value;
    if (!data) return null;
    const issueCount = Number(data.totalIssues || 0);
    return {
      totalIssues: issueCount,
      status: issueCount === 0 ? 'healthy' : issueCount > 5 ? 'down' : 'degraded',
      cut: false,
    };
  } catch {
    return null;
  }
}

async function scanRepo(target, baseUrl, deps) {
  const { fetch = globalThis.fetch, deriveAdminToken, deadline, timers = {} } = deps;
  try {
    const out = await runWithBudget(async (signal) => {
      const res = await fetch(`${baseUrl}/api/scan/run`, {
        method: 'POST',
        headers: jsonHeaders(deriveAdminToken),
        // Quick tier for scheduled health checks: fast (<15s), fits the tick's
        // budget and avoids rate-limiting on automated scans. Full-tier scans
        // are available via the admin Watchdog "Scan & Fix" button.
        body: JSON.stringify({ repoUrl: `https://github.com/${target}`, tier: 'quick' }),
        signal,
      });
      if (!res.ok) return null;
      return await res.json();
    }, { label: 'scan/run', capMs: SCAN_RUN_CAP_MS, deadline, ...timers });
    if (out.notChecked) return { notChecked: out.notChecked, notAttempted: out.notAttempted === true };
    const data = out.value;
    if (!data) return null;
    // GT-3.12: a scan the time budget cut short that found nothing in the
    // modules that ran has not shown the target healthy: "unknown".
    const cutRun = data.checked === 'partial' || data.checked === 'not_checked';
    return {
      totalIssues: Number(data.totalIssues || 0),
      status: data.totalIssues === 0 ? (cutRun ? 'unknown' : 'healthy') : 'degraded',
      cut: cutRun,
      modules: data.modules || [],
    };
  } catch {
    return null;
  }
}

/**
 * POST scan/fix for a watch. Returns { status, data } or { notChecked }.
 * `automaticHeader` is [headerName, headerValue] naming the call automatic so
 * /api/scan/fix books its tokens on the server account.
 */
async function requestAutoFix({ target, issues, baseUrl, automaticHeader }, deps) {
  const { fetch = globalThis.fetch, deriveAdminToken, deadline, timers = {} } = deps;
  const headers = jsonHeaders(deriveAdminToken);
  headers[automaticHeader[0]] = automaticHeader[1];
  const out = await runWithBudget(async (signal) => {
    const res = await fetch(`${baseUrl}/api/scan/fix`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ repoUrl: `https://github.com/${target}`, issues, tier: 'full' }),
      signal,
    });
    let data;
    try {
      data = await res.json();
    } catch (parseErr) {
      // Non-fatal: keep going with empty data so a heal_history row is written.
      data = { error: `response parse: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}` };
    }
    return { status: res.status, data };
  }, { label: 'scan/fix', capMs: SCAN_FIX_CAP_MS, deadline, ...timers });
  if (out.notChecked) return { notChecked: out.notChecked, notAttempted: out.notAttempted === true };
  return out.value;
}

/**
 * True when this watch already has an auto-fix request whose outcome no tick
 * saw and that is younger than the fix route's own budget: it may still be
 * running, so a second request would double the AI spend and the PRs.
 * `sql` is the Neon tagged template. A failing query answers false (the fix is
 * still gated by the spend guard) and the caller records nothing different.
 */
async function fixRequestInFlight(sql, watchId) {
  const rows = await sql`
    SELECT 1 FROM heal_history
    WHERE watch_id = ${watchId} AND action = 'auto_fix_pr' AND status = 'requested'
      AND completed_at > NOW() - make_interval(secs => ${FIX_ROUTE_BUDGET_S})
    LIMIT 1
  `;
  return Array.isArray(rows) && rows.length > 0;
}

const NO_SERVER_AI = 'not checked: no server AI key';

/**
 * Why a fix must not be requested now, or null. Without a server key
 * /api/scan/fix refuses (503 ai_unavailable), which would be recorded here as
 * a failed fix; at the daily ceiling only the AI step is skipped.
 */
async function fixNotChecked({ env, checkSpend, describe }) {
  if (!env.ANTHROPIC_API_KEY) return { code: NO_SERVER_AI, message: NO_SERVER_AI, reason: NO_SERVER_AI };
  const spend = await checkSpend();
  return spend.allowed ? null : { ...describe(spend), reason: spend.reason };
}

module.exports = {
  NO_SERVER_AI, fixNotChecked,
  TICK_TOTAL_MS, MEDIC_CAP_MS, RETENTION_CAP_MS, DIAGNOSIS_MIN_MS, FIX_ROUTE_BUDGET_S, fixRequestInFlight,
  SCAN_SERVER_CAP_MS, SCAN_RUN_CAP_MS, SCAN_FIX_CAP_MS, TICK_DEADLINE_MS,
  createDeadline, runWithBudget, scanServer, scanRepo, requestAutoFix,
};
