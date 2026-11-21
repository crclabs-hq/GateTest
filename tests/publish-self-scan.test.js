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
const TOKEN = 'test-token-value-do-not-print';

function reportDir(gate = 'PASSED') {
  const dir = makeTempDir('gt-pub-ss-');
  fs.writeFileSync(path.join(dir, 'gatetest-report-latest.json'), JSON.stringify({
    gatetest: { gateStatus: gate, timestamp: '2026-11-22T10:00:00.000Z' },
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

test('describePublication: ok / stale / not_checked', () => {
  const latest = { source: 'database', commitSha: SHA, scannedAt: 'x', ageMinutes: 3, gateStatus: 'PASSED' };
  assert.strictEqual(status.describePublication({ latest, deployedCommit: SHA }).status, 'ok');
  assert.strictEqual(status.describePublication({ latest, deployedCommit: SHA.slice(0, 12) }).status, 'ok');
  assert.strictEqual(status.describePublication({ latest, deployedCommit: 'b'.repeat(40) }).status, 'stale');
  assert.strictEqual(status.describePublication({ latest, deployedCommit: 'unknown' }).status, 'not_checked');
  assert.strictEqual(status.describePublication({ latest: { source: 'database', status: 'no-data' }, deployedCommit: SHA }).status, 'not_checked');
  assert.strictEqual(status.describePublication({ latest: { source: 'memory', commitSha: SHA }, deployedCommit: SHA }).status, 'not_checked');
  assert.strictEqual(status.describePublication({ latest: null, deployedCommit: SHA }).status, 'not_checked');
});

test('platform-status carries selfScan', () => {
  const src = fs.readFileSync(path.join(ROOT, 'website/app/api/platform-status/route.ts'), 'utf8');
  assert.match(src, /describePublication/);
  assert.match(src, /^\s+selfScan,$/m);
});

test('the deploy step: valid bash, shellcheck-clean when available, non-fatal, listed in STEPS after health', () => {
  const sh = path.join(ROOT, 'scripts/deploy/deploy-on-box.sh');
  assert.strictEqual(spawnSync('bash', ['-n', sh]).status, 0);
  const sc = spawnSync('shellcheck', ['-S', 'error', sh], { encoding: 'utf8' });
  if (!sc.error) assert.strictEqual(sc.status, 0, sc.stdout);
  const src = fs.readFileSync(sh, 'utf8');
  assert.match(src, /^self_scan_publish \|\| echo/m);
  assert.match(src, /SELF_SCAN_COMMIT_SHA="\$AFTER"/);
  assert.doesNotMatch(src, /--token|GATETEST_INTERNAL_TOKEN=\S+ .*node bin/);
  const { STEPS } = require('../scripts/deploy/deploy-log-tail');
  assert.strictEqual(STEPS[STEPS.length - 1], 'self-scan');
  assert.strictEqual(STEPS[STEPS.length - 2], 'health');
});
