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
 *   - the dirs Playwright itself makes in THIS process's temp dir (artifacts, profile) go into the
 *     private dir too: it leaves both behind when the browser binary is missing, and for a moment
 *     after a timed-out launch (measured 2026-11-30);
 *   - dirs of browsers never closed are swept synchronously at process exit.
 *
 * Callers wrap the result in guardBrowser() as before: that patches newContext/newPage only and
 * leaves the patched `close` in place.
 */

const fs = require('node:fs');
const Module = require('module');
const os = require('node:os');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');

const DIR_PREFIX = 'gt-browser-';
const LATE_GRACE_MS = 5000; // beyond Playwright's own launch timeout before the launch is abandoned
const DISCONNECT_WAIT_MS = 2000; // bound on waiting for 'disconnected' after close()
const PLAYWRIGHT_TEMP = /^playwright(?:_\w+dev_profile|-artifacts)-$/; // the prefixes Playwright hands to mkdtemp
const pending = new Set();
const launchDir = new AsyncLocalStorage(); // the private dir of the launch in this async context
let exitHooked = false;

/** Playwright's own temp dirs have no launch option for both: send the ones made inside OUR launch, and no other mkdtemp, to its dir. */
function ownPlaywrightTemp(fsp) {
  const real = fsp.mkdtemp;
  if (real.gatetestOwned) return;
  const owned = (prefix, ...rest) => {
    const dir = launchDir.getStore();
    const name = path.basename(String(prefix));
    return real.call(fsp, dir && PLAYWRIGHT_TEMP.test(name) ? path.join(dir, name) : prefix, ...rest);
  };
  owned.gatetestOwned = true;
  fsp.mkdtemp = owned;
}

/** Synchronous: runs from process 'exit' (and from tests). A dir stays in `pending` until it is really gone. */
function sweepPending() {
  for (const dir of [...pending]) {
    try { fs.rmSync(dir, { recursive: true, force: true }); pending.delete(dir); } catch { /* error-ok — exit-time best effort; the runner's temp root sweep is the last resort */ }
  }
}

/** Remove a launch's private dir; helpers still exiting can recreate entries, so retry. */
async function removeDir(dir, fsp) {
  try {
    // Node backs off linearly (100, 200 ... ms): 6 retries is up to 2.1 s, enough for a helper that outlives
    // the main process by a moment, short enough that a stuck dir never stalls a finished scan.
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    pending.delete(dir); // only once it is really gone: a failed removal stays for the exit sweep
  } catch { /* error-ok — left in `pending` for the exit sweep; a leftover scratch dir must not turn a finished scan into an error */ }
}

/**
 * A launch that failed: Playwright rejects first and can still create its profile afterwards (measured
 * 2026-11-30, a 60 ms timeout: the removed dir came back 4 of 4). So the dir stays tracked, for the exit
 * sweep, until a second removal after the grace has had the last word.
 */
async function removeFailed(dir, fsp, graceMs = LATE_GRACE_MS) {
  await removeDir(dir, fsp);
  pending.add(dir);
  setTimeout(removeDir, graceMs, dir, fsp).unref();
}

/**
 * After close(), wait (bounded) for Playwright's 'disconnected' event if the browser still reports
 * connected. Playwright exposes no child-process handle on a Browser, so this is the only exit
 * signal available; on timeout carry on to the removal (the dir stays pending if that fails too).
 */
function waitDisconnected(browser, ms, timers) {
  if (typeof browser.isConnected !== 'function' || typeof browser.once !== 'function') return Promise.resolve();
  let connected;
  try { connected = browser.isConnected(); } catch { return Promise.resolve(); } // error-ok — a dead handle is a disconnected one
  if (!connected) return Promise.resolve();
  return new Promise((resolve) => {
    let t = null;
    const onDisconnected = () => { timers.clearTimeout(t); resolve(); };
    const detach = () => {
      const off = typeof browser.off === 'function' ? browser.off : browser.removeListener;
      if (typeof off === 'function') { try { off.call(browser, 'disconnected', onDisconnected); } catch { /* error-ok — a handle that cannot detach is already dead */ } }
    };
    t = timers.setTimeout(() => { detach(); resolve(); }, ms);
    if (t && t.unref) t.unref();
    try {
      browser.once('disconnected', onDisconnected);
    } catch {
      timers.clearTimeout(t); // error-ok — no event to wait for: carry on to the removal; close()'s own outcome is what the caller sees
      resolve();
    }
  });
}

