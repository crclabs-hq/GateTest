// The deploy's `migrate` step (ADR-003 stage 3): run the script's own block, with
// `node scripts/db-migrate.js` replaced by a stub that records how it was called.
// The block sits between `step migrate` and `step swap`; the harness appends
// RESTART_REACHED, so "the restart happens" is observable. Each refusal has its
// control: the same harness with the fault removed reaches the restart.

'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const SCRIPT = fs.readFileSync(path.join(__dirname, '..', 'scripts/deploy/deploy-on-box.sh'), 'utf8');
const SECRET = 'postgresql://gt:TOPSECRET@db.example/app';

function migrateBlock() {
  const a = SCRIPT.indexOf('step migrate\n');
  const b = SCRIPT.indexOf('step swap\n', a);
  assert.ok(a !== -1 && b > a, 'migrate step sits before swap in deploy-on-box.sh');
  return SCRIPT.slice(a, b);
}

const STUB = `'use strict';
const fs = require('fs');
const a = process.argv.slice(2);
const mode = a[0] === '--console' ? (a.includes('--plan') ? 'cplan' : 'capply') : a[0] === '--plan' ? 'plan' : a[0] === '--snapshot' ? 'snapshot' : 'apply';
fs.appendFileSync('calls.log', mode + ' url_in_env=' + (process.env.DATABASE_URL ? 'yes' : 'no') + ' argv=' + a.join(' ') + '\\n');
const e = process.env;
if (e.FAKE_LEAK) console.log('connecting to ' + process.env.DATABASE_URL);
if (mode === 'plan') { console.log(e.FAKE_PLAN || 'db:migrate plan CURRENT: current=3 latest=3 pending=0'); process.exit(Number(e.FAKE_PLAN_RC || 0)); }
if (mode === 'cplan') { console.log(e.FAKE_CPLAN || 'db:migrate console plan CURRENT: current=0034_control_jobs.sql latest=0034_control_jobs.sql pending=0'); process.exit(Number(e.FAKE_CPLAN_RC || 0)); }
if (mode === 'capply') { console.log(e.FAKE_CAPPLY_RC ? 'db:migrate console NOT CHECKED (apply_failed):\\n  - migration 0035_boom.sql failed and was rolled back: syntax error' : 'db:migrate console APPLIED 1: 0035_x.sql'); process.exit(Number(e.FAKE_CAPPLY_RC || 0)); }
if (mode === 'snapshot') { console.log(e.FAKE_SNAP_LINE || 'db:migrate snapshot ' + (e.FAKE_SNAP_RC ? 'FAILED' : 'OK')); process.exit(Number(e.FAKE_SNAP_RC || 0)); }
console.log(e.FAKE_APPLY_RC ? 'db:migrate NOT CHECKED (apply_failed):\\n  - migration 0004_boom failed and was rolled back: syntax error' : 'db:migrate APPLIED 1: 0004_x');
process.exit(Number(e.FAKE_APPLY_RC || 0));
`;
const PENDING = 'db:migrate plan PENDING: current=3 latest=4 pending=1 (0004_x)';

const dirs = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

// A db-migrate.js from before the console step: no `--console` anywhere, so `--console --plan` would run as the schema plan.
const OLD_STUB = STUB.split('\n').filter((l) => !/^if \(mode === 'c(plan|apply)'\)/.test(l))
  .map((l) => (l.startsWith('const mode =') ? "const mode = a[0] === '--plan' ? 'plan' : a[0] === '--snapshot' ? 'snapshot' : 'apply';" : l)).join('\n');

