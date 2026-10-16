'use strict';
/**
 * ADMIN OVERVIEW — first-wave PR #3, the pure half (docs/admin-audit/
 * 05-synthesis.md §0 rule zero, §4 Overview row, §6 proof 3).
 *
 *   1. Secrets by catalogue id: a missing AI key is MISSING under the
 *      console id AI_API_KEY (was: "present" — the page matched the raw name
 *      against /api/status's renamed label, 01-measure.md).
 *   2. Worker / deliveries / listeners: silence is cannot tell, never
 *      healthy; a stalled queue and an all-dead window are "not running".
 *   3. Rule zero: failed > cannot tell > not running > held; the pass mark
 *      only on "Gate held", and only when every panel read.
 *   4. Next actions: gate path first, then by mark; the AI key action links
 *      /admin/secrets/AI_API_KEY; no action ever carries the pass mark.
 *   5. The panel adapters: a page failure is every panel's failure; a 2xx
 *      body that is not an Overview payload is failed, never blank.
 *   6. Server render of VerdictHeadline / NextActions: no ● on a cannot-tell
 *      verdict; every action is a real link or Retry.
 *
 * TS/TSX runs through the website's own `typescript` (same harness as
 * tests/admin-primitives.test.js) — nothing here skips.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const WEB = path.join(__dirname, '..', 'website');
const APP = path.join(WEB, 'app');
const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));

const saved = {};
for (const ext of ['.ts', '.tsx']) {
  saved[ext] = Module._extensions[ext];
  Module._extensions[ext] = (mod, filename) => {
    const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX },
      fileName: filename,
    });
    mod._compile(outputText, filename);
  };
}
after(() => {
  for (const ext of ['.ts', '.tsx']) {
    if (saved[ext]) Module._extensions[ext] = saved[ext];
    else delete Module._extensions[ext];
  }
});

const model = require(path.join(APP, 'lib', 'admin-overview-model.ts'));
const { verdictFromPanels, verdictForFailedRead, VERDICT_RULES } = require(path.join(APP, 'lib', 'admin-verdict.ts'));
const { buildNextActions } = require(path.join(APP, 'lib', 'admin-next-actions.ts'));
const { overviewView, panelView, cannotTellOf, readPartOf } = require(path.join(APP, 'admin', 'overview', 'panel-view.ts'));
const catalogue = require(path.join(APP, 'lib', 'env-catalogue.js'));
// The queue store's own "stuck in running" threshold — one definition, imported.
const { STUCK_RUNNING_MINUTES } = require(path.join(APP, 'lib', 'scan-queue-store.js'));
const STUCK_S = STUCK_RUNNING_MINUTES * 60;
const worker = (q) => model.classifyWorker(q, NOW, STUCK_S);

const NOW = Date.UTC(2026, 9, 15, 12, 0, 0);
const ago = (s) => new Date(NOW - s * 1000).toISOString();
const H = 3600;

const queue = (over = {}) => ({
  lastActivityAt: ago(300),
  lastDeliveryAt: ago(600),
  waiting: 0,
  running: 0,
  oldestWaitingSeconds: null,
  oldestRunningSeconds: null,
  doneInWindow: 12,
  deadInWindow: 0,
  ...over,
});
const ingress = { gitHubApp: true, gluecron: true };
const secretsOk = () => model.secretsFromCatalogue(catalogue.catalogueEntries().map(entry), () => 'set');
function entry(e) {
  return { name: e.name, id: catalogue.catalogueId(e.name), tier: e.tier, why: e.why || '' };
}

/** All seven panels read ok, gate path live. Override any one to test a branch. */
function panels(over = {}) {
  const s = secretsOk();
  const q = queue();
  return {
    readiness: model.okRead(model.readinessFromSecrets(s)),
    queue: model.okRead(q),
    worker: worker(q),
    deliveries: model.classifyDeliveries(q.lastDeliveryAt, ingress, NOW),
    scans: model.okRead({ today: 3, thisWeek: 40, totalScans: 900, completedScans: 850, billedUsd: 1234, avgScore: 81, totalCustomers: 30 }),
    integrations: model.okRead({
      gitHubAppConfigured: true,
      gluecronConfigured: true,
      marketplace: model.okRead({ activeInstalls: 3, lastEventAt: ago(2 * 86400) }),
      tallrig: model.okRead({ lastEventType: 'deploy.succeeded', lastEventAt: ago(H) }),
    }),
    secrets: model.okRead(s),
    ...over,
  };
}

// ─── 1. secrets by catalogue id ─────────────────────────────────────────────

