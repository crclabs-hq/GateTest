'use strict';

const { describe, expect, test } = require('bun:test');
const {
  tryHostedFixRecipeLookup,
  tryScreenedHostedRecipeLookup,
  resolveHostedRecipeOwnerId,
  buildOwnerScopedModule,
  validateRelativeFilePath,
  findIntroducedSecrets,
} = require('../hosted-recipe-lookup');

function makeValidOpts(overrides = {}) {
  return {
    ownerId: 'stripe:cus_12345',
    filePath: 'src/app.js',
    originalContent: 'const query = "SELECT * FROM users WHERE id = " + id;\n',
    issues: ['Use parameterized query'],
    moduleHint: 'sql-injection',
    lookupFn: async () => ({
      id: 'rec-1',
      before_snippet: '"SELECT * FROM users WHERE id = " + id',
      after_snippet: 'sql`SELECT * FROM users WHERE id = ${id}`',
    }),
    applyFn: (content, recipe) => content.replace(recipe.before_snippet, recipe.after_snippet),
    ...overrides,
  };
}

async function withMutedWarn(fn) {
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    console.warn = origWarn;
  }
}

describe('buildOwnerScopedModule', () => {
  test('hashes ownerId and normalizes moduleHint deterministically', () => {
    const scoped = buildOwnerScopedModule('stripe:cus_123', '  SQL/Injection  ');
    expect(scoped).toMatch(/^owner:[0-9a-f]{24}:sql-injection$/);
    expect(scoped).not.toContain('cus_123');
    expect(buildOwnerScopedModule('  stripe:cus_123  ', 'sql/injection')).toBe(scoped);
  });

  test('produces distinct scopes for distinct owners and defaults invalid module hints', () => {
    const a = buildOwnerScopedModule('owner-a');
    const b = buildOwnerScopedModule('owner-b');
    expect(a).not.toBe(b);
    expect(a.endsWith(':unknown')).toBe(true);
    expect(buildOwnerScopedModule('owner-a', '!!!')).toBe(a);
    expect(buildOwnerScopedModule('owner-a', null)).toBe(a);
    expect(buildOwnerScopedModule('owner-a', 'auth_v2.rule-1').endsWith(':auth_v2.rule-1')).toBe(true);
  });

  test('rejects invalid ownerId values', () => {
    const invalid = [null, undefined, 42, '', '   ', 'a'.repeat(257), 'bad\nid', 'bad\x00id', 'bad\x7fid'];
    for (const bad of invalid) {
      expect(() => buildOwnerScopedModule(bad, 'xss')).toThrow('buildOwnerScopedModule: valid ownerId is required');
    }
    expect(buildOwnerScopedModule('a'.repeat(256), 'xss')).toMatch(/^owner:[0-9a-f]{24}:xss$/);
  });
});

describe('validateRelativeFilePath', () => {
  test('accepts and normalizes valid relative paths', () => {
    expect(validateRelativeFilePath('src/app.js')).toBe('src/app.js');
    expect(validateRelativeFilePath('index.js')).toBe('index.js');
    expect(validateRelativeFilePath('  src\\lib\\helper.js  ')).toBe('src/lib/helper.js');
    expect(validateRelativeFilePath('a'.repeat(1024))).toBe('a'.repeat(1024));
  });

  test('rejects absolute, traversal, malformed, oversized, and control-char paths', () => {
    const invalid = [
      null,
      undefined,
      123,
      '',
      '   ',
      'a'.repeat(1025),
      '/etc/passwd',
      '\\server\\share\\file.js',
      'C:\\Users\\app.js',
      'd:file.js',
      'src/',
      'src\\',
      '../secret.js',
      'src/../secret.js',
      './src/app.js',
      'src/./app.js',
      'src//app.js',
      'src/a\x00b.js',
      'src/a\nb.js',
      'src/a\x7fb.js',
    ];
    for (const pathValue of invalid) {
      expect(validateRelativeFilePath(pathValue)).toBeNull();
    }
  });
});

