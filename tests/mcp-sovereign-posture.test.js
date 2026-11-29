'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { generateAttestationKeypair } = require('../src/core/merge-attestation');
const { buildIntegrityBaseline } = require('../src/core/staging-integrity-verifier');
const { signEngagementScope } = require('../src/core/compliance-engagement');
const { correlateComplianceFindings, signCorrelatedDossier } = require('../src/core/compliance-correlator');
const { POSTURE_MCP_TOOL_NAMES, POSTURE_MCP_TOOLS, dispatchPostureMcpTool } = require('../src/core/mcp-sovereign-posture');
const { SOVEREIGN_TOOL_NAMES, ALL_SOVEREIGN_TOOL_NAMES, dispatchSovereignTool } = require('../src/core/mcp-sovereign-tools');

function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mcp-posture-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function parseMcpOk(res) {
  assert.ok(res && Array.isArray(res.content) && res.content.length === 1 && res.content[0].type === 'text');
  assert.notEqual(res.isError, true, `Expected ok MCP result, got error: ${res.content[0].text}`);
  return JSON.parse(res.content[0].text);
}

function assertMcpError(res, pattern) {
  assert.ok(res && Array.isArray(res.content) && res.content.length === 1 && res.content[0].type === 'text');
  assert.equal(res.isError, true, `Expected isError=true, got: ${res.content[0].text}`);
  if (pattern) assert.match(res.content[0].text, pattern);
}

const STRONG_HEADERS = {
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'content-security-policy': "default-src 'self'; script-src 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin', 'permissions-policy': 'geolocation=(), camera=()',
  'set-cookie': '__Host-sid=opaque123; Path=/; Secure; HttpOnly; SameSite=Strict',
};
const HARDENED_WP = [
  '<?php', "define('WP_DEBUG', false);", "define('WP_DEBUG_DISPLAY', false);",
  "define('DISALLOW_FILE_EDIT', true);", "define('FORCE_SSL_ADMIN', true);",
  "define('AUTH_KEY', 'A9!xQ2#mP7$vL4@kR8^nZ1&wB6*tJ3+c');", "$table_prefix = 'gt_9a8b_';",
].join('\n');
const WEAK_WP = [
  '<?php', "define('WP_DEBUG_DISPLAY', true);", "define('DISALLOW_FILE_EDIT', false);",
  "define('AUTH_KEY', 'put your unique phrase here');", "$table_prefix = 'wp_';",
].join('\n');

const makeRoeScope = () => ({
  engagementId: 'ENG-2026-W27C', clientLegalName: 'Acme Sovereign Corp',
  authorizingOfficer: { name: 'Jordan Lee', title: 'CISO', email: 'ciso@acme.example' },
  counselSignoffRef: 'GC-2026-441',
  authorizedTargets: { domains: ['app.acme.example'], repos: ['acme/sovereign-app'], stagingLoopbackOnly: true },
  allowedModes: ['static-ast', 'passive-posture', 'local-staging-auth'],
  validFrom: '2026-01-01T00:00:00.000Z', validUntil: '2026-12-31T23:59:59.000Z',
});

const makeSarifDoc = (results) => ({
  $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
  runs: [{ tool: { driver: { name: 'ExternalScanner', rules: [{ id: 'ext-sqli', properties: { cwe: 'CWE-89' } }] } }, results }],
});

describe('POSTURE_MCP_TOOLS metadata, backward compatibility & vendor neutrality', () => {
  it('preserves SOVEREIGN_TOOL_NAMES.length === 6 and exports 4 frozen vendor-neutral posture tools', () => {
    assert.equal(SOVEREIGN_TOOL_NAMES.length, 6);
    assert.equal(Object.isFrozen(POSTURE_MCP_TOOL_NAMES), true);
    assert.equal(Object.isFrozen(POSTURE_MCP_TOOLS), true);
    assert.equal(POSTURE_MCP_TOOL_NAMES.length, 4);
    assert.equal(POSTURE_MCP_TOOLS.length, 4);
    assert.deepEqual(POSTURE_MCP_TOOLS.map((t) => t.name), [...POSTURE_MCP_TOOL_NAMES]);
    for (const name of POSTURE_MCP_TOOL_NAMES) assert.ok(ALL_SOVEREIGN_TOOL_NAMES.includes(name));

    const blocked = ['clau' + 'de', 'anthro' + 'pic', 'open' + 'ai', 'gem' + 'ini', 'g' + 'pt', 'lla' + 'ma', 'mist' + 'ral', 'deep' + 'seek', 'coh' + 'ere', 'gr' + 'ok'];
    const vendorRe = new RegExp(`\\b(?:${blocked.join('|')})\\b`, 'i');
    for (const def of POSTURE_MCP_TOOLS) {
      assert.equal(Object.isFrozen(def), true);
      assert.equal(def.inputSchema.type, 'object');
      assert.doesNotMatch(JSON.stringify(def), vendorRe);
    }
    assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'mcp-sovereign-posture.js'), 'utf8'), vendorRe);
    assert.equal(dispatchPostureMcpTool('unknown_posture_tool', {}), null);
    assert.equal(dispatchPostureMcpTool('constructor', {}), null);
  });
});

