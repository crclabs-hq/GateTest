'use strict';

// A website or WordPress scan result never reads as clean when checks did not run (PR 10214, rebuilt on main 2026-11-30).
// Real modules against local sites, through the real result builders. Each rule has its control: a site that was fully
// read still reads clean, and a real finding still reads found.

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { makeTempDir } = require('./helpers/tmp-dir');
const { GateTest } = require('../src/index');
const { resolvePageContent, applyLiveScanConfig } = require('../src/core/live-scan-config');
const { isChallengePage } = require('../src/core/page-content-assess');
const { isNotWordPress, WP_ONLY_MODULES, NOT_WORDPRESS_REASON } = require('../src/core/wp-site');
const { buildWpScanResult } = require('../website/app/wp/wp-scan-state');
const health = require('../website/app/lib/health-score');
const { customerReason } = require('../website/app/lib/not-checked-copy');

const savedExit = process.exitCode;
const servers = [];
after(() => { for (const s of servers) { s.closeAllConnections(); s.close(); } process.exitCode = savedExit; });

const PAGE = `<!doctype html><html><head><title>App</title></head><body><h1>Hello</h1><p>${'word '.repeat(200)}</p></body></html>`;
const WP_HOME = PAGE.replace('</head>', '<link rel="stylesheet" href="/wp-content/themes/x/style.css"></head>');
const html = (r, body, status = 200) => { r.writeHead(status, { 'content-type': 'text/html' }); r.end(body); };
const path = (q) => q.url.split('?')[0];
const DASHBOARD = '<html><head><title>Dashboard</title></head><body><div id="wpadminbar"></div><div id="wpwrap">Dashboard</div></body></html>';
const CF_CHALLENGE = '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><noscript>Enable JavaScript and cookies to continue</noscript><script>window._cf_chl_opt={}</script><script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script></body></html>';
const SG_CHALLENGE = '<html><head><link rel="icon" href="data:;"><meta http-equiv="refresh" content="0;/.well-known/sgcaptcha/?r=%2F&y=ipc:1.2.3.4:1"></head></html>';
const IMPERVA_CHALLENGE = '<html><head><META NAME="robots" CONTENT="noindex,nofollow"><script src="/_Incapsula_Resource?SWJIYLWA=5074a744"></script></head><body></body></html>';
const openAdmin = (q, r, otherwise) => (path(q) === '/' ? html(r, WP_HOME) : path(q) === '/wp-admin/' ? html(r, DASHBOARD) : otherwise());
const SITES = {
  // WordPress with its home-page marks removed: only the probes prove it.
  hardened: (q, r) => {
    if (path(q) === '/wp-login.php') return html(r, '<html><body><form id="loginform"></form></body></html>');
    if (path(q) === '/readme.html') return html(r, '<h1>WordPress</h1> Version 6.4.2');
    if (path(q) === '/license.txt') { r.writeHead(200, { 'content-type': 'text/plain' }); return r.end('WordPress - Web publishing software'); }
    return path(q) === '/' ? html(r, PAGE) : html(r, 'nf', 404);
  },
  // WordPress that leaks nothing: every probe ran and absence means absence.
  cleanWp: (q, r) => (path(q) === '/' ? html(r, WP_HOME) : html(r, 'nf', 404)),
  // WordPress behind a soft-404 that answers every address: its real login page must still be judged.
  softWp: (q, r) => (path(q) === '/wp-login.php' ? html(r, '<form id="loginform"></form>') : html(r, WP_HOME)),
  plain: (q, r) => (path(q) === '/' ? html(r, PAGE) : html(r, 'nf', 404)),
  spa: (q, r) => html(r, PAGE),
  redirect: (q, r) => { if (['/', '/login'].includes(path(q))) return html(r, PAGE); r.writeHead(302, { location: '/login' }); r.end(); },
  waf: (q, r) => (path(q) === '/' ? html(r, WP_HOME) : html(r, 'Forbidden', 403)),
  method405: (q, r) => (path(q) === '/' ? html(r, WP_HOME) : html(r, 'no', 405)),
  // Positive findings main reports must survive whatever the site answers to an impossible address.
  softOpenAdmin: (q, r) => html(r, path(q) === '/wp-admin/' ? DASHBOARD : WP_HOME),
  admin403: (q, r) => openAdmin(q, r, () => html(r, 'Forbidden', 403)),
  admin500: (q, r) => openAdmin(q, r, () => html(r, 'oops', 500)),
  admin405: (q, r) => openAdmin(q, r, () => html(r, 'no', 405)),
  admin429once: (q, r) => openAdmin(q, r, () => html(r, 'nf', (q.socket.server.n = (q.socket.server.n || 0) + 1) === 1 ? 429 : 404)),
  homeRedirect: (q, r) => {
    if (path(q) === '/') return html(r, WP_HOME);
    if (path(q) === '/wp-login.php') return html(r, '<html><head><title>Members</title></head><body><form id="my-login"><input name="user"><input type="password" name="pw"></form></body></html>');
    if (path(q) === '/wp-admin/') return html(r, DASHBOARD);
    r.writeHead(302, { location: '/' }); return r.end();
  },
  softHidden: (q, r) => (path(q) === '/wp-login.php' ? html(r, 'Forbidden', 403) : path(q) === '/wp-admin/' ? html(r, 'Forbidden', 403) : html(r, WP_HOME)),
  files405: (q, r) => {
    const text = { '/wp-config.php.bak': "<?php\ndefine('DB_NAME', 'wp');\ndefine('DB_PASSWORD', 'hunter2-real');\n", '/license.txt': 'WordPress - Web publishing software' }[path(q)];
    if (text) { r.writeHead(200, { 'content-type': 'text/plain' }); return r.end(text); }
    if (path(q) === '/readme.html') return html(r, '<h1>WordPress</h1> Version 6.4.2');
    return path(q) === '/' ? html(r, WP_HOME) : html(r, 'no', 405);
  },
  cfChallenge: (q, r) => html(r, CF_CHALLENGE),
  cfMitigated: (q, r) => { r.writeHead(200, { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }); r.end('<html><head><title>Ein Moment</title></head><body></body></html>'); },
  sgcaptcha: (q, r) => html(r, SG_CHALLENGE, 202),
  imperva: (q, r) => html(r, IMPERVA_CHALLENGE),
  // WordPress proved only by its own answers, nothing to report.
  proven: (q, r) => {
    if (path(q) === '/wp-login.php') { r.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'wordpress_test_cookie=WP; path=/', 'cf-ray': '1' }); return r.end('<form id="loginform"><input name="log"><input name="pwd"><input name="wp-2fa-code"></form>'); }
    return path(q) === '/' ? html(r, PAGE) : html(r, 'nf', 404);
  },
  provenXmlrpc: (q, r) => (path(q) === '/' ? html(r, PAGE) : path(q) === '/xmlrpc.php' && q.method === 'GET' ? html(r, 'XML-RPC server accepts POST requests only.', 405) : html(r, 'nf', 404)),
  provenRest: (q, r) => { if (path(q) !== '/wp-json/wp/v2/users') return path(q) === '/' ? html(r, PAGE) : html(r, 'nf', 404); r.writeHead(401, { 'content-type': 'application/json' }); return r.end('{"code":"rest_user_cannot_view","message":"Sorry, you are not allowed to list users.","data":{"status":401}}'); },
  down: (q) => q.socket.destroy(),
};
const WP_MODULES = [...WP_ONLY_MODULES, 'wpExposedFiles', 'wpMalwarePatterns', 'wpPhpVersionEol'];

