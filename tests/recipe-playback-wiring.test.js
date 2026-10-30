'use strict';
/**
 * GT-F.10: a saved recipe is played back by `gatetest fix` with zero model
 * calls, the recipe count moves, "no recipe" is said out loud, and an
 * untrusted scan never reads a recipe store. Each behaviour has its control.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeTempDir } = require('./helpers/tmp-dir');
const { runFixBatch } = require('../src/core/cli-fix-orchestrator');
const { resolveRecipePath, describePlayback } = require('../src/core/recipe-store-path');
const { runWithTrust } = require('../src/core/trust-context');

const FINDING = { file: 'a.js', moduleName: 'lint', checkName: 'no-var', message: 'use const', severity: 'error' };
const RULE_KEY = 'lint:no-var — use const';

function setup() {
  const dir = makeTempDir('gt-recipe-wiring-');
  fs.writeFileSync(path.join(dir, 'a.js'), 'var x = 1;\nmodule.exports = x;\n');
  const storePath = path.join(dir, 'recipes.json');
  const recipe = {
    id: 'r1', ruleKey: RULE_KEY, module: 'unknown', fileExt: '.js',
    before: 'var x = 1;', after: 'const x = 1;', confidence: 'stable', applicationCount: 0, derivationCount: 0,
  };
  fs.writeFileSync(storePath, JSON.stringify({ version: 1, recipes: [recipe] }));
  return { dir, storePath };
}

function stubModel() {
  const calls = [];
  return { calls, fn: async () => { calls.push(1); throw new Error('the model must not be called'); } };
}

describe('recipe playback in the fix path', () => {
  test('a saved stable recipe is applied with zero model calls and its count moves', async () => {
    const { dir, storePath } = setup();
    const model = stubModel();
    const out = await runFixBatch([FINDING], dir, 'k', { recipePath: storePath, _callClaude: model.fn });
    assert.equal(model.calls.length, 0, 'no model call');
    assert.equal(out.accepted.length, 1);
    assert.match(fs.readFileSync(path.join(dir, 'a.js'), 'utf8'), /const x = 1;/);
    assert.equal(out.recipe.played, 1);
    assert.match(out.recipe.line, /1 fix\(es\) applied from the recipe store with no model call/);
    const stored = JSON.parse(fs.readFileSync(storePath, 'utf8')).recipes[0];
    assert.equal(stored.applicationCount, 1, 'the recipe count moved');
  });

  test('works without an API key (a recipe needs no model)', async () => {
    const { dir, storePath } = setup();
    const out = await runFixBatch([FINDING], dir, '', { recipePath: storePath });
    assert.equal(out.recipe.played, 1);
  });

  test('control: a dry run applies nothing and leaves the count alone', async () => {
    const { dir, storePath } = setup();
    const out = await runFixBatch([FINDING], dir, 'k', { recipePath: storePath, dryRun: true, _callClaude: stubModel().fn });
    assert.equal(out.accepted.length, 1);
    assert.match(fs.readFileSync(path.join(dir, 'a.js'), 'utf8'), /var x = 1;/);
    assert.equal(JSON.parse(fs.readFileSync(storePath, 'utf8')).recipes[0].applicationCount, 0);
  });

  test('control: a low-confidence recipe is not played back', async () => {
    const { dir, storePath } = setup();
    const store = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    store.recipes[0].confidence = 'low';
    fs.writeFileSync(storePath, JSON.stringify(store));
    const model = stubModel();
    const out = await runFixBatch([FINDING], dir, 'k', { recipePath: storePath, maxAttempts: 1, _callClaude: model.fn });
    assert.equal(out.recipe.played, 0);
    assert.ok(model.calls.length > 0, 'falls through to the model');
    assert.match(out.recipe.line, /not played back/);
  });

  test('no recipe store says so, never silence', async () => {
    const { dir } = setup();
    const missing = path.join(dir, 'nope', 'recipes.json');
    const out = await runFixBatch([FINDING], dir, 'k', { recipePath: missing, maxAttempts: 1, _callClaude: stubModel().fn });
    assert.equal(out.recipe.played, 0);
    assert.match(out.recipe.line, /no recipe: not played back/);
  });
});

describe('untrusted scans ignore a recipe store', () => {
  test('an untrusted scan refuses a supplied recipe path', async () => {
    const { dir, storePath } = setup();
    const out = await runFixBatch([FINDING], dir, 'k', { recipePath: storePath, trust: 'untrusted', maxAttempts: 1, _callClaude: stubModel().fn });
    assert.equal(out.recipe.state, 'refused');
    assert.equal(out.recipe.played, 0);
    assert.match(fs.readFileSync(path.join(dir, 'a.js'), 'utf8'), /var x = 1;/, 'recipe not applied');
    assert.match(out.recipe.line, /not played back \(recipes are not played back in an untrusted scan/);
  });

  test('the runWithTrust scope refuses too; the trusted control resolves the path', () => {
    const env = {};
    assert.equal(runWithTrust('untrusted', () => resolveRecipePath({ recipePath: '/x/r.json' }, env)).state, 'refused');
    const ok = resolveRecipePath({ recipePath: '/x/r.json' }, env);
    assert.equal(ok.state, 'configured');
    assert.equal(ok.path, path.resolve('/x/r.json'));
  });

  test('the default path is the account store, not inside the project', () => {
    const r = resolveRecipePath({}, { GATETEST_TELEMETRY_DIR: '/tmp/gt-home' });
    assert.equal(r.state, 'default');
    assert.equal(r.path, path.join(path.resolve('/tmp/gt-home'), 'recipes.json'));
    assert.match(describePlayback(r, { played: 0, recipes: 0 }), /no recipe: not played back/);
  });
});
