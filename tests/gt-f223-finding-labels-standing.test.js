'use strict';
// Control-pair tests for ADR-025 finding-label loop (GT-F.223).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  signLabelBatch, verifySignedLabelBatch,
  aggregateFieldPrecision, buildFalsePositiveFixQueue,
} = require('../src/core/finding-labels-standing');

const SECRET = 'gt-f223-unit-test-hmac-secret-key';
const SHA = 'a'.repeat(40);
const fid = (seed) => `f1_${crypto.createHash('sha256').update(String(seed)).digest('hex').slice(0, 32)}`;

const makeLabel = (idx, overrides = {}) => ({
  findingId: fid(`label-${idx}`),
  ruleId: 'quality:unused-helper',
  verdict: 'fp',
  evidence: 'gatetestignore',
  orgId: `org-${idx}`,
  ...overrides,
});

const makeSignedBatch = (labels, overrides = {}) => signLabelBatch(
  { repo: 'acme/app', prNumber: 12, mergeSha: SHA, labels, ...overrides },
  SECRET,
);

describe('Control 1: signed batch verification (fail-closed)', () => {
  it('valid signed batch verifies; tampered payload or bad/missing sig rejects', () => {
    const validBatch = makeSignedBatch([
      makeLabel(1, { verdict: 'tp', evidence: 'fix-touched-line', orgId: 'org-alpha' }),
      makeLabel(2, { verdict: 'fp', evidence: 'inline-marker:secrets-ok', orgId: 'org-alpha' }),
    ]);
    const ok = verifySignedLabelBatch(validBatch, { secret: SECRET });
    assert.equal(ok.ok, true);
    assert.equal(ok.status, 'verified');
    assert.equal(ok.batch.labels.length, 2);

    const tampered = verifySignedLabelBatch({ ...validBatch, prNumber: 999 }, { secret: SECRET });
    assert.equal(tampered.ok, false);
    assert.equal(tampered.reason, 'invalid_signature');

    const badSig = verifySignedLabelBatch({ ...validBatch, signature: `sha256=${'0'.repeat(64)}` }, { secret: SECRET });
    assert.equal(badSig.ok, false);
    assert.equal(badSig.reason, 'invalid_signature');

    const noSig = { ...validBatch };
    delete noSig.signature;
    assert.equal(verifySignedLabelBatch(noSig, { secret: SECRET }).reason, 'missing_signature');
    assert.equal(verifySignedLabelBatch(validBatch, { secret: '' }).reason, 'missing_secret');
  });

  it('rejects malformed entries, pairing mismatch, unknown markers, and throwing verifier', () => {
    const badPair = makeSignedBatch([makeLabel(3, { verdict: 'tp', evidence: 'gatetestignore' })]);
    assert.equal(verifySignedLabelBatch(badPair, { secret: SECRET }).reason, 'malformed_entries');

    const badMarker = makeSignedBatch([makeLabel(4, { verdict: 'fp', evidence: 'inline-marker:fabricated-marker' })]);
    assert.equal(verifySignedLabelBatch(badMarker, { secret: SECRET }).ok, false);

    const custom = makeSignedBatch([makeLabel(5, { verdict: 'unsure', evidence: 'triage-ambiguous' })]);
    assert.equal(verifySignedLabelBatch(custom, { verifyHmac: () => true }).ok, true);
    const errRes = verifySignedLabelBatch(custom, { verifyHmac: () => { throw new Error('boom'); } });
    assert.equal(errRes.ok, false);
    assert.match(errRes.reason, /^signature_verifier_error/);
  });
});

describe('Control 2: demote-only invariant, unsure conservatism, and org-floor guard', () => {
  it('noisy 5+ org rule demotes; 50 FP from 1 org holds; high-precision never promotes', () => {
    const noisyBatches = Array.from({ length: 6 }, (_, i) => verifySignedLabelBatch(makeSignedBatch([
      makeLabel(`na-${i}`, { ruleId: 'lint:noisy-style', verdict: 'fp', evidence: 'gatetestignore', orgId: `org-${i}` }),
      makeLabel(`nb-${i}`, { ruleId: 'lint:noisy-style', verdict: 'tp', evidence: 'fix-touched-line', orgId: `org-${i}` }),
    ], { repo: `org-${i}/svc`, prNumber: i + 1 }), { secret: SECRET }));

    const poisonedLabels = Array.from({ length: 50 }, (_, i) => makeLabel(`p-${i}`, {
      ruleId: 'lint:targeted-rule', verdict: 'fp', evidence: 'gatetestignore', orgId: 'single-attacker-org',
    }));
    const poisonedBatch = verifySignedLabelBatch(makeSignedBatch(poisonedLabels, { repo: 'attacker/flood', prNumber: 77 }), { secret: SECRET });

    const cleanBatches = Array.from({ length: 8 }, (_, o) => verifySignedLabelBatch(makeSignedBatch(
      Array.from({ length: 10 }, (_, j) => makeLabel(`c-${o}-${j}`, {
        ruleId: 'quality:clean-advisory', verdict: 'tp', evidence: 'fix-touched-line', orgId: `clean-org-${o}`,
      })),
      { repo: `clean-org-${o}/repo`, prNumber: o + 1 },
    ), { secret: SECRET }));

    const unsureBatches = Array.from({ length: 5 }, (_, i) => verifySignedLabelBatch(makeSignedBatch([
      makeLabel(`ut-${i}`, { ruleId: 'quality:unsure-heavy', verdict: 'tp', evidence: 'fix-touched-line', orgId: `uorg-${i}` }),
      makeLabel(`uu-${i}`, { ruleId: 'quality:unsure-heavy', verdict: 'unsure', evidence: 'needs-context', orgId: `uorg-${i}` }),
    ], { repo: `uorg-${i}/app`, prNumber: i + 1 }), { secret: SECRET }));

    const agg = aggregateFieldPrecision([...noisyBatches, poisonedBatch, ...cleanBatches, ...unsureBatches]);
    assert.equal(agg.status, 'ok');
    const byId = new Map(agg.rules.map((r) => [r.ruleId, r]));

    assert.equal(byId.get('lint:noisy-style').judgedN, 12);
    assert.equal(byId.get('lint:noisy-style').distinctOrgs, 6);
    assert.equal(byId.get('lint:noisy-style').action, 'demote_to_advisory');

    assert.equal(byId.get('lint:targeted-rule').fp, 50);
    assert.equal(byId.get('lint:targeted-rule').distinctOrgs, 1);
    assert.equal(byId.get('lint:targeted-rule').action, 'hold_org_floor_unmet');

    const clean = byId.get('quality:clean-advisory');
    assert.equal(clean.tp, 80);
    assert.ok(clean.wilsonLower95 >= 0.95);
    assert.equal(clean.action, 'no_change');
    assert.equal(clean.recommendedStanding, null);

    const unsureRule = byId.get('quality:unsure-heavy');
    assert.equal(unsureRule.judgedN, 10);
    assert.equal(unsureRule.fieldPrecision, 0.5);
    assert.equal(unsureRule.action, 'demote_to_advisory');
  });
});

