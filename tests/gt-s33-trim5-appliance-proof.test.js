'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const adminDbHttp = require('../website/app/lib/admin-db-http');
const {
  runManifestAudit,
  runLocalAirgapProof,
  runApplianceOfflineProof,
} = require('../scripts/ops/verify-appliance-offline-proof');

describe('GT-S.33 Part A — Website LOC Trim #5 shared admin-db-http helper & downward ratchet', () => {
  it('control pair: tryOpenDb returns db handle on success and null when getDb throws', () => {
    const fakeSql = () => Promise.resolve([]);
    assert.strictEqual(adminDbHttp.tryOpenDb(() => fakeSql), fakeSql);
    assert.strictEqual(adminDbHttp.tryOpenDb(() => { throw new Error('DATABASE_URL missing'); }), null);
    assert.deepStrictEqual(adminDbHttp.NO_STORE, { 'cache-control': 'no-store' });
    assert.ok(Object.isFrozen(adminDbHttp.NO_STORE), 'NO_STORE header map must stay immutable');
  });

  it('downward-only WEBSITE_LOC_RATCHET_MAX moved strictly below previous 196687 ceiling', async () => {
    const mod = await import(pathToFileURL(path.join(ROOT, 'scripts', 'audit-website-bloat.mjs')).href);
    assert.ok(mod.WEBSITE_LOC_RATCHET_MAX <= 196680, `expected WEBSITE_LOC_RATCHET_MAX <= 196680, got ${mod.WEBSITE_LOC_RATCHET_MAX}`);
    assert.ok(mod.WEBSITE_LOC_RATCHET_MAX < 196687, `expected WEBSITE_LOC_RATCHET_MAX < 196687, got ${mod.WEBSITE_LOC_RATCHET_MAX}`);
    const report = mod.auditWebsiteBloat(path.join(ROOT, 'website'), { maxLoc: mod.WEBSITE_LOC_RATCHET_MAX });
    assert.strictEqual(report.verdict, 'PASSED');
    assert.ok(report.totalLines <= mod.WEBSITE_LOC_RATCHET_MAX, `expected website LOC <= ${mod.WEBSITE_LOC_RATCHET_MAX}, got ${report.totalLines}`);
  });
});

describe('GT-S.33 Part B — Sovereign Appliance offline zero-egress proof control pair', () => {
  it('committed appliance manifests pass hardening audit and recorded proof doc exists', () => {
    const manifest = runManifestAudit();
    assert.strictEqual(manifest.status, 'PASSED');
    assert.strictEqual(manifest.ok, true);
    assert.deepStrictEqual(manifest.findings, []);

    const docPath = path.join(ROOT, 'docs', 'ops', 'appliance-offline-proof.md');
    assert.ok(fs.existsSync(docPath), 'docs/ops/appliance-offline-proof.md must exist');
    const doc = fs.readFileSync(docPath, 'utf8');
    assert.match(doc, /--network=none/);
    assert.match(doc, /ERR_AIRGAP_EGRESS_BLOCKED/);
  });

  it('control pair: local zero-egress preload blocks outbound fetch/TCP/DNS and scans real code offline with 0 egress', () => {
    const local = runLocalAirgapProof();
    assert.strictEqual(local.status, 'PASSED', JSON.stringify(local, null, 2));
    assert.strictEqual(local.ok, true);

    // Negative control: egress trap catches outbound fetch, TCP connect, and DNS lookup
    assert.strictEqual(local.egressTrapControl.verified, true);
    assert.strictEqual(local.egressTrapControl.blockedCount, 3);
    assert.strictEqual(local.egressTrapControl.probes.fetch, 'ERR_AIRGAP_EGRESS_BLOCKED');
    assert.strictEqual(local.egressTrapControl.probes.tcp, 'ERR_AIRGAP_EGRESS_BLOCKED');
    assert.strictEqual(local.egressTrapControl.probes.dns, 'ERR_AIRGAP_EGRESS_BLOCKED');

    // Positive control: real offline scan emits 0 egress attempts and catches planted defects (anti-deaf-scanner)
    assert.strictEqual(local.egressAttemptsDuringScans, 0);
    assert.strictEqual(local.positiveDefectScan.gateStatus, 'BLOCKED');
    assert.ok(local.positiveDefectScan.counts.blocking >= 1, 'planted defects must produce blocking findings');
    assert.ok(local.positiveDefectScan.notChecked.includes('lint'), 'missing eslint config must be disclosed in notChecked');

    // Negative control: clean third-party code produces 0 false blocking errors offline
    assert.strictEqual(local.cleanNegativeControl.gateStatus, 'PASSED');
    assert.strictEqual(local.cleanNegativeControl.counts.blocking, 0);
  });

  it('three-state honesty: skipped Docker proof reports NOT CHECKED (exitCode 2) even without requireDocker, never PASSED', () => {
    const withoutRequire = runApplianceOfflineProof({ skipDocker: true, useSyntheticClean: true });
    assert.strictEqual(withoutRequire.dockerNetworkNone.status, 'NOT CHECKED');
    assert.strictEqual(withoutRequire.verdict, 'NOT CHECKED');
    assert.strictEqual(withoutRequire.exitCode, 2);

    const withRequire = runApplianceOfflineProof({ skipDocker: true, requireDocker: true, useSyntheticClean: true });
    assert.strictEqual(withRequire.dockerNetworkNone.status, 'NOT CHECKED');
    assert.strictEqual(withRequire.verdict, 'NOT CHECKED');
    assert.strictEqual(withRequire.exitCode, 2);
  });
});
