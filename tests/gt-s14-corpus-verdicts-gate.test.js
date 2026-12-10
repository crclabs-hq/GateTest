'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  STATUS,
  evaluateCorpusVerdictCoverage,
  resolveRequireVerdictsMode,
  loadAndEvaluateCorpusVerdicts,
} = require('../src/core/corpus-verdicts-gate');

const REAL_CORPUS_DIR = path.join(__dirname, '..', 'reliability-corpus');
const makeSha = (n) => String(n).padStart(40, 'a');

function makeFixture(total, judgedCount) {
  const repos = [];
  const repoRecords = {};
  const verdicts = [];
  for (let i = 1; i <= total; i += 1) {
    const name = `repo-${i}`;
    const sha = makeSha(i);
    repos.push({ name, sha, maxBlocking: i % 2 });
    if (i <= judgedCount) {
      repoRecords[name] = { sha };
      if (i % 2 === 1) {
        verdicts.push({
          repo: name, module: 'security', rule: 'security:eval', file: 'src/index.js', line: 10,
          fingerprint: 'security::security:eval::src/index.js', verdict: 'real',
          reason: 'Confirmed unsafe dynamic evaluation in request handler.', checkedOn: '2026-11-30',
        });
      }
    }
  }
  return { manifest: { repos }, verdictsData: { schemaVersion: 1, repos: repoRecords, verdicts } };
}

describe('GT-S.14 evaluateCorpusVerdictCoverage — coverage thresholds and controls', () => {
  it('PASSES and flips requireVerdictsDefaultReady when 20/20 repos are honestly judged', () => {
    const { manifest, verdictsData } = makeFixture(20, 20);
    const res = evaluateCorpusVerdictCoverage(manifest.repos, verdictsData);
    assert.equal(res.status, STATUS.PASSED);
    assert.equal(res.judgedCount, 20);
    assert.equal(res.totalCount, 20);
    assert.equal(res.totalRepos, 20);
    assert.equal(res.coverageRatio, 1);
    assert.deepEqual(res.missingRepos, []);
    assert.deepEqual(res.extraVerdictRepos, []);
    assert.deepEqual(res.invalidVerdicts, []);
    assert.equal(res.requireVerdictsDefaultReady, true);
  });

  it('BLOCKS when any repo is unjudged (19/20 negative control)', () => {
    const { manifest, verdictsData } = makeFixture(20, 19);
    const res = evaluateCorpusVerdictCoverage(manifest.repos, verdictsData);
    assert.equal(res.status, STATUS.BLOCKED);
    assert.equal(res.judgedCount, 19);
    assert.equal(res.totalCount, 20);
    assert.equal(res.coverageRatio, 0.95);
    assert.deepEqual(res.missingRepos, ['repo-20']);
    assert.equal(res.requireVerdictsDefaultReady, false);
  });

  it('keeps requireVerdictsDefaultReady false when totalCount < 20 even at 100% coverage', () => {
    const { manifest, verdictsData } = makeFixture(5, 5);
    const res = evaluateCorpusVerdictCoverage(manifest.repos, verdictsData);
    assert.equal(res.status, STATUS.PASSED);
    assert.equal(res.judgedCount, 5);
    assert.equal(res.requireVerdictsDefaultReady, false);
  });

  it('enforces explicit minRequiredRepos threshold (control pair)', () => {
    const { manifest, verdictsData } = makeFixture(5, 3);
    assert.equal(evaluateCorpusVerdictCoverage(manifest.repos, verdictsData, { minRequiredRepos: 3 }).status, STATUS.PASSED);
    assert.equal(evaluateCorpusVerdictCoverage(manifest.repos, verdictsData, { minRequiredRepos: 4 }).status, STATUS.BLOCKED);
  });

  it('rejects unjudged stubs, sha mismatches, missing fixRef, bad dates, and extra repos', () => {
    const repos = [
      { name: 'alpha', sha: makeSha(1), maxBlocking: 1 },
      { name: 'beta', sha: makeSha(2), maxBlocking: 1 },
      { name: 'gamma', sha: makeSha(3), minBlocking: 5 },
      { name: 'delta', sha: makeSha(4), maxBlocking: 1 },
    ];
    const verdictsData = {
      repos: {
        alpha: { sha: makeSha(99) },
        beta: { sha: makeSha(2), status: 'pending' },
        gamma: { sha: makeSha(3) },
        delta: { sha: makeSha(4) },
        phantom: { sha: makeSha(5) },
      },
      verdicts: [
        { repo: 'delta', module: 'm', rule: 'r', fingerprint: 'fp1', verdict: 'false-positive', reason: 'tbd', checkedOn: 'not-a-date' },
      ],
    };
    const res = evaluateCorpusVerdictCoverage(repos, verdictsData);
    assert.equal(res.status, STATUS.BLOCKED);
    assert.equal(res.judgedCount, 0);
    assert.deepEqual(res.missingRepos, ['alpha', 'beta', 'gamma', 'delta']);
    assert.deepEqual(res.extraVerdictRepos, ['phantom']);
    assert.ok(res.invalidVerdicts.length >= 4);
    assert.equal(res.requireVerdictsDefaultReady, false);
  });

  it('returns honest NOT CHECKED when manifest or verdicts structure is missing', () => {
    assert.equal(evaluateCorpusVerdictCoverage([], { repos: {}, verdicts: [] }).status, STATUS.NOT_CHECKED);
    assert.equal(evaluateCorpusVerdictCoverage(['a'], null).status, STATUS.NOT_CHECKED);
  });
});

