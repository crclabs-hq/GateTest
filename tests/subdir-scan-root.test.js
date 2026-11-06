'use strict';

/**
 * Issue #19547: a scan pointed at a subdirectory of a repo.
 *  (a) repo-level checks (.gitignore, .env.example) consult the repo root;
 *  (b) .gatetest/ is never written into the scanned subtree;
 *  (c) the compact reporter is small and still carries the not-checked list.
 * Control: a repo that genuinely lacks the files still flags them.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeTempDir } = require('./helpers/tmp-dir');
const { GateTest } = require('../src/index');
const { findRepoRoot } = require('../src/core/repo-root');
const { resolveReportDir, resolveMemoryRoot, resolveCommittedRoot } = require('../src/core/report-paths');
const { formatCompact } = require('../src/reporters/compact-reporter');

function makeRepo({ withRootFiles }) {
  const root = makeTempDir('gt-subdir-');
  fs.mkdirSync(path.join(root, '.git'));
  const sub = path.join(root, 'src', 'lib', 'engine');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'index.js'), 'const k = process.env.ENGINE_KEY;\nmodule.exports = { k };\n');
  fs.writeFileSync(path.join(root, '.env'), 'ENGINE_KEY=x\n');
  if (withRootFiles) {
    fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules\n.env\n*.pem\n*.key\n');
    fs.writeFileSync(path.join(root, '.env.example'), 'ENGINE_KEY=\n');
  }
  return { root, sub };
}

async function run(dir, modules) {
  const saved = process.env.GATETEST_NO_ARTIFACTS;
  delete process.env.GATETEST_NO_ARTIFACTS;
  const savedExit = process.exitCode; // a blocked scan sets it; the test file is not the gate
  try {
    const gt = new GateTest(dir, { silent: true }).init();
    return await gt._run(modules);
  } finally {
    process.exitCode = savedExit;
    if (saved !== undefined) process.env.GATETEST_NO_ARTIFACTS = saved;
  }
}

function names(result) {
  const out = [];
  for (const r of result.results || []) for (const c of r.checks || []) if (!c.passed) out.push(c.name);
  return out;
}

const REPO_LEVEL = ['security:gitignore-missing', 'secrets:gitignore-exists', 'docs:env-example'];

describe('findRepoRoot', () => {
  it('walks up to the nearest .git (dir or file) and falls back to the path itself', () => {
    const { root, sub } = makeRepo({ withRootFiles: true });
    assert.equal(findRepoRoot(sub), root);
    const wt = makeTempDir('gt-wt-');
    fs.writeFileSync(path.join(wt, '.git'), 'gitdir: /elsewhere\n');
    fs.mkdirSync(path.join(wt, 'a'));
    assert.equal(findRepoRoot(path.join(wt, 'a')), wt);
    const bare = makeTempDir('gt-nogit-');
    assert.equal(findRepoRoot(bare), bare);
  });
});

describe('findRepoRoot stops at home', () => {
  it('a .git at or above home is never the root; the scan path is', () => {
    const fakeHome = makeTempDir('gt-home-');
    fs.mkdirSync(path.join(fakeHome, '.git')); // dotfiles repo
    const scan = path.join(fakeHome, 'work', 'proj', 'src');
    fs.mkdirSync(scan, { recursive: true });
    assert.equal(findRepoRoot(scan, { home: fakeHome }), scan);
    assert.equal(findRepoRoot(fakeHome, { home: fakeHome }), fakeHome);
  });

  it('control: a repo below home still resolves to its root', () => {
    const fakeHome = makeTempDir('gt-home-');
    fs.mkdirSync(path.join(fakeHome, '.git'));
    const repo = path.join(fakeHome, 'work', 'proj');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const scan = path.join(repo, 'src', 'lib');
    fs.mkdirSync(scan, { recursive: true });
    assert.equal(findRepoRoot(scan, { home: fakeHome }), repo);
  });
});

describe('repo-level checks from a subdirectory', () => {
  it('does not flag .gitignore / .env.example that exist at the repo root', async () => {
    const { sub } = makeRepo({ withRootFiles: true });
    const flagged = names(await run(sub, ['security', 'secrets', 'documentation']));
    for (const n of REPO_LEVEL) assert.ok(!flagged.includes(n), `${n} flagged: ${flagged.join(', ')}`);
  });

  it('control: a repo that genuinely lacks them still flags them (from the subdir and the root)', async () => {
    const { root, sub } = makeRepo({ withRootFiles: false });
    for (const dir of [sub, root]) {
      const flagged = names(await run(dir, ['security', 'secrets', 'documentation']));
      for (const n of REPO_LEVEL) assert.ok(flagged.includes(n), `${n} not flagged for ${dir}: ${flagged.join(', ')}`);
    }
  });
});

describe('artifact location', () => {
  it('defaults resolve under the repo root, not the scanned subdir', () => {
    const { root, sub } = makeRepo({ withRootFiles: true });
    assert.equal(resolveReportDir(sub), path.join(root, '.gatetest', 'reports'));
    assert.equal(resolveMemoryRoot(sub), path.join(root, '.gatetest'));
    assert.equal(resolveCommittedRoot(sub), path.join(root, '.gatetest'));
  });

  it('control: a scan path with its own .gatetest keeps it; no-git keeps the scan path', () => {
    const { sub } = makeRepo({ withRootFiles: true });
    fs.mkdirSync(path.join(sub, '.gatetest'));
    assert.equal(resolveCommittedRoot(sub), path.join(sub, '.gatetest'));
    const bare = makeTempDir('gt-nogit-');
    assert.equal(resolveMemoryRoot(bare), path.join(bare, '.gatetest'));
  });

  it('a subdir scan creates no .gatetest under the scanned subtree', async () => {
    const { root, sub } = makeRepo({ withRootFiles: true });
    await run(sub, ['security']);
    assert.ok(!fs.existsSync(path.join(sub, '.gatetest')), 'artifacts written into the scanned subtree');
    assert.ok(!fs.existsSync(path.join(root, 'src', '.gatetest')));
  });
});

describe('compact reporter', () => {
  it('is far smaller than the JSON, one line per finding, and names what was not checked', async () => {
    const { sub } = makeRepo({ withRootFiles: false });
    const result = await run(sub, ['security', 'secrets', 'documentation']);
    result.deferred = [{ module: 'mutation', reason: 'slow', runsIn: 'nightly CI' }];
    const text = formatCompact(result);
    assert.ok(text.length < JSON.stringify(result, null, 2).length / 4, `${text.length} chars`);
    assert.match(text, /NOT CHECKED \(1\): mutation/);
    for (const l of text.split('\n')) assert.ok(l.length < 400, `long line: ${l.length}`);
  });

  it('caps a long message at 160 chars and never drops a blocking finding', () => {
    const long = 'x'.repeat(500);
    const results = [{
      module: 'm', errors: 1, warnings: 0,
      checks: [{ name: 'm:rule', passed: false, severity: 'error', file: 'a.js', line: 3, message: long }],
    }];
    const text = formatCompact({ gateStatus: 'BLOCKED', results });
    assert.match(text, /BLOCKING \(1\)/);
    assert.match(text, /m:rule a\.js:3 x{150,159}…/);
    assert.doesNotMatch(text, /x{161}/);
  });
});
