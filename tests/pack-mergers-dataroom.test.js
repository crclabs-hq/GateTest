'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const PACK_DIR = path.join(REPO_ROOT, 'packs', 'mergers-dataroom');
const { validatePackDirectory, validateAllPacks, loadValidatedPack } = require('../packs/_sdk/pack-contract');
const { createCoreContext, validateSarifReport } = require('../src/core/pack-context');

const FIXED_TS = '2026-11-28T00:00:00.000Z';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mergers-dataroom-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}
function writeNpmFixture(dir, { name, version = '1.0.0', license = 'MIT', deps = {}, packages = {}, licenseText, sourceCode }) {
  writeFile(dir, 'package.json', JSON.stringify({ name, version, license, dependencies: deps }, null, 2));
  writeFile(dir, 'package-lock.json', JSON.stringify({ name, version, lockfileVersion: 3, packages: { '': { name, version, dependencies: deps }, ...packages } }, null, 2));
  if (licenseText) writeFile(dir, 'LICENSE', licenseText);
  if (sourceCode) writeFile(dir, 'src/orders.js', sourceCode);
}

describe('packs/mergers-dataroom — contract compliance (G15:PACK-CONTRACT)', () => {
  it('passes validatePackDirectory and validateAllPacks with zero violations', () => {
    const dirAudit = validatePackDirectory(PACK_DIR);
    assert.equal(dirAudit.ok, true, dirAudit.violations.join('\n'));
    assert.equal(dirAudit.packId, 'mergers-dataroom');
    assert.equal(dirAudit.manifest.zeroEgress, true);
    assert.equal(dirAudit.manifest.standingThreshold, 0.95);
    assert.deepEqual(dirAudit.manifest.reportTemplates, ['md', 'html', 'json', 'sarif']);
    assert.ok(dirAudit.loc > 0 && dirAudit.loc <= 450, `expected <= 450 effective LOC, got ${dirAudit.loc}`);
    const allAudit = validateAllPacks(REPO_ROOT);
    assert.equal(allAudit.ok, true, allAudit.violations.join('\n'));
    assert.ok(allAudit.packs.some((p) => p.packId === 'mergers-dataroom' && p.ok));
  });
});

