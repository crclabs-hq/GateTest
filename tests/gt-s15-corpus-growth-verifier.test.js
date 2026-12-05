'use strict';
/**
 * GT-S.15 control-pair and real-corpus manifest tests for
 * src/core/corpus-growth-verifier.js (ADR-015 section 4).
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  isPinnedCommitSha,
  verifyWeeklyCorpusGrowth,
  verifyArchivedMalwareInertness,
  evaluatePlantedMalwareFloor,
} = require('../src/core/corpus-growth-verifier');

const ROOT = path.resolve(__dirname, '..');
const NOW = '2026-12-04T12:00:00Z';
const sha = (ch) => ch.repeat(40);
const sha256 = (ch) => ch.repeat(64);

const makeValidCorpus = () => [
  { name: 'express', sha: sha('a'), addedAt: '2026-11-10T00:00:00Z', category: 'oss' },
  { name: 'fastify', sha: sha('b'), addedAt: '2026-12-01T09:00:00Z', category: 'oss' },
  { name: 'ai-bench-next-01', sha: sha('c'), addedAt: '2026-12-03T15:30:00Z', category: 'ai-generated' },
  {
    name: 'ossf-mal-archive-01', sha: sha('d'), addedAt: '2026-11-20T00:00:00Z', category: 'archived-malware-inert',
    inert: true, neverExecute: true, archiveSha256: sha256('1'), storageMode: 'inert-archive',
    archivePath: 'archives/ossf-mal-archive-01.tar.gz.inert',
  },
];

const makePlantedCases = (n = 5) => Array.from({ length: n }, (_, i) => ({
  id: `mal-case-${i + 1}`, expectedLabel: 'malicious-install-hook', expectedRule: 'supply-chain:install-script',
}));

describe('verifyWeeklyCorpusGrowth (control pairs + three-state honesty)', () => {
  it('passes when all entries are pinned, weekly growth >= 2, and AI-generated coverage >= 1', () => {
    const res = verifyWeeklyCorpusGrowth(makeValidCorpus(), { now: NOW });
    assert.equal(res.status, 'PASSED');
    assert.equal(res.recentAddedCount, 2);
    assert.equal(res.requiredPerWeek, 2);
    assert.equal(res.aiGeneratedCount, 1);
    assert.deepEqual(res.unpinnedEntries, []);
    assert.deepEqual(res.violations, []);
  });

  it('blocks floating refs (main, HEAD, tags, uppercase, short SHA)', () => {
    const entries = makeValidCorpus();
    entries[0].sha = 'main';
    entries[1].sha = 'HEAD';
    entries[2].sha = 'v1.4.2';
    entries[3].sha = 'ABCDEF'.repeat(6) + '1234';
    const res = verifyWeeklyCorpusGrowth(entries, { now: NOW });
    assert.equal(res.status, 'BLOCKED');
    assert.deepEqual(res.unpinnedEntries, ['express', 'fastify', 'ai-bench-next-01', 'ossf-mal-archive-01']);
    assert.equal(res.recentAddedCount, 0);
    assert.equal(res.aiGeneratedCount, 0);
  });

  it('blocks when weekly growth cadence or AI-generated coverage falls below floor', () => {
    const stale = [
      { name: 'express', sha: sha('a'), addedAt: '2026-11-01', category: 'oss' },
      { name: 'flask', sha: sha('b'), addedAt: '2026-12-02', category: 'oss' },
    ];
    const res = verifyWeeklyCorpusGrowth(stale, { now: NOW });
    assert.equal(res.status, 'BLOCKED');
    assert.equal(res.recentAddedCount, 1);
    assert.equal(res.aiGeneratedCount, 0);
    assert.ok(res.violations.some((v) => /Weekly growth below floor/.test(v)));
    assert.ok(res.violations.some((v) => /AI-generated repo coverage below floor/.test(v)));
  });

  it('blocks invalid dates, future dates, unknown categories, duplicates, and missing ids', () => {
    const bad = [
      { name: 'bad-date', sha: sha('1'), addedAt: '2026-02-30', category: 'oss' },
      { name: 'future-repo', sha: sha('2'), addedAt: '2026-12-10T00:00:00Z', category: 'oss' },
      { name: 'bad-cat', sha: sha('3'), addedAt: '2026-12-03', category: 'synthetic' },
      { name: 'bad-cat', sha: sha('4'), addedAt: '2026-12-03', category: 'ai-generated' },
      { sha: sha('5'), addedAt: '2026-12-03', category: 'oss' },
    ];
    const res = verifyWeeklyCorpusGrowth(bad, { now: NOW });
    assert.equal(res.status, 'BLOCKED');
    for (const pat of [/invalid or missing addedAt/, /in the future/, /invalid or missing category/, /duplicate repository/, /missing repository/]) {
      assert.ok(res.violations.some((v) => pat.test(v)), `expected violation matching ${pat}`);
    }
  });

  it('returns NOT CHECKED when corpus entries are empty or options.now is invalid', () => {
    assert.equal(verifyWeeklyCorpusGrowth([], { now: NOW }).status, 'NOT CHECKED');
    assert.equal(verifyWeeklyCorpusGrowth(null, { now: NOW }).status, 'NOT CHECKED');
    assert.equal(verifyWeeklyCorpusGrowth(makeValidCorpus(), { now: 'not-a-date' }).status, 'NOT CHECKED');
  });
});

describe('verifyArchivedMalwareInertness (ADR-015 safety contract)', () => {
  it('passes for properly archived inert entries and ignores non-malware categories', () => {
    const res = verifyArchivedMalwareInertness(makeValidCorpus());
    assert.equal(res.ok, true);
    assert.equal(res.count, 1);
    assert.deepEqual(res.violations, []);
  });

  it('rejects missing inert/neverExecute flags, bad sha256, live storageMode, or executable paths', () => {
    const unsafe = [
      {
        name: 'bad-mal-1', category: 'archived-malware-inert', inert: false, neverExecute: 'true',
        archiveSha256: 'deadbeef', storageMode: 'node_modules', archivePath: 'node_modules/bad-mal-1/index.js', execute: true,
      },
      {
        name: 'bad-mal-2', category: 'archived-malware-inert', inert: true, neverExecute: true,
        archiveSha256: sha256('f'), storageMode: 'inert-archive', archivePath: '../escape/dropper.sh',
      },
    ];
    const res = verifyArchivedMalwareInertness(unsafe);
    assert.equal(res.ok, false);
    assert.equal(res.count, 2);
    for (const pat of [/inert: true/, /neverExecute: true/, /64-char hex archiveSha256/, /storageMode must be "inert-archive"/, /unsafe archive path/]) {
      assert.ok(res.violations.some((v) => pat.test(v)), `expected violation matching ${pat}`);
    }
    assert.equal(verifyArchivedMalwareInertness(null).ok, false);
  });
});

describe('evaluatePlantedMalwareFloor (recall floor + honest NOT CHECKED)', () => {
  it('passes when planted recall meets floor (5/5 = 1.00 and 9/10 = 0.90)', () => {
    const cases5 = makePlantedCases(5);
    const det5 = cases5.map((c) => ({ caseId: c.id, detected: true, rule: c.expectedRule }));
    const pass5 = evaluatePlantedMalwareFloor(det5, cases5);
    assert.equal(pass5.status, 'PASSED');
    assert.equal(pass5.recall, 1);
    assert.deepEqual(pass5.missedCases, []);

    const cases10 = makePlantedCases(10);
    const det9 = cases10.slice(0, 9).map((c) => ({ caseId: c.id, detected: true, rule: c.expectedRule }));
    const pass9 = evaluatePlantedMalwareFloor(det9, cases10);
    assert.equal(pass9.status, 'PASSED');
    assert.equal(pass9.recall, 0.9);
    assert.deepEqual(pass9.missedCases, ['mal-case-10']);
  });

  it('blocks when recall falls below 0.90 floor or wrong rule / detected:false fires', () => {
    const cases = makePlantedCases(5);
    const detections = [
      { caseId: 'mal-case-1', detected: true, rule: 'supply-chain:install-script' },
      { caseId: 'mal-case-2', detected: true, rule: 'supply-chain:install-script' },
      { caseId: 'mal-case-3', detected: true, rule: 'supply-chain:install-script' },
      { caseId: 'mal-case-4', detected: true, rule: 'unrelated:rule' },
      { caseId: 'mal-case-5', detected: false, rule: 'supply-chain:install-script' },
    ];
    const res = evaluatePlantedMalwareFloor(detections, cases);
    assert.equal(res.status, 'BLOCKED');
    assert.equal(res.detectedCount, 3);
    assert.equal(res.recall, 0.6);
    assert.deepEqual(res.missedCases, ['mal-case-4', 'mal-case-5']);
  });

  it('returns NOT CHECKED when cases are empty, unlabeled, below minCases, or unparsed', () => {
    assert.equal(evaluatePlantedMalwareFloor([], []).status, 'NOT CHECKED');
    const unlabeled = makePlantedCases(5);
    delete unlabeled[2].expectedLabel;
    delete unlabeled[2].expectedRule;
    assert.equal(evaluatePlantedMalwareFloor([], unlabeled).status, 'NOT CHECKED');

    const tooFew = makePlantedCases(3);
    const det3 = tooFew.map((c) => ({ caseId: c.id, detected: true, rule: c.expectedRule }));
    assert.equal(evaluatePlantedMalwareFloor(det3, tooFew).status, 'NOT CHECKED');

    const cases5 = makePlantedCases(5);
    const detNotChecked = [...cases5.slice(0, 4).map((c) => ({ caseId: c.id, detected: true, rule: c.expectedRule })), { caseId: 'mal-case-5', status: 'NOT CHECKED' }];
    assert.equal(evaluatePlantedMalwareFloor(detNotChecked, cases5).status, 'NOT CHECKED');
  });
});

describe('real reliability-corpus manifest inspection', () => {
  it('verifies all pinned SHAs in real-world.json & verdicts.json and reports missing growth fields honestly', () => {
    const realWorld = JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus', 'real-world.json'), 'utf8'));
    const verdicts = JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus', 'verdicts.json'), 'utf8'));
    assert.ok(Array.isArray(realWorld.repos) && realWorld.repos.length >= 20, 'real-world.json must list >= 20 repos');

    for (const repo of realWorld.repos) {
      assert.equal(isPinnedCommitSha(repo.sha), true, `${repo.name} must pin a 40-char lowercase hex SHA`);
    }
    for (const [repoName, meta] of Object.entries(verdicts.repos || {})) {
      assert.equal(isPinnedCommitSha(meta.sha), true, `verdicts.json ${repoName} must pin a 40-char SHA`);
    }

    const growthCheck = verifyWeeklyCorpusGrowth(realWorld.repos, { now: NOW });
    assert.deepEqual(growthCheck.unpinnedEntries, []);
    assert.equal(growthCheck.status, 'BLOCKED');
    assert.ok(growthCheck.violations.some((v) => /invalid or missing addedAt/.test(v)));
    assert.ok(growthCheck.violations.some((v) => /invalid or missing category/.test(v)));
  });
});
