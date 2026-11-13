'use strict';
/**
 * ADMIN OVERVIEW — first-wave PR #3, the pure half (docs/admin-audit/
 * 05-synthesis.md §0 rule zero, §4 Overview row, §6 proof 3). This file:
 *
 *   1. Secrets by catalogue id: a missing AI key is MISSING under the
 *      console id AI_API_KEY (was: "present" — the page matched the raw name
 *      against /api/status's renamed label, 01-measure.md).
 *   2. Worker / deliveries / listeners: silence is cannot tell, never
 *      healthy; a stalled queue and an all-dead window are "not running".
 *   5. The panel adapters: a page failure is every panel's failure; a 2xx
 *      body that is not an Overview payload is failed, never blank.
 *   7. Wiring: one read, no stats bar, links that resolve.
 *
 * Sections 3, 4 and 6 (rule zero, Next actions, server render) are in
 * tests/admin-overview-verdict.test.js — split at the 500-line review bar.
 * The shared loader and fixtures are tests/helpers/admin-overview-harness.js.
 */

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { APP, restore, model, verdictFromPanels, buildNextActions, overviewView, panelView, cannotTellOf, readPartOf, catalogue, STUCK_RUNNING_MINUTES, STUCK_S, worker, NOW, ago, H, queue, ingress, secretsOk, entry, panels } =
  require('./helpers/admin-overview-harness.js');

after(restore);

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
    assert.match(page, /getAdminLoginFromCookiesAsync/);
  });
});