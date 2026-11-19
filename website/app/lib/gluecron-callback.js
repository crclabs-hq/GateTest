/**
 * Wire contract reference: Gluecron.com/GATETEST_HOOK.md — each repo keeps its
 * own copy per the HTTP-only coupling rule.
 *
 * Gluecron scan-result callback helper.
 *
 * When GateTest is invoked by Gluecron (the inbound request body carries
 * `source === "gluecron"`), we POST the scan result to Gluecron's async
 * receiver at `POST /api/hooks/gatetest`. The sync response to the caller
 * still happens; this callback fires on the side, and its failure MUST NOT
 * break the sync response.
 *
 * Env vars (two spellings each — see resolveCallbackTarget for why):
 *   MERJAX_CALLBACK_URL       — e.g. https://merjax.com/api/hooks/gatetest (alias GLUECRON_CALLBACK_URL)
 *     or MERJAX_URL           (alias GLUECRON_URL) — the host's origin; /api/hooks/gatetest is appended
 *   MERJAX_CALLBACK_SECRET    (alias GLUECRON_CALLBACK_SECRET) — bearer token Gluecron expects
 *     or GATETEST_CALLBACK_SECRET
 *   GATETEST_HMAC_SECRET      — alternative to the bearer: X-GateTest-Signature
 *                               sha256=<hmac(rawBody)> (GATETEST_HOOK.md)
 *
 * ONE implementation. Until 2026-09-02 a sibling gluecron-callback.ts also
 * existed, and `import ... from "@/app/lib/gluecron-callback"` resolved to
 * IT — so the worker and /api/scan/run shipped the .ts, whose status was
 * `scanResult.error ? failed : status === "complete" ? passed : failed`. A
 * completed scan with ten blocking findings posted "passed". Every test,
 * and the 2026-09-02 verdict fix, exercised this .js, which the bundle did
 * not contain. The .ts also read GLUECRON_URL / GATETEST_CALLBACK_SECRET
 * while /api/scan/run gated the call on GLUECRON_CALLBACK_URL /
 * GLUECRON_CALLBACK_SECRET, so whichever pair an operator set, one half
 * stayed silent. tests/lib-basename-collision.test.js now fails the suite
 * if two lib files share a basename.
 *
 * Payload shape matches Gluecron's receiver verbatim:
 *   {
 *     repository: "owner/name",
 *     sha: "<40-hex>",
 *     ref: "refs/heads/main",
 *     status: "passed" | "failed" | "error",
 *     summary: "<string>",
 *     details: { ...the scan result object... },
 *     durationMs: <number>
 *   }
 */

const { computeGateVerdict, partialSentence, fallbackSentence, inChangeBlockersOf, diffScopeOf } = require("./gate-verdict");
const { merjaxEnv } = require("./git-host-config");

