'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { generateAttestationKeypair } = require('../src/core/merge-attestation');
const {
  SCHEMA_VERSION,
  STAGING_PREDICATE_TYPE,
  buildIntegrityBaseline,
  verifyIntegrityBaseline,
  auditWpConfigHardening,
  assertLoopbackBaseUrl,
  verifyStagingAuthGuards,
  signStagingVerification,
  verifyStagingVerification,
} = require('../src/core/staging-integrity-verifier');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-staging-verify-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeFileTree(root, entries) {
  for (const [rel, content] of Object.entries(entries)) {
    const full = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

describe('File-integrity baseline & tamper verification', () => {
  it('builds a deterministic POSIX-sorted baseline and passes exact match (positive control)', () => {
    withTempDir((dir) => {
      writeFileTree(dir, {
        'wp-includes/version.php': '<?php $wp_version = "6.7.1";\n',
        'index.php': '<?php echo "hello";\n',
        'app/routes/api.js': 'module.exports = () => 200;\n',
        'node_modules/ignored/index.js': 'module.exports = "skip";\n',
        '.git/HEAD': 'ref: refs/heads/main\n',
      });
      const baseline = buildIntegrityBaseline(dir);
      assert.equal(baseline.status, 'PASSED');
      assert.equal(baseline.ok, true);
      assert.equal(baseline.schemaVersion, SCHEMA_VERSION);
      assert.deepEqual(Object.keys(baseline.files), [
        'app/routes/api.js',
        'index.php',
        'wp-includes/version.php',
      ]);
      assert.equal(baseline.fileCount, 3);
      assert.equal(baseline.notChecked.length, 0);

      const verified = verifyIntegrityBaseline(dir, baseline);
      assert.equal(verified.status, 'PASSED');
      assert.equal(verified.ok, true);
      assert.equal(verified.modified.length, 0);
      assert.equal(verified.added.length, 0);
      assert.equal(verified.missing.length, 0);
      assert.equal(verified.findings.length, 0);
    });
  });

  it('blocks on a 1-byte file tamper (negative control)', () => {
    withTempDir((dir) => {
      writeFileTree(dir, {
        'index.php': '<?php echo "ok";\n',
        'wp-config.php': '<?php define("DISALLOW_FILE_EDIT", true);\n',
      });
      const baseline = buildIntegrityBaseline(dir);
      assert.equal(baseline.status, 'PASSED');

      fs.writeFileSync(path.join(dir, 'index.php'), '<?php echo "OK";\n', 'utf8');
      const verified = verifyIntegrityBaseline(dir, baseline);
      assert.equal(verified.status, 'BLOCKED');
      assert.equal(verified.ok, false);
      assert.equal(verified.modified.length, 1);
      assert.equal(verified.modified[0].path, 'index.php');
      assert.ok(verified.findings.some((f) => f.ruleId === 'staging-integrity:file-modified'));
    });
  });

  it('blocks on unexpected injected file such as backdoor shell.php (negative control)', () => {
    withTempDir((dir) => {
      writeFileTree(dir, { 'index.php': '<?php echo "clean";\n' });
      const baseline = buildIntegrityBaseline(dir);
      assert.equal(baseline.status, 'PASSED');

      writeFileTree(dir, { 'wp-content/uploads/shell.php': '<?php /* injected */ echo 1;\n' });
      const verified = verifyIntegrityBaseline(dir, baseline);
      assert.equal(verified.status, 'BLOCKED');
      assert.equal(verified.added.length, 1);
      assert.equal(verified.added[0].path, 'wp-content/uploads/shell.php');
      assert.ok(verified.findings.some((f) => f.ruleId === 'staging-integrity:file-added'));
    });
  });

  it('blocks when a baselined file is deleted (missing file control)', () => {
    withTempDir((dir) => {
      writeFileTree(dir, {
        'index.php': '<?php echo "a";\n',
        'auth.php': '<?php echo "b";\n',
      });
      const baseline = buildIntegrityBaseline(dir);
      fs.unlinkSync(path.join(dir, 'auth.php'));

      const verified = verifyIntegrityBaseline(dir, baseline);
      assert.equal(verified.status, 'BLOCKED');
      assert.equal(verified.missing.length, 1);
      assert.equal(verified.missing[0].path, 'auth.php');
      assert.ok(verified.findings.some((f) => f.ruleId === 'staging-integrity:file-missing'));
    });
  });

  it('refuses symlink escapes into notChecked and BLOCKED during verification', () => {
    withTempDir((outer) => {
      const appDir = path.join(outer, 'staging-app');
      const outsideSecret = path.join(outer, 'outside-secret.txt');
      fs.mkdirSync(appDir, { recursive: true });
      fs.writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE_ROOT', 'utf8');
      writeFileTree(appDir, { 'index.php': '<?php echo "safe";\n' });

      const cleanBaseline = buildIntegrityBaseline(appDir);
      assert.equal(cleanBaseline.status, 'PASSED');

      fs.symlinkSync(outsideSecret, path.join(appDir, 'escape-link.txt'));
      const baselineWithLink = buildIntegrityBaseline(appDir);
      assert.equal(baselineWithLink.status, 'NOT CHECKED');
      assert.equal(baselineWithLink.notChecked.length, 1);
      assert.equal(baselineWithLink.notChecked[0].code, 'ELOOP');
      assert.equal(baselineWithLink.files['escape-link.txt'], undefined);

      const verified = verifyIntegrityBaseline(appDir, cleanBaseline);
      assert.equal(verified.status, 'BLOCKED');
      assert.equal(verified.refusedSymlinks.length, 1);
      assert.equal(verified.notChecked.length, 1);
      assert.ok(verified.findings.some((f) => f.ruleId === 'staging-integrity:symlink-refused'));
    });
  });

  it('returns NOT CHECKED honestly for missing directory or malformed baseline', () => {
    const missing = buildIntegrityBaseline('/nonexistent/gatetest-staging-missing-path');
    assert.equal(missing.status, 'NOT CHECKED');
    assert.equal(missing.ok, false);

    const badBaseline = verifyIntegrityBaseline(os.tmpdir(), { schemaVersion: '9.9.9', files: {} });
    assert.equal(badBaseline.status, 'NOT CHECKED');
    assert.equal(badBaseline.ok, false);
  });
});

describe('WordPress wp-config.php hardening auditor (token-clean)', () => {
  const HARDENED_WP_CONFIG = `<?php
// Commented-out dangerous settings MUST be ignored by tokenizePhp:
// define('WP_DEBUG_DISPLAY', true);
/* define('AUTH_KEY', 'put your unique phrase here'); */
# $table_prefix = 'wp_';
define('WP_DEBUG', false);
define('WP_DEBUG_DISPLAY', false);
define('DISALLOW_FILE_EDIT', true);
define('FORCE_SSL_ADMIN', true);
define('AUTH_KEY',        'A9k!mP2#qR7$vX4%zB8^nL3&wF6*jD1(tH5)cM0+yN9=uK2@eS4!');
define('SECURE_AUTH_KEY', 'B8j@nQ3$rS6%wY5^cC9&mK4*xG7(kE2)uJ6+dN1=vL3!fT5#pR8$');
define('LOGGED_IN_KEY',   'C7h#pR4%sT5^xZ6&dD0*nL5(yH8)lF3+vK7=eP2!wM4@gU6$qS9%');
define('NONCE_KEY',       'D6g$qS5^tU4&yA7*eE1(oM6)zI9+mG4=wL8!fQ3@xN5#hV7%rT0^');
$table_prefix = 'gt_9f3a_';
`;

  it('passes hardened wp-config.php and ignores commented-out traps (positive control)', () => {
    const res = auditWpConfigHardening(HARDENED_WP_CONFIG);
    assert.equal(res.status, 'PASSED');
    assert.equal(res.ok, true);
    assert.equal(res.findings.length, 0);
  });

  it('blocks on WP_DEBUG_DISPLAY true and placeholder keys (negative controls)', () => {
    const weak = `<?php
define('WP_DEBUG_DISPLAY', true);
define('DISALLOW_FILE_EDIT', false);
define('FORCE_SSL_ADMIN', false);
define('AUTH_KEY', 'put your unique phrase here');
define('SECURE_AUTH_KEY', 'put your unique phrase here');
define('LOGGED_IN_KEY', 'short');
define('NONCE_KEY', 'put your unique phrase here');
$table_prefix = 'wp_';
`;
    const res = auditWpConfigHardening(weak);
    assert.equal(res.status, 'BLOCKED');
    assert.equal(res.ok, false);
    const ids = res.findings.map((f) => f.ruleId);
    assert.ok(ids.includes('wp-config:debug-display-enabled'));
    assert.ok(ids.includes('wp-config:disallow-file-edit'));
    assert.ok(ids.includes('wp-config:force-ssl-admin'));
    assert.ok(ids.includes('wp-config:default-table-prefix'));
    assert.equal(res.findings.filter((f) => f.ruleId === 'wp-config:weak-auth-key').length, 4);
  });

  it('reports missing DISALLOW_FILE_EDIT as ADVISORY by default and BLOCKED in strict mode', () => {
    const partial = `<?php
define('WP_DEBUG_DISPLAY', false);
define('FORCE_SSL_ADMIN', true);
$table_prefix = 'custom_';
`;
    const normal = auditWpConfigHardening(partial);
    assert.equal(normal.status, 'ADVISORY');
    assert.equal(normal.ok, true);
    assert.equal(normal.findings.length, 1);
    assert.equal(normal.findings[0].status, 'ADVISORY');

    const strict = auditWpConfigHardening(partial, { strict: true });
    assert.equal(strict.status, 'BLOCKED');
    assert.equal(strict.ok, false);
    assert.equal(strict.findings[0].status, 'BLOCKED');
  });

  it('returns NOT CHECKED for empty or non-PHP input', () => {
    assert.equal(auditWpConfigHardening('').status, 'NOT CHECKED');
    assert.equal(auditWpConfigHardening('plain text without php tags').status, 'NOT CHECKED');
  });
});

describe('Loopback-only staging auth-guard verifier (real local HTTP server)', () => {
  it('refuses external, private-LAN, credentialed, and non-HTTP URLs fail-closed', async () => {
    for (const bad of [
      'https://example.com',
      'http://10.0.0.5:8080',
      'http://169.254.169.254',
      'http://localhost.evil.com',
      'http://user:pass@127.0.0.1:8080',
      'file:///etc/passwd',
    ]) {
      assert.throws(() => assertLoopbackBaseUrl(bad), { code: 'ENONLOOPBACK' });
      await assert.rejects(
        () => verifyStagingAuthGuards(['/api/admin/users'], bad),
        { code: 'ENONLOOPBACK' },
      );
    }
    assert.equal(assertLoopbackBaseUrl('http://127.0.0.1:8080/'), 'http://127.0.0.1:8080');
    assert.equal(assertLoopbackBaseUrl('http://localhost:3000'), 'http://localhost:3000');
    assert.equal(assertLoopbackBaseUrl('http://[::1]:8080'), 'http://[::1]:8080');
  });

  it('verifies 401/403/302-login as PASSED and flags unauthenticated 200 as BLOCKED on a real loopback server', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/wp-json/wp/v2/users') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'rest_not_logged_in' }));
        return;
      }
      if (req.url === '/api/admin/users') {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden' }));
        return;
      }
      if (req.url === '/wp-admin/') {
        res.writeHead(302, { location: '/wp-login.php?redirect_to=%2Fwp-admin%2F' });
        res.end();
        return;
      }
      if (req.url === '/api/billing/invoices') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ invoices: [{ id: 'inv_1' }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const passRes = await verifyStagingAuthGuards(
        ['/wp-json/wp/v2/users', '/api/admin/users', '/wp-admin/'],
        baseUrl,
      );
      assert.equal(passRes.status, 'PASSED');
      assert.equal(passRes.ok, true);
      assert.equal(passRes.checked.length, 3);
      assert.equal(passRes.findings.length, 0);

      const failRes = await verifyStagingAuthGuards(
        ['/api/admin/users', '/api/billing/invoices'],
        baseUrl,
      );
      assert.equal(failRes.status, 'BLOCKED');
      assert.equal(failRes.ok, false);
      assert.equal(failRes.findings.length, 1);
      assert.equal(failRes.findings[0].ruleId, 'staging-auth:unauthenticated-access');
      assert.equal(failRes.findings[0].path, '/api/billing/invoices');
      assert.equal(failRes.findings[0].statusCode, 200);

      const notFoundRes = await verifyStagingAuthGuards(['/api/missing-route'], baseUrl);
      assert.equal(notFoundRes.status, 'NOT CHECKED');
      assert.equal(notFoundRes.notChecked.length, 1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('supports injected read-only fetcher and refuses mutating HTTP methods', async () => {
    const calls = [];
    const mockFetcher = async (url, init) => {
      calls.push({ url, method: init.method });
      return { status: 401, headers: {} };
    };
    const res = await verifyStagingAuthGuards(
      [{ path: '/api/private', method: 'HEAD' }, { path: '/api/mutating', method: 'POST' }],
      mockFetcher,
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'HEAD');
    assert.equal(res.status, 'NOT CHECKED');
    assert.equal(res.notChecked.length, 1);
  });
});

describe('Ed25519 DSSE signing & verification', () => {
  it('signs, verifies offline, and rejects 1-byte payload or signature tampering', () => {
    const kp = generateAttestationKeypair();
    const otherKp = generateAttestationKeypair();
    const report = {
      target: 'local-wp-staging',
      status: 'PASSED',
      issuedAt: '2026-11-27T22:30:00.000Z',
      integrity: { status: 'PASSED', checkedFiles: 3 },
      wpConfig: { status: 'PASSED', findings: [] },
      authGuards: { status: 'PASSED', checked: 3 },
    };

    const envelope = signStagingVerification(report, kp.privateKeyPem, { subjectName: 'local-wp-staging' });
    const verified = verifyStagingVerification(envelope, kp.publicKeyPem);
    assert.equal(verified.ok, true);
    assert.equal(verified.status, 'PASSED');
    assert.equal(verified.keyId, kp.keyId);
    assert.equal(verified.predicateType, STAGING_PREDICATE_TYPE);
    assert.deepEqual(verified.report, report);

    // 1-byte tamper in DSSE payload must be rejected
    const payloadRaw = Buffer.from(envelope.payload, 'base64');
    payloadRaw[payloadRaw.length - 2] ^= 0x01;
    const tamperedPayload = { ...envelope, payload: payloadRaw.toString('base64') };
    const tamperRes = verifyStagingVerification(tamperedPayload, kp.publicKeyPem);
    assert.equal(tamperRes.ok, false);
    assert.equal(tamperRes.status, 'BLOCKED');

    // Wrong public key must be rejected
    const wrongKeyRes = verifyStagingVerification(envelope, otherKp.publicKeyPem);
    assert.equal(wrongKeyRes.ok, false);
    assert.equal(wrongKeyRes.status, 'BLOCKED');

    // Missing public key reports NOT CHECKED honestly
    const noKeyRes = verifyStagingVerification(envelope, null);
    assert.equal(noKeyRes.ok, false);
    assert.equal(noKeyRes.status, 'NOT CHECKED');
  });
});
