'use strict';
// GT-C.15 — .gatetestignore mute with expiry and reason.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { parse } = require('../src/core/ignore-file');

const NOW = Date.UTC(2027, 0, 15);
const F = { module: 'secrets', ruleKey: 'secrets:apiKey', file: 'a.js' };

describe('gt-c15 mute expiry', () => {
  it('active mute suppresses', () => {
    const m = parse('secrets:apiKey until=2027-01-31 reason="vendored, see #42"', { now: NOW });
    assert.equal(m.matches(F), true);
    assert.equal(m.warnings.length, 0);
    assert.equal(m.rules[0].mute.reason, 'vendored, see #42');
    assert.equal(m.expiredNote(F), null);
  });
  it('last day is still active, next day is expired', () => {
    const line = 'secrets:apiKey until=2027-01-31';
    assert.equal(parse(line, { now: Date.UTC(2027, 0, 31, 23, 59) }).matches(F), true);
    assert.equal(parse(line, { now: Date.UTC(2027, 1, 1) }).matches(F), false);
  });
  it('expired mute does not suppress and says why', () => {
    const m = parse('secrets:apiKey@*.js until=2027-01-10 reason="temp"', { now: NOW });
    assert.equal(m.matches(F), false);
    assert.equal(m.matchKind(F), null);
    assert.match(m.expiredNote(F), /mute expired on 2027-01-10 \(reason was: temp\)/);
    const u = m.usage(null, null, null);
    assert.ok(u.warnings.some((w) => /mute expired on 2027-01-10/.test(w.reason)));
    assert.equal(u.applied, 0);
  });
  it('expired path rule stops suppressing; unrelated finding has no note', () => {
    const m = parse('vendor/** until=2020-01-01', { now: NOW });
    assert.equal(m.matches({ module: 'x', file: 'vendor/a.js' }), false);
    assert.equal(m.expiredNote({ module: 'x', file: 'src/a.js' }), null);
  });
  it('mute without expiry keeps today behaviour', () => {
    const m = parse('secrets:apiKey', { now: Date.UTC(2099, 0, 1) });
    assert.equal(m.matches(F), true);
    assert.equal(parse('secrets:apiKey reason="why"', { now: NOW }).matches(F), true);
  });
  it('malformed date warns, matches nothing, never throws', () => {
    for (const bad of ['2027-13-01', '2027-02-30', 'soon', '', '2027-1-1']) {
      const m = parse(`secrets:apiKey until=${bad}`, { now: NOW });
      assert.equal(m.matches(F), false, bad);
      assert.equal(m.warnings.length, 1, bad);
      assert.match(m.warnings[0].reason, /unreadable mute expiry/);
    }
  });
  it('control: a glob or scoped package containing "until" is not cut', () => {
    const m = parse('until=x/** ', { now: NOW });
    assert.equal(m.warnings.length, 0);
  });
});