describe('1. sovereign_web_posture_audit (offline positive & negative controls)', () => {
  it('passes hardened passive snapshot and blocks weak headers, TLS, or directory-listing HTML offline', () => {
    const clean = parseMcpOk(dispatchPostureMcpTool('sovereign_web_posture_audit', {
      snapshot: {
        target: 'https://app.acme.example', headers: STRONG_HEADERS,
        tls: { protocol: 'TLSv1.3', certValid: true, daysRemaining: 120, httpRedirectsToHttps: true },
        html: '<!doctype html><html><head><title>App</title></head><body>OK</body></html>',
      },
      now: '2026-06-01T00:00:00.000Z', includeMarkdown: true,
    }));
    assert.equal(clean.verdict, 'PASSED');
    assert.equal(clean.mode, 'offline-snapshot');
    assert.match(clean.markdown, /Web & API Security Posture Audit/);

    const weak = parseMcpOk(dispatchSovereignTool('sovereign_web_posture_audit', {
      headers: { 'content-security-policy': "script-src 'unsafe-eval' *" },
      tls: { protocol: 'TLSv1.0', certValid: false, httpRedirectsToHttps: false },
      html: '<html><head><title>Index of /backup</title></head><body>Directory listing for /backup</body></html>',
    }));
    assert.equal(weak.verdict, 'BLOCKED');
    assert.ok(weak.findings.some((f) => f.ruleId === 'security:posture-csp-unsafe-eval'));
    assert.ok(weak.findings.some((f) => f.ruleId === 'security:posture-tls-weak-protocol'));
    assert.ok(weak.findings.some((f) => f.ruleId === 'security:posture-exposed-directory-index'));

    assertMcpError(dispatchPostureMcpTool('sovereign_web_posture_audit', { mode: 'live', headers: STRONG_HEADERS }), /strictly offline/i);
    assertMcpError(dispatchPostureMcpTool('sovereign_web_posture_audit', {}), /Provide/);
  });
});

describe('2. sovereign_staging_verify (hardening, baseline drift & containment controls)', () => {
  it('passes hardened wp-config + clean baseline and blocks drift or weak wp-config', () => withTmp((root) => {
    const appDir = path.join(root, 'staging');
    fs.mkdirSync(appDir);
    fs.writeFileSync(path.join(appDir, 'wp-config.php'), HARDENED_WP);
    fs.writeFileSync(path.join(appDir, 'index.php'), '<?php echo "ok";\n');
    const baseline = buildIntegrityBaseline(appDir);
    assert.equal(baseline.status, 'PASSED');

    const passRes = parseMcpOk(dispatchPostureMcpTool('sovereign_staging_verify', { dir: appDir, baseline }, { workspaceRoot: root }));
    assert.equal(passRes.verdict, 'PASSED');
    assert.equal(passRes.wpConfig.status, 'PASSED');
    assert.equal(passRes.integrity.status, 'PASSED');

    fs.writeFileSync(path.join(appDir, 'index.php'), '<?php echo "tampered";\n');
    const driftRes = parseMcpOk(dispatchSovereignTool('sovereign_staging_verify', { dir: appDir, baseline }, { workspaceRoot: root }));
    assert.equal(driftRes.verdict, 'BLOCKED');
    assert.equal(driftRes.integrity.modified.length, 1);

    const weakWp = parseMcpOk(dispatchPostureMcpTool('sovereign_staging_verify', { wpConfigSource: WEAK_WP, strict: true }));
    assert.equal(weakWp.verdict, 'BLOCKED');
    assert.ok(weakWp.findings.some((f) => f.ruleId === 'wp-config:debug-display-enabled'));
    assert.ok(weakWp.findings.some((f) => f.ruleId === 'wp-config:weak-auth-key'));
  }));

  it('refuses path traversal, workspace-root escapes, and symlink escapes fail-closed', () => withTmp((root) => {
    const allowed = path.join(root, 'workspace');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(allowed);
    fs.mkdirSync(outside);
    const secretFile = path.join(outside, 'secret.php');
    fs.writeFileSync(secretFile, HARDENED_WP);
    const linkFile = path.join(allowed, 'wp-config.php');
    fs.symlinkSync(secretFile, linkFile);

    assertMcpError(dispatchPostureMcpTool('sovereign_staging_verify', { dir: `${allowed}/../outside` }, { workspaceRoot: allowed }), /path traversal/i);
    assertMcpError(dispatchPostureMcpTool('sovereign_staging_verify', { dir: outside }, { workspaceRoot: allowed }), /escapes allowed workspace root/i);
    assertMcpError(dispatchSovereignTool('sovereign_staging_verify', { wpConfigPath: linkFile }, { workspaceRoot: allowed }), /symlink refused/i);
    assertMcpError(dispatchPostureMcpTool('sovereign_staging_verify', { dir: allowed }, { workspaceRoot: allowed }), /symlink refused/i);
    assertMcpError(dispatchPostureMcpTool('sovereign_staging_verify', {}), /Provide/);
  }));
});

