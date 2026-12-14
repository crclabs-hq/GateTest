'use strict';

/** GT-F.320 regression & proof tests: 15-repo holdout proof + tuning-refusal & <=5-cap control pairs. */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'gt-f320-weekly-holdout-2026-12-14.json');
const TUNING_PATH = path.join(ROOT, 'reliability-corpus', 'real-world.json');
const EARLIER_PATHS = ['a', 'b'].map((k) => path.join(ROOT, 'docs', 'precision', `holdout-${k}-2026-11-25-detail.json`));
const { normalizeRepoKey, validateWeeklyHoldoutManifest, sampleHoldoutFindings } = require('../src/core/weekly-holdout-job');
const { validateList } = require('../scripts/lib/holdout-list');
const { buildHoldoutSample, main: holdoutMain } = require('../scripts/holdout-scan');

const HEX40_RE = /^[0-9a-f]{40}$/;
const GH_URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const hex40 = (ch, idx = 0) => `${String(idx).padStart(4, '0')}${String(ch).repeat(36)}`.slice(0, 40);

function withTmpDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('GT-F.320 dated 12+ repo weekly unseen-holdout proof artifact', () => {
  const raw = fs.readFileSync(PROOF_PATH, 'utf8');
  const proof = JSON.parse(raw);

  it('records >= 12 distinct real pinned unseen repos completed in under 10 minutes', () => {
    assert.ok(!Number.isNaN(Date.parse(proof.generatedAt)), 'valid ISO generatedAt');
    assert.ok(Number.isInteger(proof.elapsedMs) && proof.elapsedMs > 0 && proof.elapsedMs < 600000, `elapsedMs ${proof.elapsedMs} must be < 600000`);
    assert.ok(Number.isInteger(proof.repoCount) && proof.repoCount >= 12, `repoCount ${proof.repoCount} >= 12`);
    assert.equal(proof.repos.length, proof.repoCount);

    const tuning = JSON.parse(fs.readFileSync(TUNING_PATH, 'utf8')).repos;
    const forbidden = new Set(tuning.map((r) => normalizeRepoKey(r.url || r.name)));
    for (const p of EARLIER_PATHS) {
      const doc = JSON.parse(fs.readFileSync(p, 'utf8'));
      for (const f of doc.findings || []) if (f && f.repo) forbidden.add(normalizeRepoKey(f.repo));
    }

    const ids = new Set();
    const shas = new Set();
    for (const r of proof.repos) {
      assert.equal(r.status, 'scanned', `${r.id} must be scanned`);
      assert.match(r.url, GH_URL_RE, `${r.id} canonical GitHub URL`);
      assert.match(r.sha, HEX40_RE, `${r.id} full 40-hex SHA`);
      assert.ok(Number.isInteger(r.blockingTotal) && r.blockingTotal >= 0);
      assert.ok(Number.isInteger(r.unparsedFiles) && r.unparsedFiles >= 0);
      assert.equal(forbidden.has(normalizeRepoKey(r.url)), false, `${r.id} must not overlap tuning or earlier holdout`);
      assert.equal(forbidden.has(normalizeRepoKey(r.id)), false, `${r.id} key must not overlap tuning`);
      ids.add(r.id);
      shas.add(r.sha);
    }
    assert.equal(ids.size, proof.repoCount, 'all repos must be distinct');
    assert.equal(shas.size, proof.repoCount, 'all pinned SHAs must be distinct');
    for (const line of raw.split('\n')) {
      const m = line.match(/[0-9a-f]{40}/g) || [];
      if (m.length) assert.ok(m.length === 1 && line.length < 90, `SHA must sit on its own short line: ${line.slice(0, 60)}`);
    }
  });

  it('enforces <= 5 sampled blocking findings per repo per rule and honest three-state fields', () => {
    assert.ok(Number.isInteger(proof.maxPerRepoPerRule) && proof.maxPerRepoPerRule <= 5);
    assert.ok(Array.isArray(proof.sampledBlockingFindings) && proof.sampledBlockingFindings.length > 0, 'must report real blocking findings (anti-deaf-scanner)');
    assert.deepEqual(proof.sampledBlockingFindings, proof.sampled);

    const perRepoRule = new Map();
    for (const f of proof.sampledBlockingFindings) {
      const k = `${f.repo}\u0000${f.rule}`;
      perRepoRule.set(k, (perRepoRule.get(k) || 0) + 1);
      assert.ok(perRepoRule.get(k) <= 5, `cap violated for ${f.repo} / ${f.rule}`);
      assert.match(f.commit, HEX40_RE);
      assert.ok(f.file && f.rule && f.repo);
    }

    const sumBlocking = proof.repos.reduce((a, r) => a + r.blockingTotal, 0);
    const sumUnparsed = proof.repos.reduce((a, r) => a + r.unparsedFiles, 0);
    assert.equal(proof.blockingTotal, sumBlocking);
    assert.equal(proof.unparsedFiles, sumUnparsed);
    assert.equal(proof.status, proof.unparsedFiles > 0 ? 'NOT CHECKED' : 'PASSED');
    assert.equal(proof.completeCoverage, proof.unparsedFiles === 0);
  });
});

