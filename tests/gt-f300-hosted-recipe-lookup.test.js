'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('assert/strict');
const { recordSuccessfulFixes } = require('../website/app/lib/fix-recipe-store');
const { tryHostedFixRecipeLookup, resolveHostedRecipeOwnerId, buildOwnerScopedModule } = require('../website/app/lib/hosted-recipe-lookup');
const ledger = require('./helpers/schema-ledger');

function createInMemoryRecipeSql() {
  const rows = new Map();
  let nextId = 1;
  return async (strings, ...values) => {
    const query = strings.join('?');
    if (/INSERT INTO fix_recipes/i.test(query)) {
      const [mod, findingType, ext, beforeHash, beforeSnippet, afterSnippet, conf, delta] = values;
      const key = `${mod}\0${findingType}\0${ext}\0${beforeHash}`;
      const existing = rows.get(key);
      if (existing) {
        existing.usage_count += 1;
        existing.confidence = Math.min(0.95, existing.confidence + 0.05 + (delta || 0));
      } else {
        rows.set(key, {
          id: nextId++, module: mod, finding_type: findingType, file_extension: ext,
          before_hash: beforeHash, before_snippet: beforeSnippet, after_snippet: afterSnippet,
          usage_count: 1, confidence: conf,
        });
      }
      return [];
    }
    if (/SELECT before_snippet, after_snippet/i.test(query)) {
      const [mod, findingType, ext, minConf] = values;
      return [...rows.values()]
        .filter((r) => r.module === mod && r.finding_type === findingType
          && r.file_extension === ext && r.confidence >= minConf)
        .sort((a, b) => (b.confidence - a.confidence) || (b.usage_count - a.usage_count))
        .slice(0, 5);
    }
    return [];
  };
}

const SAMPLE_ORIG = "const cookieOpts = { httpOnly: false, secure: true };\nmodule.exports = cookieOpts;\n";
const SAMPLE_FIXED = "const cookieOpts = { httpOnly: true, secure: true };\nmodule.exports = cookieOpts;\n";
const SAMPLE_ISSUES = ['httpOnly: false (js-httponly-false)'];

async function seedOwnerRecipe(sql, ownerId, moduleHint) {
  const scopedMod = buildOwnerScopedModule(ownerId, moduleHint);
  for (let i = 0; i < 4; i += 1) {
    await recordSuccessfulFixes(sql, [{ file: 'src/session.js', original: SAMPLE_ORIG, fixed: SAMPLE_FIXED, issues: SAMPLE_ISSUES }], scopedMod);
  }
}

beforeEach(() => ledger.at(1));
afterEach(() => ledger.reset());

