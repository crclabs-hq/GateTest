// =============================================================================
// MEDIC SURGEON RUNG — KI #119 phase 2 rung (a) part 1
// =============================================================================
// The errors:production case + the surgeon action, run through the REAL
// sweep (website/app/lib/medic/run.js) with injected deps: the in-memory
// heal_log / usage_events fakes from tests/helpers/medic-deps.js, a counted
// model `fetch`, and a recording git-host client. Control pairs:
//   control off          → skipped 'surgeon off', no model call, a human paged
//   budget unset         → skipped 'medic AI budget not configured', no call
//   Meter 3 exhausted    → skipped with the guard's reason, no call
//   under both budgets   → ONE call per row, spend under medic:surgeon,
//                          draft PR (draft: true), row `proposed`, no merge
//   patch does not apply → row `failed` with the reason; the page carries
//                          the diagnosis
//   3 rows, cap 2        → 2 diagnosed, the third stays observed, no page
//   cap reached mid-sweep→ the remaining row skipped 'medic daily cap'
//   autopilot off        → surgeon recorded skipped 'autopilot off'
// plus the source-level invariants: no merge / deploy reference anywhere
// under lib/medic or lib/heal, `draft: true` on the surgeon's PR, the model
// is CHEAP_MODEL, no USD literal in budget.js.
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { runMedicSweep } = require('../website/app/lib/medic/run');
const { MEDIC_CASES } = require('../website/app/lib/medic/cases');
const { actionsForCase, REPAIR_ACTIONS } = require('../website/app/lib/medic/repair-registry');
const budget = require('../website/app/lib/medic/budget');
const { SERVER_ACCOUNT_KEY } = require('../website/app/lib/server-spend-guard');
const { CHEAP_MODEL } = require('../website/app/lib/engine-models');
const { usdFor } = require('../src/core/budget-tracker');
const { makeMockSql } = require('./medic-store.test');
const { withQueue, healthyDeps } = require('./helpers/medic-deps');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const FILE_PATH = 'website/app/api/example/route.ts';
const FILE = 'line1\nline2\nconst x = user.id;\nline4\nline5\n';
const GOOD_PATCH = [
  `--- a/${FILE_PATH}`,
  `+++ b/${FILE_PATH}`,
  '@@ -2,3 +2,3 @@',
  ' line2',
  '-const x = user.id;',
  '+const x = user?.id;',
  ' line4',
].join('\n');
const BAD_PATCH = GOOD_PATCH.replace('-const x = user.id;', '-const x = account.id;');
const DIAGNOSIS = 'user is undefined when the session has expired, so reading .id throws.';

function reply(patch) {
  return `DIAGNOSIS: ${DIAGNOSIS}\nPATCH:\n\`\`\`diff\n${patch}\n\`\`\`\nCONFIDENCE: HIGH`;
}

function observedRow(n, overrides = {}) {
  return {
    sentry_id: `sentry-${n}`,
    repo_name: 'gatetest',
    error_type: 'TypeError',
    file_path: FILE_PATH,
    observed_at: new Date(`2026-10-09T1${n}:00:00Z`),
    target: { message: "Cannot read properties of undefined (reading 'id')", lineno: 3, functionName: 'GET', frames: [], issueUrl: `https://sentry.example/issues/${n}` },
    ...overrides,
  };
}

/** A counted model fetch answering `text`. */
function modelFetch(text, { inputTokens = 1000, outputTokens = 500 } = {}) {
  const spy = async () => {
    spy.calls += 1;
    return {
      ok: true,
      status: 200,
      json: async () => ({ content: [{ type: 'text', text }], usage: { input_tokens: inputTokens, output_tokens: outputTokens } }),
    };
  };
  spy.calls = 0;
  return spy;
}

/** A recording git-host client with everything the surgeon may call — and a merge it must never touch. */
function fakeGluecron() {
  const calls = [];
  const record = (name, ...args) => { calls.push({ name, args }); };
  return {
    calls,
    webBase: 'https://gluecron.com',
    resolveRepoAuth: async (...a) => { record('resolveRepoAuth', ...a); return { token: 'glc_fixture_not_a_token', source: 'gluecron' }; }, // gluecron:allow-secret
    resolveBaseBranchSha: async (...a) => { record('resolveBaseBranchSha', ...a); return { sha: 'base-sha-1', defaultBranch: 'main', source: 'gluecron' }; },
    fetchBlob: async (...a) => { record('fetchBlob', ...a); return FILE; },
    fetchFileSha: async (...a) => { record('fetchFileSha', ...a); return 'blob-sha-1'; },
    createBranch: async (...a) => { record('createBranch', ...a); return { status: 201, data: {} }; },
    upsertFile: async (...a) => { record('upsertFile', ...a); return { status: 200, data: {} }; },
    openPullRequest: async (...a) => {
      record('openPullRequest', ...a);
      return { status: 201, data: { number: 77, html_url: 'https://gluecron.com/ccantynz/gatetest/pulls/77' } };
    },
    mergePullRequest: async (...a) => { record('mergePullRequest', ...a); throw new Error('the medic must never merge'); },
  };
}

const ENV_KEYS = ['GATETEST_DAILY_API_BUDGET_USD', 'DATABASE_URL'];
let savedEnv;
beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }  process.env.GATETEST_DAILY_API_BUDGET_USD = '10'; // D-C: blank is not checked
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

