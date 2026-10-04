'use strict';

// retention-never-scheduled and internal-pricing-exposure
// (src/core/retention-rules.js), built against Tallrig's bug corpus
// (TALLRIG-2026-013, -035). Fixtures are written from the defect class; the
// corpus itself is private and never committed here.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { retentionNeverScheduled, internalPricingExposure } = require('../src/core/retention-rules');

const purgeMethod = [
  'export class Registry {',
  '  /** Permanently destroy a soft-deleted db whose recovery window expired. */',
  '  async purgeIfExpired(dbId: string): Promise<boolean> {',
  '    const record = this.databases.get(dbId);',
  '    if (!record) return false;',
  '    await provisioner.deprovision({ dbId });',
  '    this.databases.delete(dbId);',
  '    return true;',
  '  }',
  '}',
].join('\n');

describe('retention-never-scheduled', () => {
  it('fires: a destructive purge routine nothing calls', () => {
    const hits = retentionNeverScheduled([{ relPath: 'src/registry.ts', content: purgeMethod }]);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].line, 3);
    assert.match(hits[0].message, /purgeIfExpired\(\) destroys expired data but nothing/);
  });
  it('quiet: a timer in another file calls it', () => {
    const loop = 'export function startPurgeLoop(r) {\n  setInterval(() => void r.purgeIfExpired(id), 60_000);\n}';
    assert.equal(retentionNeverScheduled([{ relPath: 'src/registry.ts', content: purgeMethod }, { relPath: 'src/purge-loop.ts', content: loop }]).length, 0);
  });
  it('quiet: a purge-named routine that destroys nothing (a cache refresh)', () => {
    const src = 'export function sweepStats(map) {\n  for (const [k, v] of map) v.count = 0;\n}';
    assert.equal(retentionNeverScheduled([{ relPath: 'src/stats.ts', content: src }]).length, 0);
  });
  it('quiet: housekeeping names (cleanup / prune / gc) are not retention', () => {
    const src = 'export function cleanupTempFiles(dir) {\n  fs.rmSync(dir, { recursive: true });\n}';
    assert.equal(retentionNeverScheduled([{ relPath: 'src/tmp.ts', content: src }]).length, 0);
  });
  it('quiet: referenced by name (an event handler, a re-export)', () => {
    const src = 'export async function expireSessions() {\n  await db.delete(sessions).where(lt(sessions.expiresAt, now()));\n}\nscheduler.on("tick", expireSessions);';
    assert.equal(retentionNeverScheduled([{ relPath: 'src/sessions.ts', content: src }]).length, 0);
  });
});

const quote = (body) => [
  'export const transfers = router({',
  '  quote: protectedProcedure.query(async ({ input }) => {',
  '    const price = await registrarQuote(input.domain);',
  '    return {',
  '      ok: true,',
  ...body,
  '    };',
  '  }),',
  '});',
].join('\n');

