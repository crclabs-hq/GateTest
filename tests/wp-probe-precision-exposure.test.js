/**
 * WP probe precision — control pairs against a REAL local HTTP server.
 *
 * Measured (audit, 2026-11-13): a catch-all-200 site (SPA, headless front end,
 * maintenance page) produced 26 "EXPOSED wp-config.php.bak"-style errors from
 * wpExposedFiles and 14 "EXPOSED BACKUP" errors from wpBackupValidation,
 * because any 2xx counted as exposed. Each rule below has the real line that
 * fires and the look-alike beside it that must stay quiet or say NOT CHECKED.
 *
 *   exposure   real file served           -> found      | catch-all 200, WAF block -> quiet / NOT CHECKED
 *   usernames  real /author/admin/ page    -> confirmed  | catch-all 200            -> quiet
 *   admin      auth cookie w/o HttpOnly    -> finding    | core's wordpress_test_cookie, no marker -> warning only
 *   checkout   web root with composer.json -> reported   | plain checkout (.git, composer.json) -> quiet
 *   no URL     every module                -> NOT CHECKED, never a passed "skipped"
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const path = require('path');

const WpExposedFiles = require('../src/modules/wp-exposed-files');
const WpBackupValidation = require('../src/modules/wp-backup-validation');
const WpUserEnumerate = require('../src/modules/wp-user-enumerate');
const WpAdminProtection = require('../src/modules/wp-admin-protection');
const WpVersionLeak = require('../src/modules/wp-version-leak');
const WpXmlrpcExposed = require('../src/modules/wp-xmlrpc-exposed');
const { notCheckedVerdict } = require('../src/core/not-checked');
const { makeTempDir } = require('./helpers/tmp-dir');

const SPA = '<!doctype html><html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>';
const CHALLENGE = '<!doctype html><html><head><title>Just a moment...</title></head><body>Checking your browser before accessing</body></html>';

function send(res, status, body, type, headers = {}) {
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body, 'latin1'), ...headers });
  res.end(Buffer.from(body, 'latin1'));
}
function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}
const urlOf = (server) => `http://127.0.0.1:${server.address().port}`;

// The real files a careless deploy leaves behind.
const REAL = {
  '/wp-config.php.bak': ["<?php\ndefine('DB_PASSWORD', 'hunter2');", 'text/plain'],
  '/backup.sql': ['-- MySQL dump 10.13\nCREATE TABLE wp_users (id int);', 'application/sql'],
  '/wp-content/backup.sql': ['-- MySQL dump 10.13\nCREATE TABLE wp_users (id int);', 'application/sql'],
  '/backup.zip': ['PK\x03\x04\x14\x00\x00\x00', 'application/zip'],
  '/.git/HEAD': ['ref: refs/heads/main\n', 'text/plain'],
  '/.env': ['DB_PASSWORD=hunter2\nAPP_KEY=abc\n', 'text/plain'],
  '/wp-content/updraft/': ['<html><head><title>Index of /wp-content/updraft</title></head></html>', 'text/html'],
};

/** Hard 404 for everything except the real files. */
function realExposureHandler(req, res) {
  const hit = REAL[req.url.split('?')[0]];
  if (hit) return send(res, 200, hit[0], hit[1]);
  return send(res, 404, 'Not Found', 'text/plain');
}
/** Catch-all: the SPA shell for EVERY path, echoing the path so no two bodies are byte-identical. */
function catchAllHandler(req, res) {
  return send(res, 200, SPA.replace('</body>', `<!-- ${req.url} --></body>`), 'text/html');
}
/** Catch-all shell, but a real .env and SQL dump are also served: the real ones must still fire. */
function catchAllWithRealHandler(req, res) {
  const url = req.url.split('?')[0];
  if (url === '/.env' || url === '/backup.sql') return send(res, 200, REAL[url][0], REAL[url][1]);
  return catchAllHandler(req, res);
}
/** Hard 404, but one path answers 200 HTML that is not the file it names. */
function unclassifiedHandler(req, res) {
  if (req.url === '/backup.zip') return send(res, 200, '<html><body>Download our brochure</body></html>', 'text/html');
  return send(res, 404, 'Not Found', 'text/plain');
}
/** Bot protection: every path is a challenge page. */
const wafHandler = (req, res) => send(res, 403, CHALLENGE, 'text/html');
const rateLimitHandler = (req, res) => send(res, 429, 'Too Many Requests', 'text/plain');