describe('1. secrets are carried by console id — a missing AI key is missing', () => {
  it('catalogueId neutralises vendor-named variables and round-trips', () => {
    assert.equal(catalogue.catalogueId('ANTHROPIC_API_KEY'), 'AI_API_KEY');
    assert.equal(catalogue.nameForCatalogueId('AI_API_KEY'), 'ANTHROPIC_API_KEY');
    assert.equal(catalogue.catalogueId('DATABASE_URL'), 'DATABASE_URL');
    for (const e of catalogue.catalogueEntries()) {
      assert.equal(catalogue.nameForCatalogueId(catalogue.catalogueId(e.name)), e.name, `${e.name} round-trips`);
      assert.doesNotMatch(catalogue.catalogueId(e.name), /ANTHROPIC|OPENAI|CLAUDE/, `${e.name} id is vendor-neutral`);
    }
    const ids = catalogue.catalogueEntries().map((e) => catalogue.catalogueId(e.name));
    assert.equal(new Set(ids).size, ids.length, 'ids are unique');
  });

  it('AI key unset → AI_API_KEY missing, required, and readiness says so by name', () => {
    const s = model.secretsFromCatalogue(catalogue.catalogueEntries().map(entry), (n) => (n === 'ANTHROPIC_API_KEY' ? 'missing' : 'set'));
    const ai = s.problems.find((p) => p.id === 'AI_API_KEY');
    assert.ok(ai, 'the AI key is listed as a problem');
    assert.equal(ai.problem, 'missing');
    assert.equal(ai.tier, 'required');
    const r = model.readinessFromSecrets(s);
    assert.equal(r.ready, false);
    assert.deepEqual(r.blocking.map((b) => b.id), ['AI_API_KEY']);
    assert.doesNotMatch(JSON.stringify(s), /ANTHROPIC/, 'the payload never names the vendor variable');
  });

  it('control: every secret set → ready, no problems', () => {
    const r = model.readinessFromSecrets(secretsOk());
    assert.equal(r.ready, true);
    assert.equal(r.blocking.length, 0);
    assert.equal(r.requiredSet, r.requiredTotal);
  });
});

// ─── 2. classifiers ──────────────────────────────────────────────────────────

