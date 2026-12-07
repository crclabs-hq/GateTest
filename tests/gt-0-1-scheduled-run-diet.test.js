'use strict';

const { describe, it } = require('node:test');
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  estimateCronRunsPerDay,
  extractWorkflowCronExpressions,
  auditScheduledWorkflowDiet,
  auditRepoScheduledDiet,
} = require('../src/core/scheduled-run-diet');

const ROOT = path.resolve(__dirname, '..');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-0-1-diet-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('estimateCronRunsPerDay', () => {
  it('computes exact daily and weekly cadence for standard 5-field crons', () => {
    const cases = [
      ['*/5 * * * *', 288, 2016],
      ['0 * * * *', 24, 168],
      ['11 */3 * * *', 8, 56],
      ['13,43 * * * *', 48, 336],
      ['20 2 * * *', 1, 7],
      ['0 2 * * 0', 1 / 7, 1],
      ['0 2 * * 7', 1 / 7, 1],
      ['0 2 * * 0,7', 1 / 7, 1],
      ['0 9-17/2 * * 1-5', 25 / 7, 25],
      ['0 0 1 * *', 12 / 365, (12 * 7) / 365],
      ['0 0 1 1 *', 1 / 365, 7 / 365],
    ];
    for (const [expr, expectedDay, expectedWeek] of cases) {
      const res = estimateCronRunsPerDay(expr);
      assert.equal(res.ok, true, expr);
      assert.ok(Math.abs(res.runsPerDay - expectedDay) < 1e-9, `${expr} day=${res.runsPerDay}`);
      assert.ok(Math.abs(res.runsPerWeek - expectedWeek) < 1e-9, `${expr} week=${res.runsPerWeek}`);
    }
  });

  it('returns NOT CHECKED on malformed cron expressions', () => {
    const bad = [
      '', '   ', null, 42, '* * * *', '* * * * * *', '60 * * * *', '* 24 * * *',
      '* * 0 * *', '* * * 13 *', '* * * * 8', '*/0 * * * *', '10-5 * * * *',
      '1,,2 * * * *', '*/5/2 * * * *', 'abc * * * *',
    ];
    for (const expr of bad) {
      const res = estimateCronRunsPerDay(expr);
      assert.equal(res.ok, false, String(expr));
      assert.equal(res.status, 'NOT CHECKED', String(expr));
      assert.ok(typeof res.reason === 'string' && res.reason.length > 0);
    }
  });
});

describe('extractWorkflowCronExpressions', () => {
  it('extracts active crons and ignores comments, block scalars, and dispatch inputs', () => {
    const yaml = [
      '# - cron: "*/5 * * * *"',
      'on:',
      '  schedule:',
      '    - cron: \'30 5 * * *\' # nightly',
      '    - cron: "0 2 * * 0"',
      '    - cron: 15 3 * * *',
      '  workflow_dispatch:',
      '    inputs:',
      '      cron:',
      '        description: override',
      'jobs:',
      '  j:',
      '    steps:',
      '      - run: |',
      '          - cron: "*/1 * * * *"',
    ].join('\n');
    const crons = extractWorkflowCronExpressions(yaml);
    assert.deepEqual(crons.map((c) => c.expression), ['30 5 * * *', '0 2 * * 0', '15 3 * * *']);
    assert.ok(crons.every((c) => c.malformedReason === null));
  });

  it('flags unterminated quoted crons and empty cron values as malformed', () => {
    const crons = extractWorkflowCronExpressions("on:\n  schedule:\n    - cron: '0 4 * * *\n    - cron:\n");
    assert.equal(crons.length, 2);
    assert.match(crons[0].malformedReason, /unterminated/);
    assert.match(crons[1].malformedReason, /empty/);
  });
});

