'use strict';

/** Multi-channel verdict callback resend & dead-letter error persistence (KI 126b/c). */
const { computeGateVerdict, commitStateOf, diffScopeLead } = require('./gate-verdict');
const { redactForLog } = require('./api-error');
const { merjaxEnv, gitHostBaseUrl } = require('./git-host-config');
const { siteUrl } = require('./site-url');
const { buildMarkdownComment } = require('./github-callback');
const { jsonbSafeStringify } = require('../../../src/core/finding-text');
const prCommentLib = require('../../../lib/pr-comment');

const CALLBACK_CHANNELS = Object.freeze(['hook', 'commitStatus', 'prComment']);
const CHANNEL_STATES = Object.freeze(['delivered', 'undelivered', 'not_configured', 'skipped']);
const PAID_SCAN_TIERS = new Set(['quick', 'full', 'scan_fix', 'forensic', 'continuous']);
const REASON_TOKEN_RE = /^[a-z0-9:_-]{1,64}$/i;
const CREDENTIAL_URL_RE = /(https?:\/\/)[^/\s@]+@/gi;
const SIG_QUERY_RE = /([?&]sig=)[^&\s]+/gi;
const HOST_PAT_RE = /\bglc_[A-Za-z0-9_-]{8,}/g;

function sanitizeErrorText(text) {
  const pre = String(text || 'scan failed (not checked)')
    .replace(CREDENTIAL_URL_RE, '$1[redacted]@')
    .replace(SIG_QUERY_RE, '$1[redacted]')
    .replace(HOST_PAT_RE, '[redacted]');
  return redactForLog(pre).trim().slice(0, 500) || 'scan failed (not checked)';
}

/** Bounded, secret-free per-channel delivery map for `metadata.callback.channels`. */
function sanitizeCallbackChannels(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const name of CALLBACK_CHANNELS) {
    const entry = raw[name];
    if (!entry || typeof entry !== 'object' || !CHANNEL_STATES.includes(entry.state)) continue;
    const status = Number(entry.status);
    out[name] = { state: entry.state, status: Number.isFinite(status) && status >= 0 ? Math.trunc(status) : 0 };
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Bounded, secret-free dead-letter error result; always `status:'failed'` with non-empty `error`. */
function sanitizeErrorScanResult(scanResult, fallbackError) {
  const src = scanResult && typeof scanResult === 'object' ? scanResult : {};
  const duration = Number(src.duration);
  const out = {
    status: 'failed', modules: [], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0,
    duration: Number.isFinite(duration) && duration >= 0 ? Math.round(duration) : 0,
    error: sanitizeErrorText(src.error || fallbackError),
  };
  if (typeof src.notCheckedReason === 'string' && REASON_TOKEN_RE.test(src.notCheckedReason)) out.notCheckedReason = src.notCheckedReason;
  const engineReason = src.engineMeta && typeof src.engineMeta === 'object' ? src.engineMeta.engineReason : null;
  if (typeof engineReason === 'string' && REASON_TOKEN_RE.test(engineReason)) out.engineMeta = { engineReason, gateStatus: 'NOT_CHECKED' };
  return out;
}

function parseMetadataObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch (err) {
      console.warn('[callback-resend] invalid row metadata JSON:', err && err.message ? err.message : 'Error');
      return null;
    }
  }
  return null;
}

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function resolvePaidFields(obj) {
  if (hasOwn(obj, 'isPaidScan')) return obj.isPaidScan === true;
  if (obj.paid === true && typeof obj.tier === 'string') {
    return PAID_SCAN_TIERS.has(obj.tier.trim().toLowerCase());
  }
  return false;
}

/**
 * Canonical fail-closed paid-scan resolver (ADR-029, GT-F.266).
 * Missing, malformed, or non-boolean paid signals always fail closed to `false`
 * without falling through to downstream fields.
 */