function run({ stubText = STUB, env = {}, withUrl = true, urlFile = false, stub = true, override, overrideMode = 0o600, overrideLink = false } = {}) {
  const dir = makeTempDir('gt-migrate-');
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'website'), { recursive: true });
  if (stub) fs.writeFileSync(path.join(dir, 'scripts/db-migrate.js'), stubText);
  if (urlFile) fs.writeFileSync(path.join(dir, 'website/.env.local'), `OTHER=1\nDATABASE_URL="${SECRET}"\n`);
  const overrideFile = path.join(dir, 'migrate-override');
  if (override !== undefined) {
    if (overrideLink) {
      fs.writeFileSync(path.join(dir, 'real-override'), override);
      fs.symlinkSync(path.join(dir, 'real-override'), overrideFile);
    } else {
      fs.writeFileSync(overrideFile, override, { mode: overrideMode });
      fs.chmodSync(overrideFile, overrideMode);
    }
  }
  const r = spawnSync('bash', ['-c', `set -euo pipefail\nstep() { echo "[deploy] step: $1"; }\n${migrateBlock()}\necho RESTART_REACHED`], {
    cwd: dir, encoding: 'utf8',
    env: { PATH: process.env.PATH, GATETEST_UNIT_ENV_FILE: path.join(dir, 'none.env'), GATETEST_PRE_MIGRATE_DIR: path.join(dir, 'pre'), GATETEST_MIGRATE_OVERRIDE: overrideFile, ...(withUrl && !urlFile ? { DATABASE_URL: SECRET } : {}), ...env },
  });
  const calls = fs.existsSync(path.join(dir, 'calls.log')) ? fs.readFileSync(path.join(dir, 'calls.log'), 'utf8').trim().split('\n').map((l) => l.split(' ')[0]) : [];
  return { status: r.status, out: r.stdout, err: r.stderr, all: r.stdout + r.stderr, calls, restart: r.stdout.includes('RESTART_REACHED'), dir, overrideExists: fs.existsSync(overrideFile) };
}

describe('deploy migrate step', () => {
  it('current: one plan, no dump, no apply, the restart is reached', () => {
    const r = run();
    assert.equal(r.status, 0, r.all);
    assert.deepEqual(r.calls, ['plan', 'cplan']);
    assert.match(r.out, /\[deploy\] migrate: current at 3/);
    assert.ok(r.restart);
  });

  it('pending: snapshot, then apply, then the restart, in that order', () => {
    const r = run({ env: { FAKE_PLAN: PENDING } });
    assert.equal(r.status, 0, r.all);
    assert.deepEqual(r.calls, ['plan', 'cplan', 'snapshot', 'apply']);
    assert.match(fs.readFileSync(path.join(r.dir, 'calls.log'), 'utf8'), /snapshot .*argv=--snapshot .*\/pre --from 3 --to 4/);
    assert.match(r.out, /applied, schema now at 4/);
    assert.ok(r.restart);
  });

  it('snapshot fails: exit 20, apply never ran, no restart (control: the pending case above)', () => {
    const r = run({ env: { FAKE_PLAN: PENDING, FAKE_SNAP_RC: '4' } });
    assert.equal(r.status, 20);
    assert.deepEqual(r.calls, ['plan', 'cplan', 'snapshot']);
    assert.ok(!r.restart);
    assert.match(r.err, /snapshot failed/);
  });

  it('apply fails: exit 21, the failing migration is named, no restart', () => {
    const r = run({ env: { FAKE_PLAN: PENDING, FAKE_APPLY_RC: '1' } });
    assert.equal(r.status, 21);
    assert.deepEqual(r.calls, ['plan', 'cplan', 'snapshot', 'apply']);
    assert.ok(!r.restart);
    assert.match(r.out, /migration 0004_boom failed/);
    assert.match(r.err, /old build keeps serving/);
  });

  it('no DATABASE_URL anywhere: exit 19 NOT CHECKED, nothing ran, no restart (control: the URL present)', () => {
    const r = run({ withUrl: false });
    assert.equal(r.status, 19);
    assert.deepEqual(r.calls, []);
    assert.ok(!r.restart);
    assert.match(r.err, /migrate NOT CHECKED - no DATABASE_URL/);
  });

  it('an unreadable ledger (plan exit non-zero) is exit 19, not a skip', () => {
    const r = run({ env: { FAKE_PLAN: 'db:migrate plan NOT CHECKED (ledger_unreadable):', FAKE_PLAN_RC: '1' } });
    assert.equal(r.status, 19);
    assert.deepEqual(r.calls, ['plan']);
    assert.ok(!r.restart);
  });

  it('a plan line with no numbers is not read as "nothing pending"', () => {
    const r = run({ env: { FAKE_PLAN: 'something else entirely' } });
    assert.equal(r.status, 19);
    assert.ok(!r.restart);
  });

  it('the URL comes from website/.env.local when the environment has none, and reaches node by environment only', () => {
    const r = run({ urlFile: true, env: { FAKE_PLAN: PENDING } });
    assert.equal(r.status, 0, r.all);
    const log = fs.readFileSync(path.join(r.dir, 'calls.log'), 'utf8');
    assert.match(log, /url_in_env=yes/);
    assert.doesNotMatch(log, /TOPSECRET|postgres/, 'never in an argument');
  });

  it('the URL is redacted from anything the tools print', () => {
    const r = run({ env: { FAKE_LEAK: '1' } });
    assert.equal(r.status, 0, r.all);
    assert.match(r.out, /connecting to \[redacted\]/);
    assert.doesNotMatch(r.all, /TOPSECRET/);
  });

  it('a commit that predates ADR-003 (no scripts/db-migrate.js) says NOT CHECKED and goes on', () => {
    const r = run({ stub: false });
    assert.equal(r.status, 0, r.all);
    assert.match(r.out, /migrate: NOT CHECKED - this commit has no scripts\/db-migrate\.js/);
    assert.ok(r.restart);
  });

  it('the step runs after the build and before the swap, and the three exits are documented in the header', () => {
    const order = ['step build\n', 'step migrate\n', 'step swap\n', 'step restart\n'].map((s) => SCRIPT.indexOf(s));
    assert.deepEqual([...order].sort((x, y) => x - y), order);
    assert.ok(order.every((i) => i > 0));
    for (const n of [19, 20, 21]) assert.match(SCRIPT, new RegExp(`^#   ${n}  `, 'm'));
  });
});

