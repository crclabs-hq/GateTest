'use strict';
/**
 * The auditor's report, signing, fingerprints, issue policy and CLI (ADR-037).
 * The forge is a double that records calls; the filesystem is a private temp dir.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const lib = require('../scripts/audit/lib');
const report = require('../scripts/audit/report');
const emit = require('../scripts/audit/emit-issues');
const { main, parseArgs } = require('../scripts/audit/estate-audit');
const { makeTempDir } = require('./helpers/tmp-dir');
const { signProvenance } = require('../src/core/report-provenance');

const ROOT = path.join(__dirname, '..');
const NOW = new Date('2026-11-30T12:00:00Z');
const KEY = 'k'.repeat(32);

const breachProbe = (id, key, severity = 'P1', summary = 'something is wrong') => lib.breach(id, [{ key, severity, summary, evidence: { n: 1 } }], { value: { n: 1 }, threshold: { max: 0 } });
const rep = (probes) => report.buildReport(probes, { now: NOW, host: 'h', db: { readOnly: 'on' }, env: { GATETEST_REPORT_SIGNING_KEY: KEY } });
const hours = (h) => new Date(NOW.getTime() + h * 3600000);

describe('fingerprint', () => {
  it('is stable for the same probe and key, and differs when either differs', () => {
    assert.equal(lib.fingerprint('heap-aborts', 'web-unit'), lib.fingerprint('heap-aborts', 'web-unit'));
    assert.notEqual(lib.fingerprint('heap-aborts', 'web-unit'), lib.fingerprint('scan-health', 'web-unit'));
    assert.notEqual(lib.fingerprint('scan-health', 'repo:a'), lib.fingerprint('scan-health', 'repo:b'));
    assert.match(lib.fingerprint('a', 'b'), /^[0-9a-f]{16}$/);
  });
  it('does not depend on the measured value', () => {
    const a = emit.collectBreaches(rep([lib.breach('p', [{ key: 'k', severity: 'P1', summary: '5 aborts' }])]));
    const b = emit.collectBreaches(rep([lib.breach('p', [{ key: 'k', severity: 'P1', summary: '9 aborts' }])]));
    assert.equal(a[0].fp, b[0].fp);
  });
  it('a breach needs an item and a known severity', () => {
    assert.throws(() => lib.breach('p', []), /at least one/);
    assert.throws(() => lib.breach('p', [{ key: 'k', severity: 'P9', summary: 's' }]), /bad severity/);
  });
});

describe('report', () => {
  it('summarises the three states and the worst severity', () => {
    const r = rep([lib.ok('a'), breachProbe('b', 'k', 'P0'), breachProbe('c', 'k', 'P2'), lib.notChecked('d', 'why')]);
    assert.deepEqual(r.summary, { ok: 1, breach: 2, not_checked: 1, worstSeverity: 'P0' });
  });
  it('signs with the existing report signing; the signature verifies and breaks on an edit', () => {
    const r = rep([lib.ok('a')]);
    const { signature, ...body } = r;
    assert.equal(signature.algorithm, 'HMAC-SHA256');
    assert.equal(signProvenance(body, KEY).signature, signature.signature);
    assert.notEqual(signProvenance({ ...body, summary: { ...body.summary, ok: 99 } }, KEY).signature, signature.signature);
  });
  it('says plainly when it is unsigned (no key, or a key too short)', () => {
    const none = report.buildReport([lib.ok('a')], { now: NOW, env: {} });
    assert.equal(none.signature.algorithm, 'none');
    assert.match(none.signature.reason, /UNSIGNED/);
    const short = report.buildReport([lib.ok('a')], { now: NOW, env: { GATETEST_REPORT_SIGNING_KEY: 'abc' } });
    assert.equal(short.signature.algorithm, 'none');
    assert.match(short.signature.reason, /too short/);
  });
  it('writes the timestamped report and latest.json atomically, and prunes the oldest', () => {
    const dir = makeTempDir('audit-report');
    const r = rep([lib.ok('a')]);
    const file = report.writeReport(r, dir);
    assert.ok(fs.existsSync(file));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'latest.json'), 'utf8')), JSON.parse(fs.readFileSync(file, 'utf8')));
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), []);
    for (let i = 0; i < report.KEEP_REPORTS + 3; i++) fs.writeFileSync(path.join(dir, `audit-2026010${i % 9}T${String(i).padStart(6, '0')}Z.json`), '{}');
    report.writeReport(rep([lib.ok('b')]), dir);
    assert.ok(fs.readdirSync(dir).filter((f) => /^audit-/.test(f)).length <= report.KEEP_REPORTS);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('state: a missing or corrupt file reads as empty, never throws', () => {
    const dir = makeTempDir('audit-state');
    assert.deepEqual(report.readState(dir), { okSince: {} });
    fs.writeFileSync(path.join(dir, 'state.json'), '{not json');
    assert.deepEqual(report.readState(dir), { okSince: {} });
    report.writeState({ okSince: { abc: 'x' } }, dir);
    assert.deepEqual(report.readState(dir), { okSince: { abc: 'x' } });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('issue policy (planActions)', () => {
  const r1 = rep([breachProbe('heap-aborts', 'web-unit', 'P1')]);
  const fp = lib.fingerprint('heap-aborts', 'web-unit');
  const issue = (over = {}) => ({ number: 7, state: 'open', title: '[P1] heap-aborts: x', body: `<!-- auto-audit fp=${fp} probe=heap-aborts -->\nbody`, ...over });
  const plan = (o) => emit.planActions({ report: r1, issues: [], state: { okSince: {} }, now: NOW, ...o });

  it('a new fingerprint opens one issue, labelled auto-audit, with the marker and the severity', () => {
    const { actions } = plan({});
    assert.equal(actions.length, 1);
    assert.equal(actions[0].type, 'create');
    assert.deepEqual(actions[0].labels, ['auto-audit', 'severity:P1']);
    assert.ok(actions[0].body.includes(`<!-- auto-audit fp=${fp} probe=heap-aborts -->`));
    assert.match(actions[0].title, /^\[P1\] heap-aborts:/);
  });
  it('control: the same breach against its open issue changes nothing (dedupe)', () => {
    assert.deepEqual(plan({ issues: [issue()] }).actions, []);
  });
  it('two breach items for one probe are two fingerprints, two issues', () => {
    const two = rep([lib.breach('scan-health', [{ key: 'repo:a', severity: 'P1', summary: 'a' }, { key: 'repo:b', severity: 'P1', summary: 'b' }])]);
    assert.equal(emit.planActions({ report: two, issues: [], state: { okSince: {} }, now: NOW }).actions.length, 2);
  });
  it('a recurrence on a closed issue reopens it rather than opening a twin', () => {
    const { actions } = plan({ issues: [issue({ state: 'closed' })] });
    assert.deepEqual(actions.map((a) => [a.type, a.number]), [['reopen', 7]]);
  });
  it('an open issue wins over a closed twin', () => {
    assert.deepEqual(plan({ issues: [issue({ number: 3, state: 'closed' }), issue({ number: 7 })] }).actions, []);
  });
  it('a severity change retitles the open issue and says so', () => {
    const p0 = rep([breachProbe('heap-aborts', 'web-unit', 'P0')]);
    const { actions } = emit.planActions({ report: p0, issues: [issue()], state: { okSince: {} }, now: NOW });
    assert.equal(actions[0].type, 'retitle');
    assert.match(actions[0].title, /^\[P0\]/);
  });
  it('an issue whose body has no marker is not ours to touch', () => {
    assert.equal(plan({ issues: [{ number: 1, state: 'open', title: 't', body: 'hand written' }] }).actions[0].type, 'create');
  });

  const healthy = rep([lib.ok('heap-aborts')]);
  const heal = (o) => emit.planActions({ report: healthy, issues: [issue()], state: { okSince: {} }, now: NOW, ...o });
  it('recovery: the first ok run starts the 24 h clock and closes nothing', () => {
    const { actions, nextState } = heal({});
    assert.deepEqual(actions, []);
    assert.equal(nextState.okSince[fp], NOW.toISOString());
  });
  it('recovery: ok for 24 h closes the issue with a comment; at 23 h it does not', () => {
    const since = (h) => ({ okSince: { [fp]: hours(-h).toISOString() } });
    assert.deepEqual(heal({ state: since(23) }).actions, []);
    const closed = heal({ state: since(24) });
    assert.deepEqual(closed.actions.map((a) => [a.type, a.number]), [['close', 7]]);
    assert.equal(closed.nextState.okSince[fp], undefined);
  });
  it('recovery: a breach in between resets the clock', () => {
    const { nextState } = emit.planActions({ report: r1, issues: [issue()], state: { okSince: { [fp]: hours(-30).toISOString() } }, now: NOW });
    assert.equal(nextState.okSince[fp], undefined);
  });
  it('recovery: not_checked is neither healthy nor a breach; the clock is dropped and the issue stays open', () => {
    const unknown = rep([lib.notChecked('heap-aborts', 'journal unreadable')]);
    const { actions, nextState } = emit.planActions({ report: unknown, issues: [issue()], state: { okSince: { [fp]: hours(-30).toISOString() } }, now: NOW });
    assert.deepEqual(actions, []);
    assert.equal(nextState.okSince[fp], undefined);
  });
  it('recovery: one key clearing while another still breaches counts as recovered', () => {
    const fpB = lib.fingerprint('scan-health', 'repo:b');
    const iss = { number: 9, state: 'open', title: '[P1] scan-health: b', body: `<!-- auto-audit fp=${fpB} probe=scan-health -->` };
    const still = rep([lib.breach('scan-health', [{ key: 'repo:a', severity: 'P1', summary: 'a' }])]);
    const { actions } = emit.planActions({ report: still, issues: [iss], state: { okSince: { [fpB]: hours(-25).toISOString() } }, now: NOW });
    assert.ok(actions.some((a) => a.type === 'close' && a.number === 9));
  });
});

describe('applyActions and the forge client', () => {
  it('applies each action once; a failure is reported, not swallowed, and does not stop the rest', async () => {
    const calls = [];
    const api = {
      create: async (a) => { calls.push(['create', a.fp]); if (a.fp === 'bad') throw new Error('HTTP 500'); },
      patch: async (n, f) => calls.push(['patch', n, f]),
      comment: async (n) => calls.push(['comment', n]),
    };
    const r = await emit.applyActions(api, [
      { type: 'create', fp: 'bad' }, { type: 'create', fp: 'good' }, { type: 'close', fp: 'c', number: 4, comment: 'x' },
    ]);
    assert.deepEqual(r.failed, [{ type: 'create', fp: 'bad', error: 'HTTP 500' }]);
    assert.equal(r.done.length, 2);
    assert.deepEqual(calls.filter((c) => c[0] === 'patch'), [['patch', 4, { state: 'closed' }]]);
  });
  it('the client lists auto-audit issues of every state, skips pull requests, and sends the bearer token', async () => {
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push([url, init.method, init.headers.authorization]);
      return { ok: true, status: 200, json: async () => [{ number: 1 }, { number: 2, pull_request: {} }] };
    };
    const api = emit.client({ token: 'tok', baseUrl: 'https://forge.test', repo: 'o/r', fetchImpl });
    assert.deepEqual((await api.listIssues()).map((i) => i.number), [1]);
    assert.equal(seen[0][0], 'https://forge.test/api/v3/repos/o/r/issues?state=all&labels=auto-audit&per_page=100&page=1');
    assert.equal(seen[0][2], 'Bearer tok');
  });
  it('a refused write is an error, not a silent success', async () => {
    const api = emit.client({ token: 't', baseUrl: 'https://forge.test', fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({}) }) });
    await assert.rejects(() => api.create({ title: 't', body: 'b', labels: [] }), /HTTP 403/);
  });
  it('the audit token is its own credential: env, then its own file, never the owner PAT', () => {
    assert.equal(emit.auditToken({ GATETEST_AUDIT_FORGE_TOKEN: ' abc ' }), 'abc');
    assert.equal(emit.auditToken({ MERJAX_PAT: 'owner' }, () => { throw new Error('no file'); }), '');
    assert.equal(emit.auditToken({}, () => 'filetok\n'), 'filetok');
  });
});

describe('the CLI', () => {
  const out = () => { const l = []; return { write: (s) => l.push(s), text: () => l.join('') }; };
  const ctx = (over = {}) => ({
    now: NOW, env: {}, sql: async () => [{ default_transaction_read_only: 'on' }],
    exec: async () => ({ ok: false, code: 1, stdout: '', stderr: 'no access', error: 'x' }),
    getJson: async () => ({ ok: false, status: null, body: null, error: 'down' }),
    getForge: async () => ({ ok: false, status: 503, body: null }), forgeToken: '', ...over,
  });
  it('parses flags; --emit-issues implies --write; an unknown flag is a usage error', () => {
    assert.equal(parseArgs([]).write, false);
    assert.equal(parseArgs(['--emit-issues']).write, true);
    assert.equal(parseArgs(['--emit-issues', '--dry-run']).emit, false);
    assert.ok(parseArgs(['--bogus']).error);
  });
  it('the default run is a dry run: nothing written, and the exit says what was found', async () => {
    const dir = makeTempDir('audit-cli');
    const o = out();
    const code = await main(['--dir', dir], o, ctx());
    assert.match(o.text(), /dry run: nothing written/);
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.equal(code, 1); // page-5xx cannot reach loopback: a breach
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('--write writes a signed report; --json prints it', async () => {
    const dir = makeTempDir('audit-cli-w');
    const o = out();
    await main(['--write', '--json', '--only', 'backup-age', '--dir', dir], o, ctx({ env: { GATETEST_REPORT_SIGNING_KEY: KEY } }));
    const printed = JSON.parse(o.text());
    assert.equal(printed.signature.algorithm, 'HMAC-SHA256');
    assert.ok(fs.existsSync(path.join(dir, 'latest.json')));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('exit 3 when nothing breached but something could not be checked; 2 for an unknown probe', async () => {
    const code = await main(['--only', 'heap-aborts'], out(), ctx());
    assert.equal(code, 3);
    assert.equal(await main(['--only', 'nope'], out(), ctx()), 2);
  });
  it('--emit-issues with no audit token is not_checked, never a silent success', async () => {
    const dir = makeTempDir('audit-cli-e');
    const o = out();
    await main(['--emit-issues', '--only', 'heap-aborts', '--dir', dir], o, ctx({ env: { GATETEST_AUDIT_FORGE_TOKEN_FILE: '/nonexistent/none' } }));
    assert.match(o.text(), /issues: not_checked \(no audit forge token/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('the units', () => {
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  it('the service runs the auditor as gatetest, dry-run-safe, sandboxed, with exit 1 and 3 counted as a clean run', () => {
    const u = read('scripts/audit/systemd/gatetest-audit.service');
    assert.match(u, /ExecStart=.*scripts\/audit\/estate-audit\.js --write\b/);
    assert.ok(!/--emit-issues/.test(u), 'stage 1 does not open issues');
    assert.match(u, /^User=gatetest$/m);
    assert.match(u, /SuccessExitStatus=1 3/);
    assert.match(u, /^StateDirectory=gatetest\/audit$/m);
    assert.match(u, /NoNewPrivileges=yes/);
    assert.match(u, /ProtectSystem=strict/);
  });
  it('PGOPTIONS reaches the process whole: systemd splits an unquoted Environment= value at spaces', () => {
    const pgOptions = (unit) => {
      const items = [...unit.matchAll(/^Environment=(.*)$/gm)].flatMap((m) => m[1].match(/"[^"]*"|\S+/g) || []);
      const item = items.map((i) => i.replace(/^"|"$/g, '')).find((i) => i.startsWith('PGOPTIONS='));
      return item && item.slice('PGOPTIONS='.length);
    };
    assert.equal(pgOptions('Environment=PGOPTIONS=-c default_transaction_read_only=on'), '-c', 'control: the unquoted line is cut');
    assert.equal(pgOptions(read('scripts/audit/systemd/gatetest-audit.service')), '-c default_transaction_read_only=on');
  });
  it('the unit, the code default and the runbook name one report directory, and the unit never writes elsewhere', () => {
    const u = read('scripts/audit/systemd/gatetest-audit.service');
    const state = u.match(/^StateDirectory=(\S+)$/m);
    assert.ok(state, 'StateDirectory is set');
    const dir = '/var/lib/' + state[1];
    assert.match(read('scripts/audit/report.js'), new RegExp("DEFAULT_DIR = '" + dir + "'"));
    assert.ok(read('docs/ops/estate-audit.md').includes(dir + '/'));
    assert.ok(read('docs/plans/ADR-037-autonomous-audit-loop.md').includes(dir));
    assert.ok(read('scripts/new-box/bootstrap.sh').includes(dir));
    const rw = (u.match(/^ReadWritePaths=(.*)$/gm) || []).join(' ');
    assert.ok(!/\/var\/lib\/gatetest-audit/.test(u + rw), 'no second state path');
    assert.ok(!/^ReadWritePaths=.*\/var\/lib\/gatetest(\s|$)/m.test(u), 'the whole app state dir is never writable');
    // control: the old drift (StateDirectory=gatetest-audit with a different RW path) would not match
    assert.notEqual('/var/lib/gatetest-audit', dir);
  });
  it('the timer fires every 15 minutes', () => {
    const t = read('scripts/audit/systemd/gatetest-audit.timer');
    assert.match(t, /OnUnitActiveSec=15min/);
    assert.match(t, /Unit=gatetest-audit\.service/);
    assert.match(t, /WantedBy=timers\.target/);
  });
  it('bootstrap enables the timer', () => {
    assert.match(read('scripts/new-box/bootstrap.sh'), /systemctl enable --now [^\n]*gatetest-audit\.timer/);
  });
});