describe('GT-S.14 resolveRequireVerdictsMode — default flip, overrides, anti-bypass', () => {
  it('enables --require-verdicts automatically once 20/20 repos are judged', () => {
    const { manifest, verdictsData } = makeFixture(20, 20);
    const cov = evaluateCorpusVerdictCoverage(manifest.repos, verdictsData);
    const mode = resolveRequireVerdictsMode([], cov);
    assert.equal(mode.enabled, true);
    assert.equal(mode.defaultEnabled, true);
    assert.equal(mode.source, 'auto-default-ready');
    assert.equal(mode.status, STATUS.PASSED);
    assert.equal(mode.allowSilentBypass, false);
  });

  it('stays off by default below 20/20 and refuses silent bypass under --require-verdicts', () => {
    const { manifest, verdictsData } = makeFixture(20, 3);
    const cov = evaluateCorpusVerdictCoverage(manifest.repos, verdictsData);
    const defMode = resolveRequireVerdictsMode([], cov);
    assert.equal(defMode.enabled, false);
    assert.equal(defMode.defaultEnabled, false);
    assert.equal(defMode.status, STATUS.NOT_CHECKED);
    assert.equal(defMode.unjudgedRepos.length, 17);

    const enforced = resolveRequireVerdictsMode(['--require-verdicts'], cov);
    assert.equal(enforced.enabled, true);
    assert.equal(enforced.source, 'cli-flag');
    assert.equal(enforced.status, STATUS.BLOCKED);
    assert.equal(enforced.allowSilentBypass, false);
  });

  it('respects --no-require-verdicts override and fails closed on conflicting flags', () => {
    const full = evaluateCorpusVerdictCoverage(...Object.values(makeFixture(20, 20)));
    const override = resolveRequireVerdictsMode(['--no-require-verdicts'], full);
    assert.equal(override.enabled, false);
    assert.equal(override.defaultEnabled, true);
    assert.equal(override.source, 'cli-override');
    assert.equal(override.status, STATUS.PASSED);

    const conflict = resolveRequireVerdictsMode(['--require-verdicts', '--no-require-verdicts'], full);
    assert.equal(conflict.status, STATUS.BLOCKED);
    assert.equal(conflict.source, 'conflict');
    assert.equal(resolveRequireVerdictsMode(['--require-verdicts'], { status: STATUS.NOT_CHECKED }).status, STATUS.NOT_CHECKED);
  });
});

describe('GT-S.14 loadAndEvaluateCorpusVerdicts — disk I/O and real corpus check', () => {
  it('returns honest NOT CHECKED for missing or malformed JSON files', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s14-'));
    try {
      assert.equal(loadAndEvaluateCorpusVerdicts(tmp).status, STATUS.NOT_CHECKED);
      fs.writeFileSync(path.join(tmp, 'real-world.json'), JSON.stringify({ repos: [{ name: 'a', sha: makeSha(1) }] }));
      const missingV = loadAndEvaluateCorpusVerdicts(tmp);
      assert.equal(missingV.status, STATUS.NOT_CHECKED);
      assert.equal(missingV.totalCount, 1);

      fs.writeFileSync(path.join(tmp, 'verdicts.json'), '{ malformed json');
      assert.equal(loadAndEvaluateCorpusVerdicts(tmp).status, STATUS.NOT_CHECKED);

      const { manifest, verdictsData } = makeFixture(20, 20);
      fs.writeFileSync(path.join(tmp, 'real-world.json'), JSON.stringify(manifest));
      fs.writeFileSync(path.join(tmp, 'verdicts.json'), JSON.stringify(verdictsData));
      const full = loadAndEvaluateCorpusVerdicts(tmp);
      assert.equal(full.status, STATUS.PASSED);
      assert.equal(full.requireVerdictsDefaultReady, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('honestly evaluates the real reliability-corpus directory (20/20 judged)', () => {
    const res = loadAndEvaluateCorpusVerdicts(REAL_CORPUS_DIR);
    const expectedRepos = JSON.parse(fs.readFileSync(path.join(REAL_CORPUS_DIR, 'real-world.json'), 'utf8')).repos.map((r) => r.name);
    assert.equal(res.totalCount, 20);
    assert.equal(res.judgedCount, 20);
    assert.deepEqual(res.judgedRepos, expectedRepos);
    assert.equal(res.missingRepos.length, 0);
    assert.deepEqual(res.invalidVerdicts, []);
    assert.equal(res.status, STATUS.PASSED);
    assert.equal(res.requireVerdictsDefaultReady, true);
  });
});
