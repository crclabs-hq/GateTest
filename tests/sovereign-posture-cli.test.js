'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { makeTempDir, removeTempDir, tempDirEnv } = require('./helpers/tmp-dir');
const { FORBIDDEN } = require('./helpers/vendor-names');
const { generateAttestationKeypair } = require('../src/core/merge-attestation');
const { POSTURE_CLI_COMMANDS, runPostureCliCommand } = require('../src/core/sovereign-posture-cli');
const { runComplianceSubcommand, listComplianceSubcommands } = require('../src/core/sovereign-compliance-cli');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-sovereign.js');

const writeFile = (dir, rel, text) => {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text, 'utf8');
  return full;
};
const writeJson = (dir, rel, obj) => writeFile(dir, rel, `${JSON.stringify(obj, null, 2)}\n`);

function runBin(args, dir) {
  const env = { ...process.env, GATETEST_NO_TELEMETRY: '1', GATETEST_ENFORCE_STANDING: '1', ...(dir ? tempDirEnv(dir) : {}) };
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) delete env[k];
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env, timeout: 20000 });
}

const STRONG_HEADERS = {
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'content-security-policy': "default-src 'self'; script-src 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=(), microphone=()',
  'set-cookie': ['__Host-session=abc123; Path=/; Secure; HttpOnly; SameSite=Strict'],
};

const STRONG_WP_CONFIG = [
  '<?php', "define('WP_DEBUG_DISPLAY', false);", "define('DISALLOW_FILE_EDIT', true);",
  "define('FORCE_SSL_ADMIN', true);", "$table_prefix = 'custom_9f2a_';",
  "define('AUTH_KEY', 'k9#Lp2$vQ7!mX4@rT8^nW1&zB5*cD3%eF6');",
].join('\n');

const WEAK_WP_CONFIG = "<?php\ndefine('WP_DEBUG_DISPLAY', true);\ndefine('AUTH_KEY', 'put your unique phrase here');\n";

const makeSarif = (results) => ({
  $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
  version: '2.1.0',
  runs: [{ tool: { driver: { name: 'ExternalScanner', version: '1.0.0', rules: [] } }, results }],
});