describe('packs/mergers-dataroom — M&A control pairs & four-state honesty', () => {
  it('positive control: AGPL-3.0 copyleft + missing attribution + SQLi triggers BLOCKED with deterministic findings', () => {
    withTempDir((tmp) => {
      const targetDir = path.join(tmp, 'high-risk-target');
      writeNpmFixture(targetDir, {
        name: 'target-payments-api', version: '1.4.0', license: 'UNLICENSED', deps: { 'ui-kit': '^1.0.0' },
        packages: { 'node_modules/ui-kit': { version: '1.0.0', license: 'MIT', dependencies: { 'pdf-core': '^2.1.0' } }, 'node_modules/pdf-core': { version: '2.1.0', license: 'AGPL-3.0-only' } },
        sourceCode: "'use strict';\nfunction getOrder(req, db) { const id = req.query.id; return db.query(`SELECT * FROM orders WHERE id = ${id}`); }\nmodule.exports = { getOrder };\n",
      });
      const loaded = loadValidatedPack(PACK_DIR, createCoreContext({ projectRoot: targetDir, repo: 'acme/target-payments' }));
      const res = loaded.run({ targetDir, repo: 'acme/target-payments', timestamp: FIXED_TS });
      assert.equal(res.verdict, 'BLOCKED');
      assert.equal(res.summary.strongCopyleft, 1);
      assert.ok(res.summary.blockingCount >= 2, `expected >= 2 blockers, got ${res.summary.blockingCount}`);
      const copyleft = res.findings.find((f) => f.ruleId === 'dd-license-copyleft-blocker');
      assert.ok(copyleft && copyleft.decision.effect === 'block' && copyleft.license === 'AGPL-3.0-only');
      assert.deepEqual(copyleft.hopPath, ['root', 'ui-kit', 'pdf-core']);
      assert.ok(res.findings.some((f) => f.ruleId === 'dd-attribution-notices-gap'));
      assert.ok(res.findings.some((f) => f.ruleId === 'dd-security-deal-blocker'));
      assert.equal(res.summary.boardBrief.grade, 'F');
      assert.match(res.artifacts.thirdPartyNoticesMd, /# THIRD-PARTY NOTICES[\s\S]*AGPL-3\.0-only/);
      assert.equal(res.artifacts.correlatedDossier.verdict, 'BLOCKED');
      assert.ok(res.summary.dataroomManifest.generatedArtifacts.length >= 2);
      assert.equal(validateSarifReport(JSON.parse(res.reports.sarif)).valid, true);
    });
  });

  it('negative control: clean MIT/Apache-2.0 M&A target with LICENSE and safe source returns PASSED', () => {
    withTempDir((tmp) => {
      const targetDir = path.join(tmp, 'clean-target');
      writeNpmFixture(targetDir, {
        name: 'clean-ledger', version: '2.0.0', license: 'MIT', deps: { 'schema-kit': '^1.0.0' },
        packages: { 'node_modules/schema-kit': { version: '1.0.0', license: 'MIT', dependencies: { 'date-util': '^3.0.0' } }, 'node_modules/date-util': { version: '3.0.0', license: 'Apache-2.0' } },
        licenseText: 'MIT License\n\nCopyright (c) 2026 Clean Ledger Ltd.\n',
        sourceCode: "'use strict';\nfunction getOrder(req, db) { const id = Number(req.query.id); return db.query('SELECT * FROM orders WHERE id = $1', [id]); }\nmodule.exports = { getOrder };\n",
      });
      const loaded = loadValidatedPack(PACK_DIR, createCoreContext({ projectRoot: targetDir, repo: 'acme/clean-ledger' }));
      const res = loaded.run({ targetDir, repo: 'acme/clean-ledger', timestamp: FIXED_TS });
      assert.equal(res.verdict, 'PASSED');
      assert.equal(res.summary.blockingCount, 0);
      assert.equal(res.findings.length, 0);
      assert.equal(res.notChecked.length, 0);
      assert.equal(res.summary.boardBrief.verdict, 'PASSED');
      assert.equal(res.summary.boardBrief.dealBlockersCount, 0);
      assert.equal(res.summary.dataroomManifest.readinessStatus, 'PASSED');
      assert.match(res.artifacts.thirdPartyNoticesMd, /THIRD-PARTY NOTICES/);
      assert.equal(res.artifacts.correlatedDossier.verdict, 'PASSED');
      assert.equal(validateSarifReport(JSON.parse(res.reports.sarif)).valid, true);
    });
  });

  it('advisory & four-state honesty controls: weak copyleft returns ADVISORY and empty dir returns NOT CHECKED', () => {
    withTempDir((tmp) => {
      const advDir = path.join(tmp, 'advisory-target');
      writeNpmFixture(advDir, { name: 'adv-app', deps: { 'mpl-mod': '^1.0.0' }, packages: { 'node_modules/mpl-mod': { version: '1.0.0', license: 'MPL-2.0' } }, licenseText: 'MIT License\n' });
      const loaded = loadValidatedPack(PACK_DIR, createCoreContext({ projectRoot: advDir, repo: 'acme/adv-app' }));
      const advRes = loaded.run({ targetDir: advDir, repo: 'acme/adv-app', timestamp: FIXED_TS });
      assert.equal(advRes.verdict, 'ADVISORY');
      assert.equal(advRes.summary.blockingCount, 0);
      assert.ok(advRes.findings.some((f) => f.ruleId === 'dd-attribution-notices-gap'));
      const emptyDir = path.join(tmp, 'empty-target');
      fs.mkdirSync(emptyDir, { recursive: true });
      const emptyRes = loaded.run({ targetDir: emptyDir, repo: 'acme/empty-target', timestamp: FIXED_TS });
      assert.equal(emptyRes.verdict, 'NOT CHECKED');
      assert.equal(emptyRes.findings.length, 0);
      assert.ok(emptyRes.notChecked.length >= 1);
      assert.equal(emptyRes.summary.boardBrief.grade, 'NOT CHECKED');
    });
  });
});
