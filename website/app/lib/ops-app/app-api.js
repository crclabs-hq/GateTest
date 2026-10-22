'use strict';

/**
 * GateTest Ops app — every endpoint as a plain function:
 *   (context) -> { status, body }
 * The Next route files under app/api/admin/app/** only read the request,
 * build the context (database, Gluecron client, build stamp, ...) and send
 * the answer, so everything below runs under node:test with mocks.
 *
 * context = { sql, headers, method, path, rawBody, now, deps }
 *   headers   Headers-like (.get)
 *   path      request pathname, exactly as signed
 *   deps      { source, stamp, lastPullDeploy, dbPing, fetchSibling,
 *               loadSupportStore, webBase, env, http2 }
 *
 * Every response body is data the owner may see on their own phone; none
 * contains a token, a hash, a key, or another device's anything.
 */

const crypto = require('node:crypto');
const store = require('./device-store');
const { authenticate } = require('./auth');
const { pairDevice } = require('./pairing');
const { buildOverview } = require('./overview');
const { buildMerges, performMerge } = require('./merges');
const { buildOwner, markOwnerDone } = require('./owner');
const { buildSupport } = require('./support');
const { buildSpend } = require('./spend');
const { notifyAdmins } = require('./apns');
const { runTick } = require('./tick');
const { reasonOf } = require('./util');

const err = (status, code, error) => ({ status, body: { error, code } });

function parseJsonBody(rawBody) {
  if (!rawBody || !rawBody.trim()) return { ok: true, value: {} };
  try {
    const value = JSON.parse(rawBody);
    return value && typeof value === 'object' && !Array.isArray(value) ? { ok: true, value } : { ok: false };
  } catch { return { ok: false }; }
}

/** Authenticate (and, when `signed`, verify the signature), then run `fn(device)`. */
async function withDevice(ctx, { signed = false }, fn) {
  const who = await authenticate({ sql: ctx.sql, headers: ctx.headers, method: ctx.method, path: ctx.path, rawBody: ctx.rawBody, signed, now: ctx.now });
  if (!who.ok) return err(who.status, who.code, who.error);
  try {
    return await fn(who.device);
  } catch (e) {
    return err(502, 'not_checked', `could not complete: ${reasonOf(e)}`);
  }
}

const auditFor = (ctx, device, action, target) => (outcome, detail) =>
  store.audit(ctx.sql, { deviceId: device.id, action, target, outcome, detail, now: ctx.now });

/** Audit that never throws, for the outcome rows written after the action happened. */
const quietAudit = (audit) => async (outcome, detail) => {
  if (outcome === 'started') return audit(outcome, detail);
  try { await audit(outcome, detail); } catch { /* error-ok — the action's 'started' row is already recorded */ }
  return undefined;
};

const pair = async (ctx) => {
  const parsed = parseJsonBody(ctx.rawBody);
  return parsed.ok ? pairDevice({ sql: ctx.sql, body: parsed.value, now: ctx.now }) : err(400, 'bad_request', 'body must be a JSON object');
};

const overview = (ctx) => withDevice(ctx, {}, async () => ({
  status: 200,
  body: await buildOverview({
    stamp: ctx.deps.stamp, lastPullDeploy: ctx.deps.lastPullDeploy, dbPing: ctx.deps.dbPing, source: ctx.deps.source,
    fetchSibling: ctx.deps.fetchSibling, spend: () => buildSpend({ sql: ctx.sql, env: ctx.deps.env, now: ctx.now }), now: ctx.now,
  }),
}));

const merges = (ctx) => withDevice(ctx, {}, async () => ({
  status: 200, body: await buildMerges({ source: ctx.deps.source, webBase: ctx.deps.webBase, now: ctx.now }),
}));

const mergeAction = (ctx, number) => withDevice(ctx, { signed: true }, async (device) => {
  const parsed = parseJsonBody(ctx.rawBody);
  if (!parsed.ok) return err(400, 'bad_request', 'body must be a JSON object');
  const audit = quietAudit(auditFor(ctx, device, 'merge', `#${number}`));
  const out = await performMerge({ source: ctx.deps.source, number, head: parsed.value.head, audit });
  if (out.status !== 200) await quietAudit(auditFor(ctx, device, 'merge', `#${number}`))('refused', out.body.code);
  return out;
});

const owner = (ctx) => withDevice(ctx, {}, async () => ({ status: 200, body: await buildOwner({ source: ctx.deps.source, now: ctx.now }) }));

const ownerDone = (ctx, id) => withDevice(ctx, { signed: true }, async (device) =>
  markOwnerDone({ source: ctx.deps.source, id, now: ctx.now, audit: quietAudit(auditFor(ctx, device, 'owner_done', id)) }));

const support = (ctx) => withDevice(ctx, {}, async () => ({ status: 200, body: await buildSupport({ loadStore: ctx.deps.loadSupportStore }) }));

const spend = (ctx) => withDevice(ctx, {}, async () => ({ status: 200, body: await buildSpend({ sql: ctx.sql, env: ctx.deps.env, now: ctx.now }) }));

const registerApns = (ctx) => withDevice(ctx, {}, async (device) => {
  const parsed = parseJsonBody(ctx.rawBody);
  if (!parsed.ok) return err(400, 'bad_request', 'body must be a JSON object');
  const res = await store.setApnsToken(ctx.sql, device.id, parsed.value.token, parsed.value.environment);
  return res.ok ? { status: 200, body: { ok: true } } : err(400, 'bad_request', res.reason);
});

/** Bearer CRON_SECRET, constant-time. No secret configured means nobody gets in. */
function cronAuthorised(headers, env) {
  const secret = String((env && env.CRON_SECRET) || '');
  const m = /^Bearer\s+(\S+)$/i.exec(headers.get('authorization') || '');
  if (!secret || !m) return false;
  const a = Buffer.from(m[1]);
  const b = Buffer.from(secret);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const alertsTick = async (ctx) => {
  if (!cronAuthorised(ctx.headers, ctx.deps.env)) return err(401, 'unauthorized', 'unauthorized');
  const d = ctx.deps;
  try {
    const body = await runTick({
      sql: ctx.sql, source: d.source, stamp: d.stamp, lastPullDeploy: d.lastPullDeploy, loadSupportStore: d.loadSupportStore,
      webBase: d.webBase, now: ctx.now, spend: () => buildSpend({ sql: ctx.sql, env: d.env, now: ctx.now }),
      notify: (alert) => notifyAdmins(alert, { sql: ctx.sql, env: d.env, http2: d.http2, now: ctx.now }),
    });
    return { status: 200, body };
  } catch (e) {
    return err(502, 'not_checked', `tick did not complete: ${reasonOf(e)}`);
  }
};

module.exports = { pair, overview, merges, mergeAction, owner, ownerDone, support, spend, registerApns, alertsTick, cronAuthorised, parseJsonBody };
