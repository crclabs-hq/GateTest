'use strict';

/**
 * ADR-015 A18 / ADR-038 Stage 5 (GT-C.40): /admin/launch folded into Community as a saved view.
 * `launch.poll` is retired (replaced by `community_poll` thread-watch, GT-C.37);
 * `launch.draft` is renamed to `community.draft` (GT-C.39);
 * `launch.seo-submit` remains under Community unchanged; /admin/launch and /admin/hn-launch still serve.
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
    if (/^SELECT id, source, item_id FROM community_mentions/.test(text)) {
      const r = values[0] === 42 ? [{ id: 42, source: 'hn', item_id: '43210055' }] : [];
      return { text, values, exec: () => r, then: (res, rej) => Promise.resolve(r).then(res, rej) };
    }
    if (/FROM usage_events/.test(text)) {
      const r = [{ total_usd: 0, total: 0 }];
      return { text, values, exec: () => r, then: (res, rej) => Promise.resolve(r).then(res, rej) };
    }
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

describe('the registry rows (ADR-015 6.4 / ADR-038 stage 5): launch.poll retired, launch.draft renamed to community.draft, launch.seo-submit kept', () => {
  const row = (n) => registry.findAction(n);
  it('rulings are kept and the registry judge is clean', () => {
    assert.equal(row('launch.poll'), undefined, 'launch.poll must be retired after thread-watch proof');
    assert.equal(row('launch.draft'), undefined, 'launch.draft must be renamed to community.draft');
    assert.deepEqual([row('community.draft').role, row('community.draft').stepUp, [...row('community.draft').effects]], ['operator', true, ['spends']]);
    assert.deepEqual([row('launch.seo-submit').role, row('launch.seo-submit').stepUp, [...row('launch.seo-submit').effects]], ['operator', false, []]);
    assert.deepEqual(registry.registryProblems(registry.ACTIONS), []);
  });
  it('control: the judge rejects a planted community.draft whose step-up was dropped', () => {
    assert.match(registry.registryProblems([{ ...row('community.draft'), stepUp: false }])[0], /stepUp is false/);
  });
});

describe('launch & community draft actions queue a job and never work inside the request', () => {
  const withEnv = async (patch, fn) => {
    const prev = {};
    for (const [k, v] of Object.entries(patch)) {
      prev[k] = process.env[k];
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    try { return await fn(); } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  };
  it('retired launch.poll and launch.draft return 404 unknown_action; community.draft requires step-up and fails closed', async () => {
    const w = world();
    const no = await run(w, 'community.draft', { mentionId: 42 }, { consumeStepUpGrant: async () => ({ ok: false, reason: 'no grant' }) });
    assert.deepEqual([no.ok, no.status, no.error], [false, 403, 'step_up_required']);
    assert.equal(w.jobs.length, 0);
    const retiredPoll = await run(w, 'launch.poll', { story: '43210000' });
    const retiredDraft = await run(w, 'launch.draft', { commentId: 1 });
    assert.deepEqual([retiredPoll.ok, retiredPoll.status, retiredPoll.error], [false, 404, 'unknown_action']);
    assert.deepEqual([retiredDraft.ok, retiredDraft.status, retiredDraft.error], [false, 404, 'unknown_action']);
    const seo = await run(w, 'launch.seo-submit', {}, { consumeStepUpGrant: async () => { throw new Error('must not be asked'); } });
    assert.equal(seo.ok, true);
    assert.deepEqual([w.jobs[0].kind, w.jobs[0].input], ['launch_seo_submit', {}]);
    assert.equal(w.fake.db.audit[0].action, 'launch.seo-submit');
    assert.match(registry.findAction('community.draft').blastRadius({ mentionId: 42 }, { id: 42, source: 'hn', itemId: '43210055' }), /never posts/i);
  });
  it('the step-up grant is bound to the sha256 of the canonical input the PAGE hashes (same functions on both sides)', async () => {
    const w = world();
    const seen = [];
    const raw = { mentionId: 42, hint: '  short  ' };
    const clientSha = sha256Hex(stableStringify(shared.normalizeCommunityDraft(raw)));
    const other = await run(w, 'community.draft', raw, {
      consumeStepUpGrant: async (_s, a, sha) => { seen.push([a, sha]); return { ok: sha === clientSha.replace(/^./, '0') }; },
    });
    assert.deepEqual(seen, [['community.draft', clientSha]]);
    assert.equal(other.error, 'step_up_required', 'control: a grant for a different input is refused');
  });
  it('community.draft refuses invalid mentionId (400) and fails closed without AI key or budget DB (503)', async () => {
    const w = world();
    assert.equal((await run(w, 'community.draft', { mentionId: 0 })).status, 400);
    assert.equal((await run(w, 'community.draft', { mentionId: 42, hint: 'x'.repeat(301) })).status, 400);
    assert.equal(w.jobs.length, 0);
    const noKey = await withEnv({ ANTHROPIC_API_KEY: undefined }, () => run(w, 'community.draft', { mentionId: 42 }));
    assert.deepEqual([noKey.ok, noKey.status, noKey.error], [false, 503, 'not_checked']);
    assert.match(noKey.reason, /^Not checked: no server AI key/);
    assert.equal(w.jobs.length, 0);
    const noDb = await withEnv({ ANTHROPIC_API_KEY: 'sk-ant-byok-fake-testkey-0000000000', GATETEST_DAILY_API_BUDGET_USD: '25' },
      () => run(w, 'community.draft', { mentionId: 42, hint: 'focus on AST' }));
    assert.deepEqual([noDb.ok, noDb.status, noDb.error], [false, 503, 'not_checked']);
    assert.equal(w.jobs.length, 0);
  });
  it('seo-submit needs no grant and queues launch_seo_submit (control: a viewer is forbidden)', async () => {
    const w = world();
    const yes = await run(w, 'launch.seo-submit', {}, { consumeStepUpGrant: async () => { throw new Error('must not be asked'); } });
    assert.equal(yes.ok, true);
    assert.equal(w.jobs[0].kind, 'launch_seo_submit');
    assert.equal(w.fake.db.audit[0].action, 'launch.seo-submit');
    const viewer = await actions.executeAction('launch.seo-submit', {}, actor('viewer'), { sql: w.sql, env });
    assert.equal(viewer.status, 403);
  });
});

describe('the launch jobs (launch_poll & launch_draft retired; launch_seo_submit kept)', () => {
  function jobs() {
    const calls = { seo: null };
    const mod = loadControl('app/lib/control/jobs/launch.ts', {
      'seo/indexnow.js': { submitUrls: async (a) => { calls.seo = a; return { submitted: a.urls.length }; }, isValidKey: (k) => /^[a-z0-9-]{8,128}$/.test(k) },
      'seo/sitemap-ping.js': { pingAllEngines: async () => [] },
      'seo/all-urls.js': { buildAllUrls: () => ['https://x/a', 'https://x/b'] },
    });
    return { h: mod.handlers, calls };
  }
  it('retired launch_poll and launch_draft handlers are removed while community_draft delegates to canonical drafter', () => {
    assert.equal(typeof jobs().h.launch_seo_submit, 'function');
    assert.equal(jobs().h.launch_poll, undefined);
    assert.equal(jobs().h.launch_draft, undefined);
    assert.match(src('lib', 'control', 'jobs', 'community-draft.ts'), /draftReply/);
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
    for (const f of [['lib', 'control', 'jobs', 'launch.ts'], ['lib', 'control', 'jobs', 'community-draft.ts'], ['lib', 'control', 'actions', 'launch.ts'], ['admin', '(console)', 'launch', 'LaunchView.tsx']]) {
      assert.doesNotMatch(src(...f), /method:\s*"POST"[\s\S]{0,200}news\.ycombinator/);
    }
    assert.match(src('lib', 'control', 'jobs', 'launch.ts'), /\[SEO_KIND\]: seoHandler/);
  });
});

describe('the registries wire launch_seo_submit and community_draft while retiring launch_poll & launch_draft', () => {
  it('retired kinds are rejected and live kinds are registered', () => {
    const reg = loadControl('app/lib/control/jobs/registry.ts');
    assert.equal(reg.isRegisteredKind('launch_seo_submit'), true);
    assert.equal(reg.isRegisteredKind('community_draft'), true);
    assert.equal(reg.isRegisteredKind('launch_poll'), false);
    assert.equal(reg.isRegisteredKind('launch_draft'), false);
    assert.equal(reg.isRegisteredKind('launch_post_to_hn'), false);
  });
  it('the page and the console shortcut exist: g l opens /admin/launch; /admin/hn-launch redirects there', () => {
    const { GO_SEQUENCES } = require('../website/app/admin/(console)/_ui/lib/shortcuts.js');
    assert.deepEqual([GO_SEQUENCES.l.href, GO_SEQUENCES.l.stage], ['/admin/launch', null]);
    assert.match(fs.readFileSync(path.join(WEB, 'next.config.ts'), 'utf8'), /\{ source: "\/admin\/hn-launch", destination: "\/admin\/launch", permanent: false \}/);
    assert.equal(fs.existsSync(path.join(WEB, 'app', 'admin', 'hn-launch')), false);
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
    assert.equal(c.pending(), 1);
    await c.fire(); await c.fire();
    assert.equal(seen.length, 3);
    assert.equal(c.pending(), 0);
  });
  it('stop() cancels the next read, and an answer already in flight is dropped', async () => {
    const c = clock();
    let release;
    const seen = [];
    const loop = startPollLoop({ load: () => new Promise((r) => { release = r; }), onData: (d) => seen.push(d), keepGoing: () => true, ...c });
    loop.stop();
    release({ busy: true });
    await flush();
    assert.deepEqual(seen, []);
    assert.equal(c.pending(), 0);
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
  it('a failed read ends the loop and a job nobody drains stops at maxTicks', async () => {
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
    assert.doesNotMatch(view, /dangerouslySetInnerHTML/);
  });
});

// ---- Launch works with GATETEST_CONSOLE unset AND set to 1 ----
describe('/admin/launch is served in both switch states: folded into Community as a saved view', () => {
  const React = require(path.join(WEB, 'node_modules', 'react'));
  const { renderToStaticMarkup: render } = require(path.join(WEB, 'node_modules', 'react-dom', 'server.node.js'));
  const { loadTsTree } = require('./helpers/load-ts-tree');
  const A = (...p) => path.join('app', ...p);
  const thrown = (kind) => (arg) => { throw Object.assign(new Error(kind), { kind, arg }); };
  const mocks = (login, pathname = '/admin/launch') => ({
    'next/headers': { cookies: async () => ({ get: () => undefined }) },
    'next/navigation': { notFound: thrown('notFound'), redirect: thrown('redirect'), usePathname: () => pathname, useRouter: () => ({ push() {}, replace() {}, refresh() {} }) },
    'next/link': { __esModule: true, default: ({ href, children, ...p }) => React.createElement('a', { href, ...p }, children) },
    '@/app/lib/admin-session': { getAdminLoginFromCookiesAsync: async () => login },
  });
  const withSwitch = async (value, fn) => {
    const had = process.env.GATETEST_CONSOLE;
    if (value === undefined) delete process.env.GATETEST_CONSOLE; else process.env.GATETEST_CONSOLE = value;
    try { return await fn(); } finally { if (had === undefined) delete process.env.GATETEST_CONSOLE; else process.env.GATETEST_CONSOLE = had; }
  };
  const settle = async (node) => {
    if (Array.isArray(node)) return Promise.all(node.map(settle));
    if (!node || typeof node !== 'object' || !node.type) return node;
    let cur = node;
    while (cur && typeof cur.type === 'function' && cur.type.constructor.name === 'AsyncFunction') {
      cur = await cur.type(cur.props);
    }
    if (cur && typeof cur === 'object' && cur.props && cur.props.children !== undefined) {
      return React.cloneElement(cur, {}, await settle(cur.props.children));
    }
    return cur;
  };
  const page = (login) => loadTsTree(A('admin', 'launch', 'page.tsx'), mocks(login)).default;
  const refused = async (login) => { try { await settle(await page(login)()); } catch (e) { return e; } return null; };
  const count = (h, re) => (h.match(re) || []).length;

  it('switch OFF, signed in: Launch saved view renders inside Community without console overlay', async () => {
    const html = await withSwitch(undefined, async () => render(await settle(await page('craig')())));
    assert.match(html, /<h1[^>]*>Launch<\/h1>/);
    assert.match(html, /Launch thread saved view inside Community/);
    assert.match(html, /Submit sitemap to search engines/);
    assert.doesNotMatch(html, /mc-root|Mission Control/);
  });
  it('switch ON, signed in: the same Launch saved view renders inside the console shell', async () => {
    const html = await withSwitch('1', async () => render(await settle(await page('craig')())));
    assert.match(html, /<h1[^>]*>Launch<\/h1>/);
    assert.match(html, /Launch thread saved view inside Community/);
    assert.match(html, /mc-root/);
    assert.equal(count(html, /href="\/admin\/launch"/g), 1, 'one console nav entry, no duplicate');
  });
  it('CONTROL: unauthenticated is refused in both states, and no Launch content is produced', async () => {
    for (const value of [undefined, '1']) {
      const e = await withSwitch(value, () => refused(null));
      assert.equal(e?.kind, 'redirect', `switch ${value}`);
      assert.match(String(e.arg), /^\/admin(\/legacy)?$/);
    }
  });
  it('CONTROL: another console page still 404s with the switch off, and answers with it on', async () => {
    const root = loadTsTree(A('admin', '(console)', 'ConsoleRoot.tsx'), mocks('craig')).ConsoleRoot;
    const e = await withSwitch(undefined, async () => root({ children: null }).catch((x) => x));
    assert.equal(e.kind, 'notFound');
    const html = await withSwitch('1', async () => render(await root({ children: React.createElement('p', null, 'inside') })));
    assert.match(html, /inside/);
    const layout = src('admin', '(console)', 'layout.tsx');
    assert.match(layout, /<ConsoleRoot>/, 'the overview and system pages stay behind the gate');
    assert.equal(fs.existsSync(path.join(WEB, 'app', 'admin', '(console)', 'launch', 'page.tsx')), false, 'one page for /admin/launch, outside the gated group');
  });
  it('the legacy sidebar names Launch when the switch is off, and the console draws its own entry when on', () => {
    const { AdminShell } = loadTsTree(A('admin', 'AdminShell.tsx'), { ...mocks('craig', '/admin/health'), './BuildStatusBar': { BuildStatusBar: () => null }, './sign-out': { requestAdminSignOut: async () => ({ ok: true }) } });
    const shell = (own) => render(React.createElement(AdminShell, { adminLogin: 'craig', consoleOwnsRoutes: own }, React.createElement('p', null, 'body')));
    assert.equal(count(shell(false), /href="\/admin\/launch"/g), 1, 'switch off');
    assert.equal(count(shell(true), /href="\/admin\/launch"/g), 1, 'switch on, a non-console page keeps the sidebar entry');
    const { AdminShell: OnLaunch } = loadTsTree(A('admin', 'AdminShell.tsx'), { ...mocks('craig', '/admin/launch'), './BuildStatusBar': { BuildStatusBar: () => null }, './sign-out': { requestAdminSignOut: async () => ({ ok: true }) } });
    assert.equal(count(render(React.createElement(OnLaunch, { adminLogin: 'craig', consoleOwnsRoutes: true }, React.createElement('p', null, 'body'))), /href="\/admin\/launch"/g), 0, 'switch on: the console shell owns the screen, so the sidebar draws nothing');
  });
});

describe('withConsoleSession: a legacy admin session is bridged through the one audited route, never around it', () => {
  const res = (status, body = {}) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
  const script = (answers) => { const log = []; const f = async (url, init) => { log.push(`${(init && init.method) || 'GET'} ${url}`); return answers.shift(); }; return { f, log }; };
  it('a 401 mints the console session once through POST /api/control/session and retries the call once', async () => {
    const { f, log } = script([res(401), res(200), res(200, { state: 'ok' })]);
    const out = await shared.withConsoleSession(f, () => f('/api/control/launch'));
    assert.equal(out.status, 200);
    assert.deepEqual(log, ['GET /api/control/launch', 'POST /api/control/session', 'GET /api/control/launch']);
  });
  it('control: a session that already works never calls the bridge', async () => {
    const { f, log } = script([res(200)]);
    assert.equal((await shared.withConsoleSession(f, () => f('/api/control/launch'))).status, 200);
    assert.deepEqual(log, ['GET /api/control/launch']);
  });
  it('a refused bridge (no audit key, no role) comes back as the server\'s own words and the call is not retried: NOT CHECKED, not data', async () => {
    const { f, log } = script([res(401), res(503, { error: 'not_checked', reason: 'CONTROL_AUDIT_KEY is not set: console login refused' })]);
    const out = await shared.withConsoleSession(f, () => f('/api/control/launch'));
    assert.equal(typeof out, 'string');
    assert.match(out, /CONTROL_AUDIT_KEY is not set/);
    assert.equal(log.length, 2);
  });
  it('control: no legacy session either (the bridge itself answers 401) yields a refusal string and nothing else', async () => {
    const { f } = script([res(401), res(401, { error: 'unauthorized', reason: 'no valid admin session to bridge from' })]);
    const out = await shared.withConsoleSession(f, () => f('/api/control/launch'));
    assert.match(String(out), /unauthorized.*no valid admin session/);
  });
  it('a retry that is still refused is returned as is: one bridge, no loop; a 403 never triggers the bridge', async () => {
    const a = script([res(401), res(200), res(401)]);
    assert.equal((await shared.withConsoleSession(a.f, () => a.f('x'))).status, 401);
    assert.equal(a.log.length, 3);
    const b = script([res(403)]);
    assert.equal((await shared.withConsoleSession(b.f, () => b.f('x'))).status, 403);
    assert.equal(b.log.length, 1);
  });
  it('the view reads and acts through withConsoleSession', () => {
    const view = src('admin', '(console)', 'launch', 'LaunchView.tsx');
    assert.match(view, /withConsoleSession\(fetch, \(\) => fetch\("\/api\/control\/launch"/);
    assert.match(view, /withConsoleSession\(fetch, \(\) => fetch\(`\/api\/control\/actions\/\$\{name\}`/);
  });
});
