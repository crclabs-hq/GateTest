'use strict';

const { describe, test, expect, afterEach } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { computeStanding } = require('../core/rule-standing');
const {
  CLAIMED_CLASSES,
  UNCLAIMED_CLASSES,
  CLASS_TO_MODULES,
  UNCLAIMED_REASONS,
  BUILT_IN_KEY_PAIRS,
  lowerBound95,
  loadExternalFixtures,
  scoreIacCiKey,
} = require('../core/iac-ci-answer-key');

const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-ci-answer-key-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('constants and BUILT_IN_KEY_PAIRS', () => {
  test('exports frozen claimed/unclaimed class metadata', () => {
    expect(Object.isFrozen(CLAIMED_CLASSES)).toBe(true);
    expect(Object.isFrozen(UNCLAIMED_CLASSES)).toBe(true);
    expect(Object.isFrozen(CLASS_TO_MODULES)).toBe(true);
    expect(Object.isFrozen(UNCLAIMED_REASONS)).toBe(true);
    expect(CLAIMED_CLASSES).toEqual(['terraform', 'kubernetes', 'dockerfile', 'github-actions']);
    expect(UNCLAIMED_CLASSES).toEqual(['ansible', 'cloudformation', 'pulumi', 'bicep']);

    for (const cls of CLAIMED_CLASSES) {
      expect(Array.isArray(CLASS_TO_MODULES[cls])).toBe(true);
      expect(CLASS_TO_MODULES[cls].length).toBeGreaterThan(0);
      expect(Object.isFrozen(CLASS_TO_MODULES[cls])).toBe(true);
    }
    for (const cls of UNCLAIMED_CLASSES) {
      expect(typeof UNCLAIMED_REASONS[cls]).toBe('string');
      expect(UNCLAIMED_REASONS[cls].length).toBeGreaterThan(0);
    }
  });

  test('BUILT_IN_KEY_PAIRS has balanced unique control pairs for every claimed class', () => {
    expect(Object.isFrozen(BUILT_IN_KEY_PAIRS)).toBe(true);
    expect(BUILT_IN_KEY_PAIRS.length).toBe(24);

    const ids = new Set();
    const counts = Object.fromEntries(CLAIMED_CLASSES.map((c) => [c, { pos: 0, neg: 0 }]));

    for (const item of BUILT_IN_KEY_PAIRS) {
      expect(ids.has(item.id)).toBe(false);
      ids.add(item.id);
      expect(CLAIMED_CLASSES).toContain(item.class);
      expect(typeof item.source).toBe('string');
      expect(item.source.length).toBeGreaterThan(0);
      expect(typeof item.file).toBe('string');
      expect(item.file.length).toBeGreaterThan(0);
      expect(typeof item.vulnerable).toBe('boolean');
      expect(typeof item.content).toBe('string');
      expect(item.content.trim().length).toBeGreaterThan(0);

      if (item.vulnerable) counts[item.class].pos += 1;
      else counts[item.class].neg += 1;
    }

    for (const cls of CLAIMED_CLASSES) {
      expect(counts[cls]).toEqual({ pos: 3, neg: 3 });
    }
  });
});

describe('lowerBound95', () => {
  test('returns null for invalid, non-finite, or out-of-range inputs', () => {
    expect(lowerBound95(0, 0)).toBeNull();
    expect(lowerBound95(1, 0)).toBeNull();
    expect(lowerBound95(1, -5)).toBeNull();
    expect(lowerBound95(-1, 5)).toBeNull();
    expect(lowerBound95(6, 5)).toBeNull();
    expect(lowerBound95(Number.NaN, 5)).toBeNull();
    expect(lowerBound95(1, Number.NaN)).toBeNull();
    expect(lowerBound95(Number.POSITIVE_INFINITY, 5)).toBeNull();
    expect(lowerBound95(1, Number.POSITIVE_INFINITY)).toBeNull();
    expect(lowerBound95(null, 5)).toBeNull();
    expect(lowerBound95(1, undefined)).toBeNull();
    expect(lowerBound95('1', '2')).toBeNull();
  });

  test('delegates to computeStanding and behaves monotonically', () => {
    const cases = [
      [0, 10],
      [5, 10],
      [10, 10],
      [100, 100],
    ];

    for (const [tp, total] of cases) {
      const expected = computeStanding({ rule: 'iac-ci', tp, fp: total - tp }).lowerBound;
      expect(lowerBound95(tp, total)).toBe(expected);
    }

    expect(lowerBound95(10, 10)).toBeGreaterThan(lowerBound95(5, 10));
    expect(lowerBound95(5, 10)).toBeGreaterThan(lowerBound95(0, 10));
    expect(lowerBound95(100, 100)).toBeGreaterThan(lowerBound95(10, 10));
  });
});