function surgeonEnv(extra = {}) {
  return {
    MAIL_PROVIDER: 'resend',
    RESEND_API_KEY: 're_test_fixture_not_a_key', // gluecron:allow-secret
    ANTHROPIC_API_KEY: 'sk-ant-fixture-not-a-key', // gluecron:allow-secret
    GATETEST_MEDIC_DAILY_AI_BUDGET_USD: '1',
    ...extra,
  };
}

function arm(sql) {
  sql.state.controls.set('surgeon', 'on');
  return sql;
}

function surgeonActions(sql) {
  return sql.state.actions.filter((a) => a.case_id === 'errors:production').map((a) => ({ ...a, detail: JSON.parse(a.detail_json) }));
}

async function sweep(sql, { fetch, gluecron, env, deliver } = {}) {
  const delivered = [];
  const deps = healthyDeps(sql, {
    env: env || surgeonEnv(),
    fetch,
    gluecron,
    deliver: deliver || (async (msg) => { delivered.push(msg); return { ok: true, id: 'receipt-s', provider: 'resend' }; }),
  });
  const summary = await runMedicSweep(deps);
  return { summary, delivered };
}

describe('errors:production — the case', () => {
  const probe = MEDIC_CASES.find((c) => c.id === 'errors:production').probe;

  it('is registered with the surgeon first and escalation second', () => {
    assert.deepEqual(actionsForCase('errors:production'), ['surgeon', 'escalate']);
    assert.equal(REPAIR_ACTIONS.surgeon.id, 'surgeon');
  });

  it('observed rows → fail with count, oldest and the capped sample', async () => {
    const sql = withQueue(makeMockSql(), { healLog: [observedRow(1), observedRow(2)] });
    const v = await probe(healthyDeps(sql));
    assert.equal(v.status, 'fail');
    assert.match(v.reason, /2 observed production error/);
    assert.equal(v.evidence.observed, 2);
    assert.equal(v.evidence.oldestObservedAt, '2026-10-09T11:00:00.000Z');
    assert.deepEqual(v.evidence.rows.map((r) => r.sentryId), ['sentry-1', 'sentry-2']);
    assert.equal(v.evidence.rows[0].file, FILE_PATH);
  });

  it('no observed rows → pass; a proposed or failed row is not observed', async () => {
    const sql = withQueue(makeMockSql(), { healLog: [observedRow(1, { status: 'proposed' }), observedRow(2, { status: 'failed' })] });
    const v = await probe(healthyDeps(sql));
    assert.equal(v.status, 'pass');
  });

  it('an unreadable heal_log → not_checked, never pass', async () => {
    async function dead() { throw new Error('relation heal_log is gone'); }
    const v = await probe(healthyDeps(dead));
    assert.equal(v.status, 'not_checked');
    assert.match(v.reason, /could not read heal_log/);
  });
});

describe('surgeon — the gates (each refusal is the recorded skipped reason, and spends nothing)', () => {
  it('control off (the default) → skipped "surgeon off"; escalate still pages a human', async () => {
    const sql = withQueue(makeMockSql(), { healLog: [observedRow(1)] });
    const fetch = modelFetch(reply(GOOD_PATCH));
    const { delivered } = await sweep(sql, { fetch, gluecron: fakeGluecron() });
    const acts = surgeonActions(sql);
    assert.deepEqual(acts.map((a) => [a.action_id, a.status]), [['surgeon', 'skipped'], ['escalate', 'done']]);
    assert.equal(acts[0].detail.reason, budget.REASON_SURGEON_OFF);
    assert.equal(fetch.calls, 0);
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].subject, /errors:production/);
    assert.equal(sql.state.healLog[0].status, 'observed');
  });

  it('control on, medic budget unset → skipped "medic AI budget not configured", no call', async () => {
    const sql = arm(withQueue(makeMockSql(), { healLog: [observedRow(1)] }));
    const fetch = modelFetch(reply(GOOD_PATCH));
    await sweep(sql, { fetch, gluecron: fakeGluecron(), env: surgeonEnv({ GATETEST_MEDIC_DAILY_AI_BUDGET_USD: '' }) });
    const [surgeon] = surgeonActions(sql);
    assert.equal(surgeon.status, 'skipped');
    assert.equal(surgeon.detail.reason, budget.REASON_BUDGET_NOT_CONFIGURED);
    assert.equal(fetch.calls, 0);
  });

  it('a medic budget that is not a positive number → skipped misconfigured, no call', async () => {
    const sql = arm(withQueue(makeMockSql(), { healLog: [observedRow(1)] }));
    const fetch = modelFetch(reply(GOOD_PATCH));
    await sweep(sql, { fetch, gluecron: fakeGluecron(), env: surgeonEnv({ GATETEST_MEDIC_DAILY_AI_BUDGET_USD: 'ten' }) });
    const [surgeon] = surgeonActions(sql);
    assert.equal(surgeon.status, 'skipped');
    assert.match(surgeon.detail.reason, /misconfigured/);
    assert.equal(fetch.calls, 0);
  });

  it('Meter 3 platform ceiling exhausted → skipped with the guard\'s reason, no call', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '0.5';
    const sql = arm(withQueue(makeMockSql(), { healLog: [observedRow(1)] }));
    sql.state.usage.push({
      id: 1, occurred_at: new Date('2026-10-09T10:00:00Z'), account_key: SERVER_ACCOUNT_KEY, surface: 'api',
      suite: '/api/chat', ai_calls: 1, tokens_in: 0, tokens_out: 0, usd_estimated: 0.5, key_owner: 'gatetest',
    });
    const fetch = modelFetch(reply(GOOD_PATCH));
    await sweep(sql, { fetch, gluecron: fakeGluecron() });
    const [surgeon] = surgeonActions(sql);
    assert.equal(surgeon.status, 'skipped');
    assert.match(surgeon.detail.reason, /daily-budget-reached/);
    assert.equal(surgeon.detail.guard, 'daily-budget-reached');
    assert.equal(fetch.calls, 0);
  });

  it('autopilot off → the surgeon is recorded skipped "autopilot off" like every action, and the board still updates', async () => {
    const sql = arm(withQueue(makeMockSql(), { healLog: [observedRow(1)] }));
    sql.state.controls.set('autopilot', 'off');
    const fetch = modelFetch(reply(GOOD_PATCH));
    await sweep(sql, { fetch, gluecron: fakeGluecron() });
    const acts = surgeonActions(sql);
    assert.deepEqual(acts.map((a) => [a.action_id, a.status, a.detail.reason]), [
      ['surgeon', 'skipped', 'autopilot off'],
      ['escalate', 'skipped', 'autopilot off'],
    ]);
    assert.equal(fetch.calls, 0);
    assert.equal(sql.state.board.get('errors:production').status, 'fail');
  });
});