describe('Control 3: protected family ceiling and honest not_checked handling', () => {
  it('caps secrets, injection, and supply-chain at warning floor; invalid input returns not_checked', () => {
    const protectedRules = [
      { ruleId: 'secrets:hardcoded-key', expectedFamily: 'secrets' },
      { ruleId: 'security:sql-injection', expectedFamily: 'injection' },
      { ruleId: 'deps:supply-chain-typosquat', expectedFamily: 'supply-chain' },
    ];
    const batches = protectedRules.flatMap(({ ruleId }) => Array.from({ length: 6 }, (_, i) => verifySignedLabelBatch(
      makeSignedBatch([
        makeLabel(`${ruleId}-a-${i}`, { ruleId, verdict: 'fp', evidence: 'gatetestignore', orgId: `porg-${i}` }),
        makeLabel(`${ruleId}-b-${i}`, { ruleId, verdict: 'fp', evidence: 'gatetestignore', orgId: `porg-${i}` }),
      ], { repo: `porg-${i}/svc`, prNumber: i + 1 }),
      { secret: SECRET },
    )));
    const agg = aggregateFieldPrecision(batches);
    assert.equal(agg.status, 'ok');
    assert.equal(agg.summary.protectedCapped, 3);
    for (const { ruleId, expectedFamily } of protectedRules) {
      const row = agg.rules.find((r) => r.ruleId === ruleId);
      assert.equal(row.protectedFamily, expectedFamily);
      assert.equal(row.action, 'demote_to_warning');
      assert.equal(row.recommendedStanding, 'warning');
      assert.equal(row.demotionFloor, 'warning');
    }

    assert.equal(aggregateFieldPrecision(null).status, 'not_checked');
    assert.equal(aggregateFieldPrecision([{ ok: false, status: 'rejected' }]).status, 'not_checked');
    assert.equal(buildFalsePositiveFixQueue('not-an-array').status, 'not_checked');
  });
});

describe('Control 4: deterministic ranked false-positive control-pair fix queue', () => {
  it('ranks recurring FP classes by frequency while excluding single-FP and TP-only rules', () => {
    const batches = [
      verifySignedLabelBatch(makeSignedBatch([
        makeLabel('q1', { ruleId: 'lint:alpha', verdict: 'fp', evidence: 'gatetestignore', orgId: 'org-1' }),
        makeLabel('q2', { ruleId: 'lint:alpha', verdict: 'fp', evidence: 'gatetestignore', orgId: 'org-2' }),
        makeLabel('q3', { ruleId: 'lint:beta', verdict: 'fp', evidence: 'error-ok', orgId: 'org-1' }),
        makeLabel('q4', { ruleId: 'lint:single-fp', verdict: 'fp', evidence: 'gatetestignore', orgId: 'org-1' }),
        makeLabel('q5', { ruleId: 'lint:tp-only', verdict: 'tp', evidence: 'fix-touched-line', orgId: 'org-1' }),
        makeLabel('q6', { ruleId: 'lint:tp-only', verdict: 'tp', evidence: 'fix-touched-line', orgId: 'org-2' }),
      ], { repo: 'org-1/repo-a', prNumber: 1 }), { secret: SECRET }),
      verifySignedLabelBatch(makeSignedBatch([
        makeLabel('q7', { ruleId: 'lint:beta', verdict: 'fp', evidence: 'inline-marker:error-ok', orgId: 'org-2' }),
        makeLabel('q8', { ruleId: 'lint:beta', verdict: 'fp', evidence: 'error-ok', orgId: 'org-3' }),
      ], { repo: 'org-2/repo-b', prNumber: 2 }), { secret: SECRET }),
    ];

    const res = buildFalsePositiveFixQueue(batches, { minFpCount: 2 });
    assert.equal(res.status, 'ok');
    assert.equal(res.queue.length, 2);
    assert.equal(res.queue[0].ruleId, 'lint:beta');
    assert.equal(res.queue[0].fpCount, 3);
    assert.equal(res.queue[0].distinctRepos, 2);
    assert.deepEqual(res.queue[0].sampleEvidence, ['error-ok', 'inline-marker:error-ok']);
    assert.equal(res.queue[1].ruleId, 'lint:alpha');
    assert.equal(res.queue[1].fpCount, 2);
    assert.equal(res.queue.some((item) => item.ruleId === 'lint:single-fp' || item.ruleId === 'lint:tp-only'), false);
  });
});
