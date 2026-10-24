'use strict';

// =============================================================================
// Volatile tokens never reach a finding message (stress run 2026-10-21).
//
// `determinism-check` FAILED on express@023767fe: ESLint could not run there,
// and the lint finding read
//   "ESLint could not run (exit 2): (node:25976) ESLintIgnoreWarning: ..."
// — the child's PID, different on every run, so the same tree produced a
// different finding identity each time.
//
// Control pair: two messages differing ONLY in the PID are identical findings
// and identical fingerprints; a genuinely different error still differs.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');

const { stabilizeToolOutput } = require('../src/core/volatile-text');
const { fingerprintFindings } = require('../src/core/report-provenance');
const LintModule = require('../src/modules/lint');
const { firstToolchainErrorLine } = require('../src/core/toolchain-signals');

const WARN = (pid) => `(node:${pid}) ESLintIgnoreWarning: The ".eslintignore" file is no longer supported.\n(Use \`node --trace-warnings ...\` to show where the warning was created)\nOops! Something went wrong! :(`;

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, meta = {}) { this.checks.push({ name, passed, ...meta }); },
  };
}

/** Run the real _runEslint with a fake child that fails with `stderr`. */
function lintFinding(stderr, projectRoot = '/work/app') {
  const mod = new LintModule();
  // The argv class (PR 6639): _runEslint calls _execFile(eslintBin.file, argv),
  // so the stub returns the bin descriptor and doubles _execFile.
  mod._resolveEslintBin = () => ({ file: 'eslint', shell: false });
  mod._ignoredDirPatterns = () => [];
  mod._execFile = () => ({ exitCode: 2, stdout: '', stderr, timedOut: false });
  const result = makeResult();
  mod._runEslint(projectRoot, result);
  return result.checks.find((c) => c.name === 'lint:eslint');
}

describe('stabilizeToolOutput', () => {
  it('removes the (node:PID) prefix and keeps the explanation', () => {
    assert.strictEqual(
      stabilizeToolOutput('(node:25976) ESLintIgnoreWarning: gone'),
      '(node) ESLintIgnoreWarning: gone',
    );
  });

  it('other volatile tokens: pid, timestamps, scratch dirs, the checkout path', () => {
    const tmp = path.join(os.tmpdir(), 'gt-ab12cd', 'x.js');
    const out = stabilizeToolOutput(
      `pid=4321 at 2026-10-21T07:12:03.456Z failed in ${tmp} and /work/app/src/a.js`,
      { projectRoot: '/work/app' },
    );
    assert.strictEqual(out, 'pid <pid> at <timestamp> failed in <tmp>/x.js and <project>/src/a.js');
  });

  it('does not eat a sibling path that merely starts with the root', () => {
    assert.strictEqual(stabilizeToolOutput('/work/app2/x.js', { projectRoot: '/work/app' }), '/work/app2/x.js');
  });

  it('leaves text with nothing volatile untouched, and tolerates null', () => {
    assert.strictEqual(stabilizeToolOutput('Cannot find module "eslint-plugin-x"'), 'Cannot find module "eslint-plugin-x"');
    assert.strictEqual(stabilizeToolOutput(null), '');
  });
});

describe('lint: "ESLint could not run" is the same finding on every run', () => {
  it('CONTROL (positive): the fake child really produces the could-not-run finding, with the explanation', () => {
    const f = lintFinding(WARN(25976));
    assert.ok(f, 'a lint:eslint check was recorded');
    assert.strictEqual(f.passed, false);
    assert.match(f.message, /^ESLint could not run \(exit 2\): /);
    assert.match(f.message, /ESLintIgnoreWarning: The "\.eslintignore" file is no longer supported/);
  });

  it('two runs that differ only in the child PID produce identical messages and fingerprints', () => {
    const a = lintFinding(WARN(25976));
    const b = lintFinding(WARN(31337));
    assert.ok(!/\(node:\d+\)/.test(a.message), `PID must not reach the message: ${a.message}`);
    assert.strictEqual(a.message, b.message);
    const fp = (c) => fingerprintFindings([{ module: 'lint', checks: [c] }]);
    assert.deepStrictEqual(fp(a), fp(b));
  });

  it('the checkout path does not reach the message either', () => {
    const a = lintFinding(`${WARN(1)}\nError: Cannot read config /work/app/eslint.config.js`, '/work/app');
    const b = lintFinding(`${WARN(2)}\nError: Cannot read config /ci/run-77/app/eslint.config.js`, '/ci/run-77/app');
    assert.strictEqual(a.message, b.message);
    assert.match(a.message, /<project>\/eslint\.config\.js/);
  });

  it('NEGATIVE: a genuinely different error still differs', () => {
    const a = lintFinding(WARN(25976));
    const c = lintFinding('(node:25976) Error: Cannot find module "eslint-plugin-react"');
    assert.notStrictEqual(a.message, c.message);
    const fp = (x) => fingerprintFindings([{ module: 'lint', checks: [x] }]);
    assert.notDeepStrictEqual(fp(a), fp(c));
  });
});

describe('the other places that relay a child process\'s first error line', () => {
  it('firstToolchainErrorLine drops the PID and keeps the signal', () => {
    const a = firstToolchainErrorLine('(node:111) Error: Cannot find module "x"\n');
    const b = firstToolchainErrorLine('(node:222) Error: Cannot find module "x"\n');
    assert.strictEqual(a, b);
    assert.match(a, /Cannot find module "x"/);
    assert.notStrictEqual(a, firstToolchainErrorLine('(node:111) Error: Cannot find module "y"\n'));
  });
});
