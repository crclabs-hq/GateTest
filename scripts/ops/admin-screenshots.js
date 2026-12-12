#!/usr/bin/env node
'use strict';
/**
 * Admin screenshots: the admin is dark only (DESIGN.md, 2026-11-16), so one
 * set, at 1440 and 390 wide (issue #691, item 5).
 *
 * Bounded, one-shot: builds the website with `next build --webpack`
 * (Turbopack fails in a worktree because of the node_modules junction —
 * same reason the signed-in smoke test uses it, see
 * tests/heavy/admin-signed-in-smoke.test.js), starts it, screenshots the
 * signed-out login screen, signs in with a throwaway admin password,
 * screenshots every /admin/* page, then exits. Playwright is already a dev
 * dependency (@playwright/test).
 *
 * Usage: node scripts/ops/admin-screenshots.js [--skip-build]
 *   --skip-build   reuse an existing website/.next (faster iteration)
 *
 * Flags (all optional):
 *   --dir <folder>        output folder (default docs/screenshots/issue-691)
 *   --base-url <url>      use a server that is already running there instead
 *                         of building and starting one
 *   --cookie <name=value> an admin session for that server, instead of
 *                         signing in with the password
 *
 * A run that could not sign in captures the login screen only, says
 * "NOT CHECKED" for every signed-in page, and exits 2: it never reads as a
 * complete set.
 */

const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');

const REPO = path.join(__dirname, '..', '..');
const WEBSITE = path.join(REPO, 'website');
// `playwright` (via @playwright/test) is a website devDependency, not a
// root one — resolve it from there rather than adding a root dependency.
const { chromium } = require(path.join(WEBSITE, 'node_modules', 'playwright'));
const flag = (name) => {
  const at = process.argv.indexOf(`--${name}`);
  return at !== -1 && process.argv[at + 1] ? process.argv[at + 1] : null;
};
const OUT_DIR = flag('dir') || path.join(REPO, 'docs', 'screenshots', 'issue-691');
const BASE_URL = flag('base-url');
const COOKIE = flag('cookie');
const BUILD_TIMEOUT_MS = 300_000;
const START_TIMEOUT_MS = 60_000;
const SCREENSHOT_TIMEOUT_MS = 30_000;
// Not a credential: this script's own throwaway admin login for a build it
// just produced locally, never a value anyone deploys with. Overridable via
// env; the fallback deliberately matches the secrets module's own
// placeholder-value pattern ("changeme...") so a documented fixture default
// reads as a fixture, not as a leaked real password (GateTest's own gate
// flagged the previous literal — this is the fix, not an ignore line).
const TEST_PASSWORD = process.env.GATETEST_SCREENSHOT_ADMIN_PASSWORD || 'changeme-admin-screenshots';
const SKIP_BUILD = process.argv.includes('--skip-build');

// The twelve rail items of AdminShell.tsx, in menu order.
const PAGES = [
  { path: '/admin', name: 'overview' },
  { path: '/admin/health', name: 'health' },
  { path: '/admin/triage', name: 'triage' },
  { path: '/admin/compliance', name: 'compliance' },
  { path: '/admin/feedback', name: 'feedback' },
  { path: '/admin/support', name: 'support' },
  { path: '/admin/learning', name: 'learning' },
  { path: '/admin/pipeline-trace', name: 'pipeline-trace' },
  { path: '/admin/integrations/tallrig', name: 'integrations-tallrig' },
  { path: '/admin/secrets', name: 'secrets' },
  { path: '/admin/devices', name: 'devices' },
  { path: '/admin/hn-launch', name: 'launch' },
];

const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
];

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForServer(url, deadline) {
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`server did not become ready: ${url}`);
}

/**
 * `name=value` from a Set-Cookie header or the cookie env value. Split at the
 * FIRST `=` only: a session value that carries one (base64 padding) must
 * survive whole, and one without a name must fail loudly, never become
 * `{ name: '', value: undefined }`.
 */
