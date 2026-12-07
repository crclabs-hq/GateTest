'use strict';

/**
 * Public pages state counts, tiers and product names from one home each.
 *
 * Found by a walkthrough of the live site (2026-11-21, 131 routes):
 *   - the free scan was "3 modules" on /playground and "4 modules" on
 *     /pricing and /compare (the engine runs 3: lint is refused by the host);
 *   - "quick" meant 42 (the CLI suite) and 4 (the $29 tier);
 *   - "6 tiers" on /developers, "the four tiers" on /how-it-works;
 *   - "A Full Scan runs the rest of the 125-module engine" (it runs the Full suite);
 *   - avatars "Gc" and "Ct" (initials of retired names) and "Gluecron-hosted".
 * module-count-sync.test.js polices three-digit claims; this polices the
 * one- and two-digit ones and the names.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const facts = require('../website/app/lib/public-facts.js');
const { TIERS } = require('../website/app/lib/checkout-tiers.ts');
const stats = require('../website/app/data/site-stats.json');
const { measureHosted } = require('../scripts/generate-site-stats.js');

// Public marketing pages this guard covers (directories and single files, repo-relative).
const SCOPE = [
  'website/app/compare', 'website/app/for', 'website/app/stack', 'website/app/developers',
  'website/app/docs', 'website/app/how-it-works', 'website/app/components/howitworks',
  'website/app/web', 'website/app/wp', 'website/app/mcp', 'website/app/playground',
  'website/app/pricing', 'website/app/find', 'website/app/quickstart', 'website/app/badge',
  'website/app/testing', 'website/app/components/AfterFree.tsx', 'website/app/components/Pricing.tsx',
  'website/app/components/marketing',
];

function walk(rel, out = []) {
  const abs = path.join(ROOT, rel);
  const st = fs.statSync(abs);
  if (st.isFile()) { if (/\.(tsx|ts|js)$/.test(rel)) out.push(rel); return out; }
  for (const e of fs.readdirSync(abs)) walk(path.join(rel, e), out);
  return out;
}
const FILES = SCOPE.flatMap((s) => walk(s));

describe('generated hosted counts', () => {
  it('site-stats.hosted is what the hosted engine really runs (regenerate with scripts/generate-site-stats.js --no-tests)', () => {
    const measured = measureHosted();
    assert.ok(measured, 'measureHosted could not load the website sources');
    assert.deepEqual(stats.hosted, measured);
  });

  it('every Quick/Free Scan module runs hosted (no host-refused module is advertised)', () => {
    assert.equal(facts.FREE_SCAN_MODULES, stats.hosted.free);
    assert.equal(facts.FREE_SCAN_MODULES, facts.QUICK_TIER_MODULES);
    assert.equal(facts.QUICK_TIER_MODULES, TIERS.quick.modules.split(',').length);
    assert.notEqual(facts.CLI_QUICK_SUITE_MODULES, facts.QUICK_TIER_MODULES, '"quick" must stay two different named things');
  });

  it('tier counts come from the tier table', () => {
    const repo = Object.values(TIERS).filter((t) => !t.recurring && t.target !== 'url');
    assert.equal(facts.REPO_SCAN_TIER_COUNT, repo.length);
    assert.equal(facts.SUBSCRIPTION_TIER_COUNT, Object.values(TIERS).filter((t) => t.recurring).length);
    assert.equal(facts.countWordOf(4), 'four');
    assert.equal(facts.countWordOf(12), '12');
  });
});

// A literal one- or two-digit module count, or a literal tier count, in public copy.
const LITERAL_MODULES = /(?<![\d$.,])\b(?:[1-9]|[1-9]\d)[- ]modules?\b/i;
const LITERAL_MODULES_WORD = /\b(?:two|three|four|five|six|seven|eight|nine|ten)[- ]modules\b/i;
const LITERAL_TIERS = /\b(?:[1-9]|(?:two|three|four|five|six|seven|eight|nine|ten))\s+(?:scan\s+|repository\s+)?tiers\b|\bthe\s+(?:two|three|four|five|six|seven)\s+tiers\b/i;

// Lines that are deliberately not a product claim. Each needs a reason.
const ALLOWED = [
  /The 3 modules most relevant/,            // /for/[country]: a list of exactly three cards, counted by the page's own array
  /Top 3 modules/,                           // the comment above it
  /When three modules flag the same line/,   // /how-it-works: a worked example of de-duplication, not a product count
];
const isComment = (l) => /^\s*(?:\/\/|\*|\/\*|\{\/\*)/.test(l);
const claimLines = (src, re) => src.split('\n').map((l, i) => [i + 1, l]).filter(([, l]) => !isComment(l) && re.test(l) && !ALLOWED.some((a) => a.test(l)));

describe('no literal small module count or tier count in public copy', () => {
  it('control: the detectors fire on the real shapes and stay quiet on the idiom', () => {
    assert.ok(LITERAL_MODULES.test('the 4 modules'));
    assert.ok(LITERAL_MODULES.test('A 23-module engine'));
    assert.ok(LITERAL_MODULES_WORD.test('four modules'));
    assert.ok(LITERAL_TIERS.test('6 tiers'));
    assert.ok(LITERAL_TIERS.test('The four tiers'));
    assert.ok(!LITERAL_MODULES.test('${FREE_SCAN_MODULES} modules'));
    assert.ok(!LITERAL_MODULES.test('${n} modules'));
    assert.ok(!LITERAL_MODULES_WORD.test('one rule in one module'));
    assert.ok(isComment('  // the 4 modules'));
    assert.ok(!LITERAL_TIERS.test('per-scan tiers need no subscription'));
    assert.ok(!LITERAL_TIERS.test('the fix tiers'));
  });

  it('the guard covers real files', () => {
    assert.ok(FILES.length > 40, `only ${FILES.length} files in scope`);
    assert.ok(FILES.includes('website/app/stack/page.tsx'));
  });

  for (const [name, re] of [['module counts', LITERAL_MODULES], ['module count words', LITERAL_MODULES_WORD], ['tier counts', LITERAL_TIERS]]) {
    it(`public pages import their ${name}`, () => {
      const hits = FILES.flatMap((f) => claimLines(read(f), re).map(([n, l]) => `${f}:${n}: ${l.trim().slice(0, 100)}`));
      assert.deepEqual(hits, [], `typed counts (import them from website/app/lib/public-facts.js or module-count.ts):\n${hits.join('\n')}`);
    });
  }
});

describe('price beside a tier name matches the tier table', () => {
  const NAMES = { quick: 'quick', full: 'full', 'scan + fix': 'scan_fix', forensic: 'nuclear' };
  const AFTER = /\b(Quick|Full|Scan \+ Fix|Forensic)(?: Scan)?(?: tier)?\s*\(?\$(\d[\d,]*)(?!\/mo)/g;
  const BEFORE = /\$(\d[\d,]*)\s+(quick|full|forensic|Scan \+ Fix)\b(?:\s+scan)?/gi;
  const pairs = (src) => {
    const out = [];
    for (const m of src.matchAll(AFTER)) out.push([m[1], m[2]]);
    for (const m of src.matchAll(BEFORE)) out.push([m[2], m[1]]);
    return out;
  };

  // Prices are imported, never typed: a page names a tier by key and the tier table prices it.
  // Those references are the on-sale mentions, so they count toward the floor, and each key
  // must be a real tier (a typo would otherwise price nothing).
  const REFS = [
    /\b(?:tierPrice|buyPrice)\(\s*["']([\w-]+)["']\s*\)/g,
    /<(?:BuyLink|PriceNote)\b[^>]*?\btier=\{?["']([\w-]+)["']/g,
    /\btier:\s*["']([a-z][\w-]*)["']/g,
  ];
  const refs = (src) => REFS.flatMap((re) => [...src.matchAll(re)].map((m) => m[1]));
  const KNOWN = new Set([...Object.keys(TIERS), 'no-slop-gate']);

  it('control: a BuyLink, a PriceNote or a tierPrice call counts as a priced mention, a plain link does not', () => {
    assert.deepEqual(refs('<BuyLink tier="full" label="Buy a Full Scan" />'), ['full']);
    assert.deepEqual(refs('<PriceNote tier="quick" before="From " />'), ['quick']);
    assert.deepEqual(refs('const p = tierPrice("scan_fix");'), ['scan_fix']);
    assert.deepEqual(refs('buy: { tier: "continuous", label: "x" }'), ['continuous']);
    assert.deepEqual(refs('<Link href="/pricing">See the plans</Link> and <a href="/checkout">go</a>'), []);
    assert.ok(![...KNOWN].includes('fulll'), 'control: an unknown key is detected as unknown');
  });

  it('control: the extractor reads both shapes', () => {
    assert.deepEqual(pairs('the Scan + Fix tier ($199)'), [['Scan + Fix', '199']]);
    assert.deepEqual(pairs('a $99 full scan'), [['full', '99']]);
    assert.deepEqual(pairs('Forensic Scan ($399)'), [['Forensic', '399']]);
  });

  it('every priced tier mention on a public page equals priceInCents', () => {
    const bad = [];
    let seen = 0;
    for (const f of FILES) {
      for (const [name, price] of pairs(read(f))) {
        const key = NAMES[name.toLowerCase()];
        seen += 1;
        if (String(TIERS[key].priceInCents / 100) !== price.replace(',', '')) bad.push(`${f}: ${name} $${price} (table: $${TIERS[key].priceInCents / 100})`);
      }
    }
    // Imported references count too (see REFS): the pages no longer type a price, they name a tier.
    const unknown = [];
    for (const f of FILES) {
      for (const key of refs(read(f))) {
        seen += 1;
        if (!KNOWN.has(key)) unknown.push(`${f}: tier "${key}" is not in lib/checkout-tiers.ts`);
      }
    }
    assert.ok(seen >= 8, `extractor matched only ${seen} mentions`);
    assert.deepEqual(unknown, []);
    assert.deepEqual(bad, []);
  });
});

describe('retired names and typed initials', () => {
  it('no "Gluecron-hosted" in public pages (the host is Merjax)', () => {
    const hits = FILES.filter((f) => /Gluecron[- ]hosted/i.test(read(f)));
    assert.deepEqual(hits, []);
    assert.ok(/Gluecron[- ]hosted/i.test('as well as Gluecron-hosted repos'), 'control');
  });

  it('/stack avatars are derived from the product name, never typed', () => {
    const src = read('website/app/stack/page.tsx');
    assert.ok(!/badge:\s*"(?:Gc|Ct)"/.test(src), 'avatar typed from a retired name');
    for (const m of src.matchAll(/badge:\s*(.+),/g)) {
      assert.ok(m[1] === '"G"' || /^avatarInitials\(\w+\)$/.test(m[1]), `badge must be derived: ${m[1]}`);
    }
    assert.ok(/badge:\s*avatarInitials\(MERJAX_NAME\)/.test(src));
  });

  it('example payloads name no real repository', () => {
    assert.ok(!/zoobicon/i.test(read('website/app/docs/api/page.tsx')));
  });
});