describe('resolveHostedRecipeOwnerId', () => {
  test('follows strict precedence: stripe > mcp > email > repo owner', () => {
    expect(
      resolveHostedRecipeOwnerId({
        stripeCustomerId: '  cus_AbC  ',
        mcpSubscriptionId: 'sub_1',
        email: 'user@example.com',
        owner: 'acme',
      })
    ).toBe('stripe:cus_AbC');

    expect(
      resolveHostedRecipeOwnerId({
        stripeCustomerId: '   ',
        mcpSubscriptionId: '  sub_XyZ  ',
        email: 'user@example.com',
        owner: 'acme',
      })
    ).toBe('mcp:sub_XyZ');

    expect(
      resolveHostedRecipeOwnerId({
        stripeCustomerId: 'bad\nid',
        email: '  Alice@Example.COM  ',
        owner: 'acme',
      })
    ).toBe('email:alice@example.com');

    expect(resolveHostedRecipeOwnerId({ owner: '  AcmeOrg  ' })).toBe('repo:github:acmeorg');
    expect(resolveHostedRecipeOwnerId({ owner: 'AcmeOrg', host: 'GitLab.com' })).toBe('repo:gitlab.com:acmeorg');
  });

  test('returns null when no valid identifier is present', () => {
    expect(resolveHostedRecipeOwnerId()).toBeNull();
    expect(resolveHostedRecipeOwnerId(null)).toBeNull();
    expect(resolveHostedRecipeOwnerId({ stripeCustomerId: '', email: 'bad\x00@example.com', owner: '   ' })).toBeNull();
  });
});

describe('findIntroducedSecrets', () => {
  test('returns empty array when no new secrets are introduced', () => {
    const orig = 'const x = 1;\n';
    const fixed = 'const x = 2;\n';
    expect(findIntroducedSecrets(orig, fixed)).toEqual([]);
  });

  test('detects newly introduced secret tokens across patterns', () => {
    const orig = 'const cfg = {};\n';
    const fakeAws = 'AKIA' + '0123456789ABCDEF';
    const fakeGh = 'ghp_' + 'a'.repeat(20);
    const fakePem = '-----BEGIN ' + 'RSA PRIVATE KEY-----';
    const fakeDb = 'postgres://' + 'admin:secretpass@db.example.com/app';
    const fakeStripe = 'sk_live_' + '1234567890abcd';
    const fakeBearer = 'Bearer ' + 'AbCdEfGhIjKlMnOpQrSt';

    expect(findIntroducedSecrets(orig, `const k = '${fakeAws}';`)).toContain(fakeAws);
    expect(findIntroducedSecrets(orig, `const k = '${fakeGh}';`)).toContain(fakeGh);
    expect(findIntroducedSecrets(orig, fakePem)).toContain(fakePem);
    expect(findIntroducedSecrets(orig, `const url = '${fakeDb}';`)).toEqual([fakeDb.slice(0, fakeDb.indexOf('@') + 1)]);
    expect(findIntroducedSecrets(orig, `const s = '${fakeStripe}';`)).toContain(fakeStripe);
    expect(findIntroducedSecrets(orig, `const h = '${fakeBearer}';`)).toContain(fakeBearer);
  });

  test('ignores secrets already present in originalContent', () => {
    const existingToken = 'ghp_' + 'b'.repeat(20);
    const newToken = 'ghp_' + 'c'.repeat(20);
    const orig = `const token = '${existingToken}';\nconst a = 1;\n`;
    const sameSecret = `const token = '${existingToken}';\nconst a = 2;\n`;
    const addedSecret = `const token = '${existingToken}';\nconst backup = '${newToken}';\n`;

    expect(findIntroducedSecrets(orig, sameSecret)).toEqual([]);
    expect(findIntroducedSecrets(orig, addedSecret)).toEqual([newToken]);
  });
});