function makeResult() {
  return { checks: [], addCheck(name, passed, meta = {}) { this.checks.push({ name, passed, ...meta }); } };
}
async function scan(ModuleClass, key, url) {
  const result = makeResult();
  const moduleConfig = url ? { url, timeoutMs: 3000 } : {};
  await Object.assign(new ModuleClass(), { hosted: false }).run(result, {
    projectRoot: makeTempDir('gt-wp-prec-'), targetUrl: url, [key]: moduleConfig,
  });
  return result.checks;
}
const names = (checks, prefix) => checks.filter((c) => c.passed === false && c.name.startsWith(prefix)).map((c) => c.name);
const summary = (checks, name) => (checks.find((c) => c.name === name) || {}).message || '';

describe('wpExposedFiles / wpBackupValidation — a 2xx is not an exposure', () => {
  const servers = {};
  before(async () => {
    servers.real = await listen(realExposureHandler);
    servers.catchAll = await listen(catchAllHandler);
    servers.mixed = await listen(catchAllWithRealHandler);
    servers.unclassified = await listen(unclassifiedHandler);
    servers.waf = await listen(wafHandler);
    servers.limited = await listen(rateLimitHandler);
  });
  after(() => Object.values(servers).forEach((s) => s.close()));

  it('CONTROL: real files with real content fire as errors', async () => {
    const files = await scan(WpExposedFiles, 'wpExposedFiles', urlOf(servers.real));
    const found = names(files, 'wp-exposed-files:found:');
    for (const p of ['wp-config.php.bak', 'wp-content/backup.sql', 'backup.zip', '.git/HEAD', '.env']) {
      assert.ok(found.includes(`wp-exposed-files:found:${p}`), `${p} is a real exposure: ${found.join(', ')}`);
    }
    assert.equal(files.find((c) => c.name === 'wp-exposed-files:found:wp-config.php.bak').severity, 'error');
    const backups = await scan(WpBackupValidation, 'wpBackupValidation', urlOf(servers.real));
    const exposed = names(backups, 'wp-backup:exposed:');
    for (const p of ['backup.sql', 'backup.zip', 'wp-content/updraft/']) {
      assert.ok(exposed.includes(`wp-backup:exposed:${p}`), `${p} is a real exposed backup: ${exposed.join(', ')}`);
    }
  });

  it('LOOK-ALIKE: a catch-all 200 site produces zero exposure findings (was 26 + 14 errors)', async () => {
    const files = await scan(WpExposedFiles, 'wpExposedFiles', urlOf(servers.catchAll));
    assert.deepEqual(names(files, 'wp-exposed-files:'), [], 'every path answered the SPA shell');
    assert.match(summary(files, 'wp-exposed-files:summary'), /0 exposure\(s\) found/);
    assert.match(summary(files, 'wp-exposed-files:summary'), /catch-all/);
    const backups = await scan(WpBackupValidation, 'wpBackupValidation', urlOf(servers.catchAll));
    assert.deepEqual(names(backups, 'wp-backup:'), []);
  });

  it('CONTROL: behind a catch-all, a real .env and SQL dump still fire and nothing else does', async () => {
    const files = await scan(WpExposedFiles, 'wpExposedFiles', urlOf(servers.mixed));
    assert.deepEqual(
      names(files, 'wp-exposed-files:').sort(),
      ['wp-exposed-files:found:.env'],
      'the SPA shell must not hide a real .env, and must not be flagged itself'
    );
    const backups = await scan(WpBackupValidation, 'wpBackupValidation', urlOf(servers.mixed));
    assert.deepEqual(names(backups, 'wp-backup:'), ['wp-backup:exposed:backup.sql']);
  });

  it('a 2xx that cannot be classified is an unverified WARNING, never an error', async () => {
    const backups = await scan(WpBackupValidation, 'wpBackupValidation', urlOf(servers.unclassified));
    const hit = backups.find((c) => c.name === 'wp-backup:unverified:backup.zip');
    assert.ok(hit, 'HTML where a zip should be is reported, not silently passed');
    assert.equal(hit.severity, 'warning');
    assert.match(hit.message, /not confirmed as exposed/);
    assert.deepEqual(names(backups, 'wp-backup:exposed:'), []);
    const files = await scan(WpExposedFiles, 'wpExposedFiles', urlOf(servers.unclassified));
    const f = files.find((c) => c.name === 'wp-exposed-files:unverified:backup.zip');
    assert.ok(f);
    assert.equal(f.severity, 'warning');
    assert.deepEqual(names(files, 'wp-exposed-files:found:'), []);
  });

  it('a WAF block page and a 429 are NOT CHECKED with the reason, never clean', async () => {
    for (const key of ['waf', 'limited']) {
      for (const [Mod, name, sum] of [
        [WpExposedFiles, 'wpExposedFiles', 'wp-exposed-files:summary'],
        [WpBackupValidation, 'wpBackupValidation', 'wp-backup:summary'],
      ]) {
        const checks = await scan(Mod, name, urlOf(servers[key]));
        const s = checks.find((c) => c.name === sum);
        assert.ok(s && s.notChecked === true, `${name} on ${key}: flagged for the verdict`);
        assert.match(s.message, /NOT CHECKED/);
        assert.match(s.message, /not a clean result/);
        assert.doesNotMatch(s.message, /0 exposure\(s\) found/);
        assert.equal(notCheckedVerdict(checks).kind, 'not_checked', `${name} on ${key}: the module is filed not-checked`);
      }
    }
  });
});