describe('surgeon — under both budgets', () => {
  it('diagnoses once per row, books the spend under medic:surgeon, proposes a DRAFT PR and never merges', async () => {
    const sql = arm(withQueue(makeMockSql(), { healLog: [observedRow(1)] }));
    const fetch = modelFetch(reply(GOOD_PATCH));
    const gluecron = fakeGluecron();
    const { summary, delivered } = await sweep(sql, { fetch, gluecron });
    assert.equal(summary.ran, true);
    assert.equal(fetch.calls, 1, 'exactly one diagnosis');

    const spend = sql.state.usage;
    assert.equal(spend.length, 1);
    assert.equal(spend[0].suite, budget.SURGEON_ROUTE);
    assert.equal(spend[0].account_key, SERVER_ACCOUNT_KEY);
    assert.equal(spend[0].usd_estimated, Number(usdFor(CHEAP_MODEL, 1000, 500).toFixed(6)));

    const row = sql.state.healLog[0];
    assert.equal(row.status, 'proposed');
    assert.equal(row.proposal_url, 'https://gluecron.com/ccantynz/gatetest/pulls/77');
    assert.equal(row.diagnosis, DIAGNOSIS);
    assert.equal(row.confidence, 'HIGH');
    assert.equal(row.medic_run_id, summary.runId);

    const names = gluecron.calls.map((c) => c.name);
    assert.deepEqual(names, ['resolveRepoAuth', 'resolveBaseBranchSha', 'fetchBlob', 'createBranch', 'fetchFileSha', 'upsertFile', 'openPullRequest']);
    assert.ok(!names.some((n) => /merge/i.test(n)), 'no merge call');
    const branch = gluecron.calls.find((c) => c.name === 'createBranch').args[2];
    assert.match(branch, /^medic\/surgeon\/1-typeerror-route-ts$/);
    const upsert = gluecron.calls.find((c) => c.name === 'upsertFile');
    assert.equal(upsert.args[2], FILE_PATH);
    assert.equal(upsert.args[3], FILE.replace('user.id', 'user?.id'), 'the strictly applied patch is what is committed');
    const pr = gluecron.calls.find((c) => c.name === 'openPullRequest');
    assert.equal(pr.args[2], `medic(surgeon): TypeError in ${FILE_PATH}`);
    assert.deepEqual(pr.args[7], { draft: true });
    assert.match(pr.args[3], /sentry-1/);
    assert.match(pr.args[3], new RegExp(DIAGNOSIS.slice(0, 20)));
    assert.match(pr.args[3], /Confidence: HIGH/);
    assert.match(pr.args[3], /the medic never merges/);
    assert.match(pr.args[3], new RegExp(`Medic run: ${summary.runId}`));
    assert.equal(pr.args[5], 'main');

    const acts = surgeonActions(sql);
    assert.deepEqual(acts.map((a) => [a.action_id, a.status]), [['surgeon', 'done']]);
    assert.equal(acts[0].detail.ledgerWriteFailed, false, 'control for D1: a booked call is not a ledger failure');
    assert.equal(acts[0].detail.rows[0].ledgerRecorded, true);
    assert.equal(delivered.length, 0, 'nothing to page: the red was cleared');
    assert.equal(sql.state.board.get('errors:production').status, 'pass');
  });

  it('D1: a usage_events INSERT the ledger refuses stops the rung — ONE model call, the rest skipped "medic ledger unavailable", action failed, a human paged', async () => {
    const inner = arm(withQueue(makeMockSql(), { healLog: [observedRow(1), observedRow(2), observedRow(3)] }));
    async function refusingInserts(strings, ...values) {
      if (strings.join(' ').replace(/\s+/g, ' ').toLowerCase().startsWith('insert into usage_events')) {
        throw new Error('usage_events insert refused');
      }
      return inner(strings, ...values);
    }
    refusingInserts.state = inner.state;
    const fetch = modelFetch(reply(GOOD_PATCH));
    const gluecron = fakeGluecron();
    const warn = console.warn;
    console.warn = () => {};
    let out;
    try {
      out = await sweep(refusingInserts, { fetch, gluecron, env: surgeonEnv({ GATETEST_MEDIC_SURGEON_MAX_PER_SWEEP: '3' }) });
    } finally {
      console.warn = warn;
    }
    assert.equal(fetch.calls, 1, 'the spend that could not be booked is the last spend of the sweep');
    assert.equal(inner.state.usage.length, 0, 'nothing booked (the INSERT is refused)');
    // The row whose tokens are already spent is finished honestly.
    assert.deepEqual(inner.state.healLog.map((r) => r.status), ['proposed', 'observed', 'observed']);
    const [surgeon, escalate] = surgeonActions(refusingInserts);
    assert.equal(surgeon.status, 'failed');
    assert.equal(surgeon.detail.ledgerWriteFailed, true);
    assert.deepEqual(surgeon.detail.rows.map((r) => [r.status, r.reason || null, r.ledgerRecorded ?? null]), [
      ['proposed', null, false],
      ['skipped', budget.REASON_LEDGER_UNAVAILABLE, null],
      ['skipped', budget.REASON_LEDGER_UNAVAILABLE, null],
    ]);
    assert.match(surgeon.detail.reason, /spend could not be booked/);
    assert.equal(escalate.status, 'done');
    assert.equal(out.delivered.length, 1);
    assert.match(out.delivered[0].text, /ledgerWriteFailed":true/);
  });

  it('A10: a model 200 without a `usage` block is still booked as one call with zero tokens', async () => {
    const sql = arm(withQueue(makeMockSql(), { healLog: [observedRow(1)] }));
    const spy = async () => {
      spy.calls += 1;
      return { ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: reply(GOOD_PATCH) }] }) };
    };
    spy.calls = 0;
    await sweep(sql, { fetch: spy, gluecron: fakeGluecron() });
    assert.equal(spy.calls, 1);
    assert.equal(sql.state.usage.length, 1, 'the call is booked');
    assert.equal(sql.state.usage[0].suite, budget.SURGEON_ROUTE);
    assert.equal(sql.state.usage[0].ai_calls, 1);
    assert.equal(sql.state.usage[0].tokens_in, 0);
    assert.equal(sql.state.usage[0].tokens_out, 0);
    assert.equal(sql.state.healLog[0].status, 'proposed');
  });

  it('H1: an unsafe file path is refused up front as "file path not safe" — nothing is read from the host', async () => {
    const unsafe = ['../../etc/passwd', '/etc/passwd', 'C:\\box\\app\\x.ts', 'lib/outside.js'];
    const sql = arm(withQueue(makeMockSql(), { healLog: unsafe.map((p, i) => observedRow(i + 1, { file_path: p })) }));
    const fetch = modelFetch(reply(GOOD_PATCH));
    const gluecron = fakeGluecron();
    await sweep(sql, { fetch, gluecron, env: surgeonEnv({ GATETEST_MEDIC_SURGEON_MAX_PER_SWEEP: '4' }) });
    for (const row of sql.state.healLog) {
      assert.equal(row.status, 'failed', row.file_path);
      assert.match(row.failure_reason, /^file path not safe: /, row.file_path);
    }
    assert.ok(!gluecron.calls.some((c) => c.name === 'fetchBlob'), 'no host read for an unsafe path');
    assert.equal(fetch.calls, 4, 'the diagnosis still runs (without source) so the page carries it');
  });

  it('H1: repoPathFor maps the safe shapes and refuses the rest', () => {
    const { repoPathFor } = require('../website/app/lib/medic/surgeon');
    assert.equal(repoPathFor, require('../website/app/lib/heal/repo-path').repoPathFor, 'one definition, shared with the webhook');
    assert.deepEqual(repoPathFor('app/api/x/route.ts'), { ok: true, path: 'website/app/api/x/route.ts' });
    assert.deepEqual(repoPathFor('./website/app/lib/y.js'), { ok: true, path: 'website/app/lib/y.js' });
    assert.deepEqual(repoPathFor('src/core/z.js'), { ok: true, path: 'src/core/z.js' });
    assert.equal(repoPathFor('').ok, false);
    assert.match(repoPathFor('website/app/../../.env').reason, /parent segment/);
    assert.match(repoPathFor('file:///website/app/x.ts').reason, /scheme prefix/);
    assert.match(repoPathFor('lib/pr-comment.js').reason, /outside website\/ or src\//);
    assert.match(repoPathFor('website/app/x\0.ts').reason, /control character/);
  });

  it("H1 follow-up: Next.js server-frame shapes map to the repo path BEFORE the safety checks", () => {
    const { repoPathFor } = require('../website/app/lib/heal/repo-path');
    // webpack-internal:///(<layer>)/./app/x → website/app/x, for every layer Next emits
    for (const layer of ['rsc', 'ssr', 'app-pages-browser', 'action-browser', 'middleware']) {
      assert.deepEqual(repoPathFor(`webpack-internal:///(${layer})/./app/api/x/route.ts`), { ok: true, path: 'website/app/api/x/route.ts' }, layer);
    }
    // box-absolute → suffix after the LAST /website/
    assert.deepEqual(repoPathFor('/srv/gatetest/website/app/api/x/route.ts'), { ok: true, path: 'website/app/api/x/route.ts' });
    assert.deepEqual(repoPathFor('/srv/website/old/website/app/lib/y.js'), { ok: true, path: 'website/app/lib/y.js' }, 'twice: the last wins');
    assert.deepEqual(repoPathFor('C:/box/website/app/lib/y.js'), { ok: true, path: 'website/app/lib/y.js' });
    // still refused after mapping
    assert.match(repoPathFor('../../x').reason, /parent segment/);
    assert.match(repoPathFor('/etc/passwd').reason, /absolute path outside/);
    assert.match(repoPathFor('C:\\x').reason, /absolute path outside/);
    assert.match(repoPathFor('/srv/website/app/../../.env').reason, /parent segment/);
    assert.match(repoPathFor('webpack-internal:///(rsc)/./app/../../.env').reason, /parent segment/);
    assert.match(repoPathFor('webpack-internal:///(rsc)/../app/x.ts').reason, /scheme prefix/, 'only the ./ form is a layer prefix');
    assert.match(repoPathFor('/srv/website/app/x\0.ts').reason, /control character/);
    // a refusal never echoes the raw path (it is stored in heal_log)
    assert.doesNotMatch(repoPathFor('/etc/passwd').reason, /etc/);
  });

  it('D2 (88bfe753): every control character is refused, not only NUL', () => {
    const { repoPathFor } = require('../website/app/lib/heal/repo-path');
    for (const bad of ['website/app/x\n.ts', 'website/app/x\r.ts', 'website/app/x\t.ts', 'website/app/x\x7f.ts', 'website/app/x\x1b.ts']) {
      assert.match(repoPathFor(bad).reason, /control character/, JSON.stringify(bad));
    }
    assert.equal(repoPathFor('website/app/x y.ts').ok, true, 'a space is not a control character');
  });

  it('N1 (88bfe753): the denylist refuses the trees and files the surgeon must never propose edits to', () => {
    const { repoPathFor, DENYLIST } = require('../website/app/lib/heal/repo-path');
    const refused = [
      ['website/node_modules/left-pad/index.js', /dependency/],
      ['website/.next/server/app/x.js', /build output/],
      ['website/.git/config', /git metadata/],
      ['/srv/gatetest/website/.git/HEAD', /git metadata/],
      ['website/.gluecron/workflows/ci.yml', /workflow/],
      ['website/.env', /environment file/],
      ['website/app/.env.local', /environment file/],
      ['src/.env.production', /environment file/],
      ['website/package.json', /package manifest/],
      ['website/app/package-lock.json', /package manifest/],
      ['src/core/gluecron-bridge.js', /opens the surgeon/],
      ['website/app/lib/gluecron-client.ts', /opens the surgeon/],
      ['webpack-internal:///(rsc)/./app/lib/gluecron-client.ts', /opens the surgeon/],
    ];
    for (const [p, why] of refused) {
      const out = repoPathFor(p);
      assert.equal(out.ok, false, p);
      assert.match(out.reason, /^file path not allowed: /, p);
      assert.match(out.reason, why, p);
    }
    assert.deepEqual(repoPathFor('website/app/api/x/route.ts'), { ok: true, path: 'website/app/api/x/route.ts' });
    assert.deepEqual(repoPathFor('src/core/x.js'), { ok: true, path: 'src/core/x.js' });
    assert.deepEqual(repoPathFor('website/app/lib/env-catalogue.js'), { ok: true, path: 'website/app/lib/env-catalogue.js' }, 'env in a name is not an env file');
    assert.ok(Array.isArray(DENYLIST) && DENYLIST.every((d) => typeof d.reason === 'string' && d.reason), 'one list, a reason per entry');
  });

  it('N3 (88bfe753): a ledger INSERT failure AND a store throw on the same row carry both flags', async () => {
    const inner = arm(withQueue(makeMockSql(), { healLog: [observedRow(1), observedRow(2)] }));
    async function doubleFault(strings, ...values) {
      const text = strings.join(' ').replace(/\s+/g, ' ').toLowerCase();
      if (text.startsWith('insert into usage_events')) throw new Error('usage_events insert refused');
      if (text.includes("set status = 'proposed'")) throw new Error('heal_log is read-only right now');
      return inner(strings, ...values);
    }
    doubleFault.state = inner.state;
    const fetch = modelFetch(reply(GOOD_PATCH));
    const warn = console.warn;
    console.warn = () => {};
    try {
      await sweep(doubleFault, { fetch, gluecron: fakeGluecron() });
    } finally {
      console.warn = warn;
    }
    assert.equal(fetch.calls, 1);
    const [surgeon] = surgeonActions(doubleFault);
    assert.equal(surgeon.status, 'failed');
    assert.equal(surgeon.detail.storeWriteFailed, true);
    assert.equal(surgeon.detail.ledgerWriteFailed, true, 'the booking fact is not dropped by the store throw');
    assert.equal(surgeon.detail.rows[0].ledgerRecorded, false);
    assert.match(surgeon.detail.rows[0].reason, /heal store write failed/);
    assert.match(surgeon.detail.reason, /spend could not be booked/);
    assert.match(surgeon.detail.reason, /heal_log write failed/);
  });

  it('H1 follow-up: a webpack-internal frame flows through the sweep to a real fetch of the mapped path', async () => {
    const sql = arm(withQueue(makeMockSql(), { healLog: [observedRow(1, { file_path: 'webpack-internal:///(rsc)/./app/api/example/route.ts' })] }));
    const fetch = modelFetch(reply(GOOD_PATCH));
    const gluecron = fakeGluecron();
    await sweep(sql, { fetch, gluecron });
    const blob = gluecron.calls.find((c) => c.name === 'fetchBlob');
    assert.equal(blob.args[2], FILE_PATH);
    assert.equal(sql.state.healLog[0].status, 'proposed');
  });

  it('note 4: a heal store write that throws records the row failed, stops the rung for the rest, and pages', async () => {
    const inner = arm(withQueue(makeMockSql(), { healLog: [observedRow(1), observedRow(2), observedRow(3)] }));
    let thrown = 0;
    async function flakyStore(strings, ...values) {
      const text = strings.join(' ').replace(/\s+/g, ' ').toLowerCase();
      if (text.includes("set status = 'proposed'") && thrown === 0) {
        thrown += 1;
        throw new Error('heal_log is read-only right now');
      }
      return inner(strings, ...values);
    }
    flakyStore.state = inner.state;
    const fetch = modelFetch(reply(GOOD_PATCH));
    const { delivered } = await sweep(flakyStore, { fetch, gluecron: fakeGluecron(), env: surgeonEnv({ GATETEST_MEDIC_SURGEON_MAX_PER_SWEEP: '3' }) });
    assert.equal(fetch.calls, 1, 'the rung stops after the row whose write failed');
    assert.deepEqual(inner.state.healLog.map((r) => r.status), ['failed', 'observed', 'observed']);
    assert.match(inner.state.healLog[0].failure_reason, /^heal store write failed: heal_log is read-only/);
    const [surgeon, escalate] = surgeonActions(flakyStore);
    assert.equal(surgeon.status, 'failed');
    assert.equal(surgeon.detail.storeWriteFailed, true);
    assert.deepEqual(surgeon.detail.rows.map((r) => [r.status, r.reason || null]), [
      ['failed', 'heal store write failed: heal_log is read-only right now'],
      ['skipped', 'heal store unavailable'],
      ['skipped', 'heal store unavailable'],
    ]);
    assert.equal(escalate.status, 'done');
    assert.equal(delivered.length, 1);
  });

  it('note 4: when the best-effort failure write also throws, the row result says so and the rung still stops', async () => {
    const inner = arm(withQueue(makeMockSql(), { healLog: [observedRow(1), observedRow(2)] }));
    async function deadStore(strings, ...values) {
      const text = strings.join(' ').replace(/\s+/g, ' ').toLowerCase();
      if (text.includes("set status = 'proposed'") || text.includes("set status = 'failed'")) throw new Error('heal_log gone');
      return inner(strings, ...values);
    }
    deadStore.state = inner.state;
    const fetch = modelFetch(reply(GOOD_PATCH));
    await sweep(deadStore, { fetch, gluecron: fakeGluecron() });
    assert.equal(fetch.calls, 1);
    assert.deepEqual(inner.state.healLog.map((r) => r.status), ['diagnosed', 'observed'], 'the row stays where the store left it');
    const [surgeon] = surgeonActions(deadStore);
    assert.equal(surgeon.status, 'failed');
    assert.equal(surgeon.detail.storeWriteFailed, true);
    assert.equal(surgeon.detail.rows[0].status, 'failed');
    assert.match(surgeon.detail.rows[0].reason, /heal store write failed: heal_log gone \(and the failure could not be recorded: heal_log gone\)/);
    assert.equal(surgeon.detail.rows[1].reason, 'heal store unavailable');
  });

  it('a patch that does not apply → row failed with the reason, action failed, the page carries the diagnosis', async () => {
    const sql = arm(withQueue(makeMockSql(), { healLog: [observedRow(1)] }));
    const fetch = modelFetch(reply(BAD_PATCH));
    const gluecron = fakeGluecron();
    const { delivered } = await sweep(sql, { fetch, gluecron });
    assert.equal(fetch.calls, 1);
    const row = sql.state.healLog[0];
    assert.equal(row.status, 'failed');
    assert.match(row.failure_reason, /patch did not apply: hunk 1: context does not match/);
    assert.equal(row.diagnosis, DIAGNOSIS, 'the diagnosis stays on the row');
    assert.equal(sql.state.usage.length, 1, 'the spend is still booked');
    const names = gluecron.calls.map((c) => c.name);
    assert.ok(!names.includes('createBranch') && !names.includes('openPullRequest'), 'nothing written to the host');
    const acts = surgeonActions(sql);
    assert.deepEqual(acts.map((a) => [a.action_id, a.status]), [['surgeon', 'failed'], ['escalate', 'done']]);
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /patch did not apply/);
    assert.ok(delivered[0].text.includes(DIAGNOSIS), 'the email carries the diagnosis text');
  });

  it('no git host client → diagnosed, then failed with that reason, and a human is paged', async () => {
    const sql = arm(withQueue(makeMockSql(), { healLog: [observedRow(1)] }));
    const fetch = modelFetch(reply(GOOD_PATCH));
    const { delivered } = await sweep(sql, { fetch, gluecron: undefined });
    assert.equal(fetch.calls, 1);
    assert.equal(sql.state.healLog[0].status, 'failed');
    assert.match(sql.state.healLog[0].failure_reason, /no git host client/);
    assert.equal(delivered.length, 1);
  });

  it('3 observed rows with a per-sweep cap of 2 → exactly 2 diagnosed, the third stays observed, no page', async () => {
    const sql = arm(withQueue(makeMockSql(), { healLog: [observedRow(1), observedRow(2), observedRow(3)] }));
    const fetch = modelFetch(reply(GOOD_PATCH));
    const gluecron = fakeGluecron();
    const { delivered } = await sweep(sql, { fetch, gluecron, env: surgeonEnv({ GATETEST_MEDIC_SURGEON_MAX_PER_SWEEP: '2' }) });
    assert.equal(fetch.calls, 2);
    assert.deepEqual(sql.state.healLog.map((r) => r.status), ['proposed', 'proposed', 'observed']);
    const acts = surgeonActions(sql);
    assert.deepEqual(acts.map((a) => [a.action_id, a.status]), [['surgeon', 'done']], 'settled: the backlog is the rung\'s own next sweep');
    assert.equal(acts[0].detail.maxPerSweep, 2);
    assert.equal(delivered.length, 0);
    const board = sql.state.board.get('errors:production');
    assert.equal(board.status, 'fail');
    assert.match(board.reason, /1 observed production error/);
  });

  it('the medic daily cap reached mid-sweep → the remaining row is skipped "medic daily cap"', async () => {
    const sql = arm(withQueue(makeMockSql(), { healLog: [observedRow(1), observedRow(2)] }));
    const fetch = modelFetch(reply(GOOD_PATCH));
    const perCall = usdFor(CHEAP_MODEL, 1000, 500);
    const gluecron = fakeGluecron();
    await sweep(sql, { fetch, gluecron, env: surgeonEnv({ GATETEST_MEDIC_DAILY_AI_BUDGET_USD: String(perCall * 0.9) }) });
    assert.equal(fetch.calls, 1, 'the second row is never diagnosed');
    assert.deepEqual(sql.state.healLog.map((r) => r.status), ['proposed', 'observed']);
    const [surgeon] = surgeonActions(sql);
    assert.equal(surgeon.status, 'failed');
    assert.deepEqual(surgeon.detail.rows.map((r) => [r.status, r.reason || null]), [['proposed', null], ['skipped', budget.REASON_DAILY_CAP]]);
  });

  it('medic spend is read from the one ledger by the medic: prefix — other server-key spend does not count against the medic cap', async () => {
    const sql = withQueue(makeMockSql());
    sql.state.usage.push(
      { id: 1, occurred_at: new Date('2026-10-09T10:00:00Z'), account_key: SERVER_ACCOUNT_KEY, surface: 'api', suite: '/api/chat', ai_calls: 1, tokens_in: 0, tokens_out: 0, usd_estimated: 5, key_owner: 'gatetest' },
      { id: 2, occurred_at: new Date('2026-10-09T10:30:00Z'), account_key: SERVER_ACCOUNT_KEY, surface: 'api', suite: 'medic:surgeon', ai_calls: 1, tokens_in: 0, tokens_out: 0, usd_estimated: 0.25, key_owner: 'gatetest' },
      { id: 3, occurred_at: new Date('2026-10-08T10:30:00Z'), account_key: SERVER_ACCOUNT_KEY, surface: 'api', suite: 'medic:surgeon', ai_calls: 1, tokens_in: 0, tokens_out: 0, usd_estimated: 9, key_owner: 'gatetest' },
    );
    const spent = await budget.medicSpentTodayUsd(sql, new Date('2026-10-09T12:00:00Z'));
    assert.equal(spent, 0.25, 'only today, only medic routes');
  });
});