describe('auditScheduledWorkflowDiet (control pairs)', () => {
  const wf = (name, cron) => ({ path: `.gluecron/workflows/${name}`, content: `on:\n  schedule:\n    - cron: '${cron}'\n` }); // retired-ok: test fixture path

  it('positive control: flags hourly and every-5-min high-frequency cron waste', () => {
    const hourly = auditScheduledWorkflowDiet([wf('noisy-hourly.yml', '0 * * * *')]);
    assert.equal(hourly.status, 'BLOCKED');
    assert.equal(hourly.totalRunsPerDay, 24);
    assert.ok(hourly.violations.some((v) => v.code === 'workflow-exceeds-daily-cap'));
    assert.ok(hourly.violations.some((v) => v.code === 'total-exceeds-daily-cap'));

    const every5 = auditScheduledWorkflowDiet([wf('spam.yml', '*/5 * * * *')]);
    assert.equal(every5.status, 'BLOCKED');
    assert.equal(every5.totalRunsPerDay, 288);
    assert.equal(every5.workflows[0].status, 'BLOCKED');
  });

  it('positive control: flags repo total exceeding maxTotalRunsPerDay even when each workflow <= 1/day', () => {
    const res = auditScheduledWorkflowDiet(
      [wf('a.yml', '0 1 * * *'), wf('b.yml', '0 2 * * *'), wf('c.yml', '0 3 * * *'), wf('d.yml', '0 4 * * *')],
      { maxRunsPerWorkflowPerDay: 1, maxTotalRunsPerDay: 3 },
    );
    assert.equal(res.status, 'BLOCKED');
    assert.equal(res.totalRunsPerDay, 4);
    assert.deepEqual(res.violations.map((v) => v.code), ['total-exceeds-daily-cap']);
  });

  it('negative control: clean daily and weekly schedules within caps PASS with zero violations', () => {
    const res = auditScheduledWorkflowDiet([
      wf('nightly.yml', '0 3 * * *'),
      wf('weekly.yml', '0 2 * * 0'),
      { path: 'ci.yml', content: 'on:\n  push:\n    branches: [main]\n' },
    ]);
    assert.equal(res.status, 'PASSED');
    assert.deepEqual(res.violations, []);
    assert.ok(Math.abs(res.totalRunsPerDay - (1 + 1 / 7)) < 1e-9);
  });

  it('honors allowHighFreqWorkflows for per-workflow cap while counting toward repo total', () => {
    const allowed = auditScheduledWorkflowDiet(
      [wf('probe.yml', '11 */3 * * *'), wf('nightly.yml', '0 3 * * *')],
      { maxRunsPerWorkflowPerDay: 1, maxTotalRunsPerDay: 12, allowHighFreqWorkflows: ['probe.yml'] },
    );
    assert.equal(allowed.status, 'PASSED');
    assert.equal(allowed.totalRunsPerDay, 9);
    assert.equal(allowed.workflows[0].allowlisted, true);

    const overTotal = auditScheduledWorkflowDiet(
      [wf('probe.yml', '0 * * * *')],
      { maxRunsPerWorkflowPerDay: 1, maxTotalRunsPerDay: 12, allowHighFreqWorkflows: ['probe.yml'] },
    );
    assert.equal(overTotal.status, 'BLOCKED');
    assert.deepEqual(overTotal.violations.map((v) => v.code), ['total-exceeds-daily-cap']);
  });

  it('returns NOT CHECKED (never PASSED) on malformed crons, unreadable content, or invalid options', () => {
    const badCron = auditScheduledWorkflowDiet([wf('broken.yml', '99 * * * *')]);
    assert.equal(badCron.status, 'NOT CHECKED');
    assert.equal(badCron.violations[0].code, 'malformed-cron');

    const unreadable = auditScheduledWorkflowDiet([{ path: 'x.yml', content: null }]);
    assert.equal(unreadable.status, 'NOT CHECKED');
    assert.equal(unreadable.violations[0].code, 'unreadable-workflow');

    assert.equal(auditScheduledWorkflowDiet('not-an-array').status, 'NOT CHECKED');
    assert.equal(auditScheduledWorkflowDiet([], { maxTotalRunsPerDay: -1 }).status, 'NOT CHECKED');
  });
});

