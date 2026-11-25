// =============================================================================
// WORDPRESS — the hosted scan must hand the site URL to every probe
// =============================================================================
// Measured 2026-11-25 on the hosted `wp` suite: 8 of its 31 modules ran. The
// hosted routes write `targetUrl` / `wpUrl` through GateTestConfig#set(), which
// nests them under `config.config`; ten wp-* probes read the bare property
// `config.targetUrl`, which is undefined on a real instance. Nine reported "no
// URL provided", and wpExposedFiles silently fell back to its filesystem mode
// on an empty temp directory and passed. One reader (BaseModule#_liveTargetUrl)
// now serves all ten; these tests use the REAL config class, which a bare test
// object never exercised.
// =============================================================================

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const path = require('path');

const { GateTestConfig } = require('../src/core/config');
const WpVersionLeak = require('../src/modules/wp-version-leak');
const { TestResult } = require('../src/core/runner');

const MODULES_DIR = path.join(__dirname, '..', 'src', 'modules');
const WP_PROBES = [
  'wp-admin-protection', 'wp-backup-validation', 'wp-exposed-files', 'wp-malware-patterns',
  'wp-php-version-eol', 'wp-plugin-cve-check', 'wp-theme-abandonment', 'wp-user-enumerate',
  'wp-version-leak', 'wp-xmlrpc-exposed',
];

describe('wp probes read the site URL the way the hosted routes write it', () => {
  for (const file of WP_PROBES) {
    it(`${file}: sees targetUrl and wpUrl set through GateTestConfig#set()`, () => {
      const Mod = require(path.join(MODULES_DIR, file));
      const mod = new Mod();
      const viaTarget = new GateTestConfig(process.cwd());
      viaTarget.set('targetUrl', 'https://site.example');
      assert.strictEqual(mod._liveTargetUrl(Object.create(viaTarget)), 'https://site.example');
      const viaWp = new GateTestConfig(process.cwd());
      viaWp.set('wpUrl', 'https://wp.example');
      assert.strictEqual(mod._liveTargetUrl(Object.create(viaWp)), 'https://wp.example');
    });

    it(`${file}: never reads the bare property (the shape that hid the URL)`, () => {
      const src = fs.readFileSync(path.join(MODULES_DIR, `${file}.js`), 'utf8');
      assert.doesNotMatch(src, /config\s*&&\s*config\.(targetUrl|wpUrl)/);
      assert.match(src, /_liveTargetUrl\(config\)/);
    });
  }

  it('control: no URL anywhere is undefined, so the module says NOT CHECKED', () => {
    const mod = new WpVersionLeak();
    assert.strictEqual(mod._liveTargetUrl(Object.create(new GateTestConfig(process.cwd()))), undefined);
    assert.strictEqual(mod._liveTargetUrl(null), undefined);
  });

  it('control: a bare config object (unit tests, the plugin) still works', () => {
    assert.strictEqual(new WpVersionLeak()._liveTargetUrl({ targetUrl: 'https://bare.example' }), 'https://bare.example');
    assert.strictEqual(new WpVersionLeak()._liveTargetUrl({ wpUrl: 'https://bare2.example' }), 'https://bare2.example');
  });
});

describe('end to end: a real config with targetUrl reaches the probe', () => {
  let server; let base;
  before(async () => {
    server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><head><meta name="generator" content="WordPress 5.8.1"></head><body>hi</body></html>');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => new Promise((r) => server.close(r)));

  it('wpVersionLeak receives the URL and attempts its probes instead of "no URL provided"', async () => {
    const cfg = new GateTestConfig(process.cwd());
    cfg.set('targetUrl', base);
    const result = new TestResult('wpVersionLeak');
    await new WpVersionLeak().run(result, Object.create(cfg));
    const text = JSON.stringify(result.toJSON());
    assert.doesNotMatch(text, /no site URL was provided/);
    // The SSRF guard refuses a loopback server, so the module reaches its probes and reports them
    // unreachable: proof the URL arrived (the old failure never attempted a request).
    assert.match(text, /domain-loopback|probes failed to complete/);
  });

  it('control: the same module with no URL is not checked, never a pass', async () => {
    const result = new TestResult('wpVersionLeak');
    await new WpVersionLeak().run(result, Object.create(new GateTestConfig(process.cwd())));
    assert.match(JSON.stringify(result.toJSON()), /no site URL was provided/);
  });
});
