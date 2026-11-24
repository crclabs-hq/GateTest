'use strict';
/**
 * Admin Overview + build bar — never green on a read that did not happen.
 *
 * Overview (first-wave PR #3, docs/admin-audit/05-synthesis.md §6 proof 3;
 * defects from 01-measure.md, measured on cb26ff38): lib/admin-overview.ts is
 * transpiled with the website's own `typescript` and run for real against a
 * fake `sql` tag — only the database, the Tallrig ledger and the Marketplace
 * store are stood in for. The env catalogue, the model, the verdict and the
 * Next-actions builder are the real modules.
 *
 *   - DATABASE_URL unset → cannot tell with the action that decides it, never
 *     a row of zeros (was: zeros indistinguishable from a quiet month);
 *   - a missing table → cannot tell; a query error, a timeout or a malformed
 *     answer → failed, with the reason and no connection string;
 *   - a missing AI key is MISSING, under the console id AI_API_KEY (was:
 *     "present" — matched by raw name against a renamed label);
 *   - "Billed (scans)" sums completed scans only (was: every scan's list
 *     price, failed ones included, called "Revenue");
 *   - a Tallrig ledger that throws is a failed read (was: "no events").
 *
 * Build bar: age is only a problem when main has moved past the deployed
 * commit (admin-build-status.ts).
 */

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const WEB = path.join(__dirname, '..', 'website');
const APP = path.join(WEB, 'app');
const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));
const transpile = (file) =>
  ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, resolveJsonModule: true },
    fileName: file,
  }).outputText;

const saved = {};
before(() => {
  saved.ts = Module._extensions['.ts'];
  Module._extensions['.ts'] = (mod, filename) => mod._compile(transpile(filename), filename);
});
after(() => {
  if (saved.ts) Module._extensions['.ts'] = saved.ts;
  else delete Module._extensions['.ts'];
});

/** Load a TS file with `mocks` by id; any other `@/app/…` id resolves to the real file. */
function loadTs(rel, mocks) {
  const file = path.join(WEB, rel);
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  const realRequire = m.require.bind(m);
  m.require = (id) => {
    if (Object.prototype.hasOwnProperty.call(mocks, id)) return mocks[id];
    if (id.startsWith('@/app/')) {
      const base = path.join(APP, id.slice('@/app/'.length));
      for (const ext of ['.ts', '.js', '']) if (fs.existsSync(base + ext)) return realRequire(base + ext);
    }
    return realRequire(id);
  };
  m._compile(transpile(file), file);
  return m.exports;
}

const NOW = Date.UTC(2026, 9, 15, 12, 0, 0);
const iso = (secondsAgo) => new Date(NOW - secondsAgo * 1000).toISOString();

const QUEUE_ROW = {
  last_activity: iso(300),
  last_delivery: iso(600),
  waiting: 0,
  running: 0,
  oldest_waiting_s: null,
  oldest_running_s: null,
  done_window: 12,
  dead_window: 0,
};
// GT-3.15: the slot read's one statement (scan-queue-store readSlotUsage). Two held, both beating.
const SLOTS_ROW = { seeded: 2, live: 2, dead: 0, over_cap_live: 0, oldest_beat_s: 20, due: 1 };
const SCANS_ROW = { today: 2, this_week: 30, total_scans: 900, completed_scans: 850, billed: '199.00', avg_score: 81, total_customers: 30 };

/** A fake `sql` tag: `handler(text)` answers (or throws) per statement; every statement is recorded. */
function fakeSql(handler) {
  const seen = [];
  const sql = async (strings, ...values) => {
    // Raw fragments (`sql.unsafe`) are inlined into the text, as the Neon driver does.
    const text = strings.reduce((acc, str, i) => acc + str + (i < values.length ? (values[i] && values[i].unsafe !== undefined ? values[i].unsafe : '?') : ''), '');
    seen.push(text);
    return handler(text);
  };
  sql.seen = seen;
  sql.unsafe = (raw) => ({ unsafe: String(raw) }); // the Neon driver's raw-fragment helper (the stored-score predicate, GT-F.90)
  return sql;
}
const healthy = (text) => {
  if (/FROM scan_slots/.test(text)) return [SLOTS_ROW]; // before scan_queue: the slot statement also names scan_queue (its due count)
  if (/FROM scan_queue/.test(text)) return [QUEUE_ROW];
  if (/FROM scans/.test(text)) return [SCANS_ROW];
  if (/marketplace_purchases/.test(text)) return [{ last: iso(86400) }];
  return [];
};

