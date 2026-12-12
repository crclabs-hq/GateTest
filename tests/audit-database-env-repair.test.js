'use strict';
/**
 * Audit repair for #11989: enable-timers.sh (staging, failure handling, effective-user
 * refusal, drop-ins), dotenv forms, blindness from connection failures with no secret
 * in the alarm, and the statement timeout. Control pairs sit beside each failing case.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const lib = require('../scripts/audit/lib');
const blind = require('../scripts/audit/blind');
const { extractDatabaseUrl } = require('../scripts/audit/db-env');
const { connectionFault, sanitize, DB_UNREADABLE } = require('../scripts/audit/db-fault');
const { readOnlyPgOptions, driverEnv, STATEMENT_TIMEOUT_MS } = require('../scripts/audit/context');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const NOW = new Date('2026-12-12T12:00:00Z');
const minsAgo = (m) => new Date(NOW.getTime() - m * 60000).toISOString();

describe('db-env forms the repo writes', () => {
  const url = 'postgresql://u:p@localhost/gt?host=%2Fvar%2Frun%2Fpostgresql';
  it('control: the bootstrap writer form (unquoted, no spaces) is unchanged', () => assert.equal(extractDatabaseUrl(`DATABASE_URL=${url}\n`), url));
  it('quoted with a trailing comment, single quotes, CRLF, BOM, export', () => {
    assert.equal(extractDatabaseUrl(`DATABASE_URL="${url}" # note\n`), url);
    assert.equal(extractDatabaseUrl(`DATABASE_URL='${url}'   # note\n`), url);
    assert.equal(extractDatabaseUrl(`\uFEFFexport DATABASE_URL="${url}"\r\n`), url);
  });
  it('duplicates: the last wins', () => assert.equal(extractDatabaseUrl('DATABASE_URL=a://1\nDATABASE_URL=a://2\n'), 'a://2'));
  it('a # inside quotes, and an unquoted # without a space before it, stay in the value (systemd, the web unit)', () => {
    assert.equal(extractDatabaseUrl('DATABASE_URL="p://u:pa#ss@h/d" # c\n'), 'p://u:pa#ss@h/d');
    assert.equal(extractDatabaseUrl('DATABASE_URL=p://u:pa#ss@h/d\n'), 'p://u:pa#ss@h/d');
  });
  it('control: whitespace then # in an unquoted value is a comment', () => assert.equal(extractDatabaseUrl('DATABASE_URL=p://a/b # n\n'), 'p://a/b'));
});

describe('audit-blind counts a sustained failure to connect, and leaks nothing', () => {
  const secret = 'postgres://admin:hunter2@db.internal.example:5432/gt';
  const driverErrs = [
    Object.assign(new Error(`connect ECONNREFUSED db.internal.example:5432 for ${secret}`), { code: 'ECONNREFUSED' }),
    Object.assign(new Error(`password authentication failed for user "admin" at ${secret}`), { code: '28P01' }),
    new Error(`Connection terminated due to connection timeout ${secret}`),
  ];
  const probes = (err) => ['scan-health', 'module-crash', 'queue-wait', 'fp-candidates']
    .map((id) => lib.notChecked(id, `scan_queue unreadable: ${sanitize(err, secret).message}`));
  for (const err of driverErrs) {
    it(`${err.code || 'timeout'}: not_checked at first, P1 at 60 min, no URL/host/credential anywhere`, () => {
      const r1 = blind.evaluate({ results: probes(err), since: minsAgo(59), now: NOW }).result;
      assert.equal(r1.state, 'not_checked');
      const r2 = blind.evaluate({ results: probes(err), since: minsAgo(60), now: NOW }).result;
      assert.equal(r2.state, 'breach');
      const text = JSON.stringify([r1, r2, probes(err)]);
      for (const bad of ['hunter2', 'admin', 'db.internal', '5432', 'postgres://']) assert.ok(!text.includes(bad), bad);
      assert.match(text, new RegExp(DB_UNREADABLE));
    });
  }
  it('control: a query error on a working connection is not a connection fault and loses the URL', () => {
    const e = Object.assign(new Error(`relation "x" does not exist near ${secret}`), { code: '42P01' });
    assert.equal(connectionFault(e), null);
    const s = sanitize(e, secret);
    assert.ok(!s.message.includes('hunter2'));
    assert.equal(blind.evaluate({ results: [lib.notChecked('scan-health', `scan_queue unreadable: ${s.message}`)], since: minsAgo(500), now: NOW }).result.state, 'ok');
    assert.equal(connectionFault(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })), null);
  });
  it('a malformed URL surfaces as the fixed phrase through the real context', async () => {
    const { buildContext } = require('../scripts/audit/context');
    const ctx = buildContext({ env: { DATABASE_URL: 'not a url, user:hunter2@' } });
    await assert.rejects(() => ctx.sql('SELECT 1', []), (e) => e.message.includes(DB_UNREADABLE) && !e.message.includes('hunter2'));
  });
});

describe('audit statement timeout', () => {
  it('is merged next to read-only, kept when already set, and carried into the driver knob that wins', () => {
    assert.equal(readOnlyPgOptions(''), `-c default_transaction_read_only=on -c statement_timeout=${STATEMENT_TIMEOUT_MS}`);
    assert.equal(readOnlyPgOptions('-c default_transaction_read_only=on -c statement_timeout=5'), '-c default_transaction_read_only=on -c statement_timeout=5');
    assert.equal(driverEnv({}).GATETEST_DB_STATEMENT_TIMEOUT_MS, String(STATEMENT_TIMEOUT_MS));
  });
});

describe('enable-timers.sh failure handling and effective user', () => {
  const script = path.join(ROOT, 'scripts/audit/enable-timers.sh');
  function setup(showFor) {
    const dir = makeTempDir('et-sd');
    const bin = makeTempDir('et-bin');
    const log = path.join(makeTempDir('et-log'), 'calls');
    const sc = path.join(bin, 'systemctl');
    const show = Object.entries(showFor).map(([u, v]) => `  *${u}*) ${v === null ? 'exit 1' : `echo "${v}"`};;`).join('\n');
    fs.writeFileSync(sc, `#!/bin/sh\necho "$@" >> "${log}"\ncase "$1" in\n show) case "$5" in\n${show}\n esac;;\n ${'$'}{FAIL_ON:-none}) exit 1;;\nesac\nexit 0\n`, { mode: 0o755 });
    const run = (extra = {}) => spawnSync('bash', [script], { env: { PATH: process.env.PATH, ENABLE_TIMERS_ALLOW_NONROOT: '1', ENABLE_TIMERS_DIR: dir, ENABLE_TIMERS_SYSTEMCTL: sc, ...extra }, encoding: 'utf8', timeout: 20000 });
    const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');
    return { dir, run, calls, log };
  }
  const good = { 'estate-sweep': 'gatetest', 'patch-floors': 'gatetest', audit: 'gatetest' };
  it('control: effective user gatetest enables; the estate-sweep drop-in is installed from infra/', () => {
    const t = setup(good);
    const r = t.run();
    assert.equal(r.status, 0, r.stderr);
    assert.ok(fs.existsSync(path.join(t.dir, 'gatetest-estate-sweep.service.d/20-harden.conf')));
    assert.equal(fs.readFileSync(path.join(t.dir, 'gatetest-estate-sweep.service.d/20-harden.conf'), 'utf8'), fs.readFileSync(path.join(ROOT, 'infra/systemd/gatetest-estate-sweep.service.d-20-harden.conf'), 'utf8'));
    assert.match(t.calls(), /enable --now gatetest-estate-sweep\.timer/);
    assert.ok(fs.readdirSync(t.dir).every((n) => !n.startsWith('.gatetest-stage')), 'staging removed');
  });
  for (const [label, v] of [['empty', ''], ['root', 'root'], ['0', '0'], ['unreadable', null]]) {
    it(`effective user ${label} refuses, exits 13 and enables nothing`, () => {
      const t = setup({ ...good, 'estate-sweep': v });
      const r = t.run();
      assert.equal(r.status, 13);
      assert.match(r.stderr, /REFUSED: gatetest-estate-sweep\.service/);
      assert.doesNotMatch(t.calls(), /enable/);
    });
  }
  it('a failing install exits non-zero, says so, replaces nothing and never enables', () => {
    const t = setup(good);
    const failing = path.join(makeTempDir('et-inst'), 'install');
    fs.writeFileSync(failing, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const r = t.run({ ENABLE_TIMERS_INSTALL: failing });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /could not copy/);
    assert.doesNotMatch(r.stdout, /installed/);
    assert.deepEqual(fs.readdirSync(t.dir), []);
    assert.doesNotMatch(t.calls(), /enable/);
  });
  it('a failing mv leaves no partial file and never enables', () => {
    const t = setup(good);
    const failing = path.join(makeTempDir('et-mv'), 'mv');
    fs.writeFileSync(failing, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const r = t.run({ ENABLE_TIMERS_MV: failing });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /could not replace/);
    const left = fs.readdirSync(t.dir, { recursive: true }).filter((n) => !fs.statSync(path.join(t.dir, n)).isDirectory());
    assert.deepEqual(left, []);
    assert.doesNotMatch(t.calls(), /enable/);
  });
  it('a failing daemon-reload and a failing enable each stop non-zero; enable is not reached after reload fails', () => {
    const a = setup(good);
    const ra = a.run({ FAIL_ON: 'daemon-reload' });
    assert.notEqual(ra.status, 0);
    assert.match(ra.stderr, /daemon-reload failed/);
    assert.doesNotMatch(a.calls(), /enable/);
    const b = setup(good);
    const rb = b.run({ FAIL_ON: 'enable' });
    assert.notEqual(rb.status, 0);
    assert.match(rb.stderr, /enable failed/);
    assert.doesNotMatch(rb.stdout, /\[timers\] enabled/);
  });
  it('control: a second run installs nothing and does not reload', () => {
    const t = setup(good);
    assert.equal(t.run().status, 0);
    fs.rmSync(t.log);
    const r = t.run();
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /installed/);
    assert.doesNotMatch(t.calls(), /daemon-reload/);
  });
});
