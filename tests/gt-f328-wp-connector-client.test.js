'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  MAX_ACTIVE_PLUGINS,
  auditWpPluginGplBoundary,
  buildWpConnectorScanRequest,
  executeWpConnectorScan,
} = require('../src/core/wp-connector-client');

const ROOT = path.join(__dirname, '..');

function loadDirFiles(dirPath, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...loadDirFiles(full, rel));
    else out.push({ path: rel, content: fs.readFileSync(full, 'utf8') });
  }
  return out;
}

const VALID_THIN_PLUGIN = [
  { path: 'gatetest-connector.php', content: "<?php\n/**\n * Plugin Name: GateTest Thin Connector\n * Version: 1.0.0\n * License: GPL-2.0-or-later\n */\nif (!defined('ABSPATH')) { exit; }\n" },
  { path: 'includes/client.php', content: "<?php\nfunction gt_call_api($url) { return wp_remote_post('https://gatetest.io/api/wp/scan', ['body' => $url]); }\n" },
];

describe('GT-F.328 auditWpPluginGplBoundary (ADR-034 GPL/IP boundary)', () => {
  it('passes a clean GPL-2.0-or-later thin plugin (positive control)', () => {
    const res = auditWpPluginGplBoundary(VALID_THIN_PLUGIN);
    assert.deepEqual(res, { ok: true, status: 'PASSED', licenseHeaderFound: true, engineLeakViolations: [], missingHeaderFiles: [] });
  });

  it('passes the real wp-plugin/ directory in this repository', () => {
    const realPluginFiles = loadDirFiles(path.join(ROOT, 'wp-plugin'), 'wp-plugin');
    assert.ok(realPluginFiles.length >= 4, 'wp-plugin/ should contain real plugin files');
    const res = auditWpPluginGplBoundary(realPluginFiles);
    assert.deepEqual(res, { ok: true, status: 'PASSED', licenseHeaderFound: true, engineLeakViolations: [], missingHeaderFiles: [] });
  });

  it('blocks when GPL license header or Plugin Name header is missing (negative control)', () => {
    const res1 = auditWpPluginGplBoundary([{ path: 'plugin.php', content: '<?php\n/*\n * Plugin Name: Bad\n * License: Proprietary\n */\n' }]);
    assert.equal(res1.ok, false);
    assert.equal(res1.status, 'BLOCKED');
    assert.equal(res1.licenseHeaderFound, false);
    assert.deepEqual(res1.missingHeaderFiles, ['plugin.php']);

    const res2 = auditWpPluginGplBoundary([{ path: 'plugin.php', content: '<?php\n/*\n * License: GPL-2.0-or-later\n */\n' }]);
    assert.equal(res2.ok, false);
    assert.equal(res2.status, 'BLOCKED');
    assert.equal(res2.licenseHeaderFound, false);
    assert.deepEqual(res2.missingHeaderFiles, ['plugin.php']);
  });

  it('blocks real proprietary engine file src/modules/wp-version-leak.js even when renamed', () => {
    const realEngineSrc = fs.readFileSync(path.join(ROOT, 'src', 'modules', 'wp-version-leak.js'), 'utf8');
    const directLeak = auditWpPluginGplBoundary([...VALID_THIN_PLUGIN, { path: 'src/modules/wp-version-leak.js', content: realEngineSrc }]);
    assert.equal(directLeak.ok, false);
    assert.equal(directLeak.status, 'BLOCKED');
    assert.ok(directLeak.engineLeakViolations.some((v) => v.kind === 'path'));
    assert.ok(directLeak.engineLeakViolations.some((v) => v.kind === 'marker'));

    const renamedLeak = auditWpPluginGplBoundary([...VALID_THIN_PLUGIN, { path: 'includes/helper.js', content: realEngineSrc }]);
    assert.equal(renamedLeak.ok, false);
    assert.equal(renamedLeak.status, 'BLOCKED');
    assert.ok(renamedLeak.engineLeakViolations.some((v) => v.path === 'includes/helper.js' && v.kind === 'marker'));
  });

  it('blocks AST/CFG taint files and returns NOT CHECKED on empty or unreadable input', () => {
    const astLeak = auditWpPluginGplBoundary([
      ...VALID_THIN_PLUGIN,
      { path: 'includes/ast-php-taint.js', content: 'function run() { return tokenizePhp("<?php"); }' },
    ]);
    assert.equal(astLeak.status, 'BLOCKED');
    assert.ok(astLeak.engineLeakViolations.length >= 2);
    assert.equal(auditWpPluginGplBoundary([]).status, 'NOT CHECKED');
    assert.equal(auditWpPluginGplBoundary([{ path: 'a.php', content: null }]).status, 'NOT CHECKED');
  });
});