async function scan(kind, modules = WP_MODULES) {
  const s = http.createServer(SITES[kind]);
  await new Promise((ok) => s.listen(0, '127.0.0.1', ok));
  servers.push(s);
  const url = `http://127.0.0.1:${s.address().port}`;
  let livePage = null;
  try {
    const res = await fetch(`${url}/`);
    livePage = { url, status: res.status, headers: res.headers, html: await res.text() };
  } catch { /* error-ok — the "down" site: the page could not be fetched */ }
  const gt = new GateTest(makeTempDir('gt-honest-'), { silent: true, hosted: false, trust: 'untrusted' });
  gt.init();
  applyLiveScanConfig(gt, { targetUrl: url, livePage });
  const summary = await gt.runModules(modules);
  return { summary, livePage, r: buildWpScanResult({ summary, fullReport: true, livePage, paused: false }) };
}
const reasons = (r) => Object.fromEntries(r.notChecked.map((n) => [n.module, n.reason]));
const wpFindings = (r) => r.findings.filter((f) => /^wp|wp-login|wp-admin|license\.txt/i.test(`${f.ruleKey} ${f.title}`));

describe('WordPress scan: what the customer reads, per kind of site', () => {
  it('CONTROL a WordPress site that leaks nothing: the path probes ran and passed, nothing found', async () => {
    const { r } = await scan('cleanWp');
    for (const m of ['wpVersionLeak', 'wpXmlrpcExposed', 'wpUserEnumerate', 'wpAdminProtection', 'wpExposedFiles']) assert.ok(!(m in reasons(r)), `${m}: ${reasons(r)[m]}`);
    assert.equal(wpFindings(r).length, 0);
    assert.equal(r.healthScore.grade, 'A');
  });
  it('CONTROL a hardened WordPress (no marks on its home page): findings stand, nothing says "not WordPress"', async () => {
    const { r } = await scan('hardened');
    assert.ok(wpFindings(r).length >= 2, JSON.stringify(r.findings.map((f) => f.title)));
    assert.ok(r.findings.some((f) => /license\.txt|readme\.html/.test(f.title)));
    assert.ok(!Object.values(reasons(r)).includes(NOT_WORDPRESS_REASON));
  });
  it('CONTROL WordPress behind a soft 404: its real login page is still reported', async () => {
    const { r } = await scan('softWp');
    assert.ok(r.findings.some((f) => /wp-login\.php returned 200/.test(`${f.title}${f.body}`)));
    assert.ok(!r.findings.some((f) => /wp-admin\/ returned/.test(`${f.title}${f.body}`)), 'a soft-404 page at /wp-admin/ proves nothing');
  });
  it('a site that is not WordPress: the WordPress-only checks are NOT CHECKED and say why', async () => {
    const { r } = await scan('plain');
    for (const m of ['wpVersionLeak', 'wpXmlrpcExposed', 'wpUserEnumerate', 'wpAdminProtection']) assert.equal(reasons(r)[m], NOT_WORDPRESS_REASON, m);
    assert.ok(!('wpMalwarePatterns' in reasons(r)), 'malware is judged on any site');
    assert.equal(r.verdict, 'partial');
  });
  it('an SPA that answers 200 to every address: no "/wp-admin/ returned 200", no license.txt; NOT CHECKED', async () => {
    const { r } = await scan('spa');
    assert.deepEqual(wpFindings(r), []);
    assert.match(reasons(r).wpAdminProtection, /answers every address the same way/);
    assert.equal(reasons(r).wpXmlrpcExposed, NOT_WORDPRESS_REASON, 'the page served at /license.txt is not proof of WordPress');
  });
  it('a site that redirects every address: no login finding; NOT CHECKED with the reason', async () => {
    const { r } = await scan('redirect');
    assert.deepEqual(wpFindings(r), []);
    assert.match(reasons(r).wpAdminProtection, /answers every address the same way/, 'followed, every address is the login page');
    assert.match(reasons(r).wpExposedFiles, /every path answers with a redirect/);
  });
  for (const [kind, code] of [['waf', 403], ['method405', 405]]) {
    it(`a site that answers ${code} to every address: "not exposed" is not claimed`, async () => {
      const { r } = await scan(kind);
      for (const m of ['wpVersionLeak', 'wpXmlrpcExposed', 'wpUserEnumerate', 'wpAdminProtection', 'wpExposedFiles', 'wpBackupValidation']) {
        assert.equal(reasons(r)[m], `the site answered HTTP ${code} to unknown paths, so it blocks or fails the scanner`, m);
      }
    });
  }
  const text = (r) => r.findings.map((f) => `${f.ruleKey} ${f.title} ${f.body}`).join('\n');
  for (const kind of ['softOpenAdmin', 'admin403', 'admin500', 'admin405', 'admin429once', 'homeRedirect']) {
    it(`an open /wp-admin/ is still an error (${kind})`, async () => {
      const { r } = await scan(kind);
      assert.match(text(r), /wp-admin\/ returned 200/);
      assert.ok(r.errorCount >= 1);
      assert.ok(!('wpAdminProtection' in reasons(r)), 'found, not "not checked"');
      if (kind === 'homeRedirect') assert.match(text(r), /wp-login\.php returned 200/);
    });
  }
  it('CONTROL a login page that is hidden on a site that answers every other address is judged, not "not checked"', async () => {
    assert.ok(!('wpAdminProtection' in reasons((await scan('softHidden')).r)));
  });
  it('a site that answers 405 to unknown paths still reports the files it really serves', async () => {
    const { r, summary } = await scan('files405');
    for (const re of [/wp-config\.php\.bak/, /readme\.html/]) assert.match(text(r), re);
    const license = summary.results.flatMap((m) => m.checks).filter((c) => c.passed === false && /license\.txt/.test(c.name)).map((c) => c.name);
    assert.deepEqual(license.sort(), ['wp-exposed-files:found:license.txt', 'wp-version-leak:accessible:license.txt']);
    assert.ok(r.errorCount >= 1);
    assert.ok(!('wpExposedFiles' in reasons(r)) && !('wpVersionLeak' in reasons(r)), 'found, not "not checked"');
  });
  for (const kind of ['cfChallenge', 'cfMitigated', 'sgcaptcha', 'imperva']) {
    it(`a bot-protection challenge answered 2xx is not the site (${kind}): no grade, never "not WordPress"`, async () => {
      const { r } = await scan(kind);
      assert.deepEqual([r.verdict, r.healthScore.score, r.healthScore.grade], ['not_checked', null, null]);
      assert.ok(!Object.values(reasons(r)).includes(NOT_WORDPRESS_REASON));
      assert.match(reasons(r)['page-content'], /blocked/);
      for (const m of ['wpVersionLeak', 'wpXmlrpcExposed', 'wpUserEnumerate', 'wpAdminProtection', 'wpExposedFiles']) assert.ok(m in reasons(r), m);
    });
  }
  for (const kind of ['proven', 'provenXmlrpc', 'provenRest']) {
    it(`WordPress proved by its own answer with nothing to report is WordPress (${kind})`, async () => {
      const { r } = await scan(kind);
      assert.deepEqual(wpFindings(r), []);
      assert.ok(!Object.values(reasons(r)).includes(NOT_WORDPRESS_REASON), JSON.stringify(reasons(r)));
    });
  }
  it('a site that does not answer: not_checked, no score, no grade, and every reason says so', async () => {
    const { r } = await scan('down', [...WP_MODULES, 'memory']);
    assert.equal(r.verdict, 'not_checked');
    assert.equal(r.healthScore.score, null);
    assert.equal(r.healthScore.grade, null);
    assert.equal(r.healthScore.completeness.state, 'none');
    assert.equal(reasons(r)['page-content'], 'the page could not be fetched');
    for (const m of WP_ONLY_MODULES) assert.equal(reasons(r)[m], 'the site could not be reached or blocked the scanner', m);
  });
});