function overview({ sql, getDbThrows = false, tallrig = () => [{ type: 'deploy.succeeded', receivedAt: iso(3600) }] } = {}) {
  return loadTs('app/lib/admin-overview.ts', {
    '@/app/lib/db': {
      getDb: () => {
        if (getDbThrows) throw new Error('DATABASE_URL is not set.');
        return sql;
      },
    },
    '@/app/lib/tallrig-push-event-store': { listRecent: tallrig },
    '@/app/lib/marketplace-purchase-store': { summarize: async () => ({ activeInstalls: 3 }) },
  });
}

const ENV_KEYS = ['ANTHROPIC_API_KEY', 'GLUECRON_EMITTER_SECRET', 'GITHUB_WEBHOOK_SECRET', 'GATETEST_APP_ID', 'GATETEST_PRIVATE_KEY'];
const envBefore = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const [k, v] of Object.entries(envBefore)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('Overview — DATABASE_URL unset is cannot tell, never zeros', () => {
  it('queue, worker, deliveries and scans cannot tell, each with the action that decides it', async () => {
    const facts = await overview({ getDbThrows: true }).getOverviewFacts(NOW);
    for (const key of ['queue', 'worker', 'deliveries', 'scans']) {
      const p = facts.panels[key];
      assert.equal(p.state, 'cannot-tell', `${key} cannot tell`);
      assert.match(p.reason, /DATABASE_URL is not set/);
      assert.deepEqual(p.action, { verb: 'Set DATABASE_URL', href: '/admin/secrets/DATABASE_URL' });
      assert.equal('value' in p, false, `${key} carries no number`);
    }
    assert.equal(facts.panels.integrations.value.marketplace.state, 'cannot-tell');
    assert.equal(facts.actions[0].gatePath, true, 'the gate path leads Next actions');
    assert.equal(facts.actions[0].href, '/admin/secrets/DATABASE_URL');
    // Worker and deliveries share the queue read: one cause, one action (not one per panel).
    assert.equal(facts.actions.filter((a) => a.gatePath && a.verb === 'Set DATABASE_URL').length, 1);
  });
});

