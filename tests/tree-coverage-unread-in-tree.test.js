'use strict';

/**
 * A COMPLETE hosted read can still lack a file: the loader (gluecron-client.ts DEFAULT_EXCLUDED_FILES)
 * drops package-lock.json, yarn.lock, the other lockfiles, `.min.*` and `.map` before the engine sees
 * them. A rule that calls such a file "missing" was wrong on every hosted scan of a repo that has one.
 * The engine is handed the whole tree (`coverage.treePaths`); presence is judged from it
 * (src/core/tree-coverage.js `presentButUnread`).
 *
 * Control pair per rule (Doctrine 3):
 *   FIRES  the file is genuinely absent from the tree, tree complete -> the finding, as before
 *   QUIET  the same workspace, but the tree lists the file (loader-dropped) -> NOT CHECKED / not broken
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { makeTempDir } = require('./helpers/tmp-dir');
const { runFullEngine } = require('../website/app/lib/cli-engine-runner');
const { presentButUnread, normaliseCoverage, isPartialTree, publicCoverage } = require('../src/core/tree-coverage');

const PKG = { path: 'package.json', content: JSON.stringify({ name: 'x', version: '1.0.0', dependencies: { left: '1.0.0' } }) };
const README = (link) => ({ path: 'README.md', content: `# x\n\nSee [the lock](${link}).\n` });

/** `tree` is every path the loader listed; `files` is what it handed over. */
async function hosted(files, modules, tree) {
  const treePaths = tree || files.map((f) => f.path);
  return runFullEngine({
    fileContents: files, modules, workspaceParent: makeTempDir('gt-unread-tree-'),
    coverage: { truncated: false, filesAnalysed: files.length, filesInRepo: treePaths.length, treePaths },
  });
}
const rules = (run) => run.findings.map((f) => f.rule || f.id);
const filed = (run, re) => run.findings.filter((f) => re.test(f.rule || f.id || ''));

describe('tree-coverage: a file the tree lists is present, not missing', () => {
  it('the one definition: complete tree stays null for isPartialTree, treePaths are normalised', () => {
    const cov = { truncated: false, treePaths: ['./a/b.lock', 'c\\d.map'] };
    assert.strictEqual(isPartialTree({ coverage: cov }), false);
    assert.deepStrictEqual(presentButUnread({ coverage: cov }, ['a/b.lock', 'c/d.map', 'nope']), ['a/b.lock', 'c/d.map']);
    assert.deepStrictEqual(presentButUnread({}, ['a/b.lock']), []);
    assert.strictEqual(normaliseCoverage({ truncated: false }), null);
    assert.strictEqual(publicCoverage({ coverage: cov }), null, 'the tree list never reaches a result');
    assert.deepStrictEqual(publicCoverage({ coverage: { truncated: true, treePaths: ['x'] } }), { truncated: true, filesAnalysed: null, filesInRepo: null });
  });

  it('dependencies no-lockfile: FIRES with no lockfile anywhere in the tree', async () => {
    const run = await hosted([PKG], ['dependencies']);
    assert.ok(filed(run, /dependencies:no-lockfile/).length > 0, rules(run).join(','));
  });
  it('dependencies no-lockfile: QUIET and NOT CHECKED when the tree lists a lockfile the loader dropped', async () => {
    const run = await hosted([PKG], ['dependencies'], ['package.json', 'package-lock.json']);
    assert.strictEqual(filed(run, /dependencies:no-lockfile/).length, 0);
    const note = filed(run, /dependencies:not-checked:lockfile/)[0];
    assert.ok(note && /package-lock\.json is in the repository but was not read/.test(note.message), 'says not checked, with why');
    assert.strictEqual(note.blocking, false);
  });

  it('sbom npm-lockfile: FIRES when absent, QUIET when the tree lists yarn.lock', async () => {
    const fires = await hosted([PKG], ['sbom']);
    assert.ok(filed(fires, /sbom:npm-lockfile/).length > 0, rules(fires).join(','));
    const quiet = await hosted([PKG], ['sbom'], ['package.json', 'yarn.lock']);
    assert.strictEqual(filed(quiet, /sbom:npm-lockfile/).length, 0);
  });

  it('docs dead link: FIRES for a target in no tree, QUIET for a target the loader dropped', async () => {
    const fires = await hosted([README('dist/app.min.js')], ['documentation']);
    assert.ok(filed(fires, /docs:dead-link/).length > 0, rules(fires).join(','));
    const quiet = await hosted([README('dist/app.min.js')], ['documentation'], ['README.md', 'dist/app.min.js']);
    assert.strictEqual(filed(quiet, /docs:dead-link/).length, 0);
  });

  it('a truncated tree still says not checked, with the counts, for the same lockfile rule', async () => {
    const run = await runFullEngine({
      fileContents: [PKG], modules: ['dependencies'], workspaceParent: makeTempDir('gt-unread-tree-'),
      coverage: { truncated: true, filesAnalysed: 1, filesInRepo: 9000, treePaths: ['package.json'] },
    });
    assert.strictEqual(filed(run, /dependencies:no-lockfile/).length, 0);
    assert.ok(JSON.stringify(run).includes('1 of 9000 files read'));
  });
});

describe('the hosted wiring hands the loader fact to the engine', () => {
  const fs = require('fs');
  const path = require('path');
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

  it('every loader-backed runEngineForTier call in scan-executor passes the loader\'s truncated fact', () => {
    const src = read('website/app/lib/scan-executor.ts');
    const calls = src.split('await runEngineForTier({').slice(1).map((c) => c.slice(0, c.indexOf('});')));
    const fromLoader = calls.filter((c) => /fileContents,/.test(c));
    assert.ok(fromLoader.length >= 2, 'the gitlab and the git-host load sites');
    for (const c of fromLoader) assert.match(c, /coverage:\s*\{\s*truncated:\s*loaded\.truncated,\s*unreadWhy:\s*loaded\.unreadWhy\s*\}/, c.slice(0, 120));
  });
  it('the dispatcher completes the fact from the whole tree and the loaded files, and gives it to the runner', () => {
    const src = read('website/app/lib/scan-engine-dispatch.ts');
    assert.match(src, /input\.coverage\s*\?\s*\{\s*coverage:\s*\{[^}]*filesAnalysed:\s*fileContents\.length[^}]*filesInRepo:\s*files\.length[^}]*treePaths:\s*files/s);
  });
});
