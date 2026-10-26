// =============================================================================
// pull-deploy follow-ups — reviews of PR 6994 (acf96b9b) and PR 7013 (1e9856e5)
// =============================================================================
//   N1  a held (backoff) tick does the cheap check: build marker AND public
//       /api/platform-status commit both the target -> "deployed" (verified),
//       attempt record cleared, nothing rebuilt; otherwise still held.
//   N2  the OnFailure line carries consecutiveFailures, firstFailedAt,
//       serving, built and the deploy toolchain forward.
//   E   a website/package.json with no engines.node warns and builds (status
//       nodeFloor "unchecked"); a present but malformed one still exits 17.
// Same pattern as tests/pull-deploy.test.js — the scripts run for real under
// bash against throwaway repositories with fakes on PATH — and the same
// harness (tests/helpers/pull-deploy-harness.js). A file of its own because
// scripts/run-tests.js gives each test file 60 s in all.
// =============================================================================

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  HAVE_BASH,
  SKIP_REAL_RUN,
  git,
  readStatus,
  runOnFailure,
  lastLineOf,
  makeIncidentBox,
  T0,
  tick,
  deployCalls,
  onBoxEnv,
  attemptRecord,
  runToolchainStep,
} = require('./helpers/pull-deploy-harness');

// ── E (review of PR 7013): a commit with NO engines.node still deploys ─────
// Every commit before PR 7013 has no engines field in website/package.json.
// Refusing those (exit 17) blocked a rollback to any of them — a revert of
// 7013 on main, or a deploy pinned to an older commit. A MISSING floor now
// warns and continues; a PRESENT but malformed one still exits 17.

const NO_FLOOR_LINE = '[deploy] toolchain: no engines.node in this commit — floor not checked';

