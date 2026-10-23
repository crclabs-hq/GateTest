'use strict';
/**
 * ADMIN OVERVIEW — first-wave PR #3, the decisions built on the reads
 * (docs/admin-audit/05-synthesis.md §0 rule zero, §4 Overview row, §6 proof 3):
 *
 *   3. Rule zero: failed > cannot tell > not running > held; the pass mark
 *      only on "Gate held", and only when every panel read — nested
 *      Integrations reads included, malformed ones counting as failed.
 *   4. Next actions: gate path first, then by mark; the AI key action links
 *      /admin/secrets/AI_API_KEY; no action ever carries the pass mark.
 *   6. Server render of VerdictHeadline / NextActions: no ● on a cannot-tell
 *      verdict; every action is a real link or Retry.
 *
 * The numbered sections keep the numbers they had in
 * tests/admin-overview-model.test.js (1, 2, 5, 7 live there).
 * The shared loader and fixtures are tests/helpers/admin-overview-harness.js.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { WEB, APP, restore, model, verdictFromPanels, verdictForFailedRead, VERDICT_RULES, buildNextActions, overviewView, panelView, cannotTellOf, readPartOf, catalogue, entry, NOW, ago, H, queue, ingress, worker, panels } =
  require('./helpers/admin-overview-harness.js');

after(restore);

// ─── 3. rule zero ────────────────────────────────────────────────────────────

describe('3. rule zero — the headline takes the worst gate-path state', () => {
  it('everything read and live → "Gate held", the only pass mark', () => {
    const v = verdictFromPanels(panels());
    assert.equal(v.kind, 'held');
    assert.equal(v.mark, 'pass');
    assert.equal(v.headline, 'Gate held');
    assert.equal(v.partial, null);
  });

  it('gate-path read failed → "Cannot confirm the gate", failed mark, the reason', () => {
    const v = verdictFromPanels(panels({ worker: model.failedRead('scan_queue query failed: no answer within 2.5 s') }));
    assert.equal(v.headline, 'Cannot confirm the gate');
    assert.equal(v.mark, 'failed');
    assert.match(v.why, /worker read failed — scan_queue query failed: no answer within 2\.5 s/);
  });

  it('no worker activity → "Cannot tell whether the gate is running — …", no pass mark', () => {
    const q = queue({ lastActivityAt: ago(26 * H), lastDeliveryAt: ago(26 * H) });
    const v = verdictFromPanels(panels({ worker: worker(q), deliveries: model.classifyDeliveries(q.lastDeliveryAt, ingress, NOW) }));
    assert.equal(v.kind, 'cannot-tell');
    assert.equal(v.mark, 'notrun');
    assert.match(v.headline, /^Cannot tell whether the gate is running — no job claimed or finished since/);
    assert.notEqual(v.mark, 'pass');
  });

  it('a failed read outranks a cannot tell on the other gate-path panel', () => {
    const v = verdictFromPanels(panels({ worker: model.cannotTellRead('x', 'y'), deliveries: model.failedRead('boom') }));
    assert.equal(v.kind, 'read-failed');
  });

  it('worker stalled → "Gate is not running", blocker mark', () => {
    const q = queue({ waiting: 3, oldestWaitingSeconds: 40 * 60, lastActivityAt: ago(2 * H) });
    const v = verdictFromPanels(panels({ worker: worker(q) }));
    assert.equal(v.headline, 'Gate is not running');
    assert.equal(v.mark, 'blocker');
    assert.match(v.why, /3 jobs waiting/);
  });

  it('gate path live but another panel did not read → "Gate running", no mark, partial verdict', () => {
    const v = verdictFromPanels(panels({ scans: model.failedRead('scans query failed'), integrations: model.cannotTellRead('a', 'b') }));
    assert.equal(v.kind, 'running-partial');
    assert.equal(v.mark, null);
    assert.equal(v.partial, 'Partial verdict: 2 panels are not ok (Scans, Integrations).');
  });

  // Review of #6490 (probe cases B and C): the Integrations panel is built as
  // okRead(...) around its listener reads, and the verdict looked only at the
  // top-level state — a failed Marketplace query and a throwing Tallrig ledger
  // still gave "● Gate held", "every panel on this page read".
  const integrations = (marketplace, tallrig) =>
    model.okRead({
      gitHubAppConfigured: true,
      gluecronConfigured: true,
      marketplace,
      tallrig: tallrig ?? model.okRead({ lastEventType: 'deploy.succeeded', lastEventAt: ago(H) }),
    });

  it('an Integrations sub-read failed → not held: "Gate running", no mark, Integrations named in the partial line', () => {
    const p = panels({ integrations: integrations(model.failedRead('marketplace_purchases query failed: boom'), model.failedRead('ledger unreadable')) });
    const v = verdictFromPanels(p);
    assert.equal(v.kind, 'running-partial');
    assert.equal(v.mark, null);
    assert.equal(v.partial, 'Partial verdict: 1 panel is not ok (Integrations).');
    assert.deepEqual(v.notOk, ['integrations']);
    assert.equal(model.panelState(p, 'integrations'), 'failed');
  });

  it('a listener that has never had an event (the live state) → not held; Integrations cannot tell', () => {
    const p = panels({ integrations: integrations(model.classifyListener({ activeInstalls: 0, lastEventAt: null }, NOW)) });
    const v = verdictFromPanels(p);
    assert.notEqual(v.kind, 'held');
    assert.equal(v.mark, null);
    assert.match(v.partial, /Integrations/);
    assert.equal(model.panelState(p, 'integrations'), 'cannot-tell');
  });

  it('control: both listeners read ok → Integrations ok, "Gate held"', () => {
    const p = panels();
    assert.equal(model.panelState(p, 'integrations'), 'ok');
    assert.equal(verdictFromPanels(p).kind, 'held');
  });

  // Review of Gluecron #6490, B1: a nested read that is missing or malformed was
  // dropped by subReadsOf / counted ok by effectiveRead, so a 200 body with a
  // bad Integrations value passed isOverviewFacts and rendered "Gate held".
  const okTallrig = () => model.okRead({ lastEventType: 'deploy.succeeded', lastEventAt: ago(H) });
  const ghostIntegrations = (over) => ({ state: 'ok', value: { gitHubAppConfigured: true, gluecronConfigured: true, marketplace: model.okRead({ activeInstalls: 3, lastEventAt: ago(2 * 86400) }), tallrig: okTallrig(), ...over } });

  for (const [label, over] of [
    ['a sub-read in an unknown state', { marketplace: { state: 'weird' }, tallrig: okTallrig() }],
    ['a sub-read that is missing', { marketplace: undefined }],
    ['a sub-read that is not an object', { tallrig: 'ok' }],
    ['a failed sub-read with no reason', { marketplace: { state: 'failed' } }],
    ['a cannot-tell sub-read with no decide copy', { tallrig: { state: 'cannot-tell', reason: 'quiet' } }],
  ]) {
    it(`malformed nested read (${label}) → Integrations failed, not held, no pass mark, logged`, () => {
      const p = panels({ integrations: ghostIntegrations(over) });
      assert.equal(model.isOverviewFacts({ generatedAt: 'x', actions: [], panels: p }), true, 'the top-level check cannot see this — the nested rule must');
      assert.equal(model.panelState(p, 'integrations'), 'failed');
      const v = verdictFromPanels(p);
      assert.notEqual(v.kind, 'held');
      assert.equal(v.mark, null);
      assert.deepEqual(v.notOk, ['integrations']);
      assert.match(v.partial, /Integrations/);
      const logged = model.failedReads(p).filter((f) => f.at.startsWith('integrations.'));
      assert.equal(logged.length, 1);
      assert.match(logged[0].reason, /^malformed sub-read: /);
      assert.ok(buildNextActions(p).some((a) => a.key.startsWith('integrations')), 'Next actions names it');
    });
  }

  it('an ok Integrations panel with no value at all → failed, never held', () => {
    const p = panels({ integrations: { state: 'ok' } });
    assert.equal(model.panelState(p, 'integrations'), 'failed');
    assert.notEqual(verdictFromPanels(p).kind, 'held');
    assert.deepEqual(model.failedReads(p).map((f) => f.at), ['integrations.marketplace', 'integrations.tallrig']);
  });

  it('the Integrations chrome of a malformed nested read is failed, and what did read is kept', () => {
    const meta = { endpoint: '/api/admin/overview', method: 'GET', status: 200, requestId: 'ov_1', at: NOW };
    const f = { generatedAt: new Date(NOW).toISOString(), windowHours: 24, panels: panels({ integrations: ghostIntegrations({ marketplace: { state: 'weird' } }) }), actions: [] };
    const page = overviewView({ current: { state: 'ok', data: f, meta }, lastOk: null, loadingSince: null, attempts: 0, notOkSince: null });
    assert.equal(panelView(page, 'integrations').current.state, 'failed');
    assert.match(panelView(page, 'integrations').current.message, /Marketplace webhook read failed — malformed sub-read/);
    assert.equal(readPartOf(page, 'integrations').gitHubAppConfigured, true);
    assert.equal(cannotTellOf(page, 'integrations'), null);
  });

  it('every failed read, nested ones included, is listed for the server log', () => {
    const p = panels({ scans: model.failedRead('scans query failed'), integrations: integrations(model.failedRead('mq boom'), model.cannotTellRead('quiet', 'decide')) });
    assert.deepEqual(model.failedReads(p), [
      { at: 'scans', reason: 'scans query failed' },
      { at: 'integrations.marketplace', reason: 'mq boom' },
    ]);
    assert.deepEqual(model.failedReads(panels()), []);
  });

  it('the page read failed → "Cannot confirm the gate"; the rules list is the one that is applied', () => {
    const v = verdictForFailedRead('HTTP 500');
    assert.equal(v.headline, 'Cannot confirm the gate');
    assert.equal(v.mark, 'failed');
    assert.equal(VERDICT_RULES.length, 5);
    assert.match(VERDICT_RULES[4], /Gate held/);
  });
});

// ─── 4. next actions ─────────────────────────────────────────────────────────

describe('4. Next actions — from the same reads, ranked, every one goes somewhere', () => {
  it('AI key unset → ■ "AI_API_KEY missing" → /admin/secrets/AI_API_KEY', () => {
    const s = model.secretsFromCatalogue(catalogue.catalogueEntries().map(entry), (n) => (n === 'ANTHROPIC_API_KEY' ? 'missing' : 'set'));
    const actions = buildNextActions(panels({ secrets: model.okRead(s), readiness: model.okRead(model.readinessFromSecrets(s)) }));
    const ai = actions.find((a) => a.key === 'secret:AI_API_KEY');
    assert.ok(ai);
    assert.equal(ai.href, '/admin/secrets/AI_API_KEY');
    assert.equal(ai.mark, 'blocker');
    assert.equal(ai.title, 'AI_API_KEY missing');
    assert.equal(actions.filter((a) => a.href === '/admin/secrets/AI_API_KEY').length, 1, 'one action per cause');
  });

  it('control: nothing wrong → no actions', () => {
    assert.deepEqual(buildNextActions(panels()), []);
  });

  it('gate path first, then ■ ▍ ◆ ◌; no action carries the pass mark', () => {
    const s = model.secretsFromCatalogue(catalogue.catalogueEntries().map(entry), (n) =>
      n === 'RESEND_API_KEY' ? 'missing' : n === 'DATABASE_URL' ? 'placeholder' : 'set',
    );
    const actions = buildNextActions(
      panels({
        secrets: model.okRead(s),
        scans: model.failedRead('scans query failed'),
        worker: model.cannotTellRead('no scan has ever been claimed', 'decide', { verb: 'Set DATABASE_URL', href: '/admin/secrets/DATABASE_URL' }),
      }),
    );
    assert.deepEqual(
      actions.map((a) => `${a.gatePath ? 'G' : '-'}${a.mark}`),
      ['Gnotrun', '-blocker', '-failed', '-high'],
    );
    assert.equal(actions[0].href, '/admin/secrets/DATABASE_URL');
    assert.equal(actions[1].title, 'DATABASE_URL holds placeholder text, not a real value');
    assert.equal(actions[2].href, null, 'a failed read offers Retry');
    assert.ok(actions.every((a) => a.mark !== 'pass'));
    for (const a of actions) if (a.href) assert.match(a.href, /^\/admin(\/|\?|$)/, `${a.key} links into the console`);
  });

  it('a cannot-tell panel with no fix of its own links the list behind it, with a verb that says so', () => {
    const actions = buildNextActions(panels({ worker: model.cannotTellRead('quiet', 'One scan decides it.') }));
    assert.equal(actions[0].verb, 'Open pipeline trace');
    assert.equal(actions[0].href, '/admin/pipeline-trace');
  });

  it('two panels failing on one shared read give one Retry, not two', () => {
    const f = model.failedRead('scan_queue query failed: no answer within 2.5 s');
    const actions = buildNextActions(panels({ worker: f, deliveries: f }));
    assert.deepEqual(actions.map((a) => a.key), ['worker:failed']);
  });

  it('worker down and no ingress are gate-path blockers with their own links', () => {
    const q = queue({ waiting: 1, oldestWaitingSeconds: 30 * 60, lastActivityAt: ago(H) });
    const actions = buildNextActions(
      panels({ worker: worker(q), deliveries: model.classifyDeliveries(null, { gitHubApp: false, gluecron: false }, NOW) }),
    );
    assert.deepEqual(actions.map((a) => a.key), ['worker:down', 'deliveries:down']);
    assert.equal(actions[0].href, '/admin/pipeline-trace');
    assert.equal(actions[1].href, '/admin/secrets/GLUECRON_EMITTER_SECRET');
  });
});

// ─── 6. server render ────────────────────────────────────────────────────────

describe('6. VerdictHeadline and NextActions render what was decided (server render)', () => {
  let React, render, VerdictHeadline, NextActions, IntegrationsPanel;
  before(() => {
    React = require(path.join(WEB, 'node_modules', 'react'));
    ({ renderToStaticMarkup: render } = require(path.join(WEB, 'node_modules', 'react-dom', 'server.node.js')));
    ({ VerdictHeadline } = require(path.join(APP, 'admin', '_ui', 'VerdictHeadline.tsx')));
    ({ NextActions } = require(path.join(APP, 'admin', '_ui', 'NextActions.tsx')));
    ({ IntegrationsPanel } = require(path.join(APP, 'admin', 'overview', 'OverviewPanels.tsx')));
  });

  it('cannot tell → the dashed-ring mark, the reason, and no pass mark anywhere', () => {
    const v = verdictFromPanels(panels({ worker: worker(queue({ lastActivityAt: null })) }));
    const html = render(React.createElement(VerdictHeadline, { verdict: v }));
    assert.match(html, /Cannot tell whether the gate is running — no scan has ever been claimed on this database/);
    assert.match(html, /data-mark="notrun"/);
    assert.doesNotMatch(html, /data-mark="pass"/);
    assert.match(html, /How is this decided\?/);
  });

  it('held → the pass mark beside "Gate held"', () => {
    const html = render(React.createElement(VerdictHeadline, { verdict: verdictFromPanels(panels()) }));
    assert.match(html, /data-mark="pass"[^]*Gate held/);
  });

  it('actions render as links with keys 1–8, Retry as a button; six shown, the rest behind "Show N more"', () => {
    const actions = Array.from({ length: 9 }, (_, i) => ({
      key: `k${i}`,
      mark: i === 0 ? 'failed' : 'high',
      gatePath: false,
      title: `T${i}`,
      detail: 'd',
      verb: i === 0 ? 'Retry' : 'Set secret',
      href: i === 0 ? null : `/admin/secrets/S${i}`,
    }));
    const html = render(React.createElement(NextActions, { actions, onRetry: () => {} }));
    assert.match(html, /<button[^>]*data-action-control[^>]*aria-keyshortcuts="1"[^>]*>Retry/);
    assert.match(html, /href="\/admin\/secrets\/S1"[^>]*aria-keyshortcuts="2"/);
    assert.equal((html.match(/<li /g) || []).length, 6);
    assert.match(html, /Show 3 more/);
    assert.doesNotMatch(html, /data-mark="pass"/);
  });

  it('no actions → said in words, not an empty list', () => {
    assert.match(render(React.createElement(NextActions, { actions: [] })), /Nothing to do: every panel read/);
  });

  // Review of Gluecron #6490, B1, render half: the panel must not throw on, or
  // draw as read, a nested read that is missing or malformed.
  for (const [label, over, shown] of [
    ['unknown state', { marketplace: { state: 'weird' } }, /Read failed — malformed sub-read: its state is &quot;weird&quot;/],
    ['missing', { marketplace: undefined }, /Read failed — malformed sub-read: it is missing/],
  ]) {
    it(`Integrations with a ${label} nested read renders Failed + the reason, never "Read Xs ago" or a throw`, () => {
      const meta = { endpoint: '/api/admin/overview', method: 'GET', status: 200, requestId: 'ov_1', at: NOW };
      const base = panels().integrations.value;
      const data = { generatedAt: new Date(NOW).toISOString(), windowHours: 24, panels: panels({ integrations: { state: 'ok', value: { ...base, ...over } } }), actions: [] };
      const page = overviewView({ current: { state: 'ok', data, meta }, lastOk: null, loadingSince: null, attempts: 0, notOkSince: null });
      const html = render(React.createElement(IntegrationsPanel, { page }));
      assert.match(html, shown);
      assert.match(html, /malformed sub-read/);
      assert.doesNotMatch(html, /Read \d+s ago/);
    });
  }
});
