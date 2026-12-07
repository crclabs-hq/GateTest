'use strict';

/**
 * Integration tests for Bundle A (GT-F.144..GT-F.148) production wiring into
 * SecurityModule via src/core/zoobicon-security-wiring.js.
 * Verifies real SecurityModule runs fire on positive planted cases, stay quiet
 * on clean negative controls, emit advisory warning severity, respect
 * `gatetest-pattern-ok`, and report unparseable candidate files as NOT CHECKED.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const SecurityModule = require('../src/modules/security');

async function scanFiles(files) {
  const root = makeTempDir('gt-bundle-a-');
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
  const checks = [];
  const result = {
    checks,
    addCheck(name, passed, meta = {}) {
      checks.push({ name, passed, severity: meta.severity || (passed ? 'info' : 'error'), ...meta });
    },
  };
  await new SecurityModule().run(result, { projectRoot: root, getModuleConfig: () => ({}) });
  return checks;
}

const failingByPrefix = (checks, prefix) => checks.filter((c) => !c.passed && String(c.name).startsWith(prefix));

describe('Bundle A (GT-F.144..F.148) production SecurityModule wiring', () => {
  it('GT-F.144: fires security:path-prefix-allowlist on unnormalized startsWith and stays quiet on normalized sep-terminated check', async () => {
    const bad = await scanFiles({
      'src/loader.js': [
        'function allowImport(specifier) {',
        '  if (specifier.startsWith("@kit/")) return true;',
        '  return false;',
        '}',
        'module.exports = { allowImport };',
      ].join('\n'),
    });
    const hits = failingByPrefix(bad, 'security:path-prefix-allowlist:');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].severity, 'warning');
    assert.equal(hits[0].file, 'src/loader.js');
    assert.equal(hits[0].line, 2);

    const good = await scanFiles({
      'src/loader.js': [
        "const path = require('path');",
        'function allowFile(rootDir, userPath) {',
        '  const resolved = path.resolve(rootDir, userPath);',
        '  const base = path.resolve(rootDir) + path.sep;',
        '  return resolved.startsWith(base);',
        '}',
        'module.exports = { allowFile };',
      ].join('\n'),
    });
    assert.equal(failingByPrefix(good, 'security:path-prefix-allowlist:').length, 0);
  });

  it('GT-F.145: fires security:playwright-route-sole-containment on route-only abort and stays quiet with proxy + RTCPeerConnection init script', async () => {
    const bad = await scanFiles({
      'src/render.js': [
        'async function render(page, url) {',
        '  await page.route("**/*", (route) => route.abort());',
        '  await page.goto(url, { timeout: 5000 });',
        '}',
        'module.exports = { render };',
      ].join('\n'),
    });
    const hits = failingByPrefix(bad, 'security:playwright-route-sole-containment:');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].severity, 'warning');
    assert.equal(hits[0].line, 2);

    const good = await scanFiles({
      'src/render.js': [
        'async function render(browser, url) {',
        '  const context = await browser.newContext({ proxy: { server: "http://127.0.0.1:8080" } });',
        '  await context.addInitScript(() => { delete window.RTCPeerConnection; });',
        '  const page = await context.newPage();',
        '  await page.route("**/*", (route) => route.abort());',
        '  await page.goto(url, { timeout: 5000 });',
        '}',
        'module.exports = { render };',
      ].join('\n'),
    });
    assert.equal(failingByPrefix(good, 'security:playwright-route-sole-containment:').length, 0);
  });

  it('GT-F.146: fires security:untrusted-page-* on unbounded page.evaluate/goto/timeout:0 and stays quiet when bounded', async () => {
    const bad = await scanFiles({
      'src/scrape.js': [
        'async function scrape(page, url) {',
        '  page.setDefaultTimeout(0);',
        '  await page.goto(url);',
        '  return await page.evaluate(() => document.title);',
        '}',
        'module.exports = { scrape };',
      ].join('\n'),
    });
    const infHits = failingByPrefix(bad, 'security:untrusted-page-infinite-timeout:');
    const navHits = failingByPrefix(bad, 'security:untrusted-page-no-timeout:');
    const evalHits = failingByPrefix(bad, 'security:untrusted-page-eval-no-deadline:');
    assert.equal(infHits.length, 1);
    assert.equal(navHits.length, 1);
    assert.equal(evalHits.length, 1);
    for (const h of [...infHits, ...navHits, ...evalHits]) assert.equal(h.severity, 'warning');

    const good = await scanFiles({
      'src/scrape.js': [
        'async function scrape(page, url) {',
        '  const deadline = AbortSignal.timeout(5000);',
        '  page.setDefaultTimeout(5000);',
        '  await page.goto(url, { timeout: 3000 });',
        '  return await Promise.race([page.evaluate(() => document.title), deadline]);',
        '}',
        'module.exports = { scrape };',
      ].join('\n'),
    });
    assert.equal(failingByPrefix(good, 'security:untrusted-page-').length, 0);
  });

  it('GT-F.147: fires security:design-template-injection on unescaped design/request interpolation in JS and TS and stays quiet when escaped', async () => {
    const bad = await scanFiles({
      'src/doc.ts': [
        'export function buildHead(theme: { font: string }): string {',
        '  return `<link rel="stylesheet" href="https://fonts.example/${theme.font}">`;',
        '}',
      ].join('\n'),
    });
    const hits = failingByPrefix(bad, 'security:design-template-injection:');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].severity, 'warning');
    assert.equal(hits[0].file, 'src/doc.ts');
    assert.equal(hits[0].line, 2);

    const good = await scanFiles({
      'src/doc.ts': [
        'export function buildHead(theme: { font: string }): string {',
        '  const safe = encodeURIComponent(theme.font);',
        '  return `<link rel="stylesheet" href="https://fonts.example/${safe}">`;',
        '}',
      ].join('\n'),
    });
    assert.equal(failingByPrefix(good, 'security:design-template-injection:').length, 0);
  });

  it('GT-F.148: fires security:unbounded-request-body on uncapped POST req.json() and stays quiet with Content-Length 413 guard', async () => {
    const bad = await scanFiles({
      'src/api/route.js': [
        'export async function POST(req) {',
        '  const body = await req.json();',
        '  return Response.json({ ok: Boolean(body) });',
        '}',
      ].join('\n'),
    });
    const hits = failingByPrefix(bad, 'security:unbounded-request-body:');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].severity, 'warning');
    assert.equal(hits[0].line, 2);

    const good = await scanFiles({
      'src/api/route.js': [
        'export async function POST(req) {',
        '  const len = Number(req.headers.get("content-length") || 0);',
        '  if (len > 65536) return new Response("Too Large", { status: 413 });',
        '  const body = await req.json();',
        '  return Response.json({ ok: Boolean(body) });',
        '}',
      ].join('\n'),
    });
    assert.equal(failingByPrefix(good, 'security:unbounded-request-body:').length, 0);
  });

  it('honours inline gatetest-pattern-ok suppression and discloses unparseable candidate files as NOT CHECKED', async () => {
    const suppressed = await scanFiles({
      'src/suppressed.js': [
        'function allowImport(specifier) {',
        '  // gatetest-pattern-ok',
        '  return specifier.startsWith("@kit/");',
        '}',
        'module.exports = { allowImport };',
      ].join('\n'),
    });
    assert.equal(failingByPrefix(suppressed, 'security:path-prefix-allowlist:').length, 0);

    const broken = await scanFiles({
      'src/broken.js': 'function broken(specifier { return specifier.startsWith("@kit/");\n',
    });
    const nc = broken.find((c) => c.name === 'security:ast-security-not-checked');
    assert.ok(nc, 'unparseable candidate file must emit security:ast-security-not-checked');
    assert.equal(nc.notChecked, true);
    assert.equal(nc.severity, 'info');
    assert.match(nc.message, /src\/broken\.js/);
  });
});
