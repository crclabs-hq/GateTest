'use strict';

// GT-F.130 — Isolated Fix-Proof Verification Gate Control-Pair Tests
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { proveFix, formatFixProofMarkdown, gateFixProposal } = require('../src/core/fix-proof');
const { PROOF_STATUS, CHECK_STATUS } = require('../src/core/fix-proof-gate');

const makeApp = (cookie, httpOnly, comment = '') => [
  "'use strict';",
  comment,
  'function setSessionCookie(res, token) {',
  `  res.cookie('${cookie}', token, { httpOnly: ${httpOnly}, secure: true });`,
  '}',
  'module.exports = { setSessionCookie };',
  '',
].filter(Boolean).join('\n');

const BUGGY_APP = makeApp('sid', false);
const FIXED_APP = makeApp('sid', true);
const STILL_BUGGY_APP = makeApp('sid', false, '// cosmetic edit only');
const BREAKS_TESTS_APP = makeApp('wrong_cookie', true);

const APP_TEST = [
  "'use strict';",
  "const { test } = require('node:test');",
  "const assert = require('node:assert/strict');",
  "const { setSessionCookie } = require('./app');",
  "test('setSessionCookie sets sid cookie securely', () => {",
  '  let captured = null;',
  '  setSessionCookie({ cookie(name, val, opts) { captured = { name, val, opts }; } }, "tok-123");',
  "  assert.equal(captured.name, 'sid');",
  "  assert.equal(captured.val, 'tok-123');",
  '  assert.equal(captured.opts.secure, true);',
  '});',
  '',
].join('\n');

function createFixtureRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f130-repo-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'app.js'), BUGGY_APP, 'utf8');
  fs.writeFileSync(path.join(dir, 'app.test.js'), APP_TEST, 'utf8');
  return dir;
}

