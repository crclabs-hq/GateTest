'use strict';

/**
 * GT-S.14 control-pair tests: 20/20 real-world corpus verdicts and default-ON
 * `--require-verdicts` fail-closed gate.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const CORPUS_DIR = path.join(ROOT, 'reliability-corpus');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(CORPUS_DIR, 'real-world.json'), 'utf8'));
const VERDICTS_DOC = JSON.parse(fs.readFileSync(path.join(CORPUS_DIR, 'verdicts.json'), 'utf8'));
const VERDICTS_CLI = path.join(ROOT, 'scripts', 'corpus-verdicts.js');
const verdictsLib = require('../scripts/corpus-verdicts');
const realWorld = require('../scripts/real-world-precision');

function withTempCorpus(modifyDoc, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s14-default-'));
  try {
    fs.writeFileSync(path.join(dir, 'real-world.json'), JSON.stringify(MANIFEST, null, 2));
    const cloned = JSON.parse(JSON.stringify(VERDICTS_DOC));
    const finalDoc = modifyDoc ? modifyDoc(cloned) : cloned;
    if (finalDoc !== null) {
      fs.writeFileSync(path.join(dir, 'verdicts.json'), JSON.stringify(finalDoc, null, 2));
    }
    return fn(dir, finalDoc);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('GT-S.14 positive control: 20/20 corpus verdicts and default --require-verdicts PASS', () => {
  it('reliability-corpus/verdicts.json covers all 20/20 pinned repos with valid schema and exact SHAs', () => {
    assert.equal(MANIFEST.repos.length, 20);
    assert.deepEqual(verdictsLib.validateVerdicts(VERDICTS_DOC, MANIFEST), []);
    for (const repo of MANIFEST.repos) {
      assert.ok(VERDICTS_DOC.repos[repo.name], `missing coverage record for ${repo.name}`);
      assert.equal(VERDICTS_DOC.repos[repo.name].sha, repo.sha, `SHA mismatch for ${repo.name}`);
    }
    const cov = verdictsLib.loadCorpusVerdictCoverage(CORPUS_DIR);
    assert.equal(cov.status, 'PASSED');
    assert.equal(cov.judgedCount, 20);
    assert.equal(cov.totalCount, 20);
    assert.deepEqual(cov.missingRepos, []);
    assert.deepEqual(cov.invalidVerdicts, []);
    assert.equal(cov.requireVerdictsDefaultReady, true);
  });

  it('default-ON gate in scripts/real-world-precision.js PASSES on 20/20 corpus', () => {
    const gate = realWorld.resolveDefaultPrecisionVerdictGate(MANIFEST, VERDICTS_DOC, {});
    assert.equal(gate.coverage.status, 'PASSED');
    assert.equal(gate.mode.enabled, true);
    assert.equal(gate.mode.status, 'PASSED');
    assert.equal(gate.mode.source, 'auto-default-ready');
    assert.deepEqual(gate.failures, []);
  });

  it('node scripts/corpus-verdicts.js exits 0 and reports 20/20 PASSED with --require-verdicts ON', () => {
    const r = spawnSync(process.execPath, [VERDICTS_CLI], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /20\/20 \(PASSED; --require-verdicts ON via auto-default-ready\)/);
  });
});

describe('GT-S.14 negative control: removing 1 repo (19/20) fails closed under default --require-verdicts', () => {
  it('resolveDefaultPrecisionVerdictGate BLOCKS (never silently passes) when 1 repo is removed', () => {
    const partial = JSON.parse(JSON.stringify(VERDICTS_DOC));
    delete partial.repos.hono;
    partial.verdicts = partial.verdicts.filter((v) => v.repo !== 'hono');

    const gate = realWorld.resolveDefaultPrecisionVerdictGate(MANIFEST, partial, {});
    assert.equal(gate.coverage.judgedCount, 19);
    assert.equal(gate.coverage.totalCount, 20);
    assert.deepEqual(gate.coverage.missingRepos, ['hono']);
    assert.equal(gate.mode.enabled, true, '--require-verdicts stays ON by default');
    assert.equal(gate.mode.status, 'BLOCKED');
    assert.equal(gate.failures.length, 1);
    assert.match(gate.failures[0], /19\/20.*hono/);
  });

  it('node scripts/corpus-verdicts.js --corpus-dir <19/20> exits 1 (BLOCKED) and names the missing repo', () => {
    withTempCorpus((doc) => {
      delete doc.repos.prisma;
      doc.verdicts = doc.verdicts.filter((v) => v.repo !== 'prisma');
      return doc;
    }, (dir) => {
      const r = spawnSync(process.execPath, [VERDICTS_CLI, '--corpus-dir', dir], { encoding: 'utf8', timeout: 30_000 });
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stdout, /19\/20 \(BLOCKED; --require-verdicts ON via default-on\)/);
      assert.match(r.stdout, /missing repos: prisma/);
    });
  });

  it('missing verdicts.json fails closed as NOT CHECKED (exit 2), and --no-require-verdicts reports honest NOT CHECKED', () => {
    withTempCorpus(() => null, (dir) => {
      const missing = spawnSync(process.execPath, [VERDICTS_CLI, '--corpus-dir', dir], { encoding: 'utf8', timeout: 30_000 });
      assert.equal(missing.status, 2, missing.stdout + missing.stderr);
      assert.match(missing.stdout, /0\/20 \(NOT CHECKED; --require-verdicts ON via default-on\)/);
    });

    withTempCorpus((doc) => {
      delete doc.repos.axum;
      doc.verdicts = doc.verdicts.filter((v) => v.repo !== 'axum');
      return doc;
    }, (dir) => {
      const optOut = spawnSync(process.execPath, [VERDICTS_CLI, '--corpus-dir', dir, '--no-require-verdicts'], { encoding: 'utf8', timeout: 30_000 });
      assert.equal(optOut.status, 0, optOut.stdout + optOut.stderr);
      assert.match(optOut.stdout, /19\/20 \(NOT CHECKED; --require-verdicts OFF via cli-override\)/);

      const conflict = spawnSync(process.execPath, [VERDICTS_CLI, '--corpus-dir', dir, '--require-verdicts', '--no-require-verdicts'], { encoding: 'utf8', timeout: 30_000 });
      assert.equal(conflict.status, 2, conflict.stdout + conflict.stderr);
      assert.match(conflict.stderr, /conflicting flags/);
    });
  });
});