describe('tryHostedFixRecipeLookup', () => {
  test('blocks invalid inputs without calling AI', async () => {
    const cases = [
      [null, 'invalid_owner_id'],
      [makeValidOpts({ ownerId: '   ' }), 'invalid_owner_id'],
      [makeValidOpts({ filePath: '../escape.js' }), 'invalid_file_path'],
      [makeValidOpts({ originalContent: '' }), 'invalid_original_content'],
      [makeValidOpts({ originalContent: 'abc\x00def' }), 'invalid_original_content'],
      [makeValidOpts({ issues: [] }), 'invalid_issues'],
      [makeValidOpts({ issues: 'not-an-array' }), 'invalid_issues'],
      [makeValidOpts({ issues: ['   '] }), 'invalid_issues'],
      [makeValidOpts({ issues: [{ module: 'xss' }] }), 'invalid_issues'],
      [makeValidOpts({ issues: [123] }), 'invalid_issues'],
    ];

    for (const [opts, expectedReason] of cases) {
      const res = await tryHostedFixRecipeLookup(opts);
      expect(res).toEqual({
        hit: false,
        aiCallsSaved: 0,
        shouldCallAi: false,
        status: 'BLOCKED',
        reason: expectedReason,
      });
    }
  });

  test('returns NOT CHECKED when store handle or callbacks are unavailable or throw', async () => {
    const noSql = await tryHostedFixRecipeLookup(makeValidOpts({ lookupFn: undefined, sql: undefined }));
    expect(noSql.status).toBe('NOT CHECKED');
    expect(noSql.reason).toBe('recipe_store_unavailable');
    expect(noSql.shouldCallAi).toBe(true);
    expect(noSql.hit).toBe(false);
    expect(typeof noSql.error).toBe('string');

    const badApply = await tryHostedFixRecipeLookup(makeValidOpts({ applyFn: null }));
    expect(badApply.status).toBe('NOT CHECKED');
    expect(badApply.reason).toBe('recipe_store_unavailable');

    const thrown = await tryHostedFixRecipeLookup(
      makeValidOpts({
        lookupFn: async () => {
          throw new Error('database offline');
        },
      })
    );
    expect(thrown.status).toBe('NOT CHECKED');
    expect(thrown.reason).toBe('recipe_store_unavailable');
    expect(thrown.shouldCallAi).toBe(true);
    expect(thrown.error).toContain('database offline');
  });

  test('applies a matching single-issue recipe with owner-scoped lookup arguments', async () => {
    let capturedArgs = null;
    const expectedScope = buildOwnerScopedModule('stripe:cus_12345', 'sql-injection');
    const res = await tryHostedFixRecipeLookup(
      makeValidOpts({
        ownerId: '  stripe:cus_12345  ',
        filePath: 'src\\db\\query.js',
        lookupFn: async (args) => {
          capturedArgs = args;
          return {
            id: '  rec-42  ',
            ownerId: 'stripe:cus_12345',
            module: expectedScope,
            before_snippet: '"SELECT * FROM users WHERE id = " + id',
            after_snippet: 'sql`SELECT * FROM users WHERE id = ${id}`',
          };
        },
      })
    );

    expect(capturedArgs).toEqual({
      sql: undefined,
      ownerId: 'stripe:cus_12345',
      module: expectedScope,
      rawModule: 'sql-injection',
      issue: 'Use parameterized query',
      filePath: 'src/db/query.js',
    });
    expect(res).toEqual({
      hit: true,
      aiCallsSaved: 1,
      estimatedAiCostUsd: 0,
      fixedContent: 'const query = sql`SELECT * FROM users WHERE id = ${id}`;\n',
      recipeId: 'rec-42',
      status: 'PASSED',
    });
  });

  test('generates deterministic recipeId when recipe.id is absent and supports empty after_snippet', async () => {
    const res = await tryHostedFixRecipeLookup(
      makeValidOpts({
        originalContent: 'debugger;\nconst ok = true;\n',
        lookupFn: async () => ({
          before_snippet: 'debugger;\n',
          after_snippet: '',
        }),
      })
    );

    expect(res.hit).toBe(true);
    expect(res.status).toBe('PASSED');
    expect(res.fixedContent).toBe('const ok = true;\n');
    expect(res.recipeId).toMatch(/^recipe:[0-9a-f]{16}$/);
  });

  test('chains multiple object issues sequentially and joins recipeIds', async () => {
    const seenModules = [];
    const res = await tryHostedFixRecipeLookup(
      makeValidOpts({
        originalContent: 'var a = eval(x);\nvar b = innerHTML;\n',
        issues: [
          { module: 'Code/Eval', message: 'Avoid eval' },
          { message: 'Avoid innerHTML' },
        ],
        moduleHint: 'dom-xss',
        lookupFn: async (args) => {
          seenModules.push(args.rawModule);
          if (args.issue === 'Avoid eval') {
            return { id: 'r1', before_snippet: 'eval(x)', after_snippet: 'JSON.parse(x)' };
          }
          return { id: 'r2', before_snippet: 'innerHTML', after_snippet: 'textContent' };
        },
      })
    );

    expect(seenModules).toEqual(['code-eval', 'dom-xss']);
    expect(res.hit).toBe(true);
    expect(res.recipeId).toBe('r1,r2');
    expect(res.fixedContent).toBe('var a = JSON.parse(x);\nvar b = textContent;\n');
  });

  test('returns PASSED recipe_miss when lookup or apply yields null/undefined', async () => {
    const lookupMiss = await tryHostedFixRecipeLookup(makeValidOpts({ lookupFn: async () => null }));
    expect(lookupMiss).toEqual({
      hit: false,
      aiCallsSaved: 0,
      shouldCallAi: true,
      status: 'PASSED',
      reason: 'recipe_miss',
    });

    const applyMiss = await tryHostedFixRecipeLookup(makeValidOpts({ applyFn: () => null }));
    expect(applyMiss).toEqual({
      hit: false,
      aiCallsSaved: 0,
      shouldCallAi: true,
      status: 'PASSED',
      reason: 'recipe_miss',
    });
  });

  test('blocks cross-owner recipes via ownerId, owner_id, or scoped module mismatch', async () => {
    const wrongOwnerId = await tryHostedFixRecipeLookup(
      makeValidOpts({
        lookupFn: async () => ({
          ownerId: 'stripe:other_customer',
          before_snippet: 'a',
          after_snippet: 'b',
        }),
      })
    );
    expect(wrongOwnerId.status).toBe('BLOCKED');
    expect(wrongOwnerId.reason).toBe('recipe_owner_mismatch');
    expect(wrongOwnerId.shouldCallAi).toBe(true);

    const wrongSnakeOwner = await tryHostedFixRecipeLookup(
      makeValidOpts({
        lookupFn: async () => ({
          owner_id: 'stripe:other_customer',
          before_snippet: 'a',
          after_snippet: 'b',
        }),
      })
    );
    expect(wrongSnakeOwner.reason).toBe('recipe_owner_mismatch');

    const wrongScopedModule = await tryHostedFixRecipeLookup(
      makeValidOpts({
        lookupFn: async () => ({
          module: buildOwnerScopedModule('stripe:other_customer', 'sql-injection'),
          before_snippet: 'a',
          after_snippet: 'b',
        }),
      })
    );
    expect(wrongScopedModule.reason).toBe('recipe_owner_mismatch');
  });

  test('blocks corrupted recipe payloads and apply failures', async () => {
    const emptyBefore = await tryHostedFixRecipeLookup(
      makeValidOpts({ lookupFn: async () => ({ before_snippet: '', after_snippet: 'x' }) })
    );
    expect(emptyBefore.reason).toBe('recipe_corrupted');

    const nonStringAfter = await tryHostedFixRecipeLookup(
      makeValidOpts({ lookupFn: async () => ({ before_snippet: 'x', after_snippet: 123 }) })
    );
    expect(nonStringAfter.reason).toBe('recipe_corrupted');

    const nulInSnippet = await tryHostedFixRecipeLookup(
      makeValidOpts({ lookupFn: async () => ({ before_snippet: 'x\x00', after_snippet: 'y' }) })
    );
    expect(nulInSnippet.reason).toBe('recipe_corrupted');

    const applyThrew = await withMutedWarn(() =>
      tryHostedFixRecipeLookup(
        makeValidOpts({
          applyFn: () => {
            throw new Error('patch failed');
          },
        })
      )
    );
    expect(applyThrew.status).toBe('BLOCKED');
    expect(applyThrew.reason).toBe('recipe_apply_failed');
    expect(applyThrew.shouldCallAi).toBe(true);

    const nonStringOutput = await tryHostedFixRecipeLookup(makeValidOpts({ applyFn: () => ({ bad: true }) }));
    expect(nonStringOutput.reason).toBe('recipe_output_invalid');
  });

  test('verifies applied output for emptiness, unchanged, corruption, bloat, and introduced secrets', async () => {
    const emptyOut = await tryHostedFixRecipeLookup(makeValidOpts({ applyFn: () => '' }));
    expect(emptyOut.reason).toBe('recipe_output_invalid');

    const unchangedOut = await tryHostedFixRecipeLookup(makeValidOpts({ applyFn: (content) => content }));
    expect(unchangedOut.reason).toBe('recipe_output_unchanged');

    const nulOut = await tryHostedFixRecipeLookup(makeValidOpts({ applyFn: () => 'fixed\x00content' }));
    expect(nulOut.reason).toBe('recipe_output_corrupted');

    const replacementCharOut = await tryHostedFixRecipeLookup(makeValidOpts({ applyFn: () => 'fixed\uFFFDcontent' }));
    expect(replacementCharOut.reason).toBe('recipe_output_corrupted');

    const preservedReplacementChar = await tryHostedFixRecipeLookup(
      makeValidOpts({
        originalContent: 'const label = "bad\uFFFDold";\n',
        applyFn: (content) => content.replace('old', 'new'),
      })
    );
    expect(preservedReplacementChar.hit).toBe(true);
    expect(preservedReplacementChar.status).toBe('PASSED');

    const bloatedOut = await tryHostedFixRecipeLookup(makeValidOpts({ applyFn: () => 'x'.repeat(70000) }));
    expect(bloatedOut.reason).toBe('recipe_output_corrupted');

    const fakeSecret = 'AKIA' + '9876543210FEDCBA';
    const secretOut = await tryHostedFixRecipeLookup(
      makeValidOpts({ applyFn: () => `const key = '${fakeSecret}';\n` })
    );
    expect(secretOut.status).toBe('BLOCKED');
    expect(secretOut.reason).toBe('recipe_secret_detected');
    expect(secretOut.shouldCallAi).toBe(true);
  });
});

