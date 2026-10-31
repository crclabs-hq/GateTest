'use strict';

/**
 * Which /admin paths the console owns. The legacy layout uses this (flag on
 * only) to leave its sidebar off the console's own screens; every other
 * /admin route keeps the legacy shell. Pure, so the layout's client shell and
 * the tests share one answer.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports -- CommonJS, so the node:test suite loads it too
const { GO_SEQUENCES } = require('./shortcuts');

const CONSOLE_PATHS = Object.freeze([
  '/admin',
  '/admin/overview',
  '/admin/system',
  ...Object.values(GO_SEQUENCES).map((t) => t.href),
]);

/** @param {string | null | undefined} pathname */
function isConsolePath(pathname) {
  if (!pathname) return false;
  const p = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  return CONSOLE_PATHS.some((c) => p === c || (c !== '/admin' && p.startsWith(`${c}/`)));
}

module.exports = { CONSOLE_PATHS, isConsolePath };
