'use strict';

// The shared groundwork of the GT-D.4 test-integrity tests: a REAL temporary git repo per case,
// the detector run on its diff against the base exactly as --diff / --pr do, and the finding filters.

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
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
    // The repo is written straight into .git (loose objects, refs, HEAD): the same two commits git would hold after init / add /
    // commit / update-ref / checkout / add / commit, with no process spawned (7 spawns per repo, measured 2026-11-21, ~15 ms each).
    const gitDir = path.join(dir, '.git');
    fs.mkdirSync(path.join(gitDir, 'refs', 'heads'), { recursive: true });
    fs.mkdirSync(path.join(gitDir, 'refs', 'remotes', 'origin'), { recursive: true });
    fs.writeFileSync(path.join(gitDir, 'config'), '[core]\n\trepositoryformatversion = 0\n\tbare = false\n');
    put(dir, base);
    put(dir, head);
    const baseFiles = { ...base };
    const headFiles = { ...base };
    for (const [rel, content] of Object.entries(head)) { if (content === null) delete headFiles[rel]; else headFiles[rel] = content; }
    const baseCommit = writeCommit(gitDir, writeTree(gitDir, baseFiles), null, 'base');
    const headCommit = writeCommit(gitDir, writeTree(gitDir, headFiles), baseCommit, subject);
    fs.writeFileSync(path.join(gitDir, 'refs', 'heads', 'main'), `${baseCommit}\n`);
    fs.writeFileSync(path.join(gitDir, 'refs', 'remotes', 'origin', 'main'), `${baseCommit}\n`);
    fs.writeFileSync(path.join(gitDir, 'refs', 'heads', 'topic'), `${headCommit}\n`);
    fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/topic\n');
    return { dir, git };
  } catch (err) {
    removeTempDir(dir);
    throw err;
  }
}

/** Store one loose object and return its id. */
function writeObject(gitDir, type, body) {
  const buf = Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body]);
  const id = crypto.createHash('sha1').update(buf).digest('hex');
  const target = path.join(gitDir, 'objects', id.slice(0, 2), id.slice(2));
  if (!fs.existsSync(target)) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, zlib.deflateSync(buf));
  }
  return id;
}

/** The tree object of `files` (path -> content): nested trees, entries in git's order (a directory sorts as `name/`). */
function writeTree(gitDir, files) {
  const entries = new Map(); // name -> { blob } | { dir: files of that dir }
  for (const [rel, content] of Object.entries(files)) {
    const slash = rel.indexOf('/');
    if (slash < 0) { entries.set(rel, { id: writeObject(gitDir, 'blob', Buffer.from(content)), mode: '100644' }); continue; }
    const name = rel.slice(0, slash);
    if (!entries.has(name)) entries.set(name, { sub: {}, mode: '40000' });
    entries.get(name).sub[rel.slice(slash + 1)] = content;
  }
  const rows = [...entries].map(([name, e]) => ({ name, mode: e.mode, id: e.sub ? writeTree(gitDir, e.sub) : e.id }));
  const key = (r) => Buffer.from(r.mode === '40000' ? `${r.name}/` : r.name);
  rows.sort((x, y) => Buffer.compare(key(x), key(y)));
  return writeObject(gitDir, 'tree', Buffer.concat(rows.map((r) => Buffer.concat([Buffer.from(`${r.mode} ${r.name}\0`), Buffer.from(r.id, 'hex')]))));
}

function writeCommit(gitDir, tree, parent, message) {
  const who = 't <t@t> 0 +0000';
  const text = `tree ${tree}\n${parent ? `parent ${parent}\n` : ''}author ${who}\ncommitter ${who}\n\n${message}\n`;
  return writeObject(gitDir, 'commit', Buffer.from(text));
}

/**
 * Run the detector's pattern engine on a REAL repo's range, exactly as
 * `--diff` / `--pr` do: the detector reads the diff against origin/main
 * itself, then the commit log for a fix-shaped subject. Returns the failed
 * checks. About 5 process spawns per call (the detector's own git reads; was 17 until the repo was written without git, 2026-11-21), so this is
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
// A diff is a pure function of (base, head): a case that repeats an earlier fixture reads the earlier text (261 calls, 186 distinct, measured 2026-11-21).
const diffMemo = new Map();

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
  const key = JSON.stringify([base, head]);
  if (!diffMemo.has(key)) diffMemo.set(key, diffNoIndex(base, head));
  return diffMemo.get(key);
}

function diffNoIndex(base, head) {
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