describe('tryScreenedHostedRecipeLookup', () => {
  test('skips screeners when lookup does not hit', async () => {
    let outputCalled = false;
    let securityCalled = false;
    const res = await tryScreenedHostedRecipeLookup(
      makeValidOpts({
        lookupFn: async () => null,
        screenOutput: () => {
          outputCalled = true;
          return { ok: true };
        },
        screenSecurity: async () => {
          securityCalled = true;
          return { ok: true };
        },
      })
    );

    expect(res.hit).toBe(false);
    expect(res.reason).toBe('recipe_miss');
    expect(outputCalled).toBe(false);
    expect(securityCalled).toBe(false);
  });

  test('returns hit result when both screenOutput and screenSecurity pass', async () => {
    const res = await tryScreenedHostedRecipeLookup(
      makeValidOpts({
        screenOutput: () => ({ ok: true }),
        screenSecurity: async () => ({ ok: true, state: 'passed', classes: [] }),
      })
    );

    expect(res.hit).toBe(true);
    expect(res.status).toBe('PASSED');
    expect(res.aiCallsSaved).toBe(1);
  });

  test('blocks on screenOutput failure or throw without running screenSecurity', async () => {
    let securityCalled = false;
    const screened = await tryScreenedHostedRecipeLookup(
      makeValidOpts({
        screenOutput: () => ({ ok: false, reason: 'syntax_error' }),
        screenSecurity: async () => {
          securityCalled = true;
          return { ok: true };
        },
      })
    );
    expect(screened).toEqual({
      hit: false,
      aiCallsSaved: 0,
      shouldCallAi: true,
      status: 'BLOCKED',
      reason: 'recipe_output_screened',
      screenReason: 'syntax_error',
    });
    expect(securityCalled).toBe(false);

    const defaultReason = await tryScreenedHostedRecipeLookup(
      makeValidOpts({ screenOutput: () => ({ ok: false }) })
    );
    expect(defaultReason.reason).toBe('recipe_output_screened');
    expect(defaultReason.screenReason).toBe('not applied');

    const threw = await withMutedWarn(() =>
      tryScreenedHostedRecipeLookup(
        makeValidOpts({
          screenOutput: () => {
            throw new Error('parser crash');
          },
        })
      )
    );
    expect(threw.status).toBe('BLOCKED');
    expect(threw.reason).toBe('recipe_output_screened');
    expect(threw.shouldCallAi).toBe(true);
  });

  test('blocks on screenSecurity regression, not_checked verdict, or throw', async () => {
    const regression = await tryScreenedHostedRecipeLookup(
      makeValidOpts({
        screenSecurity: async () => ({ ok: false, state: 'failed', classes: ['sqli'] }),
      })
    );
    expect(regression).toEqual({
      hit: false,
      aiCallsSaved: 0,
      shouldCallAi: true,
      status: 'BLOCKED',
      reason: 'recipe_security_regression',
      securityVerdict: { ok: false, state: 'failed', classes: ['sqli'] },
    });

    const notChecked = await tryScreenedHostedRecipeLookup(
      makeValidOpts({
        screenSecurity: async () => ({ ok: false, state: 'not_checked', classes: [] }),
      })
    );
    expect(notChecked).toEqual({
      hit: false,
      aiCallsSaved: 0,
      shouldCallAi: true,
      status: 'BLOCKED',
      reason: 'recipe_security_not_checked',
      securityVerdict: { ok: false, state: 'not_checked', classes: [] },
    });

    const threw = await withMutedWarn(() =>
      tryScreenedHostedRecipeLookup(
        makeValidOpts({
          screenSecurity: async () => {
            throw new Error('scanner timeout');
          },
        })
      )
    );
    expect(threw.status).toBe('BLOCKED');
    expect(threw.reason).toBe('recipe_security_not_checked');
    expect(threw.shouldCallAi).toBe(true);
  });
});