describe('wpUserEnumerate — a catch-all page is not a confirmed username', () => {
  const servers = {};
  before(async () => {
    servers.catchAll = await listen((req, res) => send(res, 200, SPA.replace('</body>', `<!-- ${req.url} --></body>`), 'text/html'));
    servers.real = await listen((req, res) => {
      if (req.url === '/author/admin/') return send(res, 200, '<html><body><h1>Posts by admin</h1>' + 'x'.repeat(900) + '</body></html>', 'text/html');
      return send(res, 404, 'Not Found', 'text/plain');
    });
    servers.waf = await listen(wafHandler);
  });
  after(() => Object.values(servers).forEach((s) => s.close()));

  it('CONTROL: a real /author/admin/ behind a hard 404 is confirmed', async () => {
    const checks = await scan(WpUserEnumerate, 'wpUserEnumerate', urlOf(servers.real));
    assert.deepEqual(names(checks, 'wp-user-enum:'), ['wp-user-enum:common-usernames']);
    assert.match(checks.find((c) => c.name === 'wp-user-enum:common-usernames').message, /admin/);
  });

  it('LOOK-ALIKE: the same 200 for every /author/<x>/ confirms nothing', async () => {
    const checks = await scan(WpUserEnumerate, 'wpUserEnumerate', urlOf(servers.catchAll));
    assert.deepEqual(names(checks, 'wp-user-enum:'), []);
    assert.match(summary(checks, 'wp-user-enum:summary'), /no username leaks/);
  });

  it('a bot-protection challenge is NOT CHECKED', async () => {
    const checks = await scan(WpUserEnumerate, 'wpUserEnumerate', urlOf(servers.waf));
    const s = checks.find((c) => c.name === 'wp-user-enum:summary');
    assert.equal(s.notChecked, true);
    assert.match(s.message, /NOT CHECKED/);
    assert.equal(notCheckedVerdict(checks).kind, 'not_checked');
  });
});

describe('wpAdminProtection — absence of a visible marker is not a defect; core cookies are not judged', () => {
  const servers = {};
  const loginHandler = (cookies) => (req, res) => {
    // The control probe's address does not exist: 404, as on a real WordPress site (a login redirect for every path is a catch-all).
    if (/gt-baseline-/.test(req.url)) return send(res, 404, 'nf', 'text/plain');
    if (req.url === '/wp-login.php') {
      return send(res, 200, '<form id="loginform">Lost your password</form>', 'text/html', { 'Set-Cookie': cookies });
    }
    return send(res, 302, '', 'text/plain', { Location: '/wp-login.php' });
  };
  before(async () => {
    servers.testCookie = await listen(loginHandler(['wordpress_test_cookie=WP%20Cookie%20check; path=/']));
    servers.authCookie = await listen(loginHandler(['wordpress_test_cookie=WP; path=/', 'wordpress_logged_in_abc=u|1|x; path=/']));
    servers.hardenedCookie = await listen(loginHandler(['wordpress_logged_in_abc=u; path=/; HttpOnly; Secure']));
  });
  after(() => Object.values(servers).forEach((s) => s.close()));

  it('LOOK-ALIKE: a stock WordPress login (test cookie, no marker) is a warning worded "from outside", with no cookie finding', async () => {
    const checks = await scan(WpAdminProtection, 'wpAdminProtection', urlOf(servers.testCookie));
    const hit = checks.find((c) => c.name === 'wp-admin-protection:login-unhardened');
    assert.ok(hit);
    assert.equal(hit.severity, 'warning', 'was an error');
    assert.match(hit.message, /from outside/);
    assert.equal(checks.filter((c) => c.passed === false && c.severity === 'error').length, 0);
    assert.equal(checks.find((c) => c.name === 'wp-admin-protection:cookie-not-httponly'), undefined,
      'wordpress_test_cookie is set without HttpOnly by core on every site');
  });

  it('CONTROL: an auth cookie without HttpOnly still fires (even when it is not the last Set-Cookie)', async () => {
    const checks = await scan(WpAdminProtection, 'wpAdminProtection', urlOf(servers.authCookie));
    const hit = checks.find((c) => c.name === 'wp-admin-protection:cookie-not-httponly');
    assert.ok(hit, 'wordpress_logged_in_* is an auth cookie');
    assert.match(hit.message, /wordpress_logged_in_abc/);
  });

  it('CONTROL: a hardened auth cookie raises no cookie finding', async () => {
    const checks = await scan(WpAdminProtection, 'wpAdminProtection', urlOf(servers.hardenedCookie));
    assert.equal(checks.find((c) => c.name === 'wp-admin-protection:cookie-not-httponly'), undefined);
  });
});

