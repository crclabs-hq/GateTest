'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { minDistinctRepos } = require('../src/core/rule-standing');

const ROOT = path.join(__dirname, '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const normSlug = (s) => {
  const m = String(s || '').match(/github\.com\/([^/\s#?]+\/[^/\s#?]+?)(?:\.git)?(?:[/?#]|$)/i);
  return (m ? m[1] : String(s || '')).trim().toLowerCase();
};

const PROMOTED = [
  'php:eval',
  'web-headers:cors-wildcard-with-credentials',
];

describe('Wave 50 (P2.1ax / GT-F.320) — promote php:eval & web-headers:cors-wildcard-with-credentials (102 -> 104 proven)', () => {
  it('promotes php:eval and web-headers:cors-wildcard-with-credentials to proven (>= 104) with byte-synced ledgers and preserved prior FPs', () => {
    const webRaw = fs.readFileSync(path.join(ROOT, 'website/app/data/rule-standing.json'), 'utf8');
    assert.equal(fs.readFileSync(path.join(ROOT, 'lib/rule-standing.json'), 'utf8'), webRaw);
    assert.ok(!webRaw.includes('(undefined)'), 'rule-standing.json must not contain (undefined) provenance');
    const ledger = JSON.parse(webRaw);
    assert.ok(ledger.counts.proven >= 104, `expected >= 104 proven rules, got ${ledger.counts.proven}`);

    const phpEval = ledger.rules.find((r) => r.ruleId === 'php:eval');
    assert.ok(
      phpEval && phpEval.standing === 'proven' && phpEval.controlPair === true
      && phpEval.n >= 165 && phpEval.lowerBound >= 0.95 && phpEval.fp >= 2
      && phpEval.distinctRepos >= Math.max(100, minDistinctRepos(phpEval.tp)),
      `php:eval failed standing bar: ${JSON.stringify(phpEval)}`,
    );
    assert.ok(phpEval.judged?.some((j) => j.source === 'holdout-w49-2026-11-30' && j.falsePositive >= 1));
    assert.ok(phpEval.judged?.some((j) => j.source === 'p2-1ax-real-world-oss-2026-12-14' && j.judgedOn === '2026-12-14'));

    const cors = ledger.rules.find((r) => r.ruleId === 'web-headers:cors-wildcard-with-credentials');
    assert.ok(
      cors && cors.standing === 'proven' && cors.controlPair === true
      && cors.n >= 158 && cors.lowerBound >= 0.95 && cors.fp >= 2
      && cors.distinctRepos >= Math.max(130, minDistinctRepos(cors.tp)),
      `web-headers:cors-wildcard-with-credentials failed standing bar: ${JSON.stringify(cors)}`,
    );
    assert.ok(cors.judged?.some((j) => j.source === 'holdout-w49-2026-11-30' && j.falsePositive >= 1));
    assert.ok(cors.judged?.some((j) => j.source === 'p2-1ax-real-world-oss-2026-12-14' && j.falsePositive >= 1));

    const rustUnimpl = ledger.rules.find((r) => r.ruleId === 'rust:unimplemented');
    assert.ok(rustUnimpl && rustUnimpl.standing !== 'proven', 'rust:unimplemented must stay honestly held at warning');
  });

  it('enforces zero holdout/real-world/prior-wave overlap, 1 repo/owner, <= 2 TP per (rule, repo), pinned 40-hex SHAs, dual-judge kappa, and clean negative controls', () => {
    const vDoc = readJson('reliability-corpus/verdicts/p2-1ax-real-world-oss-2026-12-14.json');
    const pDoc = readJson('docs/proofs/p2-1ax-real-world-oss-2026-12-14.json');
    const holdoutSet = new Set((readJson('reliability-corpus/holdout/list.json').repos || []).map((r) => normSlug(r.url || r.repo || r)));
    const rwSet = new Set((readJson('reliability-corpus/real-world.json').repos || []).map((r) => normSlug(r.url || r.repo || r.name)));

    assert.equal(vDoc.schemaVersion, 2);
    assert.equal(vDoc.id, 'p2-1ax-real-world-oss-2026-12-14');
    assert.equal(vDoc.source?.kind, 'real-world-oss');
    assert.equal(vDoc.source?.judgedOn, '2026-12-14');
    assert.equal(vDoc.source?.cohensKappa, 1);
    assert.deepEqual(vDoc.apply, PROMOTED);

    const tpPerRuleRepo = new Map();
    let fpCount = 0;
    for (const v of vDoc.verdicts) {
      const slug = normSlug(v.repo);
      assert.ok(!holdoutSet.has(slug) && !rwSet.has(slug), `corpus overlap: ${v.repo}`);
      if (v.verdict === 'real' || v.verdict === 'acceptable') {
        const next = (tpPerRuleRepo.get(`${v.rule}\0${slug}`) || 0) + 1;
        assert.ok(next <= 2, `ADR-034 per-repo TP cap exceeded: ${v.rule} @ ${v.repo}`);
        tpPerRuleRepo.set(`${v.rule}\0${slug}`, next);
      } else if (v.verdict === 'false-positive') {
        fpCount += 1;
      }
    }
    assert.ok(fpCount >= 1, 'honest Wave 50 false positive (outbound https.request CORS header) must be preserved');

    assert.equal(pDoc.dualJudge?.cohensKappa, 1);
    assert.equal(pDoc.dualJudge?.unparsedFiles, 0);
    assert.ok(pDoc.negativeControls?.cleanRepos >= 16 && pDoc.negativeControls.falseBlocks === 0 && pDoc.negativeControls.unparsedFiles === 0);
    assert.equal(pDoc.negativeControlRepos.length, pDoc.negativeControls.cleanRepos);
    assert.ok(Array.isArray(pDoc.repositories) && pDoc.repositories.length >= 100);

    const owners = new Set();
    for (const r of [...pDoc.repositories, ...pDoc.negativeControlRepos]) {
      const slug = normSlug(r.url || r.slug);
      assert.ok(/^https:\/\/github\.com\/[^/]+\/[^/]+$/.test(r.url) && /^[0-9a-f]{40}$/.test(r.sha), `bad pinned repo: ${r.slug}`);
      assert.ok(!holdoutSet.has(slug) && !rwSet.has(slug), `corpus overlap: ${r.slug}`);
      const owner = slug.split('/')[0];
      assert.ok(!owners.has(owner), `duplicate owner in Wave 50: ${owner}`);
      owners.add(owner);
    }
  });
});