function resolveIsPaidScan(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const { isPaidScan, row, metadata, scanResult } = input;
  if (isPaidScan !== undefined) return isPaidScan === true;

  const hasRow = row !== undefined && row !== null;
  if (hasRow) {
    if (typeof row !== 'object' || Array.isArray(row)) return false;
    if (row.isPaidScan !== undefined) return row.isPaidScan === true;
  }

  let meta = null;
  if (metadata !== undefined) {
    if (metadata === null) return false;
    meta = parseMetadataObject(metadata);
    if (!meta) return false;
  } else if (hasRow && row.metadata !== undefined && row.metadata !== null) {
    meta = parseMetadataObject(row.metadata);
    if (!meta) return false;
  }

  if (meta && (hasOwn(meta, 'isPaidScan') || hasOwn(meta, 'paid') || hasOwn(meta, 'tier'))) {
    return resolvePaidFields(meta);
  }
  if (scanResult && typeof scanResult === 'object' && !Array.isArray(scanResult)) {
    return resolvePaidFields(scanResult);
  }
  return false;
}

const callbackOf = (row) => {
  const meta = row && typeof row === 'object' && !Array.isArray(row) ? parseMetadataObject(row.metadata) : null;
  return meta ? meta.callback : null;
};
const parseOwnerRepo = (repo) => {
  const parts = typeof repo === 'string' ? repo.split('/') : [];
  return parts.length === 2 && parts[0] && parts[1] ? { owner: parts[0], repo: parts[1] } : null;
};

function hostAuthHeaders(url, baseUrl, token) {
  try {
    if (token && new URL(url).origin === new URL(baseUrl).origin) return { Authorization: `Bearer ${token}` };
  } catch (err) {
    console.warn('[callback-resend] invalid host url:', err && err.message ? err.message : 'Error');
  }
  return {};
}

function makeHostApiRequest({ env, fetchImpl, retryTransient, sleepImpl, timeoutMs }) {
  const token = (merjaxEnv('API_TOKEN', env) || '').trim();
  if (!token) return null;
  const baseUrl = gitHostBaseUrl(env);
  const doFetch = fetchImpl || fetch;
  return async (method, apiPath, body) => {
    const url = new URL(apiPath, baseUrl).href;
    const payload = body ? jsonbSafeStringify(body) : undefined;
    const headers = { Accept: 'application/json', 'User-Agent': 'GateTest/1.2.0', ...hostAuthHeaders(url, baseUrl, token), ...(payload ? { 'Content-Type': 'application/json' } : {}) };
    return retryTransient(async () => {
      const r = await doFetch(url, {
        method, headers, ...(payload ? { body: payload } : {}),
        signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(timeoutMs) : undefined,
      });
      const status = r && typeof r.status === 'number' ? r.status : 0;
      const ra = r && r.headers && typeof r.headers.get === 'function' ? r.headers.get('retry-after') : null;
      let data = null;
      if (r && typeof r.json === 'function') { try { data = await r.json(); } catch { data = null; } }
      return { status: r && r.ok ? status || 200 : status || 599, retryAfter: ra, data };
    }, { sleepImpl });
  };
}

async function sendCommitStatusChannel({ owner, repo, sha, scanResult, isPaidScan, env, fetchImpl, sleepImpl, postStatusImpl, retryTransient, timeoutMs }) {
  const paid = resolveIsPaidScan({ isPaidScan, scanResult });
  const verdict = computeGateVerdict(scanResult, 'strict', { isPaidScan: paid });
  const state = commitStateOf(scanResult, verdict);
  const description = `${diffScopeLead(verdict)}${verdict.reason || ''}`.slice(0, 140);
  const targetUrl = `${siteUrl()}/scan/status`;
  try {
    let res;
    if (typeof postStatusImpl === 'function') {
      res = await retryTransient(() => postStatusImpl({ owner, repo, sha, state, context: 'gatetest / scan', description, targetUrl, scanResult, verdict, isPaidScan: paid, env }), { sleepImpl });
    } else {
      const request = makeHostApiRequest({ env, fetchImpl, retryTransient, sleepImpl, timeoutMs });
      if (!request) return { sent: false, reason: 'missing-config', status: 0 };
      const apiPath = `/api/v2/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/statuses/${encodeURIComponent(sha)}`;
      res = await request('POST', apiPath, { state, context: 'gatetest / scan', description, target_url: targetUrl });
    }
    const status = res && typeof res.status === 'number' ? (res.status === 599 ? 0 : res.status) : 0;
    return status >= 200 && status < 300 ? { sent: true, status } : { sent: false, reason: 'non-ok', status };
  } catch (err) {
    console.warn('[callback-resend] commit status retry failed:', err && err.message ? err.message : 'Error');
    return { sent: false, reason: 'fetch-error', status: 0 };
  }
}

