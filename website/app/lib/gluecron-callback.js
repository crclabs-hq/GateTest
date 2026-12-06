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

const { computeGateVerdict, notCheckedSentence, partialSentence, fallbackSentence, inChangeBlockersOf, diffScopeOf, unreadChangedFilesOf } = require("./gate-verdict");
const { classifyCallbackRetryable } = require("./callback-retryable");
const { merjaxEnv } = require("./git-host-config");
const { customerReason } = require("./not-checked-copy"); const { customerDetails } = require("./customer-scan-payload");
const { mintFindingIds, scanKeyOf } = require("../../../src/core/finding-label-id");
const { jsonbSafeStringify } = require("../../../src/core/finding-text");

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

/**
 * The one definition of the PR number Merjax attaches a gate row with: a positive safe
 * integer, else null (a push, or a value that is not a number: never repaired or invented).
 * Numeric strings from a driver are accepted; anything else is null.
 * @param {unknown} v
 * @returns {number|null}
 */
function validPullRequestNumber(v) {
  const n = typeof v === "string" && /^[0-9]+$/.test(v) ? Number(v) : v;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * The whole-repo figures of a result, explicitly scoped so a reader cannot take them for the
 * verdict (a Merjax lead read engineMeta.gateStatus BLOCKED beside a top-level "error" and
 * concluded the PR was blocked). Additive: `engineMeta` and `findingSummary` are untouched.
 */
function wholeRepoOf(result) {
  const meta = result.engineMeta && typeof result.engineMeta === "object" ? result.engineMeta : {};
  const fs = result.findingSummary && typeof result.findingSummary === "object" ? result.findingSummary : {};
  return {
    gateStatus: typeof meta.gateStatus === "string" ? meta.gateStatus : null,
    blocking: typeof fs.blocking === "number" ? fs.blocking : null,
    note: "whole-repository figures, not the verdict on this change: the top-level status is the verdict",
  };
}

const intOrNull = (n) => (typeof n === "number" && Number.isFinite(n) ? n : null);

/**
 * The callback's `coverage` field (contract docs/contracts/verdict-coverage.v2.json): what a
 * verdict covered and how its findings were judged, on EVERY callback that carries a scan result.
 * One definition; every fact comes from what the scan result already carries.
 *  - scope 'diff': the engine ran in diff mode (engineMeta.diffScope); the diff fields are unchanged.
 *  - scope 'full': a whole-repo read. `fallbackReason` is present when the row was eligible for a
 *    diff scope and ran in full (engineMeta.diffScopeFallback).
 *  - changedAllRead (scope 'full' only, when the scan knows it): every changed file was read.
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
      // A bounded neighbour scope (ADR-020) is still scope 'diff': a host that reads `scope` must
      // not see a new value. The bound is stated in ADDITIONAL keys a parser may ignore.
      ...(d.treeCapped === true ? { treeCapped: true, filesRead: d.filesRead, filesInTree: d.filesInTree } : {}),
      ...(d.kind === "bounded-neighbours" ? { diffScope: "bounded-neighbours", neighboursChecked: d.neighboursChecked, neighboursTotal: d.neighboursTotal, scopeNote: `${d.neighboursChecked} of ${d.neighboursTotal} one-hop neighbours checked (nearest by import distance)` } : {}),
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
    // A capped read says whether every file this change touched was read (scan-executor.ts
    // `changedAllRead`). Merjax passes a capped full/base read only with `true`; null (the changed
    // set could not be established) is omitted, which the host reads as not confirmed.
    ...(typeof result.changedAllRead === "boolean" ? { changedAllRead: result.changedAllRead } : {}),
  };
}

/**
 * ADR-025 stage 1: each listed finding carries the id a host echoes back when it labels it. Only the
 * listed findings (at most BLOCKERS_LISTED_MAX) get one; `truncated` already says the rest were not listed.
 */
function withFindingIds(blocking, scope) {
  if (blocking.findings.length === 0) return blocking;
  const ids = mintFindingIds(scanKeyOf(scope), blocking.findings);
  return { ...blocking, findings: blocking.findings.map((f, i) => ({ ...f, findingId: ids[i] })) };
}

/** Whether the scan honoured committed markers (only an explicit "trusted" counts). */
function scanWasTrusted(scanResult) {
  const t = scanResult && scanResult.summary && scanResult.summary.trust;
  return Boolean(t) && t.mode === "trusted";
}

/**
 * Store the ids a payload names, BEFORE the host sees them, so a label can never beat its row. On any
 * failure the ids are withdrawn from the payload (a host cannot label an id we could not store) and the
 * reason is logged: never a silent half-state. Returns the (possibly stripped) payload.
 */
async function storeFindingIds(payload, { eventId, scanResult, prNumber, storeImpl }) {
  const listed = payload.blockingInChange ? payload.blockingInChange.findings : [];
  if (listed.length === 0 || !listed[0].findingId) return payload;
  try {
    const store = storeImpl || require("./scan-finding-ids-store");
    let sql = null;
    if (!storeImpl) {
      if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
      sql = require("./db-driver").createSql(process.env.DATABASE_URL);
    }
    await store.recordFindingIds(sql, {
      host: "gluecron", repository: payload.repository, sha: payload.sha, eventId: eventId || null, prNumber: prNumber ?? null,
      trusted: scanWasTrusted(scanResult),
      findings: listed.map((f) => ({ findingId: f.findingId, rule: f.rule, module: f.module, file: f.file, line: f.line })),
    });
    return payload;
  } catch (err) {
    console.error("[gluecron-callback] finding ids not stored, not sent:", err && err.message ? err.message : err);
    const { findingIdsMinted, ...rest } = payload;
    return { ...rest, blockingInChange: { ...payload.blockingInChange, findings: listed.map(({ findingId, ...f }) => f) } };
  }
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
 * @param {number|null} [opts.pullRequestNumber] the PR this scan judged; sent as `pullRequestNumber` (null for a push)
 * @returns {{repository:string, sha:string, ref:string, status:"passed"|"failed"|"error"|"pending", summary:string, readPartial?:object, pullRequestNumber:number|null, retryable:boolean, details:object, durationMs:number}}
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
    summary = String(result.error ? customerReason(result.error, undefined, "failed") : verdict.reason).slice(0, 500);
  } else if (verdict.state === "failure") {
    status = "failed";
    summary = `${verdict.reason} — ${issuesWord}`;
  } else if (verdict.cut && totalIssues === 0) {
    // Cut short by the time budget or by a module that did not complete
    // (GT-F.94). The receiver reads "error" as GateTest could not judge this
    // commit: stored blocked, no repair, and the merge gate asks again. That is
    // the honest answer for a scan that checked a subset, and it is not "failed"
    // (we never fail a push for our own time-out). Never "passed" (Doctrine 6:
    // a pass from a partial run never wears the green tick). The sentence is
    // gate-status.js's, not restated here.
    status = "error";
    summary = `${partialSentence(result)} 0 issues in the ${verdict.cut.ran} module${verdict.cut.ran === 1 ? "" : "s"} that ran`;
  } else if (verdict.cut) {
    // The same, with findings from the modules that ran (none blocking, or the
    // state would be "failure"): the sentence leads, the count follows.
    status = "error";
    summary = `${partialSentence(result)} ${issuesWord}, none blocking`;
    // Blockers the change did not introduce are named as such, so a whole-repo BLOCKED in
    // `details` is never taken for this verdict (the sentence is gate-verdict.js's own).
    if (/all pre-existing/.test(verdict.reason || "")) summary += ` (${verdict.reason})`;
  } else if (fallbackSentence(result)) {
    // The in-memory fallback ran a subset of the modules: "error" (could not
    // judge, merge blocked, asked again), never "passed". The words say partial,
    // never "N modules passed" (gate-verdict.js owns the sentence).
    status = "error";
    summary = totalIssues === 0 ? fallbackSentence(result) : `${fallbackSentence(result)} ${issuesWord}, none blocking`;
  } else if (totalIssues > 0) {
    status = "passed";
    summary = `${issuesWord}, none blocking${verdict.attributed ? " in this change" : ""} (${verdict.reason})`;
  } else {
    status = "passed";
    summary = verdict.coverage && !verdict.coverage.trimmed
      ? `${moduleCount} module${moduleCount === 1 ? "" : "s"}, 0 issues in the files read`
      : `${moduleCount} module${moduleCount === 1 ? "" : "s"} passed, 0 issues`;
  }
  // A scan that read only part of the repository says so on every branch that
  // carries a verdict (Doctrine 1): a clean pass on 3% of a repo is not a pass.
  // The failure and findings branches already carry it through verdict.reason.
  if (verdict.coverage && (status === "passed" || status === "failed" || (status === "error" && verdict.state !== "error")) && !summary.includes(verdict.coverage.sentence)) {
    summary = `${summary} — ${verdict.coverage.sentence}`;
  }

  // Files no scan can read (binary, over the per-file limit) are said on every verdict that carries
  // a summary built here; the error and failure branches already carry it in verdict.reason (KI 182).
  if (verdict.unreadFiles && !summary.includes(verdict.unreadFiles.sentence)) summary = `${summary} — ${verdict.unreadFiles.sentence}`;
  if (verdict.baseUnread && !summary.includes(verdict.baseUnread.sentence)) summary = `${summary} — ${verdict.baseUnread.sentence}`;

  // ADR-020: a pass on a diff-scoped scan says what it covered, in the words every surface shares
  // (a "N modules passed" line alone would read as the whole repository).
  if (verdict.diffScope && status !== "error" && status !== "pending") summary = `${summary} · ${verdict.diffScope.sentence}`;

  // A module that could not look here (cveFeed with undetailed advisories) is named on a pass, so a
  // green status never reads as "everything checked" (Doctrine 1, 6). Failure/findings branches carry it in verdict.reason.
  const notChecked = notCheckedSentence(result);
  if (notChecked && status === "passed" && !summary.includes(notChecked)) summary = `${summary} · ${notChecked}`;

  const echoedEventId = validEventId(eventId);
  const blocking = withFindingIds(inChangeBlockersOf(result), { eventId: echoedEventId, repository, sha });
  const minted = blocking.findings.length;
  const coverage = coverageOf(scanResult);
  const unreadChanged = unreadChangedFilesOf(scanResult);
  const retryable = classifyCallbackRetryable(scanResult, verdict, status);
  return {
    repository,
    sha,
    ref: ref || "refs/heads/main",
    status,
    summary,
    // Merjax's own event id, echoed unchanged; absent for a scan no Merjax event started.
    ...(echoedEventId ? { eventId: echoedEventId } : {}),
    // The changed files this scan could not read, named (additive; present only when `changedAllRead` is false
    // with a known count): `paths` is capped, `truncated` when `count` is larger. Same host, same repo's own paths.
    ...(unreadChanged ? { changedUnread: { count: unreadChanged.count, paths: unreadChanged.paths.map((x) => ({ path: x.path, reason: x.reason, action: x.action })), truncated: unreadChanged.truncated } } : {}),
    // Structured read-partial facts, present only for a read-partial scan: the
    // host matches on this, not on the summary text.
    ...(verdict.readPartial ? { readPartial: verdict.readPartial } : {}),
    // ADR-020: a diff-scoped scan says so here, in its own field. It is never `readPartial`
    // (the host turns any readPartial into a could-not-judge verdict, which blocks the merge).
    ...(coverage ? { coverage } : {}),
    // The findings that block THIS change, named (additive): the totals in `summary` and
    // `details` are whole-repo, this is the list the author has to fix. Capped, the cap stated.
    // Present only when there is at least one (a clean or out-of-change-only result keeps the
    // payload's key set unchanged, pinned by tests/callback-event-id.test.js).
    ...(blocking.total > 0 ? { blockingInChange: blocking } : {}),
    // ADR-025: how many of those carry a findingId (the ones we stored); a finding past the cap gets none.
    ...(minted > 0 ? { findingIdsMinted: minted } : {}),
    pullRequestNumber: validPullRequestNumber(pullRequestNumber),
    retryable, // verdict-coverage.v3 (GT-F.250): additive boolean; all v2 fields unchanged
    details: { ...customerDetails(result), verdictScope: "change", wholeRepo: wholeRepoOf(result) },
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
 * @param {number|null} [opts.pullRequestNumber]
 * @param {typeof fetch} [opts.fetchImpl]  override for testing
 * @param {number} [opts.prNumber]  the pull request the scan belongs to, stored with its finding ids when known
 * @param {object} [opts.findingIdsStore]  override for testing: the store whose recordFindingIds is called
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
  payload = await storeFindingIds(payload, { eventId: payload.eventId, scanResult: opts.scanResult, prNumber: opts.prNumber, storeImpl: opts.findingIdsStore });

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

/** Retry-After as milliseconds (delta-seconds or HTTP date), uncapped; null when absent/unusable. */
function retryAfterRawMs(value, now = Date.now()) {
  if (value === null || value === undefined || value === "") return null;
  const text = String(value).trim();
  let ms;
  if (/^\d+(\.\d+)?$/.test(text)) ms = Number(text) * 1000;
  else {
    const at = Date.parse(text);
    if (Number.isNaN(at)) return null;
    ms = at - now;
  }
  return Math.max(ms, 0);
}

/** Retry-After as milliseconds, capped at RETRY_WAIT_CAP_MS; null when absent/unusable. */
function retryAfterMs(value, now = Date.now()) {
  const ms = retryAfterRawMs(value, now);
  return ms === null ? null : Math.min(ms, RETRY_WAIT_CAP_MS);
}

/**
 * A recorded delivery status worth re-sending: 429, 5xx, or 0 (a network error or missing
 * config). 400/401/403/404/409 and other 4xx are the host's permanent refusal (Merjax: 409 means
 * the eventId's sha is not that request) and are never re-sent (gatetest-8e, 2026-11-19).
 */
function isRetryableDelivery(status) {
  const n = Number(status) || 0;
  return n === 0 || isTransientStatus(n);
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
    // A host that asks for longer than we may wait in place (Merjax: 503 + Retry-After: 60 on a
    // database fault) gets no more attempts now: three tries in ~4 s would only be refused again,
    // and waiting holds a worker lane. The verdict stays undelivered with a transient status,
    // which the resend path retries later.
    const raw = last.res ? retryAfterRawMs(last.res.retryAfter) : null;
    if (raw !== null && raw > RETRY_WAIT_CAP_MS) break;
    await sleep(raw === null ? Math.min(BACKOFF_MS * attempt, RETRY_WAIT_CAP_MS) : raw);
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
/** event/repo/sha of a payload for a log line: identifiers only, never a URL, header, secret or body. */
function callbackIdentity(payload) {
  const part = (v, n) => (typeof v === "string" && v ? v.slice(0, n).replace(/\s/g, "") : "-");
  return `event=${part(payload && payload.eventId, 8)} repo=${part(payload && payload.repository, 100)} sha=${part(payload && payload.sha, 9)}`;
}

async function postGluecronPayload(payload, opts = {}) {
  const target = opts.target || resolveCallbackTarget(opts.env || process.env);
  if (!target) return { sent: false, reason: "missing-config", attempts: 0 };

  // The host stores this body as jsonb too: no NUL or unpaired surrogate leaves here.
  const body = jsonbSafeStringify(payload);
  const doFetch = opts.fetchImpl || fetch;
  const headers = { "Content-Type": "application/json" };
  if (target.bearer) {
    headers.Authorization = `Bearer ${target.bearer}`;
  } else {
    const sig = require("crypto").createHmac("sha256", target.hmacKey).update(body).digest("hex");
    headers["X-GateTest-Signature"] = `sha256=${sig}`;
  }

  let attempts = 0;
  const startedAt = Date.now();
  const who = callbackIdentity(payload);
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
      console.error(`[gluecron-callback] non-OK response: ${who} status=${res.status} attempts=${attempts} ms=${Date.now() - startedAt}`);
      return { sent: false, reason: "non-ok", status: res.status === 599 ? 0 : res.status, attempts };
    }
    // Success was only ever inferred from silence; one line per delivered verdict (never the URL, headers, secret or body).
    console.warn(`[gluecron-callback] delivered ${who} status=${res.status} ms=${Date.now() - startedAt}`);
    return { sent: true, status: res.status, attempts };
  } catch (err) {
    console.error(`[gluecron-callback] POST failed: ${who} attempts=${attempts} error=${err && err.name ? err.name : "Error"}`);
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
    const chosen = await answeringRow(row, queueStore, sql);
    if (chosen.reason) return { resent: false, reason: chosen.reason };
    return await resendRow(chosen.row, { sql, queueStore, env, fetchImpl, sleepImpl });
  } catch (err) { // error-ok: the duplicate response must not depend on the re-send
    console.error("[gluecron-callback] re-send failed:", err && err.message ? err.message : err);
    return { resent: false, reason: "resend-error" };
  }
}

const callbackOf = (row) => (row && row.metadata && typeof row.metadata === "object" ? row.metadata.callback : null);

/**
 * The row whose callback answers this one. A coalesced row that got no callback of its own points
 * at it (`callback.via`, KI 163); its verdict, eventId, state and counter are that row's. The
 * pointer is followed only within the same repository and sha (the incoming event was already
 * checked against its own row), and only one hop.
 */
async function answeringRow(row, queueStore, sql) {
  const cb = callbackOf(row);
  if (!cb || cb.via === undefined || cb.via === null) return { row };
  if (typeof queueStore.getScanById !== "function") return { reason: "not-checked" };
  const chosen = await queueStore.getScanById(cb.via, sql);
  // Twins were matched with lower(repository) (markDone coalesce), so the hop compares the same way.
  const sameRepo = chosen && String(chosen.repository || "").toLowerCase() === String(row.repository || "").toLowerCase();
  if (!sameRepo || chosen.sha !== row.sha) return { reason: "identity-mismatch" };
  return { row: chosen };
}

async function resendRow(row, { sql, queueStore, env, fetchImpl, sleepImpl }) {
  const cb = callbackOf(row);
  if (!row || row.status !== "done" || !row.result_json || !cb || cb.state !== "undelivered") {
    return { resent: false, reason: "nothing-to-resend" };
  }
  if (!isRetryableDelivery(cb.status)) return { resent: false, reason: "refused-permanently", status: Number(cb.status) };
  const resends = Number(cb.resends) || 0;
  if (resends >= MAX_RESENDS) return { resent: false, reason: "resend-cap" };
  const out = await sendGluecronCallback({
    repository: row.repository, sha: row.sha, ref: row.ref || undefined,
    scanResult: row.result_json, pullRequestNumber: row.pull_request_number, ...eventIdArgOf(row), env: env || process.env, fetchImpl, sleepImpl,
  });
  await queueStore.recordCallbackDelivery(row.id, {
    state: out.sent ? "delivered" : "undelivered", status: out.status || 0, resends: resends + 1,
  }, sql);
  return { resent: out.sent, reason: out.sent ? "delivered" : out.reason, status: out.status };
}

module.exports = {
  validEventId,
  validPullRequestNumber,
  eventIdArgOf,
  buildGluecronPayload,
  classifyCallbackRetryable,
  coverageOf,
  sendGluecronCallback,
  postGluecronPayload,
  resolveCallbackTarget,
  retryTransient, retryAfterMs, retryAfterRawMs, isRetryableDelivery, resendUndeliveredVerdict, MAX_ATTEMPTS, MAX_RESENDS,
};