describe('loadExternalFixtures', () => {
  test('returns NOT CHECKED when fixtureDir is omitted, missing, or not a directory', () => {
    expect(loadExternalFixtures()).toEqual({
      status: 'NOT CHECKED',
      reason: 'no external fixture directory provided',
      items: [],
      unreadable: [],
    });
    expect(loadExternalFixtures('')).toEqual({
      status: 'NOT CHECKED',
      reason: 'no external fixture directory provided',
      items: [],
      unreadable: [],
    });

    const parent = makeTempDir();
    const missingPath = path.join(parent, 'does-not-exist');
    expect(loadExternalFixtures(missingPath)).toEqual({
      status: 'NOT CHECKED',
      reason: `external fixture directory not found: ${path.resolve(missingPath)}`,
      items: [],
      unreadable: [],
    });

    const regularFile = path.join(parent, 'not-a-dir.txt');
    fs.writeFileSync(regularFile, 'hello', 'utf8');
    expect(loadExternalFixtures(regularFile)).toEqual({
      status: 'NOT CHECKED',
      reason: `external fixture directory not found: ${path.resolve(regularFile)}`,
      items: [],
      unreadable: [],
    });
  });

  test('loads valid manifest.json entries and rejects missing or root-escaping paths', () => {
    const parent = makeTempDir();
    const outsideFile = path.join(parent, 'secret.tf');
    fs.writeFileSync(outsideFile, 'secret = true\n', 'utf8');

    const fixtureDir = path.join(parent, 'fixtures');
    fs.mkdirSync(path.join(fixtureDir, 'cases'), { recursive: true });
    fs.writeFileSync(path.join(fixtureDir, 'cases', 's3.tf'), 'resource "aws_s3_bucket" "b" {}\n', 'utf8');
    fs.writeFileSync(path.join(fixtureDir, 'cases', 'wf.yml'), 'name: ci\n', 'utf8');

    const manifest = [
      {
        id: 'ext-tf-1',
        class: 'terraform',
        source: 'kics-suite',
        file: 'cases/s3.tf',
        vulnerable: true,
      },
      {
        class: 'github-actions',
        file: 'cases/wf.yml',
        targetFile: '.github/workflows/wf.yml',
        vulnerable: 0,
      },
      {
        id: 'escape-attempt',
        class: 'terraform',
        file: '../secret.tf',
        vulnerable: true,
      },
      {
        id: 'missing-entry',
        class: 'terraform',
        file: 'cases/missing.tf',
        vulnerable: true,
      },
      {
        id: 'empty-file',
        class: 'terraform',
        file: '',
        vulnerable: false,
      },
    ];
    fs.writeFileSync(path.join(fixtureDir, 'manifest.json'), JSON.stringify(manifest), 'utf8');

    const res = loadExternalFixtures(fixtureDir);
    expect(res.status).toBe('LOADED');
    expect(res.reason).toBeNull();
    expect(res.items).toEqual([
      {
        id: 'ext-tf-1',
        class: 'terraform',
        source: 'kics-suite',
        file: 'cases/s3.tf',
        vulnerable: true,
        content: 'resource "aws_s3_bucket" "b" {}\n',
      },
      {
        id: 'cases/wf.yml',
        class: 'github-actions',
        source: 'external',
        file: '.github/workflows/wf.yml',
        vulnerable: false,
        content: 'name: ci\n',
      },
    ]);
    expect(res.unreadable).toEqual([
      { id: 'escape-attempt', reason: 'fixture file missing or escapes root' },
      { id: 'missing-entry', reason: 'fixture file missing or escapes root' },
      { id: 'empty-file', reason: 'fixture file missing or escapes root' },
    ]);
  });

  test('returns NOT CHECKED for invalid manifest.json, non-array manifest, or zero readable entries', () => {
    const badJsonDir = makeTempDir();
    fs.writeFileSync(path.join(badJsonDir, 'manifest.json'), '{not-valid-json', 'utf8');
    const badRes = loadExternalFixtures(badJsonDir);
    expect(badRes.status).toBe('NOT CHECKED');
    expect(badRes.reason).toContain('invalid manifest.json:');
    expect(badRes.items).toEqual([]);

    const nonArrayDir = makeTempDir();
    fs.writeFileSync(path.join(nonArrayDir, 'manifest.json'), JSON.stringify({ entries: [] }), 'utf8');
    expect(loadExternalFixtures(nonArrayDir)).toEqual({
      status: 'NOT CHECKED',
      reason: 'external fixture directory contained no labelled items',
      items: [],
      unreadable: [],
    });

    const allMissingDir = makeTempDir();
    fs.writeFileSync(
      path.join(allMissingDir, 'manifest.json'),
      JSON.stringify([{ id: 'gone', class: 'terraform', file: 'gone.tf', vulnerable: true }]),
      'utf8'
    );
    expect(loadExternalFixtures(allMissingDir)).toEqual({
      status: 'NOT CHECKED',
      reason: 'external fixture directory contained no labelled items',
      items: [],
      unreadable: [{ id: 'gone', reason: 'fixture file missing or escapes root' }],
    });
  });

  test('loads fixtures from <class>/{positive,negative}/ directory structure', () => {
    const fixtureDir = makeTempDir();
    fs.writeFileSync(path.join(fixtureDir, 'README.md'), 'ignored root file', 'utf8');
    fs.mkdirSync(path.join(fixtureDir, 'terraform', 'positive', 'nested-dir'), { recursive: true });
    fs.mkdirSync(path.join(fixtureDir, 'github-actions', 'negative'), { recursive: true });

    fs.writeFileSync(path.join(fixtureDir, 'terraform', 'positive', 'pub.tf'), 'acl = "public-read"\n', 'utf8');
    fs.writeFileSync(path.join(fixtureDir, 'github-actions', 'negative', 'ci.yml'), 'on: push\n', 'utf8');

    const res = loadExternalFixtures(fixtureDir);
    expect(res.status).toBe('LOADED');
    expect(res.reason).toBeNull();
    expect(res.unreadable).toEqual([]);
    expect(res.items).toHaveLength(2);

    const byId = Object.fromEntries(res.items.map((item) => [item.id, item]));
    expect(byId['terraform:positive:pub.tf']).toEqual({
      id: 'terraform:positive:pub.tf',
      class: 'terraform',
      source: 'external',
      file: 'pub.tf',
      vulnerable: true,
      content: 'acl = "public-read"\n',
    });
    expect(byId['github-actions:negative:ci.yml']).toEqual({
      id: 'github-actions:negative:ci.yml',
      class: 'github-actions',
      source: 'external',
      file: '.github/workflows/ci.yml',
      vulnerable: false,
      content: 'on: push\n',
    });
  });

  test('returns NOT CHECKED when directory layout has no labelled items', () => {
    const emptyDir = makeTempDir();
    fs.mkdirSync(path.join(emptyDir, 'terraform'), { recursive: true });
    expect(loadExternalFixtures(emptyDir)).toEqual({
      status: 'NOT CHECKED',
      reason: 'external fixture directory contained no labelled items',
      items: [],
      unreadable: [],
    });
  });
});

