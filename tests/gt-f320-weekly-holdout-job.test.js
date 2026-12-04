'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { HOLDOUT_MANIFEST_REL, validateWeeklyHoldoutManifest, sampleHoldoutFindings, auditRepoHoldoutState } = require('../src/core/weekly-holdout-job');

const ROOT = path.join(__dirname, '..');
const hex40 = (ch) => String(ch).repeat(40).slice(0, 40);

function makeValidManifest(overrides = {}) {
  return {
    week: '2026-W50',
    seed: 'adr034-2026-W50-v1',
    retired: [],
    repos: [
      { url: 'https://github.com/acme/alpha', sha: hex40('1'), license: 'MIT', language: 'js-ts' },
      { url: 'https://github.com/acme/beta', sha: hex40('2'), license: 'Apache-2.0', language: 'python' },
      { url: 'https://github.com/acme/gamma', sha: hex40('3'), provenance: 'OpenSSF top Go module', language: 'go' },
      { url: 'https://github.com/acme/delta', sha: hex40('4'), license: 'BSD-3-Clause', language: 'java' },
      { url: 'https://github.com/acme/epsilon', sha: hex40('5'), license: 'MIT', language: 'terraform' },
    ],
    ...overrides,
  };
}

describe('GT-F.320 validateWeeklyHoldoutManifest (control pairs)', () => {
  it('PASSED: accepts a clean unseen weekly manifest with pinned 40-hex SHAs', () => {
    const res = validateWeeklyHoldoutManifest(makeValidManifest(), {
      seenTuningRepos: ['https://github.com/expressjs/express.git', 'pallets/flask'],
      previousWeekRepos: ['https://github.com/prettier/prettier'],
    });
    assert.equal(res.status, 'PASSED');
    assert.equal(res.valid, true);
    assert.equal(res.week, '2026-W50');
    assert.equal(res.repoCount, 5);
    assert.deepEqual(res.violations, []);
  });

  it('BLOCKED (TUNING_CONTAMINATION): rejects any repo overlapping seenTuningRepos', () => {
    const res = validateWeeklyHoldoutManifest(makeValidManifest(), { seenTuningRepos: ['https://github.com/acme/beta.git'] });
    assert.equal(res.status, 'BLOCKED');
    assert.equal(res.valid, false);
    assert.ok(res.violations.some((v) => v.code === 'TUNING_CONTAMINATION' && v.repo === 'acme_beta'));
  });

  it('BLOCKED (UNPINNED_SHA): rejects floating refs (main, HEAD) and short SHAs', () => {
    const manifest = makeValidManifest();
    manifest.repos[0] = { ...manifest.repos[0], sha: 'main' };
    manifest.repos[1] = { ...manifest.repos[1], sha: 'HEAD' };
    manifest.repos[2] = { ...manifest.repos[2], sha: 'deadbeef' };
    const res = validateWeeklyHoldoutManifest(manifest);
    assert.equal(res.status, 'BLOCKED');
    const unpinned = res.violations.filter((v) => v.code === 'UNPINNED_SHA');
    assert.equal(unpinned.length, 3);
  });

  it('BLOCKED (STALE_WEEKLY_REPO): flags repeated repos across consecutive weeks or retired pool', () => {
    const res = validateWeeklyHoldoutManifest(makeValidManifest({ retired: ['acme/delta'] }), { previousWeekRepos: ['https://github.com/acme/gamma'] });
    assert.equal(res.status, 'BLOCKED');
    const stale = res.violations.filter((v) => v.code === 'STALE_WEEKLY_REPO').map((v) => v.repo).sort();
    assert.deepEqual(stale, ['acme_delta', 'acme_gamma']);
  });

  it('BLOCKED: enforces ISO week, non-empty seed, provenance, language, and minRepos', () => {
    const bad = makeValidManifest({ week: '2026-W99', seed: '   ' });
    bad.repos = [
      { url: 'https://github.com/acme/alpha', sha: hex40('1'), language: '' },
      { url: 'not-a-url', sha: hex40('2'), license: 'MIT', language: 'go' },
    ];
    const res = validateWeeklyHoldoutManifest(bad);
    const codes = new Set(res.violations.map((v) => v.code));
    assert.equal(res.status, 'BLOCKED');
    for (const c of ['INVALID_WEEK', 'MISSING_SEED', 'INSUFFICIENT_REPOS', 'MISSING_PROVENANCE', 'MISSING_LANGUAGE', 'INVALID_REPO_ID']) {
      assert.ok(codes.has(c), `expected ${c}`);
    }
  });

  it('NOT CHECKED: returns honest NOT CHECKED for null or malformed manifests', () => {
    for (const bad of [null, undefined, 'invalid', [], { week: '2026-W50' }]) {
      const res = validateWeeklyHoldoutManifest(bad);
      assert.equal(res.status, 'NOT CHECKED');
      assert.equal(res.valid, false);
      assert.equal(res.violations[0].code, 'MALFORMED_MANIFEST');
    }
  });
});