describe('sovereign-posture-cli — Wave 25 unified offline subcommands', () => {
  it('exposes all 4 posture subcommands via listComplianceSubcommands, --help, and bin/gatetest-sovereign.js', () => {
    assert.deepEqual([...POSTURE_CLI_COMMANDS], ['web-posture', 'staging-verify', 'roe', 'correlate']);
    const listedNames = listComplianceSubcommands().map((c) => c.name);
    for (const cmd of POSTURE_CLI_COMMANDS) {
      assert.ok(listedNames.includes(cmd), `missing "${cmd}" in listComplianceSubcommands()`);
      const h1 = runComplianceSubcommand([cmd, '--help']);
      assert.equal(h1.exitCode, 0);
      assert.ok(h1.stdout.includes(cmd));
      assert.equal(FORBIDDEN.test(h1.stdout), false);
      const h2 = runBin([cmd, '--help']);
      assert.equal(h2.status, 0, h2.stderr);
      assert.ok(h2.stdout.includes(cmd));
      assert.equal(FORBIDDEN.test(h2.stdout), false);
    }
    const topHelp = runBin(['--help']);
    assert.equal(topHelp.status, 0, topHelp.stderr);
    for (const cmd of POSTURE_CLI_COMMANDS) assert.ok(topHelp.stdout.includes(cmd));
    assert.equal(FORBIDDEN.test(topHelp.stdout), false);
  });

  it('fail-closed exit 2 (NOT CHECKED) on missing inputs, unknown flags, path traversal, and symlinks', () => {
    const dir = makeTempDir('gt-w27b-fail-');
    try {
      for (const argv of [['web-posture'], ['staging-verify'], ['roe'], ['correlate'], ['web-posture', '--bogus', '1']]) {
        const res = runComplianceSubcommand([...argv, '--json']);
        assert.equal(res.exitCode, 2);
        assert.equal(res.verdict, 'NOT CHECKED');
        assert.equal(JSON.parse(res.stdout).verdict, 'NOT CHECKED');
      }
      assert.equal(runPostureCliCommand('unknown-cmd', []).exitCode, 2);
      assert.equal(runComplianceSubcommand(['web-posture', '--headers', 'h.json']).exitCode, 2);
      assert.equal(runBin(['roe', '--json'], dir).status, 2);

      const realFile = writeJson(dir, 'snap.json', { mode: 'offline-snapshot', headers: STRONG_HEADERS });
      const linkFile = path.join(dir, 'link.json');
      fs.symlinkSync(realFile, linkFile);
      const symRes = runComplianceSubcommand(['web-posture', '--snapshot', linkFile, '--json']);
      assert.equal(symRes.exitCode, 2);
      assert.match(symRes.stderr, /symlink/i);

      const travRes = runComplianceSubcommand(['web-posture', '--snapshot', '../escape.json', '--json'], { baseDir: dir });
      assert.equal(travRes.exitCode, 2);
      assert.match(travRes.stderr, /Path traversal/i);
    } finally { removeTempDir(dir); }
  });

  it('1. web-posture: offline snapshot & headers+url positive/negative controls via router and CLI bin', () => {
    const dir = makeTempDir('gt-w27b-web-');
    try {
      const cleanSnap = writeJson(dir, 'clean-snap.json', {
        target: 'https://app.example.invalid', mode: 'offline-snapshot', headers: STRONG_HEADERS,
        tls: { protocol: 'TLSv1.3', certValid: true, daysRemaining: 90, httpRedirectsToHttps: true },
        probeResponses: [{ path: '/.env', status: 404, contentType: 'text/plain', bodySnippet: 'not found' }],
      });
      const weakHeaders = writeJson(dir, 'weak-headers.json', { 'x-powered-by': 'PHP/8.1' });
      const unverifiedLive = writeJson(dir, 'unverified.json', {
        target: 'https://unverified.example.invalid', mode: 'live', ownershipVerified: false, headers: STRONG_HEADERS,
      });
      const outPath = path.join(dir, 'posture-out.json');
      const mdPath = path.join(dir, 'posture-out.md');

      const passRes = runComplianceSubcommand(['web-posture', '--snapshot', cleanSnap, '--out', outPath, '--md-out', mdPath, '--json']);
      assert.equal(passRes.exitCode, 0, passRes.stderr);
      assert.equal(passRes.verdict, 'PASSED');
      assert.equal(JSON.parse(fs.readFileSync(outPath, 'utf8')).verdict, 'PASSED');
      assert.ok(fs.readFileSync(mdPath, 'utf8').includes('# Web & API Security Posture Audit'));

      const binBlk = runBin(['web-posture', '--headers', weakHeaders, '--url', 'https://app.example.invalid', '--json'], dir);
      assert.equal(binBlk.status, 1, binBlk.stdout + binBlk.stderr);
      assert.equal(JSON.parse(binBlk.stdout).verdict, 'BLOCKED');

      const liveNc = runComplianceSubcommand(['web-posture', '--snapshot', unverifiedLive, '--json']);
      assert.equal(liveNc.exitCode, 2);
      assert.equal(liveNc.verdict, 'NOT CHECKED');
    } finally { removeTempDir(dir); }
  });

  it('2. staging-verify: write-baseline, verify clean vs drifted, and wp-config.php hardening controls', () => {
    const dir = makeTempDir('gt-w27b-staging-');
    try {
      const appDir = path.join(dir, 'app');
      writeFile(appDir, 'index.php', '<?php echo "hello";\n');
      writeFile(appDir, 'wp-config.php', STRONG_WP_CONFIG);
      const baseFile = path.join(dir, 'baseline.json');
      const outFile = path.join(dir, 'verify-out.json');

      const writeRes = runComplianceSubcommand(['staging-verify', '--dir', appDir, '--write-baseline', baseFile, '--json']);
      assert.equal(writeRes.exitCode, 0, writeRes.stderr);
      assert.equal(writeRes.verdict, 'PASSED');
      assert.ok(fs.existsSync(baseFile));

      const binOk = runBin(['staging-verify', '--dir', appDir, '--baseline', baseFile, '--out', outFile, '--json'], dir);
      assert.equal(binOk.status, 0, binOk.stdout + binOk.stderr);
      assert.equal(JSON.parse(fs.readFileSync(outFile, 'utf8')).verdict, 'PASSED');

      writeFile(appDir, 'index.php', '<?php echo "tampered";\n');
      const driftRes = runComplianceSubcommand(['staging-verify', '--dir', appDir, '--baseline', baseFile, '--json']);
      assert.equal(driftRes.exitCode, 1);
      assert.equal(driftRes.verdict, 'BLOCKED');

      const weakWpDir = path.join(dir, 'weak-wp');
      writeFile(weakWpDir, 'wp-config.php', WEAK_WP_CONFIG);
      const weakWpBin = runBin(['staging-verify', '--dir', weakWpDir, '--json'], dir);
      assert.equal(weakWpBin.status, 1, weakWpBin.stdout + weakWpBin.stderr);
      assert.equal(JSON.parse(weakWpBin.stdout).verdict, 'BLOCKED');
    } finally { removeTempDir(dir); }
  });

  it('3. roe: sign, verify valid/wrong-key, and 6-framework readiness dossier via router and CLI bin', () => {
    const dir = makeTempDir('gt-w27b-roe-');
    try {
      const kp = generateAttestationKeypair();
      const otherKp = generateAttestationKeypair();
      const privPath = writeFile(dir, 'priv.pem', kp.privateKeyPem);
      const pubPath = writeFile(dir, 'pub.pem', kp.publicKeyPem);
      const wrongPub = writeFile(dir, 'wrong.pem', otherKp.publicKeyPem);
      const scopePath = writeJson(dir, 'scope.json', {
        engagementId: 'ENG-2026-042', clientLegalName: 'Acme Sovereign Corp',
        authorizingOfficer: { name: 'Jordan Lee', title: 'CISO' }, counselSignoffRef: 'LEGAL-2026-88',
        authorizedTargets: { domains: ['app.example.invalid'], repos: ['acme/core'], stagingLoopbackOnly: true },
        allowedModes: ['static-ast', 'passive-posture'],
        validFrom: '2026-01-01T00:00:00Z', validUntil: '2026-12-31T23:59:59Z',
      });
      const signedPath = path.join(dir, 'roe-signed.json');

      const signRes = runComplianceSubcommand(['roe', '--manifest', scopePath, '--sign', '--key', privPath, '--out', signedPath, '--json']);
      assert.equal(signRes.exitCode, 0, signRes.stderr);

      const verOk = runBin(['roe', '--manifest', signedPath, '--verify', '--pubkey', pubPath, '--now', '2026-06-01T00:00:00Z', '--json'], dir);
      assert.equal(verOk.status, 0, verOk.stdout + verOk.stderr);
      assert.equal(JSON.parse(verOk.stdout).verdict, 'VERIFIED');

      const verBad = runComplianceSubcommand(['roe', '--manifest', signedPath, '--verify', '--pubkey', wrongPub, '--now', '2026-06-01T00:00:00Z', '--json']);
      assert.equal(verBad.exitCode, 1);
      assert.equal(verBad.verdict, 'BLOCKED');

      const readyOkPath = writeJson(dir, 'ready-ok.json', {
        staticAudit: 'PASSED', webPosture: 'PASSED', stagingIntegrity: 'PASSED',
        sbomVex: 'PASSED', attestationsVerified: 'PASSED', roeVerified: 'PASSED',
      });
      const readyOut = path.join(dir, 'readiness.json');
      const readyRes = runBin(['roe', '--readiness', readyOkPath, '--out', readyOut, '--json'], dir);
      assert.equal(readyRes.status, 0, readyRes.stdout + readyRes.stderr);
      assert.equal(JSON.parse(fs.readFileSync(readyOut, 'utf8')).frameworks.length, 6);

      const partialRes = runComplianceSubcommand(['roe', '--readiness', writeJson(dir, 'ready-partial.json', { staticAudit: 'PASSED' }), '--json']);
      assert.equal(partialRes.exitCode, 2);
      assert.equal(partialRes.verdict, 'NOT CHECKED');
    } finally { removeTempDir(dir); }
  });

  it('4. correlate: SARIF + authorized findings positive/blocked/invalid controls via router and CLI bin', () => {
    const dir = makeTempDir('gt-w27b-corr-');
    try {
      const cleanSarif = writeJson(dir, 'clean.sarif', makeSarif([]));
      const vulnSarif = writeJson(dir, 'vuln.sarif', makeSarif([{
        ruleId: 'ext/sqli', level: 'error', message: { text: 'SQL injection CWE-89' },
        locations: [{ physicalLocation: { artifactLocation: { uri: 'src/db.js' }, region: { startLine: 14 } } }],
      }]));
      const badSarif = writeJson(dir, 'bad.sarif', { version: '1.0.0', runs: [] });
      const manualFindings = writeJson(dir, 'manual.json', [{
        id: 'PT-001', title: 'Confirmed SQLi in query builder CWE-89', severity: 'high',
        target: 'src/db.js:14', status: 'open', cwe: 'CWE-89',
      }]);
      const outFile = path.join(dir, 'correlated.json');

      const cleanRes = runComplianceSubcommand(['correlate', '--sarif', cleanSarif, '--json']);
      assert.equal(cleanRes.exitCode, 0, cleanRes.stderr);
      assert.equal(cleanRes.verdict, 'PASSED');

      const blkBin = runBin(['correlate', '--sarif', vulnSarif, '--findings', manualFindings, '--out', outFile, '--json'], dir);
      assert.equal(blkBin.status, 1, blkBin.stdout + blkBin.stderr);
      const written = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      assert.equal(written.verdict, 'BLOCKED');
      assert.equal(written.summary.corroboratedCount, 1);

      const badRes = runComplianceSubcommand(['correlate', '--sarif', badSarif, '--json']);
      assert.equal(badRes.exitCode, 2);
      assert.equal(badRes.verdict, 'NOT CHECKED');
    } finally { removeTempDir(dir); }
  });
});
