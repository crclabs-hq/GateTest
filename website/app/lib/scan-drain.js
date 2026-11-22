'use strict';
/**
 * The deploy drain flag (2026-11-20). A deploy restart used to kill every in-flight hosted scan
 * (4-5 min of work each). Before it restarts gatetest-web, scripts/deploy/drain-wait.js writes
 * this file and waits (hard cap 300 s) for the running scans to finish; while it exists the tick
 * claims nothing new (runWorkerTick), so the running count can only fall.
 *
 * The flag is a FILE under /var/lib/gatetest (the web unit's one writable path), not process
 * memory: it survives nothing it should not, and the deploy script and the app read the same
 * bytes. Content is the epoch-seconds the drain began.
 *
 * Fail-open, always: a missing file, an unreadable one, a garbled one, or one older than
 * DRAIN_MAX_AGE_S (the deploy died without clearing it) means "not draining", so a leftover flag
 * can never stop the queue for longer than the cap plus a margin.
 */
const fs = require('node:fs');

const DRAIN_CAP_S = 300;
const DRAIN_MAX_AGE_S = DRAIN_CAP_S + 60;
const DEFAULT_DRAIN_FILE = '/var/lib/gatetest/draining';

function drainFile(env = process.env) {
  return (env && env.GATETEST_DRAIN_FILE) || DEFAULT_DRAIN_FILE;
}

/** @returns {boolean} true only for a fresh, well-formed flag */
function isDraining({ file, now = Date.now(), env = process.env, read = (f) => fs.readFileSync(f, 'utf8') } = {}) {
  let text;
  try { text = read(file || drainFile(env)); } catch { return false; } // error-ok - no flag, or unreadable: keep scanning
  const startedS = Number(String(text).trim());
  if (!Number.isFinite(startedS) || startedS <= 0) return false;
  const ageS = now / 1000 - startedS;
  return ageS >= -5 && ageS <= DRAIN_MAX_AGE_S;
}

module.exports = { isDraining, drainFile, DRAIN_CAP_S, DRAIN_MAX_AGE_S, DEFAULT_DRAIN_FILE };
