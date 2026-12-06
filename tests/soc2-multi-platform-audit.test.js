'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { generateAttestationKeypair } = require('../src/core/merge-attestation');
const { MODULE_COMPLIANCE } = require('../src/core/compliance-mappings');
const { TSC_SERIES, TSC_CRITERIA } = require('../src/core/soc2-tsc-catalog');
const {
  auditSoc2, renderSoc2Markdown, toSarif, signSoc2Report, verifySoc2Envelope, DISCLAIMER,
} = require('../src/core/soc2-audit');
const { canonicalJson } = require('../src/core/report-provenance');
const { sha256Hex, collectHostEvidence } = require('../src/core/soc2-evidence');

const ROOT = path.resolve(__dirname, '..');
const GATETEST_BIN = path.join(ROOT, 'bin', 'gatetest.js');
const SOC2_BIN = path.join(ROOT, 'bin', 'gatetest-soc2-audit.js');
const FIXED_NOW = '2026-12-03T12:00:00.000Z';

function writeTree(baseDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(baseDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

function makeRichRepo() {
  const dir = makeTempDir('gt-soc2-rich-');
  writeTree(dir, {
    'SECURITY.md': '# Security Policy\nReport vulnerabilities to security@example.com.\n',
    'CODEOWNERS': '* @security-team\n',
    '.merjax/workflows/ci.yml': 'name: CI\non: [push]\njobs:\n  test:\n    runs-on: linux\n',
    'package-lock.json': '{"name":"sample","lockfileVersion":3}\n',
    'infra/caddy/Caddyfile': 'app.example.com {\n  tls {\n    protocols tls1.2 tls1.3\n  }\n}\n',
    'infra/systemd/app.service': '[Service]\nUser=app\nNoNewPrivileges=yes\nProtectSystem=strict\nPrivateTmp=yes\n',
    'infra/systemd/db-backup.timer': '[Timer]\nOnCalendar=daily\n',
    'scripts/db-backup.sh': '#!/usr/bin/env bash\nset -euo pipefail\necho backup\n',
    'infra/auditd/audit.rules': '-w /etc/passwd -p wa -k identity\n',
    'infra/systemd/nftables.conf': 'table inet filter {}\n',
    '.env.example': 'DATABASE_URL=postgres://user:pass@localhost:5432/app\n',
    '.gatetest.json': '{"suite":"quick"}\n',
    'legal/PRIVACY.md': '# Privacy Notice\nWe minimize personal data.\n',
    'docs/ops/incident-runbook.md': '# Incident Response Runbook\n',
    // Fixture file containing an intentional bad config must be ignored by repo walker:
    'tests/fixtures/bad-tls.conf': 'ssl_protocols TLSv1.0 SSLv3;\naudit_log: false\n',
  });
  return dir;
}

describe('SOC 2 TSC catalogue completeness & determinism', () => {
  it('covers all 12 TSC series (CC1-CC9, A1, C1, P1) with real compliance-mappings attribution', () => {
    assert.deepEqual([...TSC_SERIES], ['CC1', 'CC2', 'CC3', 'CC4', 'CC5', 'CC6', 'CC7', 'CC8', 'CC9', 'A1', 'C1', 'P1']);
    for (const series of TSC_SERIES) {
      const items = TSC_CRITERIA.filter((c) => c.series === series);
      assert.ok(items.length > 0, `Series ${series} must define concrete criteria`);
    }
    const cc61 = TSC_CRITERIA.find((c) => c.id === 'CC6.1');
    assert.ok(cc61.mappedModules.includes('secrets'), 'CC6.1 derives secrets from compliance-mappings.js');
    for (const c of TSC_CRITERIA) {
      for (const m of c.mappedModules) {
        assert.ok(MODULE_COMPLIANCE[m] && MODULE_COMPLIANCE[m].soc2.includes(c.id), `${c.id} mapped module ${m} must exist in compliance-mappings.js`);
      }
      if (c.evidenceType === 'organizational') {
        assert.deepEqual([...c.staticSignals], [], `Organizational ${c.id} must have zero static code signals`);
      }
    }
  });

  it('produces identical digests and criteria across repeated deterministic runs', () => {
    const dir = makeRichRepo();
    const r1 = auditSoc2({ dir, platform: 'demo-platform', now: FIXED_NOW });
    const r2 = auditSoc2({ dir, platform: 'demo-platform', now: FIXED_NOW });
    assert.equal(r1.evidenceDigestSha256, r2.evidenceDigestSha256);
    assert.equal(r1.reportDigestSha256, r2.reportDigestSha256);
    assert.deepEqual(r1.criteria, r2.criteria);
  });
});

describe('anti-pass-from-silence & static control pairs', () => {
  it('empty directory yields 0 EVIDENCED, all NOT EVIDENCED with non-empty reason, and exit code 2', () => {
    const emptyDir = makeTempDir('gt-soc2-empty-');
    const report = auditSoc2({ dir: emptyDir, platform: 'empty', now: FIXED_NOW });
    assert.equal(report.verdict, 'NOT CHECKED');
    assert.equal(report.exitCode, 2);
    assert.equal(report.counts.evidenced, 0);
    assert.equal(report.counts.exception, 0);
    assert.equal(report.counts.notEvidenced, TSC_CRITERIA.length);
    for (const c of report.criteria) {
      assert.equal(c.status, 'NOT EVIDENCED', `${c.id} must not pass on empty dir`);
      assert.ok(typeof c.reason === 'string' && c.reason.length > 10, `${c.id} must explain missing evidence`);
    }
  });

  it('rich repo evidences technical controls, ignores tests/fixtures, and leaves organizational controls NOT EVIDENCED', () => {
    const dir = makeRichRepo();
    const report = auditSoc2({ dir, platform: 'rich-app', now: FIXED_NOW });
    assert.equal(report.verdict, 'PARTIAL');
    assert.equal(report.exitCode, 0);
    assert.equal(report.counts.exception, 0);
    assert.ok(report.counts.evidenced >= 20, `expected >= 20 evidenced criteria, got ${report.counts.evidenced}`);
    for (const id of ['CC6.1', 'CC6.7', 'CC7.1', 'CC8.1', 'A1.2', 'C1.1', 'P1.1']) {
      const c = report.criteria.find((x) => x.id === id);
      assert.equal(c.status, 'EVIDENCED', `${id} should be EVIDENCED`);
    }
    for (const c of report.criteria.filter((x) => x.evidenceType === 'organizational')) {
      assert.equal(c.status, 'NOT EVIDENCED', `organizational ${c.id} must stay NOT EVIDENCED without policy manifest`);
      assert.match(c.reason, /--policy-manifest/);
    }
    assert.ok(!report.inspectedFiles.some((f) => f.path.startsWith('tests/')), 'tests/fixtures must be excluded');
  });

  it('CONTROL PAIR: misconfigured TLS, disabled audit log, and review bypass trigger EXCEPTION (exit 1) and SARIF errors', () => {
    const dir = makeRichRepo();
    writeTree(dir, {
      'infra/caddy/nginx-edge.conf': 'ssl_protocols TLSv1.0;\naccess_log off;\n',
      '.merjax/workflows/release.yml': 'bypass_branch_protection: true\nrequired_approving_review_count: 0\n',
    });
    const report = auditSoc2({ dir, platform: 'broken-app', now: FIXED_NOW });
    assert.equal(report.verdict, 'EXCEPTION');
    assert.equal(report.exitCode, 1);
    assert.ok(report.counts.exception >= 3);
    assert.equal(report.criteria.find((c) => c.id === 'CC6.7').status, 'EXCEPTION');
    assert.equal(report.criteria.find((c) => c.id === 'CC7.1').status, 'EXCEPTION');
    assert.equal(report.criteria.find((c) => c.id === 'CC8.1').status, 'EXCEPTION');
    const sarif = toSarif(report);
    assert.equal(sarif.version, '2.1.0');
    assert.ok(sarif.runs[0].results.length >= 3);
    assert.ok(sarif.runs[0].results.every((r) => r.level === 'error'));
  });

  it('CONTROL PAIR: Caddyfile http://, tls off, and protocols tls1.0/tls1.1 vs clean tls1.2/tls1.3', () => {
    const mk = (caddy) => { const d = makeTempDir('gt-soc2-tls-'); writeTree(d, { 'infra/caddy/Caddyfile': caddy }); return auditSoc2({ dir: d, platform: 'tls-check', now: FIXED_NOW }); };
    const rHttp = mk('http://plain.example.com {\n  reverse_proxy localhost:3000\n}\n');
    assert.equal(rHttp.criteria.find((c) => c.id === 'CC6.7').status, 'NOT EVIDENCED');
    assert.equal(rHttp.counts.exception, 0);
    for (const badCaddy of ['app.example.com {\n  tls off\n}\n', 'app.example.com {\n  tls {\n    protocols tls1.0 tls1.1\n  }\n}\n']) {
      const rBad = mk(badCaddy);
      assert.equal(rBad.verdict, 'EXCEPTION');
      assert.equal(rBad.exitCode, 1);
      assert.equal(rBad.criteria.find((c) => c.id === 'CC6.7').status, 'EXCEPTION');
      assert.equal(rBad.criteria.find((c) => c.id === 'CC6.7').evidenceCount, 0);
      assert.ok(rBad.exceptions.some((e) => e.ruleId === 'soc2-weak-tls-protocol'));
    }
    const rClean = mk('app.example.com {\n  tls {\n    protocols tls1.2 tls1.3\n  }\n}\n');
    assert.equal(rClean.exitCode, 0);
    assert.equal(rClean.counts.exception, 0);
    assert.equal(rClean.criteria.find((c) => c.id === 'CC6.7').status, 'EVIDENCED');
  });
});

describe('policy-manifest SHA-256, expiry, traversal, and symlink control pairs', () => {
  it('valid SHA-256 + unexpired policy evidences organizational criteria with metadata', () => {
    const dir = makeRichRepo();
    const policyText = '# Code of Conduct & IR Tabletop Drill 2026\nSigned by leadership.\n';
    writeTree(dir, { 'policies/cc1-conduct.md': policyText });
    const manifestPath = path.join(dir, 'soc2-policies.json');
    const digest = sha256Hex(Buffer.from(policyText, 'utf8'));
    fs.writeFileSync(manifestPath, JSON.stringify({
      schemaVersion: 1,
      artifacts: [{
        id: 'conduct-2026',
        title: 'Code of Conduct & Ethics Policy',
        criteria: ['CC1.1', 'CC1.2', 'CC9.2'],
        path: 'policies/cc1-conduct.md',
        sha256: digest,
        expiresAt: '2027-06-01T00:00:00Z',
        owner: 'Craig Canty',
      }],
    }, null, 2));
    const report = auditSoc2({ dir, platform: 'policy-ok', policyManifest: manifestPath, now: FIXED_NOW });
    assert.equal(report.exitCode, 0);
    assert.equal(report.counts.exception, 0);
    const cc11 = report.criteria.find((c) => c.id === 'CC1.1');
    assert.equal(cc11.status, 'EVIDENCED');
    assert.equal(cc11.evidence[0].sha256, digest);
    assert.equal(cc11.evidence[0].owner, 'Craig Canty');
    assert.equal(cc11.evidence[0].expiresAt, '2027-06-01T00:00:00.000Z');
  });

  it('tampered file SHA-256 triggers policy-hash-mismatch EXCEPTION (exit 1)', () => {
    const dir = makeRichRepo();
    writeTree(dir, { 'policies/ir-drill.md': 'Original drill text\n' });
    const digest = sha256Hex(Buffer.from('Original drill text\n', 'utf8'));
    const manifestPath = path.join(dir, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify({
      schemaVersion: 1,
      artifacts: [{
        id: 'ir-drill', criteria: ['CC1.1', 'CC7.4'], path: 'policies/ir-drill.md',
        sha256: digest, expiresAt: '2027-06-01T00:00:00Z', owner: 'Security',
      }],
    }));
    fs.writeFileSync(path.join(dir, 'policies/ir-drill.md'), 'TAMPERED drill text\n');
    const report = auditSoc2({ dir, policyManifest: manifestPath, now: FIXED_NOW });
    assert.equal(report.verdict, 'EXCEPTION');
    assert.equal(report.exitCode, 1);
    assert.ok(report.exceptions.some((e) => e.ruleId === 'policy-hash-mismatch'));
    assert.equal(report.criteria.find((c) => c.id === 'CC1.1').status, 'EXCEPTION');
  });

  it('expired attestation triggers policy-expired EXCEPTION (exit 1)', () => {
    const dir = makeRichRepo();
    const body = 'Annual risk review 2025\n';
    writeTree(dir, { 'policies/risk.md': body });
    const manifestPath = path.join(dir, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify({
      schemaVersion: 1,
      artifacts: [{
        id: 'risk-2025', criteria: ['CC3.1'], path: 'policies/risk.md',
        sha256: sha256Hex(Buffer.from(body, 'utf8')), expiresAt: '2026-11-01T00:00:00Z', owner: 'Ops',
      }],
    }));
    const report = auditSoc2({ dir, policyManifest: manifestPath, now: FIXED_NOW });
    assert.equal(report.verdict, 'EXCEPTION');
    assert.equal(report.exitCode, 1);
    assert.ok(report.exceptions.some((e) => e.ruleId === 'policy-expired'));
    assert.equal(report.criteria.find((c) => c.id === 'CC3.1').status, 'EXCEPTION');
  });

  it('missing file, ../ traversal, and symlink are refused via O_NOFOLLOW as EXCEPTION', () => {
    const dir = makeRichRepo();
    const outside = makeTempDir('gt-soc2-outside-');
    const secretFile = path.join(outside, 'secret.txt');
    fs.writeFileSync(secretFile, 'outside-secret\n');
    const linkPath = path.join(dir, 'policies', 'link.md');
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    fs.symlinkSync(secretFile, linkPath);
    const sha = sha256Hex(Buffer.from('outside-secret\n', 'utf8'));
    const manifestPath = path.join(dir, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify({
      schemaVersion: 1,
      artifacts: [
        { id: 'missing-art', criteria: ['CC1.3'], path: 'policies/does-not-exist.md', sha256: sha, expiresAt: '2027-06-01T00:00:00Z' },
        { id: 'escape-art', criteria: ['CC1.4'], path: '../secret.txt', sha256: sha, expiresAt: '2027-06-01T00:00:00Z' },
        { id: 'symlink-art', criteria: ['CC1.5'], path: 'policies/link.md', sha256: sha, expiresAt: '2027-06-01T00:00:00Z' },
      ],
    }));
    const report = auditSoc2({ dir, policyManifest: manifestPath, now: FIXED_NOW });
    assert.equal(report.verdict, 'EXCEPTION');
    assert.equal(report.exitCode, 1);
    assert.equal(report.criteria.find((c) => c.id === 'CC1.3').status, 'EXCEPTION');
    assert.equal(report.criteria.find((c) => c.id === 'CC1.4').status, 'EXCEPTION');
    assert.equal(report.criteria.find((c) => c.id === 'CC1.5').status, 'EXCEPTION');
    assert.ok(report.exceptions.some((e) => e.message.includes('symlink-refused')));
  });
});

describe('host-evidence & scan-json control pairs', () => {
  it('ingests valid host-evidence JSON (passed -> EVIDENCED, failed -> EXCEPTION, not-checked -> NOT CHECKED)', () => {
    const emptyDir = makeTempDir('gt-soc2-host-');
    const hostPath = path.join(makeTempDir('gt-soc2-hostfile-'), 'host.json');
    fs.writeFileSync(hostPath, JSON.stringify({
      schemaVersion: 1,
      host: 'box-b',
      checks: [
        { id: 'backup-freshness', criteria: ['A1.2'], status: 'passed', detail: 'Verified backup < 24h old', evidenceRef: '/var/lib/gatetest/audit/latest.json' },
        { id: 'tls-cert-validity', criteria: ['CC6.7'], status: 'failed', detail: 'Certificate expires in 2 days', evidenceRef: '/etc/caddy/Caddyfile' },
        { id: 'audit-timer', criteria: ['CC4.1'], status: 'not-checked', reason: 'systemd socket unavailable' },
      ],
    }));
    const report = auditSoc2({ dir: emptyDir, hostEvidence: hostPath, now: FIXED_NOW });
    assert.equal(report.verdict, 'EXCEPTION');
    assert.equal(report.exitCode, 1);
    assert.equal(report.criteria.find((c) => c.id === 'A1.2').status, 'EVIDENCED');
    assert.equal(report.criteria.find((c) => c.id === 'CC6.7').status, 'EXCEPTION');
    assert.ok(report.notChecked.some((n) => n.reason.includes('systemd socket unavailable')));
  });

  it('host-evidence auto stays PARTIAL with fileSha256; missing/corrupt explicit host-evidence & scan-json fail closed (exit 2)', () => {
    const dir = makeRichRepo();
    const tmp = makeTempDir('gt-soc2-failclosed-');
    const missingLive = path.join(tmp, 'no-such-live-audit.json');
    const autoMissing = auditSoc2({ dir, hostEvidence: 'auto', liveAuditPath: missingLive, now: FIXED_NOW });
    assert.equal(autoMissing.exitCode, 0);
    assert.equal(autoMissing.verdict, 'PARTIAL');
    assert.ok(autoMissing.notChecked.some((n) => n.source === 'host-evidence:auto' && n.reason.includes('live-host-audit-unavailable')));

    const liveJson = JSON.stringify({ checks: [{ id: 'backup-freshness', criteria: ['A1.2'], status: 'passed' }] });
    const liveFile = path.join(tmp, 'live.json');
    fs.writeFileSync(liveFile, liveJson);
    const liveHostRes = collectHostEvidence('auto', null, { liveAuditPath: liveFile });
    assert.equal(liveHostRes.ok, true);
    assert.equal(liveHostRes.fileSha256, sha256Hex(Buffer.from(liveJson, 'utf8')));

    const corruptJson = path.join(tmp, 'corrupt.json');
    fs.writeFileSync(corruptJson, '{not-json');
    const badSchema = path.join(tmp, 'bad-schema.json');
    fs.writeFileSync(badSchema, JSON.stringify({ ok: true }));
    for (const hostPath of [path.join(tmp, 'absent-host.json'), corruptJson, badSchema, '../escape.json']) {
      const r = auditSoc2({ dir, hostEvidence: hostPath, now: FIXED_NOW });
      assert.equal(r.verdict, 'NOT CHECKED', `host-evidence ${hostPath} must fail closed`);
      assert.equal(r.exitCode, 2, `host-evidence ${hostPath} must exit 2`);
      assert.ok(r.notChecked.some((n) => n.source === 'host-evidence:file'));
    }
    for (const scanPath of [path.join(tmp, 'absent-scan.json'), corruptJson, badSchema, '../escape-scan.json']) {
      const r = auditSoc2({ dir, scanJson: scanPath, now: FIXED_NOW });
      assert.equal(r.verdict, 'NOT CHECKED', `scan-json ${scanPath} must fail closed`);
      assert.equal(r.exitCode, 2, `scan-json ${scanPath} must exit 2`);
      assert.ok(r.notChecked.some((n) => n.source === 'scan-json'));
    }
  });

  it('policy-manifest baseDir refuses symlink escapes, missing dirs, and non-dir paths without crashing', () => {
    const dir = makeRichRepo();
    const mDir = makeTempDir('gt-soc2-basedir-');
    const outsideDir = makeTempDir('gt-soc2-outside-');
    const secretFile = path.join(outsideDir, 'outside-policy.md');
    fs.writeFileSync(secretFile, 'Outside policy text\n');
    const sha = crypto.createHash('sha256').update(fs.readFileSync(secretFile)).digest('hex');
    fs.symlinkSync(outsideDir, path.join(mDir, 'sym-out'));

    const symManifest = path.join(mDir, 'sym-manifest.json');
    fs.writeFileSync(symManifest, JSON.stringify({
      baseDir: 'sym-out',
      artifacts: [{ id: 'escape', criteria: ['CC1.1'], path: 'outside-policy.md', sha256: sha, expiresAt: '2027-01-01T00:00:00Z' }],
    }));
    const symReport = auditSoc2({ dir, policyManifest: symManifest, now: FIXED_NOW });
    assert.equal(symReport.verdict, 'NOT CHECKED');
    assert.equal(symReport.exitCode, 2);
    assert.equal(symReport.criteria.find((c) => c.id === 'CC1.1').status, 'NOT EVIDENCED');
    assert.ok(symReport.notChecked.some((n) => n.source === 'policy-manifest' && n.reason === 'symlink-base-dir-refused'));

    const missingManifest = path.join(mDir, 'missing-basedir.json');
    fs.writeFileSync(missingManifest, JSON.stringify({ baseDir: 'does-not-exist', artifacts: [] }));
    const missingReport = auditSoc2({ dir, policyManifest: missingManifest, now: FIXED_NOW });
    assert.equal(missingReport.verdict, 'NOT CHECKED');
    assert.equal(missingReport.exitCode, 2);
    assert.ok(missingReport.notChecked.some((n) => n.source === 'policy-manifest' && n.reason.includes('invalid-base-dir:ENOENT')));

    const realSub = path.join(mDir, 'policies');
    fs.mkdirSync(realSub);
    const insideFile = path.join(realSub, 'ok-policy.md');
    fs.writeFileSync(insideFile, 'Inside policy text\n');
    const insideSha = crypto.createHash('sha256').update(fs.readFileSync(insideFile)).digest('hex');
    const okManifest = path.join(mDir, 'ok-manifest.json');
    fs.writeFileSync(okManifest, JSON.stringify({
      baseDir: 'policies',
      artifacts: [{ id: 'ok', criteria: ['CC1.1'], path: 'ok-policy.md', sha256: insideSha, expiresAt: '2027-01-01T00:00:00Z' }],
    }));
    const okReport = auditSoc2({ dir, policyManifest: okManifest, now: FIXED_NOW });
    assert.equal(okReport.exitCode, 0);
    assert.equal(okReport.criteria.find((c) => c.id === 'CC1.1').status, 'EVIDENCED');
  });

  it('auditSoc2 forwards opts.hosted into collectHostEvidence gitSync calls', () => {
    const dir = makeRichRepo();
    const missingLive = path.join(dir, 'no-live.json');
    const report = auditSoc2({ dir, hostEvidence: 'auto', liveAuditPath: missingLive, hosted: true, now: FIXED_NOW });
    assert.equal(report.exitCode, 0);
    assert.ok(report.notChecked.some((n) => n.source === 'host-evidence:auto'));
  });

  it('ingests GateTest scan-json using compliance-mappings.js (clean vs blocking control pair)', () => {
    const emptyDir = makeTempDir('gt-soc2-scan-');
    const cleanScan = path.join(makeTempDir('gt-soc2-scanfile-'), 'clean.json');
    fs.writeFileSync(cleanScan, JSON.stringify({
      results: [{ module: 'secrets', status: 'passed', checks: [{ name: 'no-secrets', passed: true, severity: 'error' }] }],
    }));
    const rClean = auditSoc2({ dir: emptyDir, scanJson: cleanScan, now: FIXED_NOW });
    assert.equal(rClean.exitCode, 0);
    assert.equal(rClean.criteria.find((c) => c.id === 'CC6.1').status, 'EVIDENCED');

    const badScan = path.join(path.dirname(cleanScan), 'bad.json');
    fs.writeFileSync(badScan, JSON.stringify({
      results: [{ module: 'secrets', status: 'failed', checks: [{ name: 'aws-key', passed: false, severity: 'error', confidence: 0.99, file: 'src/app.js', line: 12, message: 'Hardcoded key' }] }],
    }));
    const rBad = auditSoc2({ dir: emptyDir, scanJson: badScan, now: FIXED_NOW });
    assert.equal(rBad.verdict, 'EXCEPTION');
    assert.equal(rBad.exitCode, 1);
    assert.equal(rBad.criteria.find((c) => c.id === 'CC6.1').status, 'EXCEPTION');

    const critScan = path.join(path.dirname(cleanScan), 'crit.json');
    fs.writeFileSync(critScan, JSON.stringify({
      results: [{ module: 'secrets', status: 'failed', checks: [{ name: 'root-key', passed: false, severity: 'critical', confidence: 0.95, file: 'src/k.js', line: 3, message: 'Critical key' }] }],
    }));
    const rCrit = auditSoc2({ dir: emptyDir, scanJson: critScan, now: FIXED_NOW });
    assert.equal(rCrit.verdict, 'EXCEPTION');
    assert.equal(rCrit.exitCode, 1);
    assert.equal(rCrit.criteria.find((c) => c.id === 'CC6.1').status, 'EXCEPTION');

    const untrustedCases = [
      { reportOnly: true, results: [{ module: 'secrets', status: 'passed', checks: [] }] },
      { interrupted: true, results: [{ module: 'secrets', status: 'passed', checks: [] }] },
      { budgetLimited: true, results: [{ module: 'secrets', status: 'passed', checks: [] }] },
      { nothingChecked: true, results: [{ module: 'secrets', status: 'passed', checks: [] }] },
      { gateStatus: 'NOT_CHECKED', results: [{ module: 'secrets', status: 'passed', checks: [] }] },
      { results: [{ module: 'secrets', status: 'error', checks: [] }] },
      { results: [{ module: 'secrets', status: 'skipped', checks: [] }] },
      { results: [{ module: 'secrets', status: 'passed', passed: false, checks: [] }] },
      { results: [{ module: 'secrets', status: 'passed', checks: {} }] },
    ];
    untrustedCases.forEach((payload, i) => {
      const p = path.join(path.dirname(cleanScan), `untrusted-${i}.json`);
      fs.writeFileSync(p, JSON.stringify(payload));
      const r = auditSoc2({ dir: emptyDir, scanJson: p, now: FIXED_NOW });
      assert.equal(r.criteria.find((c) => c.id === 'CC6.1').status, 'NOT EVIDENCED', `case ${i} must not evidence CC6.1`);
      assert.equal(r.exitCode, 2, `case ${i} must exit 2 on emptyDir`);
      assert.ok(r.notChecked.some((n) => n.source === 'scan-json'), `case ${i} must record notChecked`);
    });
  });
});

describe('Ed25519 DSSE signing, verification, and front-door CLI', () => {
  it('signs DSSE v1 envelope, verifies offline, and rejects tampered payload or wrong key', () => {
    const dir = makeRichRepo();
    const kp = generateAttestationKeypair();
    const other = generateAttestationKeypair();
    const report = auditSoc2({ dir, platform: 'signed-app', privateKeyPem: kp.privateKeyPem, now: FIXED_NOW });
    assert.ok(report.dsse && report.dsse.signatures.length === 1);
    const okRes = verifySoc2Envelope(report.dsse, kp.publicKeyPem, null);
    assert.equal(okRes.verified, true);
    assert.equal(okRes.status, 'verified');
    assert.equal(okRes.platform, 'signed-app');

    const nullCritReport = { ...report, verdict: 'EVIDENCED', criteria: [null], exceptions: [], notChecked: [] };
    nullCritReport.reportDigestSha256 = sha256Hex(canonicalJson({ platform: report.platform, verdict: 'EVIDENCED', evidenceDigestSha256: report.evidenceDigestSha256, criteria: [null], exceptions: [], notChecked: [] }));
    const badPredRes = verifySoc2Envelope(signSoc2Report(nullCritReport, kp.privateKeyPem), kp.publicKeyPem);
    assert.equal(badPredRes.verified, false);
    assert.match(badPredRes.reason, /contradicts criteria/);

    const wrongKey = verifySoc2Envelope(report.dsse, other.publicKeyPem);
    assert.equal(wrongKey.verified, false);
    assert.equal(wrongKey.status, 'invalid');

    const decoded = JSON.parse(Buffer.from(report.dsse.payload, 'base64').toString('utf8'));
    decoded.predicate.verdict = 'EVIDENCED';
    const tampered = { ...report.dsse, payload: Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64') };
    const tamperRes = verifySoc2Envelope(tampered, kp.publicKeyPem);
    assert.equal(tamperRes.verified, false);
    assert.equal(tamperRes.status, 'invalid');

    const md = renderSoc2Markdown(report);
    assert.ok(md.includes(DISCLAIMER));
    assert.ok(md.includes('CC1') && md.includes('P1'));
  });

  it('front-door CLI `gatetest audit soc2` supports json, md, sarif, --out, --md-out, --sign-key, and --verify', () => {
    const dir = makeRichRepo();
    const outDir = makeTempDir('gt-soc2-cli-');
    const kp = generateAttestationKeypair();
    const privPath = path.join(outDir, 'ed25519.priv.pem');
    const pubPath = path.join(outDir, 'ed25519.pub.pem');
    const jsonOut = path.join(outDir, 'report.json');
    const mdOut = path.join(outDir, 'report.md');
    fs.writeFileSync(privPath, kp.privateKeyPem, { mode: 0o600 });
    fs.writeFileSync(pubPath, kp.publicKeyPem);

    const runJson = spawnSync(process.execPath, [
      GATETEST_BIN, 'audit', 'soc2', dir,
      '--platform', 'cli-demo', '--format', 'json',
      '--out', jsonOut, '--md-out', mdOut,
      '--sign-key', privPath, '--now', FIXED_NOW,
    ], { encoding: 'utf8' });
    assert.equal(runJson.status, 0, runJson.stderr);
    const parsed = JSON.parse(runJson.stdout);
    assert.equal(parsed.platform, 'cli-demo');
    assert.equal(parsed.seriesSummary.length, 12);
    assert.ok(fs.existsSync(jsonOut) && fs.existsSync(mdOut));
    assert.ok(fs.readFileSync(mdOut, 'utf8').includes('NOT a CPA SOC 2 Type II opinion'));

    const runMd = spawnSync(process.execPath, [GATETEST_BIN, 'audit', 'soc2', dir, '--format', 'md', '--now', FIXED_NOW], { encoding: 'utf8' });
    assert.equal(runMd.status, 0, runMd.stderr);
    assert.match(runMd.stdout, /^# SOC 2 Type II Trust Services Criteria Evidence Report/);

    const runSarif = spawnSync(process.execPath, [GATETEST_BIN, 'audit', 'soc2', dir, '--format', 'sarif', '--now', FIXED_NOW], { encoding: 'utf8' });
    assert.equal(runSarif.status, 0, runSarif.stderr);
    assert.equal(JSON.parse(runSarif.stdout).version, '2.1.0');

    const runVerify = spawnSync(process.execPath, [GATETEST_BIN, 'audit', 'soc2', '--verify', jsonOut, '--pubkey', pubPath], { encoding: 'utf8' });
    assert.equal(runVerify.status, 0, runVerify.stderr);
    assert.equal(JSON.parse(runVerify.stdout).verified, true);

    // Tampered envelope through CLI exits 1 (INVALID):
    const envObj = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
    envObj.dsse.signatures[0].sig = crypto.randomBytes(64).toString('base64');
    const tamperedPath = path.join(outDir, 'tampered.json');
    fs.writeFileSync(tamperedPath, JSON.stringify(envObj));
    const runTamper = spawnSync(process.execPath, [SOC2_BIN, '--verify', tamperedPath, '--pubkey', pubPath], { encoding: 'utf8' });
    assert.equal(runTamper.status, 1, runTamper.stdout);

    // SOC 2-only flag on non-soc2 auditor exits 3 (NOT CHECKED):
    const badKind = spawnSync(process.execPath, [GATETEST_BIN, 'audit', 'iac', dir, '--host-evidence', 'auto'], { encoding: 'utf8' });
    assert.equal(badKind.status, 3);
    assert.match(badKind.stderr, /only supported for the soc2 auditor/);
  });
});
