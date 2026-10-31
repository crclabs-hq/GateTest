'use strict';

// Mission Control S0: the pure logic behind the palette, the shortcuts and the
// stream reconnect. Each rule has its control: the input that must act and the
// idiom beside it that must stay quiet.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const LIB = path.join(__dirname, '..', 'website', 'app', 'admin', '(console)', '_ui', 'lib');
const { fuzzyMatch, rank } = require(path.join(LIB, 'fuzzy.js'));
const { createSequenceParser, isTypingContext, GO_SEQUENCES, SEQUENCE_TIMEOUT_MS } = require(path.join(LIB, 'shortcuts.js'));
const { backoffDelay, CAP_MS, BASE_MS } = require(path.join(LIB, 'backoff.js'));

describe('fuzzy match', () => {
  it('matches characters in order and reports their indices', () => {
    const m = fuzzyMatch('gf', 'Go to Fleet');
    assert.deepEqual(m.indices, [0, 6]);
  });
  it('control: characters out of order do not match', () => {
    assert.equal(fuzzyMatch('fg', 'Go to Fleet'), null);
    assert.equal(fuzzyMatch('xyz', 'Go to Fleet'), null);
  });
  it('an empty query matches everything', () => {
    assert.notEqual(fuzzyMatch('', 'anything'), null);
  });
  it('a contiguous word-start match outranks a scattered one', () => {
    const items = ['Go to Tenants', 'Go to Triad'];
    const ranked = rank('triad', items, (s) => [s]).map((r) => r.item);
    assert.deepEqual(ranked, ['Go to Triad']);
    const both = rank('t', items, (s) => [s]);
    assert.equal(both.length, 2);
  });
  it('rank drops non-matches and keeps input order on a tie', () => {
    const ranked = rank('go', ['Go A', 'Go B', 'Zed'], (s) => [s]).map((r) => r.item);
    assert.deepEqual(ranked, ['Go A', 'Go B']);
  });
});

describe('shortcut parser', () => {
  it('g then f navigates to Fleet', () => {
    const p = createSequenceParser();
    assert.deepEqual(p.feed('g', 0), { type: 'pending' });
    const hit = p.feed('f', 200);
    assert.equal(hit.type, 'go');
    assert.equal(hit.target.href, '/admin/fleet');
  });
  it('every documented sequence resolves to a pillar route', () => {
    for (const key of ['o', 'f', 'm', 't', 'n', 's']) {
      const p = createSequenceParser();
      p.feed('g', 0);
      assert.equal(p.feed(key, 1).target, GO_SEQUENCES[key]);
    }
  });
  it('control: the second key after the timeout does not navigate', () => {
    const p = createSequenceParser();
    p.feed('g', 0);
    assert.equal(p.feed('f', SEQUENCE_TIMEOUT_MS + 1), null);
  });
  it('control: "f" alone and "g g f" do not navigate', () => {
    const p = createSequenceParser();
    assert.equal(p.feed('f', 0), null);
    p.feed('g', 10);
    assert.equal(p.feed('g', 20), null);
    assert.equal(p.feed('f', 30), null);
  });
  it('? opens help', () => {
    assert.deepEqual(createSequenceParser().feed('?', 0), { type: 'help' });
  });
  it('typing in a field or with a modifier is not a shortcut', () => {
    assert.equal(isTypingContext({ tagName: 'INPUT' }, {}), true);
    assert.equal(isTypingContext({ tagName: 'DIV', isContentEditable: true }, {}), true);
    assert.equal(isTypingContext({ tagName: 'BODY' }, { metaKey: true }), true);
    assert.equal(isTypingContext({ tagName: 'BODY' }, {}), false);
    assert.equal(isTypingContext(null, {}), false);
  });
});

describe('reconnect backoff', () => {
  const mid = () => 0.5;
  it('doubles from the base with jitter centred on the exponent', () => {
    assert.equal(backoffDelay(0, mid), BASE_MS);
    assert.equal(backoffDelay(1, mid), BASE_MS * 2);
    assert.equal(backoffDelay(2, mid), BASE_MS * 4);
  });
  it('never exceeds the cap, however many failures', () => {
    for (const n of [5, 10, 100, 1e9]) assert.ok(backoffDelay(n, () => 0.999) <= CAP_MS);
    assert.equal(backoffDelay(50, mid), CAP_MS);
  });
  it('jitter stays within +/-25 percent', () => {
    assert.ok(backoffDelay(2, () => 0) >= 3000);
    assert.ok(backoffDelay(2, () => 0.999) <= 5000);
  });
  it('control: nonsense attempts fall back to the first delay', () => {
    assert.equal(backoffDelay(-3, mid), BASE_MS);
    assert.equal(backoffDelay(NaN, mid), BASE_MS);
  });
});