describe('GT-F.130 fix-proof verification gate — real end-to-end control pairs', () => {
  test('positive control: genuine fix clears real cookieSecurity rule and passes real test suite without mutating projectRoot', async (t) => {
    const repoDir = createFixtureRepo(t);
    const proof = await proveFix({
      projectRoot: repoDir,
      patches: [{ file: 'app.js', content: FIXED_APP }],
      moduleId: 'cookieSecurity',
      ruleId: 'cookie-sec:js-httponly-false',
      targetFile: 'app.js',
      testCommand: `${process.execPath} --test app.test.js`,
      timeoutMs: 30_000,
    });
    assert.equal(proof.proven, true);
    assert.equal(proof.status, PROOF_STATUS.PROVEN);
    assert.equal(proof.withhold, false);
    assert.equal(proof.reason, null);
    assert.equal(proof.ruleCheck.status, CHECK_STATUS.PASSED);
    assert.equal(proof.ruleCheck.originalFindingGone, true);
    assert.deepEqual(proof.ruleCheck.newBlockingFindings, []);
    assert.equal(proof.testCheck.status, CHECK_STATUS.PASSED);
    assert.equal(proof.testCheck.exitCode, 0);
    assert.equal(proof.testCheck.counts?.passed, 1);
    assert.equal(proof.testCheck.counts?.failed, 0);
    assert.equal(fs.readFileSync(path.join(repoDir, 'app.js'), 'utf8'), BUGGY_APP);

    const gate = gateFixProposal({ prBody: 'Set httpOnly on session cookie.' }, proof);
    assert.equal(gate.allowed, true);
    assert.match(gate.prBody, /Set httpOnly on session cookie\./);
    assert.match(gate.prBody, /Fix Verification Proof — PROVEN/);
    assert.match(gate.prBody, /Rule re-run:\*\* `PASSED`/);
    assert.match(gate.prBody, /Test suite re-run:\*\* `PASSED`/);
  });

  test('negative control 1: planted wrong fix where real rule still fires is withheld as not_proven', async (t) => {
    const repoDir = createFixtureRepo(t);
    const proof = await proveFix({
      projectRoot: repoDir,
      patches: [{ file: 'app.js', content: STILL_BUGGY_APP }],
      moduleId: 'cookieSecurity',
      ruleId: 'cookie-sec:js-httponly-false',
      targetFile: 'app.js',
      testCommand: [process.execPath, '--test', 'app.test.js'],
      timeoutMs: 30_000,
    });
    assert.equal(proof.proven, false);
    assert.equal(proof.status, PROOF_STATUS.NOT_PROVEN);
    assert.equal(proof.withhold, true);
    assert.equal(proof.ruleCheck.status, CHECK_STATUS.FAILED);
    assert.equal(proof.ruleCheck.originalFindingGone, false);
    assert.ok(proof.ruleCheck.remainingMatches.length > 0);
    assert.match(proof.reason, /still fires/i);

    const gate = gateFixProposal({ prBody: 'Attempted cookie fix' }, proof);
    assert.equal(gate.allowed, false);
    assert.equal(gate.withheld, true);
    assert.equal(gate.status, 'not_proven');
    assert.match(proof.evidenceMarkdown, /NOT PROVEN \(withheld\)/);
  });

  test('negative control 2: planted wrong fix that clears rule but breaks repo tests is withheld', async (t) => {
    const repoDir = createFixtureRepo(t);
    const proof = await proveFix({
      projectRoot: repoDir,
      patches: [{ file: 'app.js', content: BREAKS_TESTS_APP }],
      moduleId: 'cookieSecurity',
      ruleId: 'cookie-sec:js-httponly-false',
      targetFile: 'app.js',
      testCommand: [process.execPath, '--test', 'app.test.js'],
      timeoutMs: 30_000,
    });
    assert.equal(proof.ruleCheck.status, CHECK_STATUS.PASSED);
    assert.equal(proof.testCheck.status, CHECK_STATUS.FAILED);
    assert.notEqual(proof.testCheck.exitCode, 0);
    assert.equal(proof.proven, false);
    assert.equal(proof.withhold, true);

    const gate = gateFixProposal({ prBody: 'Broken cookie fix' }, proof);
    assert.equal(gate.allowed, false);
    assert.equal(gate.withheld, true);
    assert.equal(gate.status, 'not_proven');
    assert.match(gate.reason, /Test command failed/i);
    assert.equal(fs.readFileSync(path.join(repoDir, 'app.js'), 'utf8'), BUGGY_APP);
  });

  test('negative control 3: path traversal, absolute path, and symlink escape patches are refused fail-closed', async (t) => {
    const parentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f130-escape-'));
    t.after(() => fs.rmSync(parentDir, { recursive: true, force: true }));
    const repoDir = path.join(parentDir, 'repo');
    const hostNm = path.join(repoDir, 'node_modules');
    fs.mkdirSync(hostNm, { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'app.js'), BUGGY_APP, 'utf8');
    const outsideTarget = path.join(parentDir, 'outside.js');
    const base = { projectRoot: repoDir, moduleId: 'cookieSecurity', ruleId: 'cookie-sec:js-httponly-false', targetFile: 'app.js', testCommand: [process.execPath, '-e', 'process.exit(0)'] };

    const traversal = await proveFix({ ...base, patches: [{ file: '../outside.js', content: 'x' }] });
    assert.equal(traversal.proven, false);
    assert.equal(traversal.withhold, true);
    assert.match(traversal.reason, /escapes sandbox root/i);
    assert.equal(fs.existsSync(outsideTarget), false);

    const absolute = await proveFix({ ...base, patches: [{ file: outsideTarget, content: 'x' }] });
    assert.equal(absolute.proven, false);
    assert.match(absolute.reason, /absolute paths are not allowed/i);
    assert.equal(fs.existsSync(outsideTarget), false);

    const symlinkEscape = await proveFix({ ...base, patches: [{ file: 'node_modules/escaped.js', content: 'x' }] });
    assert.equal(symlinkEscape.proven, false);
    assert.match(symlinkEscape.reason, /symbolic link escape/i);
    assert.equal(fs.existsSync(path.join(hostNm, 'escaped.js')), false);
  });

  test('negative control 4 (honesty): missing test command reports NOT_CHECKED and never falsely reports PROVEN', async (t) => {
    const repoDir = createFixtureRepo(t);
    const proof = await proveFix({
      projectRoot: repoDir,
      patches: [{ file: 'app.js', content: FIXED_APP }],
      moduleId: 'cookieSecurity',
      ruleId: 'cookie-sec:js-httponly-false',
      targetFile: 'app.js',
      testCommand: null,
    });
    assert.equal(proof.ruleCheck.status, CHECK_STATUS.PASSED);
    assert.equal(proof.testCheck.status, CHECK_STATUS.NOT_CHECKED);
    assert.equal(proof.proven, false);
    assert.equal(proof.status, PROOF_STATUS.NOT_PROVEN);
    assert.equal(proof.withhold, true);
    assert.match(proof.evidenceMarkdown, /Test suite re-run:\*\* `NOT_CHECKED`/);
    assert.equal(gateFixProposal({ prBody: 'Fix without tests' }, proof).status, 'not_proven');
  });

  test('negative control 5: test timeout, new blocking finding, deterministic markdown, and malformed proof fail closed', async (t) => {
    const repoDir = createFixtureRepo(t);
    const timedOut = await proveFix({
      projectRoot: repoDir,
      patches: [{ file: 'app.js', content: FIXED_APP }],
      moduleId: 'cookieSecurity',
      ruleId: 'cookie-sec:js-httponly-false',
      targetFile: 'app.js',
      testCommand: [process.execPath, '-e', 'setTimeout(() => {}, 5000)'],
      timeoutMs: 150,
    });
    assert.equal(timedOut.proven, false);
    assert.equal(timedOut.testCheck.timedOut, true);
    assert.match(timedOut.reason, /timed out/i);

    const introducedNewBug = await proveFix({
      projectRoot: repoDir,
      patches: [{ file: 'app.js', content: FIXED_APP }],
      moduleId: 'cookieSecurity',
      ruleId: 'cookie-sec:js-httponly-false',
      targetFile: 'app.js',
      runModuleCheck: async () => ({ findings: [{ name: 'cookie-sec:new-blocker:app.js:3', ruleId: 'cookie-sec:new-blocker', file: 'app.js', line: 3, severity: 'error', wouldBlock: true, message: 'blocker' }] }),
      runTestCommand: async () => ({ passed: true, exitCode: 0, output: '# pass 1\n# fail 0\n' }),
    });
    assert.equal(introducedNewBug.proven, false);
    assert.equal(introducedNewBug.ruleCheck.originalFindingGone, true);
    assert.equal(introducedNewBug.ruleCheck.newBlockingFindings.length, 1);

    const sample = { proven: false, reason: 'Rule re-run FAILED', ruleCheck: { status: CHECK_STATUS.FAILED, moduleId: 'secrets', ruleId: 'secrets:aws', targetFile: 'cfg.js', reason: 'still fires' }, testCheck: { status: CHECK_STATUS.NOT_CHECKED, reason: 'No test command configured' } };
    assert.equal(formatFixProofMarkdown(sample), formatFixProofMarkdown(sample));
    assert.equal(gateFixProposal({ prBody: 'body' }, null).status, 'not_proven');
  });
});
