'use strict';
/**
 * Every timer unit in the repo is watched by the timer-liveness probe, or named
 * in UNWATCHED with a reason: a new timer nobody watches stops in silence.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { TIMERS, UNWATCHED } = require('../scripts/audit/probes/timer-liveness');

const ROOT = path.join(__dirname, '..');
const FILES = ['infra', 'scripts'].flatMap((dir) => fs.readdirSync(path.join(ROOT, dir), { recursive: true }).map((f) => path.join(dir, String(f))))
  .filter((f) => /^gatetest-.*\.timer$/.test(path.basename(f)));
const MIN = 60 * 1000;

/** Units in neither list, in both, listed with no file, or exempt with no reason. */
function problems(files, timers, unwatched) {
  const units = files.map((f) => path.basename(f));
  const watched = timers.map((t) => t.unit);
  return [
    ...units.filter((u) => !watched.includes(u) && !(u in unwatched)).map((u) => `${u}: not watched and not exempt`),
    ...watched.filter((u) => u in unwatched).map((u) => `${u}: watched and exempt`),
    ...[...watched, ...Object.keys(unwatched)].filter((u) => !units.includes(u)).map((u) => `${u}: no such unit in the repo`),
    ...Object.keys(unwatched).filter((u) => !String(unwatched[u]).trim()).map((u) => `${u}: exempt with no reason`),
  ];
}

/** Milliseconds between runs, from the unit's own schedule; null when this test cannot read it. */
function cadence(text) {
  const every = /^OnUnitActiveSec=(\d+)min$/m.exec(text);
  if (every) return Number(every[1]) * MIN;
  const day = /^OnCalendar=(?:([A-Z][a-z]{2}) )?\*-\*-\* \d{2}:\d{2}:\d{2}(?: UTC)?$/m.exec(text);
  return day ? (day[1] ? 7 : 1) * 24 * 60 * MIN : null;
}

describe('every timer unit is watched', () => {
  it('each is in TIMERS or UNWATCHED, never both, never neither', () => {
    assert.ok(FILES.length >= 11, `read ${FILES.length} timer units`);
    assert.deepEqual(problems(FILES, TIMERS, UNWATCHED), []);
  });
  it('control: a new unit, a stale entry, a double entry and a blank reason each fail', () => {
    const t = [{ unit: 'a.timer' }];
    assert.deepEqual(problems(['x/a.timer'], t, {}), []);
    assert.match(problems(['x/a.timer', 'x/b.timer'], t, {}).join(), /b\.timer: not watched/);
    assert.match(problems([], t, {}).join(), /no such unit/);
    assert.match(problems(['x/a.timer'], t, { 'a.timer': 'y' }).join(), /watched and exempt/);
    assert.match(problems(['x/b.timer'], [], { 'b.timer': ' ' }).join(), /no reason/);
  });
  it('each stale-after allows one whole cadence of the unit file and at most five', () => {
    for (const t of TIMERS) {
      const every = cadence(fs.readFileSync(path.join(ROOT, FILES.find((f) => path.basename(f) === t.unit)), 'utf8'));
      assert.ok(every !== null, `${t.unit}: schedule not read`);
      assert.ok(t.staleMs > every && t.staleMs <= 5 * every, `${t.unit}: every ${every / MIN} min, stale after ${t.staleMs / MIN} min`);
    }
    assert.equal(cadence('OnCalendar=*-*-* 03:17:00\n'), 24 * 60 * MIN);
    assert.equal(cadence('OnCalendar=Sun *-*-* 04:30:00 UTC\n'), 7 * 24 * 60 * MIN);
    assert.equal(cadence('OnCalendar=hourly\n'), null);
  });
  it('the self-scan exemption ends with the open step it names', () => {
    if (!UNWATCHED['gatetest-self-scan.timer']) return;
    const text = JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/ops/blocking-on-craig.json'), 'utf8')));
    const item = /\{[^{}]*"id":"self-scan-timer-install-2026-11-22"[^{}]*\}/.exec(text);
    assert.ok(item && /"done":false/.test(item[0]), 'installed: move gatetest-self-scan.timer from UNWATCHED to TIMERS');
  });
});
