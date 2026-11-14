/**
 * WP probe precision, part 3 — classifier order, signature hardening,
 * truncation notices, redirect target, interstitial rule, high-value HTML.
 *
 * Mutation pinned: moving the "same type as the catch-all" check BEFORE the
 * content-signature check in classifyProbe (src/modules/wp-probe-judge.js)
 * left every earlier test green while a real file served as text/html on a
 * text/html catch-all went silently quiet. The first suite fails under it.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const path = require('path');

const WpExposedFiles = require('../src/modules/wp-exposed-files');
const WpBackupValidation = require('../src/modules/wp-backup-validation');
const WpVersionLeak = require('../src/modules/wp-version-leak');
const { notCheckedVerdict } = require('../src/core/not-checked');
const { makeTempDir } = require('./helpers/tmp-dir');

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
    projectRoot: makeTempDir('gt-wp-ord-'), targetUrl: url, [key]: { url, timeoutMs: 3000 },
  });
  return result.checks;
}
const names = (checks, prefix) => checks.filter((c) => c.passed === false && c.name.startsWith(prefix)).map((c) => c.name);
const find = (checks, name) => checks.find((c) => c.name === name);

const shell = (url, pad = 0) => `<!doctype html><html><head><title>App ${url}</title></head><body><div id="root"></div><!-- ${'x'.repeat(pad)} --></body></html>`;
const varyingPad = (url) => 40 + ((url.length * 53) % 260);

describe('classifier order: a signature is judged before "same type as the catch-all"', () => {
  let server;
  before(async () => {
    const real = {
      '/.git/config': '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = git@example.com:x/y.git\n',
      '/wp-config.php.bak': "<?php\ndefine('DB_PASSWORD', 'hunter2');\ndefine('DB_NAME', 'wp');\n",
    };
    // text/html catch-all that ALSO serves two real files, as text/html (a misconfigured server).
    server = await listen((req, res) => (real[req.url]
      ? send(res, 200, real[req.url], 'text/html')
      : send(res, 200, shell(req.url, varyingPad(req.url)), 'text/html')));
  });
  after(() => server.close());

  it('CONTROL: a real .git/config and a define( wp-config backup served as text/html are EXPOSED, and only those', async () => {
    const checks = await scan(WpExposedFiles, 'wpExposedFiles', urlOf(server));
    assert.deepEqual(
      names(checks, 'wp-exposed-files:').sort(),
      ['wp-exposed-files:found:.git/config', 'wp-exposed-files:found:wp-config.php.bak']
    );
    assert.equal(find(checks, 'wp-exposed-files:found:.git/config').severity, 'error');
  });
});

describe('signature hardening: a signature the catch-all itself satisfies proves nothing', () => {
  let echoHtml;
  let setText;
  before(async () => {
    echoHtml = await listen((req, res) => send(res, 200,
      `<!doctype html><html><head><title>Docs</title></head><body><pre>define('DB_NAME', 'x'); $table_prefix = 'wp_'; // ${req.url}</pre></body></html>`, 'text/html'));
    setText = await listen((req, res) => send(res, 200,
      `-- sample: SET NAMES utf8; CREATE TABLE t (id int); ${req.url} ${'.'.repeat(varyingPad(req.url))}`, 'text/plain'));
  });
  after(() => { echoHtml.close(); setText.close(); });

  it('LOOK-ALIKE: a catch-all that echoes define( / DB_NAME / $table_prefix yields no EXPOSED finding', async () => {
    const checks = await scan(WpExposedFiles, 'wpExposedFiles', urlOf(echoHtml));
    assert.deepEqual(names(checks, 'wp-exposed-files:'), []);
  });

  it('LOOK-ALIKE: a varying plain-text catch-all that mentions SET NAMES / CREATE TABLE yields no EXPOSED backup', async () => {
    const checks = await scan(WpBackupValidation, 'wpBackupValidation', urlOf(setText));
    assert.deepEqual(names(checks, 'wp-backup:'), []);
  });
});

describe('filesystem mode says when it stopped early', () => {
  const mk = (dir, rel) => fs.mkdirSync(path.join(dir, rel), { recursive: true });
  async function run(dir) {
    const result = makeResult();
    await new WpExposedFiles().run(result, { projectRoot: dir });
    return result.checks;
  }

  it('CONTROL: directories beyond the depth bound are reported NOT CHECKED, with a count', async () => {
    const dir = makeTempDir('gt-wp-deep-');
    mk(dir, 'a/b/c'); mk(dir, 'a/b/d');
    const checks = await run(dir);
    const c = find(checks, 'wp-exposed-files:fs-not-checked');
    assert.ok(c && c.notChecked === true);
    assert.match(c.message, /2 deeper directories were beyond the depth bound/);
  });

  it('CONTROL: the directory cap is reported NOT CHECKED', async () => {
    const dir = makeTempDir('gt-wp-cap-');
    for (let i = 0; i < 230; i += 1) mk(dir, `d${i}`);
    const checks = await run(dir);
    const c = find(checks, 'wp-exposed-files:fs-not-checked');
    assert.ok(c && c.notChecked === true);
    assert.match(c.message, /200-directory cap/);
    assert.equal(notCheckedVerdict(checks), null, 'summary carries evidence, so the module is not wholly skipped');
  });

  it('LOOK-ALIKE: a small tree fully covered has no truncation notice', async () => {
    const dir = makeTempDir('gt-wp-small-');
    mk(dir, 'a/b');
    assert.equal(find(await run(dir), 'wp-exposed-files:fs-not-checked'), undefined);
  });
});

describe('redirect-everything NOT CHECKED names the target', () => {
  let server;
  before(async () => { server = await listen((req, res) => send(res, 302, '', 'text/plain', { Location: '/home/?utm=1#frag' })); });
  after(() => server.close());

  it('says where to scan, without the query string', async () => {
    for (const [Mod, name, id] of [[WpExposedFiles, 'wpExposedFiles', 'wp-exposed-files:summary'], [WpBackupValidation, 'wpBackupValidation', 'wp-backup:summary']]) {
      const s = find(await scan(Mod, name, urlOf(server)), id);
      assert.ok(s.notChecked === true);
      assert.ok(s.message.includes(`${urlOf(server)}/home/`), s.message);
      assert.match(s.message, /scan http/);
      assert.doesNotMatch(s.message, /utm|frag/);
    }
  });
});

describe('a 2xx interstitial needs a challenge title AND a challenge marker (or the header)', () => {
  const servers = {};
  const home = (title, extra = '') => `<!doctype html><html><head><title>${title}</title><meta name="generator" content="WordPress 5.0.1"></head><body>${extra}<p>hello</p></body></html>`;
  before(async () => {
    servers.blog = await listen((req, res) => send(res, 200, home('Are you human? — a blog post'), 'text/html'));
    servers.article = await listen((req, res) => send(res, 200, home('How Cloudflare works', '<code>window._cf_chl_opt = {}; cf_chl_opt</code>'), 'text/html'));
    servers.real = await listen((req, res) => send(res, 200,
      '<!doctype html><html><head><title>Just a moment...</title></head><body><script>window._cf_chl_opt={}</script></body></html>', 'text/html'));
    servers.header = await listen((req, res) => send(res, 200, '<html><body>hold on</body></html>', 'text/html', { 'cf-mitigated': 'challenge' }));
  });
  after(() => Object.values(servers).forEach((s) => s.close()));

  it('LOOK-ALIKE: a small page titled "Are you human?" and an article quoting cf_chl_opt are judged (version found)', async () => {
    for (const k of ['blog', 'article']) {
      const checks = await scan(WpVersionLeak, 'wpVersionLeak', urlOf(servers[k]));
      assert.ok(find(checks, 'wp-version-leak:meta-generator'), `${k}: the leaked version must be reported`);
    }
  });

  it('CONTROL: a real title+marker interstitial, and a cf-mitigated: challenge header, are NOT CHECKED', async () => {
    // Version-leak's fetch carries no headers, so the header case runs through the prefix probe.
    const real = await scan(WpVersionLeak, 'wpVersionLeak', urlOf(servers.real));
    assert.equal(notCheckedVerdict(real).kind, 'not_checked', 'real');
    const header = await scan(WpExposedFiles, 'wpExposedFiles', urlOf(servers.header));
    assert.equal(notCheckedVerdict(header).kind, 'not_checked', 'header');
  });
});

describe('a high-value path that differs materially from a varying-HTML catch-all is surfaced, not silent', () => {
  let catchAll;
  let withFiles;
  const LOG = `${'2024-01-01 worker restarted after crash; see details below. '.repeat(20)}`;
  before(async () => {
    catchAll = await listen((req, res) => send(res, 200, shell(req.url, varyingPad(req.url)), 'text/html'));
    withFiles = await listen((req, res) => {
      if (req.url === '/debug.log') return send(res, 200, LOG, 'text/html');
      if (req.url === '/.env') return send(res, 200, `${'just some words and nothing else here. '.repeat(30)}`, 'text/html');
      return send(res, 200, shell(req.url, varyingPad(req.url)), 'text/html');
    });
  });
  after(() => { catchAll.close(); withFiles.close(); });

  it('LOOK-ALIKE (zero noise): a varying-HTML catch-all produces no finding of any kind', async () => {
    assert.deepEqual(names(await scan(WpExposedFiles, 'wpExposedFiles', urlOf(catchAll)), 'wp-exposed-files:'), []);
    assert.deepEqual(names(await scan(WpBackupValidation, 'wpBackupValidation', urlOf(catchAll)), 'wp-backup:'), []);
  });

  it('CONTROL: debug.log and .env served as text/html with unrecognised content are UNVERIFIED warnings, nothing else', async () => {
    const checks = await scan(WpExposedFiles, 'wpExposedFiles', urlOf(withFiles));
    assert.deepEqual(names(checks, 'wp-exposed-files:').sort(), ['wp-exposed-files:unverified:.env', 'wp-exposed-files:unverified:debug.log']);
    assert.equal(find(checks, 'wp-exposed-files:unverified:debug.log').severity, 'warning');
  });
});
