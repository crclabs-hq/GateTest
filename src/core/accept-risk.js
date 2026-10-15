'use strict';

/**
 * Accepted risk overrides — a RECORDED, EXPIRING alternative to
 * `.gatetestignore` for a finding that is real but accepted, not wrong.
 *
 * Complaint C8 (dev.to quality-gate posts, G2): teams route around gates
 * that cannot be overridden — the UNRECORDED bypass is the actual complaint,
 * not the override itself. `.gatetestignore` already covers "this rule is
 * wrong about my repo" — a silent, permanent suppression with no reason and
 * no expiry (src/core/ignore-file.js). An accepted risk is the other case:
 * "this finding is right, we accept it anyway, here is why, and here is
 * when we stop accepting it." It never disappears from the report (it moves
 * to a separate `overrides[]` array, never the suppressed list), and an
 * expired override blocks again with a message naming it — never silent
 * (Bible Forbidden #16).
 *
 * IDENTITY: the SAME finding id every other surface already uses —
 * `${module}:${checkName}`, exactly `f.id` in src/core/finding-registry.js
 * and `issues[].id` in `gatetest --format json` — never a second identity
 * scheme (doctrine #4, "one definition, imported").
 *
 * TWO SOURCES, ONE SHAPE — `{ id, reason, by, until, created }`:
 *   - `.gatetest/accepted-risks.json`, an array reviewed in PRs like any
 *     other repo file (loadAcceptedRisks / saveAcceptedRisks).
 *   - `--accept-risk <id> --reason "<text>" [--until YYYY-MM-DD] [--by name]`
 *     (repeatable; parseAcceptRiskArgs). `--persist` writes the CLI
 *     overrides into the file; without it they apply for this run only.
 *
 * NOTHING IS ACCEPTED FOREVER (move 3 audit, 2026-10-15): `--until` was
 * optional and `isExpired(null)` is false, so every override written
 * without one was permanent — `.gatetestignore` with a reason attached.
 * Every override now resolves to an expiry (resolveExpiry):
 *   explicit        `until` given — used as written (must be a real date)
 *   default         CLI, no `--until` → today + 90 days, printed
 *   legacy-default  file entry with no valid `until` but a `created`
 *                   stamp → created + 90 days, warned every run
 *   undated         file entry with neither → applies, warned every run
 *                   ("will not expire until you add one"); the one case
 *                   with no date to count from, so it is shouted, not
 *                   guessed — a made-up expiry would be a surprise block.
 * One defect reported by several modules is covered by one record
 * (src/core/finding-registry.js `propagateOverrides`).
 */

const fs = require('fs');
const path = require('path');

const ACCEPTED_RISKS_RELPATH = path.join('.gatetest', 'accepted-risks.json');
/** The same path, '/'-joined, for messages (identical on every OS). */
const ACCEPTED_RISKS_DISPLAY = '.gatetest/accepted-risks.json';

/** How long an override with no `--until` is accepted for. */
const DEFAULT_OVERRIDE_DAYS = 90;

/** Every value `untilSource` may take — see the header. */
const UNTIL_SOURCES = Object.freeze(['explicit', 'default', 'legacy-default', 'undated']);

const DAY_MS = 24 * 60 * 60 * 1000;
const UNTIL_SHAPE = /^\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z?)?$/;

/**
 * A YYYY-MM-DD (or full ISO) string that names a real calendar date.
 * `new Date('2026-02-31')` rolls over to March 3, so the date part must
 * survive the round trip.
 * @param {unknown} until
 */
function isValidUntil(until) {
  if (typeof until !== 'string' || !UNTIL_SHAPE.test(until)) return false;
  const d = new Date(until);
  if (Number.isNaN(d.getTime())) return false;
  return d.toISOString().slice(0, 10) === until.slice(0, 10);
}

/** `date` + `days`, as YYYY-MM-DD (UTC). */
function addDays(date, days) {
  return new Date(date.getTime() + days * DAY_MS).toISOString().slice(0, 10);
}

/** Absolute path to `.gatetest/accepted-risks.json` under a project root. */
function acceptedRisksPath(projectRoot) {
  return path.join(projectRoot || process.cwd(), ACCEPTED_RISKS_RELPATH);
}

/**
 * Read `.gatetest/accepted-risks.json`. Never throws — an absent, unreadable
 * or malformed file reads as "no overrides on record", the same convention
 * `.gatetestignore` and the baseline file use.
 * @param {string} projectRoot
 * @returns {Array<{id:string, reason?:string, by?:string, until?:string, created?:string}>}
 */
