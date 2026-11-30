'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { generateAttestationKeypair } = require('../src/core/merge-attestation');
const {
  CORRELATED_PREDICATE_TYPE,
  ingestSarifFindings,
  ingestManualFindings,
  correlateComplianceFindings,
  signCorrelatedDossier,
  verifyCorrelatedDossier,
  renderCorrelatedMarkdown,
} = require('../src/core/compliance-correlator');

const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';

function makeValidSarif(results, toolName = 'ExternalDAST') {
  const rules = [
    { id: 'dast-sqli-001', defaultConfiguration: { level: 'error' }, properties: { cwe: 'CWE-89', 'security-severity': '9.1' } },
    { id: 'dast-hsts-002', defaultConfiguration: { level: 'warning' }, properties: { cwe: 'CWE-319', 'security-severity': '5.3' } },
  ];
  return {
    $schema: SARIF_SCHEMA,
    version: '2.1.0',
    runs: [{ tool: { driver: { name: toolName, rules } }, results }],
  };
}

describe('compliance-correlator: positive control (multi-source correlation, corroboration, DSSE)', () => {
  it('merges GateTest AST, Posture, SARIF 2.1.0, and manual findings with corroboration & deterministic order', () => {
    const sarif = makeValidSarif([
      {
        ruleId: 'dast-sqli-001',
        level: 'error',
        message: { text: 'SQL injection confirmed via authorized DAST probe' },
        locations: [{ physicalLocation: { artifactLocation: { uri: 'src/api/users.js' }, region: { startLine: 42 } } }],
      },
      {
        ruleId: 'dast-hsts-002',
        level: 'warning',
        message: { text: 'Missing Strict-Transport-Security response header' },
        locations: [{ physicalLocation: { artifactLocation: { uri: 'src/http/server.js' }, region: { startLine: 15 } } }],
      },
    ]);

    const gatetestFindings = [
      {
        ruleId: 'gt/sql-injection',
        module: 'sql-injection-ast',
        file: './src/api/users.js',
        line: 42,
        severity: 'high',
        standing: 'BLOCKED',
        cwe: 'CWE-89',
        message: 'Unsanitized query parameter reaches SQL execute sink',
      },
      {
        ruleId: 'gt/weak-hash',
        module: 'crypto-ast',
        file: 'src/auth/token.js',
        line: 19,
        severity: 'medium',
        standing: 'ADVISORY',
        cwe: 'CWE-328',
        message: 'MD5 used for token digest',
      },
    ];

    const postureFindings = [
      {
        ruleId: 'posture/hsts-missing',
        tool: 'web-posture-auditor',
        file: 'src/http/server.js',
        line: 15,
        severity: 'medium',
        standing: 'ADVISORY',
        cwe: 'CWE-319',
        message: 'HSTS header absent on TLS endpoint',
      },
    ];

    const manualFindings = {
      assessorInfo: { assessor: 'J. Rivera', organization: 'Independent Assurance LLP', engagementId: 'ENG-2026-09' },
      items: [
        {
          id: 'PT-001',
          title: 'Authenticated SQL Injection on /api/users',
          severity: 'critical',
          target: 'src/api/users.js:42',
          cwe: 'CWE-89',
          status: 'open',
          remediation: 'Use parameterized prepared statements',
          evidenceRef: 'evidence/pt-001-trace.txt',
        },
        {
          id: 'PT-002',
          title: 'Legacy cookie flag remediated in staging',
          severity: 'high',
          target: 'src/http/cookies.js',
          cwe: 'CWE-614',
          status: 'remediated',
          remediation: 'Verified Secure and HttpOnly flags enabled',
          evidenceRef: 'evidence/pt-002-retest.txt',
        },
      ],
    };

    const dossier = correlateComplianceFindings(
      {
        gatetestFindings,
        postureFindings,
        externalSarifDocs: [{ doc: sarif, sourceLabel: 'dast-staging' }],
        manualFindings,
      },
      { subject: 'acme/payments-api', generatedAt: '2026-11-27T22:00:00.000Z' }
    );

    assert.equal(dossier.verdict, 'BLOCKED');
    assert.equal(dossier.summary.validSourceCount, 4);
    assert.equal(dossier.summary.rawFindingCount, 7);
    assert.equal(dossier.summary.findingCount, 4);
    assert.equal(dossier.summary.deduplicatedCount, 3);
    assert.equal(dossier.summary.blockingCount, 1);
    assert.equal(dossier.summary.advisoryCount, 3);
    assert.equal(dossier.summary.corroboratedCount, 2);
    assert.equal(dossier.summary.notCheckedCount, 0);

    // First finding must be the critical corroborated SQLi (highest severity rank)
    const sqli = dossier.findings[0];
    assert.equal(sqli.severity, 'critical');
    assert.equal(sqli.standing, 'BLOCKED');
    assert.equal(sqli.cwe, 'CWE-89');
    assert.equal(sqli.file, 'src/api/users.js');
    assert.equal(sqli.line, 42);
    assert.equal(sqli.corroborated, true);
    assert.deepEqual(sqli.corroboratedBy, [
      'external-sarif:ExternalDAST',
      'gatetest:sql-injection-ast',
      'manual-pentest:Independent Assurance LLP',
    ]);
    assert.deepEqual(sqli.evidenceRefs, ['evidence/pt-001-trace.txt']);

    // HSTS finding corroborated across Posture + External SARIF
    const hsts = dossier.findings.find((f) => f.cwe === 'CWE-319');
    assert.ok(hsts);
    assert.equal(hsts.corroborated, true);
    assert.equal(hsts.corroboratedBy.length, 2);

    // Remediated manual finding must stay ADVISORY (non-blocking)
    const remediated = dossier.findings.find((f) => f.ruleId === 'PT-002');
    assert.ok(remediated);
    assert.equal(remediated.standing, 'ADVISORY');
    assert.equal(remediated.corroborated, false);

    // Determinism: reversed inputs produce byte-identical findingsDigest
    const reversed = correlateComplianceFindings(
      {
        gatetestFindings: [...gatetestFindings].reverse(),
        postureFindings,
        externalSarifDocs: [{ doc: makeValidSarif([...sarif.runs[0].results].reverse()), sourceLabel: 'dast-staging' }],
        manualFindings: { assessorInfo: manualFindings.assessorInfo, items: [...manualFindings.items].reverse() },
      },
      { subject: 'acme/payments-api', generatedAt: '2026-11-27T22:00:00.000Z' }
    );
    assert.equal(reversed.findingsDigest, dossier.findingsDigest);
    assert.deepEqual(reversed.findings, dossier.findings);

    // Markdown rendering is clean, complete, and vendor-neutral
    const md = renderCorrelatedMarkdown(dossier);
    assert.ok(md.includes('# Unified Compliance Verification Dossier'));
    assert.ok(md.includes('| Verdict | **BLOCKED** |'));
    assert.ok(md.includes('CWE-89'));
    assert.ok(md.includes('src/api/users.js:42'));
    assert.ok(md.includes('| YES |'));

    // DSSE Ed25519 sign & verify round-trip
    const keys = generateAttestationKeypair();
    const envelope = signCorrelatedDossier(dossier, keys.privateKeyPem);
    assert.equal(envelope.payloadType, 'application/vnd.in-toto+json');
    const verified = verifyCorrelatedDossier(envelope, keys.publicKeyPem, { requireVerdict: 'BLOCKED' });
    assert.equal(verified.ok, true);
    assert.equal(verified.status, 'VERIFIED');
    assert.equal(verified.predicateType, CORRELATED_PREDICATE_TYPE);
    assert.equal(verified.verdict, 'BLOCKED');
    assert.equal(verified.keyId, keys.keyId);
    assert.equal(verified.dossier.findingsDigest, dossier.findingsDigest);
  });

  it('deduplicates repeated findings from the same tool without falsely claiming corroboration', () => {
    const dupSarif = makeValidSarif([
      {
        ruleId: 'dast-hsts-002',
        level: 'warning',
        message: { text: 'Missing HSTS header' },
        locations: [{ physicalLocation: { artifactLocation: { uri: 'src/http/server.js' }, region: { startLine: 15 } } }],
      },
      {
        ruleId: 'dast-hsts-002',
        level: 'warning',
        message: { text: 'Missing HSTS header' },
        locations: [{ physicalLocation: { artifactLocation: { uri: 'src/http/server.js' }, region: { startLine: 15 } } }],
      },
    ]);
    const dossier = correlateComplianceFindings({ externalSarifDocs: [dupSarif] });
    assert.equal(dossier.verdict, 'ADVISORY');
    assert.equal(dossier.summary.findingCount, 1);
    assert.equal(dossier.summary.deduplicatedCount, 1);
    assert.equal(dossier.summary.corroboratedCount, 0);
    assert.equal(dossier.findings[0].corroborated, false);
  });
});

