'use strict';

// GT-C.32 — fix proven in an isolated microVM job before the PR opens.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { proveFixInMicroVm, gateFixProposal } = require('../src/core/fix-proof');
const { computePayloadDigest } = require('../src/core/microvm-job-contract');

const BUGGY = "'use strict';\nfunction f(res, t) {\n  res.cookie('sid', t, { httpOnly: false, secure: true });\n}\nmodule.exports = { f };\n";
const FIXED = BUGGY.replace('httpOnly: false', 'httpOnly: true');
const SHA = 'a'.repeat(64);

function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-c32-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'app.js'), BUGGY, 'utf8');
  return dir;
}

function vmResult(payload, over = {}) {
  const resultPayload = JSON.stringify(payload);
  return { backendUsed: 'firecracker-microvm', exitCode: 0, killedByOom: false, timedOut: false, runId: 'vmrun-0042', outputDigestSha256: computePayloadDigest(resultPayload), resultPayload, ...over };
}

function microvm(payload, seen) {
  return {
    scanId: 'scan-c32', tenantId: 'tenant-c32',
    prepareSnapshot: async () => ({ snapshotSha256: SHA, snapshotUri: 'cas://snap/c32' }),
    dispatch: async (spec, extra) => { if (seen) seen.push({ spec, extra }); return vmResult(payload); },
  };
}

const base = (dir, mv) => ({
  projectRoot: dir, patches: [{ file: 'app.js', content: FIXED }], moduleId: 'cookieSecurity',
  ruleId: 'cookie-sec:js-httponly-false', targetFile: 'app.js', testCommand: 'npm test', microvm: mv,
  runModuleCheck: async () => ({ findings: [] }),
});

describe('GT-C.32 microVM fix proof', () => {
  test('passing VM run renders command, counts and run id; spec is zero-egress, no secrets', async (t) => {
    const seen = [];
    const proof = await proveFixInMicroVm(base(repo(t), microvm({ testExitCode: 0, counts: { passed: 7, failed: 0 }, output: '# pass 7\n# fail 0' }, seen)));
    assert.equal(proof.proven, true);
    const g = gateFixProposal({ prBody: 'Fix' }, proof);
    assert.equal(g.allowed, true);
    assert.match(g.prBody, /command: `npm test`/);
    assert.match(g.prBody, /pass: 7, fail: 0/);
    assert.match(g.prBody, /VM run id: `vmrun-0042`/);
    assert.equal(seen[0].spec.zeroEgress, true);
    assert.equal(seen[0].spec.zeroHostSecrets, true);
    assert.equal(seen[0].spec.allowContainerFallback, false);
    assert.deepEqual(seen[0].spec.guestEnv, {});
  });

  test('failing test in the VM blocks PR opening (fail closed)', async (t) => {
    const proof = await proveFixInMicroVm(base(repo(t), microvm({ testExitCode: 1, counts: { passed: 6, failed: 1 }, output: 'not ok' })));
    assert.equal(proof.proven, false);
    const g = gateFixProposal({ prBody: 'Fix' }, proof);
    assert.equal(g.allowed, false);
    assert.equal(g.withheld, true);
  });

  test('missing compute tier: NOT CHECKED with reason, PR body says so, never claims tests passed', async (t) => {
    const proof = await proveFixInMicroVm(base(repo(t), undefined));
    assert.equal(proof.testCheck.status, 'NOT_CHECKED');
    const g = gateFixProposal({ prBody: 'Fix' }, proof);
    assert.equal(g.allowed, true);
    assert.match(g.prBody, /TESTS NOT CHECKED/);
    assert.match(g.prBody, /No compute tier is configured or reachable/);
    assert.match(g.prBody, /no tests were run/);
    assert.doesNotMatch(g.prBody, /— PROVEN\b|VM run id|tests passed/);
  });

  test('unverifiable VM run (downgraded backend) is withheld, not opened', async (t) => {
    const mv = microvm({ testExitCode: 0 });
    mv.dispatch = async () => vmResult({ testExitCode: 0 }, { backendUsed: 'docker' });
    const proof = await proveFixInMicroVm(base(repo(t), mv));
    assert.equal(proof.testCheck.status, 'NOT_CHECKED');
    assert.equal(gateFixProposal({ prBody: 'Fix' }, proof).allowed, false);
  });

  test('a run id is required: no id means not checked, withheld', async (t) => {
    const mv = microvm({ testExitCode: 0 });
    mv.dispatch = async () => vmResult({ testExitCode: 0 }, { runId: '' });
    const proof = await proveFixInMicroVm(base(repo(t), mv));
    assert.equal(proof.proven, false);
    assert.equal(gateFixProposal({}, proof).allowed, false);
  });

  test('customer tests never execute on the host in this path', async (t) => {
    const dir = repo(t);
    const marker = path.join(dir, 'ran.txt');
    const opts = base(dir, undefined);
    opts.testCommand = [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'x')`];
    await proveFixInMicroVm(opts);
    assert.equal(fs.existsSync(marker), false);
  });
});
