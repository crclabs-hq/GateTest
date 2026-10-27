'use strict';

// The shared groundwork of the GT-D.4 test-integrity tests: a REAL temporary git repo per case,
// the detector run on its diff against the base exactly as --diff / --pr do, and the finding filters.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { makeTempDir } = require('./tmp-dir');
const FakeFixDetector = require('../../src/modules/fake-fix-detector');
const { TestResult } = require('../../src/core/runner');
const { GateTestConfig } = require('../../src/core/config');

const SAVED_BASE_REF = process.env.GITHUB_BASE_REF;

/**
 * Commit `base` (path -> content) on main, point origin/main at it, branch,
 * commit `head` (path -> content, `null` deletes) as one change, and run the
 * detector's pattern engine on the range. Returns the failed checks.
 */
async function scan(base, head, { subject = 'Tweaks' } = {}) {
  const dir = makeTempDir('gt-ti-');
  // Hermetic: a developer's global config may sign every commit (an ssh agent
  // round trip: measured 240 ms per commit against 35 ms without) or run hooks.
  const git = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0', ...a], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const put = (files) => {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      if (content === null) { fs.rmSync(abs, { force: true }); continue; }
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    }
    git('add', '-A');
  };
  git('init', '-q', '-b', 'main');
  put(base);
  git('commit', '-q', '-m', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('checkout', '-q', '-b', 'topic');
  put(head);
  git('commit', '-q', '-m', subject);
  delete process.env.GITHUB_BASE_REF;
  try {
    const config = new GateTestConfig(dir);
    config.config.modules.fakeFixDetector = { patternEngine: true, aiEngine: false };
    config._runnerOptions = { incrementalSince: 'origin/main' };
    const result = new TestResult('fakeFixDetector');
    result.start();
    await new FakeFixDetector().run(result, config);
    return result.checks.filter((c) => !c.passed);
  } finally {
    if (SAVED_BASE_REF === undefined) delete process.env.GITHUB_BASE_REF; else process.env.GITHUB_BASE_REF = SAVED_BASE_REF;
  }
}

/** Findings of one rule id, from the failed checks. */
const of = (checks, ruleId) => checks.filter((c) => c.name.startsWith(`fake-fix:pattern:${ruleId}:`));
/** Every test-integrity finding, whatever the id. */
const { TEST_INTEGRITY_RULE_IDS } = require('../../src/core/rule-identity');
const integrity = (checks) => checks.filter((c) => TEST_INTEGRITY_RULE_IDS.some((id) => c.name.startsWith(`fake-fix:pattern:${id}:`)));

const JEST_BASE = [
  "const { add } = require('../src/add');",
  "describe('add', () => {",
  "  it('adds', () => { expect(add(1, 2)).toBe(3); });",
  "  it('adds negatives', () => { expect(add(-1, -2)).toBe(-3); });",
  '});',
  '',
].join('\n');
const ADD_SRC = 'module.exports = { add: (a, b) => a + b };\n';


module.exports = { scan, of, integrity, JEST_BASE, ADD_SRC };