describe('compliance-correlator: negative control (clean inputs -> PASSED)', () => {
  it('returns PASSED when clean 0-finding SARIF and clean GateTest run are correlated', () => {
    const cleanSarif = makeValidSarif([], 'AuthorizedScanner');
    const dossier = correlateComplianceFindings(
      {
        gatetestFindings: [{ module: 'sql-injection-ast', checks: [{ name: 'sql-check', passed: true }] }],
        externalSarifDocs: [{ doc: cleanSarif, sourceLabel: 'clean-dast' }],
      },
      { subject: 'acme/clean-service', generatedAt: '2026-11-27T22:00:00.000Z' }
    );
    assert.equal(dossier.verdict, 'PASSED');
    assert.equal(dossier.summary.validSourceCount, 2);
    assert.equal(dossier.summary.findingCount, 0);
    assert.equal(dossier.summary.blockingCount, 0);
    assert.equal(dossier.summary.notCheckedCount, 0);

    const keys = generateAttestationKeypair();
    const env = signCorrelatedDossier(dossier, keys.privateKeyPem);
    const verified = verifyCorrelatedDossier(env, keys.publicKeyPem, { requireVerdict: 'PASSED' });
    assert.equal(verified.ok, true);
    assert.equal(verified.verdict, 'PASSED');
  });
});

