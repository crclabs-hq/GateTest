// =============================================================================
// SUPPORT FACT SHEET + CITED-NUMBER CHECK
// =============================================================================
// 1. The committed website/app/data/support-facts.json is exactly what
//    scripts/generate-support-facts.js builds from the sources NOW — and a
//    changed source moves the sheet (the staleness test has a control).
// 2. One definition per fact: unique ids, one price fact per tier stating
//    exactly that tier's checkout price, and generation refuses a source that
//    states a price no tier has.
// 3. The claim extractor (lib/support/numbers.js) and the citation check
//    (lib/support/citations.js), each rule with its control pair.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const GEN = path.join(ROOT, 'scripts', 'generate-support-facts.js');
const gen = require('../scripts/generate-support-facts.js');
const { extractClaims, factClaims } = require('../website/app/lib/support/numbers');
const { checkCitations, sentences } = require('../website/app/lib/support/citations');
const { factMap, retrieve, runtimeFacts, SHEET } = require('../website/app/lib/support/facts');

const committed = fs.readFileSync(gen.OUT_PATH, 'utf8');

describe('the fact sheet is generated, current, and moves with its sources', () => {
  it('the committed sheet equals a fresh build from the sources on disk', () => {
    assert.equal(committed, gen.serialise(gen.buildFactSheet()), 'stale — run: node scripts/generate-support-facts.js');
  });

  it('control: a changed price in checkout-tiers.ts makes the committed sheet stale', () => {
    const sources = gen.readSources();
    const TIERS = { ...sources.TIERS, quick: { ...sources.TIERS.quick, priceInCents: sources.TIERS.quick.priceInCents + 100 } };
    const moved = gen.serialise(gen.buildFactSheet({ ...sources, TIERS }));
    assert.notEqual(moved, committed);
    const fact = JSON.parse(moved).facts.find((f) => f.id === 'price.quick');
    assert.ok(fact.claims.includes(`money:${(sources.TIERS.quick.priceInCents + 100) / 100}`));
  });

  it('control: a changed refund section and a changed module count each move the sheet', () => {
    const sources = gen.readSources();
    const refunds = { ...sources.refunds, sections: sources.refunds.sections.map((s, i) => (i === 0 ? { ...s, heading: `${s.heading} (edited)` } : s)) };
    assert.notEqual(gen.serialise(gen.buildFactSheet({ ...sources, refunds })), committed);
    const stats = { ...sources.stats, modules: { ...sources.stats.modules, total: sources.stats.modules.total + 1 } };
    assert.notEqual(gen.serialise(gen.buildFactSheet({ ...sources, stats })), committed);
  });

  it('`--check` exits 0 on the committed sheet (the CLI the gate can run)', () => {
    const r = spawnSync(process.execPath, [GEN, '--check'], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  });

  it('the website build regenerates it (prebuild), so a deploy never ships an older sheet than its code', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'website', 'package.json'), 'utf8'));
    assert.match(pkg.scripts.prebuild, /node \.\.\/scripts\/generate-support-facts\.js/);
  });

  it('is deterministic: no timestamp, keys sorted', () => {
    assert.doesNotMatch(committed, /generatedAt|"\d{4}-\d{2}-\d{2}T\d{2}:/);
    assert.equal(gen.serialise(gen.buildFactSheet()), gen.serialise(gen.buildFactSheet()));
  });
});

