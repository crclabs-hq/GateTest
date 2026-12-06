'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TestResult } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const PythonModule = require('../src/modules/python');

const ROOT = path.resolve(__dirname, '..');
const STANDING_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const LIB_STANDING_PATH = path.join(ROOT, 'lib', 'rule-standing.json');
const VERDICTS_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'p2-1r-real-world-oss-2026-12-05.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1r-real-world-oss-2026-12-05.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');

const PROMOTED = [
  'python:yaml-unsafe-load',
  'rust:todo-macro',
];

function normSlug(u) {
  return String(u || '')
    .toLowerCase()
    .replace(/^https?:\/\/github\.com\//, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');
}

async function scanPythonSnippet(code) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w18-py-'));
  try {
    fs.writeFileSync(path.join(tmp, 'app.py'), code);
    const mod = new PythonModule();
    const res = new TestResult('python');
    await mod.run(res, new GateTestConfig(tmp));
    return res.checks.filter((c) => !c.passed && String(c.name || '').startsWith('python:yaml-unsafe-load'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

describe('P2.1r Wave 18 standing proof (python:yaml-unsafe-load & rust:todo-macro)', () => {
  it('promotes both Wave 18 rules to proven with WLB >= 0.95 and synced lib/rule-standing.json', () => {
    const webRaw = fs.readFileSync(STANDING_PATH, 'utf8');
    const libRaw = fs.readFileSync(LIB_STANDING_PATH, 'utf8');
    assert.equal(webRaw, libRaw, 'lib/rule-standing.json must match website/app/data/rule-standing.json');

    const standing = JSON.parse(webRaw);
    for (const id of PROMOTED) {
      const entry = standing.rules.find((r) => r.ruleId === id);
      assert.ok(entry, `missing standing entry for ${id}`);
      assert.equal(entry.standing, 'proven', `${id} must be proven`);
      assert.equal(entry.controlPair, true, `${id} must retain controlPair=true`);
      assert.ok(entry.n >= 73, `${id} needs n >= 73 (got ${entry.n})`);
      assert.ok(entry.lowerBound >= 0.95, `${id} needs Wilson 95% lower bound >= 0.95 (got ${entry.lowerBound})`);
      assert.equal(entry.fp, 0, `${id} has 0 audited false positives in Wave 18`);
    }
  });

  it('has zero overlap with holdout/list.json and enforces <= 2 TP per (rule, repo)', () => {
    const verdictsDoc = JSON.parse(fs.readFileSync(VERDICTS_PATH, 'utf8'));
    const proofDoc = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    const holdoutDoc = JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8'));
    const holdoutSet = new Set((holdoutDoc.repos || holdoutDoc).map((r) => normSlug(r.url || r.repo || r)));

    assert.equal(verdictsDoc.schemaVersion, 2);
    assert.deepEqual(verdictsDoc.apply, PROMOTED);

    const perRuleRepo = new Map();
    for (const v of verdictsDoc.verdicts) {
      assert.ok(!holdoutSet.has(normSlug(v.repo)), `holdout overlap: ${v.repo}`);
      const key = `${v.rule}::${v.repo}`;
      const next = (perRuleRepo.get(key) || 0) + 1;
      assert.ok(next <= 2, `per-repo cap exceeded for ${key}`);
      perRuleRepo.set(key, next);
    }

    assert.ok(Array.isArray(proofDoc.repositories) && proofDoc.repositories.length >= 100);
    for (const r of proofDoc.repositories) {
      assert.ok(/^[0-9a-f]{40}$/.test(r.sha), `pinned 40-hex SHA required for ${r.slug}`);
      assert.ok(!holdoutSet.has(normSlug(r.url || r.slug)), `proof holdout overlap: ${r.slug}`);
    }
  });

  it('exempts positional SafeLoader / CSafeLoader / BaseLoader while still flagging FullLoader and bare load', async () => {
    const safeHits = await scanPythonSnippet([
      'import yaml',
      'def load_cfg(stream):',
      '    a = yaml.load(stream, yaml.SafeLoader)',
      '    b = yaml.load(stream, yaml.CSafeLoader)',
      '    c = yaml.load_all(stream, yaml.BaseLoader)',
      '    d = yaml.load(stream, Loader=yaml.SafeLoader)',
      '    return a, b, c, d',
    ].join('\n'));
    assert.equal(safeHits.length, 0, 'positional and keyword SafeLoader/BaseLoader must stay quiet');

    const unsafeHits = await scanPythonSnippet([
      'import yaml',
      'def load_bad(stream):',
      '    a = yaml.load(stream, yaml.FullLoader)',
      '    b = yaml.load(stream)',
      '    return a, b',
    ].join('\n'));
    assert.equal(unsafeHits.length, 2, 'FullLoader and bare yaml.load must still fire');
  });
});
