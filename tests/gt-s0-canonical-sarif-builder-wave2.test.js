'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { SARIF_SCHEMA, SARIF_VERSION, DEFAULT_INFO_URI } = require('../src/core/sarif-builder');
const { validateSarif210 } = require('../src/core/sarif-validator');
const PKG_VERSION = require('../package.json').version;

const ROOT = path.resolve(__dirname, '..');

const WAVE2_MODULES = [
  ['src/core/hipaa-safeguards-audit.js', 'toSarif', 'GateTest HIPAA Safeguards Auditor', true, true],
  ['src/core/iso27001-annex-a-audit.js', 'toSarif', 'GateTest ISO 27001 Annex A Auditor', true, true],
  ['src/core/nist-ssdf-audit.js', 'toSarif', 'GateTest NIST SSDF Auditor', true, true],
  ['src/core/pci-dss-v4-audit.js', 'toSarif', 'GateTest PCI DSS v4.0.1 Auditor', true, true],
  ['src/core/soc2-audit.js', 'toSarif', 'GateTest SOC 2 Type II TSC Auditor', true, true],
  ['src/core/boot-kernel-integrity-auditor.js', 'formatSarif', 'gatetest-boot-audit', false, false],
  ['src/core/firewall-perimeter-auditor.js', 'formatSarif', 'GateTest Firewall Perimeter Auditor', true, true],
  ['src/core/grpc-proto-auditor.js', 'formatSarif', 'GateTest gRPC & Protobuf Auditor', false, false],
];

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