describe('GT-F.320 control pairs: tuning refusal & deterministic <=5 per-repo-per-rule cap', () => {
  const cleanManifest = {
    week: '2026-W51', seed: 'adr034-2026-W51-control', retired: [],
    repos: [
      { id: 'unseen_one', url: 'https://github.com/unseen/one', sha: hex40('1', 1), language: 'js-ts', why: 'unseen control 1' },
      { id: 'unseen_two', url: 'https://github.com/unseen/two', sha: hex40('2', 2), language: 'python', why: 'unseen control 2' },
      { id: 'unseen_three', url: 'https://github.com/unseen/three', sha: hex40('3', 3), language: 'go', why: 'unseen control 3' },
      { id: 'unseen_four', url: 'https://github.com/unseen/four', sha: hex40('4', 4), language: 'java', why: 'unseen control 4' },
      { id: 'unseen_five', url: 'https://github.com/unseen/five', sha: hex40('5', 5), language: 'terraform', why: 'unseen control 5' },
    ],
  };

  it('refuses EVERY tuning repository in reliability-corpus/real-world.json while accepting unseen pinned repos', () => {
    const tuningRepos = JSON.parse(fs.readFileSync(TUNING_PATH, 'utf8')).repos;
    assert.ok(tuningRepos.length >= 12);
    assert.deepEqual(validateList(cleanManifest, { strict: true }), []);

    for (const tr of tuningRepos) {
      const cleanUrl = tr.url.replace(/\.git$/, '');
      const id = cleanUrl.replace('https://github.com/', '').replace('/', '_');
      const poisoned = { ...cleanManifest, repos: [{ id, url: cleanUrl, sha: tr.sha, language: 'js-ts', why: 'planted tuning repo' }, ...cleanManifest.repos.slice(1)] };
      const errs = validateList(poisoned, { strict: true });
      assert.ok(errs.some((e) => e.includes('TUNING_CONTAMINATION')), `expected refusal for tuning repo ${tr.name}`);
      const direct = validateWeeklyHoldoutManifest(poisoned, { seenTuningRepos: [tr.url] });
      assert.equal(direct.status, 'BLOCKED');
      assert.ok(direct.violations.some((v) => v.code === 'TUNING_CONTAMINATION'));
    }

    withTmpDir('gt-f320-cli-', (tmp) => {
      const okFile = path.join(tmp, 'clean.json');
      const badFile = path.join(tmp, 'tuning.json');
      const tr0 = tuningRepos[0];
      const url0 = tr0.url.replace(/\.git$/, '');
      const poisoned = { ...cleanManifest, repos: [{ id: url0.replace('https://github.com/', '').replace('/', '_'), url: url0, sha: tr0.sha, language: 'js-ts', why: 'tuning' }, ...cleanManifest.repos.slice(1)] };
      fs.writeFileSync(okFile, JSON.stringify(cleanManifest));
      fs.writeFileSync(badFile, JSON.stringify(poisoned));
      assert.equal(holdoutMain(['--list', okFile, '--dry-run', '--strict-manifest']), 0);
      assert.throws(() => holdoutMain(['--list', badFile, '--dry-run', '--strict-manifest']), /TUNING_CONTAMINATION/);
    });
  });

  it('deterministically caps >5 findings for one rule in one repo at 5 while preserving other repos', () => {
    const findings = [
      ...Array.from({ length: 12 }, (_, i) => ({ ruleId: 'sec:sqli', repo: 'acme_noisy', commit: hex40('a', 1), file: `src/q${i + 1}.js`, line: i + 1, severity: 'error' })),
      ...Array.from({ length: 3 }, (_, i) => ({ ruleId: 'sec:sqli', repo: 'acme_clean', commit: hex40('b', 2), file: `src/r${i + 1}.js`, line: i + 1, severity: 'error' })),
    ];

    const a = sampleHoldoutFindings({ findings, seed: 'w51-cap', maxPerRule: 60, maxPerRepoPerRule: 5, maxTotal: 60 });
    const b = sampleHoldoutFindings({ findings: [...findings].reverse(), seed: 'w51-cap', maxPerRule: 60, maxPerRepoPerRule: 5, maxTotal: 60 });
    assert.equal(a.status, 'PASSED');
    assert.equal(a.maxPerRepoPerRule, 5);
    assert.deepEqual(a.sampled, b.sampled);
    assert.equal(a.sampled.filter((x) => x.repo === 'acme_noisy').length, 5);
    assert.equal(a.sampled.filter((x) => x.repo === 'acme_clean').length, 3);
    assert.equal(sampleHoldoutFindings({ findings, seed: 'w51-cap', maxPerRepoPerRule: 0 }).status, 'NOT CHECKED');

    const built = buildHoldoutSample({ list: { week: '2026-W51', seed: 'w51-cap' }, findings, maxPerRule: 60, maxPerRepoPerRule: 5, maxTotal: 60, elapsedMs: 1234 });
    assert.equal(built.elapsedMs, 1234);
    assert.equal(built.sampledBlockingFindings.filter((x) => x.repo === 'acme_noisy').length, 5);
  });
});
