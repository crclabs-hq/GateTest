'use strict';

// src/core/diff-base.js — the ONE answer to "what is this change judged
// against" (the Fifty, move 27; Doctrine §4). Every case is a real git repo.

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { resolveDiffBase, mergeGroupBase, trackedRemote, isRemoteBase, fetchedRemotes } = require('../src/core/diff-base');

describe('resolveDiffBase', () => {
  let tmp; let eventFile;
  const git = (...a) => execFileSync('git', a, { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const commit = (file, msg) => { fs.writeFileSync(path.join(tmp, file), `${msg}\n`); git('add', file); git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', msg); return git('rev-parse', 'HEAD'); };
  const env = (o) => ({ ...o });
  let shas;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-diffbase-'));
    git('init', '-q', '-b', 'main');
    shas = {};
    shas.root = commit('a.txt', 'root');
    git('update-ref', 'refs/heads/stale-main', 'HEAD');
    shas.originMain = commit('b.txt', 'origin moved on');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('update-ref', 'refs/remotes/origin/release', shas.root);
    git('checkout', '-q', '--detach', 'HEAD');
    git('update-ref', 'refs/heads/main', 'refs/heads/stale-main');   // the laptop's stale main
    shas.head = commit('c.txt', 'the change');
    eventFile = path.join(tmp, 'event.json');
  });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('origin/main wins over a stale local main', () => {
    const r = resolveDiffBase({ projectRoot: tmp, env: env({}) });
    assert.deepEqual(r, { ref: 'origin/main', mergeBase: shas.originMain, source: 'origin' });
  });

  it('a local main is consulted only when no origin/* exists', () => {
    git('update-ref', '-d', 'refs/remotes/origin/main');
    git('update-ref', '-d', 'refs/remotes/origin/release');
    const r = resolveDiffBase({ projectRoot: tmp, env: env({}) });
    assert.equal(r.source, 'local');
    assert.equal(r.mergeBase, shas.root);
  });

  it('GITHUB_BASE_REF names the PR base; an unfetched one falls through to origin/main', () => {
    assert.equal(resolveDiffBase({ projectRoot: tmp, env: env({ GITHUB_BASE_REF: 'release' }) }).ref, 'origin/release');
    assert.equal(resolveDiffBase({ projectRoot: tmp, env: env({ GITHUB_BASE_REF: 'nope' }) }).ref, 'origin/main');
  });

  // 2026-10-15 (CI templates for GitLab and Bitbucket): those hosts name the
  // merge/pull request's target in their own variables. Before, a merge
  // request into `release` was diffed against origin/main.
  it('GitLab and Bitbucket name the PR target in their own variables', () => {
    for (const [name, source] of [
      ['CI_MERGE_REQUEST_TARGET_BRANCH_NAME', 'gitlab-mr-target'],
      ['BITBUCKET_PR_DESTINATION_BRANCH', 'bitbucket-pr-destination'],
    ]) {
      const r = resolveDiffBase({ projectRoot: tmp, env: env({ [name]: 'release' }) });
      assert.deepEqual(r, { ref: 'origin/release', mergeBase: shas.root, source }, name);
      // Control: an unfetched target falls through to origin/main, never a throw.
      assert.equal(resolveDiffBase({ projectRoot: tmp, env: env({ [name]: 'nope' }) }).ref, 'origin/main', name);
    }
    // GITHUB_BASE_REF (also what Gluecron exports) keeps precedence.
    const both = env({ GITHUB_BASE_REF: 'main', CI_MERGE_REQUEST_TARGET_BRANCH_NAME: 'release' });
    assert.equal(resolveDiffBase({ projectRoot: tmp, env: both }).source, 'github-base-ref');
  });

  it('a merge-queue event names its base in the payload, not in GITHUB_BASE_REF', () => {
    fs.writeFileSync(eventFile, JSON.stringify({ merge_group: { base_sha: shas.root, base_ref: 'refs/heads/release', head_sha: shas.head } }));
    const e = env({ GITHUB_EVENT_NAME: 'merge_group', GITHUB_EVENT_PATH: eventFile });
    assert.deepEqual(mergeGroupBase(e), [shas.root, 'origin/release']);
    const r = resolveDiffBase({ projectRoot: tmp, env: e });
    assert.equal(r.source, 'merge-group');
    assert.equal(r.mergeBase, shas.root);
  });

  it('a merge-queue payload whose base sha is not fetched falls to origin/<base_ref>, then origin/main', () => {
    fs.writeFileSync(eventFile, JSON.stringify({ merge_group: { base_sha: 'f'.repeat(40), base_ref: 'refs/heads/release' } }));
    const r = resolveDiffBase({ projectRoot: tmp, env: env({ GITHUB_EVENT_NAME: 'merge_group', GITHUB_EVENT_PATH: eventFile }) });
    assert.equal(r.ref, 'origin/release');
    fs.writeFileSync(eventFile, '{ not json');
    assert.equal(resolveDiffBase({ projectRoot: tmp, env: env({ GITHUB_EVENT_NAME: 'merge_group', GITHUB_EVENT_PATH: eventFile }) }).ref, 'origin/main');
  });

  it('explicit beats --since beats the environment; an unresolvable explicit ref is skipped', () => {
    const e = env({ GITHUB_BASE_REF: 'release' });
    assert.equal(resolveDiffBase({ projectRoot: tmp, explicit: 'stale-main', incrementalSince: 'origin/release', env: e }).source, 'explicit');
    assert.equal(resolveDiffBase({ projectRoot: tmp, incrementalSince: 'origin/release', env: e }).source, 'since');
    assert.equal(resolveDiffBase({ projectRoot: tmp, explicit: 'no-such-ref', env: e }).source, 'github-base-ref');
  });

  it('nothing resolves → null, never a throw (no git repo, no refs)', () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-diffbase-empty-'));
    try { assert.equal(resolveDiffBase({ projectRoot: empty, env: env({}) }), null); } finally { fs.rmSync(empty, { recursive: true, force: true }); }
    git('update-ref', '-d', 'refs/remotes/origin/main');
    git('update-ref', '-d', 'refs/remotes/origin/release');
    git('update-ref', '-d', 'refs/heads/main');
    assert.equal(resolveDiffBase({ projectRoot: tmp, env: env({}) }), null);
  });

  it('the runner\'s --diff reads the same answer: the working-tree change, not the stale main\'s backlog', () => {
    const { GateTestRunner } = require('../src/core/runner');
    const { GateTestConfig } = require('../src/core/config');
    fs.appendFileSync(path.join(tmp, 'a.txt'), 'edited\n');
    const changed = new GateTestRunner(new GateTestConfig(tmp))._getChangedFiles();
    assert.deepEqual(changed.sort(), ['a.txt', 'c.txt'], 'c.txt is this branch beyond origin/main; a.txt is the working tree; b.txt (origin moved on) is NOT ours');
  });
});

