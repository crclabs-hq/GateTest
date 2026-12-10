// =============================================================================
// SUPPORT FACT SHEET — the text every support reply quotes verbatim
// =============================================================================
// 1. The committed website/app/data/support-facts.json is exactly what
//    scripts/generate-support-facts.js builds from the sources NOW — and a
//    changed source moves the sheet (the staleness test has a control).
// 2. One definition per fact: unique ids, one price fact per tier stating
//    exactly that tier's checkout price, and generation refuses a source that
//    states a price no tier has.
// 3. The claim extractor (lib/support/numbers.js) the generator uses to hold
//    the sheet to that rule. (The model never writes reply text — engine.js —
//    so the sheet's own figures are the only figures a customer sees.)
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
const { retrieve, SHEET } = require('../website/app/lib/support/facts');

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

  // 2026-10-25: the generator needs Node 22.15+ (module.registerHooks, type
  // stripping) while the production box builds with its own system Node and
  // the repo only declares engines >=20. Running it in `prebuild` failed every
  // box deploy after PR 6987 ("deploy-on-box.sh exited 1", twice, production
  // held on 4f023df4) although CI on Node 22 was green. The sheet is a
  // committed file; the `--check` test above (CI) is what keeps it current,
  // so the deploy only ships what CI already proved. The build must not run
  // the generator.
  it('the website build does NOT run the generator (the box Node may be older; CI --check keeps the committed sheet current)', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'website', 'package.json'), 'utf8'));
    assert.doesNotMatch(pkg.scripts.prebuild, /generate-support-facts/);
    const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
    assert.doesNotMatch(dockerfile, /generate-support-facts/);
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
    const priceFacts = SHEET.facts.filter((f) => f.id.startsWith('price.') && f.id !== 'price.no_slop');
    assert.deepEqual(priceFacts.map((f) => f.id.slice('price.'.length)).sort(), Object.keys(TIERS).sort());
    for (const f of priceFacts) {
      const cents = TIERS[f.id.slice('price.'.length)].priceInCents;
      assert.deepEqual(f.claims.filter((t) => t.startsWith('money:')), [`money:${cents / 100}`], f.id);
    }
  });

  it('the No-Slop Gate price fact states the one price in no-slop-gate-product.js (ADR-011, no checkout tier)', () => {
    const { NO_SLOP_GATE_USD_PER_MONTH: usd } = require('../website/app/lib/no-slop-gate-product');
    const f = SHEET.facts.filter((x) => x.id === 'price.no_slop');
    assert.equal(f.length, 1);
    assert.deepEqual(f[0].claims.filter((t) => t.startsWith('money:')), [`money:${usd}`]);
    assert.ok(f[0].text.includes(`$${usd} per month`), f[0].text);
    assert.equal(TIERS.no_slop, undefined, 'the SKU must not be added to checkout-tiers.ts (G1 zero-touch)');
  });

  it('every dollar figure anywhere in the sheet is some tier\'s price', () => {
    const prices = new Set([...Object.values(TIERS).map((t) => `money:${t.priceInCents / 100}`), 'money:49']);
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