const EVENT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The one definition of a usable Merjax eventId (their contract, PR #8676): a
 * 36-character UUID-shaped string, echoed back unchanged. Anything else is
 * not an id the host sent, so it is dropped (null), never repaired or invented.
 * @param {unknown} v
 * @returns {string|null}
 */
function validEventId(v) {
  return typeof v === "string" && v.length === 36 && EVENT_ID_RE.test(v) ? v : null;
}

/**
 * The eventId a job's metadata carries, as `{ eventId }` or `{}` so a caller can
 * spread it and a job with none keeps its argument shape unchanged.
 * @param {{metadata?: unknown}|null|undefined} job
 * @returns {{eventId?: string}}
 */
function eventIdArgOf(job) {
  let m = job && job.metadata;
  if (typeof m === "string") {
    try { m = JSON.parse(m); } catch { m = null; }
  }
  const id = m && typeof m === "object" ? validEventId(m.eventId) : null;
  return id ? { eventId: id } : {};
}

const intOrNull = (n) => (typeof n === "number" && Number.isFinite(n) ? n : null);

/**
 * The callback's `coverage` field (contract docs/contracts/verdict-coverage.v2.json): what a
 * verdict covered and how its findings were judged, on EVERY callback that carries a scan result.
 * One definition; every fact comes from what the scan result already carries.
 *  - scope 'diff': the engine ran in diff mode (engineMeta.diffScope); the diff fields are unchanged.
 *  - scope 'full': a whole-repo read. `fallbackReason` is present when the row was eligible for a
 *    diff scope and ran in full (engineMeta.diffScopeFallback).
 *  - attribution 'base': findings are judged against the base commit (result.changedFiles is a
 *    number); 'base_unreadable': a base was given but could not be read, so the whole repo is
 *    enforced (changedFiles null); 'none': no base was given.
 * Null for a result that is not a finished scan (an error result has nothing to cover).
 * @param {object} result  the scan result
 * @returns {object|null}
 */
function coverageOf(result) {
  if (!result || typeof result !== "object" || result.error) return null;
  if (result.status && result.status !== "complete") return null;
  const baseRef = typeof result.baseRef === "string" && result.baseRef ? result.baseRef : null;
  let attribution = "none";
  if (baseRef) attribution = typeof result.changedFiles === "number" ? "base" : "base_unreadable";
  const d = diffScopeOf(result);
  if (d) {
    return {
      scope: "diff",
      base: d.base,
      attribution,
      filesChecked: d.filesChecked,
      filesNotChecked: d.filesNotChecked,
      repoWideChecks: d.repoWideChecks,
    };
  }
  const checked = intOrNull(result.filesAnalysed);
  const inRepo = intOrNull(result.filesInRepo);
  const reason = result.engineMeta && result.engineMeta.diffScopeFallback;
  return {
    scope: "full",
    base: baseRef,
    attribution,
    ...(typeof reason === "string" && reason ? { fallbackReason: reason } : {}),
    filesChecked: checked,
    filesNotChecked: checked !== null && inRepo !== null ? Math.max(0, inRepo - checked) : null,
  };
}

/** A pull request number as the host sent it: a positive integer, else null (so the field is omitted). */
function validPullRequestNumber(n) {
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Build the payload Gluecron expects from a raw scan result.
 *
 * @param {object} opts
 * @param {string} opts.repository     "owner/name"
 * @param {string} opts.sha            full 40-char commit sha
 * @param {string} [opts.ref]          defaults to "refs/heads/main"
 * @param {object} opts.scanResult     the scan result object (passed as details)
 * @param {boolean} [opts.readRetrying] the worker re-queued the job once for its deadline-partial read: status "pending"
 * @param {string} [opts.eventId]      the eventId Merjax sent with the event this scan was queued from; echoed when valid, omitted otherwise
 * @param {number} [opts.pullRequestNumber] the job's pull request number; sent when a positive integer, omitted otherwise
 * @returns {{repository:string, sha:string, ref:string, status:"passed"|"failed"|"error"|"pending", summary:string, readPartial?:object, details:object, durationMs:number}}
 */
function buildGluecronPayload({ repository, sha, ref, scanResult, readRetrying, eventId, pullRequestNumber }) {
  const result = scanResult || {};
  const totalIssues = typeof result.totalIssues === "number" ? result.totalIssues : 0;
  const durationMs = typeof result.duration === "number" ? result.duration : 0;
  const moduleCount = Array.isArray(result.modules) ? result.modules.length : 0;

  // The verdict is the same one the GitHub callback posts — see
  // gate-verdict.js. Gluecron's receiver has no advisory concept (its
  // gate_runs row IS the gate), so it always gets the enforcing verdict:
  // blocking findings in this change fail; warnings and low-confidence
  // errors are reported in `details`, never fail. Before 2026-09-02 this
  // failed on `totalIssues > 0`, so a single warning failed the push.
  const verdict = computeGateVerdict(result, "strict", { readRetrying });
  const issuesWord = `${totalIssues} issue${totalIssues === 1 ? "" : "s"} across ${moduleCount} module${moduleCount === 1 ? "" : "s"}`;
  /** @type {"passed"|"failed"|"error"|"pending"} */
  let status;
  let summary;
  if (verdict.state === "pending") {
    // A deadline-partial read whose one re-read is queued: not a verdict yet.
    status = "pending";
    summary = String(verdict.reason).slice(0, 500);
  } else if (verdict.state === "error") {
    status = "error";
    summary = String(result.error || verdict.reason).slice(0, 500);
  } else if (verdict.state === "failure") {
    status = "failed";
    summary = `${verdict.reason} — ${issuesWord}`;
  } else if (verdict.cut && totalIssues === 0) {
    // Cut short by the time budget or by a module that did not complete
    // (GT-F.94): the receiver's contract has only
    // passed | failed | error, and we never fail a push for our own
    // time-out, so the status stays "passed" and the summary says it was
    // not a full pass (the sentence is gate-status.js's, not restated here).
    status = "passed";
    summary = `${partialSentence(result)} 0 issues in the ${verdict.cut.ran} module${verdict.cut.ran === 1 ? "" : "s"} that ran`;
  } else if (verdict.cut) {
    // The same, with findings from the modules that ran (none blocking, or the
    // state would be "failure"): the sentence leads, the count follows.
    status = "passed";
    summary = `${partialSentence(result)} ${issuesWord}, none blocking`;
  } else if (fallbackSentence(result) && totalIssues === 0) {
    // The in-memory fallback ran a subset of the modules: status stays
    // "passed" (the receiver's contract, and no blocking finding) but the
    // words say partial, never "N modules passed" (gate-verdict.js owns it).
    status = "passed";
    summary = fallbackSentence(result);
  } else if (totalIssues > 0) {
    status = "passed";
    summary = `${issuesWord}, none blocking${verdict.attributed ? " in this change" : ""} (${verdict.reason})`;
  } else {
    status = "passed";
    summary = verdict.coverage
      ? `${moduleCount} module${moduleCount === 1 ? "" : "s"}, 0 issues in the files read`
      : `${moduleCount} module${moduleCount === 1 ? "" : "s"} passed, 0 issues`;
  }
  // A scan that read only part of the repository says so on every branch that
  // carries a verdict (Doctrine 1): a clean pass on 3% of a repo is not a pass.
  // The failure and findings branches already carry it through verdict.reason.
  if (verdict.coverage && (status === "passed" || status === "failed") && !summary.includes(verdict.coverage.sentence)) {
    summary = `${summary} — ${verdict.coverage.sentence}`;
  }

  // ADR-020: a pass on a diff-scoped scan says what it covered, in the words every surface shares
  // (a "N modules passed" line alone would read as the whole repository).
  if (verdict.diffScope && status !== "error" && status !== "pending") summary = `${summary} · ${verdict.diffScope.sentence}`;

  const echoedEventId = validEventId(eventId);
  const blocking = inChangeBlockersOf(result);
  const coverage = coverageOf(scanResult);
  const prNumber = validPullRequestNumber(pullRequestNumber);
  return {
    repository,
    sha,
    ref: ref || "refs/heads/main",
    status,
    summary,
    // Merjax's own event id, echoed unchanged; absent for a scan no Merjax event started.
    ...(echoedEventId ? { eventId: echoedEventId } : {}),
    // Structured read-partial facts, present only for a read-partial scan: the
    // host matches on this, not on the summary text.
    ...(verdict.readPartial ? { readPartial: verdict.readPartial } : {}),
    // ADR-020: a diff-scoped scan says so here, in its own field. It is never `readPartial`
    // (the host turns any readPartial into a could-not-judge verdict, which blocks the merge).
    // v2 (docs/contracts/verdict-coverage.v2.json): on every callback with a scan result, not only diff scans.
    ...(coverage ? { coverage } : {}),
    ...(prNumber ? { pullRequestNumber: prNumber } : {}),
    // The findings that block THIS change, named (additive): the totals in `summary` and
    // `details` are whole-repo, this is the list the author has to fix. Capped, the cap stated.
    // Present only when there is at least one (a clean or out-of-change-only result keeps the
    // payload's key set unchanged, pinned by tests/callback-event-id.test.js).
    ...(blocking.total > 0 ? { blockingInChange: blocking } : {}),
    details: result,
    durationMs,
  };
}

/**
 * Fire-and-forget POST to Gluecron's scan-result hook.
 * Never throws. Logs errors and returns an object describing the outcome —
 * callers should NOT rely on its return value for control flow; callback
 * failure must not break the sync response.
 *
 * @param {object} opts
 * @param {string} opts.repository
 * @param {string} opts.sha
 * @param {string} [opts.ref]
 * @param {object} opts.scanResult
 * @param {boolean} [opts.readRetrying]
 * @param {string} [opts.eventId]
 * @param {typeof fetch} [opts.fetchImpl]  override for testing
 * @param {{ GLUECRON_CALLBACK_URL?: string, GLUECRON_CALLBACK_SECRET?: string }} [opts.env]
 * @returns {Promise<{ sent: boolean, reason?: string, status?: number, attempts?: number }>}
 */
async function sendGluecronCallback(opts) {
  const env = opts.env || process.env;
  const target = resolveCallbackTarget(env);
  if (!target) {
    return { sent: false, reason: "missing-config" };
  }

  let payload;
  try {
    payload = buildGluecronPayload(opts);
  } catch (err) {
    console.error("[gluecron-callback] payload build failed:", err);
    return { sent: false, reason: "payload-error" };
  }

  return postGluecronPayload(payload, { target, fetchImpl: opts.fetchImpl, sleepImpl: opts.sleepImpl });
}

/**
 * Where and how to POST. Accepts both env spellings so the operator cannot
 * set a pair that half the code ignores. Bearer wins over HMAC when both
 * are set. Returns null when there is no URL or no credential.
 *
 * @returns {{ url: string, bearer: string|null, hmacKey: string|null }|null}
 */
function resolveCallbackTarget(env) {
  let url = (merjaxEnv("CALLBACK_URL", env) || "").trim();
  const hostOrigin = merjaxEnv("URL", env);
  if (!url && hostOrigin) {
    try {
      url = new URL("/api/hooks/gatetest", hostOrigin.trim()).toString();
    } catch {
      url = "";
    }
  }
  const bearer = (merjaxEnv("CALLBACK_SECRET", env) || env.GATETEST_CALLBACK_SECRET || "").trim() || null;
  const hmacKey = (env.GATETEST_HMAC_SECRET || "").trim() || null;
  if (!url || (!bearer && !hmacKey)) return null;
  return { url, bearer, hmacKey };
}

// Bounded in-call retry (2026-11-14). A merge-gate verdict refused once with
// 429 was never re-sent, and event ids are deterministic per head, so a repeat
// push is a "duplicate": one transient refusal blocked the merge for good.
// Time added by retrying: at most (MAX_ATTEMPTS - 1) waits of RETRY_WAIT_CAP_MS
// = 6 s, on top of up to MAX_ATTEMPTS fetches of FETCH_TIMEOUT_MS each.
const MAX_ATTEMPTS = 3;
const RETRY_WAIT_CAP_MS = 3000;
const BACKOFF_MS = 500;
const FETCH_TIMEOUT_MS = 6000;
/** Re-sends of a stored verdict from the duplicate path, per queue row. */
const MAX_RESENDS = 5;

/** 429, 5xx and network errors are transient; every other status is final. */
function isTransientStatus(status) {
  return status === 429 || (typeof status === "number" && status >= 500);
}

/** Retry-After as milliseconds (delta-seconds or HTTP date), capped; null when absent/unusable. */
function retryAfterMs(value, now = Date.now()) {
  if (value === null || value === undefined || value === "") return null;
  const text = String(value).trim();
  let ms;
  if (/^\d+(\.\d+)?$/.test(text)) ms = Number(text) * 1000;
  else {
    const at = Date.parse(text);
    if (Number.isNaN(at)) return null;
    ms = at - now;
  }
  return Math.min(Math.max(ms, 0), RETRY_WAIT_CAP_MS);
}

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Retry a status-returning call (`{status}` or a thrown error) while it is
 * transient. Returns the last result; rethrows the last error if every attempt threw.
 * @template {{status:number, retryAfter?:string|null}} T
 * @param {() => Promise<T>} fn
 * @param {{ sleepImpl?: (ms:number)=>Promise<void> }} [opts]
 * @returns {Promise<T>}
 */
async function retryTransient(fn, opts = {}) {
  const sleep = opts.sleepImpl || realSleep;
  /** @type {{res: any, err: any}} */
  let last = { res: null, err: null };
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      last = { res: await fn(), err: null };
    } catch (err) {
      last = { res: null, err };
    }
    const transient = last.err || !last.res || isTransientStatus(last.res.status);
    if (!transient || attempt === MAX_ATTEMPTS) break;
    const wait = last.res ? retryAfterMs(last.res.retryAfter) : null;
    await sleep(wait === null ? Math.min(BACKOFF_MS * attempt, RETRY_WAIT_CAP_MS) : wait);
  }
  if (last.err && !last.res) throw last.err;
  return last.res;
}