describe('[GT-S.0] Wave S2 canonical src/core/sarif-builder.js unification (8 compliance + infra auditors)', () => {
  it('all 8 wave-2 auditors import ./sarif-builder and contain zero duplicate SARIF schema boilerplate', () => {
    for (const [rel] of WAVE2_MODULES) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/sarif-builder['"]\)/, `${rel} must import ./sarif-builder`);
      assert.doesNotMatch(src, /json\.schemastore\.org\/sarif-2\.1\.0\.json/, `${rel} must not hardcode SARIF schema URL`);
      assert.doesNotMatch(src, /sarif-schema-2\.1\.0\.json/, `${rel} must not hardcode inline SARIF schema URL`);
      assert.doesNotMatch(src, /\bconst\s+SARIF_SCHEMA\s*=/, `${rel} must not define local SARIF_SCHEMA`);
    }
  });

  it('emits valid SARIF 2.1.0 with exact rule ordering, severity mapping, and zero caller mutation on frozen inputs', () => {
    const sampleReports = {
      'src/core/hipaa-safeguards-audit.js': [
        { verdict: 'PASSED', evidenceDigestSha256: '0'.repeat(64), safeguardsMatrix: [], notChecked: [], findings: [] },
        {
          verdict: 'BLOCKED',
          evidenceDigestSha256: 'a'.repeat(64),
          safeguardsMatrix: [{ citation: '164.312(b)', status: 'BLOCKED' }],
          notChecked: [{ path: 'skip.json', reason: 'symlink-refused' }],
          findings: [
            { ruleId: 'hipaa-164-312-e-ephi-cleartext-transmission', citation: '164.312(e)(1)', severity: 'ADVISORY', cwe: 'CWE-319', file: 'cfg\\ephi.json', line: 0, setting: 'fhirUrl', message: 'Cleartext FHIR URL' },
            { ruleId: 'hipaa-164-312-b-phi-audit-controls-off', citation: '164.312(b)', severity: 'BLOCKED', cwe: 'CWE-778', file: 'cfg/audit.yaml', line: 12, message: 'Audit disabled' },
            { ruleId: 'hipaa-164-312-e-ephi-cleartext-transmission', citation: '164.312(e)(1)', severity: 'BLOCKED', cwe: 'CWE-319', file: 'cfg/tls.yaml', line: 5, setting: 'tlsVerify', message: 'TLS verify off' },
          ],
        },
      ],
      'src/core/iso27001-annex-a-audit.js': [
        { verdict: 'PASSED', evidenceDigestSha256: '0'.repeat(64), annexAControls: [], notChecked: [], findings: [] },
        {
          verdict: 'BLOCKED',
          evidenceDigestSha256: 'b'.repeat(64),
          annexAControls: [{ controlId: 'A.8.2', status: 'BLOCKED' }],
          notChecked: [],
          findings: [
            { ruleId: 'iso27001-a8-32-missing-change-governance', controlId: 'A.8.32', severity: 'ADVISORY', cwe: 'CWE-284', file: '.github\\deploy.yml', line: 0, message: 'Auto-deploy lacks gate' },
            { ruleId: 'iso27001-a8-2-unrestricted-admin-rbac', controlId: 'A.8.2', severity: 'BLOCKED', cwe: 'CWE-269', file: 'k8s/rbac.yaml', line: 14, message: 'Wildcard RBAC' },
          ],
        },
      ],
      'src/core/nist-ssdf-audit.js': [
        { framework: 'NIST SP 800-218 (SSDF v1.1)', verdict: 'PASSED', evidenceDigestSha256: '0'.repeat(64), notChecked: [], findings: [] },
        {
          framework: 'NIST SP 800-218 (SSDF v1.1)',
          verdict: 'BLOCKED',
          evidenceDigestSha256: 'c'.repeat(64),
          notChecked: [{ path: 'bad.sh', reason: 'symlink-refused' }],
          findings: [
            { ruleId: 'ssdf-rv-1-vuln-triage-disabled', practice: 'RV.1', severity: 'ADVISORY', cwe: 'CWE-1104', file: 'ci\\sec.yaml', line: 0, message: 'Triage disabled' },
            { ruleId: 'ssdf-po-1-security-gates-disabled', practice: 'PO.1', severity: 'BLOCKED', cwe: 'CWE-693', file: 'ci/pipeline.yaml', line: 8, message: 'Gate waived' },
          ],
        },
      ],
      'src/core/pci-dss-v4-audit.js': [
        { verdict: 'PASSED', evidenceDigestSha256: '0'.repeat(64), pciRequirements: [], notChecked: [], findings: [] },
        {
          verdict: 'BLOCKED',
          evidenceDigestSha256: 'd'.repeat(64),
          pciRequirements: [{ requirement: 'Req.3', status: 'BLOCKED' }],
          notChecked: [],
          findings: [
            { ruleId: 'pci-req-8-cde-mfa-disabled', requirement: 'Req.8', severity: 'ADVISORY', cwe: 'CWE-308', file: 'cde\\auth.json', line: 0, key: 'cdeMfaRequired', message: 'MFA disabled' },
            { ruleId: 'pci-req-3-sad-stored-post-auth', requirement: 'Req.3', severity: 'BLOCKED', cwe: 'CWE-312', file: 'cde/pay.json', line: 7, message: 'CVV persisted' },
          ],
        },
      ],
      'src/core/soc2-audit.js': [
        { platform: 'demo', verdict: 'EVIDENCED', counts: { total: 1, evidenced: 1, exception: 0, notEvidenced: 0, notChecked: 0 }, evidenceDigestSha256: '0'.repeat(64), reportDigestSha256: '1'.repeat(64), seriesSummary: [], exceptions: [] },
        {
          platform: 'demo',
          verdict: 'EXCEPTION',
          counts: { total: 2, evidenced: 0, exception: 2, notEvidenced: 0, notChecked: 0 },
          evidenceDigestSha256: 'e'.repeat(64),
          reportDigestSha256: 'f'.repeat(64),
          seriesSummary: [{ series: 'CC6', total: 2, evidenced: 0, exception: 2, notEvidenced: 0 }],
          exceptions: [
            { ruleId: 'soc2:cc8-skip-review', criteria: ['CC8.1'], file: 'ci\\release.yml', line: 0, message: 'Review skipped' },
            { ruleId: 'soc2:cc6-root-mfa', criteria: ['CC6.1', 'CC6.2'], file: 'infra/iam.tf', line: 22, message: 'Root MFA missing' },
          ],
        },
      ],
      'src/core/boot-kernel-integrity-auditor.js': [
        { status: 'PASSED', summary: { filesAudited: 1, blocking: 0, advisory: 0 }, digestSha256: '0'.repeat(64), findings: [], dsse: null },
        {
          status: 'BLOCKED',
          summary: { filesAudited: 2, blocking: 1, advisory: 1 },
          digestSha256: '1'.repeat(64),
          dsse: { payloadType: 'application/vnd.in-toto+json', payload: 'e30=', signatures: [] },
          findings: [
            { rule: 'security:selinux-permissive-or-disabled', severity: 'BLOCKING', file: 'etc/selinux/config', line: 7, message: 'SELinux permissive' },
            { rule: 'security:kernel-module-signing-disabled', severity: 'ADVISORY', file: 'etc/modprobe.d/legacy.conf', line: 3, message: 'Legacy module enabled' },
            { rule: 'security:grub-security-disabled', severity: 'BLOCKING', file: 'etc/default/grub', line: 2, message: 'mitigations=off' },
          ],
        },
      ],
      'src/core/firewall-perimeter-auditor.js': [
        { status: 'PASSED', summary: { filesAudited: 1, blocking: 0, advisory: 0 }, findings: [] },
        {
          status: 'BLOCKED',
          summary: { filesAudited: 2, blocking: 1, advisory: 1 },
          findings: [
            { rule: 'security:firewall-unrestricted-egress', severity: 'ADVISORY', file: 'infra\\egress.tf', line: 0, message: 'Unrestricted egress' },
            { rule: 'security:firewall-world-open-admin-port', severity: 'BLOCKING', file: 'infra/sg.tf', line: 19, message: 'SSH open to world' },
          ],
        },
      ],
      'src/core/grpc-proto-auditor.js': [
        { status: 'PASSED', summary: { filesAudited: 1, blocking: 0, advisory: 0 }, findings: [] },
        {
          status: 'BLOCKED',
          summary: { filesAudited: 2, blocking: 1, advisory: 1 },
          findings: [
            { rule: 'data-integrity:grpc-unbounded-message-size', severity: 'warning', file: 'proto/stream.proto', line: 11, message: 'Unbounded stream' },
            { rule: 'auth-bypass:grpc-unauthenticated-admin-rpc', severity: 'error', file: 'proto/admin.proto', line: 6, message: 'Unauthenticated admin RPC' },
          ],
        },
      ],
    };

    for (const [rel, fnName, expectedName, hasVersion, hasInfoUri] of WAVE2_MODULES) {
      const mod = require(path.join(ROOT, rel));
      const [emptyRep, fullRep] = sampleReports[rel].map((r) => deepFreeze(structuredClone(r)));
      const emptySnapshot = JSON.stringify(emptyRep);
      const fullSnapshot = JSON.stringify(fullRep);

      const emptySarif = mod[fnName](emptyRep);
      const fullSarif = mod[fnName](fullRep);

      assert.equal(JSON.stringify(emptyRep), emptySnapshot, `${rel} must not mutate frozen empty report`);
      assert.equal(JSON.stringify(fullRep), fullSnapshot, `${rel} must not mutate frozen populated report`);

      for (const doc of [emptySarif, fullSarif]) {
        assert.deepEqual(Object.keys(doc), ['$schema', 'version', 'runs'], `${rel} top-level key order`);
        assert.equal(doc.$schema, SARIF_SCHEMA, `${rel} $schema`);
        assert.equal(doc.version, SARIF_VERSION, `${rel} version`);
        assert.equal(doc.runs.length, 1, `${rel} single run`);
        const driver = doc.runs[0].tool.driver;
        assert.equal(driver.name, expectedName, `${rel} driver.name`);
        assert.equal('version' in driver, hasVersion, `${rel} driver.version presence`);
        if (hasVersion) assert.equal(driver.version, PKG_VERSION, `${rel} driver.version`);
        assert.equal('informationUri' in driver, hasInfoUri, `${rel} driver.informationUri presence`);
        if (hasInfoUri) assert.equal(driver.informationUri, DEFAULT_INFO_URI, `${rel} driver.informationUri`);
        assert.deepEqual(validateSarif210(doc), { ok: true, errors: [] }, `${rel} SARIF 2.1.0 valid`);
      }

      assert.equal(emptySarif.runs[0].results.length, 0, `${rel} empty results`);
      assert.equal(fullSarif.runs[0].results.length > 0, true, `${rel} populated results`);
    }

    // Rule ordering & severity/level mapping specifics across dynamic, codepoint, locale, and static-insertion modes
    const hipaa = require(path.join(ROOT, 'src/core/hipaa-safeguards-audit.js'));
    const hipaaDoc = hipaa.toSarif(deepFreeze(structuredClone(sampleReports['src/core/hipaa-safeguards-audit.js'][1])));
    assert.deepEqual(hipaaDoc.runs[0].tool.driver.rules.map((r) => r.id), [
      'hipaa-164-312-b-phi-audit-controls-off',
      'hipaa-164-312-e-ephi-cleartext-transmission',
    ]);
    assert.equal(hipaaDoc.runs[0].tool.driver.rules[1].defaultConfiguration.level, 'warning', 'HIPAA preserves first-seen rule defaultConfiguration.level');
    assert.deepEqual(hipaaDoc.runs[0].results.map((r) => r.level), ['warning', 'error', 'error']);
    assert.equal(hipaaDoc.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, 'cfg/ephi.json');
    assert.equal(hipaaDoc.runs[0].results[0].locations[0].physicalLocation.region.startLine, 1);

    const boot = require(path.join(ROOT, 'src/core/boot-kernel-integrity-auditor.js'));
    const bootDoc = boot.formatSarif(deepFreeze(structuredClone(sampleReports['src/core/boot-kernel-integrity-auditor.js'][1])));
    assert.deepEqual(bootDoc.runs[0].tool.driver.rules, [
      { id: 'security:grub-security-disabled' },
      { id: 'security:kernel-module-signing-disabled' },
      { id: 'security:selinux-permissive-or-disabled' },
    ]);
    assert.equal('dsse' in bootDoc.runs[0].properties, true, 'boot auditor preserves optional dsse run property');

    const fw = require(path.join(ROOT, 'src/core/firewall-perimeter-auditor.js'));
    const fwEmpty = fw.formatSarif(deepFreeze(structuredClone(sampleReports['src/core/firewall-perimeter-auditor.js'][0])));
    assert.deepEqual(fwEmpty.runs[0].tool.driver.rules.map((r) => r.id), [
      'security:firewall-missing-default-drop',
      'security:firewall-unrestricted-egress',
      'security:firewall-world-open-admin-port',
      'security:firewall-world-open-all-ports',
    ]);

    const grpc = require(path.join(ROOT, 'src/core/grpc-proto-auditor.js'));
    const grpcEmpty = grpc.formatSarif(deepFreeze(structuredClone(sampleReports['src/core/grpc-proto-auditor.js'][0])));
    assert.deepEqual(grpcEmpty.runs[0].tool.driver.rules.map((r) => r.id), [
      'auth-bypass:grpc-unauthenticated-admin-rpc',
      'security:grpc-sensitive-field-unredacted',
      'tls-security:grpc-plaintext-or-reflection',
      'data-integrity:grpc-unbounded-message-size',
    ]);
    assert.equal('properties' in grpcEmpty.runs[0], false, 'gRPC auditor omits run.properties');
  });
});
