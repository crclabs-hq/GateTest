'use strict';
/**
 * Control-pair tests for GT-F.318: IaC & CI Answer-Key Benchmark Harness.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { BUILT_IN_MODULES } = require('../src/core/registry');
const standing = require('../src/core/rule-standing');
const {
  CLAIMED_CLASSES, UNCLAIMED_CLASSES, CLASS_TO_MODULES,
  lowerBound95, loadExternalFixtures, scoreIacCiKey,
} = require('../src/core/iac-ci-answer-key');
const { runBenchmark, formatTable, parseArgs } = require('../scripts/iac-ci-benchmark');

describe('GT-F.318 — IaC & CI Answer-Key Benchmark Harness', () => {
  it('maps every claimed class exclusively to real registered GateTest modules', () => {
    assert.deepEqual([...CLAIMED_CLASSES], ['terraform', 'kubernetes', 'dockerfile', 'github-actions']);
    for (const cls of CLAIMED_CLASSES) {
      assert.ok(Array.isArray(CLASS_TO_MODULES[cls]) && CLASS_TO_MODULES[cls].length > 0, `missing modules for ${cls}`);
      for (const modName of CLASS_TO_MODULES[cls]) {
        assert.ok(Object.prototype.hasOwnProperty.call(BUILT_IN_MODULES, modName), `unregistered module: ${modName}`);
      }
    }
  });

  it('scores positive and quiet-twin controls across all 4 claimed classes using real modules', async () => {
    const report = await runBenchmark();
    assert.equal(report.milestone, 'GT-F.318');
    assert.match(report.evidenceNote, /never grant blocking standing/i);

    const hitModules = new Set();
    for (const cls of CLAIMED_CLASSES) {
      const row = report.classes[cls];
      assert.equal(row.status, 'SCORED', `${cls} should be SCORED`);
      assert.equal(row.tp, 3, `${cls} expected 3 TP, FN=${JSON.stringify(row.examples.fn)}`);
      assert.equal(row.tn, 3, `${cls} expected 3 TN, FP=${JSON.stringify(row.examples.fp)}`);
      assert.equal(row.fp, 0, `${cls} false positives: ${JSON.stringify(row.examples.fp)}`);
      assert.equal(row.fn, 0, `${cls} false negatives: ${JSON.stringify(row.examples.fn)}`);
      assert.equal(row.precision, 1);
      assert.equal(row.recall, 1);
      assert.equal(row.precisionLowerBound, lowerBound95(3, 3));
      for (const [m, count] of Object.entries(row.moduleHits)) {
        if (count > 0) hitModules.add(m);
      }
    }
    for (const expectedMod of ['terraform', 'kubernetes', 'dockerfile', 'ciSecurity', 'bashSafety', 'shell']) {
      assert.ok(hitModules.has(expectedMod), `real module ${expectedMod} did not fire on any positive control`);
    }
    assert.equal(report.totals.tp, 12);
    assert.equal(report.totals.tn, 12);
    assert.equal(report.totals.fp, 0);
    assert.equal(report.totals.fn, 0);
    assert.equal(report.totals.precisionLowerBound, lowerBound95(12, 12));
    assert.equal(report.externalSuite.status, 'NOT CHECKED');
    const table = formatTable(report);
    assert.match(table, /NOT CHECKED classes \(4\)/);
    assert.match(table, /LB95/);
  });

  it('reports unclaimed classes and unparsed/errored items explicitly as NOT CHECKED', async () => {
    const items = [
      { id: 'ans-1', class: 'ansible', file: 'site.yml', content: '- hosts: all\n', vulnerable: true },
      { id: 'cfn-1', class: 'cloudformation', file: 'stack.yaml', content: 'AWSTemplateFormatVersion: "2010-09-09"\n', vulnerable: true },
      { id: 'pul-1', class: 'pulumi', file: 'Pulumi.yaml', content: 'name: demo\n', vulnerable: false },
      { id: 'salt-1', class: 'saltstack', file: 'top.sls', content: 'base:\n', vulnerable: true },
      { id: 'tf-unparsed', class: 'terraform', file: 'bad.tf', content: '{{{', vulnerable: true },
    ];
    const scored = await scoreIacCiKey(items, async () => ({ findings: [], unparsedFiles: 1 }));
    assert.equal(scored.notCheckedCount, UNCLAIMED_CLASSES.length + 1);
    const byClass = new Map(scored.notCheckedClasses.map((x) => [x.class, x]));
    assert.equal(byClass.get('ansible').status, 'NOT CHECKED');
    assert.equal(byClass.get('ansible').itemCount, 1);
    assert.equal(byClass.get('cloudformation').itemCount, 1);
    assert.equal(byClass.get('pulumi').itemCount, 1);
    assert.equal(byClass.get('saltstack').status, 'NOT CHECKED');
    assert.equal(byClass.get('saltstack').itemCount, 1);
    assert.equal(scored.classes.terraform.status, 'NOT CHECKED');
    assert.equal(scored.classes.terraform.fn, 0);
    assert.equal(scored.notCheckedItems.length, 1);
    assert.equal(scored.notCheckedItems[0].id, 'tf-unparsed');
  });

  it('matches authoritative Wilson 95% lower bound and drops bound on a planted false positive', async () => {
    const round4 = (x) => Math.round(x * 10000) / 10000;
    assert.equal(lowerBound95(0, 0), null);
    assert.equal(lowerBound95(73, 73), round4(standing.wilsonLowerBound(73, 73)));
    assert.ok(lowerBound95(73, 73) >= 0.95);
    assert.ok(lowerBound95(72, 72) < 0.95);
    assert.equal(lowerBound95(12, 12), round4(standing.wilsonLowerBound(12, 12)));

    const items = [
      { id: 'p1', class: 'terraform', file: 'a.tf', content: '', vulnerable: true },
      { id: 'p2', class: 'terraform', file: 'b.tf', content: '', vulnerable: true },
      { id: 'p3', class: 'terraform', file: 'c.tf', content: '', vulnerable: true },
      { id: 'n1', class: 'terraform', file: 'd.tf', content: '', vulnerable: false },
    ];
    const clean = await scoreIacCiKey(items, async (it) => ({
      findings: it.vulnerable ? [{ module: 'terraform', name: 'tf:hit' }] : [],
    }));
    const withFp = await scoreIacCiKey(items, async () => ({
      findings: [{ module: 'terraform', name: 'tf:hit' }],
    }));
    assert.equal(clean.classes.terraform.fp, 0);
    assert.equal(withFp.classes.terraform.fp, 1);
    assert.equal(withFp.classes.terraform.precision, 0.75);
    assert.ok(withFp.classes.terraform.precisionLowerBound < clean.classes.terraform.precisionLowerBound);
    assert.equal(withFp.classes.terraform.precisionLowerBound, lowerBound95(3, 4));
  });

  it('handles missing and populated external --fixture-dir honestly', async () => {
    assert.deepEqual(parseArgs(['--json', '--fixture-dir', '/tmp/x']), { json: true, fixtureDir: '/tmp/x' });
    const missing = loadExternalFixtures(path.join(os.tmpdir(), 'gt-nonexistent-iac-fixtures-99999'));
    assert.equal(missing.status, 'NOT CHECKED');
    assert.match(missing.reason, /not found/i);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ext-iac-'));
    try {
      fs.mkdirSync(path.join(dir, 'dockerfile', 'positive'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'dockerfile', 'negative'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'dockerfile', 'positive', 'Dockerfile'), 'FROM ubuntu:latest\n');
      fs.writeFileSync(path.join(dir, 'dockerfile', 'negative', 'Dockerfile'), 'FROM alpine:3.20\nUSER app\n');
      const report = await runBenchmark({ fixtureDir: dir });
      assert.equal(report.externalSuite.status, 'SCORED');
      assert.equal(report.externalSuite.classes.dockerfile.tp, 1);
      assert.equal(report.externalSuite.classes.dockerfile.tn, 1);
      assert.equal(report.externalSuite.classes.dockerfile.fp, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
