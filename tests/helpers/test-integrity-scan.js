'use strict';

// The shared groundwork of the GT-D.4 test-integrity tests: a REAL temporary git repo per case,
// the detector run on its diff against the base exactly as --diff / --pr do, and the finding filters.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { makeTempDir, removeTempDir } = require('./tmp-dir');
const FakeFixDetector = require('../../src/modules/fake-fix-detector');
const { TestResult } = require('../../src/core/runner');
const { GateTestConfig } = require('../../src/core/config');

const SAVED_BASE_REF = process.env.GITHUB_BASE_REF;

// Every scan this process ran, for the sweep test at the end of each file: no
// line of any fixture is ever reported twice (see `doubleReports`).
const scanLog = [];

// Hermetic git: a developer's global config may sign every commit (an ssh agent
// round trip: measured 240 ms per commit against 35 ms without) or run hooks.
const GIT_FLAGS = ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0'];

/** Write `files` (path -> content, `null` deletes) under `root`. */
function put(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    if (content === null) { fs.rmSync(abs, { force: true }); continue; }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

/** The failed checks of the detector's pattern engine, once its config is wired. */
async function runDetector(projectRoot, runnerOptions, base, head) {
  delete process.env.GITHUB_BASE_REF;
  try {
    const config = new GateTestConfig(projectRoot);
    config.config.modules.fakeFixDetector = { patternEngine: true, aiEngine: false };
    config._runnerOptions = runnerOptions;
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

/**
 * A real repo in a fresh temp dir: `base` (path -> content) committed on main
 * with origin/main pointing at it, then `head` (`null` deletes) committed as
 * one change on a topic branch. The caller removes the dir (removeTempDir).
 */
function repoWith(base, head, subject) {
  const dir = makeTempDir('gt-ti-');
  try {
    const git = (...a) => execFileSync('git', [...GIT_FLAGS, ...a], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    git('init', '-q', '-b', 'main');
    put(dir, base);
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('checkout', '-q', '-b', 'topic');
    put(dir, head);
    git('add', '-A');
    git('commit', '-q', '-m', subject);
    return { dir, git };
  } catch (err) {
    removeTempDir(dir);
    throw err;
  }
}

/**
 * Run the detector's pattern engine on a REAL repo's range, exactly as
 * `--diff` / `--pr` do: the detector reads the diff against origin/main
 * itself, then the commit log for a fix-shaped subject. Returns the failed
 * checks. About 17 process spawns per call (measured 2026-10-28), so this is
 * the integration control and the cases about what git says; the rest use
 * `scan` below.
 */
async function scanThroughGit(base, head, { subject = 'Tweaks' } = {}) {
  const { dir } = repoWith(base, head, subject);
  try {
    return await runDetector(dir, { incrementalSince: 'origin/main' }, base, head);
  } finally {
    removeTempDir(dir);
  }
}

/** The diff a real repo gives for the same change: `git diff origin/main..HEAD`, as the detector asks for it. */
function repoDiffOf(base, head) {
  const { dir, git } = repoWith(base, head, 'Tweaks');
  try {
    return git('diff', '--unified=3', 'origin/main..HEAD', '--', '.');
  } finally {
    removeTempDir(dir);
  }
}

/**
 * The unified diff git itself would print for base -> head: ONE `git diff
 * --no-index` over two trees named `a` and `b` (with no path prefix, the
 * tree names ARE the `a/` and `b/` of a repo diff), the same `--unified=3`
 * the detector asks for. No repo, no commits.
 */
function diffOf(base, head) {
  const dir = makeTempDir('gt-ti-diff-');
  try {
    put(path.join(dir, 'a'), base);
    put(path.join(dir, 'b'), base);
    put(path.join(dir, 'b'), head);
    const r = spawnSync('git', ['-c', 'core.quotePath=false', 'diff', '--no-index', '--no-prefix', '--no-ext-diff', '--no-color', '--unified=3', '--', 'a', 'b'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (r.error || (r.status !== 0 && r.status !== 1)) throw new Error(`git diff --no-index failed (${r.status}): ${r.error || r.stderr}`);
    // With no prefix, git names a deleted file's header `a/f a/f`, a new file's `b/f b/f`, and a rename's lines `from a/f`.
    return r.stdout
      .replace(/^diff --git (?:a|b)\/(.+) (?:a|b)\/\1$/gm, 'diff --git a/$1 b/$1')
      .replace(/^(rename|copy) (from|to) (?:a|b)\//gm, '$1 $2 ');
  } finally {
    removeTempDir(dir);
  }
}

/**
 * The same judgement as `scanThroughGit`, from the diff alone: the detector
 * gets the diff injected (`runnerOptions.diff`), so it runs its real
 * `run()` and pattern engine and records the same checks, but reads no commit
 * log. Cases about a rule use this; a case about WHAT GIT SAYS (a fix-shaped
 * commit subject, the range a finding's commit is read from) uses
 * `scanThroughGit`.
 */
async function scan(base, head) {
  const diff = diffOf(base, head);
  const root = makeTempDir('gt-ti-root-'); // an empty project root: no config file to read, nothing to walk
  try {
    return await runDetector(root, { diff }, base, head);
  } finally {
    removeTempDir(root);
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


module.exports = { scan, scanThroughGit, diffOf, repoDiffOf, of, integrity, doubleReports, JEST_BASE, ADD_SRC };