describe('Overview — each table read lands in one of three states', () => {
  it('control: a live queue and a scans row → ok, the gate path reads', async () => {
    const facts = await overview({ sql: fakeSql(healthy) }).getOverviewFacts(NOW);
    assert.equal(facts.panels.worker.state, 'ok');
    assert.equal(facts.panels.worker.value.down, null);
    assert.equal(facts.panels.queue.value.waiting, 0);
    assert.equal(facts.panels.scans.value.billedUsd, 199);
    assert.equal(facts.panels.scans.value.completedScans, 850);
  });

  it('one aggregate statement per table — no N+1', async () => {
    const sql = fakeSql(healthy);
    await overview({ sql }).getOverviewFacts(NOW);
    assert.equal(sql.seen.filter((t) => /FROM scan_queue/.test(t) && !/FROM scan_slots/.test(t)).length, 1);
    assert.equal(sql.seen.filter((t) => /FROM scan_slots/.test(t)).length, 1, 'GT-3.15: the slot usage is one statement too');
    assert.equal(sql.seen.filter((t) => /FROM scans/.test(t)).length, 1);
  });

  it('GT-F.90: the average score skips a scan that may not wear one — the stored-score predicate sits in the AVG filter, nowhere else', async () => {
    const { storedScoreReadableSql } = require('../website/app/lib/gate-verdict');
    const sql = fakeSql(healthy);
    await overview({ sql }).getOverviewFacts(NOW);
    const scans = sql.seen.find((t) => /FROM scans/.test(t));
    assert.ok(scans.includes(`AVG(score) FILTER (WHERE status = 'completed' AND ${storedScoreReadableSql()})`), scans);
    // control: the volume counts and the billed sum are not averages of a score: untouched
    assert.ok(scans.includes("COUNT(*) FILTER (WHERE status = 'completed')::int AS completed_scans"));
    assert.ok(scans.includes("SUM(tier_price_usd) FILTER (WHERE status = 'completed')"));
    assert.equal(sql.seen.filter((t) => t !== scans && t.includes(storedScoreReadableSql())).length, 0, 'no other statement carries it');
  });

  it('a missing scan_queue table → cannot tell (was: the worker card read Healthy)', async () => {
    const sql = fakeSql((t) => {
      if (/FROM scan_queue/.test(t)) throw new Error('relation "scan_queue" does not exist');
      return healthy(t);
    });
    const facts = await overview({ sql }).getOverviewFacts(NOW);
    assert.equal(facts.panels.worker.state, 'cannot-tell');
    assert.match(facts.panels.worker.reason, /the scan_queue table does not exist/);
    assert.equal(facts.panels.scans.state, 'ok', 'one panel failing never blocks the rest');
  });

  it('a missing scans table → cannot tell, not a row of zeros', async () => {
    const sql = fakeSql((t) => {
      if (/FROM scans/.test(t)) throw new Error('relation "scans" does not exist');
      return healthy(t);
    });
    const p = (await overview({ sql }).getOverviewFacts(NOW)).panels.scans;
    assert.equal(p.state, 'cannot-tell');
    assert.equal('value' in p, false);
  });

  it('a query error → failed with the reason, and a connection string is never echoed', async () => {
    const sql = fakeSql((t) => {
      if (/FROM scan_queue/.test(t)) throw new Error('connect ECONNREFUSED postgres://gt:hunter2@10.0.1.1:5432/gt'); // gluecron:allow-secret
      return healthy(t);
    });
    const p = (await overview({ sql }).getOverviewFacts(NOW)).panels.worker;
    assert.equal(p.state, 'failed');
    assert.match(p.reason, /scan_queue query failed: connect ECONNREFUSED <url>/);
    assert.doesNotMatch(p.reason, /hunter2/);
  });

  it('no answer within 2.5 s → failed, says how long it waited', async () => {
    const sql = fakeSql((t) => (/FROM scans/.test(t) ? new Promise(() => {}) : healthy(t)));
    const p = (await overview({ sql }).getOverviewFacts(NOW)).panels.scans;
    assert.equal(p.state, 'failed');
    assert.match(p.reason, /no answer within 2\.5 s/);
  });

  it('a malformed count → failed, never coerced to zero', async () => {
    const sql = fakeSql((t) => (/FROM scan_queue/.test(t) ? [{ ...QUEUE_ROW, waiting: 'many' }] : healthy(t)));
    const p = (await overview({ sql }).getOverviewFacts(NOW)).panels.worker;
    assert.equal(p.state, 'failed');
    assert.match(p.reason, /malformed waiting/);
  });

  it('the queue read selects the age of the oldest running row (a job orphaned mid-run is visible)', async () => {
    const sql = fakeSql(healthy);
    await overview({ sql }).getOverviewFacts(NOW);
    assert.match(sql.seen.find((t) => /FROM scan_queue/.test(t) && !/FROM scan_slots/.test(t)), /MIN\(started_at\) FILTER \(WHERE status = 'running'\)/);
  });

  it('a worker that died mid-job (running row held 3 h, 40 waiting) → the worker panel says the gate is not running', async () => {
    const sql = fakeSql((t) =>
      /FROM scan_queue/.test(t)
        ? [{ ...QUEUE_ROW, last_activity: iso(3 * 3600), waiting: 40, running: 1, oldest_waiting_s: 3 * 3600 - 60, oldest_running_s: 3 * 3600 }]
        : healthy(t),
    );
    const facts = await overview({ sql }).getOverviewFacts(NOW);
    assert.match(facts.panels.worker.value.down, /held in running for 180 min/);
    assert.equal(facts.actions[0].key, 'worker:down');
  });

  it('"Billed (scans)" sums completed scans only — the SQL says so', async () => {
    const sql = fakeSql(healthy);
    await overview({ sql }).getOverviewFacts(NOW);
    const scansSql = sql.seen.find((t) => /FROM scans/.test(t));
    assert.match(scansSql, /SUM\(tier_price_usd\) FILTER \(WHERE status = 'completed'\)/);
    assert.doesNotMatch(scansSql, /SUM\(tier_price_usd\)\s*,/, 'no unfiltered sum');
  });

  it('a failed Marketplace read and a throwing ledger → the Integrations panel is failed, never part of "Gate held"', async () => {
    const sql = fakeSql((t) => {
      if (/marketplace_purchases/.test(t)) throw new Error('connection reset');
      return healthy(t);
    });
    const facts = await overview({ sql, tallrig: () => { throw new Error('EACCES'); } }).getOverviewFacts(NOW);
    const model = require(path.join(APP, 'lib', 'admin-overview-model.ts'));
    const { verdictFromPanels } = require(path.join(APP, 'lib', 'admin-verdict.ts'));
    assert.equal(model.panelState(facts.panels, 'integrations'), 'failed');
    assert.notEqual(verdictFromPanels(facts.panels).kind, 'held');
  });

  it('a Tallrig ledger that throws is a failed read (was: "no events")', async () => {
    const facts = await overview({
      sql: fakeSql(healthy),
      tallrig: () => {
        throw new Error('EACCES: ledger unreadable');
      },
    }).getOverviewFacts(NOW);
    const t = facts.panels.integrations.value.tallrig;
    assert.equal(t.state, 'failed');
    assert.match(t.reason, /Tallrig event ledger could not be read: EACCES/);
  });
});

