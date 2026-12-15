'use strict';
/**
 * The estate auditor's probes (ADR-037). Every probe has its three states and a
 * control pair: the breach fires on the real shape, the healthy shape beside it
 * stays quiet, and an unreadable source is not_checked, never ok. Fixtures only:
 * no database, no journal, no network.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { PROBES } = require('../scripts/audit/probes');
const lib = require('../scripts/audit/lib');

const NOW = new Date('2026-11-30T12:00:00Z');
const byId = (id) => PROBES.find((p) => p.id === id);
const run = (id, ctx) => lib.runProbe(byId(id), { now: NOW, env: {}, ...ctx });
const sqlOf = (rowsByCall) => { let i = 0; return async () => rowsByCall[Math.min(i++, rowsByCall.length - 1)]; };
const failing = (msg) => async () => { throw new Error(msg); };

describe('catalogue', () => {
  it('has the eleven probes, unique, each with an area', () => {
    const ids = PROBES.map((p) => p.id);
    assert.deepEqual(ids, ['heap-aborts', 'scan-health', 'module-crash', 'queue-wait', 'timer-liveness', 'deploy-lag', 'backup-age', 'patch-lag', 'page-5xx', 'corpus', 'fp-candidates']);
    assert.equal(new Set(ids).size, ids.length);
    for (const p of PROBES) assert.ok(p.area && typeof p.run === 'function', p.id);
  });
  it('a probe that throws is not_checked, never ok', async () => {
    const r = await lib.runProbe({ id: 'x', area: 'a', run: async () => { throw new Error('boom'); } }, {});
    assert.equal(r.state, 'not_checked');
    assert.match(r.reason, /boom/);
  });
  it('a probe that returns no state is not_checked', async () => {
    assert.equal((await lib.runProbe({ id: 'x', area: 'a', run: async () => ({}) }, {})).state, 'not_checked');
  });
});

describe('read-only SQL guard', () => {
  const q = lib.readOnly(async () => ['ran']);
  it('lets a single SELECT, WITH or SHOW through', async () => {
    assert.deepEqual(await q('SELECT 1', []), ['ran']);
    assert.deepEqual(await q('WITH a AS (SELECT 1) SELECT * FROM a', []), ['ran']);
    assert.deepEqual(await q('SHOW default_transaction_read_only', []), ['ran']);
  });
  it('a write word inside a string literal is not a write', async () => {
    assert.deepEqual(await q("SELECT 'delete me' AS s", []), ['ran']);
  });
  it('refuses writes, DDL and a second statement', async () => {
    for (const bad of ['DELETE FROM scan_queue', 'UPDATE scan_queue SET status = $1', 'DROP TABLE x', 'SELECT 1; DROP TABLE x', 'CREATE TABLE t(a int)', 'COPY x TO STDOUT']) {
      await assert.rejects(() => q(bad, []), /audit SQL refused/, bad);
    }
  });
  it('every probe that reads SQL passes the guard as written', async () => {
    const guarded = lib.readOnly(async (t) => (/to_regclass/.test(t) ? [{ rel: 'finding_outcomes' }] : []));
    for (const id of ['scan-health', 'module-crash', 'queue-wait', 'fp-candidates']) {
      const r = await run(id, { sql: guarded });
      assert.ok(!/audit SQL refused/.test(r.reason || ''), `${id}: ${r.reason}`);
    }
  });
});

describe('heap-aborts', () => {
  const lines = (n) => Array.from({ length: n }, (_, i) => `2026-11-30T11:0${i % 10}:00+0000 gatetest-1 npm[1]: [engine-child] engine:out-of-memory: killed by SIGABRT (V8 out-of-memory banner)`).join('\n');
  const exec = (stdout, extra = {}) => async () => ({ ok: true, code: 0, stdout, stderr: '', ...extra });
  it('breach: 5 aborts in an hour is a P1', async () => {
    const r = await run('heap-aborts', { exec: exec(lines(5)) });
    assert.equal(r.state, 'breach');
    assert.equal(r.severity, 'P1');
    assert.equal(r.breaches[0].evidence.count, 5);
  });
  it('breach: 20 aborts is a P0', async () => assert.equal((await run('heap-aborts', { exec: exec(lines(20)) })).severity, 'P0'));
  it('quiet: 2 aborts is under the threshold', async () => assert.equal((await run('heap-aborts', { exec: exec(lines(2)) })).state, 'ok'));
  it('quiet: journalctl exits 1 with nothing printed when nothing matched', async () => {
    assert.equal((await run('heap-aborts', { exec: async () => ({ ok: false, code: 1, stdout: '', stderr: '', error: 'exit 1' }) })).state, 'ok');
  });
  it('not_checked: journal unreadable', async () => {
    const r = await run('heap-aborts', { exec: async () => ({ ok: false, code: 1, stdout: '', stderr: 'no journal files were opened due to insufficient permissions', error: 'x' }) });
    assert.equal(r.state, 'not_checked');
  });
  it('evidence carries counts and timestamps, never the log text', async () => {
    const r = await run('heap-aborts', { exec: exec(lines(5)) });
    assert.ok(!JSON.stringify(r).includes('engine-child'));
  });
});

describe('scan-health', () => {
  const row = (repository, total, dead, not_checked = 0) => ({ host: 'github', repository, total, dead, not_checked });
  it('breach: a repo with half its scans dead is a P1', async () => {
    const r = await run('scan-health', { sql: sqlOf([[row('a/oom', 10, 6), row('a/fine', 40, 0)]]) });
    assert.equal(r.state, 'breach');
    assert.deepEqual(r.breaches.map((b) => b.key), ['repo:github/a/oom']);
  });
  it('breach: globally half dead is a P0', async () => {
    const r = await run('scan-health', { sql: sqlOf([[row('a/x', 30, 14)]]) });
    assert.ok(r.breaches.some((b) => b.key === 'global' && b.severity === 'P0'));
  });
  it('quiet: a healthy estate, and a repo with too few scans to judge', async () => {
    assert.equal((await run('scan-health', { sql: sqlOf([[row('a/x', 100, 3, 1), row('a/tiny', 3, 3)]]) })).state, 'ok');
  });
  it('not_checked: scan_queue unreadable', async () => assert.equal((await run('scan-health', { sql: failing('connection refused') })).state, 'not_checked'));
});

describe('module-crash', () => {
  it('breach: a module crashing in 5 of 10 runs', async () => {
    const r = await run('module-crash', { sql: sqlOf([[{ module: 'ssrf', runs: 10, crashed: 5 }, { module: 'syntax', runs: 50, crashed: 0 }]]) });
    assert.equal(r.state, 'breach');
    assert.equal(r.breaches[0].key, 'module:ssrf');
  });
  it('quiet: low crash share, or too few runs to judge', async () => {
    assert.equal((await run('module-crash', { sql: sqlOf([[{ module: 'a', runs: 100, crashed: 5 }, { module: 'b', runs: 4, crashed: 4 }]]) })).state, 'ok');
  });
  it('not_checked: result_json unreadable', async () => assert.equal((await run('module-crash', { sql: failing('x') })).state, 'not_checked'));
  const evalCrashFilter = (sqlText, m) => {
    const match = /FILTER\s*\(\s*WHERE\s+([\s\S]+?)\)\s*::int\s+AS\s+crashed/i.exec(sqlText);
    assert.ok(match, 'expected FILTER (WHERE ...) clause in module-crash SQL');
    const toks = match[1].match(/->>|->|::|<>|'[^']*'|-?\d+|[A-Za-z_]\w*|[(),=]/g) || [];
    let p = 0;
    const peek = () => toks[p];
    const next = () => toks[p++];
    const kw = (w) => peek() && peek().toUpperCase() === w;
    const jType = (v) => (v === undefined ? undefined : v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
    const jText = (v) => (v === undefined || v === null ? undefined : typeof v === 'string' ? v : typeof v === 'boolean' ? String(v) : typeof v === 'number' ? String(v) : JSON.stringify(v));
    const parseOr = () => {
      let a = parseAnd();
      while (kw('OR')) { next(); const b = parseAnd(); a = (a === true || b === true) ? true : (a === false && b === false) ? false : undefined; }
      return a;
    };
    const parseAnd = () => {
      let a = parseCmp();
      while (kw('AND')) { next(); const b = parseCmp(); a = (a === false || b === false) ? false : (a === true && b === true) ? true : undefined; }
      return a;
    };
    const parseCmp = () => {
      const a = parseAtom();
      if (kw('IS')) { next(); const neg = kw('NOT') ? (next(), true) : false; next(); return neg ? a !== undefined : a === undefined; }
      if (peek() === '=' || peek() === '<>') { const op = next(); const b = parseAtom(); return (a === undefined || b === undefined) ? undefined : (op === '=' ? a === b : a !== b); }
      return a;
    };
    const parseAtom = () => {
      let v;
      if (peek() === '(') { next(); v = parseOr(); assert.equal(next(), ')'); }
      else if (kw('CASE')) {
        next();
        const disc = kw('WHEN') ? null : parseOr();
        let matched = false;
        while (kw('WHEN')) {
          next(); const w = parseOr(); assert.ok(kw('THEN')); next(); const t = parseOr();
          if (!matched && (disc === null ? w === true : disc !== undefined && w !== undefined && disc === w)) { v = t; matched = true; }
        }
        if (kw('ELSE')) { next(); const e = parseOr(); if (!matched) v = e; }
        assert.ok(kw('END')); next();
      }
      else if (peek().startsWith("'")) v = next().slice(1, -1);
      else if (/^-?\d+$/.test(peek())) v = Number(next());
      else {
        const id = next();
        if (peek() === '(') {
          next(); const args = [];
          if (peek() !== ')') { args.push(parseOr()); while (peek() === ',') { next(); args.push(parseOr()); } }
          assert.equal(next(), ')');
          const fn = id.toLowerCase();
          if (fn === 'jsonb_typeof') v = jType(args[0]);
          else if (fn === 'jsonb_array_length') v = Array.isArray(args[0]) ? args[0].length : undefined;
          else if (fn === 'coalesce') v = args.find((x) => x !== undefined);
          else if (fn === 'nullif') v = args[0] === undefined || args[0] === args[1] ? undefined : args[0];
          else throw new Error(`unsupported fn: ${fn}`);
        } else if (id === 'm' && (peek() === '->' || peek() === '->>')) {
          const op = next(); const key = next().slice(1, -1);
          const raw = Object.prototype.hasOwnProperty.call(m, key) ? m[key] : undefined;
          v = op === '->' ? raw : jText(raw);
        } else throw new Error(`unexpected token: ${id}`);
      }
      while (peek() === '::') {
        next(); const ty = next().toLowerCase();
        if (v !== undefined) v = ty === 'jsonb' ? JSON.parse(v) : ty === 'int' ? Number.parseInt(String(v), 10) : v;
      }
      return v;
    };
    const out = parseOr();
    assert.equal(p, toks.length);
    return out === true;
  };
  it('FILTER predicate ignores crashed: false and counts crashed: "RangeError" / true under JSONB semantics', async () => {
    const runEnvs = (envs) => run('module-crash', {
      sql: async (text) => [{ module: 'moneyFloat', runs: envs.length, crashed: envs.filter((e) => evalCrashFilter(text, e)).length }],
    });
    const okRow = { name: 'moneyFloat', status: 'passed', crashed: false, issues: 0, findings: [] };
    const healthy = await runEnvs([
      ...Array.from({ length: 5 }, () => okRow),
      { ...okRow, crashed: '' },
      { ...okRow, crashed: null },
      { name: 'moneyFloat', status: 'failed', crashed: false, issues: 2, findings: [{ id: 'a' }] },
      { name: 'moneyFloat', status: 'failed', issues: 0, findings: [], details: ['[error] finding'] },
      { name: 'moneyFloat', status: 'failed', issues: ['legacy'], findings: 1 },
    ]);
    assert.equal(healthy.state, 'ok');
    const crashedStr = await runEnvs([
      ...Array.from({ length: 7 }, () => okRow),
      ...Array.from({ length: 3 }, () => ({ name: 'moneyFloat', status: 'skipped', crashed: 'RangeError', issues: 0, findings: [] })),
    ]);
    assert.equal(crashedStr.state, 'breach');
    assert.equal(crashedStr.breaches[0].evidence.crashed, 3);
    const crashedBool = await runEnvs([
      ...Array.from({ length: 8 }, () => okRow),
      ...Array.from({ length: 2 }, () => ({ name: 'moneyFloat', status: 'skipped', crashed: true, issues: 0, findings: [] })),
    ]);
    assert.equal(crashedBool.state, 'breach');
    assert.equal(crashedBool.breaches[0].evidence.crashed, 2);
    const zeroCheckCrash = await runEnvs([
      ...Array.from({ length: 8 }, () => okRow),
      ...Array.from({ length: 2 }, () => ({ name: 'moneyFloat', status: 'failed', checks: 0, findings: [] })),
    ]);
    assert.equal(zeroCheckCrash.state, 'breach');
    assert.equal(zeroCheckCrash.breaches[0].evidence.crashed, 2);
  });
  it('SQL matches real translateResult shapes (crashed string + numeric issues + array findings, issue #31737)', async () => {
    const probe = require('../scripts/audit/probes/module-crash');
    const { translateResult } = require('../website/app/lib/cli-engine-runner');
    let query = '';
    await run('module-crash', { sql: async (text) => { query = text; return []; } });
    assert.equal(query, probe.SQL);
    // Control 1 (real crash): translateResult stamps crashed string with status='skipped'
    const crashedMod = translateResult({ module: 'ssrf', status: 'failed', errors: 0, passedChecks: 0, error: 'Error: boom', checks: [] });
    assert.equal(typeof crashedMod.crashed, 'string');
    assert.ok(crashedMod.crashed.length > 0);
    assert.equal(crashedMod.status, 'skipped');
    assert.equal(evalCrashFilter(probe.SQL, crashedMod), true);
    // Control 2 (normal verdict with findings — e.g. moneyFloat / links): numeric issues + array findings, no crashed
    const verdictMod = translateResult({
      module: 'moneyFloat',
      status: 'failed',
      errors: 1,
      warnings: 0,
      passedChecks: 2,
      checks: [{ name: 'money-float:arithmetic:a.js:1', passed: false, severity: 'error', file: 'a.js', line: 1, message: 'float math' }],
    });
    assert.equal(verdictMod.status, 'failed');
    assert.equal(typeof verdictMod.issues, 'number');
    assert.ok(verdictMod.issues > 0);
    assert.ok(Array.isArray(verdictMod.findings) && verdictMod.findings.length > 0);
    assert.equal(verdictMod.crashed, undefined);
    assert.equal(evalCrashFilter(probe.SQL, verdictMod), false);
    // SQL contract: catches crashed string/true (never NULLIF which misclassifies crashed:false) AND reads numeric issues + array findings/details
    assert.match(query, /jsonb_typeof\(m->'crashed'\)\s*=\s*'string'\s+AND\s+m->>'crashed'\s*<>\s*''/i);
    assert.match(query, /m->'crashed'\s*=\s*'true'::jsonb/i);
    assert.doesNotMatch(query, /NULLIF\(m->>'crashed'/i);
    assert.match(query, /jsonb_typeof\(m->'issues'\)[\s\S]*WHEN\s*'number'/i);
    assert.match(query, /jsonb_typeof\(m->'findings'\)[\s\S]*WHEN\s*'array'/i);
    assert.match(query, /jsonb_typeof\(m->'details'\)\s*=\s*'array'/i);
  });
});

describe('queue-wait', () => {
  it('breach: p90 above 300 s', async () => {
    const r = await run('queue-wait', { sql: sqlOf([[{ n: 20, p90: 450 }], [{ n: 0, oldest: 0 }]]) });
    assert.deepEqual(r.breaches.map((b) => [b.key, b.severity]), [['p90', 'P1']]);
  });
  it('breach: a runnable row waiting past 900 s is a P0', async () => {
    const r = await run('queue-wait', { sql: sqlOf([[{ n: 20, p90: 10 }], [{ n: 3, oldest: 1200 }]]) });
    assert.deepEqual(r.breaches.map((b) => [b.key, b.severity]), [['oldest-queued', 'P0']]);
  });
  it('quiet: fast queue, and too few samples for a p90', async () => {
    assert.equal((await run('queue-wait', { sql: sqlOf([[{ n: 20, p90: 12 }], [{ n: 0, oldest: 0 }]]) })).state, 'ok');
    assert.equal((await run('queue-wait', { sql: sqlOf([[{ n: 2, p90: 999 }], [{ n: 0, oldest: 0 }]]) })).state, 'ok');
  });
  it('not_checked: unreadable', async () => assert.equal((await run('queue-wait', { sql: failing('x') })).state, 'not_checked'));
});

describe('timer-liveness', () => {
  const unix = (minAgo) => `Sun ${new Date(NOW.getTime() - minAgo * 60000).toISOString().slice(0, 19).replace('T', ' ')} UTC`;
  const show = (over = {}) => async (cmd, args) => {
    if (cmd !== 'systemctl') throw new Error('unexpected');
    const unit = args[1];
    const o = over[unit] || {};
    if (o.fail) return { ok: false, code: 1, stdout: '', stderr: 'boom', error: 'x' };
    const lines = [`ActiveState=${o.active || 'active'}`];
    if (unit.endsWith('.timer')) lines.push(`LastTriggerUSec=${o.last === undefined ? unix(1) : o.last}`);
    return { ok: true, code: 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
  };
  it('quiet: every timer fresh and the drain active', async () => assert.equal((await run('timer-liveness', { exec: show() })).state, 'ok'));
  it('breach: the tick timer silent for 30 minutes is a P0', async () => {
    const r = await run('timer-liveness', { exec: show({ 'gatetest-tick.timer': { last: unix(30) } }) });
    assert.equal(r.state, 'breach');
    assert.equal(r.breaches[0].severity, 'P0');
  });
  it('breach: an inactive timer, and a stopped drain service', async () => {
    const r = await run('timer-liveness', { exec: show({ 'gatetest-watches.timer': { active: 'inactive' }, 'gatetest-queue-drain.service': { active: 'failed' } }) });
    assert.deepEqual(r.breaches.map((b) => b.key).sort(), ['gatetest-queue-drain.service', 'gatetest-watches.timer']);
  });
  it('a timer that never fired is named, not passed: the probe is ok only for what it proved', async () => {
    const r = await run('timer-liveness', { exec: show({ 'gatetest-estate-sweep.timer': { last: 'n/a' } }) });
    assert.equal(r.state, 'ok');
    assert.equal(r.notCheckedUnits.length, 1);
    assert.match(r.notCheckedUnits[0], /never fired/);
  });
  it('patch-floors: absent or stale is a breach, a daily run is quiet', async () => {
    const unit = 'gatetest-patch-floors.timer';
    const at = (o) => run('timer-liveness', { exec: show({ [unit]: o }) });
    // `systemctl show` answers exit 0 and `inactive` for a unit that is not installed.
    for (const o of [{ active: 'inactive', last: '' }, { last: unix(37 * 60) }]) {
      const r = await at(o);
      assert.deepEqual([r.state, r.breaches.map((b) => b.key)], ['breach', [unit]]);
    }
    assert.equal((await at({ last: unix(25 * 60) })).state, 'ok');
  });
  it('retention: absent or stale is a breach, a daily run is quiet', async () => {
    const unit = 'gatetest-retention.timer';
    const at = (o) => run('timer-liveness', { exec: show({ [unit]: o }) });
    for (const o of [{ active: 'inactive', last: '' }, { last: unix(37 * 60) }]) {
      const r = await at(o);
      assert.deepEqual([r.state, r.breaches.map((b) => b.key)], ['breach', [unit]]);
    }
    assert.equal((await at({ last: unix(25 * 60) })).state, 'ok');
  });
  it('also reads the @unix form', () => {
    const { parseTimestamp } = require('../scripts/audit/probes/timer-liveness');
    assert.equal(parseTimestamp('@1000'), 1000000);
    assert.equal(parseTimestamp('n/a'), null);
    assert.equal(parseTimestamp(''), null);
  });
  it('not_checked: systemctl unreadable for every unit', async () => {
    const all = {};
    for (const u of ['tick', 'watches', 'pull-deploy', 'db-backup', 'db-verify', 'estate-sweep', 'patch-floors', 'retention']) all[`gatetest-${u}.timer`] = { fail: true };
    all['gatetest-queue-drain.service'] = { fail: true };
    assert.equal((await run('timer-liveness', { exec: show(all) })).state, 'not_checked');
  });
});

describe('deploy-lag, backup-age, patch-lag', () => {
  it('deploy-lag: behind is a breach, P0 at two hours, ok is quiet, unreadable is not_checked', async () => {
    const lag = (r) => run('deploy-lag', { readDeployLag: async () => r });
    assert.equal((await lag({ state: 'behind', behind_minutes: 45, live: 'a'.repeat(40), main: 'b'.repeat(40) })).severity, 'P1');
    assert.equal((await lag({ state: 'behind', behind_minutes: 150, live: 'a'.repeat(40), main: 'b'.repeat(40) })).severity, 'P0');
    assert.equal((await lag({ state: 'ok', behind_minutes: 0 })).state, 'ok');
    assert.equal((await lag({ state: 'not_checked', reason: 'forge 404' })).state, 'not_checked');
  });
  it('backup-age: stale/failed P0, degraded P2, stale drill P1, ok quiet, no files not_checked', async () => {
    const b = (s) => run('backup-age', { readBackupStatus: () => ({ lastOkAt: null, lastVerifyOkAt: null, offbox: 'ok', verify: 'ok', reason: null, ...s }) });
    assert.equal((await b({ status: 'stale' })).severity, 'P0');
    assert.equal((await b({ status: 'failed', reason: 'backup_failed:dump' })).severity, 'P0');
    assert.equal((await b({ status: 'degraded', reason: 'offbox_not_configured', offbox: 'not_checked' })).severity, 'P2');
    assert.equal((await b({ status: 'ok', verify: 'stale' })).severity, 'P1');
    assert.equal((await b({ status: 'ok' })).state, 'ok');
    assert.equal((await b({ status: 'not_checked' })).state, 'not_checked');
  });
  it('patch-lag: breach names the component; behind and ok stay quiet; unreadable is not_checked', async () => {
    const p = (r) => run('patch-lag', { getJson: async () => r });
    const body = (patch) => ({ ok: true, status: 200, body: { patch } });
    const r = await p(body({ state: 'breach', node: { state: 'breach', running: 'v22.1.0', daysBehind: 9, slaDays: 7 }, postgres: { state: 'ok' } }));
    assert.equal(r.state, 'breach');
    assert.equal(r.breaches[0].key, 'node');
    assert.equal((await p(body({ state: 'behind', node: { state: 'behind' }, postgres: { state: 'ok' } }))).state, 'ok');
    assert.equal((await p(body({ state: 'not_checked', reason: 'floors stale' }))).state, 'not_checked');
    assert.equal((await p({ ok: false, status: 500, body: null })).state, 'not_checked');
    assert.equal((await p({ ok: true, status: 200, body: {} })).state, 'not_checked');
  });
});

describe('page-5xx', () => {
  const pages = (map) => async (path) => map[path] || { ok: true, status: 200, body: null, error: null };
  it('quiet: all 200, and a 404 is not a server fault', async () => {
    assert.equal((await run('page-5xx', { getJson: pages({}) })).state, 'ok');
    assert.equal((await run('page-5xx', { getJson: pages({ '/pricing': { ok: false, status: 404 } }) })).state, 'ok');
  });
  it('breach: one 500 is a P1 for that path', async () => {
    const r = await run('page-5xx', { getJson: pages({ '/pricing': { ok: false, status: 502 } }) });
    assert.equal(r.severity, 'P1');
    assert.deepEqual(r.breaches.map((b) => b.key), ['path:/pricing']);
  });
  it('breach: no answer on any page (the unit is down) is a P0', async () => {
    const r = await run('page-5xx', { getJson: async () => ({ ok: false, status: null, body: null, error: 'ECONNREFUSED' }) });
    assert.equal(r.severity, 'P0');
  });
});

describe('corpus', () => {
  const hoursAgo = (h) => new Date(NOW.getTime() - h * 3600000).toISOString();
  const runs = (list) => ({ getForge: async () => ({ ok: true, status: 200, body: { workflow_runs: list } }), forgeToken: 't' });
  const w = (h, conclusion, name = 'Precision corpus — Nightly') => ({ name, status: conclusion === 'success' ? 'success' : 'completed', conclusion, updated_at: hoursAgo(h), id: 7, head_sha: 'abc' });
  it('quiet: the latest nightly run is green and recent', async () => assert.equal((await run('corpus', runs([w(7, 'success'), w(31, 'failure')]))).state, 'ok'));
  it('breach: the latest run is red', async () => {
    const r = await run('corpus', runs([w(7, 'failure'), w(31, 'success')]));
    assert.equal(r.breaches[0].key, 'red-run');
  });
  it('breach: no completed run in 36 h, and no run at all', async () => {
    assert.equal((await run('corpus', runs([w(50, 'success')]))).breaches[0].key, 'no-recent-run');
    assert.equal((await run('corpus', runs([w(2, 'success', 'CI — merge gate')]))).breaches[0].key, 'no-recent-run');
  });
  it('not_checked: no token, and an unreadable forge', async () => {
    assert.equal((await run('corpus', { forgeToken: '', getForge: async () => { throw new Error('unused'); } })).state, 'not_checked');
    assert.equal((await run('corpus', { forgeToken: 't', getForge: async () => ({ ok: false, status: 503, body: null }) })).state, 'not_checked');
  });
  it('regression #32405: queries workflow-scoped precision.yml endpoint, not repo-wide runs', async () => {
    const corpus = require('../scripts/audit/probes/corpus');
    assert.equal(corpus.WORKFLOW_FILE, 'precision.yml');
    const seenUrls = [];
    const getForge = async (url) => {
      seenUrls.push(url);
      if (url.endsWith('/actions/workflows/precision.yml/runs?per_page=20')) {
        return { ok: true, status: 200, body: { workflow_runs: [w(6, 'success')] } };
      }
      // Simulates high-traffic repo where repo-wide /actions/runs?per_page=100 contains only CI merge-gate runs.
      return { ok: true, status: 200, body: { workflow_runs: Array.from({ length: 100 }, (_, i) => w(i * 0.1, 'success', 'CI — merge gate')) } };
    };
    const r = await run('corpus', { forgeToken: 't', forgeApi: 'https://forge.example/api/v2/repos/o/r', getForge });
    assert.equal(r.state, 'ok');
    assert.deepEqual(seenUrls, ['https://forge.example/api/v2/repos/o/r/actions/workflows/precision.yml/runs?per_page=20']);
    assert.ok(!seenUrls.some((u) => u.includes('/actions/runs?per_page=100')));
  });
  it('control pair on workflow-scoped endpoint: green ok vs red/stale/empty/in-progress breach vs malformed not_checked', async () => {
    const scoped = (res) => ({
      forgeToken: 't',
      getForge: async (url) => {
        assert.match(url, /\/actions\/workflows\/precision\.yml\/runs\?per_page=20$/);
        return res;
      },
    });
    // Positive control: recent green run -> ok
    assert.equal((await run('corpus', scoped({ ok: true, status: 200, body: { workflow_runs: [w(4, 'success')] } }))).state, 'ok');
    // Negative controls: red run -> red-run breach; stale/empty/in-progress-only -> no-recent-run breach
    const red = await run('corpus', scoped({ ok: true, status: 200, body: { workflow_runs: [w(4, 'failure')] } }));
    assert.equal(red.state, 'breach');
    assert.equal(red.breaches[0].key, 'red-run');
    const stale = await run('corpus', scoped({ ok: true, status: 200, body: { workflow_runs: [w(40, 'success')] } }));
    assert.equal(stale.state, 'breach');
    assert.equal(stale.breaches[0].key, 'no-recent-run');
    const empty = await run('corpus', scoped({ ok: true, status: 200, body: { workflow_runs: [] } }));
    assert.equal(empty.state, 'breach');
    assert.equal(empty.breaches[0].key, 'no-recent-run');
    assert.match(empty.breaches[0].summary, /precision\.yml/);
    const runningOnly = await run('corpus', scoped({
      ok: true,
      status: 200,
      body: { workflow_runs: [{ name: 'Precision corpus — Nightly', status: 'in_progress', conclusion: null, updated_at: hoursAgo(1), id: 8, head_sha: 'def' }] },
    }));
    assert.equal(runningOnly.state, 'breach');
    assert.equal(runningOnly.breaches[0].key, 'no-recent-run');
    // Three-state honesty: forge error or missing workflow_runs -> not_checked
    assert.equal((await run('corpus', scoped({ ok: false, status: 500, body: null, error: 'HTTP 500' }))).state, 'not_checked');
    assert.equal((await run('corpus', scoped({ ok: true, status: 200, body: {} }))).state, 'not_checked');
  });
});

describe('fp-candidates (reads the finding_outcomes table only)', () => {
  const rel = [{ rel: 'finding_outcomes' }];
  it('breach: a rule with most of its findings suppressed is a P2', async () => {
    const r = await run('fp-candidates', { sql: sqlOf([rel, [{ rule: 'ssrf:fetch', total: 40, suppressed: 30 }, { rule: 'xss:dom', total: 50, suppressed: 2 }]]) });
    assert.equal(r.severity, 'P2');
    assert.deepEqual(r.breaches.map((b) => b.key), ['rule:ssrf:fetch']);
  });
  it('quiet: no rule over the rate', async () => assert.equal((await run('fp-candidates', { sql: sqlOf([rel, [{ rule: 'a', total: 40, suppressed: 3 }]]) })).state, 'ok'));
  it('not_checked: the table does not exist yet, and an unreadable database', async () => {
    const r = await run('fp-candidates', { sql: sqlOf([[{ rel: null }]]) });
    assert.equal(r.state, 'not_checked');
    assert.match(r.reason, /ADR-036/);
    assert.equal((await run('fp-candidates', { sql: failing('x') })).state, 'not_checked');
  });
});