describe('GT-F.320 sampleHoldoutFindings (deterministic stratified sampling)', () => {
  function makeFindings() {
    const out = [];
    for (const ruleId of ['sec:sqli', 'sec:xss', 'sec:cmdi']) {
      for (let i = 1; i <= 8; i += 1) {
        out.push({ ruleId, repo: `acme/repo-${(i % 4) + 1}`, commit: hex40(String((i % 9) + 1)), file: `src/handler-${i}.js`, line: 10 * i, severity: 'error' });
      }
    }
    return out;
  }

  it('is deterministic across repeated calls and input order permutations, preserving provenance', () => {
    const findings = makeFindings();
    const a = sampleHoldoutFindings({ findings, seed: '2026-W50-seed', maxPerRule: 4, maxTotal: 10 });
    const b = sampleHoldoutFindings({ findings: [...findings].reverse(), seed: '2026-W50-seed', maxPerRule: 4, maxTotal: 10 });
    assert.equal(a.status, 'PASSED');
    assert.equal(a.completeCoverage, true);
    assert.equal(a.unparsedFiles, 0);
    assert.equal(a.sampled.length, 10);
    assert.deepEqual(a.sampled, b.sampled);
    for (const rule of ['sec:sqli', 'sec:xss', 'sec:cmdi']) {
      assert.ok(a.byRule[rule] >= 3 && a.byRule[rule] <= 4, `stratified count for ${rule}`);
    }
    for (const item of a.sampled) {
      assert.ok(item.rule && item.repo && item.file && Number.isInteger(item.line) && item.commit.length === 40);
    }
  });

  it('NOT CHECKED: refuses PASSED status when unparsedFiles > 0 while surfacing unparsed count', () => {
    const res = sampleHoldoutFindings({ findings: makeFindings(), seed: '2026-W50-seed', maxPerRule: 3, maxTotal: 6, unparsedFiles: 4 });
    assert.equal(res.status, 'NOT CHECKED');
    assert.equal(res.completeCoverage, false);
    assert.equal(res.unparsedFiles, 4);
    assert.match(res.reason, /4 unparsed/);
    assert.equal(res.sampled.length, 6);
  });

  it('NOT CHECKED: refuses invalid inputs (missing seed or non-array findings)', () => {
    assert.equal(sampleHoldoutFindings({ findings: [], seed: '' }).status, 'NOT CHECKED');
    assert.equal(sampleHoldoutFindings({ findings: null, seed: 'ok' }).status, 'NOT CHECKED');
    assert.equal(sampleHoldoutFindings({ findings: [], seed: 'ok', unparsedFiles: -1 }).status, 'NOT CHECKED');
  });
});

describe('GT-F.320 auditRepoHoldoutState (real repo & control pairs)', () => {
  it('audits the current repository root read-only with honest three-state reporting', () => {
    const audit = auditRepoHoldoutState(ROOT);
    assert.equal(audit.manifestPath, HOLDOUT_MANIFEST_REL);
    assert.equal(audit.week, '2026-W49');
    assert.equal(audit.repoCount, 30);
    assert.ok(audit.seenTuningRepoCount >= 10);
    assert.equal(audit.checks.validWeek, true);
    assert.equal(audit.checks.allPinnedSha, true);
    assert.equal(audit.checks.zeroTuningContamination, true);
    assert.equal(audit.checks.freshVsPreviousWeeks, true);
    assert.ok(['PASSED', 'BLOCKED'].includes(audit.status));
  });

  it('returns NOT CHECKED when manifest is absent or corrupt, and PASSED when complete', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f320-'));
    try {
      const absent = auditRepoHoldoutState(tmp);
      assert.equal(absent.status, 'NOT CHECKED');
      assert.equal(absent.violations[0].code, 'MANIFEST_ABSENT');

      const manifestFile = path.join(tmp, HOLDOUT_MANIFEST_REL);
      fs.mkdirSync(path.dirname(manifestFile), { recursive: true });
      fs.writeFileSync(manifestFile, '{ bad json', 'utf8');
      const corrupt = auditRepoHoldoutState(tmp);
      assert.equal(corrupt.status, 'NOT CHECKED');
      assert.equal(corrupt.violations[0].code, 'MALFORMED_MANIFEST');

      fs.writeFileSync(manifestFile, JSON.stringify(makeValidManifest(), null, 2), 'utf8');
      const clean = auditRepoHoldoutState(tmp);
      assert.equal(clean.status, 'PASSED');
      assert.equal(clean.valid, true);
      assert.equal(clean.repoCount, 5);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
