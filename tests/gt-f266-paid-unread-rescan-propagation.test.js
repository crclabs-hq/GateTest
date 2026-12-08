'use strict';

/**
 * GT-F.266 (ADR-029) control-pair tests: paid unread-file free-rescan propagation
 * across `website/app/api/scan/worker/tick/route.ts` and `website/app/lib/callback-resend.js`
 * into `computeGateVerdict`, `buildMarkdownComment`, `sendGithubCallback`, and the Merjax callback.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { loadTsRoute } = require('./helpers/load-ts-route');
const { computeGateVerdict, commitStateOf, diffScopeLead } = require('../website/app/lib/gate-verdict');
const { buildMarkdownComment, sendGithubCallback, githubDeliveryOf } = require('../website/app/lib/github-callback');
const { buildGluecronPayload: buildMerjaxPayload, retryTransient, resendUndeliveredVerdict } = require('../website/app/lib/gluecron-callback'); // retired-ok: existing filename/export
const { resolveIsPaidScan } = require('../website/app/lib/callback-resend');
const queueStoreLib = require('../website/app/lib/scan-queue-store');

const SHA = 'a'.repeat(40);
const EVENT_ID = '22222222-3333-4444-5555-666666666666';
const RESEND_ENV = {
  MERJAX_BASE_URL: 'https://host.example.test',
  MERJAX_API_TOKEN: 'glc_testtoken',
  MERJAX_CALLBACK_URL: 'https://host.example.test/api/hooks/gatetest',
  MERJAX_CALLBACK_SECRET: 'hook-secret',
};
const sleepImpl = async () => {};
const fakeRes = (status, data = {}) => ({
  ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => data,
});

const baseScan = (over = {}) => ({
  status: 'complete', engine: 'cli', totalIssues: 0, duration: 1000,
  modules: [
    { name: 'syntax', status: 'passed', checks: 4, issues: 0, duration: 10 },
    { name: 'secrets', status: 'passed', checks: 6, issues: 0, duration: 20 },
  ],
  findings: [],
  findingSummary: { total: 0, blocking: 0, softErrors: 0 },
  engineMeta: { gateStatus: 'PASSED', deferred: [] },
  ...over,
});

const unreadChangedScan = (over = {}) => baseScan({
  changedAllRead: false,
  changedUnread: {
    count: 1,
    paths: [{ path: 'src/changed.js', reason: 'fetch-failed', action: 'retry scan' }],
    byReason: { 'fetch-failed': 1 },
    truncated: false,
  },
  ...over,
});

const unreadAmberScan = (over = {}) => baseScan({ unreadPaths: ['src/huge.js', 'vendor/bundle.js'], ...over });

function makeTickRoute({ jobs, scanResult, explicitCallbackArgs, delayByRepo = {} }) {
  const calls = { hookOpts: [], hookPayloads: [], verdicts: [], comments: [], githubOpts: [], githubComments: [] };
  const queue = Array.isArray(jobs) ? [...jobs] : [jobs];
  const route = loadTsRoute('app/api/scan/worker/tick/route.ts', {
    'next/server': {
      NextResponse: { json: (body, init) => new Response(JSON.stringify(body), { status: (init && init.status) || 200 }) },
    },
    '@/app/lib/db': { getDb: () => () => Promise.resolve([]) },
    '@/app/lib/admin-auth-origin': { isAdminRequestSameOriginAsync: async () => true },
    '@/app/lib/scan-executor': {
      runScan: async (repoUrl) => {
        const key = Object.keys(delayByRepo).find((k) => String(repoUrl || '').includes(k));
        if (key && delayByRepo[key] > 0) await new Promise((r) => setTimeout(r, delayByRepo[key]));
        return scanResult;
      },
    },
    '@/app/lib/gluecron-callback': { // retired-ok: existing module path
      retryTransient,
      sendGluecronCallback: async (opts) => { // retired-ok: existing export name
        calls.hookOpts.push(opts);
        calls.hookPayloads.push(buildMerjaxPayload(opts));
        return { sent: true, status: 200 };
      },
    },
    '@/app/lib/github-callback': {
      githubDeliveryOf,
      buildMarkdownComment: (...args) => {
        const body = buildMarkdownComment(...args);
        calls.comments.push({ opts: args[5], body });
        return body;
      },
      sendGithubCallback: async (opts) => {
        calls.githubOpts.push(opts);
        return sendGithubCallback({
          ...opts,
          token: 'gh-test-token',
          fetchImpl: async (url, init) => {
            if (url.includes('/contents/.gatetest.json')) return fakeRes(404);
            if (url.includes('/statuses/')) return fakeRes(201);
            if (init && init.method === 'GET') return fakeRes(200, []);
            calls.githubComments.push(JSON.parse(init.body).body);
            return fakeRes(201, { id: 1 });
          },
        });
      },
    },
    '@/app/lib/github-app': { githubCallbackToken: async () => ({ token: 'gh-app-token' }) },
    '@/app/lib/admin-platforms': { getAdminOrgs: async () => [] },
    '@/app/lib/gluecron-client': { // retired-ok: existing module path
      postStatus: async () => ({ status: 201 }),
      upsertPrComment: async () => ({ ok: true, status: 201 }),
      gluecronWebBase: () => 'https://host.example.test', // retired-ok: existing export name
      describeCommentUpsert: () => 'created',
      PR_COMMENT_MARKER: '<!-- gatetest -->',
    },
    '@/app/lib/gate-verdict': {
      commitStateOf,
      diffScopeLead,
      computeGateVerdict: (sr, mode, opts) => {
        const verdict = computeGateVerdict(sr, mode, opts);
        calls.verdicts.push({ opts, verdict });
        return verdict;
      },
    },
    '@/app/lib/site-url': { siteUrl: () => 'https://site.test' },
    '@/app/lib/control/stores/heartbeats': { beat: async () => ({ state: 'ok' }) },
    '@/app/lib/control/migrate': { consoleSchemaState: async () => ({ state: 'ok' }) },
    '@/app/lib/control/stores/jobs': {
      enqueueJob: async () => ({ state: 'ok' }),
      purgeKey: () => 'k',
      EVENTS_PURGE_KIND: 'events_purge',
      runJobs: async () => ({ state: 'ok' }),
    },
    '@/app/lib/scan-telemetry-store': { recordScanBatch: async () => ({ ok: true }) },
    '@/app/lib/control/stores/module-stats': { record: async () => ({ state: 'ok' }) },
    '@/app/lib/maintenance-tick': { runMaintenanceTick: async () => ({ ran: false, status: 'OK' }) },
    '@/app/lib/scan-queue-store': {
      DEFAULT_HOST: queueStoreLib.DEFAULT_HOST,
      ensureScanQueueTable: async () => {},
      withQueueEvents: (q) => q,
      reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
      claimNextJob: async () => (queue.length > 0 ? queue.shift() : null),
      markDone: async () => ({ twins: [] }),
      recordCallbackDelivery: async () => {},
    },
    '@/app/lib/continuous-subscription-store': { findActiveByRepo: async () => null },
    '@/app/lib/usage-ledger': { recordUsage: async () => {} },
    ...(explicitCallbackArgs ? {
      '@/app/lib/scan-worker': {
        isAuthorisedTick: () => true,
        runWorkerTick: async ({ sendCallback }) => ({ ok: true, ran: 1, delivery: await sendCallback(explicitCallbackArgs) }),
      },
    } : {}),
  });
  return { route, calls };
}

function runTickHarness({ job, scanResult, explicitCallbackArgs }) {
  const { route, calls } = makeTickRoute({ jobs: [job], scanResult, explicitCallbackArgs });
  const req = { headers: new Headers({ authorization: 'Bearer test' }), url: 'https://site.test/api/scan/worker/tick' };
  return route.POST(req).then(async (res) => ({ status: res.status, body: await res.json(), calls }));
}

function makeResendRow({ metadata, resultJson }) {
  const callback = queueStoreLib.buildCallbackRecord({
    outcome: 'failed', status: 503, resends: 0,
    channels: {
      hook: { state: 'undelivered', status: 503 },
      commitStatus: { state: 'undelivered', status: 503 },
      prComment: { state: 'undelivered', status: 503 },
    },
  });
  const row = {
    id: 42, event_id: EVENT_ID, status: 'done', repository: 'acme/app', sha: SHA,
    ref: 'refs/heads/feat', pull_request_number: 17, result_json: resultJson,
    metadata: typeof metadata === 'string' ? metadata : { eventId: EVENT_ID, callback, ...metadata },
  };
  return { row, queueStore: { getScanByEventId: async () => row, recordCallbackDelivery: async () => {} } };
}

describe('GT-F.266 (ADR-029) — Paid unread-file free-rescan propagation', () => {
  it('Control Pair 1 (tick/route.ts): paid scan + unread changed/amber files propagates isPaidScan:true into verdict, comment & callbacks (Merjax + GitHub)', async () => {
    const job = {
      id: 101, event_id: EVENT_ID, repository: 'acme/app', sha: SHA, ref: 'refs/heads/feat',
      pull_request_number: 9, host: queueStoreLib.DEFAULT_HOST, attempts: 1, metadata: { eventId: EVENT_ID, isPaidScan: true },
    };
    const merjax = await runTickHarness({ job, scanResult: unreadChangedScan() });
    assert.equal(merjax.status, 200);
    assert.equal(merjax.calls.hookOpts[0].isPaidScan, true);
    assert.equal(merjax.calls.hookPayloads[0].status, 'error');
    assert.equal(merjax.calls.verdicts[0].opts.isPaidScan, true);
    assert.equal(merjax.calls.verdicts[0].verdict.state, 'error');
    assert.equal(merjax.calls.verdicts[0].verdict.hostedVerdict.isPaidScan, true);
    assert.equal(merjax.calls.verdicts[0].verdict.hostedVerdict.freeRescanOffered, true);
    assert.equal(merjax.calls.comments[0].opts.isPaidScan, true);
    assert.match(merjax.calls.comments[0].body, /Unread files \(1\):.*src\/changed\.js/);
    assert.match(merjax.calls.comments[0].body, /Free re-scan offered:/);

    const amberMerjax = await runTickHarness({
      job: { ...job, id: 102, metadata: { eventId: EVENT_ID } },
      scanResult: unreadAmberScan({ paid: true, tier: 'full' }),
    });
    assert.equal(amberMerjax.calls.hookOpts[0].isPaidScan, true);
    assert.equal(amberMerjax.calls.hookPayloads[0].details.hostedVerdict.freeRescanOffered, true);
    assert.match(amberMerjax.calls.hookPayloads[0].details.hostedVerdictSummary, /Free re-scan offered:/);
    assert.match(amberMerjax.calls.comments[0].body, /Free re-scan offered:/);

    const ghJob = { ...job, id: 103, host: 'github', metadata: { eventId: EVENT_ID, isPaidScan: true, repoVisibility: 'private' } };
    const github = await runTickHarness({ job: ghJob, scanResult: unreadChangedScan() });
    assert.equal(github.calls.githubOpts[0].isPaidScan, true);
    assert.equal(github.calls.githubComments.length, 1);
    assert.match(github.calls.githubComments[0], /Free re-scan offered:/);
  });

  it('Control Pair 2 (callback-resend.js): resending paid scan with unread changed/amber files propagates isPaidScan:true across hook, commitStatus & prComment', async () => {
    const { queueStore } = makeResendRow({ metadata: { isPaidScan: true }, resultJson: unreadChangedScan() });
    const hooks = [];
    const statuses = [];
    const comments = [];
    const out = await resendUndeliveredVerdict({
      eventId: EVENT_ID, repository: 'acme/app', sha: SHA, sql: () => [], queueStore, env: RESEND_ENV, sleepImpl,
      fetchImpl: async (_url, init) => { hooks.push(JSON.parse(init.body)); return fakeRes(200); },
      postStatusImpl: async (p) => { statuses.push(p); return { status: 201 }; },
      upsertPrCommentImpl: async (p) => { comments.push(p); return { ok: true, status: 201 }; },
    });
    assert.equal(out.resent, true);
    assert.equal(hooks[0].status, 'error');
    assert.equal(statuses[0].isPaidScan, true);
    assert.equal(statuses[0].verdict.state, 'error');
    assert.equal(statuses[0].verdict.hostedVerdict.freeRescanOffered, true);
    assert.equal(comments[0].isPaidScan, true);
    assert.match(comments[0].body, /Unread files \(1\):.*src\/changed\.js/);
    assert.match(comments[0].body, /Free re-scan offered:/);

    const amberStore = makeResendRow({ metadata: { paid: true, tier: 'continuous' }, resultJson: unreadAmberScan() }).queueStore;
    const amberHooks = [];
    const amberOut = await resendUndeliveredVerdict({
      eventId: EVENT_ID, repository: 'acme/app', sha: SHA, sql: () => [], queueStore: amberStore, env: RESEND_ENV, sleepImpl,
      fetchImpl: async (_url, init) => { amberHooks.push(JSON.parse(init.body)); return fakeRes(200); },
      postStatusImpl: async () => ({ status: 201 }),
      upsertPrCommentImpl: async () => ({ ok: true, status: 201 }),
    });
    assert.equal(amberOut.resent, true);
    assert.equal(amberHooks[0].details.hostedVerdict.isPaidScan, true);
    assert.equal(amberHooks[0].details.hostedVerdict.freeRescanOffered, true);
    assert.match(amberHooks[0].details.hostedVerdictSummary, /Free re-scan offered:/);
  });

  it('Control Pair 3 (Negative controls): unpaid scan emits NO free-rescan copy; clean paid scan with 0 unread files passes green cleanly', async () => {
    const unpaidJob = {
      id: 201, event_id: EVENT_ID, repository: 'acme/app', sha: SHA, ref: 'refs/heads/feat',
      pull_request_number: 9, host: queueStoreLib.DEFAULT_HOST, attempts: 1, metadata: { eventId: EVENT_ID, isPaidScan: false },
    };
    const unpaidTick = await runTickHarness({ job: unpaidJob, scanResult: unreadChangedScan() });
    assert.equal(unpaidTick.calls.hookOpts[0].isPaidScan, false);
    assert.equal(unpaidTick.calls.verdicts[0].verdict.hostedVerdict.freeRescanOffered, false);
    assert.doesNotMatch(unpaidTick.calls.comments[0].body, /Free re-scan offered:/);

    const cleanTick = await runTickHarness({ job: { ...unpaidJob, id: 202, metadata: { eventId: EVENT_ID, isPaidScan: true } }, scanResult: baseScan() });
    assert.equal(cleanTick.calls.hookPayloads[0].status, 'passed');
    assert.equal(cleanTick.calls.verdicts[0].verdict.state, 'success');
    assert.equal(cleanTick.calls.verdicts[0].verdict.amber, false);
    assert.equal(cleanTick.calls.verdicts[0].verdict.hostedVerdict.tone, 'green');
    assert.equal(cleanTick.calls.verdicts[0].verdict.hostedVerdict.freeRescanOffered, false);
    assert.match(cleanTick.calls.comments[0].body, /All checks passed/);
    assert.doesNotMatch(cleanTick.calls.comments[0].body, /Free re-scan offered:/);

    const unpaidResend = makeResendRow({ metadata: { isPaidScan: false }, resultJson: unreadChangedScan() });
    const resendComments = [];
    const resendStatuses = [];
    await resendUndeliveredVerdict({
      eventId: EVENT_ID, repository: 'acme/app', sha: SHA, sql: () => [], queueStore: unpaidResend.queueStore, env: RESEND_ENV, sleepImpl,
      fetchImpl: async () => fakeRes(200),
      postStatusImpl: async (p) => { resendStatuses.push(p); return { status: 201 }; },
      upsertPrCommentImpl: async (p) => { resendComments.push(p); return { ok: true, status: 201 }; },
    });
    assert.equal(resendStatuses[0].isPaidScan, false);
    assert.equal(resendStatuses[0].verdict.hostedVerdict.freeRescanOffered, false);
    assert.doesNotMatch(resendComments[0].body, /Free re-scan offered:/);
  });

  it('Control Pair 4 (Fail-closed invalid metadata & concurrency): malformed/unpaid row/metadata never falls open to scanResult; concurrent ticks stay isolated', async () => {
    for (const badInput of [null, undefined, 'bad', 42, []]) assert.equal(resolveIsPaidScan(badInput), false);
    const competingPaid = { isPaidScan: true };
    for (const bad of ['true', 1, null, {}, []]) {
      assert.equal(resolveIsPaidScan({ isPaidScan: bad, scanResult: competingPaid }), false);
      assert.equal(resolveIsPaidScan({ row: { isPaidScan: bad }, scanResult: competingPaid }), false);
      assert.equal(resolveIsPaidScan({ row: { metadata: { isPaidScan: bad } }, scanResult: competingPaid }), false);
      assert.equal(resolveIsPaidScan({ scanResult: { isPaidScan: bad } }), false);
    }
    const failClosedCases = [
      { row: { isPaidScan: false }, scanResult: competingPaid },
      { row: { metadata: { tier: 'free' } }, scanResult: competingPaid },
      { row: { metadata: { paid: false } }, scanResult: competingPaid },
      { row: { metadata: { paid: false, tier: 'full' } }, scanResult: competingPaid },
      { row: { metadata: { paid: 'true', tier: 'full' } }, scanResult: competingPaid },
      { row: { metadata: { paid: true, tier: 123 } }, scanResult: competingPaid },
      { row: { metadata: '{bad-json' }, scanResult: competingPaid },
      { row: { metadata: [] }, scanResult: competingPaid },
      { metadata: 'invalid', scanResult: competingPaid },
      { metadata: null, scanResult: competingPaid },
    ];
    for (const c of failClosedCases) assert.equal(resolveIsPaidScan(c), false);
    assert.equal(resolveIsPaidScan({ row: { isPaidScan: true } }), true);
    assert.equal(resolveIsPaidScan({ row: { metadata: JSON.stringify({ isPaidScan: true }) } }), true);

    const invalidTick = await runTickHarness({
      job: null, scanResult: unreadChangedScan(),
      explicitCallbackArgs: {
        repository: 'acme/app', sha: SHA, pullRequestNumber: 9, host: queueStoreLib.DEFAULT_HOST,
        scanResult: unreadChangedScan({ isPaidScan: true }), isPaidScan: 'true',
      },
    });
    assert.equal(invalidTick.calls.hookOpts[0].isPaidScan, false);
    assert.equal(invalidTick.calls.verdicts[0].verdict.hostedVerdict.freeRescanOffered, false);
    assert.doesNotMatch(invalidTick.calls.comments[0].body, /Free re-scan offered:/);

    const invalidResend = makeResendRow({ metadata: { paid: false, tier: 'full' }, resultJson: unreadChangedScan({ isPaidScan: true }) });
    const comments = [];
    await resendUndeliveredVerdict({
      eventId: EVENT_ID, repository: 'acme/app', sha: SHA, sql: () => [], queueStore: invalidResend.queueStore, env: RESEND_ENV, sleepImpl,
      fetchImpl: async () => fakeRes(200),
      postStatusImpl: async () => ({ status: 201 }),
      upsertPrCommentImpl: async (p) => { comments.push(p); return { ok: true, status: 201 }; },
    });
    assert.equal(comments[0].isPaidScan, false);
    assert.doesNotMatch(comments[0].body, /Free re-scan offered:/);

    const freeJob = { id: 301, event_id: EVENT_ID, repository: 'acme/free', sha: SHA, ref: 'refs/heads/f', pull_request_number: 1, host: queueStoreLib.DEFAULT_HOST, attempts: 1, metadata: { eventId: EVENT_ID, isPaidScan: false } };
    const paidJob = { id: 302, event_id: EVENT_ID, repository: 'acme/paid', sha: SHA, ref: 'refs/heads/p', pull_request_number: 2, host: queueStoreLib.DEFAULT_HOST, attempts: 1, metadata: { eventId: EVENT_ID, isPaidScan: true } };
    const shared = makeTickRoute({ jobs: [freeJob, paidJob], scanResult: unreadChangedScan(), delayByRepo: { 'acme/free': 25, 'acme/paid': 5 } });
    const req = () => ({ headers: new Headers({ authorization: 'Bearer test' }), url: 'https://site.test/api/scan/worker/tick' });
    await Promise.all([shared.route.POST(req()), shared.route.POST(req())]);
    const freeHook = shared.calls.hookOpts.find((o) => o.repository === 'acme/free');
    const paidHook = shared.calls.hookOpts.find((o) => o.repository === 'acme/paid');
    assert.equal(freeHook.isPaidScan, false);
    assert.equal(paidHook.isPaidScan, true);
    const freeComment = shared.calls.comments.find((c) => c.body.includes('acme/free'));
    const paidComment = shared.calls.comments.find((c) => c.body.includes('acme/paid'));
    assert.doesNotMatch(freeComment.body, /Free re-scan offered:/);
    assert.match(paidComment.body, /Free re-scan offered:/);
  });
});
