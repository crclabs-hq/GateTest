// ============================================================================
// PULL-DEPLOY-STATUS TEST — website/app/lib/pull-deploy-status.js (issue #706)
// ============================================================================
// The box's deploy script (scripts/deploy/pull-deploy.sh) writes a one-line
// JSON status file after every tick; /api/platform-status reads it through
// this module. Covered:
//   - a "deployed" fixture maps before/after -> from/to
//   - a "failed" fixture carries the reason, plus consecutiveFailures /
//     firstFailedAt (#706 part 3)
//   - an older fixture without consecutiveFailures/firstFailedAt still reads
//     (those come back null, not a crash)
//   - the file absent -> { result: "unknown", reason: "status file not
//     readable" }, never a thrown error
//   - a corrupt (non-JSON) file -> the same honest "unknown"
//   - PULL_DEPLOY_STATUS_FILE env var overrides the default path
//   - (2026-10-25) built / serving / step come back as builtCommit /
//     servingCommit / failedStep; the failing step's logTail comes back ONLY
//     when the caller asks for it (the admin snapshot), never on the public
//     /api/platform-status shape
//   - (2026-10-25) buildNode / buildNpm / deployNode / deployNpm: version
//     strings or null, and nothing else from the box's environment
//   - (review of PR 7013) nodeFloor: "X.Y.Z", "unchecked" or null
// ============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const {
  DEFAULT_STATUS_FILE,
  statusFilePath,
  readLastPullDeploy,
} = require(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'pull-deploy-status.js'));

/** In-memory fake fs — same shape used by tests/tallrig-push-route.test.js. */
function makeFakeFs(files = new Map()) {
  return {
    files,
    readFileSync: (p) => {
      if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return files.get(p);
    },
  };
}

