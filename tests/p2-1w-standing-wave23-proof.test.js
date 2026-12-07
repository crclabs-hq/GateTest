'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TestResult } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const GoModule = require('../src/modules/go-lang');

const ROOT = path.resolve(__dirname, '..');
const STANDING_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const LIB_STANDING_PATH = path.join(ROOT, 'lib', 'rule-standing.json');
const VERDICTS_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'p2-1w-real-world-oss-2026-12-05.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1w-real-world-oss-2026-12-05.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');

function normSlug(u) {
  return String(u || '')
    .toLowerCase()
    .replace(/^https?:\/\/github\.com\//, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');
}

async function scanGoSnippet(filename, code) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w23-go-'));
  try {
    fs.writeFileSync(path.join(tmp, filename), code);
    const mod = new GoModule();
    const res = new TestResult('go');
    await mod.run(res, new GateTestConfig(tmp));
    return res.checks.filter((c) => !c.passed && String(c.name || '').startsWith('go:panic-in-lib'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

describe('P2.1w Wave 23 standing proof (log-pii:log-injection + go:panic-in-lib main/must FP fix)', () => {
  it('promotes log-pii:log-injection to proven with WLB >= 0.95 and synced lib/rule-standing.json', () => {
    const webRaw = fs.readFileSync(STANDING_PATH, 'utf8');
    const libRaw = fs.readFileSync(LIB_STANDING_PATH, 'utf8');
    assert.equal(webRaw, libRaw, 'lib/rule-standing.json must match website/app/data/rule-standing.json');

    const standing = JSON.parse(webRaw);
    const entry = standing.rules.find((r) => r.ruleId === 'log-pii:log-injection');
    assert.ok(entry, 'missing standing entry for log-pii:log-injection');
    assert.equal(entry.standing, 'proven');
    assert.equal(entry.controlPair, true);
    assert.ok(entry.n >= 73, `expected n >= 73 (got ${entry.n})`);
    assert.ok(entry.lowerBound >= 0.95, `expected WLB >= 0.95 (got ${entry.lowerBound})`);
    assert.equal(entry.fp, 0);
  });

  it('has zero overlap with holdout/list.json and enforces <= 2 TP per repo', () => {
    const verdictsDoc = JSON.parse(fs.readFileSync(VERDICTS_PATH, 'utf8'));
    const proofDoc = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    const holdoutDoc = JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8'));
    const holdoutSet = new Set((holdoutDoc.repos || holdoutDoc).map((r) => normSlug(r.url || r.repo || r)));

    assert.equal(verdictsDoc.schemaVersion, 2);
    assert.deepEqual(verdictsDoc.apply, ['log-pii:log-injection']);

    const perRepo = new Map();
    for (const v of verdictsDoc.verdicts) {
      assert.ok(!holdoutSet.has(normSlug(v.repo)), `holdout overlap: ${v.repo}`);
      const next = (perRepo.get(v.repo) || 0) + 1;
      assert.ok(next <= 2, `per-repo cap exceeded for ${v.repo}`);
      perRepo.set(v.repo, next);
    }

    assert.ok(Array.isArray(proofDoc.repositories) && proofDoc.repositories.length >= 70);
    for (const r of proofDoc.repositories) {
      assert.ok(/^[0-9a-f]{40}$/.test(r.sha), `pinned 40-hex SHA required for ${r.slug}`);
      assert.ok(!holdoutSet.has(normSlug(r.url || r.slug)), `proof holdout overlap: ${r.slug}`);
    }
  });

  it('exempts go:panic-in-lib in package main and unexported must* helpers while still flagging library panics', async () => {
    const mainHits = await scanGoSnippet('main.go', [
      'package main',
      'func run() { panic("cli boot failed") }',
      'func main() { run() }',
    ].join('\n'));
    assert.equal(mainHits.length, 0, 'package main panics must stay quiet');

    const mustHits = await scanGoSnippet('register.go', [
      'package template',
      'func mustRegisterFilter(err error) {',
      '  if err != nil { panic(err) }',
      '}',
    ].join('\n'));
    assert.equal(mustHits.length, 0, 'unexported must* helpers must stay quiet');

    const libHits = await scanGoSnippet('handler.go', [
      'package store',
      'func LoadUser(err error) {',
      '  if err != nil { panic(err) }',
      '}',
    ].join('\n'));
    assert.equal(libHits.length, 1, 'library function panic must still fire');
  });
});
