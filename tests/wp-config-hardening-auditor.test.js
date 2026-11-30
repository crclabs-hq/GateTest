'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { generateAttestationKeypair } = require('../src/core/merge-attestation');
const { auditWordPressHardening, formatMarkdown, formatSarif, signDsse, verifyDsse } = require('../src/core/wp-config-hardening-auditor');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-wp-hardening.js');
const STRONG_SALT = '9fK2mP7xQ4vR8nW1zB5cT0yL3jH6dG9aE2uS5iO8pA1wX4eC7rV0tY3nM6kJ9bF2';

function withTempTree(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-wp-hardening-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body, 'utf8');
    }
    return fn(dir);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const VULN_WP_CONFIG = [
  "<?php", "define('WP_DEBUG', true);", "define('WP_DEBUG_DISPLAY', true);", "define('DISALLOW_FILE_EDIT', false);",
  "define('AUTH_KEY', 'put your unique phrase here');", "define('SECURE_AUTH_KEY', 'short-salt-123');",
  "define('DB_PASSWORD', 'wordpress');", "define('FORCE_SSL_ADMIN', false);",
  "define('WP_HOME', 'http://shop.example.com');", "$table_prefix = 'wp_';",
].join('\n');

const HARDENED_WP_CONFIG = [
  "<?php", "// define('WP_DEBUG', true);", "define('WP_DEBUG', false);", "define('WP_DEBUG_DISPLAY', false);",
  "define('SCRIPT_DEBUG', false);", "define('DISALLOW_FILE_EDIT', true);",
  `define('AUTH_KEY', '${STRONG_SALT}');`, `define('SECURE_AUTH_KEY', '${STRONG_SALT}');`,
  `define('LOGGED_IN_KEY', '${STRONG_SALT}');`, `define('NONCE_KEY', '${STRONG_SALT}');`,
  "define('DB_PASSWORD', getenv('WP_DB_PASSWORD'));", "define('FORCE_SSL_ADMIN', true);",
  "define('WP_HOME', 'https://shop.example.com');", "define('WP_SITEURL', 'https://shop.example.com');",
  "$table_prefix = 'gt94_';",
].join('\n');

const HARDENED_ROOT_HTACCESS = 'Options -Indexes\n<Files wp-config.php>\n  Require all denied\n</Files>\n<Files xmlrpc.php>\n  Require all denied\n</Files>\n';
const HARDENED_UPLOADS_HTACCESS = 'Options -Indexes\n<FilesMatch "\\.php$">\n  Require all denied\n</FilesMatch>\n';