// A dev checkout of this very repository: `origin` is the frozen GitHub
// mirror, every branch pushes to `gluecron`. Measured 2026-10-24 (PR 6954's
// review): the self-scan's fake-fix and size modules judged the change
// against origin/main, 377 commits behind, and never saw the diff.
describe('resolveDiffBase — the remote the branch tracks beats a stale origin', () => {
  let tmp;
  const git = (...a) => execFileSync('git', a, { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const commit = (file, msg) => { fs.writeFileSync(path.join(tmp, file), `${msg}\n`); git('add', file); git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', msg); return git('rev-parse', 'HEAD'); };
  const env = (extra = {}) => ({ PATH: process.env.PATH, ...extra });
  const shas = {};
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-diff-base-remote-'));
    git('init', '-q', '-b', 'main');
    shas.root = commit('a.txt', 'root');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');       // the frozen mirror stops here
    shas.liveMain = commit('b.txt', 'the live host moved on');
    git('update-ref', 'refs/remotes/gluecron/main', 'HEAD');
    git('checkout', '-q', '-b', 'feature');
    shas.head = commit('c.txt', 'the change');
  });
  after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('a branch tracking a non-origin remote is judged against THAT remote\'s main', () => {
    git('config', 'branch.feature.remote', 'gluecron');
    git('config', 'branch.feature.merge', 'refs/heads/feature');
    const r = resolveDiffBase({ projectRoot: tmp, env: env() });
    assert.deepEqual(r, { ref: 'gluecron/main', mergeBase: shas.liveMain, source: 'upstream-remote' });
    assert.equal(trackedRemote(tmp), 'gluecron');
  });

  it('the other direction: a fork one commit behind origin loses to origin (triangular workflow)', () => {
    // origin is the true upstream and ahead; the branch tracks a fork whose
    // main stopped at root. The newest merge-base wins, not the tracked remote.
    git('update-ref', 'refs/remotes/origin/main', shas.liveMain);
    git('update-ref', 'refs/remotes/fork/main', shas.root);
    git('config', 'branch.feature.remote', 'fork');
    const r = resolveDiffBase({ projectRoot: tmp, env: env() });
    assert.deepEqual(r, { ref: 'origin/main', mergeBase: shas.liveMain, source: 'origin' });
    // Control: with origin wound back to root, the fork and origin tie at root
    // and the tracked remote (earlier in the pool) keeps the answer.
    git('update-ref', 'refs/remotes/origin/main', shas.root);
    assert.deepEqual(resolveDiffBase({ projectRoot: tmp, env: env() }), { ref: 'fork/main', mergeBase: shas.root, source: 'upstream-remote' });
    git('update-ref', '-d', 'refs/remotes/fork/main');
  });

  it('isRemoteBase: origin and the tracked remote are remote; an explicit local ref is not', () => {
    git('config', 'branch.feature.remote', 'gluecron');
    assert.equal(isRemoteBase(tmp, resolveDiffBase({ projectRoot: tmp, env: env() })), true);
    assert.equal(isRemoteBase(tmp, { ref: 'origin/main', mergeBase: shas.root, source: 'explicit' }), true, 'an explicit ref under refs/remotes is remote');
    assert.equal(isRemoteBase(tmp, { ref: 'refs/remotes/origin/main', mergeBase: shas.root, source: 'explicit' }), true, 'a full refname is remote too');
    assert.equal(isRemoteBase(tmp, { ref: 'main', mergeBase: shas.root, source: 'local' }), false);
    assert.equal(isRemoteBase(tmp, { ref: 'main', mergeBase: shas.root, source: 'explicit' }), false, 'an explicit LOCAL ref is not remote');
    assert.equal(isRemoteBase(tmp, null), false);
  });

  it('control: a branch tracking origin gets the origin answer, unchanged', () => {
    git('config', 'branch.feature.remote', 'origin');
    assert.equal(trackedRemote(tmp), 'origin');
    const r = resolveDiffBase({ projectRoot: tmp, env: env() });
    assert.deepEqual(r, { ref: 'origin/main', mergeBase: shas.root, source: 'origin' });
  });

  it('control: a tracked remote whose refs were never fetched falls through to origin/main', () => {
    git('config', 'branch.feature.remote', 'elsewhere');
    assert.equal(trackedRemote(tmp), 'elsewhere');
    assert.equal(resolveDiffBase({ projectRoot: tmp, env: env() }).ref, 'origin/main');
  });

  it('a detached HEAD tracks nothing, so EVERY fetched remote joins the pool and the live one wins', () => {
    git('config', 'branch.feature.remote', 'gluecron');
    git('checkout', '-q', '--detach', 'HEAD');
    assert.equal(trackedRemote(tmp), null);
    assert.deepEqual(fetchedRemotes(tmp), ['gluecron']);
    const r = resolveDiffBase({ projectRoot: tmp, env: env() });
    assert.deepEqual(r, { ref: 'gluecron/main', mergeBase: shas.liveMain, source: 'any-remote' });
    assert.equal(isRemoteBase(tmp, r), true, 'a pool base is a remote base: HEAD on it is "nothing to size"');
  });

  it('an untracked branch is the same case as a detached HEAD', () => {
    git('checkout', '-q', '-b', 'untracked');
    assert.equal(trackedRemote(tmp), null);
    assert.equal(resolveDiffBase({ projectRoot: tmp, env: env() }).ref, 'gluecron/main');
    git('checkout', '-q', 'feature');
    git('branch', '-q', '-D', 'untracked');
  });

  it('detached HEAD, the other direction: a fetched fork BEHIND origin still loses to origin', () => {
    git('update-ref', 'refs/remotes/origin/main', shas.liveMain);
    git('update-ref', 'refs/remotes/fork/main', shas.root);
    git('update-ref', '-d', 'refs/remotes/gluecron/main');
    git('checkout', '-q', '--detach', 'HEAD');
    assert.deepEqual(fetchedRemotes(tmp), ['fork']);
    assert.deepEqual(resolveDiffBase({ projectRoot: tmp, env: env() }), { ref: 'origin/main', mergeBase: shas.liveMain, source: 'origin' });
    git('update-ref', 'refs/remotes/gluecron/main', shas.liveMain);
    git('update-ref', 'refs/remotes/origin/main', shas.root);
    git('update-ref', '-d', 'refs/remotes/fork/main');
    git('checkout', '-q', 'feature');
  });

  it('fetchedRemotes: origin is never listed; a remote name git would refuse as a ref component is skipped', () => {
    assert.deepEqual(fetchedRemotes(tmp), ['gluecron']);
    git('update-ref', 'refs/remotes/zeta/main', shas.root);
    assert.deepEqual(fetchedRemotes(tmp), ['gluecron', 'zeta']);
    git('update-ref', '-d', 'refs/remotes/zeta/main');
    assert.deepEqual(fetchedRemotes(path.join(os.tmpdir(), 'gt-no-such-repo-' + process.pid)), [], 'no repo → empty, never a throw');
  });

  it('an explicit ref and the PR-target env still beat the tracked remote', () => {
    git('checkout', '-q', 'feature');
    git('update-ref', 'refs/remotes/origin/release', shas.root);
    assert.equal(resolveDiffBase({ projectRoot: tmp, explicit: 'origin/release', env: env() }).source, 'explicit');
    assert.equal(resolveDiffBase({ projectRoot: tmp, env: env({ GITHUB_BASE_REF: 'release' }) }).ref, 'origin/release');
  });
});
