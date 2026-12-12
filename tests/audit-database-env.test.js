'use strict';
/**
 * The auditor's database connection and its own sight (ADR-037, measured 2026-12-12):
 * the audit unit had no DATABASE_URL and four probes read not_checked for days with no
 * alarm. Control pairs: a configured connection resolves and stays quiet; a missing one
 * is not_checked first, then a P1 through the normal issue path, and clears when fixed.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const lib = require('../scripts/audit/lib');
const report = require('../scripts/audit/report');
const emit = require('../scripts/audit/emit-issues');
const blind = require('../scripts/audit/blind');
const { resolveDatabaseUrl, extractDatabaseUrl } = require('../scripts/audit/db-env');
const { buildContext } = require('../scripts/audit/context');
const { main } = require('../scripts/audit/estate-audit');
const { PROBES } = require('../scripts/audit/probes');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const NOW = new Date('2026-12-12T12:00:00Z');
const minsAgo = (m) => new Date(NOW.getTime() - m * 60000).toISOString();
const blindResults = () => ['scan-health', 'module-crash', 'queue-wait', 'fp-candidates']
  .map((id) => lib.notChecked(id, `scan_queue unreadable: ${lib.DB_UNCONFIGURED}`));

describe('db-env: DATABASE_URL and nothing else from the app env file', () => {
  const text = 'MASTER_KEY=topsecret\nCRON_SECRET=abc\n# DATABASE_URL=postgres://old\nDATABASE_URL="postgres://u:p@127.0.0.1/gt"\n';
  it('control: the connection is found, last assignment wins, quotes and export handled', () => {
    assert.equal(extractDatabaseUrl(text), 'postgres://u:p@127.0.0.1/gt');
    assert.equal(extractDatabaseUrl('export DATABASE_URL=postgres://a/b # note\r\nDATABASE_URL=postgres://c/d\r\n'), 'postgres://c/d');
  });
  it('control: the environment wins; no file is read', () => {
    const r = resolveDatabaseUrl({ DATABASE_URL: 'postgres://env/x' }, () => { throw new Error('must not read'); });
    assert.deepEqual(r, { url: 'postgres://env/x', source: 'env' });
  });
  it('the file is used when the environment has none, and the result holds no other secret', () => {
    const r = resolveDatabaseUrl({}, () => text);
    assert.equal(r.source, 'app-env-file');
    assert.ok(!JSON.stringify(r).includes('topsecret') && !JSON.stringify(r).includes('abc'));
  });
  it('unreadable or absent is none, never a throw', () => {
    assert.equal(resolveDatabaseUrl({}, () => { throw new Error('EACCES'); }).source, 'none');
    assert.equal(resolveDatabaseUrl({}, () => 'CRON_SECRET=x\n').source, 'none');
  });
  it('ctx.sql with no connection anywhere throws the shared phrase the blind check reads', async () => {
    const ctx = buildContext({ env: { GATETEST_AUDIT_APP_ENV_FILE: '/nonexistent/none' } });
    await assert.rejects(() => ctx.sql('SELECT 1', []), new RegExp(lib.DB_UNCONFIGURED));
  });
  it('the unit still reads audit.env and does not read the app env file or the vault', () => {
    const unit = fs.readFileSync(path.join(ROOT, 'scripts/audit/systemd/gatetest-audit.service'), 'utf8');
    assert.match(unit, /^EnvironmentFile=-\/etc\/gatetest\/audit\.env$/m);
    assert.doesNotMatch(unit, /EnvironmentFile=.*(\.env\.local|unit-env)/);
    assert.match(unit, /^InaccessiblePaths=.*unit-env/m);
  });
});

describe('audit-blind: sustained configuration blindness becomes a P1', () => {
  it('control: no blind probe is ok and clears the clock', () => {
    const r = blind.evaluate({ results: [lib.ok('scan-health')], since: minsAgo(500), now: NOW });
    assert.equal(r.result.state, 'ok');
    assert.equal(r.since, null);
  });
  it('control: one query failing on a working connection is not blindness (a refused connection now carries the fixed phrase, tests/audit-database-env-repair.test.js)', () => {
    const r = blind.evaluate({ results: [lib.notChecked('scan-health', 'scan_queue unreadable: relation "scan_queue" does not exist')], since: minsAgo(500), now: NOW });
    assert.equal(r.result.state, 'ok');
  });
  it('first sight starts the clock and is not_checked, not ok and not a breach', () => {
    const r = blind.evaluate({ results: blindResults(), since: null, now: NOW });
    assert.equal(r.result.state, 'not_checked');
    assert.equal(r.since, NOW.toISOString());
  });
  it('59 minutes is still not_checked; 60 is a P1 naming the probes', () => {
    assert.equal(blind.evaluate({ results: blindResults(), since: minsAgo(59), now: NOW }).result.state, 'not_checked');
    const r = blind.evaluate({ results: blindResults(), since: minsAgo(60), now: NOW }).result;
    assert.equal(r.state, 'breach');
    assert.equal(r.severity, 'P1');
    assert.match(r.breaches[0].summary, /scan-health.*fp-candidates/);
  });
  it('the P1 opens one issue, a repeat run opens nothing, and recovery closes it after 24 h', () => {
    const breachRes = blind.evaluate({ results: blindResults(), since: minsAgo(120), now: NOW }).result;
    const rep = report.buildReport([breachRes], { now: NOW, env: {} });
    const first = emit.planActions({ report: rep, issues: [], state: { okSince: {} }, now: NOW });
    assert.deepEqual(first.actions.map((a) => a.type), ['create']);
    assert.match(first.actions[0].title, /^\[P1\] audit-blind:/);
    const open = { number: 3, state: 'open', title: first.actions[0].title, body: first.actions[0].body };
    assert.deepEqual(emit.planActions({ report: rep, issues: [open], state: { okSince: {} }, now: NOW }).actions, []);
    const healed = report.buildReport([lib.ok('audit-blind')], { now: NOW, env: {} });
    const fp = lib.fingerprint('audit-blind', blind.KEY);
    const closes = emit.planActions({ report: healed, issues: [open], state: { okSince: { [fp]: minsAgo(25 * 60) } }, now: NOW });
    assert.deepEqual(closes.actions.map((a) => a.type), ['close']);
  });
  it('end to end: the CLI keeps the clock in blind.json, leaves state.json alone, and exits 1 once sustained', async () => {
    const dir = makeTempDir('audit-blind');
    const sql = async () => { throw new Error(lib.DB_UNCONFIGURED); };
    const ctx = (now) => ({ now, env: {}, sql, exec: async () => ({ ok: false, code: 1, stdout: '', stderr: '', error: 'x' }), getJson: async () => ({ ok: false, status: null, body: null, error: 'down' }), getForge: async () => ({ ok: false, status: 503, body: null }) });
    const sink = { write: () => {} };
    await main(['--write', '--dir', dir], sink, ctx(new Date(NOW.getTime() - 61 * 60000)));
    assert.equal(report.readBlindSince(dir), new Date(NOW.getTime() - 61 * 60000).toISOString());
    assert.ok(!fs.existsSync(path.join(dir, 'state.json')));
    const lines = [];
    await main(['--write', '--dir', dir], { write: (s) => lines.push(s) }, ctx(NOW));
    assert.match(lines.join(''), /breach\s+audit-blind/);
    const latest = JSON.parse(fs.readFileSync(path.join(dir, 'latest.json'), 'utf8'));
    assert.equal(latest.probes.find((p) => p.id === 'audit-blind').severity, 'P1');
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('the catalogue is unchanged: audit-blind is computed beside the probes, not one of them', () => {
    assert.ok(!PROBES.some((p) => p.id === blind.ID));
  });
});

describe('enable-timers.sh: idempotent, root only, the two inactive timers', () => {
  const { spawnSync } = require('child_process');
  const script = path.join(ROOT, 'scripts/audit/enable-timers.sh');
  const run = (env) => spawnSync('bash', [script], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 20000 });
  it('control: not root refuses with exit 11 and the exact command, touching nothing', () => {
    const dir = makeTempDir('enable-timers-nr');
    const r = run({ ENABLE_TIMERS_DIR: dir, ENABLE_TIMERS_SYSTEMCTL: 'false' });
    if (process.getuid && process.getuid() === 0) return;
    assert.equal(r.status, 11);
    assert.match(r.stderr, /sudo bash .*scripts\/audit\/enable-timers\.sh/);
    assert.deepEqual(fs.readdirSync(dir), []);
  });
  it('installs the units, enables exactly the three timers, and a second run installs nothing', () => {
    const dir = makeTempDir('enable-timers');
    const log = path.join(makeTempDir('enable-timers-log'), 'calls');
    const fake = path.join(makeTempDir('enable-timers-bin'), 'systemctl');
    fs.writeFileSync(fake, `#!/bin/sh\necho "$@" >> "${log}"\n[ "$1" = show ] && echo gatetest\nexit 0\n`, { mode: 0o755 });
    const env = { ENABLE_TIMERS_ALLOW_NONROOT: '1', ENABLE_TIMERS_DIR: dir, ENABLE_TIMERS_SYSTEMCTL: fake };
    const a = run(env);
    assert.equal(a.status, 0, a.stderr);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['gatetest-audit.service', 'gatetest-audit.timer', 'gatetest-estate-sweep.service', 'gatetest-estate-sweep.service.d', 'gatetest-estate-sweep.timer', 'gatetest-patch-floors.service', 'gatetest-patch-floors.timer']);
    const calls = fs.readFileSync(log, 'utf8');
    assert.match(calls, /daemon-reload/);
    assert.match(calls, /enable --now gatetest-estate-sweep\.timer gatetest-patch-floors\.timer gatetest-audit\.timer/);
    fs.rmSync(log);
    const b = run(env);
    assert.equal(b.status, 0, b.stderr);
    assert.doesNotMatch(b.stdout, /installed/);
    assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /daemon-reload/);
  });
  it('bootstrap runs it only on a box that was already serving', () => {
    const s = fs.readFileSync(path.join(ROOT, 'scripts/new-box/bootstrap.sh'), 'utf8');
    assert.match(s, /SERVING_DEPLOY_TIMER_ENABLED:-0\}" = 1 \]; then\n\s+GATETEST_APP_DIR="\$APP_DIR" bash "\$APP_DIR\/scripts\/audit\/enable-timers\.sh" \\\n\s+\|\| echo "\[bootstrap\] WARNING: .*exit \$\?/, 'a refusal is a loud warning, not an abort before the preflight');
    assert.ok(s.indexOf('chown -R "$APP_USER:$APP_USER" "$APP_DIR"\nif [') > 0, 'ownership is restored before the timers can refuse');
  });
});