describe('2. gate path: silence is cannot tell, never healthy', () => {
  it('no scan ever claimed → cannot tell, with the action that decides it', () => {
    const w = worker(queue({ lastActivityAt: null }));
    assert.equal(w.state, 'cannot-tell');
    assert.match(w.reason, /no scan has ever been claimed/);
    assert.match(w.decide, /scan queued now decides it/);
  });

  it('idle past the 24 h window → cannot tell, says since when (was: "Healthy")', () => {
    const w = worker(queue({ lastActivityAt: ago(26 * H) }));
    assert.equal(w.state, 'cannot-tell');
    assert.match(w.reason, /since 2026-10-14 10:00 UTC \(26h ago\)/);
    assert.match(w.decide, /Either nobody pushed or the pipeline is down/);
  });

  it('control: a claim 5 min ago → ok, not down', () => {
    const w = worker(queue());
    assert.equal(w.state, 'ok');
    assert.equal(w.value.down, null);
  });

  it('jobs eligible > 15 min and nothing claimed since → ok read, down', () => {
    const w = worker(queue({ waiting: 2, oldestWaitingSeconds: 20 * 60, lastActivityAt: ago(3 * H) }));
    assert.equal(w.state, 'ok');
    assert.match(w.value.down, /2 jobs waiting, the oldest for 20 min/);
  });

  it('control: the same wait while a job has been running 2 min is not a stall', () => {
    const w = worker(queue({ waiting: 2, running: 1, oldestWaitingSeconds: 20 * 60, oldestRunningSeconds: 120, lastActivityAt: ago(120) }));
    assert.equal(w.state, 'ok');
    assert.equal(w.value.down, null);
  });

  // Review of #6490 (probe case A): a worker that died mid-job leaves its row in
  // running; the backlog grew while lastActivityAt (that job's started_at) stayed
  // inside the 24 h window, and the panel read ok with down:null → "Gate held".
  // The queue store reclaims a running row after STUCK_RUNNING_MINUTES on every
  // worker tick (scan-queue-store.js reclaimStuck), so a row held far past that
  // means no tick has run.
  it('a job held in running for 3 h with 40 waiting → down (was: "busy on a long job", Gate held)', () => {
    const q = queue({ lastActivityAt: ago(3 * H), waiting: 40, running: 1, oldestWaitingSeconds: 3 * H - 60, oldestRunningSeconds: 3 * H, doneInWindow: 12 });
    const w = worker(q);
    assert.equal(w.state, 'ok');
    assert.match(w.value.down, /a job has been held in running for 180 min/);
    assert.match(w.value.down, new RegExp(`reclaims a running job after ${STUCK_RUNNING_MINUTES} min`));
    const v = verdictFromPanels(panels({ queue: model.okRead(q), worker: w }));
    assert.equal(v.kind, 'not-running');
    assert.notEqual(v.mark, 'pass');
    assert.deepEqual(buildNextActions(panels({ queue: model.okRead(q), worker: w })).map((a) => a.key), ['worker:down']);
  });

  it('a job held in running for 3 h and nothing waiting → still down: the orphan is the evidence', () => {
    const w = worker(queue({ lastActivityAt: ago(3 * H), running: 1, oldestRunningSeconds: 3 * H }));
    assert.match(w.value.down, /held in running for 180 min/);
  });

  it('held just past the stuck threshold, before a tick could reclaim it → cannot tell, never ok', () => {
    const w = worker(queue({ lastActivityAt: ago(STUCK_S + 60), running: 1, oldestRunningSeconds: STUCK_S + 60 }));
    assert.equal(w.state, 'cannot-tell');
    assert.match(w.reason, new RegExp(`past the queue's ${STUCK_RUNNING_MINUTES}-min stuck threshold`));
  });

  it('a running row with no start time recorded → cannot tell, never "busy"', () => {
    const w = worker(queue({ running: 1, oldestRunningSeconds: null }));
    assert.equal(w.state, 'cannot-tell');
    assert.match(w.reason, /no start time/);
  });

  it('every job in the window dead-lettered → down', () => {
    const w = worker(queue({ doneInWindow: 0, deadInWindow: 4 }));
    assert.match(w.value.down, /every job finished in the last 24 h failed — 4 dead-lettered/);
  });

  it('a fresh job waiting after a long quiet spell → cannot tell, not "none waiting"', () => {
    const w = worker(queue({ waiting: 1, oldestWaitingSeconds: 120, lastActivityAt: ago(5 * 86400) }));
    assert.equal(w.state, 'cannot-tell');
    assert.match(w.reason, /1 job waiting for 2 min and none claimed yet/);
  });

  it('deliveries: no ingress → down; never → cannot tell; quiet → cannot tell; fresh → ok', () => {
    assert.match(model.classifyDeliveries(ago(60), { gitHubApp: false, gluecron: false }, NOW).value.down, /no git-host ingress/);
    assert.equal(model.classifyDeliveries(null, ingress, NOW).state, 'cannot-tell');
    assert.equal(model.classifyDeliveries(ago(30 * H), ingress, NOW).state, 'cannot-tell');
    const ok = model.classifyDeliveries(ago(60), ingress, NOW);
    assert.equal(ok.state, 'ok');
    assert.equal(ok.value.down, null);
  });

  it('listeners: never → cannot tell; silent 31 d → cannot tell; 2 d → ok', () => {
    assert.equal(model.classifyListener({ lastEventAt: null }, NOW).state, 'cannot-tell');
    assert.equal(model.classifyListener({ lastEventAt: ago(31 * 86400) }, NOW).state, 'cannot-tell');
    assert.equal(model.classifyListener({ lastEventAt: ago(2 * 86400) }, NOW).state, 'ok');
  });
});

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

// ─── 5. panel adapters ───────────────────────────────────────────────────────

