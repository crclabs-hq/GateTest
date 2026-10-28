'use strict';
/**
 * tallrig-env-pull-dryrun.js — planning and reporting for `tallrig-env-pull.js --dry-run`.
 *
 * A dry run runs the whole pipeline (whoami, fetch, validate, merge, drop
 * guard) and writes nothing. This file turns its result into a plan and into
 * lines to print. It prints NAMES and reason codes only: never a value, never
 * a fingerprint. Tallrig's values are compared with the app env file's by
 * fingerprint, in memory, and only the names that differ are reported.
 */

const fs = require('node:fs');
const path = require('node:path');

const LIB = path.join(__dirname, '..', '..', 'website', 'app', 'lib');
const { parseEnvFile } = require(path.join(LIB, 'secrets', 'render-env.js'));
const { fingerprint } = require(path.join(LIB, 'secrets', 'crypto.js'));

/** The app env file the web unit loads first: GATETEST_APP_ENV_FILE, else the installer's GATETEST_APP_ENV_PATH, else the checkout's own. */
function appEnvFilePath(env = process.env) {
  for (const k of ['GATETEST_APP_ENV_FILE', 'GATETEST_APP_ENV_PATH']) {
    if (typeof env[k] === 'string' && env[k].trim()) return env[k].trim();
  }
  return path.join(__dirname, '..', '..', 'website', '.env.local');
}

/** @returns {Map<string,string>|null} null when the file cannot be read (the overlap is then "not checked") */
function readAppEnv(env = process.env) {
  try { return parseEnvFile(fs.readFileSync(appEnvFilePath(env), 'utf8')); } catch { return null; }
}

/** A name from Tallrig is data: only name characters reach the terminal. */
const safeName = (n) => String(n).replace(/[^A-Za-z0-9_]/g, '?').slice(0, 80);

/**
 * What a real pull would do, from the merged result.
 * `overlap` lists names whose Tallrig value would override a DIFFERENT value in
 * the app env file (null = the file could not be read: not checked).
 * @returns {{write:string[], remove:string[], held:string[], kept:string[], refused:Array<{name:string,reason:string}>, overlap:string[]|null}}
 */
function planDryRun({ current, final, refused, keptNames, dropped, held, appEnv }) {
  const write = [...final.keys()].filter((n) => !current.has(n) || current.get(n) !== final.get(n)).sort();
  const overlap = appEnv
    ? [...final.keys()].filter((n) => appEnv.has(n) && fingerprint(appEnv.get(n)) !== fingerprint(final.get(n))).sort()
    : null;
  return {
    write, remove: held ? [] : dropped, held: held ? dropped : [],
    kept: keptNames.filter((n) => current.has(n)).sort(), refused, overlap,
  };
}

const list = (names) => (names.length ? names.map(safeName).join(' ') : '-');

/** Lines for stdout. A failed or rate-limited dry run has no plan: its reason is the whole report. */
function formatReport(r) {
  const head = `[env-pull] dry-run state=${r.state} reason=${r.reason || '-'} fetched=${r.fetched}: nothing was written`;
  const p = r.plan;
  if (!p) return [head];
  const out = [head, `[env-pull] would write (${p.write.length}): ${list(p.write)}`, `[env-pull] would remove (${p.remove.length}): ${list(p.remove)}`];
  if (p.held.length) out.push(`[env-pull] HELD by the drop guard (${p.held.length}, would_drop_keys; a real pull needs the panel's confirm): ${list(p.held)}`);
  if (p.kept.length) out.push(`[env-pull] kept at the last good value (${p.kept.length}; unreadable or invalid in Tallrig): ${list(p.kept)}`);
  out.push(`[env-pull] refused (${p.refused.length}): ${p.refused.length ? p.refused.map((x) => `${safeName(x.name)}=${safeName(x.reason)}`).join(' ') : '-'}`);
  if (p.overlap === null) out.push('[env-pull] .env.local overlap: NOT CHECKED (the app env file could not be read)');
  else out.push(`[env-pull] also in .env.local with a DIFFERENT value, so Tallrig's value will win (${p.overlap.length}): ${list(p.overlap)}`);
  return out;
}

module.exports = { appEnvFilePath, readAppEnv, planDryRun, formatReport, safeName };
