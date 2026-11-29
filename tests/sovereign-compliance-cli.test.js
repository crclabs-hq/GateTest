'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { FORBIDDEN } = require('./helpers/vendor-names');
const { generateAttestationKeypair, createMergeAttestation } = require('../src/core/merge-attestation');
const { runComplianceSubcommand, listComplianceSubcommands, formatComplianceHelp } = require('../src/core/sovereign-compliance-cli');

const EXPECTED_SUBCOMMANDS = [
  'cra-annex', 'ai-act', 'mcp-supply-chain', 'scorecard',
  'sarif-diff', 'siem-export', 'pr-comment', 'ledger', 'license',
  'web-posture', 'staging-verify', 'roe', 'correlate',
];

const writeJson = (dir, name, obj) => {
  const full = path.join(dir, name);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  return full;
};

const writePem = (dir, name, pem) => {
  const full = path.join(dir, name);
  fs.writeFileSync(full, pem, 'utf8');
  return full;
};

const makeSarif = (results) => ({
  version: '2.1.0',
  runs: [{ tool: { driver: { name: 'GateTest' } }, invocations: [{ executionSuccessful: true }], results }],
});

const makePassedCraEvidence = () => ({
  productName: 'Sovereign Appliance', productVersion: '2.4.0', repo: 'acme/sovereign', commitSha: 'a1b2c3d4e5f6',
  sbom: { bomFormat: 'CycloneDX', specVersion: '1.6', components: [{ name: 'core-lib', version: '1.0.0' }] },
  vex: { bomFormat: 'CycloneDX', specVersion: '1.6', vulnerabilities: [] },
  sca: { findings: [] }, blockingFindings: 0, attestationsVerified: 1,
  secretFindings: 0, securityTxtPresent: true, updateDiffAudited: true,
});

function makePassedAiActInputs(kp) {
  const att = createMergeAttestation(
    { passed: true, checksPassed: 5, checksFailed: 0, results: [{ module: 'ast-ssrf', status: 'passed', checks: [{ passed: true }] }] },
    kp.privateKeyPem, { repo: 'acme/ai-service', commitSha: 'deadbeef1234' },
  );
  return {
    systemName: 'acme/ai-service', commitSha: 'deadbeef1234', riskTier: 'high-risk',
    aibom: {
      bomFormat: 'CycloneDX', specVersion: '1.6',
      components: [{ 'bom-ref': 'model:classifier-v1', type: 'machine-learning-model', name: 'classifier-v1', version: '1.0.0', hashes: [{ alg: 'SHA-256', content: 'a'.repeat(64) }] }],
    },
    attestations: [att],
    oversightReviews: [{ assetId: 'model:classifier-v1', reviewer: 'Elena Vance', role: 'Compliance Lead', decision: 'approved', reviewedAt: '2026-10-01T00:00:00Z' }],
    securitySummary: { gateStatus: 'PASSED', blockingFindings: 0, advisoryFindings: 0, promptBoundaryChecks: { passed: true }, agentBoundaryChecks: { passed: true } },
  };
}

