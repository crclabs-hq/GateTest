'use strict';
/**
 * The pattern-miner must not publish test fixtures as production data, and
 * must not publish a missing input as an empty-but-clean one.
 *
 * Evidence (docs/trainer/2026-10-25-pattern-miner.json, measured on main):
 * the top rule keys were `totally-novel-rule` 532, `rule-A` 95,
 * `novel-rule-x` 95, `no-such-rule` 95, `test-rule-key` 95, every one a
 * fixture from tests/try-fix.test.js or tests/flywheel-playback-engine.test.js
 * that the suite had appended to the runner's ~/.gatetest store.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const PM = require('../website/app/lib/trainers/pattern-miner.js');
const RP = require('../website/app/lib/trainers/recipe-promoter.js');
const RTG = require('../website/app/lib/trainers/regression-test-generator.js');

const REPORT_2026_10_25 = require('../docs/trainer/2026-10-25-pattern-miner.json');

function writeJsonl(dir, name, records) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : ''));
  return p;
}

// Rebuild the fix-attempt store from the published 2026-10-25 counts.
function attemptsFrom2026_10_25() {
  const out = [];
  for (const { ruleKey, attempts } of REPORT_2026_10_25.topRuleKeysByAttempts) {
    for (let i = 0; i < attempts; i++) {
      out.push({ ts: '2026-10-24T00:00:00Z', layer: 'claude', success: true, issueRuleKey: ruleKey === '(unspecified)' ? null : ruleKey });
    }
  }
  return out;
}

const SESSION_FIXES = [
  { commitSha: 'a'.repeat(40), subject: 'fix(security): x', module: 'security', testsAdded: 1 },
  { commitSha: 'b'.repeat(40), subject: 'fix(admin): y', module: 'admin', testsAdded: 1 },
];

test('fixture rule keys from the 2026-10-25 report are excluded from the rule table and flagged', async () => {
  const dir = makeTempDir('gt-pm-fx-');
  const report = await PM.mine({
    sessionFixPath: writeJsonl(dir, 's.jsonl', SESSION_FIXES),
    fixAttemptPath: writeJsonl(dir, 'f.jsonl', attemptsFrom2026_10_25()),
    mcpTelemetryPath: writeJsonl(dir, 'm.jsonl', [{ tool: 'scan_local', success: true }]),
  });
  const keys = report.topRuleKeysByAttempts.map((r) => r.ruleKey);
  for (const fixture of ['totally-novel-rule', 'rule-A', 'novel-rule-x', 'no-such-rule', 'test-rule-key']) {
    assert.ok(!keys.includes(fixture), `${fixture} is a test fixture and must not be ranked as production data`);
  }
  assert.strictEqual(report.fixtureRecordsExcluded.count, 532 + 95 * 4);
  assert.deepStrictEqual(Object.keys(report.fixtureRecordsExcluded.keys).sort(),
    ['no-such-rule', 'novel-rule-x', 'rule-A', 'test-rule-key', 'totally-novel-rule']);
  const nc = report.notChecked.find((n) => n.input === 'fix-attempts');
  assert.ok(nc, 'a contaminated fix-attempt store is NOT CHECKED, not production data');
  assert.match(nc.reason, /test/i);
  assert.ok(!report.recommendations.some((r) => r.kind === 'flywheel-not-maturing'),
    'no flywheel-maturity recommendation from a store the test suite wrote into');

  const md = PM.renderMarkdown(report);
  assert.match(md, /NOT CHECKED/);
  assert.doesNotMatch(md, /`totally-novel-rule`/);
});

test('a missing session-fix store is NOT CHECKED, not "all modules are tested"', async () => {
  const dir = makeTempDir('gt-pm-miss-');
  const report = await PM.mine({
    sessionFixPath: path.join(dir, 'absent.jsonl'),
    fixAttemptPath: writeJsonl(dir, 'f.jsonl', [{ layer: 'ast', success: true, issueRuleKey: 'js-eval' }]),
    mcpTelemetryPath: writeJsonl(dir, 'm.jsonl', [{ tool: 'scan_local', success: true }]),
  });
  const nc = report.notChecked.find((n) => n.input === 'session-fixes');
  assert.ok(nc);
  assert.match(nc.reason, /does not exist/);
  const md = PM.renderMarkdown(report);
  assert.match(md, /NOT CHECKED/);
  assert.doesNotMatch(md, /All modules are at/);
  assert.doesNotMatch(md, /No recurring patterns yet/);
});

test('an empty session-fix store is NOT CHECKED too', async () => {
  const dir = makeTempDir('gt-pm-empty-');
  const report = await PM.mine({
    sessionFixPath: writeJsonl(dir, 's.jsonl', []),
    fixAttemptPath: writeJsonl(dir, 'f.jsonl', [{ layer: 'ast', success: true, issueRuleKey: 'js-eval' }]),
    mcpTelemetryPath: writeJsonl(dir, 'm.jsonl', [{ tool: 'scan_local', success: true }]),
  });
  assert.ok(report.notChecked.some((n) => n.input === 'session-fixes' && /empty/.test(n.reason)));
});

test('clean, present inputs carry no NOT CHECKED', async () => {
  const dir = makeTempDir('gt-pm-clean-');
  const report = await PM.mine({
    sessionFixPath: writeJsonl(dir, 's.jsonl', SESSION_FIXES),
    fixAttemptPath: writeJsonl(dir, 'f.jsonl', [{ layer: 'ast', success: true, issueRuleKey: 'js-eval' }]),
    mcpTelemetryPath: writeJsonl(dir, 'm.jsonl', [{ tool: 'scan_local', success: true }]),
  });
  assert.deepStrictEqual(report.notChecked, []);
  assert.strictEqual(report.fixtureRecordsExcluded.count, 0);
  assert.doesNotMatch(PM.renderMarkdown(report), /NOT CHECKED/);
});

test('recipe-promoter and regression-test-generator carry a missing session-fix input forward as NOT CHECKED', async () => {
  const dir = makeTempDir('gt-pm-down-');
  const opts = {
    repoRoot: dir,
    sessionFixPath: path.join(dir, 'absent.jsonl'),
    fixAttemptPath: writeJsonl(dir, 'f.jsonl', []),
  };
  const rp = await RP.propose(opts);
  assert.ok(rp.notChecked.some((n) => n.input === 'session-fixes'));
  assert.match(RP.renderMarkdown(rp), /NOT CHECKED/);
  assert.doesNotMatch(RP.renderMarkdown(rp), /No recurring patterns met the threshold/);

  const rtg = await RTG.generate({ ...opts, dryRun: true });
  assert.ok(rtg.notChecked.some((n) => n.input === 'session-fixes'));
  assert.match(RTG.renderMarkdown(rtg), /NOT CHECKED/);
  assert.doesNotMatch(RTG.renderMarkdown(rtg), /No under-tested modules met the threshold/);
});
