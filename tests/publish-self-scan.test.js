'use strict';
/**
 * publish-self-scan.js and the box's `self-scan` deploy step (Built means on).
 * Control pair: the signed publish the endpoint accepts, and each way it must
 * say NOT CHECKED / FAILED instead of reporting a publish that did not happen.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'publish-self-scan.js');
const status = require('../website/app/lib/self-scan-status');
const SHA = 'a'.repeat(40);
const { decide } = require('../scripts/self-scan-if-stale');
const { main: runIfStale } = require('../scripts/self-scan-if-stale');
const TOKEN = 'test-token-value-do-not-print';

function reportDir(gate = 'PASSED') {
  const dir = makeTempDir('gt-pub-ss-');
  fs.writeFileSync(path.join(dir, 'gatetest-report-latest.json'), JSON.stringify({
    gatetest: { gateStatus: gate, timestamp: new Date().toISOString() },
    summary: { modules: { passed: 20, total: 21 }, checks: { errors: 0, warnings: 3 } },
  }));
  return dir;
}

function run(args, env) {
  return new Promise((resolve) => {
    const base = { PATH: process.env.PATH };
    const p = spawn(process.execPath, [SCRIPT, ...args], { cwd: ROOT, env: { ...base, ...env } });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, err }));
  });
}

function stub(statusCode) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => { seen.push({ url: req.url, sig: req.headers['x-internal-signature'], body }); res.statusCode = statusCode; res.end('{}'); });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}` })));
}

test('publishes a body the endpoint accepts: correct HMAC, commit from env, token never printed', async () => {
  const s = await stub(200);
  try {
    const r = await run(['--report-dir', reportDir()], { GATETEST_INTERNAL_TOKEN: TOKEN, SELF_SCAN_STATUS_URL: s.url, SELF_SCAN_COMMIT_SHA: SHA });
    assert.strictEqual(r.code, 0, r.err);
    assert.match(r.err, /PUBLISHED \(200\) PASSED/);
    assert.doesNotMatch(r.err, new RegExp(TOKEN));
    assert.strictEqual(s.seen.length, 1);
    assert.strictEqual(s.seen[0].url, '/api/internal/self-scan-status');
    const res = status.processPublishStatus({ rawBody: s.seen[0].body, signatureHeader: s.seen[0].sig, env: { GATETEST_INTERNAL_TOKEN: TOKEN } });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const sent = JSON.parse(s.seen[0].body);
    assert.strictEqual(sent.commitSha, SHA);
    assert.strictEqual(sent.modulesTotalCount, 21);
    const bad = status.processPublishStatus({ rawBody: s.seen[0].body, signatureHeader: s.seen[0].sig, env: { GATETEST_INTERNAL_TOKEN: 'other' } });
    assert.strictEqual(bad.status, 403, 'a wrong token must not verify (control)');
  } finally { s.server.close(); }
});

test('a blocked gate is published as BLOCKED, never as a pass', async () => {
  const s = await stub(200);
  try {
    const r = await run(['--report-dir', reportDir('BLOCKED')], { GATETEST_INTERNAL_TOKEN: TOKEN, SELF_SCAN_STATUS_URL: s.url, SELF_SCAN_COMMIT_SHA: SHA });
    assert.strictEqual(JSON.parse(s.seen[0].body).gateStatus, 'BLOCKED');
    assert.match(r.err, /PUBLISHED \(200\) BLOCKED/);
  } finally { s.server.close(); }
});

test('no token: NOT CHECKED, exit 0, nothing sent', async () => {
  const s = await stub(200);
  try {
    const r = await run(['--report-dir', reportDir()], { SELF_SCAN_STATUS_URL: s.url, SELF_SCAN_COMMIT_SHA: SHA });
    assert.strictEqual(r.code, 0);
    assert.match(r.err, /NOT CHECKED - GATETEST_INTERNAL_TOKEN is not set/);
    assert.strictEqual(s.seen.length, 0);
  } finally { s.server.close(); }
});

test('no report: NOT CHECKED, exit 0, nothing sent', async () => {
  const s = await stub(200);
  try {
    const r = await run(['--report-dir', makeTempDir('gt-pub-ss-empty-')], { GATETEST_INTERNAL_TOKEN: TOKEN, SELF_SCAN_STATUS_URL: s.url, SELF_SCAN_COMMIT_SHA: SHA });
    assert.strictEqual(r.code, 0);
    assert.match(r.err, /NOT CHECKED - no report at/);
    assert.strictEqual(s.seen.length, 0);
  } finally { s.server.close(); }
});

test('a refused publish is FAILED with exit 1 (the caller decides it is non-fatal)', async () => {
  const s = await stub(403);
  try {
    const r = await run(['--report-dir', reportDir()], { GATETEST_INTERNAL_TOKEN: TOKEN, SELF_SCAN_STATUS_URL: s.url, SELF_SCAN_COMMIT_SHA: SHA });
    assert.strictEqual(r.code, 1);
    assert.match(r.err, /FAILED \(403\)/);
    assert.doesNotMatch(r.err, new RegExp(TOKEN));
  } finally { s.server.close(); }
});

test('an unreachable endpoint is FAILED with exit 1', async () => {
  const r = await run(['--report-dir', reportDir()], { GATETEST_INTERNAL_TOKEN: TOKEN, SELF_SCAN_STATUS_URL: 'http://127.0.0.1:1', SELF_SCAN_COMMIT_SHA: SHA });
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /FAILED - network error/);
});

test('the commit comes from git when no env names one', async () => {
  const s = await stub(200);
  try {
    await run(['--report-dir', reportDir()], { GATETEST_INTERNAL_TOKEN: TOKEN, SELF_SCAN_STATUS_URL: s.url });
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
    assert.strictEqual(JSON.parse(s.seen[0].body).commitSha, head);
  } finally { s.server.close(); }
});

test('describePublication: current / stale / not_checked, naming the commit', () => {
  const latest = { source: 'database', commitSha: SHA, scannedAt: 'x', ageMinutes: 3, gateStatus: 'BLOCKED' };
  const cur = status.describePublication({ latest, deployedCommit: SHA });
  assert.strictEqual(cur.status, 'current');
  assert.strictEqual(cur.commit, SHA);
  assert.strictEqual(cur.gateStatus, 'BLOCKED', 'a blocked gate is reported beside "current", never implied away');
  assert.strictEqual(status.describePublication({ latest, deployedCommit: SHA.slice(0, 12) }).status, 'current');
  assert.strictEqual(status.describePublication({ latest, deployedCommit: 'b'.repeat(40) }).status, 'stale');
  assert.strictEqual(status.describePublication({ latest, deployedCommit: 'unknown' }).status, 'not_checked');
  assert.strictEqual(status.describePublication({ latest: { source: 'database', status: 'no-data' }, deployedCommit: SHA }).status, 'not_checked');
  assert.strictEqual(status.describePublication({ latest: { source: 'memory', commitSha: SHA }, deployedCommit: SHA }).status, 'not_checked');
  assert.strictEqual(status.describePublication({ latest: null, deployedCommit: SHA }).status, 'not_checked');
});

test('platform-status carries selfScan (judged by the one shared reader)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'website/app/api/platform-status/route.ts'), 'utf8');
  const reader = fs.readFileSync(path.join(ROOT, 'website/app/lib/platform-health-read.ts'), 'utf8');
  assert.match(reader, /describePublication/);
  assert.match(src, /readPlatformHealth/);
  assert.match(src, /^\s+selfScan,$/m);
});

test('target guard: https on another host and plain http off loopback are REFUSED before anything is sent', async () => {
  for (const url of ['https://evil.example', 'http://gatetest.example.com', 'http://10.0.1.1:3000', 'ftp://127.0.0.1']) {
    const r = await run(['--report-dir', reportDir()], { GATETEST_INTERNAL_TOKEN: TOKEN, SELF_SCAN_STATUS_URL: url, SELF_SCAN_COMMIT_SHA: SHA });
    assert.strictEqual(r.code, 1, url);
    assert.match(r.err, /REFUSED/, url);
  }
  const { checkTarget } = require('../scripts/publish-self-scan');
  const { siteHost } = require('../src/core/site-url');
  assert.ok(checkTarget(`https://${siteHost()}`).ok, 'control: the site\'s own https origin is allowed');
  assert.ok(checkTarget('http://127.0.0.1:3000').ok, 'control: loopback http is allowed');
  assert.ok(!checkTarget(`http://${siteHost()}`).ok, 'the site host over plain http is refused');
});

test('a publish that hangs is aborted (timeout wired into the request)', () => {
  assert.match(fs.readFileSync(SCRIPT, 'utf8'), /AbortSignal\.timeout\(15000\)/);
});

test('replay: an older scan cannot replace a newer one; stale and future scannedAt are refused', () => {
  status._resetForTests();
  const env = { GATETEST_INTERNAL_TOKEN: TOKEN };
  const now = Date.parse('2026-11-22T12:00:00Z');
  const send = (scannedAt, extra = {}) => {
    const body = JSON.stringify({ gateStatus: 'PASSED', errorCount: 0, warningCount: 0, modulesPassedCount: 5, modulesTotalCount: 5, scannedAt, commitSha: SHA, ...extra });
    return status.processPublishStatus({ rawBody: body, signatureHeader: status.signBody(body, TOKEN), env, nowMs: now });
  };
  assert.strictEqual(send('2026-11-22T11:00:00Z').status, 200);
  assert.strictEqual(send('2026-11-22T10:00:00Z').status, 409, 'older than the stored scan');
  assert.strictEqual(send('2026-11-22T11:00:00Z').status, 200, 'control: a re-send of the same scan is accepted');
  assert.strictEqual(send('2026-11-22T11:30:00Z').status, 200, 'control: a newer scan is accepted');
  assert.strictEqual(status.getLatestStatus(now).scannedAt, '2026-11-22T11:30:00Z');
  assert.strictEqual(send('2026-11-21T11:00:00Z').status, 400, 'more than 24 h old');
  assert.strictEqual(send('2026-11-22T12:10:00Z').status, 400, 'more than 5 min in the future');
  assert.strictEqual(send('2026-11-22T12:04:00Z').status, 200, 'control: 4 min of clock skew is tolerated');
  status._resetForTests();
});

test('replay: the durable path compares against the stored scan on a cold instance', async () => {
  status._resetForTests();
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const store = {
    latest: async () => ({ persistence: { state: 'ok' }, run: { scannedAt: iso(now - 60000) } }),
    record: async () => ({ state: 'ok' }),
  };
  const send = (scannedAt) => {
    const body = JSON.stringify({ gateStatus: 'PASSED', errorCount: 0, warningCount: 0, modulesPassedCount: 5, modulesTotalCount: 5, scannedAt, commitSha: SHA });
    return status.processPublishStatusDurable({ rawBody: body, signatureHeader: status.signBody(body, TOKEN), env: { GATETEST_INTERNAL_TOKEN: TOKEN }, store, sql: {} });
  };
  assert.strictEqual((await send(iso(now - 120000))).status, 409);
  assert.strictEqual((await send(iso(now - 30000))).status, 200, 'control');
  status._resetForTests();
});

test('self-scan-if-stale decides: current / busy / wrong checkout / unreadable skip; stale runs', async () => {
  const st = (o) => async () => ({ ok: true, json: async () => o });
  const base = { base: 'http://x', loadavg: () => [0.2], headCommit: () => SHA };
  const d = (o, over = {}) => decide({ ...base, fetchImpl: st(o), ...over });
  assert.strictEqual((await d({ commit: SHA, selfScan: { status: 'current' } })).action, 'skip');
  assert.strictEqual((await d({ commit: SHA, selfScan: { status: 'stale' } })).action, 'run');
  assert.strictEqual((await d({ commit: SHA, selfScan: { status: 'not_checked' } })).action, 'run');
  assert.match((await d({ commit: SHA, selfScan: { status: 'stale' } }, { loadavg: () => [2.0] })).reason, /busy/);
  assert.match((await d({ commit: SHA, selfScan: {} }, { headCommit: () => 'b'.repeat(40) })).reason, /not the served commit/);
  assert.match((await d({ commit: 'unknown' })).reason, /NOT CHECKED/);
  const down = await decide({ ...base, fetchImpl: async () => { throw Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }); } });
  assert.strictEqual(down.action, 'skip');
  assert.match(down.reason, /NOT CHECKED/);
});

test('self-scan-if-stale main: a run with no report fails; a skip exits 0 without scanning', async () => {
  const fetchImpl = async () => ({ ok: true, json: async () => ({ commit: SHA, selfScan: { status: 'stale' } }) });
  let scanned = 0;
  const code = await runIfStale({ fetchImpl, loadavg: () => [0], headCommit: () => SHA, runScan: () => { scanned++; return 'exit 0'; }, publish: () => 0, env: {} });
  assert.strictEqual(scanned, 1);
  assert.strictEqual(code, 1, 'no report in the scan dir -> failed, not silently green');
  let ran = 0;
  const skip = await runIfStale({ fetchImpl: async () => ({ ok: true, json: async () => ({ commit: SHA, selfScan: { status: 'current' } }) }), loadavg: () => [0], headCommit: () => SHA, runScan: () => { ran++; return 'x'; }, env: {} });
  assert.strictEqual(skip, 0);
  assert.strictEqual(ran, 0);
});

test('the unit files: loads the vault, carries the limits, hardened, timer self-heals, and the deploy script is untouched by it', () => {
  const svc = fs.readFileSync(path.join(ROOT, 'scripts/deploy/systemd/gatetest-self-scan.service'), 'utf8');
  for (const l of ['EnvironmentFile=-/var/lib/gatetest/unit-env/self-scan.env', 'MemoryMax=1G', 'CPUWeight=20', 'IOWeight=20', 'Nice=15', 'TimeoutStartSec=420', 'Type=oneshot']) {
    assert.ok(svc.includes(l), `service lacks ${l}`);
  }
  assert.doesNotMatch(svc.replace(/^\s*#.*$/gm, ''), /platform\.env/, 'platform.env stays web-only');
  assert.match(svc, /^InaccessiblePaths=-\/var\/lib\/gatetest\/unit-env$/m, 'PID 1 loads the file; the process itself cannot open the vault directory');
  const timer = fs.readFileSync(path.join(ROOT, 'scripts/deploy/systemd/gatetest-self-scan.timer'), 'utf8');
  assert.match(timer, /^OnUnitActiveSec=15min$/m);
  const hard = fs.readFileSync(path.join(ROOT, 'infra/systemd/gatetest-self-scan.service.d-20-harden.conf'), 'utf8');
  assert.match(hard, /^User=gatetest$/m);
  assert.match(hard, /^IPAddressAllow=127\.0\.0\.0\/8$/m);
  const boot = fs.readFileSync(path.join(ROOT, 'scripts/new-box/bootstrap.sh'), 'utf8');
  assert.match(boot, /for u in tick watches estate-sweep self-scan; do/);
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'scripts/deploy/deploy-on-box.sh'), 'utf8'), /self-scan/);
  const { STEPS } = require('../scripts/deploy/deploy-log-tail');
  assert.ok(!STEPS.includes('self-scan'));
});

test('a redirect from the target is an error and nothing is re-sent', async () => {
  const hits = [];
  const target = http.createServer((req, res) => { hits.push(req.url); res.statusCode = 200; res.end('{}'); });
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  const redirector = http.createServer((req, res) => {
    res.statusCode = 307; res.setHeader('location', `http://127.0.0.1:${target.address().port}/elsewhere`); res.end();
  });
  await new Promise((r) => redirector.listen(0, '127.0.0.1', r));
  try {
    const r = await run(['--report-dir', reportDir()], { GATETEST_INTERNAL_TOKEN: TOKEN, SELF_SCAN_STATUS_URL: `http://127.0.0.1:${redirector.address().port}`, SELF_SCAN_COMMIT_SHA: SHA });
    assert.strictEqual(r.code, 1);
    assert.match(r.err, /FAILED/);
    assert.strictEqual(hits.length, 0, 'the signed body must not follow the redirect');
  } finally { redirector.close(); target.close(); }
});

test('children get an explicit environment: no vault secret reaches the scan or the publisher, and the parent is scrubbed', async () => {
  const parent = {
    PATH: '/usr/bin', HOME: '/h', TMPDIR: '/t', LANG: 'C', GATETEST_INTERNAL_TOKEN: TOKEN,
    STRIPE_SECRET_KEY: 'sk_fake', DATABASE_URL: 'postgres://fake', ANTHROPIC_API_KEY: 'ak_fake', NODE_OPTIONS: '--x',
  };
  const calls = [];
  const spawn = (cmd, args, opts) => { calls.push({ args, env: opts.env });
    if (args[0] === 'bin/gatetest.js') fs.writeFileSync(path.join(opts.env.GATETEST_REPORT_DIR, 'gatetest-report-latest.json'), '{}');
    return { status: 0 }; };
  const fetchImpl = async () => ({ ok: true, json: async () => ({ commit: SHA, selfScan: { status: 'stale' } }) });
  const code = await runIfStale({ env: parent, spawn, fetchImpl, loadavg: () => [0], headCommit: () => SHA });
  assert.strictEqual(code, 0);
  assert.strictEqual(calls.length, 2);
  const [scan, pub] = calls;
  assert.deepStrictEqual(Object.keys(scan.env).sort(), ['GATETEST_NO_TELEMETRY', 'GATETEST_REPORT_DIR', 'HOME', 'LANG', 'PATH', 'TMPDIR']);
  assert.deepStrictEqual(Object.keys(pub.env).sort(), ['GATETEST_INTERNAL_TOKEN', 'HOME', 'LANG', 'PATH', 'SELF_SCAN_COMMIT_SHA', 'SELF_SCAN_STATUS_URL', 'TMPDIR']);
  assert.strictEqual(pub.env.GATETEST_INTERNAL_TOKEN, TOKEN);
  for (const c of calls) for (const k of ['STRIPE_SECRET_KEY', 'DATABASE_URL', 'ANTHROPIC_API_KEY', 'NODE_OPTIONS']) assert.ok(!(k in c.env), `${k} leaked`);
  assert.ok(!JSON.stringify(calls.map((c) => c.args)).includes(TOKEN), 'the token is never an argument');
  assert.deepStrictEqual(Object.keys(parent).sort(), ['HOME', 'LANG', 'PATH', 'SELF_SCAN_STATUS_URL'].filter((k) => k in parent).concat(['HOME', 'LANG', 'PATH', 'TMPDIR']).filter((v, i, a) => a.indexOf(v) === i).sort(), 'the parent keeps only the base names');
});

test('status unreadable: refused connection is a quiet skip; an answering-but-broken endpoint is a failed run', async () => {
  const base = { base: 'http://x', loadavg: () => [0], headCommit: () => SHA };
  const refused = Object.assign(new Error('fetch failed'), { cause: Object.assign(new Error('x'), { code: 'ECONNREFUSED' }) });
  assert.strictEqual((await decide({ ...base, fetchImpl: async () => { throw refused; } })).action, 'skip');
  assert.strictEqual((await decide({ ...base, fetchImpl: async () => ({ ok: false, status: 500 }) })).action, 'fail');
  assert.strictEqual((await decide({ ...base, fetchImpl: async () => { throw new Error('timeout'); } })).action, 'fail');
  const code = await runIfStale({ env: {}, fetchImpl: async () => ({ ok: false, status: 500 }), loadavg: () => [0], headCommit: () => SHA });
  assert.strictEqual(code, 1);
});

test('the vault apply writes self-scan.env with only the token, 0600, and platform.env is unchanged', async () => {
  const dir = makeTempDir('gt-vault-');
  const panel = require('../website/app/lib/secrets/panel');
  const entries = [{ name: 'GATETEST_INTERNAL_TOKEN', value: 'tok-abc' }, { name: 'STRIPE_SECRET_KEY', value: 'sk-x' }];
  const store = { readAll: async () => entries, audit: async () => {}, listAudit: async () => [] };
  const out = await panel.applyNow({ store, unitEnvFile: path.join(dir, 'platform.env'), ctx: { actor: 'a', ip: 'i' } });
  assert.strictEqual(out.applied, true, JSON.stringify(out));
  const one = fs.readFileSync(path.join(dir, 'self-scan.env'), 'utf8');
  assert.match(one, /GATETEST_INTERNAL_TOKEN=/);
  assert.doesNotMatch(one, /STRIPE|sk-x/);
  assert.strictEqual(fs.statSync(path.join(dir, 'self-scan.env')).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(path.join(dir, 'platform.env'), 'utf8'), /STRIPE_SECRET_KEY=/);
  const dir2 = makeTempDir('gt-vault-');
  const none = await panel.applyNow({ store: { ...store, readAll: async () => [entries[1]] }, unitEnvFile: path.join(dir2, 'platform.env'), ctx: { actor: 'a', ip: 'i' } });
  assert.strictEqual(none.applied, true);
  assert.ok(!fs.existsSync(path.join(dir2, 'self-scan.env')), 'control: no token stored, nothing written');
});

test('the script\'s own budgets (status + scan + publish + margin) fit inside the unit\'s TimeoutStartSec', () => {
  const { BUDGET_S } = require('../scripts/self-scan-if-stale');
  const unit = fs.readFileSync(path.join(ROOT, 'scripts/deploy/systemd/gatetest-self-scan.service'), 'utf8');
  const limit = Number(/^TimeoutStartSec=(\d+)$/m.exec(unit)[1]);
  assert.strictEqual(BUDGET_S.unitS, limit);
  const sum = BUDGET_S.statusS + BUDGET_S.scanS + BUDGET_S.publishS;
  assert.ok(sum < limit, `${sum} s of budgets must be under ${limit} s`);
  assert.ok(limit - sum >= 30, 'with at least 30 s of margin');
  assert.ok(BUDGET_S.publishS > 15, 'the publisher\'s own 15 s abort fires before its child budget');
});

test('deleting the token from the vault removes self-scan.env on the next apply; a failed removal is reported', async () => {
  const dir = makeTempDir('gt-vault-');
  const panel = require('../website/app/lib/secrets/panel');
  const tok = { name: 'GATETEST_INTERNAL_TOKEN', value: 'tok-abc' };
  const other = { name: 'STRIPE_SECRET_KEY', value: 'sk-x' };
  let entries = [tok, other];
  const store = { readAll: async () => entries, audit: async () => {}, listAudit: async () => [{ action: 'delete', outcome: 'ok', name: 'GATETEST_INTERNAL_TOKEN', at: '9999' }] };
  const d = { store, unitEnvFile: path.join(dir, 'platform.env'), ctx: { actor: 'a', ip: 'i' } };
  await panel.applyNow(d);
  assert.ok(fs.existsSync(path.join(dir, 'self-scan.env')));
  entries = [other];
  const out = await panel.applyNow(d);
  assert.strictEqual(out.applied, true, JSON.stringify(out));
  assert.ok(!fs.existsSync(path.join(dir, 'self-scan.env')), 'the old token must not stay on disk');
  assert.strictEqual(out.selfScanEnv, undefined);
  // failure surfaces: a path that cannot be unlinked
  const bad = { ...d, fs: { ...fs, unlinkSync: (f) => { if (String(f).endsWith('self-scan.env')) { const e = new Error('x'); e.code = 'EPERM'; throw e; } return fs.unlinkSync(f); } } };
  entries = [tok, other];
  await panel.applyNow(d);
  entries = [other];
  const failed = await panel.applyNow(bad);
  assert.strictEqual(failed.selfScanEnv, 'remove_failed');
});

test('health notes: self-scan stale or not_checked for over 24 h is a note, never a red', () => {
  const { computePlatformHealth, HEALTH_NOTES } = require('../website/app/lib/platform-health.js');
  const ok = { status: 'ok' };
  const base = { verdict: { checks: { db: ok, queue: ok, ai: ok } }, backups: ok, nowMs: Date.parse('2026-11-22T12:00:00Z') };
  const day = 24 * 60;
  const run = (selfScan, builtAt) => computePlatformHealth({ ...base, selfScan, builtAt });
  assert.deepStrictEqual(run({ status: 'stale', ageMinutes: day + 1 }), { healthy: true, healthReasons: [], healthNotes: ['self_scan_stale'] });
  assert.deepStrictEqual(run({ status: 'stale', ageMinutes: day - 1 }).healthNotes, [], 'control: stale for under a day is quiet');
  assert.deepStrictEqual(run({ status: 'not_checked' }, '2026-11-20T00:00:00Z').healthNotes, ['self_scan_not_checked']);
  assert.deepStrictEqual(run({ status: 'not_checked' }, '2026-11-22T11:00:00Z').healthNotes, [], 'control: a fresh build is not yet overdue');
  assert.deepStrictEqual(run({ status: 'current' }, '2026-11-01T00:00:00Z').healthNotes, [], 'control: current is quiet');
  assert.deepStrictEqual(run(undefined).healthNotes, []);
  for (const n of ['self_scan_stale', 'self_scan_not_checked']) assert.ok(HEALTH_NOTES.includes(n));
});

test('platform-status passes the self-scan judgment and the build time into the health rule', () => {
  const src = fs.readFileSync(path.join(ROOT, 'website/app/lib/platform-health-read.ts'), 'utf8');
  assert.match(src, /computePlatformHealth\(\{ verdict, backups, selfScan, builtAt: input\.builtAt, browser: input\.browser \}\)/);
  assert.doesNotMatch(src, /deploy's own `self-scan` step/);
});
