'use strict';
/**
 * An error or an empty input is NOT CHECKED, never "0 found / all good".
 * One case per trainer path that published a clean-looking zero over a
 * missing input on main (2026-10-25 nightly), plus the collector that turns
 * each report's notChecked into the workflow's red verdict.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const CC = require('../website/app/lib/trainers/confidence-calibrator.js');
const RAP = require('../website/app/lib/trainers/recipe-auto-promoter.js');
const CRP = require('../website/app/lib/trainers/cross-repo-promoter.js');

const ROOT = path.join(__dirname, '..');

test('confidence-calibrator: DATABASE_URL unset is NOT CHECKED (2026-10-25 printed "Rules analysed: 0")', async () => {
  const report = await CC.calibrate({ env: {} });
  assert.strictEqual(report.notChecked.length, 1);
  assert.match(report.notChecked[0].reason, /DATABASE_URL is not set/);
  const md = CC.renderMarkdown(report);
  assert.match(md, /NOT CHECKED/);
  assert.doesNotMatch(md, /No actionable suppression patterns yet/);
});

test('confidence-calibrator: a store that cannot be loaded is NOT CHECKED even with DATABASE_URL set', async () => {
  const report = await CC.calibrate({ env: { DATABASE_URL: 'postgres://x' }, _loadStore: () => { throw new Error('Cannot find module ../finding-feedback-store'); } });
  assert.strictEqual(report.notChecked.length, 1);
  assert.match(report.notChecked[0].reason, /could not be loaded/);
});

test('confidence-calibrator: plain Node cannot load the TypeScript store, so the nightly never read the DB', async () => {
  // Measured: website/app/lib/finding-feedback-store.ts has no .js twin, and
  // the trainer runs under plain `node`. Pinned so a fix to the loader shows up.
  const report = await CC.calibrate({ env: { DATABASE_URL: 'postgres://127.0.0.1:1/none' } });
  assert.strictEqual(report.rulesAnalysed, 0);
  assert.strictEqual(report.notChecked.length, 1);
  assert.match(report.notChecked[0].reason, /could not be loaded/);
});

test('confidence-calibrator: statsByRule throwing is NOT CHECKED', async () => {
  const report = await CC.calibrate({ statsByRule: async () => { throw new Error('connection refused'); } });
  assert.match(report.notChecked[0].reason, /connection refused/);
});

test('confidence-calibrator: a real read with no dismissals is a checked zero', async () => {
  const report = await CC.calibrate({ statsByRule: async () => [] });
  assert.deepStrictEqual(report.notChecked, []);
  assert.doesNotMatch(CC.renderMarkdown(report), /NOT CHECKED/);
});

test('recipe-auto-promoter carries the recipe-promoter NOT CHECKED forward', async () => {
  const dir = makeTempDir('gt-rap-');
  const report = await RAP.autoPromote({
    repoRoot: dir, dryRun: true,
    recipeReport: { proposalsTotal: 0, proposals: [], notChecked: [{ input: 'session-fixes', reason: 'x does not exist' }] },
  });
  assert.deepStrictEqual(report.notChecked, [{ input: 'session-fixes', reason: 'x does not exist' }]);
  const md = RAP.renderMarkdown(report);
  assert.match(md, /NOT CHECKED/);
  assert.doesNotMatch(md, /No high-confidence token-swap proposals yet/);
});

test('cross-repo-promoter: a missing session-fix corpus is NOT CHECKED, not "No vectors promoted"', async () => {
  const dir = makeTempDir('gt-crp-');
  const report = await CRP.promote({
    repoRoot: dir,
    corpusDir: path.join(dir, 'corpus'),
    sessionFixPath: path.join(dir, 'absent.jsonl'),
    fixAttemptPath: path.join(dir, 'absent2.jsonl'),
  });
  assert.ok(report.notChecked.some((n) => n.input === 'session-fixes'));
  const md = CRP.renderMarkdown(report);
  assert.match(md, /NOT CHECKED/);
  assert.doesNotMatch(md, /No vectors promoted this run/);
});

test('cross-repo-promoter: a corpus dir that cannot be created is NOT CHECKED', async () => {
  const dir = makeTempDir('gt-crp2-');
  const blocker = path.join(dir, 'file');
  fs.writeFileSync(blocker, 'x');
  const report = await CRP.promote({
    repoRoot: dir,
    corpusDir: path.join(blocker, 'corpus'),
    sessionFixPath: path.join(dir, 'absent.jsonl'),
  });
  assert.ok(report.notChecked.some((n) => n.input === 'cross-repo-corpus'));
});

test('scripts/ops/trainer-not-checked.js prints one line per NOT CHECKED entry, and nothing for clean reports', () => {
  const dir = makeTempDir('gt-tnc-');
  fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify({ notChecked: [{ input: 'session-fixes', reason: 'missing' }] }));
  fs.writeFileSync(path.join(dir, 'b.json'), JSON.stringify({ notChecked: [] }));
  fs.writeFileSync(path.join(dir, 'c.json'), 'not json');
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/ops/trainer-not-checked.js'),
    `pattern-miner=${path.join(dir, 'a.json')}`, `hacker-news=${path.join(dir, 'b.json')}`,
    `adversarial-mutator=${path.join(dir, 'c.json')}`, `recipe-promoter=${path.join(dir, 'absent.json')}`], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.deepStrictEqual(lines, [
    'pattern-miner: session-fixes: missing',
    'adversarial-mutator: its report is not valid JSON, so whether it checked anything is unknown',
    'recipe-promoter: no report was written, so it did not run to completion',
  ]);
});

test('the nightly workflow collects every trainer report\'s NOT CHECKED before it publishes', () => {
  const yml = fs.readFileSync(path.join(ROOT, '.gluecron/workflows/trainer-nightly.yml'), 'utf8');
  const collect = yml.indexOf('node scripts/ops/trainer-not-checked.js');
  const publish = yml.indexOf('name: Open / update trainer PR');
  assert.ok(collect > 0, 'trainer-not-checked.js is run');
  assert.ok(collect < publish, 'and before the PR step, so the PR body lists it');
  const call = yml.slice(collect, publish);
  for (const name of ['pattern-miner', 'recipe-promoter', 'regression-test-generator', 'adversarial-mutator',
    'recipe-auto-promoter', 'cross-repo-promoter', 'confidence-calibrator', 'hacker-news']) {
    assert.ok(call.includes(`${name}=.gatetest-train/`), `${name} is collected`);
  }
  assert.match(call, />> \.gatetest-train\/not-checked\.txt/);
  // A trainer that crashed must not hand on last night's JSON.
  for (const name of ['adversarial-mutator', 'recipe-auto-promoter', 'cross-repo-promoter', 'confidence-calibrator', 'hacker-news']) {
    assert.ok(yml.includes(`rm -f "$HOME/.gatetest/trainers/${name}-latest.json"`), `${name}: stale latest.json removed before the run`);
  }
});
