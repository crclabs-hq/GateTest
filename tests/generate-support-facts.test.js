'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { buildFactSheet, serialise, OUT_PATH } = require('../scripts/generate-support-facts.js');

/** A minimal, self-consistent set of sources; each test clones and bends one part. */
function makeSources() {
  return {
    TIERS: {
      quick: { name: 'Quick', priceInCents: 2900, description: 'A fast scan of the main checks.' },
      full: { name: 'Full', priceInCents: 9900, description: 'Every module, with a full report.' },
      continuous: { name: 'Continuous', priceInCents: 4900, recurring: true, description: 'Scans on every push.' },
    },
    noSlop: { NO_SLOP_GATE_USD_PER_MONTH: 49 },
    stats: { modules: { total: 90 }, suites: { full: 80 } },
    refunds: {
      title: 'Refund Policy',
      effective: '1 January 2026',
      sections: [
        { id: 'eligibility', heading: '**Eligibility**', body: [{ p: 'Write to [support](mailto:help@example.test) soon.' }] },
      ],
    },
    legalPages: [
      { slug: 'privacy', title: 'Privacy Policy' },
      { slug: 'terms', title: 'Terms of Service' },
    ],
    F: {
      SUPPORT_EMAIL: 'help@example.test',
      SESSION_DAYS: 30,
      AI_PROVIDER_RETENTION_DAYS: 30,
      HOSTED_UNSAFE_MODULES: ['mutation', 'chaos'],
      TELEMETRY_OPT_OUT_ENV: 'GATETEST_TELEMETRY',
      TELEMETRY_OPT_OUT_CONFIG: '"telemetry": false',
      GOVERNING_LAW: 'New South Wales',
    },
  };
}

const byId = (sheet, id) => sheet.facts.find((f) => f.id === id);