describe('Overview — secrets by console id, names only', () => {
  it('AI key unset → AI_API_KEY missing, readiness blocked by it, a Next action to /admin/secrets/AI_API_KEY', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const facts = await overview({ sql: fakeSql(healthy) }).getOverviewFacts(NOW);
    const ai = facts.panels.secrets.value.problems.find((p) => p.id === 'AI_API_KEY');
    assert.equal(ai && ai.problem, 'missing');
    assert.equal(facts.panels.readiness.value.ready, false);
    assert.ok(facts.panels.readiness.value.blocking.some((b) => b.id === 'AI_API_KEY'));
    const action = facts.actions.find((a) => a.href === '/admin/secrets/AI_API_KEY');
    assert.ok(action, 'a Next action links the AI key');
    assert.equal(action.mark, 'blocker');
    assert.doesNotMatch(JSON.stringify(facts), /ANTHROPIC/, 'the payload never names the vendor variable');
  });

  it('control: AI key set to a real-looking value → not listed', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-' + 'x7Rq2'.repeat(18); // gluecron:allow-secret
    const facts = await overview({ sql: fakeSql(healthy) }).getOverviewFacts(NOW);
    assert.equal(facts.panels.secrets.value.problems.some((p) => p.id === 'AI_API_KEY'), false);
    assert.doesNotMatch(JSON.stringify(facts), /x7Rq2/, 'no value ever leaves the server');
  });

  it('placeholder text is a problem of its own, not "set"', async () => {
    process.env.ANTHROPIC_API_KEY = 'your-api-key-here';
    const facts = await overview({ sql: fakeSql(healthy) }).getOverviewFacts(NOW);
    assert.equal(facts.panels.secrets.value.problems.find((p) => p.id === 'AI_API_KEY').problem, 'placeholder');
  });

  it('no git-host ingress configured → the deliveries panel says the gate cannot receive', async () => {
    for (const k of ['GLUECRON_EMITTER_SECRET', 'GITHUB_WEBHOOK_SECRET', 'GATETEST_APP_ID', 'GATETEST_PRIVATE_KEY']) delete process.env[k];
    const facts = await overview({ sql: fakeSql(healthy) }).getOverviewFacts(NOW);
    assert.match(facts.panels.deliveries.value.down, /no git-host ingress is configured/);
  });
});