/**
 * POST an already-built payload, retrying transient refusals. Never throws.
 * `sent` is true only when the host answered 2xx.
 * @param {object} payload
 * @param {{ target?: object, env?: object, fetchImpl?: typeof fetch, sleepImpl?: (ms:number)=>Promise<void> }} [opts]
 * @returns {Promise<{ sent: boolean, reason?: string, status?: number, attempts: number }>}
 */
async function postGluecronPayload(payload, opts = {}) {
  const target = opts.target || resolveCallbackTarget(opts.env || process.env);
  if (!target) return { sent: false, reason: "missing-config", attempts: 0 };

  const body = JSON.stringify(payload);
  const doFetch = opts.fetchImpl || fetch;
  const headers = { "Content-Type": "application/json" };
  if (target.bearer) {
    headers.Authorization = `Bearer ${target.bearer}`;
  } else {
    const sig = require("crypto").createHmac("sha256", target.hmacKey).update(body).digest("hex");
    headers["X-GateTest-Signature"] = `sha256=${sig}`;
  }

  let attempts = 0;
  try {
    const res = await retryTransient(async () => {
      attempts += 1;
      const r = await doFetch(target.url, {
        method: "POST",
        // Per-fetch timeout (advancement #11): a hung callback must not hold
        // the worker tick hostage. Guarded for test fetch doubles.
        signal: (typeof AbortSignal !== "undefined" && AbortSignal.timeout)
          ? AbortSignal.timeout(FETCH_TIMEOUT_MS)
          : undefined,
        headers,
        body,
      });
      const status = r && typeof r.status === "number" ? r.status : 0;
      const ra = r && r.headers && typeof r.headers.get === "function" ? r.headers.get("retry-after") : null;
      return { status: r && r.ok ? status || 200 : status || 599, retryAfter: ra };
    }, { sleepImpl: opts.sleepImpl });
    if (res.status < 200 || res.status >= 300) {
      console.error(`[gluecron-callback] non-OK response: ${res.status} after ${attempts} attempt(s)`);
      return { sent: false, reason: "non-ok", status: res.status === 599 ? 0 : res.status, attempts };
    }
    return { sent: true, status: res.status, attempts };
  } catch (err) {
    console.error("[gluecron-callback] POST failed:", err && err.message ? err.message : err);
    return { sent: false, reason: "fetch-error", attempts };
  }
}

