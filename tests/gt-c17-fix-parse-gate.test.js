'use strict';

// GT-C.17 control pair: a fix must parse (and lint when a linter is available) before a PR opens.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { proveFix, gateFixProposal } = require('../src/core/fix-proof');
const { CHECK_STATUS } = require('../src/core/fix-proof-gate');
const { checkPatchSyntax } = require('../src/core/fix-guard');

const GOOD = "'use strict';\nfunction f() { return 1; }\nmodule.exports = { f };\n";
const BROKEN = "'use strict';\nfunction f( { return 1;\nmodule.exports = { f };\n";

function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-c17-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'app.js'), GOOD, 'utf8');
  return dir;
}
const passRule = async () => ({ findings: [], passed: true });
const passTest = async () => ({ status: 'PASSED', passed: true, exitCode: 0 });

function opts(dir, content, file = 'app.js', extra = {}) {
  return { projectRoot: dir, patches: [{ file, content }], moduleId: 'm', ruleId: 'r', targetFile: file, testCommand: ['x'], runModuleCheck: passRule, runTestCommand: passTest, ...extra };
}

describe('GT-C.17 fix parse + lint gate', () => {
  test('syntax-error fix is refused with reason; no PR body is produced', async (t) => {
    let ruleRan = false;
    const proof = await proveFix(opts(repo(t), BROKEN, 'app.js', { runModuleCheck: async () => { ruleRan = true; return { findings: [] }; } }));
    assert.equal(proof.proven, false);
    assert.equal(proof.parseCheck.status, CHECK_STATUS.FAILED);
    assert.match(proof.reason, /Syntax check failed/);
    assert.equal(ruleRan, false);
    const gated = gateFixProposal({ prBody: 'x' }, proof);
    assert.equal(gated.allowed, false);
    assert.equal(gated.prBody, undefined);
  });

  test('control: valid fix passes parse, lint not_checked is recorded on the PR body', async (t) => {
    const proof = await proveFix(opts(repo(t), GOOD));
    assert.equal(proof.proven, true);
    assert.equal(proof.parseCheck.status, CHECK_STATUS.PASSED);
    assert.equal(proof.lintCheck.status, CHECK_STATUS.NOT_CHECKED);
    const gated = gateFixProposal({ prBody: 'x' }, proof);
    assert.equal(gated.allowed, true);
    assert.match(gated.prBody, /\*\*Syntax check:\*\* `PASSED`/);
    assert.match(gated.prBody, /\*\*Lint:\*\* `NOT_CHECKED`/);
  });

  test('lint failure withholds; lint pass allows', async (t) => {
    const dir = repo(t);
    const bad = await proveFix(opts(dir, GOOD, 'app.js', { runLint: async () => ({ status: 'FAILED', reason: 'no-undef' }) }));
    assert.equal(bad.proven, false);
    assert.match(bad.reason, /no-undef/);
    const ok = await proveFix(opts(dir, GOOD, 'app.js', { runLint: async () => ({ status: 'PASSED' }) }));
    assert.equal(ok.proven, true);
    assert.equal(ok.lintCheck.status, CHECK_STATUS.PASSED);
  });

  test('JSON parse and unsupported languages', () => {
    assert.equal(checkPatchSyntax([{ file: 'a.json', content: '{"a":1}' }]).status, 'PASSED');
    assert.equal(checkPatchSyntax([{ file: 'a.json', content: '{"a":' }]).status, 'FAILED');
    assert.equal(checkPatchSyntax([{ file: 'a.py', content: 'x = (' }]).status, 'NOT_CHECKED');
    let hasTs = true;
    try { require.resolve('typescript'); } catch { hasTs = false; }
    // Without the TypeScript parser the honest answer is NOT_CHECKED, never PASSED.
    assert.equal(checkPatchSyntax([{ file: 'a.ts', content: 'const a: number = ;' }]).status, hasTs ? 'FAILED' : 'NOT_CHECKED');
    assert.equal(checkPatchSyntax([{ file: 'a.ts', content: 'const a: number = 1;' }]).status, hasTs ? 'PASSED' : 'NOT_CHECKED');
  });
});
