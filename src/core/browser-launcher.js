'use strict';

/**
 * The one place a Playwright browser is launched and the one place it is closed.
 *
 * Why (measured 2026-11-14, host CI merge-train runs for PRs 8640 and 8642): a test file
 * that drove a real Chromium finished with three `.org.chromium.Chromium.*` entries left in
 * its temp dir. Chromium makes those in TMPDIR and removes them from its own exit path;
 * `browser.close()` resolves when the main process exits, while helper processes can still be
 * tearing down, and a process that is killed (a timed-out launch, a loaded runner) removes
 * nothing. A browser or its scratch left behind is a leak on a customer's CI runner and on
 * our scan box, so cleanup must not depend on Chromium's exit path.
 *
 * What this does:
 *   - every launch gets a PRIVATE temp dir (TMPDIR/TMP/TEMP in the browser's env) that this
 *     file owns and removes after `close()` has been awaited, with retries for late helpers;
 *   - `close()` is idempotent, awaited, and removes the dir even when the close itself throws;
 *   - a launch raced against a deadline that loses is still closed (and its dir removed) when
 *     it eventually resolves, so an abandoned launch never keeps a browser alive;
 *   - dirs of browsers never closed are swept synchronously at process exit.
 *
 * Callers wrap the result in guardBrowser() as before: that patches newContext/newPage only and
 * leaves the patched `close` in place.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DIR_PREFIX = 'gt-browser-';
const LATE_GRACE_MS = 5000; // beyond Playwright's own launch timeout before the launch is abandoned
const pending = new Set();
let exitHooked = false;

function sweepAtExit() {
  for (const dir of pending) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* error-ok — exit-time best effort; the caller's temp root sweep retries */ } }
  pending.clear();
}

/** Remove a launch's private dir; helpers still exiting can recreate entries, so retry. */
async function removeDir(dir, fsp) {
  try {
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch { /* error-ok — the exit sweep retries; a leftover scratch dir must not turn a finished scan into an error */ }
  pending.delete(dir);
}

/** Make `browser.close` idempotent, awaited, and followed by the removal of `dir`. */
function ownClose(browser, dir, fsp) {
  const originalClose = typeof browser.close === 'function' ? browser.close.bind(browser) : async () => {};
  let closing = null;
  browser.close = (...args) => {
    if (!closing) {
      closing = (async () => {
        try { return await originalClose(...args); } finally { await removeDir(dir, fsp); }
      })();
    }
    return closing;
  };
  return browser;
}

/** Resolve with the launch, or reject when `deadlineMs` passes; a losing launch is closed when it lands. */
function raceDeadline(launching, deadlineMs, abandon) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`browser launch did not finish in ${deadlineMs} ms`), { launchAbandoned: true })), deadlineMs);
    if (timer.unref) timer.unref();
  });
  return Promise.race([launching, deadline]).finally(() => clearTimeout(timer)).catch((err) => {
    if (err.launchAbandoned) launching.then(abandon, abandon); // the dir stays until the late launch is closed or has failed
    throw err;
  });
}

/** A launch that lost its race: close it when it lands, then remove its dir. */
async function closeAbandoned(late, dir, fsp) {
  if (!late || typeof late.close !== 'function') return removeDir(dir, fsp);
  ownClose(late, dir, fsp);
  try { await late.close(); } catch { /* error-ok — nobody is waiting for this browser; close() still removed its dir */ }
}

/**
 * Launch `engine` (e.g. `playwright.chromium`) with `options`. Returns the browser.
 * @param {{launch: Function}} engine
 * @param {object} [options] Playwright launch options; `env` is merged over process.env.
 * @param {{fsp?: object, tmpParent?: string, graceMs?: number}} [seams] test seams
 */
async function launchBrowser(engine, options = {}, seams = {}) {
  const fsp = seams.fsp || fs.promises;
  const dir = await fsp.mkdtemp(path.join(seams.tmpParent || os.tmpdir(), DIR_PREFIX));
  pending.add(dir);
  if (!exitHooked) { exitHooked = true; process.once('exit', sweepAtExit); }
  const env = { ...process.env, ...(options.env || {}), TMPDIR: dir, TMP: dir, TEMP: dir };
  let browser;
  try {
    const launching = Promise.resolve(engine.launch({ ...options, env }));
    const deadline = (options.timeout || 30000) + (seams.graceMs === undefined ? LATE_GRACE_MS : seams.graceMs);
    browser = await raceDeadline(launching, deadline, (late) => closeAbandoned(late, dir, fsp));
  } catch (err) {
    if (!err.launchAbandoned) await removeDir(dir, fsp);
    throw err;
  }
  return ownClose(browser, dir, fsp);
}

module.exports = { launchBrowser, DIR_PREFIX };
