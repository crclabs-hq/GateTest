'use strict';

/**
 * GateTest Ops app — Apple Push, token-based auth, node:http2 only.
 *
 * Env (all four are set by the owner on the box; see .env.example):
 *   APNS_KEY_P8     the .p8 private key (PEM; "\n" escapes and base64-of-PEM both accepted)
 *   APNS_KEY_ID     the 10-character key id shown next to the key in the developer portal
 *   APNS_TEAM_ID    the 10-character team id
 *   APNS_BUNDLE_ID  the app's bundle id / push topic (default io.gatetest.ops)
 *
 * The ES256 provider token is signed fresh on every notifyAdmins call (a call
 * is a handful of milliseconds of CPU and Apple accepts a token for up to an
 * hour) — nothing is held in module memory across requests. Three-state
 * result, never a silent success: 'sent' (at least one device accepted it), 'failed' (APNs or the network refused), 'not-configured'
 * (a variable is missing, or no phone has registered). The key never appears
 * in any result or log line.
 */

const crypto = require('node:crypto');
const nodeHttp2 = require('node:http2');
const { ALERT_CATEGORIES } = require('./config');
const { listPushTargets, clearApnsToken } = require('./device-store');
const { reasonOf } = require('./util');

const DEFAULT_TOPIC = 'io.gatetest.ops';
const HOSTS = { production: 'https://api.push.apple.com', sandbox: 'https://api.sandbox.push.apple.com' };
const REQUEST_TIMEOUT_MS = 10000;
const b64url = (buf) => Buffer.from(buf).toString('base64url');

/** The configured credentials, or null when any is missing. */
function apnsConfig(env = process.env) {
  const keyId = String(env.APNS_KEY_ID || '').trim();
  const teamId = String(env.APNS_TEAM_ID || '').trim();
  let pem = String(env.APNS_KEY_P8 || '').trim().replace(/\\n/g, '\n');
  if (pem && !pem.includes('BEGIN')) {
    try { pem = Buffer.from(pem, 'base64').toString('utf8'); } catch { pem = ''; }
  }
  if (!keyId || !teamId || !pem.includes('BEGIN')) return null;
  return { keyId, teamId, pem, topic: String(env.APNS_BUNDLE_ID || '').trim() || DEFAULT_TOPIC };
}

/** ES256 provider token: header {alg, kid}, claims {iss: team, iat}. */
function buildProviderToken({ keyId, teamId, pem }, now = new Date()) {
  const head = b64url(JSON.stringify({ alg: 'ES256', kid: keyId }));
  const claims = b64url(JSON.stringify({ iss: teamId, iat: Math.floor(now.getTime() / 1000) }));
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${claims}`), { key: pem, dsaEncoding: 'ieee-p1363' });
  return `${head}.${claims}.${b64url(sig)}`;
}

/** The alert payload. `url` rides in the payload so the app can open the PR or page. */
function buildPayload({ category, title, body, url }) {
  const payload = { aps: { alert: { title: String(title).slice(0, 100), body: String(body || '').slice(0, 220) }, sound: 'default', category }, category };
  if (typeof url === 'string' && /^https:\/\//.test(url)) payload.url = url.slice(0, 300);
  return payload;
}

/** POST one notification on an open session. Resolves { ok, status, reason }. */
function pushOne(session, { token, jwt, topic, payload }) {
  return new Promise((resolve) => {
    let status = 0;
    let text = '';
    let done = false;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    let req;
    try {
      req = session.request({
        ':method': 'POST', ':path': `/3/device/${token}`, authorization: `bearer ${jwt}`, 'apns-topic': topic,
        'apns-push-type': 'alert', 'apns-priority': '10', 'content-type': 'application/json',
      });
    } catch (err) { finish({ ok: false, status: 0, reason: reasonOf(err) }); return; }
    req.setTimeout(REQUEST_TIMEOUT_MS, () => { req.close(); finish({ ok: false, status: 0, reason: 'timeout' }); });
    req.on('response', (h) => { status = Number(h[':status']) || 0; });
    req.on('data', (c) => { text += c; });
    req.on('error', (err) => finish({ ok: false, status: 0, reason: reasonOf(err) }));
    req.on('end', () => {
      let reason = '';
      try { reason = JSON.parse(text).reason || ''; } catch { reason = ''; }
      finish({ ok: status === 200, status, reason });
    });
    req.end(JSON.stringify(payload));
  });
}

/** Send to every target of one environment over one HTTP/2 session. */
async function sendBatch({ http2, environment, targets, jwt, topic, payload }) {
  const results = [];
  let session;
  try {
    session = http2.connect(HOSTS[environment]);
    const sessionError = new Promise((resolve) => session.on('error', (e) => resolve({ ok: false, status: 0, reason: reasonOf(e) })));
    for (const t of targets) {
      const r = await Promise.race([pushOne(session, { token: t.token, jwt, topic, payload }), sessionError]);
      results.push({ target: t, ...r });
    }
  } catch (err) {
    for (const t of targets.slice(results.length)) results.push({ target: t, ok: false, status: 0, reason: reasonOf(err) });
  } finally {
    try { if (session) session.close(); } catch { /* error-ok — closing a dead session */ }
  }
  return results;
}

/**
 * Push one alert to every registered device.
 * @returns {Promise<{result:'sent'|'failed'|'not-configured', sent:number, failed:number, devices:number, detail?:string}>}
 */
async function notifyAdmins({ category, title, body, url }, { sql, env = process.env, http2 = nodeHttp2, now = new Date() }) {
  if (!ALERT_CATEGORIES.includes(category)) throw new Error(`unknown alert category: ${String(category).slice(0, 40)}`);
  const cfg = apnsConfig(env);
  if (!cfg) return { result: 'not-configured', sent: 0, failed: 0, devices: 0, detail: 'APNS_KEY_P8, APNS_KEY_ID and APNS_TEAM_ID must all be set' };
  let targets;
  try { targets = await listPushTargets(sql, now); } catch (err) { return { result: 'failed', sent: 0, failed: 0, devices: 0, detail: `could not read devices: ${reasonOf(err)}` }; }
  if (!targets.length) return { result: 'not-configured', sent: 0, failed: 0, devices: 0, detail: 'no device has registered for push' };
  let jwt;
  try { jwt = buildProviderToken(cfg, now); } catch (err) { return { result: 'failed', sent: 0, failed: 0, devices: targets.length, detail: `could not sign the APNs token: ${reasonOf(err)}` }; }
  const payload = buildPayload({ category, title, body, url });
  let sent = 0;
  const problems = [];
  for (const environment of ['production', 'sandbox']) {
    const group = targets.filter((t) => t.environment === environment);
    if (!group.length) continue;
    for (const r of await sendBatch({ http2, environment, targets: group, jwt, topic: cfg.topic, payload })) {
      if (r.ok) { sent += 1; continue; }
      problems.push(`${environment} ${r.status || 'no-response'} ${r.reason || ''}`.trim());
      if (r.status === 410 || r.reason === 'BadDeviceToken' || r.reason === 'Unregistered') {
        try { await clearApnsToken(sql, r.target.id); } catch { /* error-ok — it fails again next push and is retried */ }
      }
    }
  }
  // One device accepting it is a delivery: retrying the whole alert would push it twice to that one.
  const result = sent > 0 ? 'sent' : 'failed';
  const out = { result, sent, failed: problems.length, devices: targets.length };
  if (problems.length) out.detail = problems.slice(0, 3).join('; ');
  return out;
}

module.exports = { apnsConfig, buildProviderToken, buildPayload, notifyAdmins, DEFAULT_TOPIC, HOSTS };
