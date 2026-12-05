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
    assert.match(u, /import \{[^}]*\bSalesGate\b[^}]*\} from "@\/app\/components\/SalesGate"/);
    assert.match(u, /closed=\{/);
    assert.match(u, /href="#playground-repo-url"/);
  });
  it('the upgrade card says the sales switch could not be read (nightly e2e, 2026-11-30: it said nothing)', () => {
    // The page passes salesMessage only when sales are KNOWN to be paused, so the
    // unreadable state must fall back to the gate's own data-sales-gate note.
    const says = (src) => {
      const closed = (/closed=\{([\s\S]*?)\n {8}\}/.exec(src) || [])[1] || '';
      return /import \{[^}]*\bSalesClosedNote\b[^}]*\} from "@\/app\/components\/SalesGate"/.test(src)
        && /\{salesMessage \? <p role="status"[^>]*>\{salesMessage\}<\/p> : <SalesClosedNote \/>\}/.test(closed);
    };
    const u = read('website/app/playground/_components/UpgradeCard.tsx');
    assert.equal(says(u), true);
    assert.match(read('website/app/playground/page.tsx'), /state === "paused"/, 'control: the page still reads the paused state for its message');
    assert.equal(says(u.replace(/\{salesMessage \? (<p role="status"[^>]*>\{salesMessage\}<\/p>) : <SalesClosedNote \/>\}/, '{salesMessage && $1}')), false, 'break: nothing is said when the switch is unreadable');
    const gate = read('website/app/components/SalesGate.tsx');
    assert.match(gate, /data-sales-gate=\{gate\.state\}/, 'the note carries the state it speaks for');
    assert.match(gate, /paused \? SALES_PAUSED_LINE : SALES_UNKNOWN_LINE/);
  });
});
