'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const PACK_DIR = path.join(REPO_ROOT, 'packs', 'sovereign-release-attestation');
const FIXED_TS = '2026-11-28T00:00:00.000Z';

const { validatePackDirectory, validateAllPacks, loadValidatedPack } = require('../packs/_sdk/pack-contract');
const { createCoreContext, validateSarifReport } = require('../src/core/pack-context');
const { generateAttestationKeypair, verifyMergeAttestation } = require('../src/core/merge-attestation');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-pack-rel-attest-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

const makeSarif = (results) => ({
  $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
  runs: [{ tool: { driver: { name: 'gatetest-release-gate', version: '1.0.0', rules: [] } }, results }],
});

describe('packs/sovereign-release-attestation — G15 pack contract', () => {
  it('passes validatePackDirectory and validateAllPacks with zero violations', () => {
    const single = validatePackDirectory(PACK_DIR);
    assert.equal(single.ok, true, single.violations.join('; '));
    assert.equal(single.manifest.id, 'sovereign-release-attestation');
    assert.equal(single.manifest.zeroEgress, true);
    assert.deepEqual(single.manifest.rules.map((r) => r.id), [
      'rel-vex-reachable-blocker', 'rel-sarif-new-regression', 'rel-taint-release-blocker',
      'rel-ledger-attestation-gap', 'rel-trend-degradation',
    ]);
    const all = validateAllPacks(REPO_ROOT);
    assert.equal(all.ok, true, all.violations.join('; '));
  });
});

describe('packs/sovereign-release-attestation — control pairs & four-state honesty', () => {
  it('blocks vulnerable release (JS taint + reachable VEX + new SARIF regression) and emits SIEM/PR/Scorecard', () => {
    withTempDir((dir) => {
      writeFile(dir, 'package.json', JSON.stringify({ name: 'vulnerable-release', version: '1.0.0', dependencies: { 'demo-parser-pkg': '1.0.0' } }));
      writeFile(dir, 'src/server.js', [
        "const { unsafeParse } = require('demo-parser-pkg');",
        'function handleOrder(req, db) {',
        '  const id = req.query.id;',
        '  unsafeParse(id);',
        '  return db.query("SELECT * FROM orders WHERE id = " + id);',
        '}',
        'module.exports = { handleOrder };',
      ].join('\n'));

      const ctx = createCoreContext({ repo: 'acme/vulnerable-release', commitSha: 'deadbeef1234' });
      const res = loadValidatedPack(PACK_DIR, ctx).run({
        targetDir: dir,
        options: {
          timestamp: FIXED_TS,
          advisories: [{
            id: 'ADV-DEMO-0001', packageName: 'demo-parser-pkg', version: '1.0.0', ecosystem: 'npm',
            severity: 'high', affectedSymbols: ['unsafeParse'], description: 'Synthetic reachable parser advisory',
          }],
          baselineSarif: makeSarif([]),
          requireAttestation: true,
          trendSnapshots: [{
            label: 'v1.0.0', timestampIso: '2026-11-01T00:00:00.000Z',
            verdict: 'PASSED', blockingCount: 0, advisoryCount: 0, notCheckedCount: 0, signatureVerified: true,
          }],
        },
      });

      assert.equal(res.verdict, 'BLOCKED');
      const ruleIds = new Set(res.findings.map((f) => f.ruleId));
      for (const id of ['rel-taint-release-blocker', 'rel-vex-reachable-blocker', 'rel-sarif-new-regression', 'rel-ledger-attestation-gap', 'rel-trend-degradation']) {
        assert.ok(ruleIds.has(id) || res.rollups.some((r) => r.ruleId === id), `expected rule ${id}`);
      }
      assert.ok(res.rollups.every((r) => !('file' in r) && !('line' in r)), 'ledger and trend roll-ups carry no synthetic file');
      assert.equal(validateSarifReport(res.reports.sarif).valid, true);
      assert.ok(res.reports.md.includes('BLOCKED') && res.reports.html.includes('Content-Security-Policy'));
      assert.equal(JSON.parse(res.reports.json).verdict, 'BLOCKED');
      assert.ok(res.siem.cef.length > 1 && res.siem.leef.length > 1 && res.siem.splunkHecNdjson.includes('gatetest:security:finding'));
      assert.equal(res.siem.ocsf[0].class_uid, 2001);
      assert.ok(res.prComment.markdown.includes('BLOCKED') && res.prComment.githubAnnotations.conclusion === 'failure');
      assert.equal(res.executiveScorecard.data.fleetVerdict, 'BLOCKED');
      assert.ok(['D', 'F'].includes(res.executiveScorecard.data.grade));
      assert.equal(res.vex.bom.bomFormat, 'CycloneDX');
      assert.equal(res.vex.bom.specVersion, '1.6');
    });
  });

  it('passes hardened release with clean JS, clean package.json, resolved baseline SARIF, and verified Ed25519 attestation', () => {
    withTempDir((dir) => {
      writeFile(dir, 'package.json', JSON.stringify({ name: 'hardened-release', version: '2.0.0', dependencies: {} }));
      writeFile(dir, 'src/service.js', [
        'function getOrder(db, id) {',
        '  const safeId = Number(id);',
        '  return db.query("SELECT id FROM orders WHERE id = $1", [safeId]);',
        '}',
        'module.exports = { getOrder };',
      ].join('\n'));

      const keys = generateAttestationKeypair();
      const ctx = createCoreContext({ repo: 'acme/hardened-release', commitSha: 'cafebabe5678' });
      const res = loadValidatedPack(PACK_DIR, ctx).run({
        targetDir: dir,
        options: {
          timestamp: FIXED_TS,
          attestationPrivateKeyPem: keys.privateKeyPem,
          baselineSarif: makeSarif([{
            ruleId: 'rel-taint-release-blocker', level: 'error', message: { text: 'Previously resolved SQL injection finding' },
            locations: [{ physicalLocation: { artifactLocation: { uri: 'src/service.js' }, region: { startLine: 3 } } }],
          }]),
        },
      });

      assert.equal(res.verdict, 'PASSED');
      assert.equal(res.findings.length, 0);
      assert.equal(res.summary.blockingCount, 0);
      assert.equal(res.sarifDiff.verdict, 'PASSED');
      assert.equal(res.sarifDiff.summary.fixedCount, 1);
      assert.equal(validateSarifReport(res.reports.sarif).valid, true);
      const verify = verifyMergeAttestation(res.attestation, keys.publicKeyPem, { requireVerdict: 'PASSED' });
      assert.equal(verify.ok, true, verify.reason);
      assert.equal(verify.status, 'verified');
      assert.equal(res.executiveScorecard.data.fleetVerdict, 'PASSED');
      assert.equal(res.executiveScorecard.data.grade, 'A');
      assert.equal(res.prComment.githubAnnotations.conclusion, 'success');
    });
  });

  it('returns NOT CHECKED honestly on an empty directory', () => {
    withTempDir((dir) => {
      const res = loadValidatedPack(PACK_DIR, createCoreContext({ repo: 'acme/empty-release' })).run({ targetDir: dir });
      assert.equal(res.verdict, 'NOT CHECKED');
      assert.equal(res.filesScanned, 0);
      assert.equal(res.findings.length, 0);
      assert.ok(res.notChecked.length > 0);
    });
  });
});
