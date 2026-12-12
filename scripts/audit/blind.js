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
 * Only a missing connection counts: a database that is down or a query that fails
 * stays an ordinary not_checked on its probe.
 */

const { ok, breach, notChecked, DB_UNCONFIGURED } = require('./lib');

const ID = 'audit-blind';
const AREA = 'audit';
const KEY = 'database-unconfigured';
const BLIND_AFTER_MS = 60 * 60 * 1000; // four 15-minute runs

const isBlind = (r) => r && r.state === 'not_checked' && String(r.reason || '').includes(DB_UNCONFIGURED);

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
    return { result: { area: AREA, ...notChecked(ID, `${blind.length} database probes have read not_checked for ${minutes} min: ${DB_UNCONFIGURED} for the audit unit; a P1 finding follows at ${BLIND_AFTER_MS / 60000} min`, { value: { blindProbes: blind.length, minutes } }) }, since: start };
  }
  const item = {
    key: KEY, severity: 'P1',
    summary: `the auditor is blind to the database: ${blind.length} probes (${blind.join(', ')}) have been not_checked for ${minutes} min because ${DB_UNCONFIGURED}`,
    evidence: { probes: blind, since: start, minutes, fix: 'the audit unit needs DATABASE_URL (docs/ops/estate-audit.md, Credentials)' },
  };
  return { result: { area: AREA, ...breach(ID, [item], { value: { blindProbes: blind.length, minutes }, threshold: { afterMinutes: BLIND_AFTER_MS / 60000 } }) }, since: start };
}

module.exports = { ID, KEY, BLIND_AFTER_MS, isBlind, evaluate };