describe('budget.js — configuration parsing', () => {
  it('daily cap: unset is not configured, non-number is invalid, a positive number is the cap', () => {
    assert.deepEqual(budget.medicDailyBudgetUsd({}), { configured: false, valid: false, usd: null });
    assert.deepEqual(budget.medicDailyBudgetUsd({ GATETEST_MEDIC_DAILY_AI_BUDGET_USD: '0' }), { configured: true, valid: false, usd: null });
    assert.deepEqual(budget.medicDailyBudgetUsd({ GATETEST_MEDIC_DAILY_AI_BUDGET_USD: ' 2.5 ' }), { configured: true, valid: true, usd: 2.5 });
  });

  it('per-sweep cap: unset uses the documented default; a non-positive-integer refuses', () => {
    assert.deepEqual(budget.surgeonMaxPerSweep({}), { ok: true, value: budget.DEFAULT_SURGEON_MAX_PER_SWEEP, source: 'default' });
    assert.equal(budget.surgeonMaxPerSweep({ GATETEST_MEDIC_SURGEON_MAX_PER_SWEEP: '5' }).value, 5);
    assert.equal(budget.surgeonMaxPerSweep({ GATETEST_MEDIC_SURGEON_MAX_PER_SWEEP: '1.5' }).ok, false);
    assert.equal(budget.surgeonMaxPerSweep({ GATETEST_MEDIC_SURGEON_MAX_PER_SWEEP: '0' }).ok, false);
  });

  it('repo: the code of record by default, owner/repo when set, refused otherwise', () => {
    assert.equal(budget.surgeonRepo({}).slug, budget.DEFAULT_SURGEON_REPO);
    assert.deepEqual(budget.surgeonRepo({ GATETEST_MEDIC_SURGEON_REPO: 'o/r' }), { ok: true, owner: 'o', repo: 'r', slug: 'o/r' });
    assert.equal(budget.surgeonRepo({ GATETEST_MEDIC_SURGEON_REPO: 'nope' }).ok, false);
  });
});