describe('5. one read, many panels — the adapters', () => {
  const meta = { endpoint: '/api/admin/overview', method: 'GET', status: 200, requestId: 'ov_1', at: NOW };
  const facts = () => ({ generatedAt: new Date(NOW).toISOString(), windowHours: 24, panels: panels(), actions: [] });
  const view = (current, extra = {}) => ({ current, lastOk: null, loadingSince: null, attempts: 0, notOkSince: null, ...extra });

  it('a 2xx body that is not an Overview payload is failed, never blank', () => {
    const v = overviewView(view({ state: 'ok', data: { hello: 1 }, meta }));
    assert.equal(v.current.state, 'failed');
    assert.equal(v.current.message, 'The response was not an Overview payload');
  });

  it('the page failed → every panel is that failure, with the endpoint', () => {
    const failed = { state: 'failed', kind: 'http', message: 'HTTP 500', meta: { ...meta, status: 500 } };
    const p = panelView(overviewView(view(failed)), 'scans');
    assert.equal(p.current.state, 'failed');
    assert.equal(p.current.meta.status, 500);
  });

  it('page ok, panel cannot tell → that panel cannot tell; its neighbour stays ok', () => {
    const f = facts();
    f.panels.scans = model.cannotTellRead('DATABASE_URL is not set', 'Set it');
    const page = overviewView(view({ state: 'ok', data: f, meta }));
    assert.equal(panelView(page, 'scans').current.state, 'cannot-tell');
    assert.equal(panelView(page, 'secrets').current.state, 'ok');
  });

  it('Integrations with a failed sub-read → the panel chrome is failed (was: "Read Xs ago" over a "Read failed" row), and what did read is kept', () => {
    const f = facts();
    f.panels.integrations = model.okRead({ ...f.panels.integrations.value, marketplace: model.failedRead('marketplace_purchases query failed: boom') });
    const page = overviewView(view({ state: 'ok', data: f, meta }));
    const p = panelView(page, 'integrations');
    assert.equal(p.current.state, 'failed');
    assert.match(p.current.message, /Marketplace webhook read failed — marketplace_purchases query failed: boom/);
    assert.equal(readPartOf(page, 'integrations').gitHubAppConfigured, true, 'the rows that did read are still shown');
    assert.equal(readPartOf(page, 'scans'), null);
  });

  it('Integrations with a listener that cannot tell → the panel cannot tell, with that listener\'s decide copy', () => {
    const f = facts();
    f.panels.integrations = model.okRead({ ...f.panels.integrations.value, marketplace: model.classifyListener({ activeInstalls: 0, lastEventAt: null }, NOW) });
    const page = overviewView(view({ state: 'ok', data: f, meta }));
    assert.equal(panelView(page, 'integrations').current.state, 'cannot-tell');
    assert.match(cannotTellOf(page, 'integrations').reason, /Marketplace webhook: no event has ever arrived/);
    assert.match(cannotTellOf(page, 'integrations').decide, /A test delivery decides it/);
  });

  it('isOverviewFacts rejects a panel in an unknown state', () => {
    const f = facts();
    f.panels.worker = { state: 'healthy' };
    assert.equal(model.isOverviewFacts(f), false);
    assert.equal(model.isOverviewFacts(facts()), true);
  });
});

// ─── 6. server render ────────────────────────────────────────────────────────

describe('6. VerdictHeadline and NextActions render what was decided (server render)', () => {
  let React, render, VerdictHeadline, NextActions;
  before(() => {
    React = require(path.join(WEB, 'node_modules', 'react'));
    ({ renderToStaticMarkup: render } = require(path.join(WEB, 'node_modules', 'react-dom', 'server.node.js')));
    ({ VerdictHeadline } = require(path.join(APP, 'admin', '_ui', 'VerdictHeadline.tsx')));
    ({ NextActions } = require(path.join(APP, 'admin', '_ui', 'NextActions.tsx')));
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
});

// ─── 7. wiring (source text: the regression guarded is "the wiring was deleted") ─

describe('7. wiring — one read, no stats bar, links that resolve', () => {
  const src = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

  it('the Overview page reads exactly one endpoint, through useAdminFetch', () => {
    const dash = src('admin/OverviewDashboard.tsx');
    assert.match(dash, /useAdminFetch<unknown>\(OVERVIEW_ENDPOINT/);
    assert.equal((dash.match(/useAdminFetch\(|useAdminFetch</g) || []).length, 1);
    assert.doesNotMatch(dash, /\bfetch\(|useLiveRefresh/);
  });

  it('the stats bar is gone from the console shell (a second query with "Revenue" over failed scans)', () => {
    const shell = src('admin/AdminPanel.tsx');
    assert.doesNotMatch(shell, /<Stat\b|StatStrip|Total Scans|label="Revenue"/);
  });

  it('?tab= opens a tab, so the Overview can link every number to its list', () => {
    assert.match(src('admin/page.tsx'), /initialTab=\{tab\}/);
    assert.match(src('admin/AdminPanel.tsx'), /useState<AdminTabId>\(\(\) => tabFromQuery\(initialTab\)\)/);
    for (const href of Object.values(model.PANEL_HREFS)) {
      const m = /^\/admin\?tab=(\w+)$/.exec(href);
      if (m) assert.match(src('admin/AdminPanel.tsx'), new RegExp(`id: "${m[1]}"`), `${href} names a real tab`);
    }
  });

  it('the overview route logs every failed read through failedReads, nested reads included', () => {
    const route = src('api/admin/overview/route.ts');
    assert.match(route, /failedReads\(facts\.panels\)/);
    assert.doesNotMatch(route, /PANEL_KEYS/, 'no second, top-level-only loop');
  });

  it('/admin/secrets/:id resolves the console id through the catalogue and the store\'s name rule', () => {
    const page = src('admin/secrets/[id]/page.tsx');
    assert.match(page, /nameForCatalogueId/);
    assert.match(page, /secrets\/reserved/);
    assert.match(page, /notFound\(\)/);
    assert.match(page, /getAdminLoginFromCookies/);
  });
});