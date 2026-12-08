'use strict';

/**
 * Named rejection handler for promises abandoned after `withCallTimeout` has
 * already rejected with `INVALID_PLAYWRIGHT_TIMEOUT` or
 * `PLAYWRIGHT_CALL_TIMEOUT`, preventing late `UnhandledPromiseRejection`
 * crashes during page teardown.
 */
function onAbandonedRejection(lateErr) {
  return lateErr;
}

function observeAbandonedRejection(promise) {
  Promise.resolve(promise).then(undefined, onAbandonedRejection);
}

/**
 * Bounded deadline wrapper for Playwright calls that do not accept a per-call
 * `{ timeout }` option (such as `page.evaluate` and `locator.evaluateAll`).
 *
 * Function name matches `WRAPPER_RE = /timeout|deadline/i` in
 * `src/core/untrusted-page-timeout.js` (GT-F.146).
 */
function withCallTimeout(promiseOrFn, timeoutMs, label = 'playwright call') {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    if (promiseOrFn && typeof promiseOrFn.then === 'function') {
      observeAbandonedRejection(promiseOrFn);
    }
    const err = new RangeError(`${label}: timeoutMs must be a finite positive number (got ${timeoutMs})`);
    err.code = 'INVALID_PLAYWRIGHT_TIMEOUT';
    return Promise.reject(err);
  }

  let task;
  try {
    task = Promise.resolve(typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn);
  } catch (err) {
    return Promise.reject(err);
  }

  let timer;
  const timerPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      observeAbandonedRejection(task);
      const err = new Error(`${label} timed out after ${timeoutMs}ms`);
      err.code = 'PLAYWRIGHT_CALL_TIMEOUT';
      reject(err);
    }, timeoutMs);
  });

  return Promise.race([task, timerPromise]).finally(() => {
    clearTimeout(timer);
  });
}

module.exports = { withCallTimeout };