describe('WordPress result builder', () => {
  const ran = { module: 'wpMalwarePatterns', status: 'passed', checks: [{ name: 'a', passed: true, severity: 'info' }] };
  const found = { module: 'wpExposedFiles', status: 'failed', failedOnFindings: true, error: '1 error(s): wp-exposed-files:found:.env', checks: [{ name: 'wp-exposed-files:found:.env', passed: false, severity: 'error', message: 'EXPOSED: https://x/.env — secrets' }] };
  const ok = { status: 200, html: WP_HOME };
  const build = (results, livePage) => buildWpScanResult({ summary: { results }, fullReport: true, paused: false, livePage });
  it('CONTROL everything ran, nothing found: clean, with a score', () => {
    const r = build([ran], ok);
    assert.deepEqual([r.verdict, r.healthScore.grade, r.healthScore.completeness.state], ['clean', 'A', 'complete']);
  });
  it('CONTROL a module that failed ON FINDINGS is found, never "not checked"', () => {
    const r = build([ran, found], ok);
    assert.deepEqual([r.verdict, r.notChecked.length, r.errorCount], ['findings', 0, 1]);
  });
  it('a blocked home page with a real finding: partial, the finding shown, no grade', () => {
    const r = build([ran, found], { status: 403, html: 'Forbidden' });
    assert.deepEqual([r.verdict, r.errorCount, r.healthScore.grade], ['partial', 1, null]);
    assert.match(reasons(r)['page-content'], /^the page answered HTTP 403 /);
    assert.ok(r.healthScore.completeness.checkedCount > 0, 'the card must not say that no check produced a result');
    assert.doesNotMatch(r.healthScore.summary, /not checked|no check produced/i);
  });
  it('a page that was not read and nothing found: not_checked, whatever else ran', () => {
    assert.equal(build([ran], null).verdict, 'not_checked');
  });
  it('a module that recorded nothing is not a score', () => {
    const r = build([{ module: 'wpVersionLeak', status: 'passed', checks: [] }], ok);
    assert.deepEqual([r.verdict, r.healthScore.score, r.healthScore.grade, r.healthScore.completeness.state, r.healthScore.completeness.checkedCount], ['not_checked', null, null, 'none', 0]);
  });
  it('no results at all: not_checked and no score', () => {
    const r = build([], ok);
    assert.deepEqual([r.verdict, r.healthScore.score, r.healthScore.grade, r.healthScore.completeness.state], ['not_checked', null, null, 'none']);
  });
  it('isNotWordPress: an unread page is unknown; a mark in the Link header or a probe finding is WordPress', () => {
    assert.equal(isNotWordPress(null, []), false);
    assert.equal(isNotWordPress({ status: 200, html: PAGE }, []), true);
    for (const mark of ['wp-content', 'wp-includes', 'wp-json']) assert.equal(isNotWordPress({ status: 200, html: `${PAGE}<script>{"u":"https:\\/\\/x\\/${mark}\\/a"}</script>` }, []), false, mark);
    for (const body of [CF_CHALLENGE, IMPERVA_CHALLENGE, SG_CHALLENGE]) assert.equal(isNotWordPress({ status: 200, html: body }, []), false);
    assert.equal(isNotWordPress({ status: 200, html: PAGE, headers: new Headers({ link: '<https://x/wp-json/>; rel="https://api.w.org/"' }) }, []), false);
    assert.equal(isNotWordPress({ status: 200, html: PAGE }, [{ module: 'wpUserEnumerate', checks: [{ name: 'wp-user-enum:rest-api', passed: false }] }]), false);
    assert.equal(isNotWordPress({ status: 200, html: PAGE }, [{ module: 'wpExposedFiles', checks: [{ name: 'wp-exposed-files:found:.env', passed: false }] }]), true);
  });
});

