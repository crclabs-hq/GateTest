'use strict';

// =============================================================================
// The 2026-11-30 holdout measurement (docs/proofs/holdout-precision-2026-11-30.json)
// is the baseline for exit gate 3. Its numbers are DERIVED from its own judged
// findings, so a hand-edited table fails here (Doctrine 7); its repositories are
// from the unseen list and from none of the sets we tuned on (ADR-034 section 7).
// Control pair: a table recomputed from the findings must equal the committed
// one, and a repository that is in the tuned corpus must be refused.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const proof = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'proofs', 'holdout-precision-2026-11-30.json'), 'utf8'));
const list = JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json'), 'utf8'));
const tuned = JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus', 'real-world.json'), 'utf8'));

const family = (r) => r.replace(/^(cve-feed|security:npm-audit|import-cycle:cycle):.*/, '$1');
// a group is one repo + rule + verdict + reason, with every site it covers
const tuple = (groups) => {
  const t = {};
  for (const g of groups) {
    const k = family(g.rule);
    t[k] = t[k] || { judged: 0, true: 0, debatable: 0, false: 0 };
    t[k].judged += g.sites.length;
    t[k][g.verdict] += g.sites.length;
  }
  return t;
};
const SITES = proof.findings.reduce((n, g) => n + g.sites.length, 0);

describe('the holdout precision table is derived from its judged findings', () => {
  it('every rule row equals the recount of its findings, and precision is true over judged', () => {
    const t = tuple(proof.findings);
    assert.equal(proof.rules.length, Object.keys(t).length);
    for (const r of proof.rules) {
      const c = t[r.rule];
      assert.ok(c, `${r.rule} has findings`);
      assert.deepEqual({ judged: r.judged, true: r.true, debatable: r.debatable, false: r.false }, c, r.rule);
      assert.equal(r.precision, Math.round((c.true / c.judged) * 10000) / 10000, r.rule);
      assert.equal(r.maySeeBlock, c.true / c.judged >= 0.95, r.rule);
    }
  });

  it('the overall figures are the sum of the findings', () => {
    const n = SITES;
    const tr = proof.findings.filter((g) => g.verdict === 'true').reduce((a, g) => a + g.sites.length, 0);
    assert.equal(proof.overall.blockingFindingsJudged, n);
    assert.equal(proof.overall.true, tr);
    assert.equal(proof.overall.falsePositiveRate, Math.round(((n - tr) / n) * 10000) / 10000);
  });

  it('every finding names a file or a reason and a verdict from the closed set', () => {
    for (const f of proof.findings) {
      assert.ok(['true', 'debatable', 'false'].includes(f.verdict));
      assert.ok(Array.isArray(f.sites) && f.sites.length > 0, `${f.rule} has sites`);
      assert.ok(f.reason && f.reason.length > 10, `${f.rule} has a reason`);
    }
  });
});

describe('the holdout repositories are unseen', () => {
  it('twenty repositories, each in the unseen list at its pinned commit', () => {
    assert.equal(proof.repos.length, 20);
    assert.equal(new Set(proof.repos.map((r) => r.id)).size, 20);
    for (const r of proof.repos) {
      const l = list.repos.find((x) => x.id === r.id);
      assert.ok(l, `${r.id} is in the unseen list`);
      assert.equal(r.sha, l.sha);
      assert.equal(r.scan, 'scanned');
    }
  });

  it('none is in the tuned real-world corpus or the retired pool (control: a tuned repository is refused)', () => {
    const normUrl = (u) => u.replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase();
    const tunedUrls = new Set(tuned.repos.map((r) => normUrl(r.url)));
    const retired = new Set(list.retired || []);
    for (const r of proof.repos) {
      assert.ok(!tunedUrls.has(normUrl(r.url)), `${r.id} was tuned on`);
      assert.ok(!retired.has(r.id), `${r.id} is retired`);
    }
    assert.ok(tunedUrls.has(normUrl('https://github.com/expressjs/express.git/')), 'positive control: the tuned set is read');
  });

  it('every finding belongs to one of the twenty', () => {
    const ids = new Set(proof.repos.map((r) => r.id));
    for (const f of proof.findings) assert.ok(ids.has(f.repo), f.repo);
  });
});
