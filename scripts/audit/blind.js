'use strict';

/**
 * audit-blind (ADR-037): the auditor reporting on its own sight. Measured
 * 2026-12-12: four database probes read not_checked for days because the audit
 * unit had no DATABASE_URL, and a not_checked opens nothing by design (unknown is
 * not a breach). That is right for one run and wrong for days. This is a computed
 * result beside the probes (not a probe: it needs a clock between runs):
 *
 *   no database probe is blind for lack of configuration -> ok
 *   blind for less than BLIND_AFTER_MS                   -> not_checked (said, no issue yet)
 *   blind for BLIND_AFTER_MS or longer                   -> breach P1, through the normal issue path
 *
 * The clock is its own file (blind.json), so the emitter's state.json is untouched.
 * Blind means no connection: not configured, or a sustained failure to connect (malformed
 * URL, refused, bad password, timeout; context.js rewrites those to one fixed phrase). One
 * query's own error on a working connection stays an ordinary not_checked on its probe.
 * The alarm names probe ids and minutes only: never a reason, URL, host or credential.
 */

const { ok, breach, notChecked, DB_UNCONFIGURED } = require('./lib');
const { DB_UNREADABLE } = require('./db-fault');

const ID = 'audit-blind';
const AREA = 'audit';
const KEY = 'database-unconfigured';
const BLIND_AFTER_MS = 60 * 60 * 1000; // four 15-minute runs

const isBlind = (r) => r && r.state === 'not_checked' && [DB_UNCONFIGURED, DB_UNREADABLE].some((p) => String(r.reason || '').includes(p));

/**
 * @param {{results: object[], since: string|null, now: Date}} p since: when the current blind spell began (blind.json)
 * @returns {{result: object, since: string|null}}
 */
function evaluate({ results, since, now }) {
  const blind = results.filter(isBlind).map((r) => r.id);
  if (!blind.length) return { result: { area: AREA, ...ok(ID, { value: { blindProbes: 0 } }) }, since: null };
  const start = since && Number.isFinite(Date.parse(since)) ? since : now.toISOString();
  const ageMs = now.getTime() - Date.parse(start);
  const minutes = Math.floor(ageMs / 60000);
  if (ageMs < BLIND_AFTER_MS) {
    return { result: { area: AREA, ...notChecked(ID, `${blind.length} database probes have read not_checked for ${minutes} min: the audit cannot read the database; a P1 finding follows at ${BLIND_AFTER_MS / 60000} min`, { value: { blindProbes: blind.length, minutes } }) }, since: start };
  }
  const item = {
    key: KEY, severity: 'P1',
    summary: `the auditor is blind to the database: ${blind.length} probes (${blind.join(', ')}) have been not_checked for ${minutes} min because it cannot read the database (not configured, or the connection fails)`,
    evidence: { probes: blind, since: start, minutes, fix: 'the audit unit needs a working DATABASE_URL (docs/ops/estate-audit.md, Credentials); the journal names the cause' },
  };
  return { result: { area: AREA, ...breach(ID, [item], { value: { blindProbes: blind.length, minutes }, threshold: { afterMinutes: BLIND_AFTER_MS / 60000 } }) }, since: start };
}

module.exports = { ID, KEY, BLIND_AFTER_MS, isBlind, evaluate };