describe('website scan: the one verdict (health-score.js)', () => {
  const pass = { module: 'webHeaders', status: 'passed', checks: [{ name: 'x', passed: true }] };
  it('a page that could not be fetched has no score, whatever else ran', async () => {
    const { coverage } = await resolvePageContent(null);
    const h = health.computeHealthScore([], health.deriveModuleCoverage([pass]), coverage);
    assert.deepEqual([h.score, h.grade, h.completeness.state], [null, null, 'none']);
    assert.equal(h.summary, 'No score: the page could not be fetched.');
    assert.deepEqual(health.contentNotChecked(coverage), [{ module: 'page-content', reason: 'the page could not be fetched' }]);
  });
  it('an HTTP 403 page has no score; a JavaScript shell is capped and partial', async () => {
    const blocked = await resolvePageContent({ url: 'https://x/', status: 403, html: 'Forbidden' });
    assert.equal(health.computeHealthScore([], health.deriveModuleCoverage([pass]), blocked.coverage).grade, null);
    const shell = await resolvePageContent({ url: 'https://x/', status: 200, html: '<!doctype html><html><head><script src="/a.js"></script></head><body><div id="root"></div></body></html>' });
    const h = health.computeHealthScore([], health.deriveModuleCoverage([pass]), shell.coverage);
    assert.deepEqual([h.grade, h.completeness.state], ['B', 'partial']);
  });
  it('CONTROL a normal page that only mentions or loads bot protection is read: A, complete', async () => {
    const jsd = PAGE.replace('</body>', '<script>a.src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"</script></body>');
    const article = PAGE.replace('Hello', 'What _cf_chl_opt and /.well-known/sgcaptcha/ mean').replace('<title>App', '<title>Just for a moment');
    const widget = PAGE.replace('</body>', '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script><script src="/_Incapsula_Resource?x"></script></body>');
    const titled = PAGE.replace('<title>App', '<title>Just a moment - a blog');
    const listing = '<html><head><title>Index of</title><script src="/cdn-cgi/challenge-platform/h/b/scripts/jsd/a.js"></script><script src="/_Incapsula_Resource?x"></script></head><body><h1>Index of /backup</h1></body></html>';
    for (const body of [jsd, article, widget, titled]) {
      const { coverage } = await resolvePageContent({ url: 'https://x/', status: 200, html: body, headers: new Headers() });
      assert.equal(health.computeHealthScore([], health.deriveModuleCoverage([pass]), coverage).grade, 'A', body.slice(0, 120));
    }
    assert.equal(isChallengePage({ status: 200, html: listing }), false, 'a short real page behind Imperva');
    const shell = '<html><head><script src="/_Incapsula_Resource?x"></script></head><body><div id="root"></div></body></html>';
    const { coverage } = await resolvePageContent({ url: 'https://x/', status: 200, html: shell });
    assert.equal(health.computeHealthScore([], health.deriveModuleCoverage([pass]), coverage).grade, 'B', 'an app shell is unrendered, not blocked');
  });
  it('CONTROL a page that was read and every check ran: A, complete', async () => {
    const { coverage } = await resolvePageContent({ url: 'https://x/', status: 200, html: PAGE });
    const h = health.computeHealthScore([], health.deriveModuleCoverage([pass]), coverage);
    assert.deepEqual([h.score, h.grade, h.completeness.state], [100, 'A', 'complete']);
  });
  it('a module that did not run counts as not checked, one that failed on findings does not, one that does not apply is neither', () => {
    const c = health.deriveModuleCoverage([
      pass,
      { module: 'seo', status: 'failed', error: '2 error(s): seo:title, seo:h1', checks: [{ name: 'seo:title', passed: false }] },
      { module: 'links', status: 'skipped', skipKind: 'not_checked', error: 'NOT CHECKED: produced no checks', checks: [] },
      { module: 'performance', status: 'failed', error: 'TypeError: boom', checks: [] },
      { module: 'memory', status: 'skipped', skipKind: 'not_applicable', checks: [{ name: 'm', passed: true, notApplicable: true }] },
    ]);
    assert.deepEqual([c.totalModules, c.checkedModules, c.notChecked.map((n) => n.module)], [4, 2, ['links', 'performance']]);
  });
  it('memory has nothing to remember on a URL scan; CONTROL on a project it still runs', async () => {
    const { summary } = await scan('plain', ['memory']);
    assert.equal(summary.results[0].skipKind, 'not_applicable');
    const dir = makeTempDir('gt-honest-proj-');
    require('node:fs').writeFileSync(`${dir}/a.js`, 'module.exports = 1;\n');
    const gt = new GateTest(dir, { silent: true });
    gt.init();
    gt.config.set('targetUrl', 'https://example.com');
    assert.equal((await gt.runModules(['memory'])).results[0].status, 'passed');
  });
  it('both web routes and the page pass the page coverage to the one verdict', () => {
    const read = (p) => require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'website', 'app', p), 'utf8');
    for (const p of ['api/web/scan/route.ts', 'api/web/scan/stream/route.ts']) {
      assert.match(read(p), /computeHealthScore\(clusterResult\.clusters, moduleCoverage, contentCoverage\)/, p);
      assert.match(read(p), /gradeScan\(\{[^}]*contentCoverage \}\)/, p);
      assert.match(read(p), /completeness: healthScore\.completeness/, p);
    }
    for (const p of ['api/wp/scan/route.ts', 'api/wp/scan/stream/route.ts']) assert.match(read(p), /buildWpScanResult\(\{[^}]*livePage \}\)/, p);
    assert.match(read('components/url-scan-flow-export.tsx'), /healthScore\.grade \?[^\n]*"not checked"/);
  });
  it('a reason is rebuilt from the allowlist: the address in a redirect never reaches the page, and HTTP block reasons are idempotent', () => {
    assert.doesNotMatch(customerReason('wpExposedFiles: NOT CHECKED — on http://10.0.0.5, every path answers with a redirect (to https://internal.example/x) and redirects are not followed'), /10\.0|internal/);
    assert.equal(customerReason(customerReason('unknown paths answer HTTP 403, so the site blocks or fails the scanner')), 'the site answered HTTP 403 to unknown paths, so it blocks or fails the scanner');
  });
});