describe('deploy migrate step: the admin console migrations (ADR-015 section 8.4)', () => {
  const CPENDING = 'db:migrate console plan PENDING: current=0033_self_scan_runs.sql latest=0035_x.sql pending=2 (0034_control_jobs.sql, 0035_x.sql)';

  it('a rollback to a commit whose db-migrate.js predates --console: the schema step still runs, the console is NOT CHECKED, the deploy proceeds', () => {
    assert.ok(!OLD_STUB.includes('--console'), 'the old stub really has no --console');
    const r = run({ stubText: OLD_STUB, env: { FAKE_PLAN: PENDING } });
    assert.equal(r.status, 0, r.all);
    assert.deepEqual(r.calls, ['plan', 'snapshot', 'apply'], 'no console plan, and the schema plan ran once (not as a console plan)');
    assert.match(r.out, /migrate\(console\): NOT CHECKED - this commit's db-migrate\.js predates --console/);
    assert.match(r.out, /applied, schema now at 4/);
    assert.ok(r.restart);
    const cur = run({ stubText: OLD_STUB });
    assert.equal(cur.status, 0, cur.all);
    assert.deepEqual(cur.calls, ['plan']);
    assert.ok(cur.restart);
  });

  it('both current: the console plan runs, nothing is snapshotted or applied, the restart is reached', () => {
    const r = run();
    assert.equal(r.status, 0, r.all);
    assert.deepEqual(r.calls, ['plan', 'cplan']);
    assert.match(r.out, /migrate\(console\): current at 0034_control_jobs\.sql/);
    assert.ok(r.restart);
  });

  it('only the console has files pending: ONE snapshot (schema versions, equal), the console apply, no schema apply', () => {
    const r = run({ env: { FAKE_CPLAN: CPENDING } });
    assert.equal(r.status, 0, r.all);
    assert.deepEqual(r.calls, ['plan', 'cplan', 'snapshot', 'capply']);
    assert.match(fs.readFileSync(path.join(r.dir, 'calls.log'), 'utf8'), /snapshot .*--from 3 --to 3/);
    assert.match(r.out, /migrate\(console\): 2 pending \(first 0034_control_jobs\.sql; latest 0035_x\.sql\)/);
    assert.match(r.out, /migrate\(console\): applied, console now at 0035_x\.sql/);
    assert.ok(r.restart);
  });

  it('both have files pending: one snapshot, the schema apply first, then the console apply', () => {
    const r = run({ env: { FAKE_PLAN: PENDING, FAKE_CPLAN: CPENDING } });
    assert.equal(r.status, 0, r.all);
    assert.deepEqual(r.calls, ['plan', 'cplan', 'snapshot', 'apply', 'capply']);
    assert.ok(r.restart);
  });

  it('a console plan that cannot compare (unreadable ledger, or an applied file changed) is exit 19: nothing applied, no restart', () => {
    for (const out of ['db:migrate console plan NOT CHECKED (ledger_unreadable):\n  - the console ledger could not be read: refused',
      'db:migrate console plan NOT CHECKED (checksum_changed):\n  - 0003_control_roles.sql changed after it was applied: add a new migration instead']) {
      const r = run({ env: { FAKE_PLAN: PENDING, FAKE_CPLAN: out, FAKE_CPLAN_RC: '1' } });
      assert.equal(r.status, 19, r.all);
      assert.deepEqual(r.calls, ['plan', 'cplan'], 'no snapshot and no apply of either runner');
      assert.ok(!r.restart);
      assert.match(r.err, /console plan could not compare/);
    }
  });

  it('a console plan with no current/latest/pending line is exit 19, not "nothing pending"', () => {
    const r = run({ env: { FAKE_CPLAN: 'something else entirely' } });
    assert.equal(r.status, 19);
    assert.ok(!r.restart);
    assert.match(r.err, /console plan printed no current\/latest\/pending/);
  });

  it('a failed console apply is exit 21 like a failed schema apply: the file is named, no restart; the schema applied first stays', () => {
    const r = run({ env: { FAKE_PLAN: PENDING, FAKE_CPLAN: CPENDING, FAKE_CAPPLY_RC: '1' } });
    assert.equal(r.status, 21);
    assert.deepEqual(r.calls, ['plan', 'cplan', 'snapshot', 'apply', 'capply']);
    assert.ok(!r.restart);
    assert.match(r.out, /migration 0035_boom\.sql failed/);
    assert.match(r.err, /migrate\(console\) apply failed .* old build keeps serving and scanning/);
  });

  it('a failed snapshot with only the console pending is exit 20 and the console apply never runs (control: the same without the fault restarts)', () => {
    const bad = run({ env: { FAKE_CPLAN: CPENDING, FAKE_SNAP_RC: '4' } });
    assert.equal(bad.status, 20);
    assert.deepEqual(bad.calls, ['plan', 'cplan', 'snapshot']);
    assert.ok(!bad.restart);
    assert.ok(run({ env: { FAKE_CPLAN: CPENDING } }).restart);
  });

  it('skip-snapshot covers the console too; skip-migrate skips both plans', () => {
    const a = run({ env: { FAKE_CPLAN: CPENDING, FAKE_SNAP_RC: '4' }, override: 'skip-snapshot\nreason here\n' });
    assert.equal(a.status, 0, a.all);
    assert.deepEqual(a.calls, ['plan', 'cplan', 'capply']);
    const b = run({ withUrl: false, override: 'skip-migrate\nreason here\n' });
    assert.deepEqual(b.calls, []);
  });
});

describe('deploy migrate step: the operator override', () => {
  it('CONTROL: without a file the snapshot-failure case still exits 20', () => {
    const r = run({ env: { FAKE_PLAN: PENDING, FAKE_SNAP_RC: '4' } });
    assert.equal(r.status, 20);
  });

  it('skip-snapshot: applies without a snapshot, audit line printed, file deleted, restart reached', () => {
    const r = run({ env: { FAKE_PLAN: PENDING, FAKE_SNAP_RC: '4' }, override: 'skip-snapshot\nneon pg_dump too old, PITR taken by hand #42\n' });
    assert.equal(r.status, 0, r.all);
    assert.deepEqual(r.calls, ['plan', 'cplan', 'apply'], 'no snapshot call');
    assert.match(r.out, /^\[deploy\] migrate: OVERRIDE skip-snapshot by operator file: neon pg_dump too old, PITR taken by hand #42$/m);
    assert.match(r.out, /snapshot SKIPPED by override/);
    assert.equal(r.overrideExists, false, 'one-shot: deleted');
    assert.ok(r.restart);
  });

  it('skip-migrate: the whole step is skipped (not even a plan), the old schema stays, file deleted', () => {
    const r = run({ withUrl: false, override: 'skip-migrate\nholding the schema while the DB is moved\n' });
    assert.equal(r.status, 0, r.all);
    assert.deepEqual(r.calls, []);
    assert.match(r.out, /OVERRIDE skip-migrate by operator file: holding the schema while the DB is moved/);
    assert.match(r.out, /old schema stays/);
    assert.equal(r.overrideExists, false);
    assert.ok(r.restart);
  });

  it('a reason on the first line after the mode counts', () => {
    const r = run({ override: 'skip-migrate same line reason\n' });
    assert.match(r.out, /OVERRIDE skip-migrate by operator file: same line reason/);
  });

  it('no reason: refused, the step runs as normal, the file is left in place', () => {
    for (const body of ['skip-snapshot\n', 'skip-migrate\n   \n']) {
      const r = run({ env: { FAKE_PLAN: PENDING, FAKE_SNAP_RC: '4' }, override: body });
      assert.equal(r.status, 20, `${JSON.stringify(body)}: ${r.all}`);
      assert.match(r.err, /needs a free-text reason/);
      assert.doesNotMatch(r.out, /OVERRIDE skip/);
      assert.equal(r.overrideExists, true);
    }
  });

  it('unknown first word: ignored with the reason, step runs as normal', () => {
    const r = run({ env: { FAKE_PLAN: PENDING, FAKE_SNAP_RC: '4' }, override: 'skip-everything\nbecause\n' });
    assert.equal(r.status, 20);
    assert.match(r.err, /first word must be skip-snapshot or skip-migrate/);
  });

  it('a world-writable file is ignored and says why; CONTROL: the same body at 0600 is honoured', () => {
    const body = 'skip-snapshot\nreason here\n';
    const bad = run({ env: { FAKE_PLAN: PENDING, FAKE_SNAP_RC: '4' }, override: body, overrideMode: 0o666 });
    assert.equal(bad.status, 20);
    assert.match(bad.err, /world-writable/);
    assert.equal(bad.overrideExists, true);
    const good = run({ env: { FAKE_PLAN: PENDING, FAKE_SNAP_RC: '4' }, override: body });
    assert.equal(good.status, 0, good.all);
  });

  it('a symlink is ignored', () => {
    const r = run({ env: { FAKE_PLAN: PENDING, FAKE_SNAP_RC: '4' }, override: 'skip-snapshot\nreason\n', overrideLink: true });
    assert.equal(r.status, 20);
    assert.match(r.err, /not a regular file/);
  });

  it('the reason is charset-limited so nothing odd reaches the audit line', () => {
    const r = run({ override: 'skip-migrate\nok <b>$(id)</b> `x`\n' });
    assert.match(r.out, /OVERRIDE skip-migrate by operator file: ok \?b\?\?\(id\)\?\/b\?/);
    assert.doesNotMatch(r.out, /[<>`]/);
  });

  it('skip-snapshot does not hide a missing DATABASE_URL (exit 19 still)', () => {
    assert.equal(run({ withUrl: false, override: 'skip-snapshot\nreason\n' }).status, 19);
  });
});

describe('pull-deploy.sh records the override in the status JSON', () => {
  const PULL = fs.readFileSync(path.join(__dirname, '..', 'scripts/deploy/pull-deploy.sh'), 'utf8');
  const fn = PULL.slice(PULL.indexOf('override_or_empty() {'), PULL.indexOf('# What made the build on disk:'));
  const emit = (v) => spawnSync('bash', ['-c', `${fn}\noverride_or_empty "$1"`, 'x', v], { encoding: 'utf8' }).stdout;

  it('writes "<mode>: <reason>" and keeps the field in the one printf', () => {
    assert.equal(emit('skip-snapshot: neon PITR taken #42'), 'skip-snapshot: neon PITR taken #42');
    assert.match(PULL, /"migrateOverride":"%s"/);
    assert.match(PULL, /head -n1 "\$OVERRIDE_RECORD"/);
    assert.doesNotMatch(PULL, /grep -a '\^\\\[deploy\\\] migrate: OVERRIDE '/, 'the log is no longer the channel');
  });
  it('CONTROL: another mode, an unsafe character or an empty value gives ""', () => {
    for (const v of ['skip-everything: x', 'skip-migrate: a"b', 'skip-migrate: $(id)', '']) assert.equal(emit(v), '', v);
  });
});

describe('pull-deploy.sh: override truncation and the unspoofable channel (GT-F.154)', () => {
  const PULL = fs.readFileSync(path.join(__dirname, '..', 'scripts/deploy/pull-deploy.sh'), 'utf8');
  const fn = PULL.slice(PULL.indexOf('override_or_empty() {'), PULL.indexOf('# What made the build on disk:'));
  const emit = (v) => spawnSync('bash', ['-c', `${fn}\noverride_or_empty "$1"`, 'x', v], { encoding: 'utf8' }).stdout;

  it('a 300-character override is cut to exactly 230, with no trailing newline', () => {
    const out = emit(`skip-migrate: ${'a'.repeat(286)}`);
    assert.equal(out.length, 230);
    assert.equal(out, `skip-migrate: ${'a'.repeat(216)}`);
    assert.ok(!out.endsWith('\n'));
  });
  it('CONTROL: exactly 230 and shorter values pass whole', () => {
    const v = `skip-migrate: ${'b'.repeat(216)}`;
    assert.equal(emit(v), v);
    assert.equal(emit('skip-migrate: x'), 'skip-migrate: x');
  });
  it('the charset check runs on the whole value before the cut', () => {
    assert.equal(emit(`skip-migrate: ${'c'.repeat(216)}"`), '');
  });

  const read = PULL.slice(PULL.indexOf('# The operator override this attempt consumed'), PULL.indexOf('if [ "$DEPLOY_RC" -eq 0 ]; then\n  RESULT="deployed"'));
  const consumed = ({ log, record }) => {
    const dir = makeTempDir('gt-ovrec-');
    dirs.push(dir);
    const logFile = path.join(dir, 'deploy.log');
    const rec = path.join(dir, 'status.override');
    fs.writeFileSync(logFile, log);
    if (record !== undefined) fs.writeFileSync(rec, record);
    return spawnSync('bash', ['-c', `MIGRATE_OVERRIDE=""\nDEPLOY_LOG="${logFile}"\nOVERRIDE_RECORD="${rec}"\n${read}\nprintf '%s' "$MIGRATE_OVERRIDE"`], { encoding: 'utf8' }).stdout;
  };
  const SPOOF = '[deploy] migrate: OVERRIDE skip-migrate by operator file: forged by a build log\n';

  it('a marker-shaped line in the deploy log (build output) does NOT set migrateOverride', () => {
    assert.ok(read.length > 50, 'the read block was found');
    assert.equal(consumed({ log: `> next build\n${SPOOF}` }), '');
    assert.equal(consumed({ log: SPOOF, record: 'skip-snapshot: real one\n' }), 'skip-snapshot: real one');
  });
  it('CONTROL: the record file deploy-on-box.sh writes is what sets it', () => {
    assert.equal(consumed({ log: '', record: 'skip-migrate: holding the schema #7\n' }), 'skip-migrate: holding the schema #7');
  });
  it('deploy-on-box.sh writes that record when it consumes the override, and not when it ignores it', () => {
    const w = (override, mode) => {
      const rec = path.join(makeTempDir('gt-ovw-'), 'rec');
      dirs.push(path.dirname(rec));
      run({ override, overrideMode: mode, env: { GATETEST_OVERRIDE_RECORD: rec } });
      return fs.existsSync(rec) ? fs.readFileSync(rec, 'utf8') : null;
    };
    assert.equal(w('skip-migrate\nholding the schema\n', 0o600), 'skip-migrate: holding the schema\n');
    assert.equal(w('skip-migrate\n', 0o600), null, 'CONTROL: an empty reason is ignored and records nothing');
    assert.equal(w('skip-migrate\nx\n', 0o666), null, 'CONTROL: a world-writable file records nothing');
  });
  it('the Neon point-in-time snapshot gets an UNVERIFIED line; a real dump line does not', () => {
    const snap = (line) => run({ env: { FAKE_PLAN: PENDING, FAKE_SNAP_LINE: line } });
    assert.match(snap('[deploy] migrate: snapshot = Neon point-in-time restore point 2026-11-06 LSN 0/1 (pg_dump 16 < server 17)').out, /migrate: UNVERIFIED - the snapshot is only a Neon point-in-time record/);
    assert.doesNotMatch(snap('db:migrate snapshot OK: /x.dump (3 entries, verified with pg_restore --list)').out, /UNVERIFIED/);
  });
});