function loadAcceptedRisks(projectRoot) {
  try {
    const text = fs.readFileSync(acceptedRisksPath(projectRoot), 'utf-8');
    const data = JSON.parse(text);
    return Array.isArray(data) ? data.filter((o) => o && typeof o.id === 'string') : [];
  } catch { return []; } // error-ok — no file / unreadable / malformed: no overrides on record
}

/**
 * Write the overrides array to `.gatetest/accepted-risks.json`, creating the
 * directory if needed. Used by `--accept-risk --persist`.
 * @param {string} projectRoot
 * @param {Array<object>} overrides
 * @returns {string} the path written
 */
function saveAcceptedRisks(projectRoot, overrides) {
  const file = acceptedRisksPath(projectRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Only the recorded fields go to disk. `untilSource` / `invalidUntil` are
  // derived per run; a defaulted `until` IS written, so the file states the
  // expiry the run printed and the next run reads it as explicit.
  const records = (overrides || []).map(({ untilSource: _s, invalidUntil: _i, untilInvalid: _u, ...rest }) => rest);
  fs.writeFileSync(file, `${JSON.stringify(records, null, 2)}\n`, 'utf-8');
  return file;
}

/**
 * Is `until` in the past relative to `now`? An unparsable date never
 * silently expires — that would turn a typo into a surprise block.
 * @param {string|null|undefined} until  YYYY-MM-DD or any Date-parsable string
 * @param {Date} [now]
 */
function isExpired(until, now = new Date()) {
  if (!until) return false;
  const d = new Date(until);
  if (Number.isNaN(d.getTime())) return false;
  return d.getTime() < now.getTime();
}

/**
 * Parse the repeatable `--accept-risk <id> --reason "<text>" [--until d]
 * [--by name]` groups out of raw argv, leaving every other token untouched
 * for `src/core/cli-args.js`'s generic parser.
 *
 * Grammar: each `--accept-risk <id>` opens a new group; a `--reason` /
 * `--until` / `--by` that follows (before the next `--accept-risk` or the
 * end of argv) belongs to it. `--persist` is a bare flag, order-independent.
 *
 * Missing `--reason` is never silently applied (Bible Forbidden #16): the
 * group is still returned (so the caller can name it in an error) but with
 * `reason: null`; the caller decides fatal-vs-warning and drops it from the
 * active override set when non-fatal.
 *
 * @param {string[]} argv
 * @returns {{ overrides: Array<{id:string, reason:string|null, by:string|null, until:string|null}>,
 *             persist: boolean, errors: string[], remainingArgv: string[] }}
 */
function parseAcceptRiskArgs(argv) {
  const overrides = [];
  const errors = [];
  const remainingArgv = [];
  let persist = false;
  let current = null;

  const flush = () => {
    if (!current) return;
    if (!current.reason) {
      errors.push(`--accept-risk ${current.id}: missing --reason — an override is never applied without one`);
    }
    overrides.push(current);
    current = null;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--accept-risk') {
      flush();
      const next = argv[i + 1];
      if (!next || (typeof next === 'string' && next.startsWith('--'))) {
        errors.push('--accept-risk needs a finding id');
        continue;
      }
      current = { id: argv[++i], reason: null, by: null, until: null };
    } else if (arg === '--reason' && current) {
      current.reason = argv[++i] || null;
    } else if (arg === '--until' && current) {
      current.until = argv[++i] || null;
      // A typo'd date used to read as "never expires" (isExpired on an
      // unparsable date is false) — a permanent override nobody chose.
      if (current.until !== null && !isValidUntil(current.until)) {
        errors.push(`--accept-risk ${current.id}: --until "${current.until}" is not a date (YYYY-MM-DD)`);
        current.untilInvalid = true;
      }
    } else if (arg === '--by' && current) {
      current.by = argv[++i] || null;
    } else if (arg === '--persist') {
      persist = true;
    } else {
      remainingArgv.push(arg);
    }
  }
  flush();
  return { overrides, persist, errors, remainingArgv };
}

/**
 * Where an override's expiry comes from, and what it is. Pure.
 *
 * @param {{until?:string|null, created?:string|null}} o
 * @param {'cli'|'file'} origin  a CLI group gets the printed 90-day default;
 *                               a file entry is legacy and is warned about
 * @param {Date} now
 * @returns {{ until: string|null, untilSource: string }}
 */
