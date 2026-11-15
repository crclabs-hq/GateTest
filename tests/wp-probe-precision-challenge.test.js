/**
 * WP probe precision, part 2 — a challenge is a CHALLENGE, not a mention.
 *
 * Review of e1cbf139 found `captcha` / "are you human" in the block-page regex
 * applied to any 200 page: a site with a reCAPTCHA widget was read as a bot
 * block, so wpVersionLeak never reported a leaked version and wpAdminProtection
 * could not judge a login page that carries the very hardening it looks for.
 *
 *   judged   200 page with a recaptcha widget / the words "captcha", "are you human"
 *   blocked  a 403 block page; a short 200 interstitial ("Just a moment...")
 *
 * Also pins: redirect-everything sites are NOT CHECKED, a varying plain-text
 * catch-all is quiet, and the common real exposures keep error severity.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const path = require('path');

const WpExposedFiles = require('../src/modules/wp-exposed-files');
const WpBackupValidation = require('../src/modules/wp-backup-validation');
const WpAdminProtection = require('../src/modules/wp-admin-protection');
const WpVersionLeak = require('../src/modules/wp-version-leak');
const { notCheckedVerdict } = require('../src/core/not-checked');
const { makeTempDir } = require('./helpers/tmp-dir');

const WIDGET = '<script src="https://www.google.com/recaptcha/api.js"></script><div class="g-recaptcha" data-sitekey="k"></div>'
  + '<p>Please complete the captcha. Are you human? Prove you are not a robot.</p>';
const HOME = `<!doctype html><html><head><title>Acme Plumbing</title><meta name="generator" content="WordPress 4.1.2"></head><body>${WIDGET}${'<p>filler</p>'.repeat(50)}</body></html>`;
const INTERSTITIAL = '<!doctype html><html><head><title>Just a moment...</title></head><body>Checking your browser before accessing the site.</body></html>';
const BLOCK_403 = '<html><head><title>Attention Required! | Cloudflare</title></head><body>Sorry, you have been blocked</body></html>';

function send(res, status, body, type, headers = {}) {
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body, 'latin1'), ...headers });
  res.end(Buffer.from(body, 'latin1'));
}
const listen = (handler) => new Promise((resolve) => {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1', () => resolve(server));
});
const urlOf = (s) => `http://127.0.0.1:${s.address().port}`;
const makeResult = () => ({ checks: [], addCheck(name, passed, meta = {}) { this.checks.push({ name, passed, ...meta }); } });

async function scan(ModuleClass, key, url) {
  const result = makeResult();
  await Object.assign(new ModuleClass(), { hosted: false }).run(result, {
    projectRoot: makeTempDir('gt-wp-chal-'), targetUrl: url, [key]: { url, timeoutMs: 3000 },
  });
  return result.checks;
}
const names = (checks, prefix) => checks.filter((c) => c.passed === false && c.name.startsWith(prefix)).map((c) => c.name);
const find = (checks, name) => checks.find((c) => c.name === name);

describe('a challenge is not a mention of the word captcha', () => {
  const servers = {};
  before(async () => {
    servers.widget = await listen((req, res) => {
      if (req.url === '/wp-login.php') return send(res, 200, `<form id="loginform">Lost your password</form>${WIDGET}`, 'text/html');
      if (req.url === '/') return send(res, 200, HOME, 'text/html');
      return send(res, 404, 'Not Found', 'text/plain');
    });
    servers.plainLogin = await listen((req, res) => {
      if (req.url === '/wp-login.php') return send(res, 200, '<form id="loginform">Lost your password</form>', 'text/html');
      return send(res, 404, 'Not Found', 'text/plain');
    });
    servers.interstitial = await listen((req, res) => send(res, 200, INTERSTITIAL, 'text/html'));
    servers.block403 = await listen((req, res) => send(res, 403, BLOCK_403, 'text/html'));
  });
  after(() => Object.values(servers).forEach((s) => s.close()));

  it('CONTROL: a 200 homepage with a recaptcha widget and a generator tag is judged, and the version is reported', async () => {
    const checks = await scan(WpVersionLeak, 'wpVersionLeak', urlOf(servers.widget));
    const hit = find(checks, 'wp-version-leak:meta-generator');
    assert.ok(hit, 'the leaked version must still be found');
    assert.match(hit.message, /4\.1\.2/);
    assert.equal(find(checks, 'wp-version-leak:homepage-fetch'), undefined, 'the page was not read as a block');
  });

  it('CONTROL: wpBackupValidation reads the same homepage (not "unusable")', async () => {
    const checks = await scan(WpBackupValidation, 'wpBackupValidation', urlOf(servers.widget));
    assert.equal(find(checks, 'wp-backup:homepage-unusable'), undefined);
    assert.ok(find(checks, 'wp-backup:plugin-not-visible'));
  });

  it('a login page carrying a CAPTCHA widget is judged and counts as a hardening marker; a plain one still warns', async () => {
    const withWidget = await scan(WpAdminProtection, 'wpAdminProtection', urlOf(servers.widget));
    assert.equal(find(withWidget, 'wp-admin-protection:login-unhardened'), undefined, 'a captcha on the form is hardening');
    assert.doesNotMatch(find(withWidget, 'wp-admin-protection:summary').message, /NOT CHECKED/);
    const plain = await scan(WpAdminProtection, 'wpAdminProtection', urlOf(servers.plainLogin));
    assert.equal(find(plain, 'wp-admin-protection:login-unhardened').severity, 'warning');
  });

  it('a real 403 block page and a real short 200 interstitial are NOT CHECKED', async () => {
    for (const key of ['block403', 'interstitial']) {
      for (const [Mod, name, id] of [
        [WpExposedFiles, 'wpExposedFiles', 'wp-exposed-files:summary'],
        [WpBackupValidation, 'wpBackupValidation', 'wp-backup:summary'],
        [WpVersionLeak, 'wpVersionLeak', 'wp-version-leak:summary'],
      ]) {
        const checks = await scan(Mod, name, urlOf(servers[key]));
        const s = find(checks, id);
        assert.ok(s && s.notChecked === true, `${name} on ${key}`);
        assert.equal(notCheckedVerdict(checks).kind, 'not_checked');
      }
    }
  });
});

describe('redirect-everything sites were not inspected', () => {
  let redirectAll;
  let partial;
  before(async () => {
    redirectAll = await listen((req, res) => send(res, 301, '', 'text/plain', { Location: '/home' }));
    partial = await listen((req, res) => (req.url === '/backup.zip'
      ? send(res, 301, '', 'text/plain', { Location: '/home' }) : send(res, 404, 'Not Found', 'text/plain')));
  });
  after(() => { redirectAll.close(); partial.close(); });

  it('LOOK-ALIKE: 301 on every path is NOT CHECKED with the reason, never "0 exposure(s) found"', async () => {
    for (const [Mod, name, id] of [[WpExposedFiles, 'wpExposedFiles', 'wp-exposed-files:summary'], [WpBackupValidation, 'wpBackupValidation', 'wp-backup:summary']]) {
      const checks = await scan(Mod, name, urlOf(redirectAll));
      const s = find(checks, id);
      assert.ok(s.notChecked === true, name);
      assert.match(s.message, /redirect/);
      assert.doesNotMatch(s.message, /0 exposure\(s\) found/);
      assert.equal(notCheckedVerdict(checks).kind, 'not_checked');
    }
  });

  it('CONTROL: a hard-404 site with one redirecting path is still a real, checked result', async () => {
    const checks = await scan(WpExposedFiles, 'wpExposedFiles', urlOf(partial));
    const s = find(checks, 'wp-exposed-files:summary');
    assert.ok(!s.notChecked);
    assert.match(s.message, /0 exposure\(s\) found/);
  });
});

describe('a varying plain-text catch-all is quiet; common real exposures keep error severity', () => {
  let catchAll;
  let real;
  const REAL = {
    '/.env': ['export APP_KEY=base64:abc\nexport DB_PASSWORD=hunter2\n', 'text/plain'],
    '/wp-config.php.bak': ["<?php\n$table_prefix = 'wp_';\n// DB_NAME is wordpress\n", 'text/plain'],
    '/wp-content/backup.sql': ['-- MySQL dump 10.13  Distrib 8.0\n--\n-- Host: localhost    Database: wp\n/*!40101 SET NAMES utf8 */;\nSET @OLD_UNIQUE_CHECKS=0;\n', 'text/plain'],
  };
  before(async () => {
    // Plain text for every path, and the length varies hugely with the path.
    catchAll = await listen((req, res) => send(res, 200, `nothing here: ${req.url} ${'.'.repeat((req.url.length * 97) % 1500)}`, 'text/plain'));
    real = await listen((req, res) => {
      const hit = REAL[req.url];
      return hit ? send(res, 200, hit[0], hit[1]) : send(res, 404, 'Not Found', 'text/plain');
    });
  });
  after(() => { catchAll.close(); real.close(); });

  it('LOOK-ALIKE: no UNVERIFIED warnings and no exposures on a varying plain-text catch-all', async () => {
    const checks = await scan(WpExposedFiles, 'wpExposedFiles', urlOf(catchAll));
    assert.deepEqual(names(checks, 'wp-exposed-files:'), []);
    const backups = await scan(WpBackupValidation, 'wpBackupValidation', urlOf(catchAll));
    assert.deepEqual(names(backups, 'wp-backup:'), []);
  });

  it('CONTROL: export-style .env, a wp-config backup without define(, and a comment/SET-only SQL head are errors', async () => {
    const checks = await scan(WpExposedFiles, 'wpExposedFiles', urlOf(real));
    for (const p of ['.env', 'wp-config.php.bak', 'wp-content/backup.sql']) {
      const hit = find(checks, `wp-exposed-files:found:${p}`);
      assert.ok(hit, `${p}: ${names(checks, 'wp-exposed-files:').join(', ')}`);
      assert.equal(hit.severity, 'error');
    }
  });
});

describe('wpExposedFiles filesystem mode — subfolders to a small depth', () => {
  const touch = (dir, rel) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), 'x'); };
  async function scanDir(dir) {
    const result = makeResult();
    await new WpExposedFiles().run(result, { projectRoot: dir });
    return names(result.checks, 'wp-exposed-files:');
  }

  it('CONTROL: a config backup one or two folders down is found; three down is out of bounds', async () => {
    const dir = makeTempDir('gt-wp-depth-');
    touch(dir, 'public_html/wp-config.php.bak');
    touch(dir, 'a/b/wp-config.php.save');
    touch(dir, 'a/b/c/wp-config.php~');
    assert.deepEqual(
      (await scanDir(dir)).sort(),
      ['wp-exposed-files:fs:a/b/wp-config.php.save', 'wp-exposed-files:fs:public_html/wp-config.php.bak']
    );
  });

  it('LOOK-ALIKE: dependency and dot directories are not searched', async () => {
    const dir = makeTempDir('gt-wp-skip-');
    touch(dir, 'node_modules/x/wp-config.php.bak');
    touch(dir, '.cache/wp-config.php.bak');
    assert.deepEqual(await scanDir(dir), []);
  });
});
