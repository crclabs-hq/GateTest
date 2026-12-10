'use strict';
/**
 * Digest coalescer (GT-C.27): ONE digest per destination, high-signal events only (new blocking
 * finding on the default branch, pass -> blocked flip, secret found, scan failed or NOT CHECKED),
 * deduplicated by finding identity, with counts for the rest. Nothing high-signal emits nothing.
 * Pure: no clock, no I/O. Delivery state lives in Postgres (notify-store); posts go through
 * guardedFetch and never log or return a webhook URL or token.
 */

const { ruleIdentity } = require('../../../src/core/rule-identity.js');
const { guardedFetch, GuardedFetchError } = require('./guarded-fetch');

const LABELS = { finding: 'New blocking finding', verdict_flip: 'Verdict flipped to blocked', secret_found: 'Secret found', scan_failed: 'Scan failed', not_checked: 'Scan NOT CHECKED' };

function isDefaultBranch(e) {
  return Boolean(e.branch) && e.branch === (e.defaultBranch || 'main');
}

/** The high-signal type of an event, or null when it is low signal. */
function signalType(e) {
  if (!e || typeof e !== 'object') return null;
  switch (e.type) {
    case 'finding': return e.blocking === true && isDefaultBranch(e) ? 'finding' : null;
    case 'verdict_flip': return e.from === 'passed' && e.to === 'blocked' ? 'verdict_flip' : null;
    case 'secret_found': return 'secret_found';
    case 'scan_failed': return 'scan_failed';
    case 'not_checked': return 'not_checked';
    default: return null;
  }
}

/** Deduplication identity: same repo, same type, same rule at the same file is one finding. */
function eventKey(type, e) {
  const check = e.check || { name: e.rule || '', file: e.file };
  const rule = type === 'finding' || type === 'secret_found' ? ruleIdentity(check) : String(e.branch || '');
  return [type, e.repo || '', rule, (check && (check.file || check.filePath)) || ''].join('|');
}

function inWindow(e, window) {
  if (!window) return true;
  const t = new Date(e.ts).getTime();
  return Number.isFinite(t) && t >= new Date(window.start).getTime() && t < new Date(window.end).getTime();
}

/** @returns {{ destination: object, digest: object }[]} one entry per destination, none when quiet */
function coalesce(events, opts = {}) {
  const destinations = Array.isArray(opts.destinations) ? opts.destinations : [];
  const list = (Array.isArray(events) ? events : []).filter((e) => e && inWindow(e, opts.window));
  const seen = new Map();
  let lowSignal = 0;
  let duplicates = 0;
  for (const e of list) {
    const type = signalType(e);
    if (!type) { lowSignal += 1; continue; }
    const key = eventKey(type, e);
    const hit = seen.get(key);
    if (hit) { hit.count += 1; duplicates += 1; continue; }
    const check = e.check || {};
    seen.set(key, {
      key, type, label: LABELS[type], repo: e.repo || 'unknown', count: 1, ts: e.ts,
      rule: type === 'finding' || type === 'secret_found' ? ruleIdentity({ name: check.name || e.rule || '', file: check.file }) : undefined,
      file: check.file || undefined,
      detail: e.detail ? String(e.detail).slice(0, 300) : undefined,
    });
  }
  if (seen.size === 0) return [];
  const digest = {
    window: opts.window ? { start: new Date(opts.window.start).toISOString(), end: new Date(opts.window.end).toISOString() } : null,
    events: [...seen.values()],
    counts: { total: list.length, highSignal: seen.size, duplicates, lowSignal },
  };
  return destinations.map((destination) => ({ destination, digest }));
}

/** POST one JSON payload (the only egress): guardedFetch, no redirects; errors never carry the URL or token. */
async function postJson(url, payload, headers = {}, opts = {}) {
  if (!/^https:\/\//i.test(String(url || '').trim())) return { ok: false, error: 'destination must be https' };
  try {
    const { response } = await guardedFetch(String(url).trim(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    }, { follow: false, ...(opts.guard || {}) });
    return response.status >= 200 && response.status < 300 ? { ok: true } : { ok: false, error: `destination answered ${response.status}` };
  } catch (e) {
    if (e instanceof GuardedFetchError) return { ok: false, error: `destination refused (${e.reason})` };
    return { ok: false, error: e && e.name === 'TimeoutError' ? 'timeout' : 'request failed' };
  }
}

module.exports = { coalesce, signalType, eventKey, postJson, LABELS };