describe('GET /api/admin/overview — admin only, one payload, a request id', () => {
  function route(refuse, panels) {
    let called = 0;
    const mod = loadTs('app/api/admin/overview/route.ts', {
      'next/server': { NextResponse: { json: (body, init) => ({ body, init }) } },
      '@/app/lib/admin-guard': { requireAdminRouteAsync: () => (refuse ? { status: 401 } : null) },
      '@/app/lib/admin-overview': {
        getOverviewFacts: async () => {
          called += 1;
          return { panels: panels ?? { readiness: {}, queue: {}, worker: { state: 'failed', reason: 'x' }, deliveries: {}, scans: {}, integrations: {}, secrets: {} } };
        },
      },
    });
    return { mod, calls: () => called };
  }

  it('a caller who is not the admin gets the guard answer and no facts are read', async () => {
    const r = route(true);
    const res = await r.mod.GET({ headers: new Map() });
    assert.equal(res.status, 401);
    assert.equal(r.calls(), 0);
  });

  it('the admin gets the payload, no-store, with a server-issued x-request-id', async () => {
    const r = route(false);
    const realError = console.error;
    const logged = [];
    console.error = (line) => logged.push(line);
    try {
      const res = await r.mod.GET({ headers: new Map() });
      assert.equal(res.init.headers['Cache-Control'], 'no-store');
      assert.match(res.init.headers['x-request-id'], /^ov_[0-9a-f-]{36}$/);
      assert.ok(logged.some((l) => l.includes(res.init.headers['x-request-id']) && /worker read failed/.test(l)), 'a failed panel is logged under the id');
    } finally {
      console.error = realError;
    }
  });
});

describe('GET /api/admin/overview — nested failed reads are logged under the request id', () => {
  it('a failed Marketplace read inside an ok Integrations panel is logged (was: only top-level panels)', async () => {
    const panels = {
      readiness: { state: 'ok', value: {} }, queue: { state: 'ok', value: {} }, worker: { state: 'ok', value: {} },
      deliveries: { state: 'ok', value: {} }, scans: { state: 'ok', value: {} }, secrets: { state: 'ok', value: {} },
      integrations: { state: 'ok', value: { marketplace: { state: 'failed', reason: 'marketplace_purchases query failed: boom' }, tallrig: { state: 'ok', value: {} } } },
    };
    const mod = loadTs('app/api/admin/overview/route.ts', {
      'next/server': { NextResponse: { json: (body, init) => ({ body, init }) } },
      '@/app/lib/admin-guard': { requireAdminRouteAsync: () => null },
      '@/app/lib/admin-overview': { getOverviewFacts: async () => ({ panels }) },
    });
    const realError = console.error;
    const logged = [];
    console.error = (line) => logged.push(line);
    try {
      const res = await mod.GET({ headers: new Map() });
      const id = res.init.headers['x-request-id'];
      assert.ok(
        logged.some((l) => l.includes(id) && /integrations\.marketplace read failed: marketplace_purchases query failed: boom/.test(l)),
        `nested failure logged under the id; got ${JSON.stringify(logged)}`,
      );
    } finally {
      console.error = realError;
    }
  });
});

describe('Build bar — age is only a problem when main has moved on', () => {
  const DAY = 24 * 60 * 60 * 1000;

  async function statusFor(compareStatus, behindBy) {
    const realFetch = global.fetch;
    const deployed = 'a'.repeat(40);
    const shas = compareStatus === 'identical' ? [deployed] : [...Array.from({ length: behindBy }, () => 'c'.repeat(40)), deployed];
    global.fetch = async () => ({ ok: true, status: 200, json: async () => shas.map((sha) => ({ sha })) });
    try {
      const { getBuildStatus } = loadTs('app/lib/admin-build-status.ts', {
        // The build stamp is one definition (app/lib/engine-build.js,
        // onboarding PR 13); this fixture is a 3-day-old build.
        '@/app/lib/engine-build': {
          buildStamp: () => ({ version: '1.0.0', commit: 'a'.repeat(40), builtAt: new Date(Date.now() - 3 * DAY).toISOString() }),
        },
        '@/app/lib/git-host-config': { merjaxEnv: () => 'tok', gitHostBaseUrl: () => 'https://merjax.test' },
      });
      return await getBuildStatus();
    } finally {
      global.fetch = realFetch;
    }
  }

  it('a 3-day-old build identical to main is not stale', async () => {
    const s = await statusFor('identical', 0);
    assert.equal(s.buildStale, false);
  });

  it('a 3-day-old build behind main is stale', async () => {
    const s = await statusFor('behind', 4);
    assert.equal(s.buildStale, true);
  });
});