/**
 * Re-send the stored verdict of a completed scan whose callback was recorded
 * as undelivered. Called for a duplicate push event. Never throws; reports
 * { resent:false } when there is nothing to do (delivered, unknown, capped).
 * @param {{ eventId:string, repository?:string, sha?:string, sql:Function, queueStore:object, env?:object, fetchImpl?:Function, sleepImpl?:Function }} a
 */
async function resendUndeliveredVerdict({ eventId, repository, sha, sql, queueStore, env, fetchImpl, sleepImpl }) {
  try {
    if (!queueStore || typeof queueStore.getScanByEventId !== "function" || typeof queueStore.recordCallbackDelivery !== "function") {
      return { resent: false, reason: "not-checked" };
    }
    const row = await queueStore.getScanByEventId(eventId, sql);
    // The event id alone is not proof of identity: the incoming event must name the same repository and sha.
    if (!row || row.repository !== repository || row.sha !== sha) return { resent: false, reason: "identity-mismatch" };
    const cb = row && row.metadata && typeof row.metadata === "object" ? row.metadata.callback : null;
    if (!row || row.status !== "done" || !row.result_json || !cb || cb.state !== "undelivered") {
      return { resent: false, reason: "nothing-to-resend" };
    }
    const resends = Number(cb.resends) || 0;
    if (resends >= MAX_RESENDS) return { resent: false, reason: "resend-cap" };
    const out = await sendGluecronCallback({
      repository: row.repository, sha: row.sha, ref: row.ref || undefined,
      scanResult: row.result_json, ...eventIdArgOf(row), env: env || process.env, fetchImpl, sleepImpl,
    });
    await queueStore.recordCallbackDelivery(row.id, {
      state: out.sent ? "delivered" : "undelivered", status: out.status || 0, resends: resends + 1,
    }, sql);
    return { resent: out.sent, reason: out.sent ? "delivered" : out.reason, status: out.status };
  } catch (err) { // error-ok: the duplicate response must not depend on the re-send
    console.error("[gluecron-callback] re-send failed:", err && err.message ? err.message : err);
    return { resent: false, reason: "resend-error" };
  }
}

module.exports = {
  validEventId,
  eventIdArgOf,
  buildGluecronPayload,
  coverageOf,
  sendGluecronCallback,
  postGluecronPayload,
  resolveCallbackTarget,
  retryTransient,
  retryAfterMs,
  resendUndeliveredVerdict,
  MAX_ATTEMPTS,
  MAX_RESENDS,
};
