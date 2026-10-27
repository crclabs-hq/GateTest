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

// Every scan this process ran, for the sweep test at the end of each file: no
// line of any fixture is ever reported twice (see `doubleReports`).
const scanLog = [];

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
    const failed = result.checks.filter((c) => !c.passed);
    scanLog.push({ base, head, failed });
    return failed;
  } finally {
    if (SAVED_BASE_REF === undefined) delete process.env.GITHUB_BASE_REF; else process.env.GITHUB_BASE_REF = SAVED_BASE_REF;
  }
}

/** Findings of one rule id, from the failed checks. */
const of = (checks, ruleId) => checks.filter((c) => c.name.startsWith(`fake-fix:pattern:${ruleId}:`));
/** Every test-integrity finding, whatever the id. */
const { TEST_INTEGRITY_RULE_IDS } = require('../../src/core/rule-identity');
const integrity = (checks) => checks.filter((c) => TEST_INTEGRITY_RULE_IDS.some((id) => c.name.startsWith(`fake-fix:pattern:${id}:`)));

// The older line rules a test-integrity rule supersedes: with the new rules, one
// of the two reports a line, never both.
const LEGACY_IDS = ['assertion-deleted', 'test-block-deleted', 'test-only-added', 'test-skip-added', 'test-xit-added'];
const idOf = (c) => /^fake-fix:pattern:([\w-]+):/.exec(c.name)?.[1];
const FAMILY = new Set([...TEST_INTEGRITY_RULE_IDS, ...LEGACY_IDS]);

/**
 * Sweep over every scan so far: a line (file, line number and its text — two
 * removed lines both report "the line they were removed at") reported by more
 * than one finding of the test-integrity family (the new rules and the older
 * rules they supersede). Returns the offenders; an empty list is the pass.
 */
function doubleReports(log = scanLog) {
  const offenders = [];
  for (const { base, head, failed } of log) {
    const seen = new Map();
    for (const c of failed.filter((x) => FAMILY.has(idOf(x)))) {
      const key = `${c.file}:${c.line} (${c.snippet})`;
      seen.set(key, [...(seen.get(key) || []), idOf(c)]);
    }
    for (const [key, ids] of seen) {
      if (ids.length > 1) offenders.push(`${key} reported by ${ids.join(' + ')} \n  head: ${JSON.stringify(head)}`);
    }
  }
  return { offenders, scans: log.length };
}

const JEST_BASE = [
  "const { add } = require('../src/add');",
  "describe('add', () => {",
  "  it('adds', () => { expect(add(1, 2)).toBe(3); });",
  "  it('adds negatives', () => { expect(add(-1, -2)).toBe(-3); });",
  '});',
  '',
].join('\n');
const ADD_SRC = 'module.exports = { add: (a, b) => a + b };\n';


module.exports = { scan, of, integrity, doubleReports, JEST_BASE, ADD_SRC };