async function sendPrCommentChannel({ owner, repo, prNumber, repository, sha, scanResult, isPaidScan, env, fetchImpl, sleepImpl, upsertPrCommentImpl, retryTransient, timeoutMs }) {
  const paid = resolveIsPaidScan({ isPaidScan, scanResult });
  const body = buildMarkdownComment(repository, sha, scanResult, `${siteUrl()}/scan/status`, 'strict', {
    webBase: gitHostBaseUrl(env), host: 'gluecron', isPaidScan: paid, // retired-ok: existing host identifier for comment template
  });
  try {
    let res;
    if (typeof upsertPrCommentImpl === 'function') {
      res = await upsertPrCommentImpl({ owner, repo, prNumber, body, marker: prCommentLib.PR_COMMENT_MARKER, repository, sha, scanResult, isPaidScan: paid, env });
    } else {
      const request = makeHostApiRequest({ env, fetchImpl, retryTransient, sleepImpl, timeoutMs });
      if (!request) return { sent: false, reason: 'missing-config', status: 0 };
      const port = prCommentLib.gluecronCommentPort({ request, owner, repo, prNumber }); // retired-ok: existing port export
      res = await prCommentLib.upsertPrComment({ port, body, marker: prCommentLib.PR_COMMENT_MARKER });
    }
    const status = res && typeof res.status === 'number' ? (res.status === 599 ? 0 : res.status) : 0;
    return res && res.ok ? { sent: true, status: status || 200 } : { sent: false, reason: (res && res.reason) || 'non-ok', status };
  } catch (err) {
    console.warn('[callback-resend] PR comment retry failed:', err && err.message ? err.message : 'Error');
    return { sent: false, reason: 'fetch-error', status: 0 };
  }
}

async function answeringRow(row, queueStore, sql) {
  const cb = callbackOf(row);
  if (!cb || cb.via === undefined || cb.via === null) return { row };
  if (typeof queueStore.getScanById !== 'function') return { reason: 'not-checked' };
  const chosen = await queueStore.getScanById(cb.via, sql);
  const sameRepo = chosen && String(chosen.repository || '').toLowerCase() === String(row.repository || '').toLowerCase();
  return sameRepo && chosen.sha === row.sha ? { row: chosen } : { reason: 'identity-mismatch' };
}