/** Make `browser.close` idempotent, awaited, and followed by the removal of `dir`. */
function ownClose(browser, dir, fsp, wait = {}) {
  const originalClose = typeof browser.close === 'function' ? browser.close.bind(browser) : async () => {};
  let closing = null;
  browser.close = (...args) => {
    if (!closing) {
      closing = (async () => {
        try {
          return await originalClose(...args);
        } finally {
          await waitDisconnected(browser, wait.ms === undefined ? DISCONNECT_WAIT_MS : wait.ms, wait.timers || globalThis);
          await removeDir(dir, fsp);
        }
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
async function closeAbandoned(late, dir, fsp, wait) {
  if (!late || typeof late.close !== 'function') return removeFailed(dir, fsp, wait.graceMs);
  ownClose(late, dir, fsp, wait);
  try { await late.close(); } catch { /* error-ok — nobody is waiting for this browser; close() still removed its dir */ }
}

/**
 * Launch `engine` (e.g. `playwright.chromium`) with `options`. Returns the browser.
 * @param {{launch: Function}} engine
 * @param {object} [options] Playwright launch options; `env` is merged over process.env.
 * @param {{fsp?: object, tmpParent?: string, graceMs?: number, disconnectMs?: number, timers?: object}} [seams] test seams
 */
async function launchBrowser(engine, options = {}, seams = {}) {
  const fsp = seams.fsp || fs.promises;
  const dir = await fsp.mkdtemp(path.join(seams.tmpParent || os.tmpdir(), DIR_PREFIX));
  pending.add(dir);
  const wait = { ms: seams.disconnectMs, timers: seams.timers, graceMs: seams.graceMs };
  if (!exitHooked) { exitHooked = true; process.once('exit', sweepPending); }
  const env = { ...process.env, ...(options.env || {}), TMPDIR: dir, TMP: dir, TEMP: dir };
  let browser;
  try {
    ownPlaywrightTemp(fs.promises);
    const launching = launchDir.run(dir, () => Promise.resolve(engine.launch({ ...options, env })));
    const deadline = (options.timeout || 30000) + (seams.graceMs === undefined ? LATE_GRACE_MS : seams.graceMs);
    browser = await raceDeadline(launching, deadline, (late) => closeAbandoned(late, dir, fsp, wait));
  } catch (err) {
    if (!err.launchAbandoned) await removeFailed(dir, fsp, seams.graceMs);
    throw err;
  }
  return ownClose(browser, dir, fsp, wait);
}

const fnSource = (fn) => (typeof fn === 'function' ? Function.prototype.toString.call(fn) : '');
const isBuiltinLoad = (fn) => {
  const s = fnSource(fn);
  return s.includes('Module._cache') && s.includes('relativeResolveCache');
};
const isBuiltinResolve = (fn) => {
  const s = fnSource(fn);
  return s.includes('Module._resolveLookupPaths') && s.includes('Module._findPath');
};

/**
 * Resolve optional `playwright` without throwing when absent.
 * Respects Node 22 `Module._resolveFilename` / `Module._load` test hooks
 * (bypassing `relativeResolveCache` when `_resolveFilename` is hooked) and
 * falls back across workspace `website/` directories before returning `null`.
 *
 * @param {{ cwd?: string, extraPaths?: string[] }} [options]
 * @returns {object|null}
 */
function resolvePlaywright(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  try {
    if (!isBuiltinResolve(Module._resolveFilename)) {
      const resolved = require.resolve('playwright');
      return isBuiltinLoad(Module._load) ? require(resolved) : require('playwright');
    }
    return require('playwright');
  } catch { /* error-ok — direct playwright resolution failed; try workspace fallback directories */ }

  const cwd = typeof opts.cwd === 'string' && opts.cwd ? opts.cwd : process.cwd();
  const rawCandidates = [
    path.join(__dirname, '..', '..', 'website'),
    path.join(cwd, 'website'),
    ...(Array.isArray(opts.extraPaths) ? opts.extraPaths : []),
  ];
  const seen = new Set();
  for (const fromDir of rawCandidates) {
    if (typeof fromDir !== 'string' || !fromDir || seen.has(fromDir)) continue;
    seen.add(fromDir);
    try {
      const resolved = require.resolve('playwright', { paths: [fromDir] });
      return require(resolved);
    } catch { /* error-ok — playwright not resolvable from this candidate; try next or return null */ }
  }
  return null;
}

module.exports = { launchBrowser, resolvePlaywright, sweepPending, pendingDirs: () => [...pending], DIR_PREFIX };