describe('3. sovereign_roe_verify (Ed25519 signature, scope auth & 6-framework readiness)', () => {
  it('verifies valid signed RoE + 6 frameworks and fails closed on invalid/tampered/missing signatures', () => {
    const kp = generateAttestationKeypair();
    const otherKp = generateAttestationKeypair();
    const envelope = signEngagementScope(makeRoeScope(), kp.privateKeyPem);
    const fullEv = { staticAudit: 'PASSED', webPosture: 'PASSED', stagingIntegrity: 'PASSED', sbomVex: 'PASSED', attestationsVerified: 'PASSED' };

    const okRes = parseMcpOk(dispatchPostureMcpTool('sovereign_roe_verify', {
      envelope, publicKeyPem: kp.publicKeyPem, nowIso: '2026-06-01T00:00:00.000Z',
      target: 'https://app.acme.example/health', mode: 'passive-posture', evidence: fullEv, includeMarkdown: true,
    }));
    assert.equal(okRes.ok, true);
    assert.equal(okRes.verdict, 'PASSED');
    assert.equal(okRes.targetAuthorization.authorized, true);
    assert.equal(okRes.readiness.frameworks.length, 6);
    assert.match(okRes.markdown, /Compliance Readiness Dossier/);

    const badKey = parseMcpOk(dispatchSovereignTool('sovereign_roe_verify', {
      envelope, publicKeyPem: otherKp.publicKeyPem, nowIso: '2026-06-01T00:00:00.000Z',
      evidence: { ...fullEv, roeVerified: 'PASSED' },
    }));
    assert.equal(badKey.ok, false);
    assert.equal(badKey.verdict, 'BLOCKED');
    assert.equal(badKey.readiness.evidence.roeVerified.status, 'BLOCKED');

    const outScope = parseMcpOk(dispatchPostureMcpTool('sovereign_roe_verify', {
      envelope, publicKeyPem: kp.publicKeyPem, nowIso: '2026-06-01T00:00:00.000Z',
      target: 'https://unauthorized.other.example', mode: 'passive-posture', evidence: fullEv,
    }));
    assert.equal(outScope.ok, false);
    assert.equal(outScope.verdict, 'BLOCKED');
    assert.equal(outScope.targetAuthorization.authorized, false);

    assertMcpError(dispatchPostureMcpTool('sovereign_roe_verify', { envelope }), /publicKeyPem/i);
    assertMcpError(dispatchPostureMcpTool('sovereign_roe_verify', { publicKeyPem: kp.publicKeyPem }), /envelope/i);
  });
});

describe('4. sovereign_correlate_findings (SARIF + AST + posture correlation & DSSE verify)', () => {
  it('correlates overlapping SARIF & GateTest findings, passes clean sources, and verifies signed dossiers', () => withTmp((dir) => {
    const sarifPath = path.join(dir, 'ext.sarif.json');
    fs.writeFileSync(sarifPath, JSON.stringify(makeSarifDoc([{
      ruleId: 'ext-sqli', level: 'error', message: { text: 'SQL injection via user input (CWE-89)' },
      locations: [{ physicalLocation: { artifactLocation: { uri: 'src/db.js' }, region: { startLine: 42 } } }],
    }])));

    const corr = parseMcpOk(dispatchPostureMcpTool('sovereign_correlate_findings', {
      gatetestFindings: [{ ruleId: 'gt:sqli', file: 'src/db.js', line: 42, severity: 'high', cwe: 'CWE-89', message: 'SQLi sink' }],
      externalSarifPaths: [sarifPath], postureFindings: [],
      subject: 'acme/sovereign-app', generatedAt: '2026-06-01T00:00:00.000Z', includeMarkdown: true,
    }, { workspaceRoot: dir }));
    assert.equal(corr.verdict, 'BLOCKED');
    assert.equal(corr.summary.findingCount, 1);
    assert.equal(corr.summary.corroboratedCount, 1);
    assert.match(corr.markdown, /Unified Compliance Verification Dossier/);

    const clean = parseMcpOk(dispatchSovereignTool('sovereign_correlate_findings', {
      gatetestFindings: [], postureFindings: [], externalSarifDocs: [makeSarifDoc([])],
    }));
    assert.equal(clean.verdict, 'PASSED');
    assert.equal(clean.summary.findingCount, 0);

    const kp = generateAttestationKeypair();
    const signed = signCorrelatedDossier(correlateComplianceFindings({ gatetestFindings: [] }, { generatedAt: '2026-06-01T00:00:00.000Z' }), kp.privateKeyPem);
    const verified = parseMcpOk(dispatchPostureMcpTool('sovereign_correlate_findings', { envelope: signed, publicKeyPem: kp.publicKeyPem, requireVerdict: 'PASSED' }));
    assert.equal(verified.ok, true);
    assert.equal(verified.status, 'VERIFIED');

    assertMcpError(dispatchPostureMcpTool('sovereign_correlate_findings', {}), /Provide/);
    assertMcpError(dispatchPostureMcpTool('sovereign_correlate_findings', { externalSarifPaths: ['../escape.json'] }, { workspaceRoot: dir }), /path traversal/i);
  }));
});
