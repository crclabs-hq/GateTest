'use strict';
/**
 * GT-F.301 (KI 258): control-pair verification for fix-recipe-recorder.js.
 * Proves accepted + verified fixes reach recordSuccessfulFixes with owner scoping,
 * rejected/unverified/withheld/secret-bearing fixes never do, DB/store faults fail
 * open with honest not_checked status, and the real store round-trips via lookupRecipe.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { recordAcceptedFixRecipes, stripSecrets, MAX_DIFF_CHARS } = require('../website/app/lib/fix-recipe-recorder.js');
const { lookupRecipe, applyRecipe } = require('../website/app/lib/fix-recipe-store.js');
const ledger = require('./helpers/schema-ledger');

const RECORDER_PATH = path.join(__dirname, '..', 'website', 'app', 'lib', 'fix-recipe-recorder.js');

function validFix(overrides = {}) {
  return {
    file: 'src/auth/cookie.js',
    original: 'res.cookie("sid", val, { httpOnly: false });\n',
    fixed: 'res.cookie("sid", val, { httpOnly: true });\n',
    issues: ['httpOnly: false (js-httponly-false)'],
    accepted: true,
    verified: true,
    withheld: false,
    ...overrides,
  };
}

describe('GT-F.301 control 1: accepted and verified fixes are normalized and recorded', () => {
  it('invokes recordFn with owner-scoped, secret-scrubbed, length-bounded recipes', async () => {
    const calls = [];
    const fakeSql = async () => [];
    const hugePrefix = '// header\n'.repeat(2200);
    const fixes = [
      validFix({ issues: ['httpOnly: false at https://alice:s3cr3tpass@db.example/app (js-httponly-false)'] }),
      validFix({
        file: './src/net/tls.js',
        original: `${hugePrefix}const tls = { rejectUnauthorized: false };\n`,
        fixed: `${hugePrefix}const tls = { rejectUnauthorized: true };\n`,
        issues: ['rejectUnauthorized: false (js-reject-unauthorized)'],
      }),
    ];

    const result = await recordAcceptedFixRecipes({
      sql: fakeSql,
      acceptedFixes: fixes,
      moduleHint: 'security',
      ownerId: 'org-acme',
      repo: 'acme/web',
      recordFn: async (sql, normalized, mod) => { calls.push({ sql, normalized, mod }); },
    });

    assert.deepEqual(result, { recorded: 2, status: 'recorded', checked: true, skippedRejected: 0 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sql, fakeSql);
    assert.equal(calls[0].mod, 'security');
    const [first, second] = calls[0].normalized;
    assert.equal(first.ownerId, 'org-acme');
    assert.equal(first.moduleHint, 'security');
    assert.equal(first.repo, 'acme/web');
    assert.doesNotMatch(first.issues[0], /s3cr3tpass/);
    assert.match(first.issues[0], /\[redacted\]@db\.example/);
    assert.equal(second.file, 'src/net/tls.js');
    assert.ok(second.original.length <= MAX_DIFF_CHARS && second.fixed.length <= MAX_DIFF_CHARS);
    assert.notEqual(second.original, second.fixed, 'bounded window preserves the diff');
  });
});

describe('GT-F.301 control 2: unverified, rejected, withheld, and secret-bearing fixes stay quiet', () => {
  it('never calls recordFn when every candidate is ineligible', async () => {
    let called = 0;
    const fakeAwsKey = 'AK' + 'IAIOSFODNN7EXAMPLE';
    const fakeGhToken = 'ghp_' + 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8';
    const badFixes = [
      validFix({ accepted: false }),
      validFix({ verified: false }),
      validFix({ withheld: true }),
      validFix({ securityHeld: true }),
      validFix({ ownerId: 'org-intruder' }),
      validFix({ file: '../etc/passwd' }),
      validFix({ fixed: `const k = "${fakeAwsKey}";\n` }),
      validFix({ original: `const t = "${fakeGhToken}";\n` }),
    ];

    const result = await recordAcceptedFixRecipes({
      sql: async () => [],
      acceptedFixes: badFixes,
      moduleHint: 'security',
      ownerId: 'org-acme',
      recordFn: async () => { called += 1; },
    });

    assert.equal(called, 0, 'recordFn must never be called for ineligible fixes');
    assert.deepEqual(result, { recorded: 0, status: 'recorded', checked: true, skippedRejected: badFixes.length });
  });

  it('records only the accepted + verified subset in a mixed batch', async () => {
    const recordedBatches = [];
    const result = await recordAcceptedFixRecipes({
      sql: async () => [],
      acceptedFixes: [validFix(), validFix({ verified: false }), validFix({ withheld: true })],
      moduleHint: 'security',
      ownerId: 'org-acme',
      recordFn: async (_sql, batch) => { recordedBatches.push(batch); },
    });

    assert.deepEqual(result, { recorded: 1, status: 'recorded', checked: true, skippedRejected: 2 });
    assert.equal(recordedBatches.length, 1);
    assert.equal(recordedBatches[0].length, 1);
  });
});

describe('GT-F.301 control 3: DB unavailable and store failures fail open with honest not_checked', () => {
  it('returns not_checked (database_unavailable) when sql is missing', async () => {
    let called = 0;
    const result = await recordAcceptedFixRecipes({
      sql: null,
      acceptedFixes: [validFix()],
      moduleHint: 'security',
      recordFn: async () => { called += 1; },
    });

    assert.equal(called, 0);
    assert.deepEqual(result, { recorded: 0, status: 'not_checked', checked: false, reason: 'database_unavailable' });
  });

  it('catches throwing store writes and redacts credentials in the diagnostic error', async () => {
    const result = await recordAcceptedFixRecipes({
      sql: async () => [],
      acceptedFixes: [validFix()],
      moduleHint: 'security',
      recordFn: async () => { throw new Error('connect failed postgres://admin:topsecret99@db.internal:5432/gt'); },
    });

    assert.equal(result.recorded, 0);
    assert.equal(result.status, 'not_checked');
    assert.equal(result.checked, false);
    assert.equal(result.reason, 'store_write_failed');
    assert.doesNotMatch(result.error, /topsecret99/);
    assert.match(result.error, /\[redacted\]@db\.internal/);
    assert.equal(stripSecrets('Bearer tok_secret_value_12345'), 'Bearer [redacted]');
  });
});

describe('GT-F.301 control 4: production wiring into real fix-recipe-store.recordSuccessfulFixes', () => {
  beforeEach(() => ledger.at(1));
  afterEach(() => ledger.reset());

  it('imports real recordSuccessfulFixes and round-trips a verified fix through lookupRecipe', async () => {
    const src = fs.readFileSync(RECORDER_PATH, 'utf8');
    assert.match(src, /require\(['"]\.\/fix-recipe-store['"]\)/);
    assert.match(src, /\brecordSuccessfulFixes\b/);

    const table = [];
    const memorySql = async (strings, ...values) => {
      const query = strings.join('?');
      if (/INSERT INTO fix_recipes/i.test(query)) {
        const [moduleName, findingType, fileExt, beforeHash, beforeSnippet, afterSnippet] = values;
        table.push({
          module: moduleName, finding_type: findingType, file_extension: fileExt,
          before_hash: beforeHash, before_snippet: beforeSnippet, after_snippet: afterSnippet,
          confidence: 0.85, usage_count: 1,
        });
        return [];
      }
      if (/SELECT before_snippet/i.test(query)) {
        const [moduleName, findingType, fileExt, minConf] = values;
        return table.filter((r) =>
          r.module === moduleName && r.finding_type === findingType
          && r.file_extension === fileExt && r.confidence >= minConf);
      }
      return [];
    };

    const fix = validFix();
    const out = await recordAcceptedFixRecipes({
      sql: memorySql, acceptedFixes: [fix], moduleHint: 'security', ownerId: 'org-acme', repo: 'acme/web',
    });

    assert.equal(out.status, 'recorded');
    assert.equal(out.recorded, 1);
    assert.equal(table.length, 1);

    const fetched = await lookupRecipe({ sql: memorySql, module: 'security', issue: fix.issues[0], filePath: fix.file });
    assert.ok(fetched, 'lookupRecipe must read back the recorded recipe');
    assert.equal(applyRecipe(fix.original, fetched), fix.fixed);
  });
});