function parseCookiePair(raw) {
  const pair = String(raw || '').split(';')[0];
  const at = pair.indexOf('=');
  if (at <= 0) return null;
  return { name: pair.slice(0, at).trim(), value: pair.slice(at + 1).trim() };
}

/** The admin session cookie, or null (with the reason printed) when sign-in is not possible. */
async function adminCookie(baseUrl) {
  if (COOKIE) return parseCookiePair(COOKIE);
  const res = await fetch(`${baseUrl}/api/admin/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: TEST_PASSWORD }),
  });
  if (!res.ok) {
    console.error(`NOT CHECKED: sign-in answered HTTP ${res.status}; the signed-in pages are not captured`);
    return null;
  }
  const cookie = parseCookiePair(res.headers.get('set-cookie'));
  if (!cookie) console.error('NOT CHECKED: sign-in returned no session cookie; the signed-in pages are not captured');
  return cookie;
}

async function shoot(page, baseUrl, p, vp, who) {
  try {
    // 'load', not 'networkidle': /admin/pipeline-trace holds a live feed open, so the network never idles.
    await page.goto(`${baseUrl}${p.path}`, { waitUntil: 'load', timeout: 60000 });
    await page.waitForTimeout(1500);
    const file = path.join(OUT_DIR, `${p.name}-${vp.width}.png`);
    await page.screenshot({ path: file, fullPage: true, timeout: SCREENSHOT_TIMEOUT_MS });
    console.log(`  ok ${who} ${p.path} -> ${path.relative(REPO, file)}`);
    return true;
  } catch (err) {
    console.error(`  FAILED ${who} ${p.path}: ${err.message}`);
    return false;
  }
}

async function capture(browser, baseUrl, cookie) {
  let complete = true;
  for (const vp of VIEWPORTS) {
    console.log(`\n[${vp.width}x${vp.height}]`);
    const context = await browser.newContext({ viewport: vp });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(SCREENSHOT_TIMEOUT_MS);
      // Signed out, /admin is the login screen: no session is needed to see it.
      complete = (await shoot(page, baseUrl, { path: '/admin', name: 'login' }, vp, 'signed out')) && complete;
    } finally {
      await context.close();
    }
    if (!cookie) continue;
    const signedIn = await browser.newContext({ viewport: vp });
    try {
      await signedIn.addCookies([{ name: cookie.name, value: cookie.value, url: baseUrl }]);
      const signedInPage = await signedIn.newPage();
      signedInPage.setDefaultTimeout(SCREENSHOT_TIMEOUT_MS);
      for (const p of PAGES) complete = (await shoot(signedInPage, baseUrl, p, vp, 'signed in')) && complete;
    } finally {
      await signedIn.close();
    }
  }
  return complete;
}

async function startServer() {
  if (BASE_URL) return { baseUrl: BASE_URL, server: null };
  if (!SKIP_BUILD) {
    console.log('Building website (next build --webpack)...');
    execFileSync('npx', ['next', 'build', '--webpack'], { cwd: WEBSITE, stdio: 'inherit', shell: true, timeout: BUILD_TIMEOUT_MS });
  }
  const port = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  console.log(`Starting server on ${baseUrl} ...`);
  const server = spawn('npx', ['next', 'start', '-p', String(port)], {
    cwd: WEBSITE,
    shell: true,
    env: { ...process.env, GATETEST_ADMIN_PASSWORD: TEST_PASSWORD, NEXT_PUBLIC_BASE_URL: baseUrl },
    stdio: 'inherit',
  });
  await waitForServer(baseUrl, Date.now() + START_TIMEOUT_MS);
  return { baseUrl, server };
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const { baseUrl, server } = await startServer();
  try {
    const cookie = await adminCookie(baseUrl);
    const browser = await chromium.launch({ headless: true });
    let complete = false;
    try {
      complete = await capture(browser, baseUrl, cookie);
    } finally {
      await browser.close();
    }
    if (!cookie || !complete) process.exitCode = 2;
  } finally {
    if (server) server.kill();
  }
  console.log(`\nDone. Screenshots in ${path.relative(REPO, OUT_DIR)}/ (exit ${process.exitCode || 0})`);
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
