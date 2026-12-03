'use strict';

/**
 * Verdict-coverage.v3 (GT-F.250): one pure classifier deciding whether a rescan
 * of the same commit could judge differently.
 *
 *   true   deadline / time-budget cut, transient read or fetch error (408/425/
 *          429/5xx, network error, timeout, deadline), host/worker restart or
 *          interruption, memory deferral / busy / load-dependent cut
 *   false  complete deterministic pass or block, module that cannot load or
 *          crashed deterministically, deterministic engine error (repository
 *          OOM, result too large, unhandled throw), refused (401/403 auth) or
 *          not-found (404) blob/repo/ref, deterministic file cap / oversize
 *
 * Every cause is listed explicitly; unknown errors default to false so
 * deterministic faults never trigger pointless retry loops. Pure, no I/O.
 */

const { computeGateVerdict, fallbackSentence, readCoverageOf } = require("./gate-verdict");

const RETRYABLE_ENGINE_REASONS = new Set([
  "engine:memory-budget",
  "engine:busy",
  "engine:could-not-start",
  "engine:timeout",
]);
const TERMINAL_ENGINE_REASONS = new Set([
  "engine:out-of-memory",
  "engine:result-too-large",
]);
const RETRYABLE_GIT_HOST_KINDS = new Set([
  "host_error",
  "unreachable",
  "server_credential_rejected",
  "host_busy",
]);
const RETRYABLE_REASON_CODES = new Set([
  "budget_exceeded",
  "deadline",
  "host_restart",
  "worker_restart",
  "memory_deferral",
  "load_cut",
]);
const TERMINAL_REASON_CODES = new Set([
  "gitlab:not-accessible",
  "module_load_error",
  "deterministic_error",
  "refused",
  "not_found",
]);

const MODULE_LOAD_ERROR_RE = /cannot find module|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|ERR_REQUIRE_ESM|cannot load\b|failed to load\b/i;
const DETERMINISTIC_ENGINE_ERROR_RE = /\bran out of memory\b|\bout of memory\b|\bENOMEM\b|\bheap limit\b|result larger than|result-too-large/i;
const TRANSIENT_ERROR_RE = new RegExp([
  "rate limit", "secondary limit", "abuse detection", "too many requests",
  "scanners are busy", "is busy, try again", "\\b429\\b", "\\b408\\b", "\\b425\\b",
  "\\b50[234]\\b", "(?:HTTP|status)\\s*[:=]?\\s*5\\d\\d\\b", "\\b500\\s+(?:Internal\\s+Server\\s+Error|error|from)\\b",
  "\\bETIMEDOUT\\b", "\\bECONNRESET\\b", "\\bECONNREFUSED\\b", "\\bEAI_AGAIN\\b", "\\bENOTFOUND\\b",
  "\\bEPIPE\\b", "\\bEHOSTUNREACH\\b", "\\bENETUNREACH\\b",
  "socket hang up", "fetch failed", "network error", "could not be reached",
  "answered an unusable response", "problem on the host",
  "\\bdeadline\\b", "time budget", "budget[_ ]exceeded", "ran out of time", "timed? ?out", "\\btimeout\\b",
  "worker running it was lost", "scan abandoned:", "worker restart", "host restart",
  "reclaimed from stuck", "\\bSIGTERM\\b", "\\bSIGKILL\\b", "\\bSIGHUP\\b", "shutting down",
  "not have enough free memory", "memory[- ]budget", "memory deferral", "load[- ]dependent", "concurrency[- ]cap",
  "its own access to the git host was refused",
].join("|"), "i");

function isTransientReadStatus(key) {
  const k = String(key || "").trim().toLowerCase();
  if (!k) return false;
  if (k === "deadline" || k === "network" || k === "timeout" || k === "timed_out") return true;
  if (/^\d{3}$/.test(k)) {
    const code = Number(k);
    return code === 408 || code === 425 || code === 429 || (code >= 500 && code <= 599);
  }
  return false;
}

function isTransientReadCoverage(scanResult) {
  const rc = readCoverageOf(scanResult);
  if (!rc) return false;
  const entries = Object.entries(rc.statuses).filter(([, n]) => !(typeof n === "number" && n <= 0));
  return entries.length > 0 && entries.every(([k]) => isTransientReadStatus(k));
}

function isTransientErrorText(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  if (MODULE_LOAD_ERROR_RE.test(text)) return false;
  if (DETERMINISTIC_ENGINE_ERROR_RE.test(text)) return false;
  return TRANSIENT_ERROR_RE.test(text);
}