function planChannelRetries({ row, cb, prior, env, isRetryableDelivery, validPullRequestNumber, postStatusImpl, upsertPrCommentImpl }) {
  const ownerRepo = parseOwnerRepo(row.repository);
  const prNumber = validPullRequestNumber(row.pull_request_number);
  const toRetry = [];
  const permanentStatuses = [];
  if (prior) {
    const nextChannels = { ...prior };
    for (const ch of CALLBACK_CHANNELS) {
      const entry = prior[ch];
      if (!entry || entry.state !== 'undelivered') continue;
      if (ch === 'commitStatus' && !ownerRepo) { nextChannels[ch] = { state: 'skipped', status: 0 }; continue; }
      if (ch === 'prComment' && (!ownerRepo || prNumber === null)) { nextChannels[ch] = { state: 'skipped', status: 0 }; continue; }
      if (isRetryableDelivery(entry.status)) toRetry.push(ch);
      else permanentStatuses.push(entry.status);
    }
    return { toRetry, permanentStatuses, nextChannels, ownerRepo, prNumber };
  }
  if (!isRetryableDelivery(cb.status)) return { toRetry: [], permanentStatuses: [Number(cb.status)], nextChannels: null, ownerRepo, prNumber };
  toRetry.push('hook');
  const hasApi = Boolean((merjaxEnv('API_TOKEN', env) || '').trim());
  const nextChannels = { hook: { state: 'undelivered', status: Number(cb.status) || 0 }, commitStatus: { state: 'skipped', status: 0 }, prComment: { state: 'skipped', status: 0 } };
  if (ownerRepo && (hasApi || typeof postStatusImpl === 'function')) { toRetry.push('commitStatus'); nextChannels.commitStatus = { state: 'undelivered', status: 0 }; }
  if (ownerRepo && prNumber !== null && (hasApi || typeof upsertPrCommentImpl === 'function')) { toRetry.push('prComment'); nextChannels.prComment = { state: 'undelivered', status: 0 }; }
  return { toRetry, permanentStatuses, nextChannels, ownerRepo, prNumber };
}

async function resendRow(row, deps) {
  const { sql, queueStore, env = process.env, fetchImpl, sleepImpl, postStatusImpl, upsertPrCommentImpl, sendHook, retryTransient, isRetryableDelivery, eventIdArgOf, validPullRequestNumber, maxResends, timeoutMs } = deps;
  const cb = callbackOf(row);
  if (!row || !cb || cb.state !== 'undelivered') return { resent: false, reason: 'nothing-to-resend' };
  const isDead = row.status === 'dead';
  const scanResult = row.status === 'done' && row.result_json && typeof row.result_json === 'object'
    ? row.result_json
    : (isDead && cb.errorResult && typeof cb.errorResult === 'object' ? sanitizeErrorScanResult(cb.errorResult, row.last_error) : null);
  if (!scanResult) return { resent: false, reason: 'nothing-to-resend' };

  const plan = planChannelRetries({ row, cb, prior: sanitizeCallbackChannels(cb.channels), env, isRetryableDelivery, validPullRequestNumber, postStatusImpl, upsertPrCommentImpl });
  if (plan.toRetry.length === 0) return plan.permanentStatuses.length > 0 ? { resent: false, reason: 'refused-permanently', status: plan.permanentStatuses[0] } : { resent: false, reason: 'nothing-to-resend' };
  const resends = Number(cb.resends) || 0;
  if (resends >= maxResends) return { resent: false, reason: 'resend-cap' };

  const isPaidScan = resolveIsPaidScan({ isPaidScan: deps.isPaidScan, row, scanResult });
  const nextChannels = { ...plan.nextChannels };
  let lastFailReason = null;
  let lastOkStatus = 200;
  for (const ch of plan.toRetry) {
    const out = ch === 'hook'
      ? await sendHook({ repository: row.repository, sha: row.sha, ref: row.ref || undefined, scanResult, pullRequestNumber: row.pull_request_number, isPaidScan, ...eventIdArgOf(row), env, fetchImpl, sleepImpl })
      : ch === 'commitStatus'
        ? await sendCommitStatusChannel({ owner: plan.ownerRepo.owner, repo: plan.ownerRepo.repo, sha: row.sha, scanResult, isPaidScan, env, fetchImpl, sleepImpl, postStatusImpl, retryTransient, timeoutMs })
        : await sendPrCommentChannel({ owner: plan.ownerRepo.owner, repo: plan.ownerRepo.repo, prNumber: plan.prNumber, repository: row.repository, sha: row.sha, scanResult, isPaidScan, env, fetchImpl, sleepImpl, upsertPrCommentImpl, retryTransient, timeoutMs });
    if (out.sent) { nextChannels[ch] = { state: 'delivered', status: out.status || 200 }; lastOkStatus = out.status || 200; }
    else { nextChannels[ch] = { state: 'undelivered', status: out.status || 0 }; lastFailReason = out.reason || 'non-ok'; }
  }

  const remaining = CALLBACK_CHANNELS.map((c) => nextChannels[c]).filter((e) => e && e.state === 'undelivered');
  const allDelivered = remaining.length === 0;
  const failEntry = remaining.find((e) => e.status && isRetryableDelivery(e.status)) || remaining.find((e) => e.status);
  const status = allDelivered ? lastOkStatus : (failEntry ? failEntry.status : 0);
  await queueStore.recordCallbackDelivery(row.id, {
    outcome: allDelivered ? 'delivered' : 'failed', state: allDelivered ? 'delivered' : 'undelivered',
    status, resends: resends + 1, channels: nextChannels, ...(isDead && !allDelivered ? { errorResult: scanResult } : {}),
  }, sql);
  return { resent: allDelivered, attempted: true, reason: allDelivered ? 'delivered' : (lastFailReason || 'non-ok'), status, channels: nextChannels };
}

