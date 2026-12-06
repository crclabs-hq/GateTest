'use strict';
/**
 * A real local HTTP server per scenario, and a real browser when one can launch.
 * One home for the live-module tests (not-checked-live-server, not-checked-live-table).
 */

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { launchBrowser: launchOwnedBrowser } = require('../../src/core/browser-launcher');
const { useProcessTempDir } = require('./tmp-dir');

const page = (title, extra = '') => `<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1><p>hello world, this is a page.</p>${extra}</body></html>`;
const html = { 'content-type': 'text/html' };

// name -> [status, headers, title]
const SCENARIOS = {
  ok: [200, html, 'Home'],
  e500: [500, html, 'Server Error'],
  p403: [403, html, 'Forbidden'],
  c403: [403, { ...html, server: 'cloudflare' }, 'Dashboard'],           // a CDN-fronted site's OWN 403: no challenge signal
  c503: [503, { ...html, server: 'cloudflare' }, 'Down for maintenance'], // CDN maintenance page
  l429: [429, html, 'Too Many Requests'],
  ch403: [403, { ...html, 'cf-mitigated': 'challenge' }, 'Just a moment...'], // a signalled challenge
  chTitle: [403, { ...html, server: 'cloudflare' }, 'Just a moment…'],       // interstitial title on a 4xx
  denied200: [200, html, 'Access Denied Policy - Our Docs'],                 // a normal 2xx document
};

const servers = [];

function serve(name) {
  const [status, headers, title] = SCENARIOS[name];
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => { res.writeHead(status, headers); res.end(page(title)); });
    servers.push(s);
    s.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${s.address().port}/`));
  });
}

async function refusedUrl() {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${s.address().port}/`;
  await new Promise((r) => s.close(r));
  return url;
}

let processTempDir = null;

/**
 * { playwright, browser } or { skipReason }. Playwright lives in website/node_modules.
 *
 * Playwright's Node driver (BrowserType._prepareToLaunch) creates
 * `playwright-artifacts-*` and `playwright_chromiumdev_profile-*` in THIS
 * process's `os.tmpdir()` before checking whether Chromium exists or spawning
 * it (so `browser-launcher.js`'s child-process `env.TMPDIR` cannot intercept
 * them). Pointing `os.tmpdir()` at an owned dir via `useProcessTempDir()`
 * ensures those dirs are always swept on process exit — including on
 * missing-binary, launch-error, and timeout paths (#32129).
 */
async function launchBrowser() {
  if (!processTempDir || !fs.existsSync(processTempDir)) {
    processTempDir = useProcessTempDir('gt-live-pw-');
  }
  try {
    const playwright = require(require.resolve('playwright', { paths: [path.join(__dirname, '..', '..', 'website'), __dirname] }));
    const browser = await launchOwnedBrowser(playwright.chromium, { headless: true, timeout: 15000 });
    return { playwright, browser };
  } catch (err) {
    return { skipReason: `no browser can launch here (${String(err.message).split('\n')[0]}); NOT CHECKED` };
  }
}

function closeServers() { for (const s of servers) s.close(); }

module.exports = { SCENARIOS, serve, refusedUrl, launchBrowser, closeServers };
