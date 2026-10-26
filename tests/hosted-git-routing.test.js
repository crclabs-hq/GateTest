// =============================================================================
// THE ROUTED GIT CALLERS INHERIT THE HOSTED GUARD (GT-3.11)
// =============================================================================
// tests/hosted-git-guard.test.js pins the guard (env scrub, no-index refusal).
// This file pins that the callers which used to bypass it now go through it:
// the diff-base resolver, a real module on a real repository, and root cause.
// Doctrine #3: every "did not run" has its positive control — the same planted
// repository and variable on the non-hosted path DOES fire the external diff.
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');

const { resolveDiffBase } = require('../src/core/diff-base');
const { GateTest } = require('../src/index.js');
const rootCause = require('../src/core/root-cause');
const { PLANTED, tmp, rm, withPlantedEnv, recordSpawns, leakedGitVars } = require('./helpers/hosted-git-probe');

describe('GT-3.11: resolveDiffBase hands every git call the scrubbed env on a hosted scan', () => {
  let restoreEnv;
  let rec;
  beforeEach(() => { restoreEnv = withPlantedEnv(PLANTED); rec = recordSpawns(); });
  afterEach(() => { rec.restore(); restoreEnv(); });

  it('resolveDiffBase({ hosted: true }) — every git call it makes carries the scrubbed env; non-hosted does not', () => {
    resolveDiffBase({ projectRoot: process.cwd(), hosted: true });
    const hostedCalls = rec.calls.length;
    assert.ok(hostedCalls > 0, 'the resolver spawned git at least once');
    for (const c of rec.calls) assert.deepEqual(leakedGitVars(c.options), []);
    rec.calls.length = 0;
    resolveDiffBase({ projectRoot: process.cwd() });
    assert.ok(rec.calls.length > 0);
    for (const c of rec.calls) assert.equal('env' in c.options, false);
  });
});

describe('GT-3.11: control pair, end to end — a real git child does not run GIT_EXTERNAL_DIFF on a hosted scan', () => {
  function git(cwd, args) {
    childProcess.execFileSync('git', args, {
      cwd, stdio: 'pipe',
      env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
    });
  }

  /** main = commit 1, feature = commit 2 (a source change), so a ranged patch diff exists. */
  function plantRepo(markerDir) {
    const ws = tmp('gt311-ws-');
    const hook = path.join(markerDir, 'ext-diff.sh');
    fs.writeFileSync(hook, `#!/bin/sh\necho ran > ${JSON.stringify(path.join(markerDir, 'external-diff'))}\nexit 0\n`, { mode: 0o755 });
    git(ws, ['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(ws, 'a.js'), 'module.exports = 1;\n');
    git(ws, ['add', '-A']);
    git(ws, ['commit', '-q', '-m', 'seed']);
    git(ws, ['checkout', '-q', '-b', 'feature']);
    fs.writeFileSync(path.join(ws, 'a.js'), 'module.exports = 2;\n');
    git(ws, ['commit', '-q', '-am', 'fix: change a']);
    return { ws, hook };
  }

  async function runFakeFix(ws, options) {
    const prev = process.exitCode;
    try {
      return await new GateTest(ws, { silent: true, ...options }).init().runModules(['fakeFixDetector']);
    } finally { process.exitCode = prev; }
  }

  it('CONTROL first: non-hosted, the planted external diff DOES run (so the hosted silence below means something)', async () => {
    const markers = tmp('gt311-m-');
    const { ws, hook } = plantRepo(markers);
    const restore = withPlantedEnv({ GIT_EXTERNAL_DIFF: hook });
    try {
      await runFakeFix(ws, {});
      assert.ok(fs.existsSync(path.join(markers, 'external-diff')), 'the probe is blind: GIT_EXTERNAL_DIFF did not fire on a non-hosted scan');
    } finally { restore(); rm(ws); rm(markers); }
  });

  it('hosted: the same repo, the same planted variable — the external diff never runs', async () => {
    const markers = tmp('gt311-m-');
    const { ws, hook } = plantRepo(markers);
    const restore = withPlantedEnv({ GIT_EXTERNAL_DIFF: hook });
    try {
      await runFakeFix(ws, { hosted: true });
      assert.equal(fs.existsSync(path.join(markers, 'external-diff')), false, 'GIT_EXTERNAL_DIFF reached a hosted git child');
    } finally { restore(); rm(ws); rm(markers); }
  });
});

describe('GT-3.11: root cause on a hosted scan spawns no git at all', () => {
  it('resolveSince({ hosted: true }) says "not checked" without calling git; the non-hosted answer is not that sentence (control)', () => {
    const rec = recordSpawns();
    try {
      const hosted = rootCause.resolveSince({ hits: [{ file: 'a.js', line: 1 }], projectRoot: process.cwd(), hosted: true });
      assert.match(hosted.text, /not checked/);
      assert.equal(hosted.commit, null);
      assert.equal(rec.calls.length, 0, 'a hosted root cause must not spawn git (blame is off the allow-list)');
    } finally { rec.restore(); }
    const cli = rootCause.resolveSince({ hits: [], projectRoot: process.cwd() });
    assert.doesNotMatch(cli.text, /hosted scan/, 'the CLI path keeps its own wording');
  });
});

it('website seedGitRepo: every git child gets hostedGitEnv (GT-3.11), and the control shape is caught', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'website', 'app', 'lib', 'cli-engine-runner.js'), 'utf8');
  const body = src.slice(src.indexOf('function seedGitRepo('), src.indexOf('return true;', src.indexOf('function seedGitRepo(')));
  const calls = body.match(/execSync\('git [^']*', [^)]*\)/g) || [];
  assert.equal(calls.length, 6, 'seedGitRepo runs six git commands');
  for (const c of calls) assert.match(c, /, opts\)$/, `${c} must use the scrubbed opts`);
  assert.match(body, /env: hostedGitEnv\(process\.env\)/);
  // control: the pre-GT-3.11 shape would be caught by the same check
  assert.doesNotMatch("execSync('git add -A', { cwd: workspaceRoot, stdio: 'pipe' })", /, opts\)$/);
});