describe('pull-deploy-status', () => {
  const ORIGINAL_ENV = process.env.PULL_DEPLOY_STATUS_FILE;

  afterEach(() => {
    if (ORIGINAL_ENV === undefined) delete process.env.PULL_DEPLOY_STATUS_FILE;
    else process.env.PULL_DEPLOY_STATUS_FILE = ORIGINAL_ENV;
  });

  it('statusFilePath() defaults to the box path, overridden by env', () => {
    delete process.env.PULL_DEPLOY_STATUS_FILE;
    assert.equal(statusFilePath(), DEFAULT_STATUS_FILE);
    process.env.PULL_DEPLOY_STATUS_FILE = '/tmp/custom-status.json';
    assert.equal(statusFilePath(), '/tmp/custom-status.json');
  });

  it('a "deployed" fixture maps before/after to from/to', () => {
    const file = '/var/lib/gatetest/pull-deploy-status.json';
    const fixture = JSON.stringify({
      at: '2026-09-23T02:13:00Z',
      before: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      after: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      result: 'deployed',
      reason: '',
    });
    const _fs = makeFakeFs(new Map([[file, fixture]]));
    const out = readLastPullDeploy({ _fs, filePath: file });
    assert.deepEqual(out, {
      at: '2026-09-23T02:13:00Z',
      result: 'deployed',
      reason: '',
      from: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      to: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      consecutiveFailures: null,
      firstFailedAt: null,
      builtCommit: null,
      servingCommit: null,
      failedStep: null,
      failedAttempts: null,
      nextRetryAt: null,
      buildNode: null,
      buildNpm: null,
      deployNode: null,
      deployNpm: null,
      nodeFloor: null,
      migrateOverride: null,
    });
  });

  it('a "failed" fixture carries the reason, consecutiveFailures and firstFailedAt', () => {
    const file = '/var/lib/gatetest/pull-deploy-status.json';
    const fixture = JSON.stringify({
      at: '2026-09-23T02:28:00Z',
      before: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      after: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      result: 'failed',
      reason: 'git fetch failed: fatal: unable to access repo',
      consecutiveFailures: 3,
      firstFailedAt: '2026-09-23T02:13:00Z',
    });
    const _fs = makeFakeFs(new Map([[file, fixture]]));
    const out = readLastPullDeploy({ _fs, filePath: file });
    assert.equal(out.result, 'failed');
    assert.equal(out.reason, 'git fetch failed: fatal: unable to access repo');
    assert.equal(out.consecutiveFailures, 3);
    assert.equal(out.firstFailedAt, '2026-09-23T02:13:00Z');
  });

  it('an older fixture without consecutiveFailures/firstFailedAt reads with those fields null', () => {
    const file = '/var/lib/gatetest/pull-deploy-status.json';
    const fixture = JSON.stringify({
      at: '2026-08-01T00:00:00Z',
      before: 'a', after: 'a', result: 'up-to-date', reason: '',
    });
    const _fs = makeFakeFs(new Map([[file, fixture]]));
    const out = readLastPullDeploy({ _fs, filePath: file });
    assert.equal(out.result, 'up-to-date');
    assert.equal(out.consecutiveFailures, null);
    assert.equal(out.firstFailedAt, null);
  });

  it('a line carrying the "run" invocation id (2026-09-30) reads with the same API shape, run not exposed', () => {
    const file = '/var/lib/gatetest/pull-deploy-status.json';
    const fixture = JSON.stringify({
      at: '2026-09-30T05:00:00Z',
      before: 'a', after: 'b', result: 'failed',
      reason: 'origin/main is not a fast-forward of the deployed commit aaaaaaaaaaaa: ...',
      consecutiveFailures: 2, firstFailedAt: '2026-09-27T05:00:00Z',
      run: '0123456789abcdef0123456789abcdef',
    });
    const _fs = makeFakeFs(new Map([[file, fixture]]));
    const out = readLastPullDeploy({ _fs, filePath: file });
    assert.deepEqual(Object.keys(out).sort(), ['at', 'buildNode', 'buildNpm', 'builtCommit', 'consecutiveFailures', 'deployNode', 'deployNpm', 'failedAttempts', 'failedStep', 'firstFailedAt', 'from', 'migrateOverride', 'nextRetryAt', 'nodeFloor', 'reason', 'result', 'servingCommit', 'to']);
    assert.equal(out.result, 'failed');
    assert.match(out.reason, /not a fast-forward/);
    assert.equal(out.consecutiveFailures, 2);
  });

  it('an appended (multi-line) status file — as an OnFailure append leaves it — reads the LAST line only', () => {
    const file = '/var/lib/gatetest/pull-deploy-status.json';
    const oldLine = JSON.stringify({
      at: '2020-01-01T00:00:00Z', before: 'x', after: 'x', result: 'up-to-date', reason: '',
      consecutiveFailures: 0, firstFailedAt: '',
    });
    const appendedFailure = JSON.stringify({
      at: '2026-09-23T02:00:00Z', before: '', after: '', result: 'failed', reason: 'killed',
      consecutiveFailures: 2, firstFailedAt: '2026-09-23T02:00:00Z',
    });
    const _fs = makeFakeFs(new Map([[file, `${oldLine}\n${appendedFailure}\n`]]));
    const out = readLastPullDeploy({ _fs, filePath: file });
    // Must reflect the LAST line's state (the appended failure), not the
    // FIRST line's "up-to-date" that parsing the whole file or a `head -n1`
    // read would have produced.
    assert.equal(out.result, 'failed');
    assert.equal(out.reason, 'killed');
    assert.equal(out.consecutiveFailures, 2);
    assert.equal(out.firstFailedAt, '2026-09-23T02:00:00Z');
  });

  // 2026-10-25: the line pull-deploy.sh writes after deploy-on-box.sh failed
  // at its build step, with the build on disk and the serving commit still
  // the old one.
  const FAILED_AT_BUILD = JSON.stringify({
    at: '2026-10-25T06:43:26Z',
    before: '0a6a5327' + 'a'.repeat(32), after: '0a6a5327' + 'a'.repeat(32),
    result: 'failed', reason: 'deploy-on-box.sh exited 1 at step build',
    consecutiveFailures: 2, firstFailedAt: '2026-10-25T06:38:32Z', run: 'inv-2',
    built: '4f023df4' + 'b'.repeat(32), serving: '4f023df4' + 'b'.repeat(32),
    step: 'build', logTail: 'npm ERR! code ELIFECYCLE\nnpm ERR! path /opt/gatetest/website',
  });

  it('a failed-at-a-step line: builtCommit / servingCommit / failedStep on the public shape, and NO logTail', () => {
    const file = '/var/lib/gatetest/pull-deploy-status.json';
    const out = readLastPullDeploy({ _fs: makeFakeFs(new Map([[file, FAILED_AT_BUILD]])), filePath: file });
    assert.equal(out.result, 'failed');
    assert.equal(out.reason, 'deploy-on-box.sh exited 1 at step build');
    assert.equal(out.consecutiveFailures, 2);
    assert.equal(out.builtCommit, '4f023df4' + 'b'.repeat(32));
    assert.equal(out.servingCommit, '4f023df4' + 'b'.repeat(32));
    assert.equal(out.failedStep, 'build');
    assert.equal('logTail' in out, false, 'the public shape never carries the build log');
    assert.doesNotMatch(JSON.stringify(out), /ELIFECYCLE|\/opt\/gatetest/);
  });

  it('control: includeLogTail (the admin snapshot) returns the same line WITH its logTail', () => {
    const file = '/var/lib/gatetest/pull-deploy-status.json';
    const out = readLastPullDeploy({ _fs: makeFakeFs(new Map([[file, FAILED_AT_BUILD]])), filePath: file, includeLogTail: true });
    assert.equal(out.failedStep, 'build');
    assert.match(out.logTail, /npm ERR! code ELIFECYCLE/);
  });

  it('a held retry ("backoff") reads as itself, with its attempts and next retry — never as a success', () => {
    const file = '/var/lib/gatetest/pull-deploy-status.json';
    const line = JSON.stringify({
      at: '2026-10-25T07:00:00Z', before: 'a', after: 'a', result: 'backoff',
      reason: 'holding: 2 failed deploy attempt(s) at aaaaaaaaaaaa, last at step build; next retry at 2026-10-25T07:10:00Z, or as soon as origin/main moves (PULL_DEPLOY_RETRY_NOW=1 retries now)',
      consecutiveFailures: 2, firstFailedAt: '2026-10-25T06:38:32Z', step: 'build', logTail: 'npm ERR!', attempts: 2, nextRetryAt: '2026-10-25T07:10:00Z',
    });
    const out = readLastPullDeploy({ _fs: makeFakeFs(new Map([[file, line]])), filePath: file });
    assert.equal(out.result, 'backoff');
    assert.equal(out.consecutiveFailures, 2);
    assert.equal(out.failedStep, 'build');
    assert.equal(out.failedAttempts, 2);
    assert.equal(out.nextRetryAt, '2026-10-25T07:10:00Z');
    assert.equal('logTail' in out, false);
  });

  // The box builds with its own system Node (2026-10-25: a Node-22.15+
  // prebuild failed every deploy for an hour, the box's Node unmeasured).
  it('the toolchain: the build on disk names its Node and npm, a failed attempt names the Node it ran with', () => {
    const file = '/var/lib/gatetest/pull-deploy-status.json';
    const line = JSON.stringify({
      at: '2026-10-25T06:43:26Z', before: 'a', after: 'b', result: 'failed',
      reason: 'deploy-on-box.sh exited 17 at step toolchain', step: 'toolchain',
      buildNode: 'v22.11.0', buildNpm: '10.9.0', deployNode: 'v20.8.1', deployNpm: '10.1.0',
    });
    const out = readLastPullDeploy({ _fs: makeFakeFs(new Map([[file, line]])), filePath: file });
    assert.equal(out.buildNode, 'v22.11.0');
    assert.equal(out.buildNpm, '10.9.0');
    assert.equal(out.deployNode, 'v20.8.1');
    assert.equal(out.deployNpm, '10.1.0');
    assert.equal(out.failedStep, 'toolchain');
  });

  it('a toolchain field that is not a bare version string never reaches the public shape', () => {
    const file = '/var/lib/gatetest/pull-deploy-status.json';
    for (const bad of ['', 'none', 'v22', 'v22.11.0 /usr/local/bin/node', 'PATH=/opt/secret', '<script>', 22, null]) {
      const line = JSON.stringify({ at: 'x', before: 'a', after: 'a', result: 'deployed', reason: '', buildNode: bad, buildNpm: bad, deployNode: bad, deployNpm: bad });
      const out = readLastPullDeploy({ _fs: makeFakeFs(new Map([[file, line]])), filePath: file });
      for (const k of ['buildNode', 'buildNpm', 'deployNode', 'deployNpm']) assert.equal(out[k], null, `${k} = ${JSON.stringify(bad)}`);
    }
    // A line from before the toolchain fields: null, not a crash.
    const old = readLastPullDeploy({ _fs: makeFakeFs(new Map([[file, FAILED_AT_BUILD]])), filePath: file });
    assert.equal(old.buildNode, null);
    assert.equal(old.deployNode, null);
  });

  // Review of PR 7013 (E): a commit with no engines.node deploys with its
  // Node floor unchecked, and the status says so.
  it('nodeFloor: the floor the last attempt checked, "unchecked" when the commit declared none, else null', () => {
    const file = '/var/lib/gatetest/pull-deploy-status.json';
    const read = (nodeFloor) => readLastPullDeploy({
      _fs: makeFakeFs(new Map([[file, JSON.stringify({ at: 'x', before: 'a', after: 'a', result: 'deployed', reason: '', nodeFloor })]])),
      filePath: file,
    }).nodeFloor;
    assert.equal(read('20.9.0'), '20.9.0');
    assert.equal(read('unchecked'), 'unchecked');
    for (const bad of ['', 'v20.9.0', '>=20.9.0', 'none', '20.9.0 /usr/bin/node', '<script>', 20, null, undefined]) {
      assert.equal(read(bad), null, JSON.stringify(bad));
    }
  });

  it('a step that is not a plain step word is not echoed', () => {
    const file = '/var/lib/gatetest/pull-deploy-status.json';
    const line = JSON.stringify({ at: 'x', before: 'a', after: 'a', result: 'failed', reason: 'r', step: '<script>' });
    const out = readLastPullDeploy({ _fs: makeFakeFs(new Map([[file, line]])), filePath: file });
    assert.equal(out.failedStep, null);
  });

  it('the public route reads the status without asking for the tail; the admin snapshot asks for it', () => {
    const fs = require('fs');
    const route = fs.readFileSync(path.resolve(__dirname, '..', 'website', 'app', 'api', 'platform-status', 'route.ts'), 'utf8');
    assert.match(route, /pullDeployStatus\.readLastPullDeploy\(\)/);
    assert.doesNotMatch(route, /includeLogTail/);
    const ops = fs.readFileSync(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'admin-ops.js'), 'utf8');
    assert.match(ops, /readLastPullDeploy\(\{ includeLogTail: true \}\)/);
  });

  it('file absent -> honest "unknown", never throws', () => {
    const _fs = makeFakeFs(new Map());
    const out = readLastPullDeploy({ _fs, filePath: '/var/lib/gatetest/pull-deploy-status.json' });
    assert.deepEqual(out, { result: 'unknown', reason: 'status file not readable' });
  });

  it('corrupt (non-JSON) file -> the same honest "unknown"', () => {
    const file = '/var/lib/gatetest/pull-deploy-status.json';
    const _fs = makeFakeFs(new Map([[file, '{not json']]));
    const out = readLastPullDeploy({ _fs, filePath: file });
    assert.deepEqual(out, { result: 'unknown', reason: 'status file not readable' });
  });
});

describe('migrateOverride (ADR-003 stage 3a operator override)', () => {
  const read = (migrateOverride) => readLastPullDeploy({
    filePath: '/x',
    _fs: { readFileSync: () => JSON.stringify({ at: '2026-11-06T00:00:00Z', result: 'deployed', before: 'a', after: 'b', ...(migrateOverride === undefined ? {} : { migrateOverride }) }) },
  }).migrateOverride;

  it('carries "<mode>: <reason>" for the two modes', () => {
    assert.equal(read('skip-snapshot: neon pg_dump too old, PITR taken by hand #123'), 'skip-snapshot: neon pg_dump too old, PITR taken by hand #123');
    assert.equal(read('skip-migrate: hold schema'), 'skip-migrate: hold schema');
  });
  it('CONTROL: anything else (other mode, no reason, odd characters, absent) is null', () => {
    for (const v of ['skip-everything: x', 'skip-snapshot: ', 'skip-snapshot: <script>', 7, undefined]) assert.equal(read(v), null, String(v));
  });
});