describe('generate-support-facts buildFactSheet', () => {
  it('emits a price and a plan fact for every tier', () => {
    const sheet = buildFactSheet(makeSources());
    for (const key of ['quick', 'full', 'continuous']) {
      assert.ok(byId(sheet, `price.${key}`), `price.${key} missing`);
      assert.ok(byId(sheet, `tier.${key}`), `tier.${key} missing`);
    }
  });

  it('states one-time and recurring prices in the right form', () => {
    const sheet = buildFactSheet(makeSources());
    assert.equal(byId(sheet, 'price.quick').text, 'Quick costs US$29 as a one-time payment.');
    assert.equal(byId(sheet, 'price.continuous').text, 'Continuous costs US$49 per month, a recurring subscription.');
  });

  it('renders fractional dollar prices with two decimals', () => {
    const s = makeSources();
    s.TIERS.quick.priceInCents = 1950;
    const sheet = buildFactSheet(s);
    assert.match(byId(sheet, 'price.quick').text, /US\$19\.50/);
  });

  it('includes aliases alongside the checkout name, without duplicates', () => {
    const sheet = buildFactSheet(makeSources());
    const names = byId(sheet, 'price.quick').names;
    assert.ok(names.includes('Quick'));
    assert.ok(names.includes('Quick Scan'));
    assert.equal(new Set(names).size, names.length);
  });

  it('adds the No-Slop Gate price fact from its product module', () => {
    const sheet = buildFactSheet(makeSources());
    const f = byId(sheet, 'price.no_slop');
    assert.equal(f.subject, 'product:no-slop-gate');
    assert.match(f.text, /\$49 per month/);
  });

  it('derives module count facts from site stats', () => {
    const sheet = buildFactSheet(makeSources());
    assert.match(byId(sheet, 'modules.total').text, /90 modules/);
    assert.match(byId(sheet, 'modules.full_suite').text, /80 of the 90 modules/);
  });

  it('turns refund sections into plain-text facts', () => {
    const sheet = buildFactSheet(makeSources());
    const eff = byId(sheet, 'refunds.effective');
    assert.match(eff.text, /effective from 1 January 2026/);
    const sec = byId(sheet, 'refunds.eligibility');
    assert.equal(sec.title, 'Eligibility');
    assert.equal(sec.url, '/legal/refunds#eligibility');
    assert.ok(!sec.text.includes('mailto:'));
    assert.ok(!sec.text.includes('['));
  });

  it('renders list and table blocks in refund sections', () => {
    const s = makeSources();
    s.refunds.sections = [
      {
        id: 'details',
        heading: 'Details',
        body: [
          { h3: 'When' },
          { list: ['**one**', 'two'] },
          { table: { headers: ['A', 'B'], rows: [['x', 'y']] } },
        ],
      },
    ];
    const text = byId(buildFactSheet(s), 'refunds.details').text;
    assert.equal(text, 'When: - one - two A: x; B: y');
  });

  it('lists every legal page in the index fact', () => {
    const sheet = buildFactSheet(makeSources());
    assert.equal(
      byId(sheet, 'legal.pages').text,
      "GateTest's legal documents are: Privacy Policy (/legal/privacy); Terms of Service (/legal/terms).",
    );
  });

  it('builds the support, privacy and law facts from _facts.js', () => {
    const sheet = buildFactSheet(makeSources());
    assert.match(byId(sheet, 'support.email').text, /help@example\.test/);
    assert.match(byId(sheet, 'session.length').text, /30 days/);
    assert.match(byId(sheet, 'privacy.hosted_unsafe_modules').text, /mutation, chaos/);
    assert.match(byId(sheet, 'privacy.telemetry_opt_out').text, /GATETEST_TELEMETRY=1/);
    assert.match(byId(sheet, 'legal.governing_law').text, /New South Wales/);
  });

  it('has unique fact ids and attaches claims to every fact', () => {
    const sheet = buildFactSheet(makeSources());
    const ids = sheet.facts.map((f) => f.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const f of sheet.facts) assert.ok(Array.isArray(f.claims), `${f.id} has no claims`);
  });

  it('lists distinct, sorted source files', () => {
    const sheet = buildFactSheet(makeSources());
    const sorted = [...sheet.sources].sort();
    assert.deepEqual(sheet.sources, sorted);
    assert.equal(new Set(sheet.sources).size, sheet.sources.length);
    assert.ok(sheet.sources.every((s) => !s.includes('#')));
  });

  it('is deterministic for the same sources', () => {
    assert.equal(serialise(buildFactSheet(makeSources())), serialise(buildFactSheet(makeSources())));
  });

  it('changes the sheet when a source price changes', () => {
    const s = makeSources();
    s.TIERS.quick.priceInCents = 3900;
    assert.match(byId(buildFactSheet(s), 'price.quick').text, /US\$39/);
  });

  it('refuses a source that states a dollar figure no tier charges', () => {
    const s = makeSources();
    s.TIERS.quick.description = 'Now only US$5 for a limited time.';
    assert.throws(() => buildFactSheet(s), /no tier's price/);
  });

  it('refuses a policy section quoting a stale price', () => {
    const s = makeSources();
    s.refunds.sections[0].body = [{ p: 'The Quick scan costs US$7.' }];
    assert.throws(() => buildFactSheet(s), /no tier's price/);
  });

  it('accepts a policy section quoting a real tier price', () => {
    const s = makeSources();
    s.refunds.sections[0].body = [{ p: 'The Quick scan costs US$29.' }];
    assert.doesNotThrow(() => buildFactSheet(s));
  });

  it('rejects a tier without a positive integer price', () => {
    for (const bad of [0, -100, 12.5, '2900', undefined]) {
      const s = makeSources();
      s.TIERS.quick.priceInCents = bad;
      assert.throws(() => buildFactSheet(s), /positive integer priceInCents/, `price ${String(bad)}`);
    }
  });

  it('rejects a tier that has no aliases entry', () => {
    const s = makeSources();
    s.TIERS.brand_new = { name: 'Brand New', priceInCents: 1000, description: 'Something new.' };
    assert.throws(() => buildFactSheet(s), /no entry in TIER_ALIASES/);
  });

  it('rejects an invalid No-Slop Gate price', () => {
    const s = makeSources();
    s.noSlop = { NO_SLOP_GATE_USD_PER_MONTH: 'free' };
    assert.throws(() => buildFactSheet(s), /NO_SLOP_GATE_USD_PER_MONTH/);
  });

  it('rejects site stats without integer module counts', () => {
    const s = makeSources();
    s.stats = { modules: {}, suites: { full: 80 } };
    assert.throws(() => buildFactSheet(s), /modules\.total/);
    const t = makeSources();
    t.stats = null;
    assert.throws(() => buildFactSheet(t), /site-stats\.json/);
  });

  it('rejects a missing _facts.js export', () => {
    const s = makeSources();
    delete s.F.GOVERNING_LAW;
    assert.throws(() => buildFactSheet(s), /no longer exports GOVERNING_LAW/);
  });

  it('rejects an unknown legal block shape', () => {
    const s = makeSources();
    s.refunds.sections[0].body = [{ mystery: 1 }];
    assert.throws(() => buildFactSheet(s), /unknown legal block shape/);
  });
});

describe('generate-support-facts serialise', () => {
  it('produces valid JSON that round-trips the sheet', () => {
    const sheet = buildFactSheet(makeSources());
    assert.deepEqual(JSON.parse(serialise(sheet)), sheet);
  });

  it('writes one fact per line and ends with a newline', () => {
    const sheet = buildFactSheet(makeSources());
    const out = serialise(sheet);
    assert.ok(out.endsWith('}\n'));
    const factLines = out.split('\n').filter((l) => l.startsWith('    {"'));
    assert.equal(factLines.length, sheet.facts.length);
  });

  it('sorts keys within each fact', () => {
    const sheet = buildFactSheet(makeSources());
    for (const f of sheet.facts) {
      const keys = Object.keys(f);
      assert.deepEqual(keys, [...keys].sort());
    }
  });

  it('carries the schema version and generated-file note', () => {
    const sheet = buildFactSheet(makeSources());
    assert.equal(sheet.schema, 1);
    assert.match(sheet.note, /Do not hand-edit/);
  });
});

describe('generate-support-facts exports', () => {
  it('writes to website/app/data/support-facts.json', () => {
    assert.match(OUT_PATH.split('\\').join('/'), /website\/app\/data\/support-facts\.json$/);
  });
});
