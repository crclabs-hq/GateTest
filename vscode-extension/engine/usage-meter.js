'use strict';
// =============================================================================
// usage-meter.js — the customer's 30-day usage in the editor's status bar.
//
// Plain CommonJS with no `vscode` import, like engine-bridge.js, so the repo's
// node:test suite loads it directly (tests/vscode-usage-statusbar.test.js).
//
// Three states, never collapsed (Doctrine #1):
//   none         no API key available     -> no segment, no tooltip, no request
//   ok           the report came back     -> "$3.42 · 128 scans" + a breakdown
//   not_checked  the request failed       -> NO number (a stale one would read
//                                            as fresh); the tooltip says why
//
// Hits GET {apiBaseUrl}/api/v1/usage. The base URL is whatever the
// gatetest.apiBaseUrl setting holds — this file names no host.
// =============================================================================

const KEY_ENV = 'GATETEST_API_KEY';
/** SecretStorage id for the key typed into "Set API Key" (never a setting: settings.json gets synced and committed). */
const KEY_STORAGE_ID = 'gatetest.usageApiKey';
const WINDOW_DAYS = 30;
/** One attempt per hour, success or failure: a flapping network must not turn into a request loop. */
const REFRESH_MS = 60 * 60 * 1000;
const TIMEOUT_MS = 10000;
const DAY_MS = 24 * 60 * 60 * 1000;

const NONE = Object.freeze({ state: 'none', text: '', tooltip: '', reason: null });

/** The stored key wins over the environment; blank values count as unset. */
function resolveKey(storedValue, env) {
  const fromStore = typeof storedValue === 'string' ? storedValue.trim() : '';
  if (fromStore) return fromStore;
  const fromEnv = env && typeof env[KEY_ENV] === 'string' ? env[KEY_ENV].trim() : '';
  return fromEnv || '';
}

/** Dollars from the ledger's estimate: cents when they show, four places below a cent. */
function formatUsd(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '$?';
  if (n === 0) return '$0.00';
  return n >= 0.01 ? `$${n.toFixed(2)}` : `$${n.toFixed(4)}`;
}

function count(n) {
  return typeof n === 'number' && Number.isFinite(n) ? Math.round(n) : 0;
}

function plural(n, word) {
  return `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;
}

/** The request URL, or null when the base is missing/unsafe (the key must not travel over plain http). */
function usageUrl(baseUrl, now) {
  let base;
  try {
    base = new URL(String(baseUrl || '').trim());
  } catch {
    return null;
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && loopback)) return null;
  const from = new Date(now - WINDOW_DAYS * DAY_MS).toISOString();
  return `${base.origin}/api/v1/usage?from=${encodeURIComponent(from)}`;
}

/** A report body -> the ok state. An account with no events gets a sentence, not "$0.00". */
function buildOk(report) {
  const s = report && typeof report === 'object' ? report.summary : null;
  if (!s || typeof s !== 'object') return null;
  const events = count(s.events);
  const scans = count(s.scans);
  if (events === 0 && scans === 0) {
    const tooltip = `GateTest usage, last ${WINDOW_DAYS} days: none recorded yet.`;
    return { state: 'ok', text: '', tooltip, reason: null };
  }
  const tooltip = [
    `GateTest usage, last ${WINDOW_DAYS} days (estimated from recorded tokens)`,
    `Spend: ${formatUsd(s.usdEstimated)}`,
    `Scans: ${scans.toLocaleString('en-US')}`,
    `AI calls: ${count(s.aiCalls).toLocaleString('en-US')}`,
    `Tokens: ${count(s.tokensTotal).toLocaleString('en-US')}`,
  ].join('\n');
  return { state: 'ok', text: `${formatUsd(s.usdEstimated)} · ${plural(scans, 'scan')}`, tooltip, reason: null };
}

function notChecked(reason, key) {
  const safe = key ? String(reason).split(key).join('[key]') : String(reason);
  return { state: 'not_checked', text: '', tooltip: `GateTest usage: not checked: ${safe}`, reason: safe };
}

function httpReason(status) {
  if (status === 401 || status === 403) return `the API key was refused (HTTP ${status})`;
  if (status === 503) return 'the usage service is unavailable (HTTP 503)';
  return `the usage service answered HTTP ${status}`;
}

/** One request. Resolves to a state object; never rejects, never throws. */
async function fetchUsage({ key, baseUrl, fetchFn, now = Date.now(), timeoutMs = TIMEOUT_MS }) {
  if (!key) return NONE;
  const url = usageUrl(baseUrl, now);
  if (!url) return notChecked('gatetest.apiBaseUrl is not a usable https URL', key);
  if (typeof fetchFn !== 'function') return notChecked('no fetch available in this editor', key);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, { headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' }, signal: ctl.signal });
    if (!res || !res.ok) return notChecked(httpReason(res && res.status), key);
    return buildOk(await res.json()) || notChecked('the usage report had no summary', key);
  } catch (err) {
    const why = ctl.signal.aborted ? `no answer within ${timeoutMs / 1000}s` : (err && err.message) || 'request failed';
    return notChecked(why, key);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The meter the extension holds. `refresh()` is throttled to one attempt per
 * REFRESH_MS; `refresh(true)` (settings changed) bypasses that. A cleared key
 * drops the segment at once.
 */
function createUsageMeter({ getKey, getBaseUrl, fetchFn, now = Date.now, onChange }) {
  let current = NONE;
  let lastAttempt = null;
  let inFlight = null;
  const set = (next) => {
    current = next;
    if (typeof onChange === 'function') onChange(next);
  };
  async function run() {
    lastAttempt = now();
    const key = getKey();
    const next = await fetchUsage({ key, baseUrl: getBaseUrl(), fetchFn, now: lastAttempt });
    // The key changed while the request was out: that answer belongs to the old key.
    if (getKey() === key) set(next);
  }
  function refresh(force = false) {
    if (!getKey()) {
      lastAttempt = null;
      if (current !== NONE) set(NONE);
      return Promise.resolve();
    }
    if (inFlight) return inFlight;
    if (!force && lastAttempt !== null && now() - lastAttempt < REFRESH_MS) return Promise.resolve();
    inFlight = run().finally(() => { inFlight = null; });
    return inFlight;
  }
  return { refresh, current: () => current };
}

module.exports = { KEY_ENV, KEY_STORAGE_ID, WINDOW_DAYS, REFRESH_MS, NONE, resolveKey, formatUsd, usageUrl, buildOk, fetchUsage, createUsageMeter };
