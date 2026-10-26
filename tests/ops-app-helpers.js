'use strict';

/** Shared fixtures for tests/ops-app-*.test.js. Not a test file. */

const crypto = require('node:crypto');
const { createFakeSql } = require('./ops-app-fake-sql');
const store = require('../website/app/lib/ops-app/device-store');
const { pairDevice } = require('../website/app/lib/ops-app/pairing');
const { createPairingCode } = store;
const api = require('../website/app/lib/ops-app/app-api');

const NOW = new Date('2026-10-22T18:00:00.000Z');

/** A phone: P-256 keypair, the SPKI the app would send, and a signer. */
function makePhone() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  function sign({ method, path, rawBody = '', now = NOW, nonce, timestamp, key = privateKey }) {
    const ts = String(timestamp ?? Math.floor(now.getTime() / 1000));
    const n = nonce || crypto.randomBytes(16).toString('base64url');
    const bodyHash = crypto.createHash('sha256').update(rawBody).digest('hex');
    const data = Buffer.from(`${method}\n${path}\n${ts}\n${n}\n${bodyHash}`, 'utf8');
    const sig = crypto.sign('sha256', data, { key, dsaEncoding: 'der' }).toString('base64');
    return { 'x-gt-timestamp': ts, 'x-gt-nonce': n, 'x-gt-signature': sig };
  }
  return { publicKey: spki, privateKey, sign };
}

/** Pair a phone against a fake db the way the app does; returns what the phone holds. */
async function pairPhone(sql, phone = makePhone(), now = NOW) {
  const { code } = await createPairingCode(sql, { createdBy: 'test-admin', now });
  const res = await pairDevice({ sql, body: { code, devicePublicKey: phone.publicKey, deviceName: 'Test iPhone' }, now });
  if (res.status !== 200) throw new Error(`pairing failed: ${JSON.stringify(res)}`);
  return { phone, ...res.body };
}

const headersOf = (obj) => new Headers(obj);
const bearer = (token) => ({ authorization: `Bearer ${token}` });

const SHA = (c) => c.repeat(40);

/** A mock Gluecron source: PRs, comments, checks and commits as plain data. */
function makeSource({ prs = [], merged = [], details = {}, checks = {}, commits = {}, main = [], runs = [], files = {}, mergeAnswer, writeAnswer } = {}) {
  const calls = [];
  const source = {
    calls,
    async listPrs(state) { return state === 'open' ? prs : merged; },
    async getPr(n) { if (!details[n]) throw new Error(`no PR ${n}`); return details[n]; },
    async getChecks(n) { if (!checks[n]) throw new Error(`no checks ${n}`); return checks[n]; },
    async getCommit(sha) { const c = commits[sha] || commits[sha.slice(0, 8)]; if (!c) throw new Error(`no commit ${sha}`); return c; },
    async mainCommits() { if (!main.length) throw new Error('gluecron down'); return main; },
    async workflowRuns() { return runs; },
    async readFile(path) { calls.push(['read', path]); if (!(path in files)) throw new Error(`no file ${path}`); return { text: files[path], sha: 'blob1' }; },
    async writeFile(arg) { calls.push(['write', arg.path, arg]); files[arg.path] = arg.text; return writeAnswer || { status: 200, data: { commit: { sha: 'c0ffee' } } }; },
    async merge(n, sha) { calls.push(['merge', n, sha]); return mergeAnswer || { status: 200, data: { merged: true, sha: 'merge-sha' } }; },
  };
  return source;
}

const greenChecks = (head) => ({ head_sha: head, ci: { state: 'green', passed: true, details: 'CI green: 1 workflow' }, check_runs: [{ kind: 'workflow', name: 'CI — merge gate', run_number: 249, conclusion: 'success' }] });
const approvalComment = (sha, when = '2026-10-22T10:00:00Z') => ({ id: `c-${sha.slice(0, 4)}`, body: `**Independent adversarial review: APPROVE on head \`${sha.slice(0, 8)}\`.** The reviewer agent did not write the change.`, createdAt: when, author: { username: 'ccantynz' } });

/**
 * The device routes exactly as their route.ts files compose them: the guard
 * first, then the handler with the authenticated device. Tests call these so
 * authentication is still exercised (unsigned 403, wrong token 401, replayed
 * nonce 403, missing cron secret 401); tests/ops-app-wiring.test.js pins that
 * each route file contains this very composition, so the table cannot drift.
 */
const DEVICE_ROUTES = {
  overview: { file: 'overview/route.ts', signed: false },
  merges: { file: 'merges/route.ts', signed: false },
  owner: { file: 'owner/route.ts', signed: false },
  support: { file: 'support/route.ts', signed: false },
  spend: { file: 'spend/route.ts', signed: false },
  registerApns: { file: 'devices/apns/route.ts', signed: false },
  mergeAction: { file: 'merges/[number]/merge/route.ts', signed: true },
  ownerDone: { file: 'owner/[id]/done/route.ts', signed: true },
};
const guarded = Object.fromEntries(Object.entries(DEVICE_ROUTES).map(([name, { signed }]) => [
  name,
  (ctx, ...arg) => api.requireDeviceAuth(ctx, signed ? { signed: true } : {}, (device) => api[name](ctx, device, ...arg)),
]));
guarded.alertsTick = (ctx) => api.requireCronSecret(ctx, () => api.alertsTick(ctx));
guarded.pair = (ctx) => api.pair(ctx);

module.exports = { guarded, DEVICE_ROUTES, NOW, createFakeSql, makePhone, pairPhone, headersOf, bearer, makeSource, greenChecks, approvalComment, SHA, store };