describe('probes blocked by bot protection are NOT CHECKED (version leak, xmlrpc)', () => {
  let waf;
  before(async () => { waf = await listen((req, res) => send(res, 200, CHALLENGE, 'text/html')); });
  after(() => waf.close());

  it('wpVersionLeak and wpXmlrpcExposed do not call a challenge page clean', async () => {
    for (const [Mod, key, id] of [[WpVersionLeak, 'wpVersionLeak', 'wp-version-leak:summary'], [WpXmlrpcExposed, 'wpXmlrpcExposed', 'wp-xmlrpc:not-checked']]) {
      const checks = await scan(Mod, key, urlOf(waf));
      const s = checks.find((c) => c.name === id);
      assert.ok(s && s.notChecked === true, `${key}: ${JSON.stringify(checks.map((c) => c.name))}`);
      assert.match(s.message, /NOT CHECKED/);
      assert.equal(notCheckedVerdict(checks).kind, 'not_checked');
    }
  });
});

describe('no URL is NOT CHECKED, never a passed "skipped"', () => {
  const CASES = [
    [WpBackupValidation, 'wpBackupValidation', 'wp-backup:no-url'],
    [WpUserEnumerate, 'wpUserEnumerate', 'wp-user-enum:no-url'],
    [WpAdminProtection, 'wpAdminProtection', 'wp-admin-protection:no-url'],
    [WpVersionLeak, 'wpVersionLeak', 'wp-version-leak:no-url'],
    [WpXmlrpcExposed, 'wpXmlrpcExposed', 'wp-xmlrpc:no-url'],
  ];
  for (const [Mod, key, id] of CASES) {
    it(`${key} without a URL is filed not_checked`, async () => {
      const checks = await scan(Mod, key, undefined);
      const c = checks.find((x) => x.name === id);
      assert.ok(c && c.notChecked === true);
      assert.match(c.message, /NOT CHECKED/);
      assert.doesNotMatch(c.message, /skipped/);
      assert.equal(notCheckedVerdict(checks).kind, 'not_checked');
    });
  }
});

describe('wpExposedFiles filesystem mode — a repository checkout is not a web root', () => {
  const touch = (dir, rel, body = 'x') => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  };
  async function scanDir(dir) {
    const result = makeResult();
    await new WpExposedFiles().run(result, { projectRoot: dir });
    return names(result.checks, 'wp-exposed-files:');
  }

  it('LOOK-ALIKE: a plain checkout with its own .git, composer.json, package.json and .DS_Store is quiet', async () => {
    const dir = makeTempDir('gt-wp-checkout-');
    for (const f of ['.git/HEAD', '.git/config', 'composer.json', 'composer.lock', 'package.json', '.DS_Store']) touch(dir, f);
    assert.deepEqual(await scanDir(dir), []);
  });

  it('CONTROL: a deployable WordPress web root reports composer.json / package.json / .DS_Store, but never its own .git', async () => {
    const dir = makeTempDir('gt-wp-webroot-');
    touch(dir, 'wp-load.php');
    fs.mkdirSync(path.join(dir, 'wp-includes'));
    for (const f of ['.git/HEAD', 'composer.json', 'package.json', '.DS_Store']) touch(dir, f);
    assert.deepEqual(
      (await scanDir(dir)).sort(),
      ['wp-exposed-files:fs:.DS_Store', 'wp-exposed-files:fs:composer.json', 'wp-exposed-files:fs:package.json']
    );
  });

  it('CONTROL: a committed config backup is still flagged in any checkout', async () => {
    const dir = makeTempDir('gt-wp-bak-');
    touch(dir, 'wp-config.php.bak');
    assert.deepEqual(await scanDir(dir), ['wp-exposed-files:fs:wp-config.php.bak']);
  });
});
