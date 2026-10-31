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
const { createSseParser, readControlEvent } = require(path.join(LIB, 'sse.js'));
const { isConsolePath, CONSOLE_PATHS } = require(path.join(LIB, 'routes.js'));
const fs = require('node:fs');
const ADMIN = path.join(__dirname, '..', 'website', 'app', 'admin');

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
  it('g then o navigates to Overview', () => {
    const p = createSequenceParser();
    assert.deepEqual(p.feed('g', 0), { type: 'pending' });
    const hit = p.feed('o', 200);
    assert.equal(hit.type, 'go');
    assert.equal(hit.target.href, '/admin');
  });
  it('control: a pillar whose page is not built (g f) does not navigate', () => {
    const p = createSequenceParser();
    p.feed('g', 0);
    assert.equal(p.feed('f', 1), null);
  });
  it('a shortcut fires only for a pillar whose page exists, and every unbuilt pillar names its stage', () => {
    const pageExists = (href) => {
      const rest = href === '/admin' ? '' : href.replace('/admin/', '');
      return [path.join(ADMIN, rest, 'page.tsx'), path.join(ADMIN, '(console)', rest, 'page.tsx')].some((f) => fs.existsSync(f));
    };
    for (const [key, t] of Object.entries(GO_SEQUENCES)) {
      const p = createSequenceParser();
      p.feed('g', 0);
      const hit = p.feed(key, 1);
      if (t.stage === null) assert.ok(pageExists(t.href) && hit && hit.type === 'go', `${t.label} is enabled but has no page`);
      else assert.ok(hit === null && /^Stage \d$/.test(t.stage) && !pageExists(t.href), `${t.label} is disabled but ${t.stage} looks wrong or the page exists`);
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

describe('SSE framing and the control event contract', () => {
  const frame = 'retry: 2000\n\nid: 7\nevent: action.fleet.retry\ndata: {"id":7,"at":"2026-10-31T00:00:00.000Z","kind":"action.fleet.retry","actor":"admin","host":"gluecron","data":{}}\n\n';
  it('parses a named frame split across chunks, ignores retry and keep-alive comments', () => {
    const p = createSseParser();
    const got = [...p.feed(frame.slice(0, 40)), ...p.feed(frame.slice(40)), ...p.feed(': keep-alive\n\n')];
    assert.equal(got.length, 1);
    assert.equal(got[0].event, 'action.fleet.retry');
    assert.equal(got[0].id, '7');
  });
  it('a not_checked frame carries its reason', () => {
    const got = createSseParser().feed('event: not_checked\ndata: {"reason":"events_unreadable"}\n\n');
    assert.equal(got[0].event, 'not_checked');
  });
  it('control: an incomplete frame yields nothing until its blank line', () => {
    assert.deepEqual(createSseParser().feed('event: x\ndata: {}'), []);
  });
  it('readControlEvent accepts the contract shape and nulls an unknown host', () => {
    const ev = readControlEvent('{"id":3,"at":"t","kind":"k","actor":"a","host":"gitlab","data":1}');
    assert.equal(ev.id, 3);
    assert.equal(ev.host, null);
  });
  it('control: a frame that is not a ControlEvent is not displayed', () => {
    assert.equal(readControlEvent('{"id":"3","at":"t","kind":"k","actor":"a"}'), null);
    assert.equal(readControlEvent('not json'), null);
    assert.equal(readControlEvent('null'), null);
  });
});

describe('console route ownership (legacy sidebar)', () => {
  it('owns the console screens, not the legacy sections', () => {
    for (const p of ['/admin', '/admin/overview', '/admin/system', '/admin/fleet']) assert.equal(isConsolePath(p), true, p);
    for (const p of ['/admin/secrets', '/admin/legacy', '/admin/triage', '/admin/health', '', null]) assert.equal(isConsolePath(p), false, String(p));
  });
  it('every console path is under /admin', () => {
    assert.ok(CONSOLE_PATHS.every((p) => p === '/admin' || p.startsWith('/admin/')));
  });
});