describe('wp-config-hardening-auditor control pairs', () => {
  it('blocks vulnerable wp-config.php + .htaccess across all 4 rules without leaking secrets', () => {
    withTempTree({ 'wp-config.php': VULN_WP_CONFIG, '.htaccess': 'Options +Indexes\nRewriteEngine On\n', 'wp-content/uploads/.htaccess': 'RewriteEngine On\n' }, (dir) => {
      const report = auditWordPressHardening(dir);
      assert.equal(report.status, 'BLOCKED');
      assert.deepEqual({ files: report.summary.filesAudited, wp: report.summary.wpConfigFiles, ht: report.summary.htaccessFiles }, { files: 3, wp: 1, ht: 2 });
      const rules = new Set(report.findings.map((f) => f.rule));
      for (const expected of ['security:wp-debug-or-file-edit-enabled', 'security:wp-weak-salts-or-db-cred', 'tls-security:wp-force-ssl-admin-disabled', 'security:wp-htaccess-unsafe-exposure']) {
        assert.ok(rules.has(expected), `missing rule ${expected}`);
      }
      const serialized = JSON.stringify(report) + formatMarkdown(report) + JSON.stringify(formatSarif(report));
      assert.ok(!serialized.includes('short-salt-123'), 'must never leak salt value');
      assert.ok(!serialized.includes("'wordpress'"), 'must never leak raw DB_PASSWORD value');
    });
  });

  it('passes hardened production wp-config.php and .htaccess with zero findings', () => {
    withTempTree({ 'wp-config.php': HARDENED_WP_CONFIG, '.htaccess': HARDENED_ROOT_HTACCESS, 'wp-content/uploads/.htaccess': HARDENED_UPLOADS_HTACCESS, 'wp-config-sample.php': VULN_WP_CONFIG }, (dir) => {
      const report = auditWordPressHardening(dir);
      assert.equal(report.status, 'PASSED');
      assert.equal(report.findings.length, 0);
      assert.equal(report.summary.filesAudited, 3);
    });
  });

  it('returns NOT CHECKED for empty directory and ADVISORY for omitted file-edit lock / default prefix', () => {
    withTempTree({}, (emptyDir) => {
      const empty = auditWordPressHardening(emptyDir);
      assert.equal(empty.status, 'NOT CHECKED');
      assert.equal(empty.summary.filesAudited, 0);
    });
    withTempTree({ 'wp-config.php': "<?php\ndefine('WP_DEBUG', false);\ndefine('WP_HOME', 'http://localhost:8080');\n$table_prefix = 'wp_';\n", '.htaccess': 'Options -Indexes\nRewriteEngine On\n' }, (advDir) => {
      const report = auditWordPressHardening(advDir);
      assert.equal(report.status, 'ADVISORY');
      assert.equal(report.summary.blocking, 0);
      assert.ok(report.summary.advisory >= 2);
    });
  });

  it('CLI supports json, md, sarif, --strict, --help, and Ed25519 DSSE signing + tamper rejection', () => {
    const keys = generateAttestationKeypair();
    withTempTree({ 'wp-config.php': HARDENED_WP_CONFIG, '.htaccess': HARDENED_ROOT_HTACCESS, 'wp-content/uploads/.htaccess': HARDENED_UPLOADS_HTACCESS, 'priv.pem': keys.privateKeyPem }, (dir) => {
      const outJson = path.join(dir, 'report.json');
      const parsed = JSON.parse(execFileSync(process.execPath, [CLI, '--target', dir, '--format', 'json', '--sign-key', path.join(dir, 'priv.pem'), '--out', outJson], { encoding: 'utf8' }));
      assert.equal(parsed.status, 'PASSED');
      assert.equal(parsed.dsse.signatures.length, 1);
      assert.equal(verifyDsse(parsed.dsse, keys.publicKeyPem).verified, true);
      assert.equal(verifyDsse({ ...parsed.dsse, payload: Buffer.from('{"tampered":true}').toString('base64') }, keys.publicKeyPem).verified, false);
      assert.ok(fs.existsSync(outJson));
      assert.match(execFileSync(process.execPath, [CLI, '--target', dir, '--format', 'md'], { encoding: 'utf8' }), /WordPress Hardening Audit — PASSED/);
      const sarifOut = JSON.parse(execFileSync(process.execPath, [CLI, '--target', dir, '--format', 'sarif'], { encoding: 'utf8' }));
      assert.equal(sarifOut.version, '2.1.0');
      assert.equal(sarifOut.runs[0].properties.status, 'PASSED');
      assert.equal(signDsse(parsed, keys.privateKeyPem).payloadType, parsed.dsse.payloadType);
      assert.match(execFileSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' }), /--sign-key/);
    });
    withTempTree({ 'wp-config.php': "<?php\n$table_prefix = 'wp_';\n" }, (dir) => {
      assert.equal(spawnSync(process.execPath, [CLI, '--target', dir]).status, 0);
      assert.equal(spawnSync(process.execPath, [CLI, '--target', dir, '--strict']).status, 1);
    });
    withTempTree({ 'wp-config.php': VULN_WP_CONFIG }, (dir) => {
      assert.equal(spawnSync(process.execPath, [CLI, '--target', dir]).status, 1);
    });
  });
});