function isTransientCrashReason(raw) {
  return typeof raw === "string" && isTransientErrorText(raw);
}

/**
 * Whether a rescan of the same commit could judge differently (contract
 * docs/contracts/verdict-coverage.v3.json). Pure, no I/O; always returns a
 * strict boolean (true or false).
 *
 * @param {object|null|undefined} scanResult
 * @param {object} [verdict]  the `computeGateVerdict` result (computed if omitted)
 * @param {"passed"|"failed"|"error"|"pending"} [status]  callback status (derived if omitted)
 * @returns {boolean}
 */
function classifyCallbackRetryable(scanResult, verdict, status) {
  const result = scanResult && typeof scanResult === "object" ? scanResult : null;
  const v = verdict || computeGateVerdict(result || {}, "strict");
  let s = status;
  if (!s) {
    if (v.state === "pending") s = "pending";
    else if (v.state === "error") s = "error";
    else if (v.state === "failure") s = "failed";
    else if (v.cut || (result && fallbackSentence(result))) s = "error";
    else s = "passed";
  }

  // Complete deterministic pass or deterministic block: rescanning judges the same.
  if (s === "passed" || s === "failed") return false;
  if (!result) return false;

  // Interim deadline-partial read while the worker's own retry is queued.
  if (s === "pending") return isTransientReadCoverage(result);

  // Explicit scan failure (`result.error` or non-complete status).
  if (result.error || (result.status && result.status !== "complete")) {
    const meta = result.engineMeta && typeof result.engineMeta === "object" ? result.engineMeta : null;
    const reason = (typeof result.notCheckedReason === "string" && result.notCheckedReason)
      || (meta && typeof meta.engineReason === "string" && meta.engineReason)
      || "";
    if (reason) {
      if (reason.startsWith("engine:")) {
        if (RETRYABLE_ENGINE_REASONS.has(reason)) return true;
        if (TERMINAL_ENGINE_REASONS.has(reason)) return false;
        if (reason === "engine:crashed") {
          const detail = [meta && meta.threadKilled, result.error].filter((x) => typeof x === "string" && x).join(" ");
          return isTransientErrorText(detail);
        }
        return false;
      }
      if (reason.startsWith("git-host:")) {
        return RETRYABLE_GIT_HOST_KINDS.has(reason.slice("git-host:".length));
      }
      if (RETRYABLE_REASON_CODES.has(reason)) return true;
      if (TERMINAL_REASON_CODES.has(reason)) return false;
    }
    return isTransientErrorText(typeof result.error === "string" ? result.error : "");
  }

  // Read-partial coverage (429/5xx/network/deadline vs 404/401/403).
  if (readCoverageOf(result)) return isTransientReadCoverage(result);

  // Unread changed files: only pure fetch-failed is transient (file-cap / oversize / binary are deterministic).
  if (v.unreadChanged) {
    if (result.changedSetUnknown === true) return false;
    const byReason = result.changedUnread && typeof result.changedUnread === "object" ? result.changedUnread.byReason : null;
    const active = Object.entries(byReason || {}).filter(([, n]) => Number.isInteger(n) && n > 0).map(([r]) => r);
    return active.length > 0 && active.every((r) => r === "fetch-failed");
  }

  // Unattributed diff-scope fallback is a deterministic property of the diff.
  if (v.diffScopeFallback) return false;

  // Cut run: crashed module(s) or budget/interruption cut.
  if (v.cut) {
    const meta = result.engineMeta && typeof result.engineMeta === "object" ? result.engineMeta : null;
    const engineReason = meta && typeof meta.engineReason === "string" ? meta.engineReason : "";
    if (engineReason && TERMINAL_ENGINE_REASONS.has(engineReason)) return false;
    if (v.cut.crashedCount > 0) {
      const liveCrashed = (Array.isArray(result.modules) ? result.modules : []).filter((m) => m && m.crashed);
      if (liveCrashed.length === 0) return false;
      return liveCrashed.every((m) => isTransientCrashReason(m.crashed));
    }
    if (meta && meta.interrupted) return true;
    const lic = meta && Array.isArray(meta.licenseNotChecked) ? meta.licenseNotChecked : [];
    const hasDeferred = v.cut.deferred > 0;
    if (lic.length > 0 && !hasDeferred) return false;
    if (v.cut.byBudget) return true;
    return false;
  }

  // Engine fallback or any other unclassified error: deterministic by default.
  return false;
}

module.exports = {
  classifyCallbackRetryable,
  isTransientReadStatus,
  isTransientReadCoverage,
  isTransientErrorText,
};