describe('GT-F.300 hosted-recipe-lookup control pairs', () => {
  it('Control 1: owner-scoped recipe hit via real recordSuccessfulFixes + lookupRecipe + applyRecipe saves AI call', async () => {
    const sql = createInMemoryRecipeSql();
    await seedOwnerRecipe(sql, 'owner-alpha', 'security');

    const res = await tryHostedFixRecipeLookup({
      sql, ownerId: 'owner-alpha', filePath: 'src/session.js',
      originalContent: SAMPLE_ORIG, issues: SAMPLE_ISSUES, moduleHint: 'security',
    });

    assert.equal(res.hit, true);
    assert.equal(res.aiCallsSaved, 1);
    assert.equal(res.estimatedAiCostUsd, 0);
    assert.equal(res.status, 'PASSED');
    assert.equal(res.fixedContent, SAMPLE_FIXED);
    assert.ok(typeof res.recipeId === 'string' && res.recipeId.length > 0);
  });

  it('Control 2: different ownerId never gets another owner recipe (cross-tenant isolation)', async () => {
    const sql = createInMemoryRecipeSql();
    await seedOwnerRecipe(sql, 'owner-alpha', 'security');

    const crossTenant = await tryHostedFixRecipeLookup({
      sql, ownerId: 'owner-beta', filePath: 'src/session.js',
      originalContent: SAMPLE_ORIG, issues: SAMPLE_ISSUES, moduleHint: 'security',
    });
    assert.equal(crossTenant.hit, false);
    assert.equal(crossTenant.aiCallsSaved, 0);
    assert.equal(crossTenant.shouldCallAi, true);
    assert.equal(crossTenant.status, 'PASSED');
    assert.equal(crossTenant.reason, 'recipe_miss');

    const leakedTag = await tryHostedFixRecipeLookup({
      sql, ownerId: 'owner-beta', filePath: 'src/session.js',
      originalContent: SAMPLE_ORIG, issues: SAMPLE_ISSUES, moduleHint: 'security',
      lookupFn: async () => ({ id: 'rec-42', ownerId: 'owner-alpha', before_snippet: SAMPLE_ORIG, after_snippet: SAMPLE_FIXED }),
    });
    assert.equal(leakedTag.hit, false);
    assert.equal(leakedTag.status, 'BLOCKED');
    assert.equal(leakedTag.reason, 'recipe_owner_mismatch');
    assert.equal(leakedTag.fixedContent, undefined);
  });

  it('Control 3: path traversal, missing ownerId, and corrupted or secret-leaking recipe output are refused', async () => {
    let lookupCalled = 0;
    const spyLookup = async () => { lookupCalled += 1; return null; };

    for (const badPath of ['../secret.js', 'src/../../etc/passwd', '/etc/passwd', 'C:\\secret.js']) {
      const r = await tryHostedFixRecipeLookup({
        ownerId: 'owner-alpha', filePath: badPath, originalContent: SAMPLE_ORIG, issues: SAMPLE_ISSUES, lookupFn: spyLookup,
      });
      assert.deepEqual([r.hit, r.status, r.reason, r.shouldCallAi], [false, 'BLOCKED', 'invalid_file_path', false]);
    }
    for (const badOwner of ['', '   ', null, undefined]) {
      const r = await tryHostedFixRecipeLookup({
        ownerId: badOwner, filePath: 'src/session.js', originalContent: SAMPLE_ORIG, issues: SAMPLE_ISSUES, lookupFn: spyLookup,
      });
      assert.deepEqual([r.hit, r.status, r.reason, r.shouldCallAi], [false, 'BLOCKED', 'invalid_owner_id', false]);
    }
    assert.equal(lookupCalled, 0, 'invalid inputs must be rejected before querying store');

    const corrupted = await tryHostedFixRecipeLookup({
      ownerId: 'owner-alpha', filePath: 'src/session.js', originalContent: SAMPLE_ORIG, issues: SAMPLE_ISSUES,
      lookupFn: async () => ({ ownerId: 'owner-alpha', before_snippet: SAMPLE_ORIG, after_snippet: 'bad\0byte' }),
    });
    assert.deepEqual([corrupted.hit, corrupted.status, corrupted.reason], [false, 'BLOCKED', 'recipe_corrupted']);

    const noOp = await tryHostedFixRecipeLookup({
      ownerId: 'owner-alpha', filePath: 'src/session.js', originalContent: SAMPLE_ORIG, issues: SAMPLE_ISSUES,
      lookupFn: async () => ({ ownerId: 'owner-alpha', before_snippet: SAMPLE_ORIG, after_snippet: SAMPLE_ORIG }),
    });
    assert.deepEqual([noOp.hit, noOp.status, noOp.reason], [false, 'BLOCKED', 'recipe_output_unchanged']);

    const fakeAwsKey = ['AK', 'IA', 'IOSFODNN7EXAMPLE'].join('');
    const secretLeak = await tryHostedFixRecipeLookup({
      ownerId: 'owner-alpha', filePath: 'src/session.js', originalContent: SAMPLE_ORIG, issues: SAMPLE_ISSUES,
      lookupFn: async () => ({ ownerId: 'owner-alpha', before_snippet: SAMPLE_ORIG, after_snippet: `const key = "${fakeAwsKey}";\n${SAMPLE_FIXED}` }),
    });
    assert.deepEqual([secretLeak.hit, secretLeak.status, secretLeak.reason], [false, 'BLOCKED', 'recipe_secret_detected']);
    assert.equal(secretLeak.fixedContent, undefined);
  });

  it('Control 4: missing sql, schema behind, or throwing store returns honest NOT CHECKED with redacted error', async () => {
    const noSql = await tryHostedFixRecipeLookup({
      sql: null, ownerId: 'owner-alpha', filePath: 'src/session.js', originalContent: SAMPLE_ORIG, issues: SAMPLE_ISSUES,
    });
    assert.deepEqual([noSql.hit, noSql.aiCallsSaved, noSql.shouldCallAi, noSql.status, noSql.reason],
      [false, 0, true, 'NOT CHECKED', 'recipe_store_unavailable']);

    const secretPw = ['super', 'Secret', 'DbPass99'].join('_');
    const throwingStore = await tryHostedFixRecipeLookup({
      ownerId: 'owner-alpha', filePath: 'src/session.js', originalContent: SAMPLE_ORIG, issues: SAMPLE_ISSUES,
      lookupFn: async () => { throw new Error(`connect failed postgres://admin:${secretPw}@db.internal:5432/prod`); },
    });
    assert.deepEqual([throwingStore.hit, throwingStore.shouldCallAi, throwingStore.status, throwingStore.reason],
      [false, true, 'NOT CHECKED', 'recipe_store_unavailable']);
    assert.ok(!throwingStore.error.includes(secretPw), 'DB credentials must be redacted');
    assert.equal(throwingStore.error.includes(`admin:${secretPw}`), false, 'DB username:password pair must be redacted');
    assert.match(throwingStore.error, /postgres:\/\/\[REDACTED:url_credentials\]@db\.internal:5432\/prod/);

    ledger.at(0);
    const schemaBehind = await tryHostedFixRecipeLookup({
      sql: createInMemoryRecipeSql(), ownerId: 'owner-alpha', filePath: 'src/session.js',
      originalContent: SAMPLE_ORIG, issues: SAMPLE_ISSUES,
    });
    assert.deepEqual([schemaBehind.hit, schemaBehind.shouldCallAi, schemaBehind.status, schemaBehind.reason],
      [false, true, 'NOT CHECKED', 'recipe_store_unavailable']);
  });

  it('Control 5: resolveHostedRecipeOwnerId fails closed when unauthenticated and isolates admin and guest checkouts', async () => {
    for (const unauth of [{ host: 'github', owner: 'acme' }, { isAdmin: false, host: 'github', owner: 'acme' }, { isAdmin: 'true', host: 'github', owner: 'acme' }, {}, null]) {
      assert.equal(resolveHostedRecipeOwnerId(unauth), null);
    }
    assert.equal(resolveHostedRecipeOwnerId({ stripeCustomerId: 'cus_1', mcpSubscriptionId: 'sub_1', email: 'A@Acme.Test', checkoutSessionId: 'cs_1', isAdmin: true, host: 'github', owner: 'acme' }), 'stripe:cus_1');
    assert.equal(resolveHostedRecipeOwnerId({ mcpSubscriptionId: 'sub_1', email: 'A@Acme.Test', checkoutSessionId: 'cs_1', isAdmin: true, host: 'github', owner: 'acme' }), 'mcp:sub_1');
    assert.equal(resolveHostedRecipeOwnerId({ email: 'A@Acme.Test', checkoutSessionId: 'cs_1', isAdmin: true, host: 'github', owner: 'acme' }), 'email:a@acme.test');

    const guestA = resolveHostedRecipeOwnerId({ checkoutSessionId: 'cs_guest_a', host: 'github', owner: 'acme' });
    const guestB = resolveHostedRecipeOwnerId({ checkoutSessionId: 'cs_guest_b', host: 'github', owner: 'acme' });
    const adminAcme = resolveHostedRecipeOwnerId({ isAdmin: true, host: 'github', owner: 'Acme' });
    assert.deepEqual([guestA, guestB, adminAcme, resolveHostedRecipeOwnerId({ isAdmin: true })], ['checkout:cs_guest_a', 'checkout:cs_guest_b', 'admin:github:acme', 'admin']);
    assert.notEqual(guestA, guestB);
    assert.notEqual(adminAcme, guestA);

    let lookups = 0;
    const unauthLookup = await tryHostedFixRecipeLookup({
      ownerId: resolveHostedRecipeOwnerId({ host: 'github', owner: 'acme' }),
      filePath: 'src/session.js', originalContent: SAMPLE_ORIG, issues: SAMPLE_ISSUES,
      lookupFn: async () => { lookups += 1; return null; },
    });
    assert.deepEqual([unauthLookup.hit, unauthLookup.status, unauthLookup.reason, unauthLookup.shouldCallAi, lookups], [false, 'BLOCKED', 'invalid_owner_id', false, 0]);
  });
});