describe('scoreIacCiKey', () => {
  test('handles empty or null item lists with NOT CHECKED classes and Doctrine 16 note', async () => {
    let called = 0;
    const res = await scoreIacCiKey(null, async () => {
      called += 1;
      return { findings: [] };
    });

    expect(called).toBe(0);
    expect(res.evidenceNote).toBe(
      'built-in items are control pairs and never grant blocking standing (Doctrine 16)'
    );
    expect(res.totals).toEqual({
      tp: 0,
      fp: 0,
      fn: 0,
      tn: 0,
      precision: null,
      recall: null,
      precisionLowerBound: null,
      recallLowerBound: null,
    });
    expect(res.notCheckedItems).toEqual([]);
    expect(res.notCheckedCount).toBe(UNCLAIMED_CLASSES.length);

    for (const cls of CLAIMED_CLASSES) {
      expect(res.classes[cls]).toEqual({
        modules: CLASS_TO_MODULES[cls],
        tp: 0,
        fp: 0,
        fn: 0,
        tn: 0,
        precision: null,
        recall: null,
        precisionLowerBound: null,
        recallLowerBound: null,
        status: 'NOT CHECKED',
        moduleHits: {},
        examples: { fp: [], fn: [] },
      });
    }
  });

  test('computes TP/FP/FN/TN, rounded precision/recall, lower bounds, moduleHits, and examples', async () => {
    const items = [
      { id: 'tf-tp-1', class: 'terraform', file: 'a.tf', vulnerable: true, content: '' },
      { id: 'tf-tp-2', class: 'terraform', file: 'b.tf', vulnerable: true, content: '' },
      { id: 'tf-fn-1', class: 'terraform', file: 'c.tf', vulnerable: true, content: '' },
      { id: 'tf-fp-1', class: 'terraform', file: 'd.tf', vulnerable: false, content: '' },
      { id: 'tf-tn-1', class: 'terraform', file: 'e.tf', vulnerable: false, content: '' },
      { id: 'gha-tp-1', class: 'github-actions', file: '.github/workflows/a.yml', vulnerable: true, content: '' },
    ];

    const recordedModules = [];
    const outputs = {
      'tf-tp-1': { findings: [{ module: 'terraform' }, { module: 'terraform' }, { id: 'no-module' }, null] },
      'tf-tp-2': { findings: [{ module: 'terraform' }] },
      'tf-fn-1': { findings: [] },
      'tf-fp-1': { findings: [{ module: 'terraform' }] },
      'tf-tn-1': { findings: null },
      'gha-tp-1': { findings: [{ module: 'ciSecurity' }, { module: 'bashSafety' }] },
    };

    const res = await scoreIacCiKey(items, async (item, modules) => {
      recordedModules.push([item.id, modules]);
      return outputs[item.id];
    });

    expect(recordedModules).toEqual([
      ['tf-tp-1', CLASS_TO_MODULES.terraform],
      ['tf-tp-2', CLASS_TO_MODULES.terraform],
      ['tf-fn-1', CLASS_TO_MODULES.terraform],
      ['tf-fp-1', CLASS_TO_MODULES.terraform],
      ['tf-tn-1', CLASS_TO_MODULES.terraform],
      ['gha-tp-1', CLASS_TO_MODULES['github-actions']],
    ]);

    expect(res.classes.terraform).toEqual({
      modules: CLASS_TO_MODULES.terraform,
      tp: 2,
      fp: 1,
      fn: 1,
      tn: 1,
      precision: 0.6667,
      recall: 0.6667,
      precisionLowerBound: lowerBound95(2, 3),
      recallLowerBound: lowerBound95(2, 3),
      status: 'SCORED',
      moduleHits: { terraform: 4 },
      examples: { fp: ['tf-fp-1'], fn: ['tf-fn-1'] },
    });

    expect(res.classes['github-actions']).toEqual({
      modules: CLASS_TO_MODULES['github-actions'],
      tp: 1,
      fp: 0,
      fn: 0,
      tn: 0,
      precision: 1,
      recall: 1,
      precisionLowerBound: lowerBound95(1, 1),
      recallLowerBound: lowerBound95(1, 1),
      status: 'SCORED',
      moduleHits: { ciSecurity: 1, bashSafety: 1 },
      examples: { fp: [], fn: [] },
    });

    expect(res.classes.kubernetes.status).toBe('NOT CHECKED');
    expect(res.classes.dockerfile.status).toBe('NOT CHECKED');

    expect(res.totals).toEqual({
      tp: 3,
      fp: 1,
      fn: 1,
      tn: 1,
      precision: 0.75,
      recall: 0.75,
      precisionLowerBound: lowerBound95(3, 4),
      recallLowerBound: lowerBound95(3, 4),
    });
  });

  test('tracks unclaimed and unknown classes in notCheckedClasses without invoking runModuleFn', async () => {
    const items = [
      { id: 'ans-1', class: 'ansible', vulnerable: true },
      { id: 'ans-2', class: 'ansible', vulnerable: false },
      { id: 'helm-1', class: 'helm', vulnerable: true },
      { id: 'blank-1', class: '', vulnerable: false },
    ];

    let runnerCalls = 0;
    const res = await scoreIacCiKey(items, async () => {
      runnerCalls += 1;
      return { findings: [] };
    });

    expect(runnerCalls).toBe(0);
    expect(res.notCheckedCount).toBe(UNCLAIMED_CLASSES.length + 2);

    const byClass = Object.fromEntries(res.notCheckedClasses.map((c) => [c.class, c]));
    expect(byClass.ansible).toEqual({
      class: 'ansible',
      status: 'NOT CHECKED',
      itemCount: 2,
      reason: UNCLAIMED_REASONS.ansible,
    });
    expect(byClass.cloudformation.itemCount).toBe(0);
    expect(byClass.helm).toEqual({
      class: 'helm',
      status: 'NOT CHECKED',
      itemCount: 1,
      reason: 'class "helm" is outside GateTest claimed IaC/CI scope',
    });
    expect(byClass.unknown).toEqual({
      class: 'unknown',
      status: 'NOT CHECKED',
      itemCount: 1,
      reason: 'class "unknown" is outside GateTest claimed IaC/CI scope',
    });
  });

  test('records runner errors, null outputs, and unparsedFiles in notCheckedItems', async () => {
    const items = [
      { id: 'err-item', class: 'kubernetes', vulnerable: true },
      { id: 'unparsed-item', class: 'dockerfile', vulnerable: true },
      { id: 'null-item', class: 'terraform', vulnerable: false },
    ];

    const res = await scoreIacCiKey(items, async (item) => {
      if (item.id === 'err-item') return { error: 'yaml syntax error' };
      if (item.id === 'unparsed-item') return { unparsedFiles: 2, findings: [{ module: 'dockerfile' }] };
      return null;
    });

    expect(res.notCheckedItems).toEqual([
      { id: 'err-item', class: 'kubernetes', reason: 'yaml syntax error' },
      { id: 'unparsed-item', class: 'dockerfile', reason: 'unparsed file(s)' },
      { id: 'null-item', class: 'terraform', reason: 'unparsed file(s)' },
    ]);
    expect(res.classes.kubernetes.status).toBe('NOT CHECKED');
    expect(res.classes.dockerfile.status).toBe('NOT CHECKED');
    expect(res.classes.terraform.status).toBe('NOT CHECKED');
    expect(res.totals.tp + res.totals.fp + res.totals.fn + res.totals.tn).toBe(0);
  });

  test('scores all BUILT_IN_KEY_PAIRS cleanly with a perfect oracle runner', async () => {
    const res = await scoreIacCiKey(BUILT_IN_KEY_PAIRS, async (item, modules) => ({
      findings: item.vulnerable ? [{ module: modules[0] }] : [],
    }));

    for (const cls of CLAIMED_CLASSES) {
      expect(res.classes[cls].status).toBe('SCORED');
      expect(res.classes[cls].tp).toBe(3);
      expect(res.classes[cls].tn).toBe(3);
      expect(res.classes[cls].fp).toBe(0);
      expect(res.classes[cls].fn).toBe(0);
      expect(res.classes[cls].precision).toBe(1);
      expect(res.classes[cls].recall).toBe(1);
    }

    expect(res.totals).toEqual({
      tp: 12,
      fp: 0,
      fn: 0,
      tn: 12,
      precision: 1,
      recall: 1,
      precisionLowerBound: lowerBound95(12, 12),
      recallLowerBound: lowerBound95(12, 12),
    });
    expect(res.notCheckedItems).toEqual([]);
  });
});
