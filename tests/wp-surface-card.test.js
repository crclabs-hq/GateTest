'use strict';

/**
 * What the shared scan result card renders per verdict and paywall state
 * (resultCardPlan, the pure decision UrlScanFlow.tsx follows).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { resultCardPlan } = require('../website/app/wp/result-card-plan');

describe('score and grade by verdict', () => {
  it('not_checked hides the number and the grade', () => {
    assert.equal(resultCardPlan({ verdict: 'not_checked' }).score, 'hidden');
  });
  it('partial shows the score as covering only what was checked', () => {
    assert.equal(resultCardPlan({ verdict: 'partial' }).score, 'covered_only');
  });
  it('clean, findings, and no verdict (/web, older responses) render as before', () => {
    for (const verdict of ['clean', 'findings', undefined]) {
      assert.equal(resultCardPlan({ verdict }).score, 'full');
    }
    assert.equal(resultCardPlan(null).score, 'full');
  });
});

describe('paywall: the server state is the authority', () => {
  const p = (over) => resultCardPlan({ paywall: { remainingCount: 3, ...over } }).paywall;
  it('open with a URL offers', () => assert.equal(p({ state: 'open', ctaUrl: '/checkout?tier=wp_health' }), 'offer'));
  it('an older response with a URL and no state still offers (/web)', () => assert.equal(p({ ctaUrl: '/checkout?tier=web_scan' }), 'offer'));
  it('paused renders the paused line, even if a URL is present', () => assert.equal(p({ state: 'paused', ctaUrl: '/checkout' }), 'closed'));
  it('no ctaUrl is never a buy link', () => {
    assert.equal(p({ state: 'open' }), 'closed');
    assert.equal(p({ ctaUrl: '' }), 'closed');
  });
  it('nothing hidden or no paywall renders nothing', () => {
    assert.equal(resultCardPlan({ paywall: { remainingCount: 0, state: 'open', ctaUrl: '/x' } }).paywall, 'none');
    assert.equal(resultCardPlan({ paywall: null }).paywall, 'none');
  });
});

describe('UrlScanFlow follows the plan', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'website/app/components/UrlScanFlow.tsx'), 'utf8');
  it('uses resultCardPlan for the score block and the paywall', () => {
    assert.ok(src.includes('resultCardPlan('));
    assert.ok(src.includes('cardPlan.score === "hidden"'));
    assert.ok(src.includes('cardPlan.paywall === "offer"'));
    assert.ok(src.includes('cardPlan.paywall === "closed"'));
    assert.ok(!/result\.paywall && result\.paywall\.remainingCount > 0 && \(\s*<PaywallCard/.test(src), 'PaywallCard must not be rendered on remainingCount alone');
  });
});