describe('source-level invariants — the medic never merges, never deploys, never names a model or a price', () => {
  const DIRS = ['website/app/lib/medic', 'website/app/lib/heal'];
  const files = DIRS.flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => f.endsWith('.js')).map((f) => `${d}/${f}`));
  const code = (rel) => read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split(/\r?\n/)
    .filter((l) => !/^\s*\/\//.test(l))
    .join('\n');

  it('control: the walk sees the surgeon, the fixer, the shared proposer and the budget', () => {
    assert.ok(files.includes('website/app/lib/medic/surgeon.js'));
    assert.ok(files.includes('website/app/lib/medic/fixer.js'));
    assert.ok(files.includes('website/app/lib/medic/propose.js'));
    assert.ok(files.includes('website/app/lib/medic/budget.js'));
    assert.ok(files.includes('website/app/lib/heal/store.js'));
  });

  // Merge, auto-merge, approve/review, deploy, box access — none of it is
  // the medic's (review H3, PR 6956 widened the list).
  const FORBIDDEN = /\/merge\b|mergePullRequest|merge_pr|mergePr\(|enableAutoMerge|\/auto-merge|set_auto_merge|auto_merge|approvePullRequest|approvePr\(|\/approve\b|submitReview\(|\/reviews\b|child_process|execSync\(|\bspawn\(|pull-deploy|systemctl|\bssh\b/;
  for (const rel of files) {
    it(`${rel} references no merge, auto-merge, approve/review, deploy script, systemctl or ssh`, () => {
      const hits = code(rel).split('\n').filter((l) => FORBIDDEN.test(l));
      assert.deepEqual(hits, []);
    });
  }

  it('positive control: the forbidden pattern catches every shape it names', () => {
    const scratch = [
      'await client.mergePullRequest(owner, repo, 1)',
      "fetch('/api/v2/repos/o/r/pulls/1/merge')",
      'bridge.mergePr(1)',
      'await enableAutoMerge(pr)',
      "post('/api/v2/repos/o/r/pulls/1/auto-merge')",
      "mcp.call('set_auto_merge', { pr: 1 })",
      'body.auto_merge = true',
      'await approvePullRequest(1)',
      "post('/api/v2/repos/o/r/pulls/1/reviews')",
      "exec('bash scripts/deploy/pull-deploy.sh')",
      "exec('systemctl restart gatetest-web')",
      "exec('ssh deploy@box')",
      'await approvePr(1)',
      "post('/api/v2/repos/o/r/pulls/1/approve')",
      'await submitReview(1, { event: "APPROVE" })',
      "const cp = require('child_process')",
      "execSync('git push')",
      "spawn('bash', ['deploy.sh'])",
    ];
    for (const line of scratch) assert.match(line, FORBIDDEN, line);
    assert.doesNotMatch("const x = 'merged into the diagnosis'", FORBIDDEN, 'a plain word is not a call');
    assert.doesNotMatch("const approved = review.approvedAt", FORBIDDEN, 'a word is not an approve call');
  });

  it('the surgeon opens its PR with draft: true — through lib/medic/propose.js, the one place a PR is opened (rung a part 2 moved it there)', () => {
    const src = code('website/app/lib/medic/propose.js');
    assert.match(src, /openPullRequest\([\s\S]*?\{ draft: true \}/);
    assert.match(code('website/app/lib/medic/surgeon.js'), /proposeDraftPr\(/);
    assert.doesNotMatch(code('website/app/lib/medic/surgeon.js'), /openPullRequest\(/);
  });

  it('the diagnosis module takes its model from engine-models and never a literal', () => {
    const src = code('website/app/lib/heal/diagnose.js');
    assert.match(src, /CHEAP_MODEL\s*\}\s*=\s*require\(/);
    assert.doesNotMatch(src, /["']claude-[a-z0-9.-]+["']/);
  });

  it('budget.js carries no USD literal — the only numeric literals are 0 and the two documented per-sweep counts', () => {
    const src = code('website/app/lib/medic/budget.js');
    const defaultLine = src.split('\n').find((l) => /^const DEFAULT_SURGEON_MAX_PER_SWEEP = \d+;/.test(l));
    assert.ok(defaultLine, 'the surgeon per-sweep default is one named constant');
    const fixerLine = src.split('\n').find((l) => /^const FIXER_MAX_PER_SWEEP = \d+;/.test(l));
    assert.ok(fixerLine, 'the fixer per-sweep cap is one named constant');
    const rest = src.replace(defaultLine, '').replace(fixerLine, '');
    const numbers = [...rest.matchAll(/(?<![\w.])\d+(?:\.\d+)?(?![\w.])/g)].map((m) => m[0]).filter((n) => n !== '0');
    assert.deepEqual(numbers, [], 'every other number is configuration read from env');
  });

  it('the status route exposes the surgeon control beside autopilot', () => {
    const src = read('website/app/api/medic/status/route.ts');
    assert.match(src, /surgeonEnabled\(sql\)/);
    assert.match(src, /\bsurgeon,\n/);
  });

  it('the webhook route reads no GitHub token and calls no model', () => {
    const src = code('website/app/api/heal/sentry-webhook/route.ts');
    assert.doesNotMatch(src, /GITHUB_TOKEN|api\.github\.com|anthropic|x-api-key|CHEAP_MODEL/);
    assert.match(src, /observeSentryIssue/);
  });
});