test('E: toolchain step with no engines.node warns and continues; a present but malformed one (or an unreadable package.json) still exits 17', { skip: !HAVE_BASH && 'bash not available' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-toolchain-e-'));
  try {
    for (const [label, pkg] of [
      ['no engines field', JSON.stringify({ name: 'website' })],
      ['engines without node', JSON.stringify({ name: 'website', engines: {} })],
      ['engines naming only npm', JSON.stringify({ name: 'website', engines: { npm: '>=10' } })],
    ]) {
      const r = runToolchainStep(tmp, { nodeVersion: 'v22.22.2', pkg });
      assert.equal(r.status, 0, `${label}: ${r.stdout}${r.stderr}`);
      assert.ok(r.stdout.split('\n').includes(NO_FLOOR_LINE), `${label}: prints the exact warning line\n${r.stdout}`);
      assert.match(r.stdout, /^\[deploy\] toolchain: node v22\.22\.2, npm 10\.9\.4$/m, `${label}: still names the box's Node`);
      assert.doesNotMatch(r.stdout, /meets the build's floor/, label);
    }
    // Fail-closed for real config errors: present but malformed, or no readable package.json.
    for (const [label, pkg] of [
      ['engines.node null', JSON.stringify({ name: 'website', engines: { node: null } })],
      ['engines.node a caret range', JSON.stringify({ name: 'website', engines: { node: '^20' } })],
      ['engines a string', JSON.stringify({ name: 'website', engines: '>=20.9.0' })],
      ['engines an array', JSON.stringify({ name: 'website', engines: ['>=20.9.0'] })],
      ['package.json not JSON', '{ "name": "website", '],
      ['package.json an array', '[]'],
      ['no package.json', null],
    ]) {
      const r = runToolchainStep(tmp, { nodeVersion: 'v22.22.2', pkg });
      assert.equal(r.status, 17, `${label}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /declares no engines\.node of the form ">=X\.Y\.Z"/, label);
      assert.doesNotMatch(r.stdout, /no engines\.node in this commit/, label);
    }
    // A missing floor never excuses an unreadable Node.
    const garbled = runToolchainStep(tmp, { nodeVersion: 'not-a-version', pkg: JSON.stringify({ name: 'website' }) });
    assert.equal(garbled.status, 17, garbled.stdout + garbled.stderr);
    assert.match(garbled.stderr, /cannot read this box's Node version/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('E: the status file records the floor the last attempt checked — "unchecked" when the commit declared none — and carries it', { skip: SKIP_REAL_RUN }, () => {
  const b = makeIncidentBox();
  try {
    const t1 = tick(b, T0);
    assert.equal(t1.r.status, 0, t1.r.stdout + t1.r.stderr);
    const s1 = readStatus(t1.statusFile);
    assert.equal(s1.result, 'deployed');
    assert.equal(s1.nodeFloor, '20.9.0');

    // origin/main moves to a commit with no engines.node (a revert of PR 7013).
    const up = path.join(b.tmp, 'up-incident');
    git(up, 'pull', '-q', 'origin', 'main');
    fs.writeFileSync(path.join(up, 'app.txt'), 'v3\n');
    git(up, 'add', '-A');
    git(up, 'commit', '-q', '-m', 'v3');
    git(up, 'push', '-q', 'origin', 'main');
    const t2 = tick(b, T0 + 300, { STUB_NO_ENGINES: '1' });
    assert.equal(t2.r.status, 0, t2.r.stdout + t2.r.stderr);
    const s2 = readStatus(t2.statusFile);
    assert.equal(s2.result, 'deployed');
    assert.equal(s2.nodeFloor, 'unchecked');
    const { readLastPullDeploy } = require('../website/app/lib/pull-deploy-status');
    assert.equal(readLastPullDeploy({ filePath: t2.statusFile }).nodeFloor, 'unchecked');

    // Nothing to do: no attempt ran, the last attempt's floor is carried.
    const t3 = tick(b, T0 + 600);
    assert.equal(t3.r.status, 0, t3.r.stdout + t3.r.stderr);
    const s3 = readStatus(t3.statusFile);
    assert.equal(s3.result, 'up-to-date');
    assert.equal(s3.nodeFloor, 'unchecked');
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

// ── N2 (review of PR 6994): the OnFailure line carries the streak forward ───
// The safety net's line was {consecutiveFailures:null, no serving, no built}:
// a killed run made the status forget which commit production serves and
// how long deploys had been failing.

const onFailureSeed = (fields) => JSON.stringify({
  at: '2026-10-25T06:00:00Z', before: 'a'.repeat(40), after: 'b'.repeat(40), result: 'failed', reason: 'x',
  consecutiveFailures: 0, firstFailedAt: '', run: 'older-run', built: '', serving: '', ...fields,
});

test('N2: the OnFailure line extends the failure streak and carries serving, built and the deploy toolchain from the previous line', { skip: !HAVE_BASH && 'bash not available' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-onfailure-n2-'));
  try {
    const statusFile = path.join(tmp, 'status.json');
    const S = 'c'.repeat(40);
    const B = 'd'.repeat(40);
    const cases = [
      // [label, previous line fields, expected count, expected firstFailedAt ('now' = this append's own "at")]
      ['after two failures', { result: 'failed', consecutiveFailures: 2, firstFailedAt: '2026-10-25T05:00:00Z' }, 3, '2026-10-25T05:00:00Z'],
      ['after a held tick', { result: 'backoff', consecutiveFailures: 1, firstFailedAt: '2026-10-25T05:30:00Z' }, 2, '2026-10-25T05:30:00Z'],
      ['after a success', { result: 'deployed', consecutiveFailures: 0, firstFailedAt: '' }, 1, 'now'],
      ['after an older OnFailure line (count null)', { result: 'failed', consecutiveFailures: null, firstFailedAt: '2026-10-25T04:00:00Z' }, 2, '2026-10-25T04:00:00Z'],
      ['after a line with no count at all', { result: 'up-to-date', consecutiveFailures: undefined, firstFailedAt: undefined }, 1, 'now'],
    ];
    for (const [label, prev, count, first] of cases) {
      fs.writeFileSync(statusFile, onFailureSeed({ serving: S, built: B, deployNode: 'v22.22.2', deployNpm: '10.9.7', ...prev }) + '\n');
      const r = runOnFailure(tmp, statusFile, { invocationId: 'killed-run', result: 'timeout' });
      assert.equal(r.status, 0, `${label}: ${r.stdout}${r.stderr}`);
      const { lines, last } = lastLineOf(statusFile);
      assert.equal(lines.length, 2, `${label}: appended`);
      assert.equal(last.result, 'failed', label);
      assert.match(last.reason, /killed before it could record its own status/, label);
      assert.equal(last.consecutiveFailures, count, label);
      assert.equal(last.firstFailedAt, first === 'now' ? last.at : first, label);
      assert.equal(last.serving, S, `${label}: production is still on the last verified commit`);
      assert.equal(last.built, B, label);
      assert.equal(last.deployNode, 'v22.22.2', label);
      assert.equal(last.deployNpm, '10.9.7', label);
      // The readers see it too.
      const { readLastPullDeploy } = require('../website/app/lib/pull-deploy-status');
      const pub = readLastPullDeploy({ filePath: statusFile });
      assert.equal(pub.consecutiveFailures, count, label);
      assert.equal(pub.servingCommit, S, label);
      assert.equal(pub.builtCommit, B, label);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('N2: the OnFailure line carries only well-formed values — never splices the previous line\'s text into its JSON', { skip: !HAVE_BASH && 'bash not available' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-onfailure-n2-'));
  try {
    const statusFile = path.join(tmp, 'status.json');
    fs.writeFileSync(statusFile, onFailureSeed({
      result: 'failed', consecutiveFailures: 4, firstFailedAt: '2026-10-25T05:00:00Z\\","evil":"1',
      serving: 'not-a-sha\\","evil":"2', built: 'abc', deployNode: 'v22", "evil":"3', deployNpm: '10.9.7 PATH=/x',
    }) + '\n');
    const r = runOnFailure(tmp, statusFile, { invocationId: 'killed-run', result: 'signal' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const { last } = lastLineOf(statusFile); // parses: nothing was spliced in
    assert.equal('evil' in last, false);
    assert.equal(last.consecutiveFailures, 5);
    assert.equal(last.firstFailedAt, last.at, 'an unreadable first-failure time restarts at this one, never copied');
    assert.equal(last.serving, '');
    assert.equal(last.built, '');
    assert.equal(last.deployNode, '');
    assert.equal(last.deployNpm, '');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('N2: a count the safety net cannot do arithmetic on (leading zero, too long) never stops it appending', { skip: !HAVE_BASH && 'bash not available' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-onfailure-n2-'));
  try {
    const statusFile = path.join(tmp, 'status.json');
    for (const [raw, expect] of [['08', 9], ['0', 1], ['12345678901234567890', 2]]) {
      // Not valid JSON for a reader, but the raw text the grep sees.
      fs.writeFileSync(statusFile, `{"at":"x","result":"failed","reason":"x","consecutiveFailures":${raw},"firstFailedAt":"2026-10-25T05:00:00Z","run":"older"}\n`);
      const r = runOnFailure(tmp, statusFile, { invocationId: 'killed-run', result: 'timeout' });
      assert.equal(r.status, 0, `${raw}: ${r.stdout}${r.stderr}`);
      const { lines, last } = lastLineOf(statusFile);
      assert.equal(lines.length, 2, `${raw}: appended`);
      assert.equal(last.consecutiveFailures, expect, raw);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('N2: a tick after a killed run continues the streak the OnFailure line carried, and still knows what is serving', { skip: SKIP_REAL_RUN }, () => {
  const b = makeIncidentBox();
  try {
    fs.writeFileSync(b.failFlag, 'deterministic failure\n');
    const t1 = tick(b, T0, { INVOCATION_ID: 'run-1' });
    assert.equal(t1.r.status, 1, t1.r.stdout + t1.r.stderr);
    // Run 2 is killed mid-build: it never writes; systemd runs the safety net.
    const of = runOnFailure(b.tmp, t1.statusFile, { invocationId: 'run-2', result: 'timeout' });
    assert.equal(of.status, 0, of.stdout + of.stderr);
    const killed = readStatus(t1.statusFile);
    assert.equal(killed.consecutiveFailures, 2);
    assert.equal(killed.serving, b.v1);
    // Run 3 (held: one attempt recorded, its retry not yet due).
    const t3 = tick(b, T0 + 10, { INVOCATION_ID: 'run-3' });
    assert.equal(t3.r.status, 75, t3.r.stdout + t3.r.stderr);
    const s3 = readStatus(t3.statusFile);
    assert.equal(s3.result, 'backoff');
    assert.equal(s3.consecutiveFailures, 2);
    assert.equal(s3.firstFailedAt, readStatus(t1.statusFile).firstFailedAt);
    assert.equal(s3.serving, b.v1, 'the kill did not make the status forget what production serves');
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

// ── N1 (review of PR 6994): a held tick does the cheap check ────────────────
// A held tick ran nothing, so after a manual deploy or a fix the status read
// "backoff" for up to an hour while production served the target. A held
// tick now reads the build marker and, only when that is the target, asks
// the public /api/platform-status (one request). Both the target: "deployed"
// (verified), the attempt record cleared, no rebuild. Anything else: held.

/** A tick whose `curl` is FAKE_HEALTH_CURL answering `{"commit": live}` (null: an empty body). */
function heldTick(b, clock, live, extra = {}) {
  const env = onBoxEnv(b.tmp, {});
  return tick(b, clock, {
    PATH: env.PATH,
    FAKE_PLATFORM_STATUS: live === null ? '' : JSON.stringify({ product: 'gatetest', commit: live, lastPullDeploy: { result: 'backoff' } }),
    FAKE_CURL_ARGV_LOG: path.join(b.tmp, 'curl-argv'),
    ...extra,
  });
}
const curlCalls = (b) => (fs.existsSync(path.join(b.tmp, 'curl-argv')) ? fs.readFileSync(path.join(b.tmp, 'curl-argv'), 'utf8').trim().split('\n') : []);

test('N1: a held tick whose build marker AND public commit are the target records "deployed" (verified), clears the attempt record, and rebuilds nothing', { skip: SKIP_REAL_RUN }, () => {
  const b = makeIncidentBox();
  try {
    fs.writeFileSync(b.failFlag, 'deterministic failure\n');
    const t1 = tick(b, T0);
    assert.equal(t1.r.status, 1, t1.r.stdout + t1.r.stderr);
    assert.notEqual(attemptRecord(b), null);
    // An operator deploys v2 by hand: the build on disk is v2 and the site serves it.
    fs.writeFileSync(path.join(b.box, 'website', '.next', 'GATETEST_BUILT_COMMIT'), `${b.v2}\n`);
    const t2 = heldTick(b, T0 + 10, b.v2, { PULL_DEPLOY_PUBLIC_HOST: 'staging.example.invalid' });
    assert.equal(t2.r.status, 0, t2.r.stdout + t2.r.stderr);
    assert.equal(deployCalls(b).length, 1, 'no rebuild, no deploy-on-box.sh');
    const s2 = readStatus(t2.statusFile);
    assert.equal(s2.result, 'deployed');
    assert.match(s2.reason, /^verified while held: /);
    assert.equal(s2.serving, b.v2);
    assert.equal(s2.built, b.v2);
    assert.equal(s2.consecutiveFailures, 0);
    assert.equal(s2.firstFailedAt, '');
    assert.equal(s2.attempts, 0);
    assert.equal(s2.nextRetryAt, '');
    assert.equal(s2.step, '');
    assert.equal(s2.logTail, '');
    assert.equal(attemptRecord(b), null, 'the attempt record is cleared');
    assert.deepEqual(curlCalls(b).length, 1, 'one request');
    assert.match(curlCalls(b)[0], /https:\/\/staging\.example\.invalid\/api\/platform-status/, 'the same public host deploy-on-box.sh probes');
    // The next tick: up to date, nothing run.
    const t3 = tick(b, T0 + 20);
    assert.equal(t3.r.status, 0, t3.r.stdout + t3.r.stderr);
    assert.equal(readStatus(t3.statusFile).result, 'up-to-date');
    assert.equal(deployCalls(b).length, 1);
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

test('N1 controls: a held tick stays held when the public site reports another commit, cannot be read, or the build marker is not the target (then the site is not even asked)', { skip: SKIP_REAL_RUN }, () => {
  for (const [label, marker, live, asks] of [
    ['site serves the old commit', 'v2', 'v1', true],
    ['site unreadable', 'v2', null, true],
    ['build on disk is the old commit', 'v1', 'v2', false],
  ]) {
    const b = makeIncidentBox();
    try {
      fs.writeFileSync(b.failFlag, 'deterministic failure\n');
      assert.equal(tick(b, T0).r.status, 1, label);
      const before = attemptRecord(b);
      fs.writeFileSync(path.join(b.box, 'website', '.next', 'GATETEST_BUILT_COMMIT'), `${b[marker]}\n`);
      const t = heldTick(b, T0 + 10, live === null ? null : b[live]);
      assert.equal(t.r.status, 75, `${label}: ${t.r.stdout}${t.r.stderr}`);
      const s = readStatus(t.statusFile);
      assert.equal(s.result, 'backoff', label);
      assert.equal(s.consecutiveFailures, 1, label);
      assert.equal(s.serving, b.v1, label);
      assert.match(s.reason, /^holding: 1 failed deploy attempt\(s\) at /, label);
      assert.deepEqual(attemptRecord(b), before, `${label}: the attempt record is untouched`);
      assert.equal(deployCalls(b).length, 1, label);
      assert.equal(curlCalls(b).length, asks ? 1 : 0, label);
    } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
  }
});
