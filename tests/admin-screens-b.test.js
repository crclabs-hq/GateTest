'use strict';
/**
 * ADMIN SCREENS B1 — Feedback and Support in the
 * glossy admin (DESIGN.md, 2026-11-16); Learning and Pipeline trace are
 * tests/admin-screens-b2.test.js. Rendered for real: the pages are
 * server-rendered with the one read hook (useAdminFetch) answering from a
 * fixture, so every state each screen can be in is drawn and asserted:
 *
 *   loading      no table, no figure, no zero
 *   ok           the data, with its marks and words
 *   empty        "None. Verified: GET … → 200, 0 rows" (a zero only after a read that worked)
 *   not checked  "Cannot tell", with the reason, in the header of the part that was not read
 *   failed       "Failed", with the endpoint and status, never an empty table
 *
 * Each ok / found case has its control beside it (a failed read does not
 * render rows; a stuck pipeline stage is amber-marked and an in-sync chain
 * is not), so a probe that reports silence has proved it can speak.
 *
 * TS/TSX goes through the vendored TypeScript, as tests/admin-primitives.test.js
 * does; a stylesheet import is a no-op here (the CSS is read as text below).
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
const WEB = path.join(ROOT, 'website');
const ADMIN = path.join(WEB, 'app', 'admin');
const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');

// ─── harness ────────────────────────────────────────────────────────────────
const saved = {};
function installLoaders() {
  for (const ext of ['.ts', '.tsx']) {
    saved[ext] = Module._extensions[ext];
    Module._extensions[ext] = (mod, filename) => {
      const { outputText } = ts.transpileModule(read(filename), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX },
        fileName: filename,
      });
      mod._compile(outputText, filename);
    };
  }
  saved['.css'] = Module._extensions['.css'];
  Module._extensions['.css'] = () => {};
}
function removeLoaders() {
  for (const ext of ['.ts', '.tsx', '.css']) {
    if (saved[ext]) Module._extensions[ext] = saved[ext];
    else delete Module._extensions[ext];
  }
}

// The one read hook answers from this table, keyed by endpoint.
const FIXTURE = new Map();
const meta = (endpoint, status = 200, method = 'GET') => ({ endpoint, method, status, requestId: null, at: Date.now() });
const view = (current, lastOk = null) => ({ current, lastOk, loadingSince: null, attempts: current && current.state !== 'ok' ? 1 : 0, notOkSince: null, retry: () => {} });
const ok = (endpoint, data) => view({ state: 'ok', data, meta: meta(endpoint) });
const failed = (endpoint, status, message) => view({ state: 'failed', kind: 'http', message, meta: meta(endpoint, status) });
const loading = () => ({ current: null, lastOk: null, loadingSince: Date.now(), attempts: 0, notOkSince: null, retry: () => {} });

let React;
let render;
const pages = {};

before(() => {
  installLoaders();
  React = require(path.join(WEB, 'node_modules', 'react'));
  ({ renderToStaticMarkup: render } = require(path.join(WEB, 'node_modules', 'react-dom', 'server.node.js')));
  // Patch the hook's module, not the barrel: _ui/index.ts re-exports it lazily.
  const hook = require(path.join(ADMIN, '_ui', 'useAdminFetch.ts'));
  hook.useAdminFetch = (endpoint) => FIXTURE.get(endpoint) || loading();
  pages.feedback = require(path.join(ADMIN, 'feedback', 'page.tsx')).default;
  pages.support = require(path.join(ADMIN, 'support', 'page.tsx')).default;
  pages.pickView = require(path.join(ADMIN, 'feedback', 'pick-view.ts')).pickView;
});
after(removeLoaders);

const html = (Page, props = {}) => render(React.createElement(Page, props));
const count = (s, re) => (s.match(re) || []).length;
const plain = (s) => s.replace(/<[^>]*>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ');

// ─── a store that is not configured is "Cannot tell", a broken one is "Failed" ─
describe('adminFetch classifies a 503 by what the server says', () => {
  const classify = (error, status = 503) => {
    const { classifyRead } = require(path.join(WEB, 'app', 'lib', 'admin-fetch.ts'));
    return classifyRead({ status, body: { ok: false, error } }, { endpoint: '/api/admin/feedback', at: 0 });
  };
  it('"persistence unavailable (DATABASE_URL unset)" and "… is not set" are not configured → cannot tell, with the reason', () => {
    for (const error of ['persistence unavailable (DATABASE_URL unset)', 'DATABASE_URL is not set', 'DATABASE_URL is unset', 'database not configured']) {
      const r = classify(error);
      assert.equal(r.state, 'cannot-tell', error);
      assert.equal(r.reason, error);
    }
  });
  it('control: a broken store stays failed, on a 503 and on a 500', () => {
    for (const [error, status] of [['query failed: relation does not exist', 503], ['could not load feedback', 500], ['store_unavailable', 503]]) {
      const r = classify(error, status);
      assert.equal(r.state, 'failed', error);
      assert.equal(r.message, error);
    }
  });
});

// ─── pickView: one read, several panels ─────────────────────────────────────
describe('pickView gives each panel its own state from one read', () => {
  const pick = (d) => (d.part ? { ok: true, data: d.part } : { ok: false, reason: 'no part' });
  const m = meta('/x');

  it('ok read with the part present → ok on that part', () => {
    const v = pages.pickView(view({ state: 'ok', data: { part: [1] }, meta: m }), pick);
    assert.deepEqual(v.current, { state: 'ok', data: [1], meta: m });
  });
  it('ok read WITHOUT the part → cannot-tell with the reason and the same evidence; last-known kept only if it had the part', () => {
    const good = { state: 'ok', data: { part: [1] }, meta: m };
    const v = pages.pickView(view({ state: 'ok', data: {}, meta: m }, good), pick);
    assert.equal(v.current.state, 'cannot-tell');
    assert.equal(v.current.reason, 'no part');
    assert.equal(v.current.meta, m);
    assert.deepEqual(v.lastOk.data, [1], 'an earlier read that had the part is real provenance, shown labelled by the panel');
    const empty = { state: 'ok', data: {}, meta: m };
    assert.equal(pages.pickView(view({ state: 'ok', data: {}, meta: m }, empty), pick).lastOk, null, 'an earlier read without the part is not "last known"');
  });
  it('failed and cannot-tell reads pass through untouched; last-known survives when its part was ok', () => {
    const bad = { state: 'failed', kind: 'http', message: 'HTTP 500', meta: meta('/x', 500) };
    const good = { state: 'ok', data: { part: [1] }, meta: m };
    const v = pages.pickView(view(bad, good), pick);
    assert.equal(v.current, bad);
    assert.deepEqual(v.lastOk.data, [1]);
    const ct = { state: 'cannot-tell', reason: 'unset', meta: m };
    assert.equal(pages.pickView(view(ct), pick).current, ct);
  });
  it('loading stays loading (no current, nothing invented)', () => {
    const v = pages.pickView(loading(), pick);
    assert.equal(v.current, null);
    assert.ok(v.loadingSince !== null);
  });
});

// ─── Feedback ───────────────────────────────────────────────────────────────
describe('/admin/feedback', () => {
  const EP = '/api/admin/feedback';
  const row = (o) => ({ id: 'r', ts: '2026-11-16T10:00:00Z', scan_id: null, surface: 'web', tier: 'quick', rating: 'up', rule: null, text: null, page: '/web', escalated: false, issue_number: null, escalation_ref: null, ...o });
  const DATA = {
    ok: true,
    counts: { d7: [{ surface: 'web', up: 5, down: 2 }], d30: [{ surface: 'web', up: 9, down: 0 }, { surface: 'cli', up: 1, down: 0 }] },
    rows: [
      row({ id: 'a', rating: 'down', text: 'the CSP finding is wrong', rule: 'csp:missing', escalation_ref: 'https://git.example/o/r/issues/7', issue_number: 7 }),
      row({ id: 'b', rating: 'down', text: 'broken', escalation_ref: 'javascript:alert(1)' }),
      row({ id: 'c', rating: 'down', text: 'no ref' }),
      row({ id: 'd', rating: 'up' }),
    ],
  };

  it('ok: sums per window, a mark and a word for each rating, the escalation link, and no amber without a down', () => {
    FIXTURE.clear();
    FIXTURE.set(EP, ok(EP, DATA));
    const out = html(pages.feedback);
    assert.match(plain(out), /5 up/);
    assert.match(plain(out), /2 down/);
    assert.match(plain(out), /10 up/);
    assert.match(plain(out), /10 up 0 down/, 'a window with no down ratings says 0 down, with no finding mark');
    assert.match(out, /<th scope="col">Surface<\/th>/);
    assert.match(out, /role="region" aria-label="Feedback events" tabindex="0"/);
    assert.match(out, /data-mark="pass"/);
    assert.match(out, /data-mark="high"/);
    assert.match(out, /<a href="https:\/\/git\.example\/o\/r\/issues\/7"[^>]*>#7<\/a>/);
    assert.match(plain(out), /the CSP finding is wrong/);
    assert.match(plain(out), /csp:missing/);
    assert.match(plain(out), /Read/, 'every panel says it was read, and when');
  });
  it('a non-http escalation ref is not made a link (control), and a down with no ref says "not escalated"', () => {
    FIXTURE.clear();
    FIXTURE.set(EP, ok(EP, DATA));
    const out = html(pages.feedback);
    assert.doesNotMatch(out, /href="javascript:/i);
    assert.equal(count(out, /not escalated/g), 2, 'the javascript: ref and the missing ref');
  });
  it('control: an all-up window draws no finding mark', () => {
    FIXTURE.clear();
    FIXTURE.set(EP, ok(EP, { ok: true, counts: { d7: [{ surface: 'web', up: 3, down: 0 }], d30: [{ surface: 'web', up: 3, down: 0 }] }, rows: [row({ id: 'z' })] }));
    assert.doesNotMatch(html(pages.feedback), /data-mark="high"/);
  });
  it('failed (HTTP 500): "Failed" with the endpoint and status, and no table, no sum, no empty claim', () => {
    FIXTURE.clear();
    FIXTURE.set(EP, failed(EP, 500, 'could not load feedback'));
    const out = html(pages.feedback);
    assert.equal(count(out, /gt-fail/g), 3, 'every panel is failed, none is empty');
    assert.match(plain(out), /GET \/api\/admin\/feedback → 500/);
    assert.doesNotMatch(out, /<table/);
    assert.doesNotMatch(plain(out), /\d+ up|No feedback|None/);
  });
  it('empty ok: "None. Verified: GET … → 200, 0 rows" and what would fill it', () => {
    FIXTURE.clear();
    FIXTURE.set(EP, ok(EP, { ok: true, counts: { d7: [], d30: [] }, rows: [] }));
    const out = html(pages.feedback);
    assert.equal(count(out, /gt-verified/g), 3);
    assert.match(plain(out), /Verified: GET \/api\/admin\/feedback → 200, 0 rows/);
    assert.match(plain(out), /No feedback recorded yet\./);
    assert.match(plain(out), /No feedback in this window\./);
    assert.doesNotMatch(out, /<table/);
  });
  it('an answer without the counts: those two panels cannot tell (ring), the events panel still reads', () => {
    FIXTURE.clear();
    FIXTURE.set(EP, ok(EP, { ok: true, rows: [row({ id: 'q' })] }));
    const out = html(pages.feedback);
    assert.equal(count(out, /gt-cannot/g), 2);
    assert.match(plain(out), /Cannot tell/);
    assert.match(out, /aria-label="Feedback events"/);
  });
  it('loading: nothing drawn but the headings (no table, no zero), panels marked busy', () => {
    FIXTURE.clear();
    const out = html(pages.feedback);
    assert.equal(count(out, /aria-busy="true"/g), 3);
    assert.doesNotMatch(out, /<table|gt-fail|gt-verified/);
  });
});

// ─── Support ────────────────────────────────────────────────────────────────
describe('/admin/support', () => {
  const EP = '/api/admin/support';
  const window_ = (usd, calls) => ({ calls, usd, routes: { 'support:answer': { calls, tokensIn: 1, tokensOut: 1, usd: usd / 2 }, 'support:escalate': { calls: 0, tokensIn: 0, tokensOut: 0, usd: usd / 2 } } });
  const CFG = { state: 'ok', dailyCapUsd: 5, dailyCap: '$5.00', callCaps: { perConversation: 6, perIpPerDay: 40 }, control: { value: 'on', updatedBy: 'owner' }, modelOn: true, apiKeyPresent: true, heldTodayMicros: 0, bookedTodayMicros: 12000, envNames: ['SUPPORT_DAILY_CAP_USD', 'a', 'b', 'SUPPORT_RETENTION_DAYS'], retention: '30 days' };
  const FULL = {
    ok: true,
    config: CFG,
    cost: { state: 'ok', today: window_(0.0123, 3), d7: window_(0.1, 10), d30: window_(0.5, 40) },
    volume: { state: 'ok', conversationsToday: 4, conversations30d: 60, messages30d: 300, byState: [{ state: 'open', channel: 'web', n: 2 }] },
    satisfaction: { state: 'ok', d7: { up: 6, down: 1, rated: 7 }, d30: { up: 20, down: 0, rated: 20 } },
    escalations: { state: 'ok', byReason: [{ reason: 'billing', ticket: 'opened', n: 3 }], recent: [{ id: 'conv_1', at: '2026-11-16T09:00:00Z', channel: 'web', reason: 'billing', ticket: 'failed', signedIn: true, firstMessage: 'refund [redacted]' }] },
  };

  it('ok and answering: the pass orb and its sentence, the facts, cost to four places, a failed ticket as a finding', () => {
    FIXTURE.clear();
    FIXTURE.set(EP, ok(EP, FULL));
    const out = html(pages.support);
    assert.match(plain(out), /Answering with the model \(within the caps below\)\./);
    assert.match(out, /data-mark="pass"/);
    assert.match(plain(out), /\$5\.0000/);
    assert.match(plain(out), /SUPPORT_DAILY_CAP_USD/);
    assert.match(plain(out), /\$0\.0123/);
    assert.match(out, /data-mark="failed"/, 'a ticket that failed is a finding');
    assert.match(plain(out), /refund \[redacted\]/);
    assert.match(plain(out), /web · open/);
    assert.match(out, /<button type="button" class="gt-admin-btn" disabled="">Turn model on<\/button>/, 'already on: "Turn model on" is disabled');
    assert.match(out, /<button type="button" class="gt-admin-btn">Turn model off<\/button>/);
  });
  it('control: a ticket that did not fail is not a finding', () => {
    FIXTURE.clear();
    FIXTURE.set(EP, ok(EP, { ...FULL, escalations: { ...FULL.escalations, recent: [{ ...FULL.escalations.recent[0], ticket: 'opened' }] } }));
    assert.doesNotMatch(html(pages.support), /data-mark="failed"/);
  });
  it('model off, or no key, or no cap: "Not calling the model" with the ring, never the pass orb for the sentence', () => {
    for (const patch of [{ modelOn: false }, { apiKeyPresent: false }, { dailyCapUsd: null, dailyCap: 'not set' }]) {
      FIXTURE.clear();
      FIXTURE.set(EP, ok(EP, { ...FULL, config: { ...CFG, ...patch } }));
      const out = html(pages.support);
      assert.match(plain(out), /Not calling the model: answering from the fact sheet only/, JSON.stringify(patch));
      assert.doesNotMatch(plain(out), /Answering with the model/);
    }
  });
  it('a section the server did not check says so in its OWN header, with the reason; the other sections still read', () => {
    FIXTURE.clear();
    FIXTURE.set(EP, ok(EP, { ...FULL, config: { state: 'not_checked', reason: 'the control table is not readable' } }));
    const out = html(pages.support);
    assert.equal(count(out, /gt-cannot/g), 1);
    assert.match(plain(out), /Cannot tell — the control table is not readable/);
    assert.doesNotMatch(out, /Turn model on|Turn model off/, 'no control is offered for a state nobody read');
    assert.match(plain(out), /\$0\.0123/, 'the cost section is unaffected');
  });
  it('failed: every panel "Failed" with the status, no cost figure, no table', () => {
    FIXTURE.clear();
    FIXTURE.set(EP, failed(EP, 500, 'support report failed'));
    const out = html(pages.support);
    assert.equal(count(out, /gt-fail/g), 5);
    assert.match(plain(out), /GET \/api\/admin\/support → 500/);
    assert.doesNotMatch(out, /<table|Turn model|\$0\./);
  });
  it('no hand-offs in 30 days: verified empty, not a blank table', () => {
    FIXTURE.clear();
    FIXTURE.set(EP, ok(EP, { ...FULL, escalations: { state: 'ok', byReason: [], recent: [] } }));
    const out = html(pages.support);
    assert.match(plain(out), /No hand-offs in the last 30 days\./);
    assert.equal(count(out, /gt-verified/g), 1);
  });
});

