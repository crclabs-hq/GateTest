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
const { distillRecipes } = require('../src/core/flywheel-playback-engine');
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

describe('distillation into the default store follows the one telemetry decision', () => {
  const home = { GATETEST_TELEMETRY_DIR: '/tmp/gt-home-x' };
  function projectWith(cfg) {
    const dir = makeTempDir('gt-recipe-tel-');
    if (cfg) fs.writeFileSync(path.join(dir, '.gatetest.json'), JSON.stringify(cfg));
    return dir;
  }

  test('control: telemetry on (default) allows distilling into the default store', () => {
    const r = resolveRecipePath({}, home, projectWith(null));
    assert.equal(r.distill.allowed, true);
  });

  for (const [name, env, cfg, detail] of [
    ['GATETEST_NO_TELEMETRY=1', { GATETEST_NO_TELEMETRY: '1' }, null, 'GATETEST_NO_TELEMETRY'],
    ['GATETEST_TELEMETRY=0', { GATETEST_TELEMETRY: '0' }, null, 'GATETEST_TELEMETRY'],
    ['.gatetest.json telemetry:false', {}, { telemetry: false }, '.gatetest.json'],
  ]) {
    test(`${name}: not distilled, and the line says why`, () => {
      const r = resolveRecipePath({}, { ...home, ...env }, projectWith(cfg));
      assert.equal(r.distill.allowed, false);
      const line = describePlayback(r, { played: 0, recipes: 0 });
      assert.match(line, new RegExp(`not saved as recipes: telemetry is off \\(${detail.replace('.', '\\.')}`));
    });
  }

  test('an explicit --recipe file may be distilled into even with telemetry off', () => {
    const r = resolveRecipePath({ recipePath: '/x/r.json' }, { ...home, GATETEST_NO_TELEMETRY: '1' }, projectWith(null));
    assert.equal(r.distill.allowed, true);
  });
});

describe('distillation never uploads', () => {
  test('GATETEST_RECIPE_STORE_URL set: no network call, local file written', () => {
    const https = require('node:https');
    const http = require('node:http');
    const origS = https.request; const origP = http.request;
    let calls = 0;
    https.request = () => { calls++; throw new Error('network'); };
    http.request = () => { calls++; throw new Error('network'); };
    const saved = process.env.GATETEST_RECIPE_STORE_URL;
    process.env.GATETEST_RECIPE_STORE_URL = 'https://recipes.example.test/store';
    try {
      const dir = makeTempDir('gt-recipe-up-');
      const storePath = path.join(dir, 'recipes.json');
      const r = distillRecipes({
        originalContent: 'var x = 1;\n', fixedContent: 'const x = 1;\n',
        ruleKey: 'lint:no-var', fileExt: '.js', recipePath: storePath,
      });
      assert.equal(r.distilled, true, r.reason);
      assert.ok(fs.existsSync(storePath), 'local write happened (control: the path ran)');
      assert.equal(calls, 0, 'no network call');
    } finally {
      https.request = origS; http.request = origP;
      if (saved === undefined) delete process.env.GATETEST_RECIPE_STORE_URL; else process.env.GATETEST_RECIPE_STORE_URL = saved;
    }
  });
});

describe('ambiguous recipes are not played', () => {
  test('a before that occurs twice falls through; once plays (control)', async () => {
    const { dir, storePath } = setup();
    fs.writeFileSync(path.join(dir, 'a.js'), 'var x = 1;\nvar x = 1;\n');
    const out = await runFixBatch([FINDING], dir, 'k', { recipePath: storePath, maxAttempts: 1, _callClaude: stubModel().fn });
    assert.equal(out.recipe.played, 0);
    assert.match(fs.readFileSync(path.join(dir, 'a.js'), 'utf8'), /var x = 1;\nvar x = 1;/);
  });
});
