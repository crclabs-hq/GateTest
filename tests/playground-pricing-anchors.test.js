'use strict';

// A customer walk (2026-11-22) found links to `#pricing` on pages whose
// destination has no such anchor. The four pages below now go to the pricing
// page itself, or, where nothing is for sale, to the free scan.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const FILES = [
  'website/app/modules/[slug]/page.tsx',
  'website/app/playground/page.tsx',
  'website/app/scan/preview/PreviewResults.tsx',
  'website/app/score/[owner]/[repo]/page.tsx',
];

describe('no dead #pricing anchors on the four pages', () => {
  for (const f of FILES) {
    it(`${f} has no href ending #pricing`, () => {
      assert.doesNotMatch(read(f), /href=(?:\{[^}]*)?["`][^"`]*#pricing["`]/);
    });
  }
  it('the target they use exists: /pricing is a real page', () => {
    assert.ok(fs.existsSync(path.join(root, 'website/app/pricing/page.tsx')));
  });
  it('the pricing links go to /pricing, never to a hash', () => {
    // The module page is on the shared marketing template: its paid action is a BuyLink straight to checkout (no hash), behind PaidOnly.
    assert.match(read('website/app/modules/[slug]/page.tsx'), /buy: comingSoon \? undefined : \{ tier: "full", label: "Buy a Full Scan" \}/);
    assert.match(read('website/app/components/BuyLink.tsx'), /: `\/checkout\?tier=\$\{tier\}`;/);
    assert.equal((read('website/app/scan/preview/PreviewResults.tsx').match(/href="\/pricing"/g) || []).length, 3);
    assert.match(read('website/app/playground/page.tsx'), /href="\/pricing"/);
  });
  it('control: an anchor that does exist (the pricing section id) is still defined where the home page uses it', () => {
    assert.match(read('website/app/components/home/HomePricing.tsx'), /id="pricing"/);
  });
  it('the score page offers the free scan for the repository, not a price', () => {
    const s = read('website/app/score/[owner]/[repo]/page.tsx');
    assert.match(s, /\/playground\?repo=/);
  });
  it('the playground upgrade card shows the free action when sales are not open', () => {
    const u = read('website/app/playground/_components/UpgradeCard.tsx');
    assert.match(u, /import \{ SalesGate \} from "@\/app\/components\/SalesGate"/);
    assert.match(u, /closed=\{/);
    assert.match(u, /href="#playground-repo-url"/);
  });
});
