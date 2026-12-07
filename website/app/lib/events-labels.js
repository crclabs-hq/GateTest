'use strict';
/** Pure handler for POST /api/events/labels (ADR-025 stage 2, GT-F.223). */

const { verifySignalSignature } = require('./events-push');
const { merjaxEnv } = require('./git-host-config');
const { publicSchemaReason } = require('./migrate/require-schema');
const { validateBatch, parseStrictEmittedAt } = require('../../../src/core/finding-labels-contract');

const MAX_BODY_BYTES = 128 * 1024;
const MAX_PAST_MS = 300 * 1000;
const MAX_FUTURE_MS = 60 * 1000;
const NO_STORE_HEADERS = Object.freeze({ 'Cache-Control': 'private, no-store' });
const reply = (status, body, extra) => ({ status, body, headers: extra ? { ...NO_STORE_HEADERS, ...extra } : { ...NO_STORE_HEADERS } });

async function tryRecordReject(sql, labelsStore, info) {
  if (typeof sql !== 'function' || !labelsStore || typeof labelsStore.recordLabelReject !== 'function') return;
  try { await labelsStore.recordLabelReject(sql, info); } catch (err) {
    if (!err || err.code !== 'schema_not_checked') console.warn('[events-labels] reject audit skipped:', err && err.code ? err.code : 'write_failed');
  }
}

async function processLabelBatch({ rawBody, signatureHeader, env, sql, labelsStore, now = Date.now }) {
  const secret = merjaxEnv('EMITTER_SECRET', env);
  if (!secret) return reply(503, { error: 'secret not set' });
  const bodyStr = typeof rawBody === 'string' ? rawBody : '';
  if (!verifySignalSignature(bodyStr, signatureHeader, secret)) return reply(401, { error: 'invalid signature' });
  if (Buffer.byteLength(bodyStr, 'utf8') > MAX_BODY_BYTES) {
    await tryRecordReject(sql, labelsStore, { host: '', repository: '', reason: 'payload_too_large' });
    return reply(413, { error: 'payload_too_large' });
  }
  let parsed;
  try { parsed = JSON.parse(bodyStr); } catch {
    await tryRecordReject(sql, labelsStore, { host: '', repository: '', reason: 'malformed_json' });
    return reply(400, { error: 'malformed: invalid JSON' });
  }
  const errors = validateBatch(parsed);
  if (errors.length > 0) {
    const obj = parsed && typeof parsed === 'object' ? parsed : {};
    await tryRecordReject(sql, labelsStore, { host: obj.host || '', repository: obj.repository || '', reason: 'schema_invalid' });
    return reply(400, { error: 'malformed', details: errors.slice(0, 50) });
  }
  const emittedMs = parseStrictEmittedAt(parsed.emittedAt);
  const nowMs = Number(now());
  if (!Number.isFinite(emittedMs) || (nowMs - emittedMs) > MAX_PAST_MS || (emittedMs - nowMs) > MAX_FUTURE_MS) {
    await tryRecordReject(sql, labelsStore, { host: parsed.host, repository: parsed.repository, reason: 'stale_batch' });
    return reply(401, { error: 'stale_batch' });
  }
  let res;
  try { res = await labelsStore.recordFindingLabels(sql, parsed); } catch (err) {
    if (err && err.code === 'schema_not_checked') return reply(503, { error: 'not_checked', reason: 'schema_behind', detail: publicSchemaReason(err) });
    console.error('[events-labels] storage failure:', err && err.code ? err.code : 'unknown');
    return reply(500, { error: 'storage_failed' });
  }
  if (!res.ok) {
    await tryRecordReject(sql, labelsStore, { host: parsed.host, repository: parsed.repository, reason: res.code });
    if (res.code === 'unknown_finding_id') return reply(422, { error: 'unknown_finding_id', unknownIds: (res.unknownIds || []).slice(0, 50) });
    return reply(422, { error: res.code || 'finding_mismatch', mismatchedIds: (res.mismatchedIds || []).slice(0, 50) });
  }
  if (res.accepted === 0 && res.duplicates > 0) return reply(200, { duplicate: true, accepted: 0, duplicates: res.duplicates, total: res.total });
  return reply(202, { accepted: res.accepted, duplicates: res.duplicates, total: res.total });
}

module.exports = { processLabelBatch, MAX_BODY_BYTES, MAX_PAST_MS, MAX_FUTURE_MS, NO_STORE_HEADERS };
