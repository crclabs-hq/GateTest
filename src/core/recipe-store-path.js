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

const RECIPE_FILE = 'recipes.json';

/**
 * @param {{recipePath?: string, trust?: string}} [opts]
 * @param {Record<string, string|undefined>} [env]
 * @returns {{state: 'configured'|'default'|'refused', path: string|null, reason: string|null}}
 */
function resolveRecipePath(opts, env = process.env) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const trust = resolveTrust(o, env);
  if (trust.untrusted || scopedTrust() === TRUST.UNTRUSTED) {
    return {
      state: 'refused',
      path: null,
      reason: `recipes are not played back in an untrusted scan (${trust.reason || 'the enclosing scan is untrusted'})`,
    };
  }
  const explicit = typeof o.recipePath === 'string' ? o.recipePath.trim() : '';
  if (explicit) return { state: 'configured', path: path.resolve(explicit), reason: null };
  return { state: 'default', path: path.join(telemetryDir(env), RECIPE_FILE), reason: null };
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
  if (resolved.state === 'refused') return `recipe: not played back (${resolved.reason})`;
  if (stats.played > 0) {
    return `recipe: ${stats.played} fix(es) applied from the recipe store with no model call (${stats.recipes} recipe(s) in ${resolved.path})`;
  }
  if (stats.recipes === 0) return `recipe: no recipe: not played back (no recipes in ${resolved.path})`;
  return `recipe: not played back (${stats.recipes} recipe(s) in ${resolved.path}, none matched or none stable yet)`;
}

module.exports = { resolveRecipePath, countRecipes, describePlayback, RECIPE_FILE };
