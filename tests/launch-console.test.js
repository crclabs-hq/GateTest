'use strict';

/**
 * ADR-015 A18 (GT-F.240): /admin/launch on the control plane replaces the hn-launch screens.
 * Each rule has its control: the case that fires and the neighbour that must stay quiet.
 * Retargets the assertions of the retired tests/hn-launch-dashboard-api.test.js (same rules, new homes).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadControl, makeFakeSql, SAME, KEY, ROOT, WEB } = require('./control-harness');
const { startPollLoop } = require('../website/app/admin/(console)/launch/poll-loop.js');
const { stableStringify } = require('../website/app/lib/control/canonical.js');
const { sha256Hex } = require('../website/app/lib/control/hash.js');

const src = (...p) => fs.readFileSync(path.join(WEB, 'app', ...p), 'utf8');
const shared = loadControl('app/lib/control/launch-shared.ts');
const actions = loadControl('app/lib/control/actions.ts');
const registry = loadControl('app/lib/control/actions/registry.ts');
const env = { CONTROL_AUDIT_KEY: KEY };
const actor = (role) => ({ login: 'craig', role, sessionId: 's'.repeat(64), ip: '203.0.113.7', ua: 'UA-1' });
const flat = (s) => s.reduce((t, x, i) => t + (i ? `$${i}` : '') + x, '').replace(/\s+/g, ' ').trim();
void SAME; void ROOT;

function world() {
  const fake = makeFakeSql();
  const jobs = [];
  const sql = (strings, ...values) => {
    const text = flat(strings);
    if (!/^INSERT INTO control_jobs/.test(text)) return fake.sql(strings, ...values);
    const run = () => { jobs.push({ kind: values[0], key: values[1], actor: values[2], input: JSON.parse(values[3]), max: text }); return []; };
    return { text, values, exec: run, then: (res, rej) => Promise.resolve().then(run).then(res, rej) };
  };
  sql.query = fake.sql.query;
  sql.transaction = (list) => fake.sql.transaction(list);
  return { sql, jobs, fake };
}
const run = (w, name, inp, extra = {}) =>
  actions.executeAction(name, inp, actor('operator'), { sql: w.sql, env, consumeStepUpGrant: async () => ({ ok: true }), ...extra });

describe('the registry rows (ADR-015 6.4): poll and draft spend and need step-up, the SEO submit does not', () => {
  const row = (n) => registry.findAction(n);
  it('rulings are kept and the registry judge is clean', () => {
    for (const n of ['launch.poll', 'launch.draft']) assert.deepEqual([row(n).role, row(n).stepUp, [...row(n).effects]], ['operator', true, ['spends']]);
    assert.deepEqual([row('launch.seo-submit').role, row('launch.seo-submit').stepUp, [...row('launch.seo-submit').effects]], ['operator', false, []]);
    assert.deepEqual(registry.registryProblems(registry.ACTIONS), []);
  });
  it('control: the judge rejects a planted poll whose step-up was dropped', () => {
    assert.match(registry.registryProblems([{ ...row('launch.poll'), stepUp: false }])[0], /stepUp is false/);
  });
});

describe('launch actions queue a job and never work inside the request', () => {
  it('poll: without a grant it is 403 step_up_required and nothing is queued (control: with one it queues launch_poll)', async () => {
    const w = world();
    const no = await run(w, 'launch.poll', { story: '43210000' }, { consumeStepUpGrant: async () => ({ ok: false, reason: 'no grant' }) });
    assert.deepEqual([no.ok, no.status, no.error], [false, 403, 'step_up_required']);
    assert.equal(w.jobs.length, 0);
    const yes = await run(w, 'launch.poll', { story: 'https://news.ycombinator.com/item?id=43210000', seen: [9, 3, 3] });
    assert.equal(yes.ok, true);
    assert.deepEqual([w.jobs[0].kind, w.jobs[0].input], ['launch_poll', { storyId: 43210000, seen: [3, 9] }]);
    assert.equal(w.fake.db.audit[0].action, 'launch.poll');
    assert.match(yes.blastRadius, /at most 5 new comments with the server key .* never posts to HN/);
  });
  it('the step-up grant is bound to the sha256 of the canonical input the PAGE hashes (same functions on both sides)', async () => {
    const w = world();
    const seen = [];
    const raw = { story: ' 43210000 ', seen: [7, 5] };
    const clientSha = sha256Hex(stableStringify(shared.normalizePoll(raw)));
    await run(w, 'launch.poll', shared.normalizePoll(raw), { consumeStepUpGrant: async (s, a, sha) => { seen.push([a, sha]); return { ok: true }; } });
    assert.deepEqual(seen, [['launch.poll', clientSha]]);
    const other = await run(w, 'launch.poll', shared.normalizePoll(raw), { consumeStepUpGrant: async (s, a, sha) => ({ ok: sha === clientSha.replace(/^./, '0') }) });
    assert.equal(other.error, 'step_up_required', 'control: a grant for a different input is refused');
  });
  it('poll refuses input that names no story (400), draft refuses a missing comment', async () => {
    const w = world();
    assert.equal((await run(w, 'launch.poll', { story: 'not a story' })).status, 400);
    assert.equal((await run(w, 'launch.draft', { commentId: 5 })).status, 400);
    assert.equal(w.jobs.length, 0);
  });
  it('draft: without a server AI key it is not checked and queues nothing (control: with one it queues launch_draft with the hint)', async () => {
    const w = world();
    const input = { commentId: 5, commentText: 'why not X?', commentAuthor: 'bob', hint: ' shorter ' };
    const had = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      const no = await run(w, 'launch.draft', input);
      assert.deepEqual([no.ok, no.status, no.error], [false, 503, 'not_checked']);
      assert.match(no.reason, /^Not checked: no server AI key/);
      assert.equal(w.jobs.length, 0);
      process.env.ANTHROPIC_API_KEY = 'sk-test-not-real';
      assert.equal((await run(w, 'launch.draft', input)).ok, true);
      assert.deepEqual([w.jobs[0].kind, w.jobs[0].input.hint], ['launch_draft', 'shorter']);
    } finally {
      if (had === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = had;
    }
  });
  it('seo-submit needs no grant and queues launch_seo_submit (control: a viewer is forbidden)', async () => {
    const w = world();
    const yes = await run(w, 'launch.seo-submit', {}, { consumeStepUpGrant: async () => { throw new Error('must not be asked'); } });
    assert.equal(yes.ok, true);
    assert.equal(w.jobs[0].kind, 'launch_seo_submit');
    const viewer = await actions.executeAction('launch.seo-submit', {}, actor('viewer'), { sql: w.sql, env });
    assert.equal(viewer.status, 403);
  });
});

describe('the launch jobs (the legacy poll and draft routes, moved)', () => {
  const comment = (id, author) => ({ id, author, text: `c${id}`, parentAuthor: null, parentText: null, createdAtUnix: id });
  function jobs(over = {}) {
    const calls = { polled: null, drafted: [], seo: null };
    const mod = loadControl('app/lib/control/jobs/launch.ts', {
      'hn-reply-assistant/watcher.js': {
        pollForNewComments: async (a) => { calls.polled = a; return { newComments: [1, 2, 3, 4, 5, 6].map((i) => comment(i, 'u')).concat(comment(7, 'McCracken49')), allCommentsCount: 40, storyMeta: { id: 1 } }; },
        fetchAuthorRecentComments: async () => [{ text: 'voice' }],
      },
      'hn-reply-assistant/drafter.js': { draftReply: async (a) => { calls.drafted.push(a.comment); if (over.failOn === a.comment.id) throw new Error('model down'); return { draft: `re ${a.comment.id}`, model: 'm' }; } },
      'seo/indexnow.js': { submitUrls: async (a) => { calls.seo = a; return { submitted: a.urls.length }; }, isValidKey: (k) => /^[a-z0-9-]{8,128}$/.test(k) },
      'seo/sitemap-ping.js': { pingAllEngines: async () => [] },
      'seo/all-urls.js': { buildAllUrls: () => ['https://x/a', 'https://x/b'] },
    });
    return { h: mod.handlers, calls };
  }
  it('poll: drafts at most 5, skips the operator\'s own comment, reports the overflow, passes the seen set', async () => {
    const { h, calls } = jobs();
    const r = await h.launch_poll({ id: 1, kind: 'launch_poll', attempt: 1, actor: 'craig', input: { storyId: 43210000, seen: [2, 1] } });
    assert.equal(r.drafts.length, 5);
    assert.deepEqual([r.stats.overPerPollCap, r.stats.drafted, r.stats.totalCommentsInThread], [1, 5, 40]);
    assert.ok(!calls.drafted.some((c) => c.author === 'McCracken49'));
    assert.deepEqual([...calls.polled.seenCommentIds].sort(), [1, 2]);
    assert.match(r.drafts[0].hnReplyUrl, /^https:\/\/news\.ycombinator\.com\/reply\?id=1$/);
  });
  it('poll: one failed draft is that draft\'s error and the others stay (control: none failing has no error field)', async () => {
    const { h } = jobs({ failOn: 3 });
    const r = await h.launch_poll({ id: 1, kind: 'launch_poll', attempt: 1, actor: 'craig', input: { storyId: 1, seen: [] } });
    assert.deepEqual(r.drafts.filter((d) => d.error).map((d) => d.commentId), [3]);
    assert.equal(r.drafts.filter((d) => !d.error && d.draft).length, 4);
    const ok = await jobs().h.launch_poll({ id: 1, kind: 'launch_poll', attempt: 1, actor: 'craig', input: { storyId: 1, seen: [] } });
    assert.equal(ok.drafts.filter((d) => d.error).length, 0);
  });
  it('draft: the operator hint is passed to the drafter (OPERATOR HINT); a job with no comment fails', async () => {
    const { h, calls } = jobs();
    const r = await h.launch_draft({ id: 2, kind: 'launch_draft', attempt: 1, actor: 'craig', input: { commentId: 5, commentText: 'why?', commentAuthor: 'bob', hint: 'shorter' } });
    assert.match(calls.drafted[0].text, /\[OPERATOR HINT: shorter\]/);
    assert.deepEqual([r.commentId, r.draft], [5, 're 5']);
    await assert.rejects(() => h.launch_draft({ id: 3, kind: 'launch_draft', attempt: 1, actor: 'craig', input: {} }), /names no comment/);
  });
  it('seo: without INDEXNOW_KEY the job fails with that reason (control: with a valid key it submits our URLs)', async () => {
    const { h, calls } = jobs();
    const had = process.env.INDEXNOW_KEY;
    delete process.env.INDEXNOW_KEY;
    try {
      await assert.rejects(() => h.launch_seo_submit({ id: 4, kind: 'launch_seo_submit', attempt: 1, actor: 'craig', input: {} }), /INDEXNOW_KEY is not configured/);
      process.env.INDEXNOW_KEY = 'abcdefgh12345678';
      const r = await h.launch_seo_submit({ id: 4, kind: 'launch_seo_submit', attempt: 1, actor: 'craig', input: {} });
      assert.equal(r.urlCount, 2);
      assert.equal(calls.seo.key, 'abcdefgh12345678');
    } finally {
      if (had === undefined) delete process.env.INDEXNOW_KEY; else process.env.INDEXNOW_KEY = had;
    }
  });
  it('nothing posts to HN: no handler or action source writes to a Hacker News host', () => {
    for (const f of [['lib', 'control', 'jobs', 'launch.ts'], ['lib', 'control', 'actions', 'launch.ts'], ['admin', '(console)', 'launch', 'LaunchView.tsx']]) {
      assert.doesNotMatch(src(...f), /method:\s*"POST"[\s\S]{0,200}news\.ycombinator/);
    }
    assert.match(src('lib', 'control', 'jobs', 'launch.ts'), /HN_AUTHOR = "McCracken49"/);
  });
});

describe('the registries wire the launch kinds (control: an unregistered kind is refused)', () => {
  it('the three kinds are handled by one owner', () => {
    const reg = loadControl('app/lib/control/jobs/registry.ts');
    for (const k of ['launch_poll', 'launch_draft', 'launch_seo_submit']) assert.equal(reg.isRegisteredKind(k), true, k);
    assert.equal(reg.isRegisteredKind('launch_post_to_hn'), false);
  });
  it('the page and the console shortcut exist: g l opens /admin/launch; /admin/hn-launch redirects there', () => {
    const { GO_SEQUENCES } = require('../website/app/admin/(console)/_ui/lib/shortcuts.js');
    assert.deepEqual([GO_SEQUENCES.l.href, GO_SEQUENCES.l.stage], ['/admin/launch', null]);
    assert.match(fs.readFileSync(path.join(WEB, 'next.config.ts'), 'utf8'), /\{ source: "\/admin\/hn-launch", destination: "\/admin\/launch", permanent: true \}/);
    assert.deepEqual(fs.readdirSync(path.join(WEB, 'app', 'admin', 'hn-launch')), ['hn-launch.css'], 'the legacy screens are gone; only the zero-touch css is left as an orphan pending a G1-authorized deletion');
    assert.equal(fs.existsSync(path.join(WEB, 'app', 'api', 'admin', 'hn-launch')), false);
  });
});

describe('GET /api/control/launch reads stored results and spends nothing', () => {
  it('the route and the read model call no action, no model and no outside host', () => {
    const route = src('api', 'control', 'launch', 'route.ts');
    const read = src('lib', 'control', 'read', 'launch.ts');
    assert.match(route, /requireActor\(req, \{ role: "viewer", mutating: false \}\)/);
    for (const s of [route, read]) assert.doesNotMatch(s, /draftReply|executeAction|fetch\(|anthropic/i);
    assert.match(read, /notChecked\(logFailure\("launch_jobs_unreadable"/);
  });
});

describe('KI 134: the refresh loop stops when it should and never writes a stale setter', () => {
  function clock() {
    const timers = [];
    return { setTimer: (fn) => { timers.push(fn); return timers.length; }, clearTimer: (id) => { timers[id - 1] = null; }, pending: () => timers.filter(Boolean).length, fire: async () => { const f = timers.find(Boolean); timers[timers.indexOf(f)] = null; await f(); } };
  }
  const flush = () => new Promise((r) => setImmediate(r));
  it('keeps polling while a job is in flight and stops by itself when it finishes', async () => {
    const c = clock();
    const answers = [{ busy: true }, { busy: true }, { busy: false }];
    const seen = [];
    startPollLoop({ load: async () => answers.shift(), onData: (d) => seen.push(d), keepGoing: (d) => d.busy, ...c });
    await flush();
    assert.equal(c.pending(), 1, 'in flight: the next read is scheduled');
    await c.fire(); await c.fire();
    assert.equal(seen.length, 3);
    assert.equal(c.pending(), 0, 'finished: no further read is scheduled');
  });
  it('stop() cancels the next read, and an answer already in flight is dropped (the stale-setter defect)', async () => {
    const c = clock();
    let release;
    const seen = [];
    const loop = startPollLoop({ load: () => new Promise((r) => { release = r; }), onData: (d) => seen.push(d), keepGoing: () => true, ...c });
    loop.stop();
    release({ busy: true });
    await flush();
    assert.deepEqual(seen, [], 'an answer after stop() never reaches the page');
    assert.equal(c.pending(), 0, 'and it schedules nothing');
    // control: the same answer, never stopped, is delivered and re-arms
    const c2 = clock(); const seen2 = [];
    startPollLoop({ load: async () => ({ busy: true }), onData: (d) => seen2.push(d), keepGoing: () => true, ...c2 });
    await flush();
    assert.equal(seen2.length, 1);
    assert.equal(c2.pending(), 1);
  });
  it('stop() while a read is scheduled clears the timer', async () => {
    const c = clock();
    const loop = startPollLoop({ load: async () => ({ busy: true }), onData: () => {}, keepGoing: () => true, ...c });
    await flush();
    assert.equal(c.pending(), 1);
    loop.stop();
    assert.equal(c.pending(), 0);
  });
  it('a failed read ends the loop (shown as not checked) and a job nobody drains stops at maxTicks', async () => {
    const c = clock(); const seen = [];
    startPollLoop({ load: async () => { throw new Error('offline'); }, onData: (d) => seen.push(d), keepGoing: () => true, ...c });
    await flush();
    assert.deepEqual(seen, [null]);
    assert.equal(c.pending(), 0);
    const c2 = clock(); let reads = 0;
    startPollLoop({ load: async () => { reads += 1; return { busy: true }; }, onData: () => {}, keepGoing: () => true, maxTicks: 3, ...c2 });
    for (let i = 0; i < 5; i += 1) { await flush(); if (c2.pending()) await c2.fire(); }
    assert.equal(reads, 3);
  });
  it('the page runs the loop from an effect keyed on its generation and stops it in the cleanup', () => {
    const view = src('admin', '(console)', 'launch', 'LaunchView.tsx');
    assert.match(view, /startPollLoop\(\{ load: readLaunch, onData: \(d\) => setRead\(d as Read \| null\), keepGoing: \(d\) => inFlight\(d as Read\) \}\);\s*return \(\) => loop\.stop\(\);\s*\}, \[gen\]\)/);
    assert.doesNotMatch(view, /setInterval/);
  });
});

describe('the page states', () => {
  const view = src('admin', '(console)', 'launch', 'LaunchView.tsx');
  it('empty is claimed only after a finished poll; an unread thread says "Not read"', () => {
    assert.match(view, /\{mayClaimNoNewComments\(\{ latest, poll: polled, visibleCount: drafts\.length, busy \}\) \?/);
    assert.match(view, /Not read: this thread has not been polled yet/);
    assert.match(view, /NOT CHECKED:/);
  });
  it('untrusted comment text renders as text, never as markup', () => {
    assert.doesNotMatch(view, /dangerouslySetInnerHTML/);
  });
  it('the seen set keeps its stored key so the operator\'s history survives', () => {
    assert.match(view, /const SEEN_KEY = "gatetest:hn-launch:seenIds"/);
    assert.match(view, /Open HN reply form/);
    assert.match(view, /Draft reply \(never posted from here\)/);
  });
});