describe('GT-F.328 buildWpConnectorScanRequest (SSRF, credentials, redaction, bounds)', () => {
  it('builds validated request, strips URL credentials, redacts token, and bounds activePlugins', () => {
    const oversized = Array.from({ length: MAX_ACTIVE_PLUGINS + 25 }, (_, i) => ({ slug: `plugin-${i}`, version: '1.2.3' }));
    const req = buildWpConnectorScanRequest({
      siteUrl: 'https://wpadmin:topsecret@blog.example.com/site',
      apiBaseUrl: 'https://user:pass@gatetest.io/',
      wpVersion: '6.7.1',
      phpVersion: '8.3.2',
      activePlugins: oversized,
      apiToken: 'gt_tok_supersecret999',
    });
    assert.equal(req.endpoint, 'https://gatetest.io/api/wp/scan');
    assert.equal(req.payload.siteUrl, 'https://blog.example.com/site');
    assert.equal(req.headers.Authorization, 'Bearer gt_tok_supersecret999');
    assert.equal(req.payload.activePlugins.length, MAX_ACTIVE_PLUGINS);
    assert.equal(req.payload.activePluginsTruncated, true);
    assert.equal(req.summary.apiToken, '[REDACTED]');
    const logged = JSON.stringify(req.summary);
    assert.ok(!logged.includes('gt_tok_supersecret999'), 'raw token must never appear in summary');
    assert.ok(!logged.includes('topsecret') && !logged.includes('user:pass'), 'URL credentials must be stripped');
  });

  it('rejects non-HTTPS and private/metadata/loopback apiBaseUrl unless allowLoopbackForTest is set', () => {
    const blockedUrls = [
      'http://gatetest.io', 'https://10.0.0.1', 'https://192.168.1.50',
      'https://169.254.169.254', 'https://scanner.internal', 'http://127.0.0.1:8080', 'https://localhost:8443',
    ];
    for (const apiBaseUrl of blockedUrls) {
      assert.throws(() => buildWpConnectorScanRequest({ siteUrl: 'https://example.com', apiBaseUrl }), /apiBaseUrl/);
    }
    const localReq = buildWpConnectorScanRequest({ siteUrl: 'https://example.com', apiBaseUrl: 'http://127.0.0.1:9999', allowLoopbackForTest: true });
    assert.equal(localReq.endpoint, 'http://127.0.0.1:9999/api/wp/scan');
    assert.throws(() => buildWpConnectorScanRequest({ siteUrl: 'https://example.com', apiBaseUrl: 'http://169.254.169.254', allowLoopbackForTest: true }), /apiBaseUrl/);
  });
});

describe('GT-F.328 executeWpConnectorScan (honest three-state HTTP round-trip)', () => {
  const baseOpts = {
    siteUrl: 'https://example.org',
    wpVersion: '6.7.1',
    phpVersion: '8.3.0',
    activePlugins: [{ slug: 'akismet', version: '5.3' }],
    apiToken: 'gt_test_secret_token',
  };

  it('returns real PASSED and BLOCKED verdicts from mocked HTTP round-trip', async () => {
    let seenInit = null;
    const passed = await executeWpConnectorScan(baseOpts, async (url, init) => {
      seenInit = { url, init };
      return { status: 200, text: async () => JSON.stringify({ status: 'PASSED', findings: [], notChecked: [] }) };
    });
    assert.equal(passed.ok, true);
    assert.equal(passed.status, 'PASSED');
    assert.equal(passed.httpStatus, 200);
    assert.equal(seenInit.url, 'https://gatetest.io/api/wp/scan');
    assert.equal(seenInit.init.headers.Authorization, 'Bearer gt_test_secret_token');

    const blocked = await executeWpConnectorScan(baseOpts, async () => ({
      status: 200,
      text: async () => JSON.stringify({ status: 'BLOCKED', findings: [{ id: 'wp-xmlrpc', severity: 'error' }] }),
    }));
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 'BLOCKED');
    assert.equal(blocked.findings.length, 1);
  });

  it('fails honestly as NOT CHECKED on HTTP 500, malformed JSON, timeout, and partial PASSED', async () => {
    const http500 = await executeWpConnectorScan(baseOpts, async () => ({ status: 500, text: async () => '{"error":"boom"}' }));
    assert.equal(http500.ok, false);
    assert.equal(http500.status, 'NOT CHECKED');
    assert.equal(http500.httpStatus, 500);

    const badJson = await executeWpConnectorScan(baseOpts, async () => ({ status: 200, text: async () => '<html>502</html>' }));
    assert.equal(badJson.ok, false);
    assert.equal(badJson.status, 'NOT CHECKED');

    const dishonestPass = await executeWpConnectorScan(baseOpts, async () => ({
      status: 200,
      text: async () => JSON.stringify({ status: 'PASSED', notChecked: [{ module: 'wp-xmlrpc', reason: 'timeout' }] }),
    }));
    assert.equal(dishonestPass.ok, false);
    assert.equal(dishonestPass.status, 'NOT CHECKED');

    const timedOut = await executeWpConnectorScan({ ...baseOpts, timeoutMs: 50 }, async (_url, init) => new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); });
    }));
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.status, 'NOT CHECKED');
    assert.equal(timedOut.notChecked[0].reason, 'timeout');
  });
});
