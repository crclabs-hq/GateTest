'use strict';

/**
 * Is the browser the live-site checks need actually on this machine?
 *
 * ONE definition, imported by `gatetest --doctor` and by /api/platform-status.
 * Twelve of the twenty modules in the website scan launch a headless browser;
 * production had none installed (the deploy path never fetched one), so every
 * hosted scan reported them as not run (walk of 2026-11-21). A missing browser
 * is now a doctor check and a health note, found before a customer is.
 *
 * Three states, never two (Doctrine #1, #6):
 *   ok           the browser Playwright would launch is on disk
 *   missing      Playwright is installed but its browser is not (the fix is one command)
 *   not_checked  Playwright itself cannot be loaded, so the question cannot be asked
 *
 * It checks the file, it does not launch (a launch costs ~300 MB and a second).
 * Pure apart from reading the filesystem; never throws.
 */

const fs = require('fs');
const path = require('path');

/** The one command that installs the matching browser revision; idempotent. */
const INSTALL_COMMAND = 'bash scripts/ops/ensure-browser.sh install';

function loadPlaywright(seams = {}) {
  if (seams.playwright !== undefined) return seams.playwright;
  // The same search the browser modules make: the engine's own resolution, then website/ (the workspace that carries it).
  const roots = [undefined, path.join(__dirname, '..', '..', 'website'), path.join(process.cwd(), 'website')];
  for (const name of ['playwright', 'playwright-core']) {
    for (const from of roots) {
      try {
        const mod = require(from ? require.resolve(name, { paths: [from] }) : name);
        if (mod && mod.chromium) return { chromium: mod.chromium, name, from };
      } catch { /* error-ok — not resolvable from this root: the next is tried; none found is reported as not_checked */ }
    }
  }
  return null;
}

/** The headless-shell revision the installed Playwright expects (its own browsers.json, never a number typed here). */
function expectedShellRevision(pw) {
  try {
    const pkg = require.resolve('playwright-core/package.json', { paths: [pw.from || __dirname, __dirname] });
    const browsers = JSON.parse(fs.readFileSync(path.join(path.dirname(pkg), 'browsers.json'), 'utf8'));
    const entry = browsers.browsers.find((b) => b.name === 'chromium-headless-shell');
    return entry ? String(entry.revision) : null;
  } catch { return null; /* error-ok — the revision cannot be read: reported as not_checked */ }
}

/**
 * Headless launches use Playwright's headless shell, a separate download from the full
 * browser (`chromium.executablePath()` points at the full one, which a shell-only install
 * never fetches). The shell lives beside it as `chromium_headless_shell-<revision>`, and
 * Playwright writes INSTALLATION_COMPLETE into the directory when the download finished.
 */
function expectedShellDir(pw) {
  const full = pw.chromium.executablePath();
  const m = /^(.*?)[\\/]chromium-\d+[\\/]/.exec(full || '');
  const revision = expectedShellRevision(pw);
  if (!m || !revision) return null;
  return `${m[1]}/chromium_headless_shell-${revision}`;
}

/**
 * @param {{playwright?: {chromium: {executablePath: () => string}, name: string}|null, exists?: (p: string) => boolean}} [seams] test seams
 * @returns {{state: 'ok'|'missing'|'not_checked', executable: string|null, reason: string|null}}
 */
function readBrowserReadiness(seams = {}) {
  const pw = loadPlaywright(seams);
  if (!pw || !pw.chromium || typeof pw.chromium.executablePath !== 'function') {
    return { state: 'not_checked', executable: null, reason: 'the browser-automation package is not installed here' };
  }
  let dir = null;
  try { dir = seams.shellDir !== undefined ? seams.shellDir : expectedShellDir(pw); } catch { /* error-ok — reported below as not_checked */ }
  if (!dir) return { state: 'not_checked', executable: null, reason: 'the expected browser location could not be worked out' };
  const exists = seams.exists || ((p) => fs.existsSync(p));
  return exists(`${dir}/INSTALLATION_COMPLETE`)
    ? { state: 'ok', executable: dir, reason: null }
    : { state: 'missing', executable: dir, reason: 'the browser is not installed' };
}

/** The public shape: a state and nothing else (no path leaves the box). */
function readBrowserBlock(seams) {
  return { state: readBrowserReadiness(seams).state };
}

module.exports = { INSTALL_COMMAND, readBrowserReadiness, readBrowserBlock };
