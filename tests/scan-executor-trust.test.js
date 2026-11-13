'use strict';
/**
 * GT-F.105: the trust decision reaches the hosted scan path end to end.
 * website/app/lib/scan-executor.ts (runScan) -> scan-engine-dispatch.ts ->
 * cli-engine-runner.js -> the real engine, all transpiled and run for real; only
 * the network (repository download) and the database client are replaced by an
 * in-memory repository. The repository commits a `.gatetestignore` that hides
 * its own secret findings.
 *
 *   default                trusted: the hidden findings stay hidden (the owner's gate)
 *   trust: 'untrusted'     the same repo's findings come back, attributed to the
 *                          change by the executor's attribute() (inDiff true on the
 *                          line the change added, false on the line it did not)
 *   runWithTrust scope     the worker's mechanism reaches the same decision
 */
const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const { loadTsTree } = require('./helpers/load-ts-tree');
const { runWithTrust } = require('../src/core/trust-context');

const BASE_SHA = 'a'.repeat(40);
const PKG = { path: 'package.json', content: '{"name":"f105","version":"1.0.0"}\n' };
const IGNORE = { path: '.gatetestignore', content: 'src/**\n' };
const OLD_SRC = 'const aws = "AKIAIOSFODNN7EXAMPLE1";\nmodule.exports = 1;\n'; // in the base: not this change's
const NEW_SRC = 'const key = "AKIAIOSFODNN7EXAMPLF2";\nmodule.exports = 2;\n'; // added by this change

function repoAt(ref) {
  const fileContents = [PKG, IGNORE, { path: 'src/a.js', content: OLD_SRC }];
  if (ref !== BASE_SHA) fileContents.push({ path: 'src/b.js', content: NEW_SRC });
  return { paths: fileContents.map((f) => f.path), fileContents, truncated: false };
}

let runScan;
before(() => {
  ({ runScan } = loadTsTree('app/lib/scan-executor.ts', {
    './db': { getDb: () => { throw new Error('no database in this test'); } },
    './gluecron-client': {
      loadRepoFiles: async (_o, _r, ref) => repoAt(ref),
      loadGitlabRepoFiles: async () => { throw new Error('not used'); },
      resolveRepoAuth: async () => ({ token: '', source: 'none' }),
      isRepoNotFound: () => false,
    },
  }));
});

const secretsIn = (res) => (res.findings || []).filter((f) => /^src\/[ab]\.js$/.test(f.file));
const inFile = (res, file) => secretsIn(res).filter((f) => f.file === file);

describe('runScan carries the scan trust decision through scan-executor', () => {
  it('control: the default is trusted, and the repository\'s committed ignore hides its own findings', async () => {
    const res = await runScan('https://github.com/acme/f105', 'quick', { baseRef: BASE_SHA });
    assert.equal(res.status, 'complete');
    assert.equal(res.engine, 'cli');
    assert.equal(res.engineMeta.trust.mode, 'trusted');
    assert.equal(secretsIn(res).length, 0, 'trusted: src/** is ignored, as it is for the owner');
  });

  it('trust: untrusted brings the hidden findings back, attributed to the change', async () => {
    const res = await runScan('https://github.com/acme/f105', 'quick', { baseRef: BASE_SHA, trust: 'untrusted' });
    assert.equal(res.engineMeta.trust.mode, 'untrusted');
    assert.ok(res.engineMeta.trust.counts.ignore > 0, 'the ignored rule is counted as not applied');
    assert.match(res.engineMeta.trust.disclosure, /not applied/);
    assert.ok(secretsIn(res).length > 0, 'the findings the ignore hid are back');
    const added = inFile(res, 'src/b.js');
    const old = inFile(res, 'src/a.js');
    assert.ok(added.length > 0 && old.length > 0, 'a finding in each file');
    assert.ok(added.every((f) => f.inChangedFile === true && f.inDiff === true), 'attribute(): the file the change added is in the diff');
    assert.ok(old.every((f) => f.inChangedFile === false && f.inDiff === false), 'attribute(): the file the change did not touch is not');
  });

  it('control: an explicit trusted option is the default behaviour', async () => {
    const res = await runScan('https://github.com/acme/f105', 'quick', { baseRef: BASE_SHA, trust: 'trusted' });
    assert.equal(res.engineMeta.trust.mode, 'trusted');
    assert.equal(secretsIn(res).length, 0);
  });

  it('the worker\'s runWithTrust scope reaches the same untrusted decision', async () => {
    const res = await runWithTrust('untrusted', () => runScan('https://github.com/acme/f105', 'quick', { baseRef: BASE_SHA }));
    assert.equal(res.engineMeta.trust.mode, 'untrusted');
    assert.ok(secretsIn(res).length > 0);
  });
});