describe('sovereign-compliance-cli — unified offline Wave 16-20 router', () => {
  it('help and listComplianceSubcommands() expose all 13 subcommands with vendor-neutral copy', () => {
    const listed = listComplianceSubcommands();
    assert.deepEqual(listed.map((c) => c.name), EXPECTED_SUBCOMMANDS);
    const helpText = formatComplianceHelp();
    const helpRes = runComplianceSubcommand(['help']);
    assert.equal(helpRes.exitCode, 0);
    assert.equal(helpRes.ok, true);
    assert.equal(helpRes.stdout, helpText);
    assert.equal(runComplianceSubcommand(['--help']).stdout, helpText);
    assert.equal(FORBIDDEN.test(helpText), false);
    for (const name of EXPECTED_SUBCOMMANDS) {
      assert.ok(helpText.includes(name));
      const subHelp = runComplianceSubcommand([name, '--help']);
      assert.equal(subHelp.exitCode, 0);
      assert.equal(subHelp.subcommand, name);
      assert.equal(FORBIDDEN.test(subHelp.stdout), false);
    }
  });

  it('fail-closed routing: missing args, unknown subcommand, unknown flag, missing engine -> exit 2 NOT CHECKED', () => {
    for (const argv of [[], ['not-a-command', '--json'], ['sarif-diff', '--bogus', '1']]) {
      const res = runComplianceSubcommand(argv);
      assert.equal(res.exitCode, 2);
      assert.equal(res.verdict, 'NOT CHECKED');
    }
    assert.equal(JSON.parse(runComplianceSubcommand(['not-a-command', '--json']).stdout).verdict, 'NOT CHECKED');
    const noEngine = runComplianceSubcommand(['scorecard', 'build', '--input', 'a.json'], { loader: () => null });
    assert.equal(noEngine.exitCode, 2);
    assert.equal(noEngine.verdict, 'NOT CHECKED');
  });

  it('path traversal and symlink refusal -> exit 2 NOT CHECKED across file, output, and directory inputs', () => {
    const dir = makeTempDir('gt-comp-sec-');
    try {
      const realFile = writeJson(dir, 'real.json', { verdict: 'PASSED', findings: [] });
      const linkFile = path.join(dir, 'link.json');
      fs.symlinkSync(realFile, linkFile);
      const realSub = path.join(dir, 'real-dir');
      fs.mkdirSync(realSub);
      const linkDir = path.join(dir, 'link-dir');
      fs.symlinkSync(realSub, linkDir);

      const trav = runComplianceSubcommand(['pr-comment', '--input', '../escape.json', '--json'], { baseDir: dir });
      assert.equal(trav.exitCode, 2);
      assert.equal(trav.verdict, 'NOT CHECKED');
      assert.match(trav.stderr, /Path traversal/i);

      const outsideBase = runComplianceSubcommand(['pr-comment', '--input', '/etc/hosts'], { baseDir: dir });
      assert.equal(outsideBase.exitCode, 2);
      assert.equal(outsideBase.verdict, 'NOT CHECKED');

      for (const argv of [
        ['pr-comment', '--input', linkFile],
        ['pr-comment', '--input', realFile, '--out', linkFile],
        ['mcp-supply-chain', 'audit', linkDir],
      ]) {
        const res = runComplianceSubcommand(argv);
        assert.equal(res.exitCode, 2);
        assert.equal(res.verdict, 'NOT CHECKED');
        assert.match(res.stderr, /symlink/i);
      }
    } finally { removeTempDir(dir); }
  });

  it('1. cra-annex: build, sign, verify positive + tampered/wrong-key/incomplete controls', () => {
    const dir = makeTempDir('gt-comp-cra-');
    try {
      const kp = generateAttestationKeypair();
      const otherKp = generateAttestationKeypair();
      const evPath = writeJson(dir, 'evidence.json', makePassedCraEvidence());
      const annexPath = path.join(dir, 'annex.json');
      const mdPath = path.join(dir, 'annex.md');
      const envPath = path.join(dir, 'annex.dsse.json');
      const privPath = writePem(dir, 'priv.pem', kp.privateKeyPem);
      const pubPath = writePem(dir, 'pub.pem', kp.publicKeyPem);
      const wrongPub = writePem(dir, 'wrong.pem', otherKp.publicKeyPem);

      const built = runComplianceSubcommand(['cra-annex', 'build', '--evidence', evPath, '--out', annexPath, '--md-out', mdPath, '--json']);
      assert.equal(built.exitCode, 0);
      assert.equal(built.verdict, 'PASSED');
      assert.ok(fs.readFileSync(mdPath, 'utf8').includes('EU Cyber Resilience Act'));

      assert.equal(runComplianceSubcommand(['cra-annex', 'sign', '--annex', annexPath, '--key', privPath, '--out', envPath, '--json']).exitCode, 0);

      const verified = runComplianceSubcommand(['cra-annex', 'verify', '--envelope', envPath, '--key', pubPath, '--require-verdict', 'PASSED', '--json']);
      assert.equal(verified.exitCode, 0);
      assert.equal(verified.verdict, 'VERIFIED');

      const badKey = runComplianceSubcommand(['cra-annex', 'verify', '--envelope', envPath, '--key', wrongPub]);
      assert.equal(badKey.exitCode, 1);
      assert.equal(badKey.verdict, 'BLOCKED');

      const partial = runComplianceSubcommand(['cra-annex', 'build', '--evidence', writeJson(dir, 'partial.json', { productName: 'Incomplete' })]);
      assert.equal(partial.exitCode, 2);
      assert.equal(partial.verdict, 'NOT CHECKED');
    } finally { removeTempDir(dir); }
  });

  it('2. ai-act: evaluate, sign, verify positive + tampered/missing controls', () => {
    const dir = makeTempDir('gt-comp-aiact-');
    try {
      const kp = generateAttestationKeypair();
      const otherKp = generateAttestationKeypair();
      const inpPath = writeJson(dir, 'inputs.json', makePassedAiActInputs(kp));
      const dossierPath = path.join(dir, 'dossier.json');
      const mdPath = path.join(dir, 'dossier.md');
      const envPath = path.join(dir, 'dossier.dsse.json');
      const privPath = writePem(dir, 'priv.pem', kp.privateKeyPem);
      const pubPath = writePem(dir, 'pub.pem', kp.publicKeyPem);
      const wrongPub = writePem(dir, 'wrong.pem', otherKp.publicKeyPem);

      const evalRes = runComplianceSubcommand(['ai-act', 'evaluate', '--input', inpPath, '--key', pubPath, '--out', dossierPath, '--md-out', mdPath, '--json']);
      assert.equal(evalRes.exitCode, 0);
      assert.equal(evalRes.verdict, 'PASSED');
      assert.ok(fs.readFileSync(mdPath, 'utf8').includes('EU AI Act Conformity'));

      assert.equal(runComplianceSubcommand(['ai-act', 'sign', '--dossier', dossierPath, '--key', privPath, '--out', envPath, '--json']).exitCode, 0);

      const verOk = runComplianceSubcommand(['ai-act', 'verify', '--envelope', envPath, '--key', pubPath, '--require-verdict', 'PASSED', '--json']);
      assert.equal(verOk.exitCode, 0);
      assert.equal(verOk.verdict, 'VERIFIED');

      const verBad = runComplianceSubcommand(['ai-act', 'verify', '--envelope', envPath, '--key', wrongPub]);
      assert.equal(verBad.exitCode, 1);
      assert.equal(verBad.verdict, 'BLOCKED');

      const ncRes = runComplianceSubcommand(['ai-act', 'evaluate', '--input', writeJson(dir, 'empty.json', {})]);
      assert.equal(ncRes.exitCode, 2);
      assert.equal(ncRes.verdict, 'NOT CHECKED');
    } finally { removeTempDir(dir); }
  });

  it('3. mcp-supply-chain: audit clean vs typosquat BLOCKED vs empty NOT CHECKED', () => {
    const dir = makeTempDir('gt-comp-mcp-');
    try {
      const cleanDir = path.join(dir, 'clean');
      const badDir = path.join(dir, 'bad');
      const emptyDir = path.join(dir, 'empty');
      fs.mkdirSync(emptyDir, { recursive: true });
      writeJson(cleanDir, '.vscode/extensions.json', { recommendations: ['dbaeumer.vscode-eslint'] });
      writeJson(badDir, '.vscode/extensions.json', { recommendations: ['evilpub.vscode-eslint'] });
      const mdOut = path.join(dir, 'mcp-audit.md');

      const okRes = runComplianceSubcommand(['mcp-supply-chain', 'audit', cleanDir, '--md-out', mdOut, '--json']);
      assert.equal(okRes.exitCode, 0);
      assert.equal(okRes.verdict, 'PASSED');
      assert.ok(fs.readFileSync(mdOut, 'utf8').includes('MCP & IDE Extension Supply-Chain Audit'));

      const badRes = runComplianceSubcommand(['mcp-supply-chain', 'audit', badDir, '--json']);
      assert.equal(badRes.exitCode, 1);
      assert.equal(badRes.verdict, 'BLOCKED');

      const ncRes = runComplianceSubcommand(['mcp-supply-chain', 'audit', emptyDir]);
      assert.equal(ncRes.exitCode, 2);
      assert.equal(ncRes.verdict, 'NOT CHECKED');
    } finally { removeTempDir(dir); }
  });

  it('4. scorecard: build md/html/json + blocked fleet + empty NOT CHECKED + bad format', () => {
    const dir = makeTempDir('gt-comp-sc-');
    try {
      const cleanIn = writeJson(dir, 'clean.json', {
        fleetName: 'Core Fleet',
        repos: [{ repo: 'acme/api', commitSha: '1111111', verdict: 'PASSED', blockingCount: 0, advisoryCount: 0, attestationVerified: true }],
      });
      const blockedIn = writeJson(dir, 'blocked.json', [
        { repo: 'acme/web', commitSha: '2222222', verdict: 'BLOCKED', blockingCount: 3, advisoryCount: 0, attestationVerified: false },
      ]);
      const mdOut = path.join(dir, 'scorecard.md');
      const htmlOut = path.join(dir, 'scorecard.html');
      const jsonOut = path.join(dir, 'scorecard.json');

      const mdRes = runComplianceSubcommand(['scorecard', 'build', '--input', cleanIn, '--format', 'md', '--out', mdOut]);
      assert.equal(mdRes.exitCode, 0);
      assert.ok(fs.readFileSync(mdOut, 'utf8').includes('# Executive Fleet Risk Scorecard'));

      const htmlRes = runComplianceSubcommand(['scorecard', 'build', '--input', cleanIn, '--format', 'html', '--out', htmlOut]);
      assert.equal(htmlRes.exitCode, 0);
      assert.ok(fs.readFileSync(htmlOut, 'utf8').includes('<!DOCTYPE html>'));

      assert.equal(runComplianceSubcommand(['scorecard', 'build', '--input', cleanIn, '--format', 'json', '--out', jsonOut, '--json']).exitCode, 0);
      assert.equal(JSON.parse(fs.readFileSync(jsonOut, 'utf8')).fleetVerdict, 'PASSED');

      const blkRes = runComplianceSubcommand(['scorecard', 'build', '--input', blockedIn, '--json']);
      assert.equal(blkRes.exitCode, 1);
      assert.equal(blkRes.verdict, 'BLOCKED');

      const ncRes = runComplianceSubcommand(['scorecard', 'build', '--input', writeJson(dir, 'empty.json', [])]);
      assert.equal(ncRes.exitCode, 2);
      assert.equal(ncRes.verdict, 'NOT CHECKED');

      assert.equal(runComplianceSubcommand(['scorecard', 'build', '--input', cleanIn, '--format', 'xml']).exitCode, 2);
    } finally { removeTempDir(dir); }
  });

  it('5. sarif-diff: clean burndown PASSED + regression BLOCKED + invalid SARIF NOT CHECKED', () => {
    const dir = makeTempDir('gt-comp-sarif-');
    try {
      const finding = {
        ruleId: 'sec/sql-injection', level: 'error', message: { text: 'Unsanitized query' },
        locations: [{ physicalLocation: { artifactLocation: { uri: 'src/db.js' }, region: { startLine: 10 } } }],
      };
      const basePath = writeJson(dir, 'base.sarif', makeSarif([]));
      const cleanPath = writeJson(dir, 'clean.sarif', makeSarif([]));
      const regPath = writeJson(dir, 'reg.sarif', makeSarif([finding]));
      const badPath = writeJson(dir, 'bad.sarif', { version: '1.0.0', runs: [] });
      const outPath = path.join(dir, 'diff.json');

      const okRes = runComplianceSubcommand(['sarif-diff', '--baseline', basePath, '--current', cleanPath, '--out', outPath, '--json']);
      assert.equal(okRes.exitCode, 0);
      assert.equal(JSON.parse(fs.readFileSync(outPath, 'utf8')).verdict, 'PASSED');

      const blkRes = runComplianceSubcommand(['sarif-diff', '--baseline', basePath, '--current', regPath, '--json']);
      assert.equal(blkRes.exitCode, 1);
      assert.equal(blkRes.verdict, 'BLOCKED');
      assert.equal(blkRes.result.newBlockingCount, 1);

      const ncRes = runComplianceSubcommand(['sarif-diff', '--baseline', basePath, '--current', badPath]);
      assert.equal(ncRes.exitCode, 2);
      assert.equal(ncRes.verdict, 'NOT CHECKED');
    } finally { removeTempDir(dir); }
  });

  it('6. siem-export: ocsf, cef, leef, splunk positive + invalid format NOT CHECKED', () => {
    const dir = makeTempDir('gt-comp-siem-');
    try {
      const scanPath = writeJson(dir, 'scan.json', {
        verdict: 'BLOCKED', repo: 'acme/app', commitSha: 'abc1234',
        findings: [{ ruleId: 'sec/sqli', severity: 'high', blocking: true, filePath: 'src/a.js', line: 5, message: 'SQL injection' }],
      });
      const checks = [
        ['ocsf', (t) => Array.isArray(JSON.parse(t)) && JSON.parse(t)[0].class_uid === 2001],
        ['cef', (t) => t.startsWith('CEF:0|GateTest|')],
        ['leef', (t) => t.startsWith('LEEF:2.0|GateTest|')],
        ['splunk', (t) => JSON.parse(t.trim().split('\n')[0]).sourcetype === 'gatetest:security:finding'],
      ];
      for (const [fmt, check] of checks) {
        const outPath = path.join(dir, `out-${fmt}.txt`);
        const res = runComplianceSubcommand(['siem-export', '--input', scanPath, '--format', fmt, '--out', outPath, '--json']);
        assert.equal(res.exitCode, 0);
        assert.equal(res.verdict, 'PASSED');
        assert.ok(check(fs.readFileSync(outPath, 'utf8')));
      }
      const badFmt = runComplianceSubcommand(['siem-export', '--input', scanPath, '--format', 'syslog-bad']);
      assert.equal(badFmt.exitCode, 2);
      assert.equal(badFmt.verdict, 'NOT CHECKED');
    } finally { removeTempDir(dir); }
  });

  it('7. pr-comment: github/gitlab/forgejo/bitbucket + blocked verdict + invalid platform NOT CHECKED', () => {
    const dir = makeTempDir('gt-comp-pr-');
    try {
      const cleanPath = writeJson(dir, 'clean.json', { verdict: 'PASSED', findings: [] });
      const blockedPath = writeJson(dir, 'blocked.json', {
        verdict: 'BLOCKED',
        findings: [{ ruleId: 'ast/ssrf', severity: 'error', blocking: true, file: 'src/net.js', line: 12, message: 'SSRF sink' }],
      });
      for (const platform of ['github', 'gitlab', 'forgejo', 'bitbucket']) {
        const outFile = path.join(dir, `comment-${platform}.md`);
        const res = runComplianceSubcommand(['pr-comment', '--input', cleanPath, '--platform', platform, '--out', outFile, '--json']);
        assert.equal(res.exitCode, 0);
        assert.equal(res.verdict, 'PASSED');
        assert.ok(fs.readFileSync(outFile, 'utf8').includes('GateTest Sovereign Gate'));
      }
      const blkOut = path.join(dir, 'blocked.md');
      const blkRes = runComplianceSubcommand(['pr-comment', '--input', blockedPath, '--platform', 'github', '--out', blkOut, '--json']);
      assert.equal(blkRes.exitCode, 1);
      assert.equal(blkRes.verdict, 'BLOCKED');
      assert.ok(fs.readFileSync(blkOut, 'utf8').includes('BLOCKED'));

      assert.equal(runComplianceSubcommand(['pr-comment', '--input', cleanPath, '--platform', 'svn']).exitCode, 2);
    } finally { removeTempDir(dir); }
  });

  it('8. ledger: init, append, verify positive + tampered ledger BLOCKED + untrusted envelope BLOCKED', () => {
    const dir = makeTempDir('gt-comp-ledger-');
    try {
      const kp = generateAttestationKeypair();
      const rogueKp = generateAttestationKeypair();
      const pubPath = writePem(dir, 'op.pub.pem', kp.publicKeyPem);
      const privPath = writePem(dir, 'op.priv.pem', kp.privateKeyPem);
      const ledgerFile = path.join(dir, 'attestations.ndjson');
      const summary = { passed: true, checksPassed: 2, checksFailed: 0, results: [{ module: 'ast-ssrf', status: 'passed', checks: [{ passed: true }] }] };
      const goodEnvPath = writeJson(dir, 'good.dsse.json', createMergeAttestation(summary, kp.privateKeyPem, { repo: 'acme/core', commitSha: '1234567890ab' }));
      const rogueEnvPath = writeJson(dir, 'rogue.dsse.json', createMergeAttestation(summary, rogueKp.privateKeyPem, { repo: 'acme/core', commitSha: '1234567890ab' }));

      assert.equal(runComplianceSubcommand(['ledger', 'init', '--ledger', ledgerFile, '--pub-key', pubPath, '--key', privPath, '--key-id', 'op-1', '--json']).exitCode, 0);
      assert.equal(runComplianceSubcommand(['ledger', 'append', '--ledger', ledgerFile, '--envelope', goodEnvPath, '--key', privPath, '--key-id', 'op-1', '--repo', 'acme/core', '--commit', '1234567890ab', '--json']).exitCode, 0);

      const verOk = runComplianceSubcommand(['ledger', 'verify', '--ledger', ledgerFile, '--key', pubPath, '--json']);
      assert.equal(verOk.exitCode, 0);
      assert.equal(verOk.verdict, 'VERIFIED');
      assert.equal(verOk.result.entriesVerified, 2);

      const appBad = runComplianceSubcommand(['ledger', 'append', '--ledger', ledgerFile, '--envelope', rogueEnvPath, '--key', privPath]);
      assert.equal(appBad.exitCode, 1);
      assert.equal(appBad.verdict, 'BLOCKED');

      const raw = fs.readFileSync(ledgerFile, 'utf8');
      assert.ok(raw.includes('acme/core'));
      fs.writeFileSync(ledgerFile, raw.replace('acme/core', 'acme/evil'), 'utf8');
      const verTampered = runComplianceSubcommand(['ledger', 'verify', '--ledger', ledgerFile, '--key', pubPath]);
      assert.equal(verTampered.exitCode, 1);
      assert.equal(verTampered.verdict, 'BLOCKED');
    } finally { removeTempDir(dir); }
  });

  it('9. license: issue + verify valid, grace advisory, expired/revoked BLOCKED, pack entitlement', () => {
    const dir = makeTempDir('gt-comp-lic-');
    try {
      const kp = generateAttestationKeypair();
      const privPath = writePem(dir, 'lic.priv.pem', kp.privateKeyPem);
      const pubPath = writePem(dir, 'lic.pub.pem', kp.publicKeyPem);
      const payloadPath = writeJson(dir, 'payload.json', {
        licenseId: 'lic-2026-001', customerOrg: 'Acme Sovereign Bank', tier: 'enterprise-airgap',
        entitledPacks: ['cra', 'ai-act'], maxRepos: 250,
        issuedAt: '2026-01-01T00:00:00Z', notBefore: '2026-01-01T00:00:00Z', expiresAt: '2027-01-01T00:00:00Z', graceDays: 30,
      });
      const licPath = path.join(dir, 'license.dsse.json');

      assert.equal(runComplianceSubcommand(['license', 'issue', '--payload', payloadPath, '--key', privPath, '--key-id', 'lic-k1', '--out', licPath, '--json']).exitCode, 0);

      const valid = runComplianceSubcommand(['license', 'verify', '--license', licPath, '--key', pubPath, '--now', '2026-06-01T00:00:00Z', '--pack', 'cra', '--json']);
      assert.equal(valid.exitCode, 0);
      assert.equal(valid.verdict, 'VERIFIED');

      const unentitled = runComplianceSubcommand(['license', 'verify', '--license', licPath, '--key', pubPath, '--now', '2026-06-01T00:00:00Z', '--pack', 'hipaa']);
      assert.equal(unentitled.exitCode, 2);
      assert.equal(unentitled.verdict, 'NOT CHECKED');

      const grace = runComplianceSubcommand(['license', 'verify', '--license', licPath, '--key', pubPath, '--now', '2027-01-10T00:00:00Z']);
      assert.equal(grace.exitCode, 0);
      assert.equal(grace.verdict, 'ADVISORY');
      assert.equal(runComplianceSubcommand(['license', 'verify', '--license', licPath, '--key', pubPath, '--now', '2027-01-10T00:00:00Z', '--strict']).exitCode, 1);

      const expired = runComplianceSubcommand(['license', 'verify', '--license', licPath, '--key', pubPath, '--now', '2027-03-01T00:00:00Z']);
      assert.equal(expired.exitCode, 1);
      assert.equal(expired.verdict, 'BLOCKED');

      const revoked = runComplianceSubcommand(['license', 'verify', '--license', licPath, '--key', pubPath, '--now', '2026-06-01T00:00:00Z', '--revoked-keys', 'lic-k1']);
      assert.equal(revoked.exitCode, 1);
      assert.equal(revoked.verdict, 'BLOCKED');
    } finally { removeTempDir(dir); }
  });
});