describe('auditRepoScheduledDiet (disk & real repo)', () => {
  it('returns NOT CHECKED on missing or empty workflow directories and PASSED on clean temp repo', () => {
    withTempDir((dir) => {
      assert.equal(auditRepoScheduledDiet(dir).status, 'NOT CHECKED');
      const wfDir = path.join(dir, 'workflows');
      fs.mkdirSync(wfDir, { recursive: true });
      assert.equal(auditRepoScheduledDiet(dir, { workflowsDir: 'workflows' }).status, 'NOT CHECKED');
      fs.writeFileSync(path.join(wfDir, 'daily.yml'), "on:\n  schedule:\n    - cron: '15 3 * * *'\n");
      const clean = auditRepoScheduledDiet(dir, { workflowsDir: 'workflows' });
      assert.equal(clean.status, 'PASSED');
      assert.equal(clean.totalRunsPerDay, 1);
    });
  });

  it('resolves .merjax/workflows only when it is a readable directory containing workflow YAML (control pairs)', () => {
    const legacyRel = path.join('.gluecron', 'workflows'); // retired-ok: test fixture path
    const merjaxRel = path.join('.merjax', 'workflows');
    const dailyYaml = "on:\n  schedule:\n    - cron: '15 3 * * *'\n";
    const weeklyYaml = "on:\n  schedule:\n    - cron: '0 2 * * 0'\n";

    // Missing .merjax/workflows -> falls back to legacy dir
    withTempDir((dir) => {
      fs.mkdirSync(path.join(dir, legacyRel), { recursive: true });
      fs.writeFileSync(path.join(dir, legacyRel, 'ci.yml'), dailyYaml);
      const res = auditRepoScheduledDiet(dir);
      assert.equal(res.status, 'PASSED');
      assert.equal(res.workflowsDir, path.resolve(dir, legacyRel));
      assert.equal(res.totalRunsPerDay, 1);
    });

    // Empty .merjax/workflows or .gitkeep only while legacy dir has ci.yml -> falls back to legacy dir
    withTempDir((dir) => {
      fs.mkdirSync(path.join(dir, legacyRel), { recursive: true });
      fs.writeFileSync(path.join(dir, legacyRel, 'ci.yml'), dailyYaml);
      fs.mkdirSync(path.join(dir, merjaxRel), { recursive: true });
      const emptyRes = auditRepoScheduledDiet(dir);
      assert.equal(emptyRes.status, 'PASSED');
      assert.equal(emptyRes.workflowsDir, path.resolve(dir, legacyRel));

      fs.writeFileSync(path.join(dir, merjaxRel, '.gitkeep'), '');
      const gitkeepRes = auditRepoScheduledDiet(dir);
      assert.equal(gitkeepRes.status, 'PASSED');
      assert.equal(gitkeepRes.workflowsDir, path.resolve(dir, legacyRel));
    });

    // Non-directory file at .merjax/workflows -> falls back safely to legacy dir without crashing
    withTempDir((dir) => {
      fs.mkdirSync(path.join(dir, legacyRel), { recursive: true });
      fs.writeFileSync(path.join(dir, legacyRel, 'ci.yml'), dailyYaml);
      fs.mkdirSync(path.join(dir, '.merjax'), { recursive: true });
      fs.writeFileSync(path.join(dir, merjaxRel), 'not a directory\n');
      const res = auditRepoScheduledDiet(dir);
      assert.equal(res.status, 'PASSED');
      assert.equal(res.workflowsDir, path.resolve(dir, legacyRel));
    });

    // .merjax/workflows/ci.yml present -> prefers .merjax/workflows over legacy dir
    withTempDir((dir) => {
      fs.mkdirSync(path.join(dir, legacyRel), { recursive: true });
      fs.writeFileSync(path.join(dir, legacyRel, 'ci.yml'), dailyYaml);
      fs.mkdirSync(path.join(dir, merjaxRel), { recursive: true });
      fs.writeFileSync(path.join(dir, merjaxRel, 'ci.yml'), weeklyYaml);
      const res = auditRepoScheduledDiet(dir);
      assert.equal(res.status, 'PASSED');
      assert.equal(res.workflowsDir, path.resolve(dir, merjaxRel));
      assert.equal(res.workflows[0].path, '.merjax/workflows/ci.yml');
      assert.ok(Math.abs(res.totalRunsPerDay - 1 / 7) < 1e-9);
    });
  });

  it('audits real repository workflows honestly and detects high-frequency probe vs relaxed ceiling', () => {
    const strict = auditRepoScheduledDiet(ROOT);
    assert.ok(strict.workflows.length >= 15);
    const byName = new Map(strict.workflows.map((w) => [path.basename(w.path), w]));
    assert.equal(byName.get('estate-probe.yml').runsPerDay, 8);
    assert.equal(byName.get('flywheel-train.yml').runsPerDay, 1);
    assert.equal(byName.get('docker-build.yml').runsPerDay, 0);
    assert.equal(byName.get('patch-floors.yml').runsPerDay, 0);
    assert.equal(strict.status, 'BLOCKED');
    assert.ok(strict.totalRunsPerDay > 12);

    const budgeted = auditRepoScheduledDiet(ROOT, {
      maxRunsPerWorkflowPerDay: 1,
      maxTotalRunsPerDay: 60,
      allowHighFreqWorkflows: ['estate-probe.yml'],
    });
    assert.equal(budgeted.status, 'PASSED');
    assert.deepEqual(budgeted.violations, []);
  });
});
