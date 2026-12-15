'use strict';

/**
 * timer-liveness: every box timer must be active and have fired inside its own
 * cadence (systemctl show, no privilege needed), and the queue-drain service
 * must be running. A timer that stopped firing is silent by construction: the
 * work it did just stops.
 *
 * Each timer has its own stale-after, about four cadences. A timer never fired
 * since it was enabled is not_checked for that unit (a fresh enable is not a
 * proof of life); systemctl unreadable is not_checked for the probe.
 */

const { ok, breach, notChecked } = require('../lib');

const ID = 'timer-liveness';
const MIN = 60 * 1000;
const TIMERS = Object.freeze([
  { unit: 'gatetest-tick.timer', staleMs: 10 * MIN, severity: 'P0' },
  { unit: 'gatetest-watches.timer', staleMs: 20 * MIN, severity: 'P1' },
  { unit: 'gatetest-pull-deploy.timer', staleMs: 20 * MIN, severity: 'P1' },
  { unit: 'gatetest-db-backup.timer', staleMs: 36 * 60 * MIN, severity: 'P0' },
  { unit: 'gatetest-db-verify.timer', staleMs: 8 * 24 * 60 * MIN, severity: 'P1' },
  { unit: 'gatetest-estate-sweep.timer', staleMs: 36 * 60 * MIN, severity: 'P2' },
  { unit: 'gatetest-patch-floors.timer', staleMs: 36 * 60 * MIN, severity: 'P2' },
  { unit: 'gatetest-retention.timer', staleMs: 36 * 60 * MIN, severity: 'P2' },
]);
/** Timer units in the repo this probe does not watch, each with why (tests/audit-timer-coverage.test.js fails on one in neither list). */
const UNWATCHED = Object.freeze({
  'gatetest-audit.timer': 'runs this probe: a dead one cannot report itself',
  'gatetest-backup-ingest.timer': 'runs on the backup box, not on the box this probe reads',
  'gatetest-digest.timer': 'bootstrap.sh does not install it, and no record says it runs on gatetest-1',
  'gatetest-self-scan.timer': 'its install on gatetest-1 is still open (blocking-on-craig.json self-scan-timer-install-2026-11-22)',
});
const SERVICES = Object.freeze([{ unit: 'gatetest-queue-drain.service', severity: 'P0' }]);

/** `systemctl show -p A -p B` output as an object. */
function parseShow(text) {
  const out = {};
  for (const line of String(text || '').split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1).trim();
  }
  return out;
}

/**
 * `systemctl show` prints `Sun 2026-11-29 19:48:42 UTC` (run with TZ=UTC; the
 * `--timestamp=unix` flag is not honoured for this property on systemd 255) or
 * `@<seconds>`; `n/a` and empty are no timestamp.
 */
function parseTimestamp(v) {
  const s = String(v || '').trim();
  const unix = /^@(\d+)$/.exec(s);
  if (unix) return Number(unix[1]) * 1000;
  const m = /^(?:\w{3} )?(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC$/.exec(s);
  return m ? Date.parse(`${m[1]}T${m[2]}Z`) : null;
}

async function show(ctx, unit, props) {
  return ctx.exec('systemctl', ['show', unit, ...props.flatMap((p) => ['-p', p])], { env: { TZ: 'UTC' } });
}

async function checkTimer(ctx, t, now) {
  const r = await show(ctx, t.unit, ['ActiveState', 'LastTriggerUSec']);
  if (!r.ok) return { gap: `${t.unit}: systemctl unreadable (${r.error || r.stderr || `exit ${r.code}`})`.slice(0, 160) };
  const s = parseShow(r.stdout);
  if (s.ActiveState !== 'active') {
    return { breach: { key: t.unit, severity: t.severity, summary: `${t.unit} is ${s.ActiveState || 'unknown'}, not active`, evidence: { activeState: s.ActiveState || null } } };
  }
  const last = parseTimestamp(s.LastTriggerUSec);
  if (last === null) return { gap: `${t.unit}: active but has never fired since it was enabled` };
  const ageMs = now - last;
  if (ageMs > t.staleMs) {
    return { breach: { key: t.unit, severity: t.severity, summary: `${t.unit} last fired ${Math.round(ageMs / MIN)} min ago (stale after ${Math.round(t.staleMs / MIN)} min)`, evidence: { lastTriggerAt: new Date(last).toISOString(), staleAfterMin: Math.round(t.staleMs / MIN) } } };
  }
  return {};
}

async function checkService(ctx, s) {
  const r = await show(ctx, s.unit, ['ActiveState']);
  if (!r.ok) return { gap: `${s.unit}: systemctl unreadable (${r.error || r.stderr || `exit ${r.code}`})`.slice(0, 160) };
  const state = parseShow(r.stdout).ActiveState;
  if (state === 'active') return {};
  return { breach: { key: s.unit, severity: s.severity, summary: `${s.unit} is ${state || 'unknown'}, not active`, evidence: { activeState: state || null } } };
}

async function run(ctx) {
  const now = ctx.now.getTime();
  const results = [];
  for (const t of TIMERS) results.push(await checkTimer(ctx, t, now));
  for (const s of SERVICES) results.push(await checkService(ctx, s));
  const breaches = results.filter((x) => x.breach).map((x) => x.breach);
  const gaps = results.filter((x) => x.gap).map((x) => x.gap);
  const value = { units: TIMERS.length + SERVICES.length, gaps: gaps.length };
  if (breaches.length) return breach(ID, breaches, { value, notCheckedUnits: gaps });
  if (gaps.length === results.length) return notChecked(ID, gaps[0]);
  return ok(ID, { value, notCheckedUnits: gaps });
}

module.exports = { id: ID, area: 'runtime', run, TIMERS, SERVICES, UNWATCHED, parseShow, parseTimestamp };