async function resendUndeliveredVerdict(args, deps) {
  try {
    const { eventId, repository, sha, sql, queueStore, env, fetchImpl, sleepImpl, postStatusImpl, upsertPrCommentImpl, isPaidScan } = args || {};
    if (!queueStore || typeof queueStore.getScanByEventId !== 'function' || typeof queueStore.recordCallbackDelivery !== 'function') return { resent: false, reason: 'not-checked' };
    const row = await queueStore.getScanByEventId(eventId, sql);
    if (!row || row.repository !== repository || row.sha !== sha) return { resent: false, reason: 'identity-mismatch' };
    const chosen = await answeringRow(row, queueStore, sql);
    if (chosen.reason) return { resent: false, reason: chosen.reason };
    return await resendRow(chosen.row, { ...deps, sql, queueStore, env: env || process.env, fetchImpl, sleepImpl, postStatusImpl, upsertPrCommentImpl, ...(isPaidScan !== undefined ? { isPaidScan } : {}) });
  } catch (err) { // error-ok: the duplicate response must not depend on the re-send
    console.error('[callback-resend] re-send failed:', err && err.message ? err.message : err);
    return { resent: false, reason: 'resend-error' };
  }
}

async function deliverDeadLetterCallback({ job, scanResult, fallbackError, sendCallback, callWithRetry, recordDelivery, queueStore, sql, logLabel, callbackArgs }) {
  const startedAt = Date.now();
  let callback;
  let threw = false;
  const resolvedArgs = callbackArgs && typeof callbackArgs === 'object'
    ? { ...callbackArgs, isPaidScan: resolveIsPaidScan({ isPaidScan: callbackArgs.isPaidScan, row: job, scanResult }) }
    : callbackArgs;
  try {
    if (sendCallback) callback = await callWithRetry(() => sendCallback(resolvedArgs));
  } catch (err) {
    threw = true;
    console.error(`[scan-worker] ${logLabel} failed after retries:`, err && err.message ? err.message : err);
    callback = { delivery: 'undelivered', status: 0 };
  }
  const d = callback && typeof callback === 'object' ? callback.delivery : undefined;
  const errorResult = d === 'undelivered' || threw ? sanitizeErrorScanResult(scanResult, fallbackError) : undefined;
  const delivery = await recordDelivery({ queueStore, sql, job, callback, ms: Date.now() - startedAt, hasSender: Boolean(sendCallback), errorResult });
  return { delivery, callback, failed: threw || d === 'undelivered', skipped: d === 'not_configured' };
}

module.exports = { CALLBACK_CHANNELS, CHANNEL_STATES, resolveIsPaidScan, sanitizeCallbackChannels, sanitizeErrorScanResult, resendUndeliveredVerdict, deliverDeadLetterCallback };
