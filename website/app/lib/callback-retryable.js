'use strict';

/**
 * Verdict-coverage.v3 (GT-F.250): pure classifier deciding whether a rescan of
 * the same commit could judge differently (`true`: deadline/time-budget cut,
 * transient 408/425/429/5xx/network read or fetch error, host/worker restart,
 * memory deferral/busy/load cut; `false`: complete pass/block, module load or
 * deterministic crash/engine error, 401/403/404, file cap/oversize; unknown
 * defaults to `false`). Pure, no I/O.
 */

const { computeGateVerdict, fallbackSentence, readCoverageOf } = require("./gate-verdict");

const RETRYABLE_ENGINE_REASONS = new Set(["engine:memory-budget", "engine:busy", "engine:could-not-start", "engine:timeout"]);
const TERMINAL_ENGINE_REASONS = new Set(["engine:out-of-memory", "engine:result-too-large"]);
const RETRYABLE_GIT_HOST_KINDS = new Set(["host_error", "unreachable", "server_credential_rejected", "host_busy"]);
const RETRYABLE_REASON_CODES = new Set(["budget_exceeded", "deadline", "host_restart", "worker_restart", "memory_deferral", "load_cut"]);
const TERMINAL_REASON_CODES = new Set(["gitlab:not-accessible", "module_load_error", "deterministic_error", "refused", "not_found"]);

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
  if (MODULE_LOAD_ERROR_RE.test(text) || DETERMINISTIC_ENGINE_ERROR_RE.test(text)) return false;
  return TRANSIENT_ERROR_RE.test(text);
}

/** Whether a rescan of the same commit could judge differently (docs/contracts/verdict-coverage.v3.json). */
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

  if (s === "passed" || s === "failed" || !result) return false;
  if (s === "pending") return isTransientReadCoverage(result);

  if (result.error || (result.status && result.status !== "complete")) {
    const meta = result.engineMeta && typeof result.engineMeta === "object" ? result.engineMeta : null;
    const reason = (typeof result.notCheckedReason === "string" && result.notCheckedReason)
      || (meta && typeof meta.engineReason === "string" && meta.engineReason) || "";
    if (reason) {
      if (reason.startsWith("engine:")) {
        if (RETRYABLE_ENGINE_REASONS.has(reason)) return true;
        if (TERMINAL_ENGINE_REASONS.has(reason)) return false;
        if (reason === "engine:crashed") {
          return isTransientErrorText([meta && meta.threadKilled, result.error].filter((x) => typeof x === "string" && x).join(" "));
        }
        return false;
      }
      if (reason.startsWith("git-host:")) return RETRYABLE_GIT_HOST_KINDS.has(reason.slice("git-host:".length));
      if (RETRYABLE_REASON_CODES.has(reason)) return true;
      if (TERMINAL_REASON_CODES.has(reason)) return false;
    }
    return isTransientErrorText(typeof result.error === "string" ? result.error : "");
  }

  if (readCoverageOf(result)) return isTransientReadCoverage(result);

  if (v.unreadChanged) {
    if (result.changedSetUnknown === true) return false;
    const byReason = result.changedUnread && typeof result.changedUnread === "object" ? result.changedUnread.byReason : null;
    const active = Object.entries(byReason || {}).filter(([, n]) => Number.isInteger(n) && n > 0).map(([r]) => r);
    return active.length > 0 && active.every((r) => r === "fetch-failed");
  }

  if (v.diffScopeFallback) return false;

  if (v.cut) {
    const meta = result.engineMeta && typeof result.engineMeta === "object" ? result.engineMeta : null;
    const engineReason = meta && typeof meta.engineReason === "string" ? meta.engineReason : "";
    if (engineReason && TERMINAL_ENGINE_REASONS.has(engineReason)) return false;
    if (v.cut.crashedCount > 0) {
      const liveCrashed = (Array.isArray(result.modules) ? result.modules : []).filter((m) => m && m.crashed);
      return liveCrashed.length > 0 && liveCrashed.every((m) => typeof m.crashed === "string" && isTransientErrorText(m.crashed));
    }
    if (meta && meta.interrupted) return true;
    const lic = meta && Array.isArray(meta.licenseNotChecked) ? meta.licenseNotChecked : [];
    if (lic.length > 0 && !(v.cut.deferred > 0)) return false;
    return Boolean(v.cut.byBudget);
  }

  return false;
}

module.exports = { classifyCallbackRetryable, isTransientReadStatus, isTransientReadCoverage, isTransientErrorText };
