'use strict';
/**
 * Where the fix path's recipe store lives, and whether it may be read at all.
 * One definition (Doctrine 4) for `gatetest fix` and the auto-PR path.
 *
 * Resolution, first match wins:
 *   1. an untrusted scan (src/core/trust-context.js, `resolveTrust` or the
 *      enclosing `runWithTrust` scope) reads NO recipe store: a recipe is a
 *      before/after text swap that is applied to a file, so one supplied by the
 *      scanned repository is an attacker-chosen edit. Refused, with the reason.
 *   2. `opts.recipePath` (the CLI's --recipe flag): an explicit file.
 *   3. `<telemetryDir>/recipes.json` (~/.gatetest/recipes.json): the account's
 *      own store, never a path inside the scanned repository.
 */

const fs = require('fs');
const path = require('path');
const { telemetryDir } = require('./telemetry-home');
const { resolveTrust, scopedTrust, TRUST } = require('./trust-context');
const { resolveTelemetry } = require('./scan-telemetry');

const RECIPE_FILE = 'recipes.json';

/**
 * Distilling a fix writes source snippets (before/after) to disk, so into the
 * DEFAULT store it happens only when telemetry is on, by the one telemetry
 * decision (scan-telemetry.js `resolveTelemetry`: GATETEST_NO_TELEMETRY,
 * GATETEST_TELEMETRY, .gatetest.json telemetry, TELEMETRY_DEFAULT). An
 * explicit store is the user's own choice and may be distilled into.
 * Playback of an existing store does not depend on it. Nothing here uploads.
 *
 * @param {{recipePath?: string, trust?: string}} [opts]
 * @param {Record<string, string|undefined>} [env]
 * @param {string} [projectRoot]  where .gatetest.json is read for the telemetry switch
 * @returns {{state: 'configured'|'default'|'refused', path: string|null, reason: string|null, distill: {allowed: boolean, why: string|null}}}
 */
function resolveRecipePath(opts, env = process.env, projectRoot) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const trust = resolveTrust(o, env);
  if (trust.untrusted || scopedTrust() === TRUST.UNTRUSTED) {
    return {
      state: 'refused',
      path: null,
      distill: { allowed: false, why: 'untrusted scan' },
      reason: `recipes are not played back in an untrusted scan (${trust.reason || 'the enclosing scan is untrusted'})`,
    };
  }
  const explicit = typeof o.recipePath === 'string' ? o.recipePath.trim() : '';
  if (explicit) return { state: 'configured', path: path.resolve(explicit), reason: null, distill: { allowed: true, why: null } };
  const tel = resolveTelemetry(projectRoot, env);
  return {
    state: 'default',
    path: path.join(telemetryDir(env), RECIPE_FILE),
    reason: null,
    distill: tel.enabled
      ? { allowed: true, why: null }
      : { allowed: false, why: `telemetry is off (${tel.detail})` },
  };
}

/** Number of recipes in the store, or 0 when it does not exist / is unreadable. */
function countRecipes(storePath) {
  try {
    if (!storePath || !fs.existsSync(storePath)) return 0;
    const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    return Array.isArray(parsed && parsed.recipes) ? parsed.recipes.length : 0;
  } catch {
    return 0;
  }
}

/**
 * The one line the fix report prints about recipe playback; never silent.
 * @param {{state: string, path: string|null, reason: string|null}} resolved
 * @param {{played: number, recipes: number}} stats
 */
function describePlayback(resolved, stats) {
  const noLearn = resolved.state === 'default' && resolved.distill && !resolved.distill.allowed
    ? `; new fixes are not saved as recipes: ${resolved.distill.why}` : '';
  return describePlayed(resolved, stats) + noLearn;
}

function describePlayed(resolved, stats) {
  if (resolved.state === 'refused') return `recipe: not played back (${resolved.reason})`;
  if (stats.played > 0) {
    return `recipe: ${stats.played} fix(es) applied from the recipe store with no model call (${stats.recipes} recipe(s) in ${resolved.path})`;
  }
  if (stats.recipes === 0) return `recipe: no recipe: not played back (no recipes in ${resolved.path})`;
  return `recipe: not played back (${stats.recipes} recipe(s) in ${resolved.path}, none matched or none stable yet)`;
}

module.exports = { resolveRecipePath, countRecipes, describePlayback, RECIPE_FILE };