describe('internal-pricing-exposure', () => {
  it('fires: a customer procedure returns the wholesale price', () => {
    const hits = internalPricingExposure('src/procedures/transfers.ts', quote(['      wholesaleUsdCents: cents(price.wholesale),', '      priceUsdCents: cents(price.retail),']));
    assert.equal(hits.length, 1);
    assert.match(hits[0].message, /wholesaleUsdCents/);
  });
  it('fires: a list rows map carrying markup to the customer', () => {
    const src = [
      'export const esim = router({',
      '  listMyEsims: protectedProcedure.query(async ({ ctx }) => {',
      '    const rows = await ctx.db.select().from(orders);',
      '    return rows.map((r) => ({',
      '      id: r.id,',
      '      markupMicrodollars: r.markupMicrodollars,',
      '    }));',
      '  }),',
      '});',
    ].join('\n');
    assert.equal(internalPricingExposure('src/procedures/esim.ts', src).length, 1);
  });
  it('quiet: the same figure inside an operator-only field (the fix)', () => {
    const src = quote([
      '      priceUsdCents: cents(price.retail),',
      '      operatorDetail: isOperator',
      '        ? {',
      '            wholesaleUsdCents: cents(price.wholesale),',
      '          }',
      '        : null,',
    ]);
    assert.equal(internalPricingExposure('src/procedures/transfers.ts', src).length, 0);
  });
  it('quiet: an adminProcedure, including a chained one', () => {
    assert.equal(internalPricingExposure('a.ts', quote(['      wholesaleUsdCents: 1,']).replace('protectedProcedure', 'adminProcedure')).length, 0);
    const chained = [
      'export const sms = router({',
      '  adminListAll: adminProcedure',
      '    .input(z.object({ limit: z.number() }).optional())',
      '    .query(async ({ ctx }) => {',
      '      return { rows, markupMicrodollars: total };',
      '    }),',
      '});',
    ].join('\n');
    assert.equal(internalPricingExposure('a.ts', chained).length, 0);
  });
  it('quiet: a database insert, a plain helper, a function-valued key, CSS margin', () => {
    const insert = ['export const r = router({', '  send: protectedProcedure.mutation(async ({ ctx }) => {', '    await ctx.db.insert(t).values({', '      markupMicrodollars: 0,', '    });', '    return { ok: true };', '  }),', '});'].join('\n');
    assert.equal(internalPricingExposure('a.ts', insert).length, 0);
    const helper = ['export const r = router({});', 'function claimRow(row) {', '  return {', '    markupMicrodollars: row.markupMicrodollars ?? 0,', '  };', '}'].join('\n');
    assert.equal(internalPricingExposure('a.ts', helper).length, 0);
    const deps = ['export const r = router({', '  hub: protectedProcedure.query(() => {', '    return {', '      markupPercent: (ctx) => callerMarkup(ctx),', '    };', '  }),', '});'].join('\n');
    assert.equal(internalPricingExposure('a.ts', deps).length, 0);
    const css = ['export const r = router({', '  ui: protectedProcedure.query(() => {', '    return {', '      margin: "0 auto",', '    };', '  }),', '});'].join('\n');
    assert.equal(internalPricingExposure('a.ts', css).length, 0);
  });
  it('quiet: a file with no handlers at all', () => {
    assert.equal(internalPricingExposure('src/pricing/model.ts', 'export function quote() {\n  return {\n    wholesaleUsdCents: 1,\n  };\n}').length, 0);
  });
});

describe('internal-pricing-exposure — view helpers and shorthand (Tallrig esim listPackages, 2026-10-04)', () => {
  const helper = [
    'function toPackageView(summary, markupPercent) {',
    '  const wholesaleMicrodollars = toMicro(summary.priceUsd);',
    '  const { retailMicrodollars, markupMicrodollars } = applyMarkup(wholesaleMicrodollars, markupPercent);',
    '  return {',
    '    id: summary.id,',
    '    wholesaleMicrodollars,',
    '    retailMicrodollars,',
    '    markupMicrodollars,',
    '  };',
    '}',
  ];
  it('fires: a public procedure maps rows through a view helper that returns shorthand economics', () => {
    const src = [...helper,
      'export const esim = router({',
      '  listPackages: publicProcedure.query(async () => {',
      '    const rows = await client.list();',
      '    return { packages: rows.map((s) => toPackageView(s, pct)) };',
      '  }),',
      '});'].join('\n');
    const hits = internalPricingExposure('src/procedures/esim.ts', src);
    assert.deepEqual(hits.map((h) => h.line), [6, 8]);
  });
  it('quiet: the same helper called only from an admin procedure', () => {
    const src = [...helper,
      'export const esim = router({',
      '  adminList: adminProcedure.query(async () => {',
      '    return rows.map((s) => toPackageView(s, pct));',
      '  }),',
      '});'].join('\n');
    assert.equal(internalPricingExposure('a.ts', src).length, 0);
  });
  it('quiet: a row builder used as the `set:` of an upsert inside a customer procedure', () => {
    const src = [
      'function claimRow(row) {',
      '  return {',
      '    markupMicrodollars: row.markupMicrodollars ?? 0,',
      '  };',
      '}',
      'export const domains = router({',
      '  claim: protectedProcedure.mutation(async ({ ctx }) => {',
      '    await ctx.db.insert(t).values(row).onConflictDoUpdate({',
      '      target: t.domain,',
      '      set: claimRow(row),',
      '    });',
      '    return { ok: true };',
      '  }),',
      '});'].join('\n');
    assert.equal(internalPricingExposure('a.ts', src).length, 0);
  });
});
