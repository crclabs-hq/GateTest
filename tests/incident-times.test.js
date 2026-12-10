// =============================================================================
// The SLA service credit is computable from the published incident record
// =============================================================================
// Incident startedAt / endedAt are validated by lib/public-status.js and the
// credit arithmetic lives beside the SLA constants in legal/_facts.js
// (GT-C.1). Split from public-status.test.js to keep that legacy file's size.
'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { validateIncidents } = require('../website/app/lib/public-status.js');
const { incidentDurationMs, formatDuration, majorOutageMs } = require('../website/app/legal/_facts.js');
const data = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'website/app/data/incidents.json'), 'utf8'));

describe('incident times and the service credit', () => {
  // The SLA's service credit is counted from startedAt / endedAt, so the
  // published record must make it computable (review of the legal policy set).
  it('times: null means not recorded; a malformed, reversed or premature time is refused', () => {
    const good = { date: '2026-09-15', title: 't', components: ['API'], impact: 'minor', resolved: true, summary: 's' };
    assert.deepStrictEqual(validateIncidents([{ ...good, startedAt: null, endedAt: null }]), [], 'not recorded is allowed and says so');
    assert.deepStrictEqual(validateIncidents([{ ...good, startedAt: '2026-09-15T10:00:00Z', endedAt: '2026-09-15T11:30:00Z' }]), []);
    assert.ok(validateIncidents([{ ...good, startedAt: '2026-09-15' }]).some((p) => /startedAt/.test(p)), 'a bare date is not a time');
    assert.ok(validateIncidents([{ ...good, startedAt: 'about ten' }]).some((p) => /startedAt/.test(p)));
    assert.ok(validateIncidents([{ ...good, endedAt: '2026-09-15T11:30:00Z' }]).some((p) => /needs a recorded start/.test(p)));
    assert.ok(validateIncidents([{ ...good, startedAt: '2026-09-15T12:00:00Z', endedAt: '2026-09-15T11:30:00Z' }]).some((p) => /before startedAt/.test(p)));
    assert.ok(validateIncidents([{ ...good, resolved: false, startedAt: '2026-09-15T10:00:00Z', endedAt: '2026-09-15T11:30:00Z' }]).some((p) => /ongoing/.test(p)));
  });

  it('CONTROL PAIR: a major incident cannot be published as resolved without both times; a minor one, or an open major one, can', () => {
    const major = { date: '2026-09-15', title: 't', components: ['Hosted scans'], impact: 'major', resolved: true, summary: 's' };
    for (const partial of [{}, { startedAt: null, endedAt: null }, { startedAt: '2026-09-15T10:00:00Z' }]) {
      assert.ok(validateIncidents([{ ...major, ...partial }]).some((p) => /resolved major incident needs startedAt and endedAt/.test(p)), JSON.stringify(partial));
    }
    assert.deepStrictEqual(validateIncidents([{ ...major, startedAt: '2026-09-15T10:00:00Z', endedAt: '2026-09-15T14:00:00Z' }]), []);
    assert.deepStrictEqual(validateIncidents([{ ...major, impact: 'minor' }]), [], 'the rule is for major incidents');
    assert.deepStrictEqual(validateIncidents([{ ...major, resolved: false, startedAt: '2026-09-15T10:00:00Z' }]), [], 'an open major incident has a start and no end yet');
    for (const inc of data.incidents) assert.ok('startedAt' in inc && 'endedAt' in inc, `"${inc.title}" must state its times, or null for not recorded`);
  });

  it('the credit is computable: duration per incident, and major-outage time per UTC month, clipped and never guessed', () => {
    const inc = (o) => ({ date: '2026-10-31', title: 't', components: ['Hosted scans'], impact: 'major', resolved: true, summary: 's', ...o });
    assert.strictEqual(incidentDurationMs(inc({ startedAt: '2026-10-10T00:00:00Z', endedAt: '2026-10-10T03:20:00Z' })), 200 * 60_000);
    assert.strictEqual(incidentDurationMs(inc({ startedAt: null, endedAt: null })), null);
    assert.strictEqual(incidentDurationMs(null), null);
    assert.strictEqual(formatDuration(45 * 60_000), '45 min');
    assert.strictEqual(formatDuration(200 * 60_000), '3 h 20 min');
    assert.strictEqual(formatDuration(52 * 3_600_000), '2 days 4 h');
    const H = 3_600_000;
    const list = [
      inc({ startedAt: '2026-10-10T00:00:00Z', endedAt: '2026-10-11T06:00:00Z' }), // 30 h in October
      inc({ startedAt: '2026-10-31T20:00:00Z', endedAt: '2026-11-01T02:00:00Z' }), // 4 h October, 2 h November
      inc({ impact: 'minor', startedAt: '2026-10-05T00:00:00Z', endedAt: '2026-10-06T00:00:00Z' }), // not major: counts nothing
      inc({ startedAt: null, endedAt: null, resolved: true }), // not recorded: counts nothing
      'garbage', null,
    ];
    const after = Date.parse('2026-12-01T00:00:00Z');
    assert.strictEqual(majorOutageMs(list, 2026, 10, after), 34 * H);
    assert.strictEqual(majorOutageMs({ incidents: list }, 2026, 11, after), 2 * H);
    assert.strictEqual(majorOutageMs(list, 2026, 9, after), 0);
    // Overlapping records are one outage: shared time counts once.
    const day = (s, e) => inc({ startedAt: `2026-10-20T${s}:00Z`, endedAt: `2026-10-20T${e}:00Z` });
    assert.strictEqual(majorOutageMs([day('10:00', '12:00'), day('11:00', '13:00')], 2026, 10, after), 3 * H, 'overlap');
    assert.strictEqual(majorOutageMs([day('10:00', '14:00'), day('11:00', '12:00')], 2026, 10, after), 4 * H, 'nested');
    assert.strictEqual(majorOutageMs([day('11:00', '12:00'), day('10:00', '14:00')], 2026, 10, after), 4 * H, 'nested, record order reversed');
    assert.strictEqual(majorOutageMs([day('10:00', '12:00'), day('12:00', '13:00')], 2026, 10, after), 3 * H, 'adjacent');
    assert.strictEqual(majorOutageMs([day('10:00', '11:00'), day('12:00', '13:00')], 2026, 10, after), 2 * H, 'disjoint still adds');
    // An open major incident runs to now.
    const open = [inc({ resolved: false, startedAt: '2026-10-10T00:00:00Z' })];
    assert.strictEqual(majorOutageMs(open, 2026, 10, Date.parse('2026-10-10T05:00:00Z')), 5 * H);
    assert.strictEqual(majorOutageMs(null, 2026, 10, after), 0);
    // The SLA's own numbers turn that total into days of credit.
    const F = require('../website/app/legal/_facts.js');
    const days = (ms) => Math.min(F.SLA_CREDIT_CAP_DAYS, Math.floor(ms / (F.SLA_CREDIT_HOURS_PER_DAY * H)));
    assert.strictEqual(days(majorOutageMs(list, 2026, 10, after)), 1);
    assert.strictEqual(days(majorOutageMs(data, 2026, 9, after)), 0, 'the published record earns no credit for September 2026: it holds no major incident');
  });
});
