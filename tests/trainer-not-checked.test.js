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

test('confidence-calibrator: a reader that cannot be made is NOT CHECKED even with DATABASE_URL set', async () => {
  const report = await CC.calibrate({ env: { DATABASE_URL: 'postgres://x' }, _makeReader: () => { throw new Error('no driver'); } });
  assert.strictEqual(report.notChecked.length, 1);
  assert.match(report.notChecked[0].reason, /could not be read \(no driver\)/);
});

test('confidence-calibrator: an unreachable box-local PostgreSQL DATABASE_URL fails closed as NOT CHECKED', async () => {
  const report = await CC.calibrate({ env: { DATABASE_URL: 'postgres://u:p@127.0.0.1:1/none' } });
  assert.strictEqual(report.rulesAnalysed, 0);
  assert.strictEqual(report.notChecked.length, 1);
  assert.match(report.notChecked[0].reason, /reading finding_dismissals failed.*ECONNREFUSED/);
});

test('confidence-calibrator: a box-local PostgreSQL DATABASE_URL is read via pg (control: the rows come back as the store shape)', async () => {
  const events = [];
  const pgClientFactory = (cfg) => ({
    async connect() { events.push(['connect', cfg.connectionString]); },
    async query(sql, params) {
      events.push(['query', sql, params]);
      const rows = /GROUP BY rule, reason/.test(sql)
        ? [{ rule: 'r1', reason: 'false-positive', n: 4 }, { rule: 'r1', reason: 'other', n: 1 }]
        : [{ rule: 'r1', total_dismissals: 5, unique_scans: 4, unique_ips: 4, first_seen_at: new Date('2026-10-01T00:00:00Z'), last_seen_at: new Date('2026-10-30T00:00:00Z') }];
      return { rows };
    },
    async end() { events.push(['end']); },
  });
  const report = await CC.calibrate({ env: { DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/gt' }, pgClientFactory });
  assert.deepStrictEqual(report.notChecked, []);
  assert.strictEqual(report.rulesAnalysed, 1);
  assert.strictEqual(report.recommendations[0].kind, 'downgrade-severity');
  assert.strictEqual(events[0][0], 'connect');
  assert.strictEqual(events[events.length - 1][0], 'end');
});

test('confidence-calibrator: a Neon DATABASE_URL is read over HTTP (control: the rows come back as the store shape)', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const q = JSON.parse(init.body).query;
    const rows = /GROUP BY rule, reason/.test(q)
      ? [{ rule: 'r1', reason: 'false-positive', n: 4 }, { rule: 'r1', reason: 'other', n: 1 }]
      : [{ rule: 'r1', total_dismissals: 5, unique_scans: 4, unique_ips: 4, first_seen_at: '2026-10-01T00:00:00Z', last_seen_at: '2026-10-30T00:00:00Z' }];
    return { ok: true, status: 200, json: async () => ({ rows }) };
  };
  const report = await CC.calibrate({ env: { DATABASE_URL: 'postgres://u:p@ep-x-pooler.eu.neon.tech/db' }, fetchImpl });
  assert.deepStrictEqual(report.notChecked, []);
  assert.strictEqual(report.rulesAnalysed, 1);
  assert.strictEqual(report.recommendations[0].kind, 'downgrade-severity');
  assert.strictEqual(calls[0].url, 'https://ep-x-pooler.eu.neon.tech/sql');
});

test('confidence-calibrator: an HTTP failure from the database is NOT CHECKED, not an empty table', async () => {
  const fetchImpl = async () => ({ ok: false, status: 401, json: async () => ({}) });
  const report = await CC.calibrate({ env: { DATABASE_URL: 'postgres://u:p@ep-x.neon.tech/db' }, fetchImpl });
  assert.strictEqual(report.notChecked.length, 1);
  assert.match(report.notChecked[0].reason, /HTTP 401/);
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

test('trainer-not-checked: an unset DATABASE_URL already said by the workflow is not said twice (control: other reasons stay)', () => {
  const { alreadySaid } = require('../scripts/ops/trainer-not-checked.js');
  const said = "confidence-calibrator: DATABASE_URL is not set in Gluecron's secrets, so its report is empty\n";
  assert.strictEqual(alreadySaid(said, 'confidence-calibrator: finding_dismissals: DATABASE_URL is not set, so none'), true);
  assert.strictEqual(alreadySaid(said, 'confidence-calibrator: finding_dismissals: HTTP 401'), false);
  assert.strictEqual(alreadySaid(said, 'pattern-miner: x: DATABASE_URL is not set'), false);
  assert.strictEqual(alreadySaid('', 'confidence-calibrator: finding_dismissals: DATABASE_URL is not set'), false);
});