describe('one definition per fact', () => {
  const { TIERS } = gen.readSources();

  it('ids are unique and every fact names an existing source file', () => {
    assert.equal(new Set(SHEET.facts.map((f) => f.id)).size, SHEET.facts.length);
    for (const f of SHEET.facts) {
      const file = f.source.split('#')[0];
      if (file.includes('*')) continue;
      assert.ok(fs.existsSync(path.join(ROOT, file)), `${f.id}: ${file}`);
    }
  });

  it('exactly one price fact per checkout tier, stating that tier\'s charged price', () => {
    const priceFacts = SHEET.facts.filter((f) => f.id.startsWith('price.'));
    assert.deepEqual(priceFacts.map((f) => f.id.slice('price.'.length)).sort(), Object.keys(TIERS).sort());
    for (const f of priceFacts) {
      const cents = TIERS[f.id.slice('price.'.length)].priceInCents;
      assert.deepEqual(f.claims.filter((t) => t.startsWith('money:')), [`money:${cents / 100}`], f.id);
    }
  });

  it('every dollar figure anywhere in the sheet is some tier\'s price', () => {
    const prices = new Set(Object.values(TIERS).map((t) => `money:${t.priceInCents / 100}`));
    for (const f of SHEET.facts) for (const t of f.claims) if (t.startsWith('money:')) assert.ok(prices.has(t), `${f.id}: ${t}`);
  });

  it('control: generation REFUSES a source quoting a price no tier has', () => {
    const sources = gen.readSources();
    const TIERS2 = { ...sources.TIERS, full: { ...sources.TIERS.full, description: 'Everything, now only $79.' } };
    assert.throws(() => gen.buildFactSheet({ ...sources, TIERS: TIERS2 }), /states money:79, which is no tier's price/);
  });

  it('control: a tier with no customer names fails generation rather than going unmatchable', () => {
    const sources = gen.readSources();
    const TIERS2 = { ...sources.TIERS, team: { name: 'Team', priceInCents: 2900, modules: 'x', description: 'y' } };
    assert.throws(() => gen.buildFactSheet({ ...sources, TIERS: TIERS2 }), /no entry in TIER_ALIASES/);
  });

  it('each fact\'s claims are exactly what the one extractor finds in its title and text', () => {
    for (const f of SHEET.facts) assert.deepEqual(f.claims, factClaims(f), f.id);
  });

  it('the support e-mail and every legal page come from their sources, not from typing', () => {
    const F = require('../website/app/legal/_facts');
    assert.ok(SHEET.facts.find((f) => f.id === 'support.email').text.includes(F.SUPPORT_EMAIL));
    const legal = SHEET.facts.find((f) => f.id === 'legal.pages').text;
    for (const d of fs.readdirSync(path.join(ROOT, 'website', 'app', 'legal'), { withFileTypes: true })) {
      if (d.isDirectory() && fs.existsSync(path.join(ROOT, 'website', 'app', 'legal', d.name, 'page.tsx'))) assert.ok(legal.includes(`/legal/${d.name}`), d.name);
    }
  });
});

describe('extractClaims — the one definition of a figure', () => {
  const cases = [
    ['Quick Scan costs $29.', ['money:29']],
    ['US$29.00 or 29 USD or 29 dollars', ['money:29', 'money:29', 'money:29']],
    ['$49/mo', ['money:49', 'period:month']],
    ['billed per month, monthly', ['period:month', 'period:month']],
    ['within seven (7) days', ['number:7:day', 'number:7:day']],
    ['effective 2026-05-18', ['date:2026-05-18']],
    ['effective May 18, 2026', ['date:2026-05-18']],
    ['effective 18 May 2026', ['date:2026-05-18']],
    ['10% off', ['percent:10']],
    ['12,700 tests', ['number:12700:test']],
    ['v1.62.0', ['number:1.62.0']],
    ['a one-time payment', ['number:1:time']],
    ['half price', ['number:0.5']],
  ];
  for (const [text, want] of cases) {
    it(`${JSON.stringify(text)} → ${want.join(' ')}`, () => assert.deepEqual(extractClaims(text).map((c) => c.token), want));
  }
  it('controls that must stay quiet: list markers, "no one", "one of", prose', () => {
    assert.deepEqual(extractClaims('1. Connect your repo\n2. Run the scan'), []);
    assert.deepEqual(extractClaims('No one else sees it; one of our pages explains it.'), []);
    assert.deepEqual(extractClaims('The scan checks security and quality.'), []);
    assert.deepEqual(extractClaims(''), []);
    assert.deepEqual(extractClaims(null), []);
  });
});

describe('checkCitations — rule by rule', () => {
  const facts = factMap(runtimeFacts({ env: { GATETEST_SALES_PAUSED: '0' } }));
  it('a figure cited in its own sentence passes; markers are removed from the text', () => {
    const r = checkCitations('The Full Scan costs US$99 as a one-time payment [fact:price.full].', facts);
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(r.text, 'The Full Scan costs US$99 as a one-time payment.');
    assert.deepEqual(r.cited, ['price.full']);
  });
  it('a marker after the full stop still belongs to that sentence', () => {
    assert.equal(checkCitations('The Full Scan costs US$99. [fact:price.full] It is scan-only. [fact:tier.full]', facts).ok, true);
  });
  it('rule 2: a figure is never traced to a fact cited in a different sentence', () => {
    const r = checkCitations('The Full Scan costs US$99. Prices are listed on the pricing page [fact:price.full].', facts);
    assert.equal(r.ok, false);
    // The figure's sentence cites nothing, so it fails as an uncited sentence.
    assert.equal(r.problems[0].kind, 'uncited-sentence');
  });
  it('rule 3: a price stated for one named tier must be that tier\'s price, even when the cited fact contains it', () => {
    const r = checkCitations('The Full Scan costs $199 [fact:tier.full].', facts);
    assert.equal(r.ok, false);
    assert.equal(r.problems[0].kind, 'price-attribution');
    // control: the same figure attributed to its own tier passes
    assert.equal(checkCitations('Scan + Fix costs US$199 [fact:price.scan_fix].', facts).ok, true);
  });
  it('rule 2: a figure must be in the fact the sentence cites, not merely somewhere in the sheet', () => {
    // 30 is a real figure (session.length) but not one the cited refund section states.
    assert.ok(SHEET.facts.find((f) => f.id === 'session.length').claims.includes('number:30:day'));
    assert.ok(!SHEET.facts.find((f) => f.id === 'refunds.how-refunds-are-processed').claims.some((t) => t.startsWith('number:30')));
    const r = checkCitations('Refunds reach your card within 30 days [fact:refunds.how-refunds-are-processed].', facts);
    assert.equal(r.ok, false);
    assert.equal(r.problems[0].kind, 'uncited-claim');
    // control: citing the fact that holds the figure passes
    assert.equal(checkCitations('A session lasts 30 days [fact:session.length].', facts).ok, true);
  });
  it('rule 1: an unknown fact id fails', () => {
    assert.equal(checkCitations('It costs US$99 [fact:price.fulll].', facts).problems[0].kind, 'unknown-fact');
  });
  it('rule 1: every sentence needs a citation, figure or not (review of #6987)', () => {
    const r = checkCitations('The Full Scan is scan-only.', facts);
    assert.equal(r.ok, false);
    assert.equal(r.problems[0].kind, 'uncited-sentence');
    assert.equal(checkCitations('The Full Scan is scan-only [fact:tier.full].', facts).ok, true);
  });
  it('sentence splitting keeps decimals and versions whole', () => {
    assert.deepEqual(sentences('It is US$19.50 today. Version v1.62.0 shipped!'), ['It is US$19.50 today.', 'Version v1.62.0 shipped!']);
  });
});

describe('retrieval is deterministic and finds the obvious fact', () => {
  const cases = [
    ['How much is a Quick Scan?', 'price.quick'],
    ['what does the forensic tier include', 'tier.nuclear'],
    ['refund policy for a failed scan', 'refunds.scan-did-not-complete'],
    ['how many modules are there', 'modules.total'],
    ['what is the support email', 'support.email'],
    ['why was I logged out after a month', 'session.length'],
  ];
  for (const [q, id] of cases) {
    it(`${JSON.stringify(q)} → ${id} in the top 3`, () => {
      const top = retrieve(q).slice(0, 3).map((r) => r.fact.id);
      assert.ok(top.includes(id), `${id} not in ${top.join(', ')}`);
      assert.deepEqual(retrieve(q).map((r) => r.fact.id), retrieve(q).map((r) => r.fact.id));
    });
  }
  it('an unrelated question retrieves nothing rather than a weak guess', () => {
    assert.deepEqual(retrieve('the weather in Paris tomorrow'), []);
  });
});