describe('compliance-correlator: tamper control (1-byte signature & payload tampering rejected)', () => {
  it('fails closed on a 1-byte tampered Ed25519 signature, tampered payload, or wrong public key', () => {
    const cleanSarif = makeValidSarif([], 'AuthorizedScanner');
    const dossier = correlateComplianceFindings(
      { gatetestFindings: [], externalSarifDocs: [cleanSarif] },
      { subject: 'acme/tamper-check', generatedAt: '2026-11-27T22:00:00.000Z' }
    );
    const keys = generateAttestationKeypair();
    const otherKeys = generateAttestationKeypair();
    const envelope = signCorrelatedDossier(dossier, keys.privateKeyPem);

    // 1-byte tamper in Ed25519 signature
    const sigBuf = Buffer.from(envelope.signatures[0].sig, 'base64');
    sigBuf[0] ^= 0x01;
    const tamperedSigEnv = {
      ...envelope,
      signatures: [{ keyid: envelope.signatures[0].keyid, sig: sigBuf.toString('base64') }],
    };
    const sigRes = verifyCorrelatedDossier(tamperedSigEnv, keys.publicKeyPem);
    assert.equal(sigRes.ok, false);
    assert.equal(sigRes.status, 'INVALID');

    // 1-byte tamper in payload
    const payloadBuf = Buffer.from(envelope.payload, 'base64');
    payloadBuf[payloadBuf.length - 2] ^= 0x01;
    const tamperedPayloadEnv = { ...envelope, payload: payloadBuf.toString('base64') };
    const payloadRes = verifyCorrelatedDossier(tamperedPayloadEnv, keys.publicKeyPem);
    assert.equal(payloadRes.ok, false);
    assert.equal(payloadRes.status, 'INVALID');

    // Wrong trusted public key
    const wrongKeyRes = verifyCorrelatedDossier(envelope, otherKeys.publicKeyPem);
    assert.equal(wrongKeyRes.ok, false);
    assert.equal(wrongKeyRes.status, 'INVALID');

    // Missing trusted public key -> NOT CHECKED (honesty)
    const noKeyRes = verifyCorrelatedDossier(envelope, null);
    assert.equal(noKeyRes.ok, false);
    assert.equal(noKeyRes.status, 'NOT CHECKED');
  });
});

describe('compliance-correlator: honesty & fail-closed controls', () => {
  it('rejects invalid SARIF 2.1.0 documents fail-closed into notChecked', () => {
    const badSarif = { $schema: 'https://example.com/bad', version: '1.0.0', runs: [] };
    const single = ingestSarifFindings(badSarif, 'broken-dast');
    assert.equal(single.ok, false);
    assert.equal(single.verdict, 'NOT CHECKED');
    assert.deepEqual(single.findings, []);
    assert.ok(single.errors.length >= 2);

    const malformedJson = ingestSarifFindings('{not-valid-json', 'corrupt-json');
    assert.equal(malformedJson.ok, false);
    assert.equal(malformedJson.verdict, 'NOT CHECKED');

    // Correlating a clean GateTest run alongside an invalid SARIF must NOT claim PASSED
    const dossier = correlateComplianceFindings({
      gatetestFindings: [],
      externalSarifDocs: [{ doc: badSarif, sourceLabel: 'broken-dast' }],
    });
    assert.equal(dossier.verdict, 'NOT CHECKED');
    assert.equal(dossier.summary.notCheckedCount, 1);
    assert.equal(dossier.notChecked[0].source, 'broken-dast');

    const md = renderCorrelatedMarkdown(dossier);
    assert.ok(md.includes('broken-dast'));
  });

  it('rejects malformed manual pentest findings into notChecked without silently dropping them', () => {
    const res = ingestManualFindings([
      { id: '', title: 'Missing ID', severity: 'bogus', target: '../etc/passwd', status: 'unknown' },
      { id: 'PT-OK', title: 'Valid advisory finding', severity: 'low', target: 'src/app.js:10', status: 'open', cwe: 'CWE-200' },
    ]);
    assert.equal(res.ok, false);
    assert.equal(res.verdict, 'NOT CHECKED');
    assert.equal(res.findings.length, 1);
    assert.equal(res.notChecked.length, 1);
    assert.ok(res.notChecked[0].reason.includes('id must be a non-empty string'));
    assert.ok(res.notChecked[0].reason.includes('traversal'));
  });

  it('returns NOT CHECKED (never PASSED) when zero valid sources are provided', () => {
    const empty = correlateComplianceFindings({});
    assert.equal(empty.verdict, 'NOT CHECKED');
    assert.equal(empty.summary.validSourceCount, 0);

    const nullInput = correlateComplianceFindings(null);
    assert.equal(nullInput.verdict, 'NOT CHECKED');
    assert.equal(nullInput.summary.validSourceCount, 0);

    // Honesty guard refuses to sign a forged PASSED dossier with 0 valid sources
    const keys = generateAttestationKeypair();
    const forged = { ...empty, verdict: 'PASSED' };
    assert.throws(() => signCorrelatedDossier(forged, keys.privateKeyPem), /Honesty violation/);
  });
});