function resolveExpiry(o, origin, now) {
  if (isValidUntil(o.until)) return { until: o.until, untilSource: 'explicit' };
  if (origin === 'cli') return { until: addDays(now, DEFAULT_OVERRIDE_DAYS), untilSource: 'default' };
  const created = typeof o.created === 'string' ? new Date(o.created) : null;
  if (created && !Number.isNaN(created.getTime())) {
    return { until: addDays(created, DEFAULT_OVERRIDE_DAYS), untilSource: 'legacy-default' };
  }
  return { until: null, untilSource: 'undated' };
}

/**
 * Merge file-recorded overrides with CLI-supplied ones into one list, CLI
 * winning on a shared id (an operator overriding the record for this run).
 * Drops any override with no reason, or with an `--until` that is not a
 * date — the parser already reported why. A file entry's age is read from
 * its own `created` (never stamped with this run's time — that would let an
 * undated record restart its 90 days on every run); a new CLI group is
 * stamped `created` now.
 * @param {Array<object>} fileOverrides
 * @param {Array<object>} cliOverrides
 * @param {{now?: Date}} [opts]
 */
function mergeOverrides(fileOverrides, cliOverrides, opts = {}) {
  const now = opts.now || new Date();
  const nowIso = now.toISOString();
  const byId = new Map();
  for (const o of fileOverrides || []) {
    if (!o || !o.id || !o.reason) continue;
    const expiry = resolveExpiry(o, 'file', now);
    // A file `until` that is not a date is named in the warning, then
    // treated as absent — never as "never expires".
    const invalid = o.until && expiry.untilSource !== 'explicit' ? { invalidUntil: String(o.until) } : {};
    byId.set(o.id, { by: null, ...o, created: o.created || null, ...expiry, ...invalid });
  }
  for (const o of cliOverrides || []) {
    if (!o || !o.id || !o.reason || o.untilInvalid) continue;
    const { invalidUntil: _dropped, ...previous } = byId.get(o.id) || {};
    byId.set(o.id, { created: nowIso, ...previous, ...o, ...resolveExpiry(o, 'cli', now) });
  }
  return [...byId.values()];
}

/**
 * The lines the CLI prints (stderr) about every expiry nobody chose. Never
 * silent: a defaulted or missing expiry is exactly what used to make an
 * override permanent without anyone deciding so.
 * @param {Array<object>} overrides  mergeOverrides output
 * @returns {string[]}
 */
function expiryNotices(overrides) {
  const lines = [];
  for (const o of overrides || []) {
    const bad = o.invalidUntil ? ` ("until": "${o.invalidUntil}" is not a date)` : '';
    if (o.untilSource === 'default') {
      lines.push(`accepted risk ${o.id}: no --until given — expires ${o.until} (${DEFAULT_OVERRIDE_DAYS}-day default). Pass --until YYYY-MM-DD to choose.`);
    } else if (o.untilSource === 'legacy-default') {
      lines.push(`accepted risk ${o.id} in ${ACCEPTED_RISKS_DISPLAY} has no valid "until"${bad} — treated as expiring ${o.until} (${DEFAULT_OVERRIDE_DAYS} days after it was recorded). Add an "until" to make it explicit.`);
    } else if (o.untilSource === 'undated') {
      lines.push(`accepted risk ${o.id} in ${ACCEPTED_RISKS_DISPLAY} has no valid "until"${bad} and no "created" date — it will not expire until you add an "until".`);
    }
  }
  return lines;
}

/**
 * Build a matcher from a merged override list.
 * @param {Array<object>} overrides
 * @param {{now?: Date}} [opts]
 * @returns {{ match: (id:string) => null | {override:object, expired:boolean} }}
 */
function buildOverrideMatcher(overrides, opts = {}) {
  const now = opts.now || new Date();
  const byId = new Map();
  for (const o of overrides || []) {
    if (o && o.id) byId.set(o.id, o);
  }
  return {
    match(id) {
      const override = byId.get(id);
      if (!override) return null;
      return { override, expired: isExpired(override.until, now) };
    },
  };
}

module.exports = {
  ACCEPTED_RISKS_RELPATH,
  DEFAULT_OVERRIDE_DAYS,
  UNTIL_SOURCES,
  isValidUntil,
  resolveExpiry,
  expiryNotices,
  acceptedRisksPath,
  loadAcceptedRisks,
  saveAcceptedRisks,
  isExpired,
  parseAcceptRiskArgs,
  mergeOverrides,
  buildOverrideMatcher,
};
