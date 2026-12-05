'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const ROOT = path.join(__dirname, '..');
const LEDGER_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const LIB_LEDGER_PATH = path.join(ROOT, 'lib', 'rule-standing.json');
const VERDICTS_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'p2-1af-real-world-oss-2026-12-05.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1af-real-world-oss-2026-12-05.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');
const REAL_WORLD_PATH = path.join(ROOT, 'reliability-corpus', 'real-world.json');

const { analyzeLicenseGraph } = require('../src/core/license-graph');

const normSlug = (s) => String(s || '').replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase();

function withPlantedRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w32-lic-'));
  try {
    for (const [rel, val] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, typeof val === 'string' ? val : JSON.stringify(val, null, 2), 'utf8');
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const strongFindings = (dir, opts) => (analyzeLicenseGraph(dir, opts).reportable || []).filter((p) => p.license && p.license.category === 'strong-copyleft');

describe('P2.1af Wave 32 — transitive-strong-copyleft standing promotion & real-world FP fixes', () => {
  it('promotes transitive-strong-copyleft to proven standing with n >= 73, WLB >= 0.95, and synced lib/rule-standing.json', () => {
    const webRaw = fs.readFileSync(LEDGER_PATH, 'utf8');
    assert.equal(fs.readFileSync(LIB_LEDGER_PATH, 'utf8'), webRaw, 'lib/rule-standing.json must match website/app/data/rule-standing.json');
    const ledger = JSON.parse(webRaw);
    const entry = ledger.rules.find((r) => r.ruleId === 'transitive-strong-copyleft');
    assert.ok(entry, 'transitive-strong-copyleft missing from ledger');
    assert.equal(entry.standing, 'proven');
    assert.equal(entry.controlPair, true);
    assert.ok(entry.n >= 73 && entry.lowerBound >= 0.95 && entry.fp / entry.n <= 0.05, 'standing precision floor failed');
    assert.ok(entry.distinctRepos >= 12, 'distinctRepos floor failed');
  });

  it('enforces zero holdout/real-world overlap, <= 2 TP per (rule, repo), pinned 40-hex SHAs, and >= 12 negative controls', () => {
    const verdictsDoc = JSON.parse(fs.readFileSync(VERDICTS_PATH, 'utf8'));
    const proofDoc = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    const holdoutSet = new Set((JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8')).repos || []).map((r) => normSlug(r.url || r.repo || r)));
    const rwSet = new Set((JSON.parse(fs.readFileSync(REAL_WORLD_PATH, 'utf8')).repos || []).map((r) => normSlug(r.url || r.repo || r.name)));
    assert.equal(verdictsDoc.schemaVersion, 2);
    assert.deepEqual(verdictsDoc.apply, ['transitive-strong-copyleft']);
    const tpPerRuleRepo = new Map();
    for (const v of verdictsDoc.verdicts) {
      const slug = normSlug(v.repo);
      assert.ok(!holdoutSet.has(slug) && !rwSet.has(slug), `overlap: ${v.repo}`);
      if (v.verdict === 'real' || v.verdict === 'acceptable') {
        const next = (tpPerRuleRepo.get(`${v.rule}\0${slug}`) || 0) + 1;
        assert.ok(next <= 2, `per-repo TP cap exceeded for ${v.rule} @ ${v.repo}`);
        tpPerRuleRepo.set(`${v.rule}\0${slug}`, next);
      }
    }
    assert.ok(proofDoc.negativeControls && proofDoc.negativeControls.cleanRepos >= 12 && proofDoc.negativeControls.falseBlocks === 0);
    assert.ok(Array.isArray(proofDoc.repositories) && proofDoc.repositories.length >= 80);
    for (const r of proofDoc.repositories) {
      assert.ok(/^[0-9a-f]{40}$/.test(r.sha), `pinned 40-hex SHA required for ${r.slug}`);
      assert.ok(!holdoutSet.has(normSlug(r.url || r.slug)) && !rwSet.has(normSlug(r.url || r.slug)), `proof overlap: ${r.slug}`);
    }
  });

  it('control pair: subdirectory lockfile inherits root GPL/AGPL license when manifest omits license, but fires when subdir declares MIT', () => {
    const lock = { name: 'sub', lockfileVersion: 3, packages: { '': { dependencies: { g: '1.0.0' } }, 'node_modules/g': { version: '1.0.0', license: 'GPL-2.0-or-later' } } };
    withPlantedRepo({ 'package.json': { name: 'root', license: 'GPL-3.0-only' }, 'frontend/package.json': { name: 'sub', dependencies: { g: '1.0.0' } }, 'frontend/package-lock.json': lock }, (dir) => {
      assert.equal(strongFindings(dir).length, 0);
    });
    withPlantedRepo({ 'package.json': { name: 'root', license: 'GPL-3.0-only' }, 'frontend/package.json': { name: 'sub', license: 'MIT', dependencies: { g: '1.0.0' } }, 'frontend/package-lock.json': lock }, (dir) => {
      assert.equal(strongFindings(dir).length, 1);
    });
  });

  it('control pair: short legacy SPDX aliases (GPL-3) and CeCILL-2.1 resolve root-compatible under GPL-3.0, while firing under MIT or incompatible GPL-2.0-only', () => {
    const comp = (lic) => ({ packages: [{ name: 'acme/lib', version: '1.0.0', license: [lic] }], 'packages-dev': [] });
    withPlantedRepo({ 'composer.json': { name: 'app/gpl3', license: 'GPL-3.0' }, 'composer.lock': comp('GPL-3') }, (dir) => {
      assert.equal(strongFindings(dir).length, 0);
    });
    withPlantedRepo({ 'composer.json': { name: 'app/gpl3', license: 'GPL-3.0' }, 'composer.lock': comp('CECILL-2.1') }, (dir) => {
      assert.equal(strongFindings(dir).length, 0);
    });
    withPlantedRepo({ 'composer.json': { name: 'app/mit', license: 'MIT' }, 'composer.lock': comp('GPL-3') }, (dir) => {
      assert.equal(strongFindings(dir).length, 1);
      assert.equal(strongFindings(dir)[0].license.normalized, 'GPL-3.0-only');
    });
    withPlantedRepo({ 'composer.json': { name: 'app/gpl3', license: 'GPL-3.0' }, 'composer.lock': comp('GPL-2.0-only') }, (dir) => {
      assert.equal(strongFindings(dir).length, 1);
    });
  });

  it('control pair: test/fixture and non-shipped vendor-bin/docs/examples lockfiles stay quiet by default while shipped lockfiles and includeDevLicenses fire', () => {
    const gplComp = { packages: [{ name: 'acme/gpl', version: '1.0.0', license: ['OSL-3.0'] }], 'packages-dev': [] };
    withPlantedRepo({
      'composer.json': { name: 'app/mit', license: 'MIT' },
      'tests/fixtures/composer.lock': gplComp,
      'vendor-bin/psalm/composer.lock': gplComp,
      'examples/demo/composer.lock': gplComp,
    }, (dir) => {
      assert.equal(strongFindings(dir).length, 0);
      assert.equal(strongFindings(dir, { includeDevLicenses: true }).length, 1);
    });
    withPlantedRepo({ 'composer.json': { name: 'app/mit', license: 'MIT' }, 'composer.lock': gplComp }, (dir) => {
      assert.equal(strongFindings(dir).length, 1);
    });
  });

  it('control pair: npm devOptional and test-workspace deps stay quiet while shipped workspace deps fire with hops=1', () => {
    const wsLock = {
      name: 'mono', lockfileVersion: 3,
      packages: {
        '': { name: 'mono', license: 'MIT', workspaces: ['api', 'tests/e2e'] },
        api: { name: 'api', dependencies: { 'shipped-agpl': '1.0.0' } },
        'tests/e2e': { name: 'e2e', dependencies: { 'test-gpl': '1.0.0' } },
        'node_modules/shipped-agpl': { version: '1.0.0', license: 'AGPL-3.0-only' },
        'node_modules/test-gpl': { version: '1.0.0', license: 'GPL-3.0-only' },
        'node_modules/opt-dev-gpl': { version: '1.0.0', license: 'GPL-3.0-only', devOptional: true },
      },
    };
    withPlantedRepo({ 'package.json': { name: 'mono', license: 'MIT', workspaces: ['api', 'tests/e2e'] }, 'package-lock.json': wsLock }, (dir) => {
      const hits = strongFindings(dir);
      assert.equal(hits.length, 1);
      assert.equal(hits[0].name, 'shipped-agpl');
      assert.equal(hits[0].hops, 1);
    });
  });
});
