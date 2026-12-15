// =============================================================================
// MEDIC FIXER RUNG — KI #119 phase 2 rung (a) part 2
// =============================================================================
// The ci:main-red case + the fixer action, run through the REAL sweep
// (website/app/lib/medic/run.js) with injected deps: the in-memory heal_log
// / usage_events fakes from tests/helpers/medic-deps.js, a counted model
// `fetch`, and a recording git-host client whose runs/logs answers are
// FIXTURES (no network). Control pairs, each the mirror of the surgeon's:
//   probe   failure → fail with run evidence; success → pass; cancelled /
//           skipped / runner_restarted → not_checked; queued newest + older
//           failure → the latest COMPLETED run decides; no auth, GitHub-only
//           auth, API error, no run, other branches only → not_checked;
//           both wire spellings (snake_case REST, camelCase mirror) normalise;
//           the probe spends nothing and reads no logs
//   gates   control off → skipped 'fixer off', NO ledger read, no model call,
//           a human paged; surgeon on + fixer off → still off (own control);
//           budget unset / Meter 3 / daily cap / autopilot off → skipped
//   happy   ONE model call, spend under medic:fixer, heal_log row kind 'ci'
//           keyed by the run id, draft PR (draft: true) on
//           medic/fixer/<runNumber>-<slug>, no merge / dispatch / cancel /
//           rerun call, action done + settled, no page this sweep
//   idempotence  the same failing run on the next sweep → still one row,
//           still one model call, fixer skipped 'already treated', the
//           page carries the proposal URL
//   per-sweep cap = 1  a seeded observed ci backlog is never drained
//   kind isolation  a sentry row is never taken by the fixer; a ci row never
//           reds errors:production or reaches the surgeon
//   stop rules  ledger INSERT refused → action failed ledgerWriteFailed;
//           heal_log write throws → action failed storeWriteFailed
//   refusals  denylisted / unsafe / missing FILE → row failed, nothing
//           written to the host; logs unreadable → failed, no model call;
//           patch does not apply → failed, diagnosis stays
// plus source pins: fixer.js is under the merge-call walk, propose.js is
// the ONE place a PR is opened (draft: true), the new client functions are
// GET-only, the status route exposes the fixer control.
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { runMedicSweep } = require('../website/app/lib/medic/run');
const { MEDIC_CASES } = require('../website/app/lib/medic/cases');
const { actionsForCase, REPAIR_ACTIONS } = require('../website/app/lib/medic/repair-registry');
const budget = require('../website/app/lib/medic/budget');
const medicStore = require('../website/app/lib/medic/store');
const healStore = require('../website/app/lib/heal/store');
const ciRun = require('../website/app/lib/heal/ci-run');
const ciLog = require('../website/app/lib/heal/ci-log');
const diagnose = require('../website/app/lib/heal/diagnose');
const { SERVER_ACCOUNT_KEY } = require('../website/app/lib/server-spend-guard');
const { CHEAP_MODEL } = require('../website/app/lib/engine-models');
const { usdFor } = require('../src/core/budget-tracker');
const { GLUECRON_MERGE_GATE } = require('../scripts/ops/required-checks');
const { makeMockSql } = require('./medic-store.test');
const ledger = require('./helpers/schema-ledger');
const { withQueue, healthyDeps } = require('./helpers/medic-deps');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const CASE = 'ci:main-red';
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
const DIAGNOSIS = 'user is undefined when the session has expired, so reading .id throws in the route the test exercises.';
const RUN_ID = 'a0d311a6-560c-44af-ae60-c37b6aec4fbe';
const SHA = '5d0a8729972eca887a1ec8c54d2212b08a7da3a6';
const STEP = 'All tests pass';
const LOG = [
  '\x1b[31mnot ok 3 - the example route reads the user id safely\x1b[0m',
  '  at TestContext.<anonymous> (tests/example.test.js:12:5)',
  "TypeError: Cannot read properties of undefined (reading 'id')",
  `    at GET (file:///home/runner/work/gatetest/${FILE_PATH}:3:17)`,
  '[exit 1 in 1234ms]',
].join('\n');

function reply(patch, { file = FILE_PATH } = {}) {
  return `DIAGNOSIS: ${DIAGNOSIS}\n${file === null ? '' : `FILE: ${file}\n`}PATCH:\n\`\`\`diff\n${patch}\n\`\`\`\nCONFIDENCE: HIGH`;
}

/** A REST-shaped (snake_case) run as scripts/deploy/gluecron-ci-verdict.js documents the listing. */
function restRun(n, overrides = {}) {
  return {
    id: overrides.id || `run-id-${n}`,
    run_number: n,
    head_sha: SHA,
    head_branch: 'main',
    event: 'push',
    status: 'failure',
    conclusion: 'failure',
    html_url: `https://gluecron.com/ccantynz/gatetest/actions/runs/run-id-${n}`,
    created_at: '2026-10-09T11:00:00Z',
    run_started_at: '2026-10-09T11:00:10Z',
    updated_at: '2026-10-09T11:20:00Z',
    ...overrides,
  };
}

function logsAnswer(overrides = {}) {
  return {
    status: 200,
    data: {
      runId: RUN_ID,
      runNumber: 2782,
      workflow: GLUECRON_MERGE_GATE.name,
      ref: 'refs/heads/main',
      commitSha: SHA,
      status: 'failure',
      conclusion: 'failure',
      failedSteps: [`gate / ${STEP}`],
      jobs: [
        {
          name: 'gate',
          status: 'failure',
          conclusion: 'failure',
          exitCode: 1,
          steps: [
            { index: 1, name: 'Install all workspaces', status: 'success', exitCode: 0 },
            { index: 2, name: STEP, status: 'failure', exitCode: 1 },
          ],
          logs: LOG,
        },
      ],
      ...overrides,
    },
  };
}

/** A counted model fetch answering `text`. */
function modelFetch(text, { inputTokens = 1000, outputTokens = 500 } = {}) {
  const spy = async (url, init) => {
    spy.calls += 1;
    spy.bodies.push(JSON.parse(init.body));
    return {
      ok: true,
      status: 200,
      json: async () => ({ content: [{ type: 'text', text }], usage: { input_tokens: inputTokens, output_tokens: outputTokens } }),
    };
  };
  spy.calls = 0;
  spy.bodies = [];
  return spy;
}

/**
 * A recording git-host client with everything the probe and the fixer may
 * call — and the merge / dispatch / cancel / rerun calls it must never touch.
 */
function fakeGluecron({ runs = [restRun(2782, { id: RUN_ID })], runsStatus = 200, logs = logsAnswer(), auth, files } = {}) {
  const calls = [];
  const record = (name, ...args) => { calls.push({ name, args }); };
  const blobs = files || { [FILE_PATH]: FILE };
  const client = {
    calls,
    webBase: 'https://gluecron.com',
    resolveRepoAuth: async (...a) => { record('resolveRepoAuth', ...a); return auth || { token: 'glc_fixture_not_a_token', source: 'gluecron' }; }, // gluecron:allow-secret
    listWorkflowRuns: async (...a) => {
      record('listWorkflowRuns', ...a);
      if (runs instanceof Error) throw runs;
      return { status: runsStatus, data: runsStatus === 200 ? { total_count: runs.length, workflow_runs: runs } : { error: 'boom' } };
    },
    fetchWorkflowRunLogs: async (...a) => { record('fetchWorkflowRunLogs', ...a); return typeof logs === 'function' ? logs() : logs; },
    resolveBaseBranchSha: async (...a) => { record('resolveBaseBranchSha', ...a); return { sha: 'base-sha-1', defaultBranch: 'main', source: 'gluecron' }; },
    fetchBlob: async (...a) => { record('fetchBlob', ...a); return blobs[a[2]] || ''; },
    fetchFileSha: async (...a) => { record('fetchFileSha', ...a); return 'blob-sha-1'; },
    createBranch: async (...a) => { record('createBranch', ...a); return { status: 201, data: {} }; },
    upsertFile: async (...a) => { record('upsertFile', ...a); return { status: 200, data: {} }; },
    openPullRequest: async (...a) => {
      record('openPullRequest', ...a);
      return { status: 201, data: { number: 78, html_url: 'https://gluecron.com/ccantynz/gatetest/pulls/78' } };
    },
    mergePullRequest: async (...a) => { record('mergePullRequest', ...a); throw new Error('the medic must never merge'); },
    dispatchWorkflow: async (...a) => { record('dispatchWorkflow', ...a); throw new Error('the medic must never dispatch'); },
    cancelWorkflowRun: async (...a) => { record('cancelWorkflowRun', ...a); throw new Error('the medic must never cancel'); },
    rerunFailedJobs: async (...a) => { record('rerunFailedJobs', ...a); throw new Error('the medic must never rerun'); },
  };
  return client;
}

const FORBIDDEN_CALLS = /merge|dispatch|cancel|rerun|approve|review/i;

const ENV_KEYS = ['GATETEST_DAILY_API_BUDGET_USD', 'DATABASE_URL'];
const { allowServerSpend } = require('./helpers/server-ceiling'); let restoreCeiling; let savedEnv;
beforeEach(() => {
  ledger.at(1); // the medic tables are the migration runner's (ADR-003)
  savedEnv = {};
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }  restoreCeiling = allowServerSpend(); // D-C: blank is not checked
});
afterEach(() => {
  restoreCeiling(); ledger.reset();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

function fixerEnv(extra = {}) {
  return {
    MAIL_PROVIDER: 'resend',
    RESEND_API_KEY: 're_test_fixture_not_a_key', // gluecron:allow-secret
    ANTHROPIC_API_KEY: 'sk-ant-fixture-not-a-key', // gluecron:allow-secret
    GATETEST_MEDIC_DAILY_AI_BUDGET_USD: '1',
    ...extra,
  };
}

function arm(sql, control = medicStore.CONTROL_FIXER) {
  sql.state.controls.set(control, 'on');
  return sql;
}

function actionsOf(sql, caseId = CASE) {
  return sql.state.actions.filter((a) => a.case_id === caseId).map((a) => ({ ...a, detail: JSON.parse(a.detail_json) }));
}

async function sweep(sql, { fetch, gluecron, env, deliver, now } = {}) {
  const delivered = [];
  const deps = healthyDeps(sql, {
    env: env || fixerEnv(),
    fetch,
    gluecron,
    deliver: deliver || (async (msg) => { delivered.push(msg); return { ok: true, id: 'receipt-f', provider: 'resend' }; }),
    ...(now ? { now } : {}),
  });
  const summary = await runMedicSweep(deps);
  return { summary, delivered };
}

/** An observed ci row as a previous sweep would have left it. */
function ciRow(n, overrides = {}) {
  return {
    kind: 'ci',
    source_id: `older-run-${n}`,
    sentry_id: null,
    repo_name: 'ccantynz/gatetest',
    error_type: 'merge gate red',
    file_path: '',
    observed_at: new Date(`2026-10-09T0${n}:00:00Z`),
    target: { runId: `older-run-${n}`, runNumber: 100 + n, sha: SHA },
    ...overrides,
  };
}

function sentryRow(n) {
  return {
    sentry_id: `sentry-${n}`,
    repo_name: 'gatetest',
    error_type: 'TypeError',
    file_path: FILE_PATH,
    observed_at: new Date(`2026-10-09T1${n}:00:00Z`),
    target: { message: 'boom', lineno: 3, functionName: 'GET', frames: [] },
  };
}

describe('ci:main-red — the case', () => {
  const probe = MEDIC_CASES.find((c) => c.id === CASE).probe;

  it('is registered with the fixer first and escalation second', () => {
    assert.deepEqual(actionsForCase(CASE), ['fixer', 'escalate']);
    assert.equal(REPAIR_ACTIONS.fixer.id, 'fixer');
    assert.ok(MEDIC_CASES.some((c) => c.id === CASE));
  });

  it('the workflow file it reads is the merge gate — the one named in required-checks.js', () => {
    const { MERGE_GATE_WORKFLOW_FILE } = require('../website/app/lib/medic/cases');
    assert.equal(`.gluecron/workflows/${MERGE_GATE_WORKFLOW_FILE}`, GLUECRON_MERGE_GATE.workflow);
    const yml = read(GLUECRON_MERGE_GATE.workflow);
    assert.match(yml, new RegExp(`^name: ${GLUECRON_MERGE_GATE.name}$`, 'm'));
  });

  it('the latest completed run concluded failure → fail with the run as evidence; the probe reads no logs and spends nothing', async () => {
    const gluecron = fakeGluecron();
    const fetch = modelFetch(reply(GOOD_PATCH));
    const v = await probe(healthyDeps(withQueue(makeMockSql()), { gluecron, fetch, env: fixerEnv() }));
    assert.equal(v.status, 'fail');
    assert.match(v.reason, /merge gate red on main/);
    assert.match(v.reason, /run 2782/);
    assert.equal(v.evidence.runId, RUN_ID);
    assert.equal(v.evidence.runNumber, 2782);
    assert.equal(v.evidence.sha, SHA);
    assert.equal(v.evidence.startedAt, '2026-10-09T11:00:10Z');
    assert.equal(v.evidence.finishedAt, '2026-10-09T11:20:00Z');
    assert.equal(v.evidence.conclusion, 'failure');
    assert.deepEqual(gluecron.calls.map((c) => c.name), ['resolveRepoAuth', 'listWorkflowRuns']);
    const list = gluecron.calls[1];
    assert.equal(list.args[0], 'ccantynz');
    assert.equal(list.args[1], 'gatetest');
    assert.equal(list.args[2].workflow, 'ci.yml');
    assert.equal(list.args[2].branch, 'main');
    assert.equal(fetch.calls, 0, 'a probe never calls a model');
  });

  it('success → pass', async () => {
    const gluecron = fakeGluecron({ runs: [restRun(2783, { status: 'success', conclusion: 'success' })] });
    const v = await probe(healthyDeps(withQueue(makeMockSql()), { gluecron, env: fixerEnv() }));
    assert.equal(v.status, 'pass');
    assert.match(v.reason, /run 2783/);
  });

  for (const conclusion of ['cancelled', 'skipped', 'runner_restarted', 'timeout']) {
    it(`a completed run that ended ${conclusion} → not_checked, never pass, never fail`, async () => {
      const gluecron = fakeGluecron({ runs: [restRun(2784, { status: conclusion === 'skipped' ? 'success' : 'failure', conclusion })] });
      const v = await probe(healthyDeps(withQueue(makeMockSql()), { gluecron, env: fixerEnv() }));
      assert.equal(v.status, 'not_checked', conclusion);
      assert.match(v.reason, new RegExp(conclusion));
    });
  }

  it('a queued newest run does not hide the latest COMPLETED one (failure)', async () => {
    const gluecron = fakeGluecron({
      runs: [restRun(2790, { status: 'queued', conclusion: null }), restRun(2789, { status: 'running', conclusion: null }), restRun(2788)],
    });
    const v = await probe(healthyDeps(withQueue(makeMockSql()), { gluecron, env: fixerEnv() }));
    assert.equal(v.status, 'fail');
    assert.equal(v.evidence.runNumber, 2788);
  });

  it('control: a queued newest run over a green completed one → pass', async () => {
    const gluecron = fakeGluecron({
      runs: [restRun(2790, { status: 'queued', conclusion: null }), restRun(2788, { status: 'success', conclusion: 'success' })],
    });
    const v = await probe(healthyDeps(withQueue(makeMockSql()), { gluecron, env: fixerEnv() }));
    assert.equal(v.status, 'pass');
  });

  it('runs on other branches only → not_checked (a PR run is not main)', async () => {
    const gluecron = fakeGluecron({ runs: [restRun(2791, { head_branch: 'feat/x' })] });
    const v = await probe(healthyDeps(withQueue(makeMockSql()), { gluecron, env: fixerEnv() }));
    assert.equal(v.status, 'not_checked');
    assert.match(v.reason, /no completed run/);
  });

  it('no run at all → not_checked', async () => {
    const gluecron = fakeGluecron({ runs: [] });
    const v = await probe(healthyDeps(withQueue(makeMockSql()), { gluecron, env: fixerEnv() }));
    assert.equal(v.status, 'not_checked');
    assert.match(v.reason, /no completed run/);
  });

  it('no git host auth → not_checked with the reason', async () => {
    const gluecron = fakeGluecron({ auth: { token: null, source: 'none', error: 'No git host token configured.' } });
    const v = await probe(healthyDeps(withQueue(makeMockSql()), { gluecron, env: fixerEnv() }));
    assert.equal(v.status, 'not_checked');
    assert.match(v.reason, /no git host auth/);
    assert.equal(gluecron.calls.length, 1, 'nothing listed without auth');
  });

  it('GitHub-only auth → not_checked (the merge gate runs on Gluecron; GitHub main is frozen)', async () => {
    const gluecron = fakeGluecron({ auth: { token: 'ghp_fixture', source: 'github-pat' } }); // gluecron:allow-secret
    const v = await probe(healthyDeps(withQueue(makeMockSql()), { gluecron, env: fixerEnv() }));
    assert.equal(v.status, 'not_checked');
    assert.match(v.reason, /github-pat/);
  });

  it('runs API error (HTTP 500) → not_checked; runs API throwing → not_checked', async () => {
    const v1 = await probe(healthyDeps(withQueue(makeMockSql()), { gluecron: fakeGluecron({ runsStatus: 500 }), env: fixerEnv() }));
    assert.equal(v1.status, 'not_checked');
    assert.match(v1.reason, /HTTP 500/);
    const v2 = await probe(healthyDeps(withQueue(makeMockSql()), { gluecron: fakeGluecron({ runs: new Error('socket hang up') }), env: fixerEnv() }));
    assert.equal(v2.status, 'not_checked');
    assert.match(v2.reason, /runs API threw/);
  });

  it('no git host client wired → not_checked', async () => {
    const v = await probe(healthyDeps(withQueue(makeMockSql()), { gluecron: undefined, env: fixerEnv() }));
    assert.equal(v.status, 'not_checked');
  });

  it('a misconfigured repo (not owner/repo) → not_checked', async () => {
    const v = await probe(healthyDeps(withQueue(makeMockSql()), { gluecron: fakeGluecron(), env: fixerEnv({ GATETEST_MEDIC_SURGEON_REPO: 'nope' }) }));
    assert.equal(v.status, 'not_checked');
    assert.match(v.reason, /owner\/repo/);
  });
});

describe('ci-run.js — the runs / logs answers normalised at the boundary', () => {
  it('both wire spellings read the same: snake_case REST and the camelCase mirror', () => {
    const snake = ciRun.runsFromAnswer({ total_count: 1, workflow_runs: [restRun(5)] });
    const camel = ciRun.runsFromAnswer({
      returned: 1,
      runs: [{ id: 'run-id-5', runNumber: 5, ref: 'refs/heads/main', commitSha: SHA, status: 'failure', conclusion: 'failure', event: 'push', startedAt: '2026-10-09T11:00:10Z', finishedAt: '2026-10-09T11:20:00Z' }],
    });
    assert.equal(snake.length, 1);
    assert.equal(camel.length, 1);
    for (const run of [snake[0], camel[0]]) {
      assert.equal(run.id, 'run-id-5');
      assert.equal(run.runNumber, 5);
      assert.equal(run.branch, 'main');
      assert.equal(run.sha, SHA);
      assert.equal(run.status, 'failure');
      assert.equal(run.conclusion, 'failure');
      assert.equal(run.startedAt, '2026-10-09T11:00:10Z');
      assert.equal(run.finishedAt, '2026-10-09T11:20:00Z');
    }
    assert.equal(ciRun.runsFromAnswer({ nope: true }), null, 'an answer without a run list is null, never an empty pass');
    assert.equal(ciRun.runsFromAnswer(null), null);
  });

  it('latestCompletedRun: the first run on the branch that is no longer queued/running; a run without a branch field is never matched', () => {
    const runs = ciRun.runsFromAnswer({ workflow_runs: [restRun(3, { status: 'queued', conclusion: null }), restRun(2, { head_branch: 'feat/x' }), restRun(1)] });
    assert.equal(ciRun.latestCompletedRun(runs, { branch: 'main' }).run.runNumber, 1);
    const unbranched = ciRun.runsFromAnswer({ workflow_runs: [{ id: 'x', run_number: 9, status: 'failure', conclusion: 'failure' }] });
    const pick = ciRun.latestCompletedRun(unbranched, { branch: 'main' });
    assert.equal(pick.run, null);
    assert.match(pick.reason, /no completed run/);
  });

  it('classifyRun: failure → fail, success → pass, anything else → not_checked', () => {
    assert.equal(ciRun.classifyRun({ conclusion: 'failure', status: 'failure' }).status, 'fail');
    assert.equal(ciRun.classifyRun({ conclusion: 'success', status: 'success' }).status, 'pass');
    for (const c of ['cancelled', 'skipped', 'runner_restarted', 'timeout', null, undefined]) {
      assert.equal(ciRun.classifyRun({ conclusion: c, status: 'failure' }).status, 'not_checked', String(c));
    }
  });

  it('logsFromAnswer: failed steps, the failed job log, both spellings; no jobs → not ok', () => {
    const parsed = ciRun.logsFromAnswer(logsAnswer().data);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.failedSteps, [`gate / ${STEP}`]);
    assert.equal(parsed.failedJobs.length, 1);
    assert.equal(parsed.failedJobs[0].name, 'gate');
    assert.deepEqual(parsed.failedJobs[0].failedStepNames, [STEP]);
    assert.ok(parsed.log.includes("Cannot read properties of undefined"));
    const snake = ciRun.logsFromAnswer({ failed_steps: ['j / s'], jobs: [{ name: 'j', conclusion: 'failure', steps: [{ name: 's', exit_code: 1, conclusion: 'failure' }], logs: 'x' }] });
    assert.equal(snake.ok, true);
    assert.deepEqual(snake.failedSteps, ['j / s']);
    assert.equal(ciRun.logsFromAnswer({ raw: 'PK\u0003\u0004zip' }).ok, false, 'a ZIP body is not a logs answer');
    assert.equal(ciRun.logsFromAnswer(null).ok, false);
  });
});

describe('ci-log.js — the log tail the model sees', () => {
  it('strips ANSI, keeps at most LOG_TAIL_MAX_CHARS from the END, on a line boundary', () => {
    assert.equal(typeof ciLog.LOG_TAIL_MAX_CHARS, 'number');
    assert.ok(ciLog.LOG_TAIL_MAX_CHARS > 0);
    const clean = ciLog.stripAnsi('\x1b[31mred\x1b[0m plain');
    assert.equal(clean, 'red plain');
    const long = Array.from({ length: 5000 }, (_, i) => `line ${i} ${'x'.repeat(20)}`).join('\n');
    const tail = ciLog.tailOf(long);
    assert.ok(tail.length <= ciLog.LOG_TAIL_MAX_CHARS, `tail ${tail.length} > cap`);
    assert.ok(tail.startsWith('line '), 'cut on a line boundary');
    assert.ok(tail.endsWith('line 4999 ' + 'x'.repeat(20)), 'the END of the log is what is kept');
    assert.equal(ciLog.tailOf('short'), 'short');
  });

  it('fileCandidatesFromLog: repo paths through the ONE mapping, in order, unique; tests/ and node_modules never qualify', () => {
    const out = ciLog.fileCandidatesFromLog(LOG);
    assert.deepEqual(out, [{ path: FILE_PATH, lineno: 3 }]);
    const mixed = [
      '    at x (/home/runner/work/gatetest/website/node_modules/next/dist/server.js:10:1)',
      '    at y (/home/runner/work/gatetest/src/core/budget-tracker.js:44:9)',
      '    at z (website/app/lib/medic/budget.js:12:3)',
      '    at z (website/app/lib/medic/budget.js:99:3)',
      'error in website/package.json:1',
    ].join('\n');
    assert.deepEqual(ciLog.fileCandidatesFromLog(mixed), [
      { path: 'src/core/budget-tracker.js', lineno: 44 },
      { path: 'website/app/lib/medic/budget.js', lineno: 12 },
    ]);
    assert.deepEqual(ciLog.fileCandidatesFromLog(''), []);
  });
});

describe('fixer — the gates (each refusal is the recorded skipped reason, and spends nothing)', () => {
  function countLedgerReads(sql) {
    const counted = async (strings, ...values) => {
      const text = strings.join(' ').replace(/\s+/g, ' ').toLowerCase();
      if (text.startsWith('select') && text.includes('from usage_events')) counted.ledgerReads += 1;
      return sql(strings, ...values);
    };
    counted.ledgerReads = 0;
    counted.state = sql.state;
    return counted;
  }

  it('control off (the default) → skipped "fixer off" BEFORE any ledger read, no model call, no heal_log row; escalate pages a human', async () => {
    const sql = countLedgerReads(withQueue(makeMockSql()));
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const fetch = modelFetch(reply(GOOD_PATCH));
    const gluecron = fakeGluecron();
    const { delivered } = await sweep(sql, { fetch, gluecron });
    const acts = actionsOf(sql);
    assert.deepEqual(acts.map((a) => [a.action_id, a.status]), [['fixer', 'skipped'], ['escalate', 'done']]);
    assert.equal(acts[0].detail.reason, budget.REASON_FIXER_OFF);
    assert.equal(budget.REASON_FIXER_OFF, 'fixer off');
    assert.equal(sql.ledgerReads, 0, 'the control is read before the ledger');
    assert.equal(fetch.calls, 0);
    assert.equal(sql.state.healLog.length, 0, 'no row is written for a run the rung may not take');
    assert.ok(!gluecron.calls.some((c) => c.name === 'fetchWorkflowRunLogs'), 'no log read either');
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].subject, /ci:main-red/);
    assert.equal(sql.state.board.get(CASE).status, 'fail');
  });

  it('the surgeon control does not arm the fixer — its own row, off by default', async () => {
    const sql = arm(withQueue(makeMockSql()), medicStore.CONTROL_SURGEON);
    const fetch = modelFetch(reply(GOOD_PATCH));
    await sweep(sql, { fetch, gluecron: fakeGluecron() });
    const [fixer] = actionsOf(sql);
    assert.equal(fixer.status, 'skipped');
    assert.equal(fixer.detail.reason, 'fixer off');
    assert.equal(fetch.calls, 0);
    assert.equal(medicStore.CONTROL_FIXER, 'fixer');
    assert.notEqual(medicStore.CONTROL_FIXER, medicStore.CONTROL_SURGEON);
  });

  it('control on, medic budget unset → skipped "medic AI budget not configured", no call', async () => {
    const sql = arm(withQueue(makeMockSql()));
    const fetch = modelFetch(reply(GOOD_PATCH));
    await sweep(sql, { fetch, gluecron: fakeGluecron(), env: fixerEnv({ GATETEST_MEDIC_DAILY_AI_BUDGET_USD: '' }) });
    const [fixer] = actionsOf(sql);
    assert.equal(fixer.status, 'skipped');
    assert.equal(fixer.detail.reason, budget.REASON_BUDGET_NOT_CONFIGURED);
    assert.equal(fetch.calls, 0);
  });

  it('Meter 3 platform ceiling exhausted → skipped with the guard\'s reason, no call', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '0.5';
    const sql = arm(withQueue(makeMockSql()));
    sql.state.usage.push({
      id: 1, occurred_at: new Date('2026-10-09T10:00:00Z'), account_key: SERVER_ACCOUNT_KEY, surface: 'api',
      suite: '/api/chat', ai_calls: 1, tokens_in: 0, tokens_out: 0, usd_estimated: 0.5, key_owner: 'gatetest',
    });
    const fetch = modelFetch(reply(GOOD_PATCH));
    await sweep(sql, { fetch, gluecron: fakeGluecron() });
    const [fixer] = actionsOf(sql);
    assert.equal(fixer.status, 'skipped');
    assert.equal(fixer.detail.guard, 'daily-budget-reached');
    assert.equal(fetch.calls, 0);
  });

  it('the medic daily cap already reached (surgeon spend counts — one medic ledger) → skipped "medic daily cap", no call', async () => {
    const sql = arm(withQueue(makeMockSql()));
    sql.state.usage.push({
      id: 1, occurred_at: new Date('2026-10-09T10:00:00Z'), account_key: SERVER_ACCOUNT_KEY, surface: 'api',
      suite: budget.SURGEON_ROUTE, ai_calls: 1, tokens_in: 0, tokens_out: 0, usd_estimated: 1, key_owner: 'gatetest',
    });
    const fetch = modelFetch(reply(GOOD_PATCH));
    await sweep(sql, { fetch, gluecron: fakeGluecron() });
    const [fixer] = actionsOf(sql);
    assert.equal(fixer.status, 'skipped');
    assert.equal(fixer.detail.reason, budget.REASON_DAILY_CAP);
    assert.equal(fetch.calls, 0);
  });

  it('autopilot off → the fixer is recorded skipped "autopilot off", the board still updates', async () => {
    const sql = arm(withQueue(makeMockSql()));
    sql.state.controls.set('autopilot', 'off');
    const fetch = modelFetch(reply(GOOD_PATCH));
    await sweep(sql, { fetch, gluecron: fakeGluecron() });
    assert.deepEqual(actionsOf(sql).map((a) => [a.action_id, a.status, a.detail.reason]), [
      ['fixer', 'skipped', 'autopilot off'],
      ['escalate', 'skipped', 'autopilot off'],
    ]);
    assert.equal(fetch.calls, 0);
    assert.equal(sql.state.board.get(CASE).status, 'fail');
  });

  it('budget.js: aiRungGate takes the control name; the reason names it; the surgeon default is unchanged', async () => {
    const sql = withQueue(makeMockSql());
    const deps = { sql, env: fixerEnv(), now: new Date('2026-10-09T12:00:00Z') };
    assert.deepEqual(await budget.aiRungGate(deps), { allowed: false, reason: 'surgeon off' });
    assert.deepEqual(await budget.aiRungGate(deps, { control: medicStore.CONTROL_FIXER }), { allowed: false, reason: 'fixer off' });
    assert.equal(budget.REASON_CONTROL_OFF('fixer'), 'fixer off');
    assert.equal(budget.REASON_SURGEON_OFF, 'surgeon off');
    arm(sql);
    const on = await budget.aiRungGate(deps, { control: medicStore.CONTROL_FIXER });
    assert.equal(on.allowed, true);
    assert.equal((await budget.aiRungGate(deps)).allowed, false, 'arming the fixer does not arm the surgeon');
    await assert.rejects(budget.aiRungGate(deps, { control: 'autopilot' }), /not an AI rung control/);
  });

  it('medic store: fixerEnabled is OFF unless exactly "on"; one definition for both AI rung controls', async () => {
    const sql = makeMockSql();
    assert.equal(await medicStore.fixerEnabled(sql), false);
    sql.state.controls.set('fixer', 'ON');
    assert.equal(await medicStore.fixerEnabled(sql), false);
    sql.state.controls.set('fixer', 'on');
    assert.equal(await medicStore.fixerEnabled(sql), true);
    assert.equal(await medicStore.surgeonEnabled(sql), false);
    assert.deepEqual([...medicStore.AI_RUNG_CONTROLS], ['surgeon', 'fixer']);
  });
});

describe('fixer — under both budgets', () => {
  it('ONE model call, spend under medic:fixer, a ci heal_log row keyed by the run id, a DRAFT PR on medic/fixer/<run>-<slug>, never merges / dispatches / cancels / reruns', async () => {
    const sql = arm(withQueue(makeMockSql()));
    const fetch = modelFetch(reply(GOOD_PATCH));
    const gluecron = fakeGluecron();
    const { summary, delivered } = await sweep(sql, { fetch, gluecron });
    assert.equal(summary.ran, true);
    assert.equal(fetch.calls, 1, 'exactly one diagnosis');

    const spend = sql.state.usage;
    assert.equal(spend.length, 1);
    assert.equal(spend[0].suite, budget.FIXER_ROUTE);
    assert.equal(budget.FIXER_ROUTE, 'medic:fixer');
    assert.equal(spend[0].account_key, SERVER_ACCOUNT_KEY);
    assert.equal(spend[0].usd_estimated, Number(usdFor(CHEAP_MODEL, 1000, 500).toFixed(6)));

    assert.equal(sql.state.healLog.length, 1);
    const row = sql.state.healLog[0];
    assert.equal(row.kind, 'ci');
    assert.equal(row.source_id, RUN_ID);
    assert.equal(row.sentry_id, null);
    assert.equal(row.status, 'proposed');
    assert.equal(row.proposal_url, 'https://gluecron.com/ccantynz/gatetest/pulls/78');
    assert.equal(row.diagnosis, DIAGNOSIS);
    assert.equal(row.confidence, 'HIGH');
    assert.equal(row.file_path, FILE_PATH);
    assert.equal(row.medic_run_id, summary.runId);
    const target = JSON.parse(row.target_json);
    assert.equal(target.runNumber, 2782);
    assert.equal(target.sha, SHA);

    const names = gluecron.calls.map((c) => c.name);
    assert.deepEqual(names, [
      'resolveRepoAuth', 'listWorkflowRuns', // the probe
      'resolveRepoAuth', 'resolveBaseBranchSha', 'fetchWorkflowRunLogs', 'fetchBlob', 'createBranch', 'fetchFileSha', 'upsertFile', 'openPullRequest',
    ]);
    assert.ok(!names.some((n) => FORBIDDEN_CALLS.test(n)), `no merge/dispatch/cancel/rerun call: ${names}`);
    const logs = gluecron.calls.find((c) => c.name === 'fetchWorkflowRunLogs');
    assert.equal(logs.args[2], RUN_ID);
    const branch = gluecron.calls.find((c) => c.name === 'createBranch').args[2];
    assert.equal(branch, 'medic/fixer/2782-all-tests-pass');
    const upsert = gluecron.calls.find((c) => c.name === 'upsertFile');
    assert.equal(upsert.args[2], FILE_PATH);
    assert.equal(upsert.args[3], FILE.replace('user.id', 'user?.id'), 'the strictly applied patch is what is committed');
    assert.equal(upsert.args[5], branch);
    const pr = gluecron.calls.find((c) => c.name === 'openPullRequest');
    assert.match(pr.args[2], /^medic\(fixer\): /);
    assert.match(pr.args[2], /All tests pass/);
    assert.match(pr.args[2], /2782/);
    assert.deepEqual(pr.args[7], { draft: true });
    assert.equal(pr.args[4], branch);
    assert.equal(pr.args[5], 'main');
    assert.match(pr.args[3], new RegExp(RUN_ID));
    assert.match(pr.args[3], new RegExp(SHA));
    assert.match(pr.args[3], /gate \/ All tests pass/);
    assert.match(pr.args[3], new RegExp(DIAGNOSIS.slice(0, 20)));
    assert.match(pr.args[3], /Confidence: HIGH/);
    assert.match(pr.args[3], /medic fixer rung/);
    assert.match(pr.args[3], /the medic never merges/);
    assert.match(pr.args[3], new RegExp(`Medic run: ${summary.runId}`));
    assert.doesNotMatch(pr.args[3], /\x1b\[/, 'no ANSI in the PR body');

    // the model saw the cleaned log tail as untrusted data, and the source excerpt
    const prompt = fetch.bodies[0].messages[0].content;
    assert.equal(fetch.bodies[0].model, CHEAP_MODEL);
    assert.match(prompt, /<untrusted_ci_log_[0-9a-f]{24}>/);
    assert.doesNotMatch(prompt, /\x1b\[/);
    assert.match(prompt, /Cannot read properties of undefined/);
    assert.match(prompt, new RegExp(`SOURCE \\(${FILE_PATH.replace(/[/.]/g, '\\$&')}`));
    assert.match(prompt, /const x = user\.id;/);
    assert.match(prompt, /FILE:/);

    const acts = actionsOf(sql);
    assert.deepEqual(acts.map((a) => [a.action_id, a.status]), [['fixer', 'done']], 'settled: no page the sweep the draft PR is opened');
    assert.equal(acts[0].detail.ledgerWriteFailed, false);
    assert.equal(acts[0].detail.storeWriteFailed, false);
    assert.equal(acts[0].detail.maxPerSweep, budget.FIXER_MAX_PER_SWEEP);
    assert.equal(acts[0].detail.rows[0].ledgerRecorded, true);
    assert.deepEqual(acts[0].detail.rows[0].failedSteps, [`gate / ${STEP}`]);
    assert.equal(delivered.length, 0);
    assert.equal(sql.state.board.get(CASE).status, 'fail', 'main is still red until the PR merges through the gate — the board says so');
  });

  it('idempotence: the same failing run on the next sweep → still ONE row and ONE model call; fixer skipped "already treated", escalate carries the proposal URL', async () => {
    const sql = arm(withQueue(makeMockSql()));
    const fetch = modelFetch(reply(GOOD_PATCH));
    const gluecron = fakeGluecron();
    await sweep(sql, { fetch, gluecron });
    const { delivered } = await sweep(sql, { fetch, gluecron, now: new Date('2026-10-09T12:40:00Z') });
    assert.equal(fetch.calls, 1);
    assert.equal(sql.state.healLog.length, 1);
    assert.equal(sql.state.usage.length, 1);
    const acts = actionsOf(sql);
    assert.deepEqual(acts.map((a) => [a.action_id, a.status]), [['fixer', 'done'], ['fixer', 'skipped'], ['escalate', 'done']]);
    assert.match(acts[1].detail.reason, /already treated: proposed/);
    assert.equal(acts[1].detail.proposalUrl, 'https://gluecron.com/ccantynz/gatetest/pulls/78');
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /pulls\/78/);
    assert.equal(gluecron.calls.filter((c) => c.name === 'openPullRequest').length, 1);
  });

  it('a new failing run (new id) on a later sweep → a second row, a second proposal', async () => {
    const sql = arm(withQueue(makeMockSql()));
    const fetch = modelFetch(reply(GOOD_PATCH));
    const gluecron = fakeGluecron();
    await sweep(sql, { fetch, gluecron });
    const later = fakeGluecron({ runs: [restRun(2783, { id: 'run-id-2783' })], logs: logsAnswer({ runId: 'run-id-2783', runNumber: 2783 }) });
    await sweep(sql, { fetch, gluecron: later, now: new Date('2026-10-09T12:40:00Z') });
    assert.equal(fetch.calls, 2);
    assert.deepEqual(sql.state.healLog.map((r) => [r.kind, r.source_id, r.status]), [['ci', RUN_ID, 'proposed'], ['ci', 'run-id-2783', 'proposed']]);
  });

  it('per-sweep cap = 1: the fixer treats only the run the probe named — a seeded observed ci backlog is never drained', async () => {
    assert.equal(budget.FIXER_MAX_PER_SWEEP, 1);
    const sql = arm(withQueue(makeMockSql(), { healLog: [ciRow(1), ciRow(2)] }));
    const fetch = modelFetch(reply(GOOD_PATCH));
    const gluecron = fakeGluecron();
    await sweep(sql, { fetch, gluecron });
    assert.equal(fetch.calls, 1);
    assert.deepEqual(sql.state.healLog.map((r) => [r.source_id, r.status]), [['older-run-1', 'observed'], ['older-run-2', 'observed'], [RUN_ID, 'proposed']]);
    assert.equal(actionsOf(sql)[0].detail.taken, 1);
  });

  it('kind isolation: a sentry row is never taken by the fixer, and a ci row never reds errors:production nor reaches the surgeon', async () => {
    const sql = arm(arm(withQueue(makeMockSql(), { healLog: [sentryRow(1), ciRow(2)] })), medicStore.CONTROL_SURGEON);
    const fetch = modelFetch(reply(GOOD_PATCH));
    const gluecron = fakeGluecron();
    await sweep(sql, { fetch, gluecron });
    // the surgeon took the sentry row (one call), the fixer took the probe's run (one call); the seeded ci row is untouched
    assert.equal(fetch.calls, 2);
    assert.deepEqual(sql.state.healLog.map((r) => [r.kind, r.status]), [['sentry', 'proposed'], ['ci', 'observed'], ['ci', 'proposed']]);
    assert.deepEqual(sql.state.usage.map((u) => u.suite), [budget.SURGEON_ROUTE, budget.FIXER_ROUTE]);
    const surgeon = actionsOf(sql, 'errors:production');
    assert.deepEqual(surgeon.map((a) => [a.action_id, a.status]), [['surgeon', 'done']]);
    assert.equal(surgeon[0].detail.taken, 1, 'the surgeon never saw the ci row');
  });

  it('control for kind isolation: with only a ci observed row, errors:production is pass and the surgeon never runs', async () => {
    const sql = arm(withQueue(makeMockSql(), { healLog: [ciRow(1)] }), medicStore.CONTROL_SURGEON);
    const fetch = modelFetch(reply(GOOD_PATCH));
    await sweep(sql, { fetch, gluecron: fakeGluecron() });
    assert.equal(sql.state.board.get('errors:production').status, 'pass');
    assert.equal(actionsOf(sql, 'errors:production').length, 0);
    assert.equal(fetch.calls, 0, 'fixer off, surgeon has nothing: no spend');
  });

  it('heal store: listObserved and observedSummary take a kind and filter on it; an unknown kind refuses', async () => {
    const sql = withQueue(makeMockSql(), { healLog: [sentryRow(1), ciRow(2)] });
    assert.deepEqual((await healStore.listObserved(sql, { limit: 5, kind: 'sentry' })).map((r) => r.kind), ['sentry']);
    assert.deepEqual((await healStore.listObserved(sql, { limit: 5, kind: 'ci' })).map((r) => [r.kind, r.sourceId]), [['ci', 'older-run-2']]);
    assert.equal((await healStore.observedSummary(sql, { kind: 'ci' })).observed, 1);
    await assert.rejects(healStore.listObserved(sql, { limit: 5 }), /kind/);
    await assert.rejects(healStore.listObserved(sql, { limit: 5, kind: 'github' }), /kind/);
    assert.deepEqual([...healStore.HEAL_KINDS], ['sentry', 'ci']);
  });

  it('heal store: observeCiRun is idempotent on (ci, run id) and reports the existing row\'s status; a sentry row with the same source id is a different key', async () => {
    const sql = withQueue(makeMockSql(), { healLog: [{ ...sentryRow(1), sentry_id: 'shared-id', source_id: 'shared-id' }] });
    const first = await healStore.observeCiRun(sql, { runId: 'shared-id', runNumber: 1, repoName: 'o/r', target: { runId: 'shared-id' } }, { now: new Date('2026-10-09T12:00:00Z') });
    assert.equal(first.created, true);
    const second = await healStore.observeCiRun(sql, { runId: 'shared-id', runNumber: 1, repoName: 'o/r', target: { runId: 'shared-id' } }, { now: new Date('2026-10-09T12:00:00Z') });
    assert.equal(second.created, false);
    assert.equal(second.id, first.id);
    assert.equal(second.status, 'observed');
    assert.equal(sql.state.healLog.length, 2);
    assert.deepEqual(sql.state.healLog.map((r) => r.kind), ['sentry', 'ci']);
  });

  it('heal store migration: kind and source_id are ADDED (never the CREATE edited), now by the migration runner (ADR-003): the store issues no DDL and the baseline carries the same statements', async () => {
    const statements = [];
    async function recorder(strings) { statements.push(strings.join('$').replace(/\s+/g, ' ').trim()); return []; }
    await healStore.ensureHealLogTable(recorder);
    assert.ok(!statements.some((s) => /^(CREATE|ALTER|UPDATE)\b/i.test(s)), `the store ran DDL or a backfill: ${statements.join('\n')}`);
    assert.doesNotMatch(fs.readFileSync(require.resolve('../website/app/lib/heal/store'), 'utf8'), /CREATE\s+(UNIQUE\s+)?(TABLE|INDEX)/i);
    const statementsInBaseline = fs.readFileSync(path.join(ROOT, 'website/migrations/schema/0001_baseline.sql'), 'utf8').replace(/\s+/g, ' ');
    assert.ok(/ALTER TABLE heal_log ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'sentry'/.test(statementsInBaseline));
    assert.ok(/ALTER TABLE heal_log ADD COLUMN IF NOT EXISTS source_id TEXT/.test(statementsInBaseline));
    assert.ok(/CREATE INDEX IF NOT EXISTS \w+ ON heal_log \(kind, source_id\)/.test(statementsInBaseline));
  });

  it('heal store: a schema that is behind or an unreadable ledger throws schema_not_checked and issues no statement (control: current proceeds)', async () => {
    let seen = 0;
    async function counted() { seen += 1; return []; }
    ledger.at(0);
    await assert.rejects(() => healStore.ensureHealLogTable(counted), (e) => e.code === 'schema_not_checked' && /schema at 0, needs 1/.test(e.message));
    ledger.unreadable();
    await assert.rejects(() => healStore.ensureHealLogTable(counted), /ledger unreadable/);
    assert.equal(seen, 0);
    ledger.at(1);
    assert.equal((await healStore.ensureHealLogTable(counted)).uniqueIndex, 'ensured');
    assert.equal(seen, 1, 'current schema: exactly the one duplicate measurement');
  });

  it('D1: a usage_events INSERT the ledger refuses → the row is finished honestly, the action fails ledgerWriteFailed, a human is paged', async () => {
    const inner = arm(withQueue(makeMockSql()));
    async function refusingInserts(strings, ...values) {
      if (strings.join(' ').replace(/\s+/g, ' ').toLowerCase().startsWith('insert into usage_events')) throw new Error('usage_events insert refused');
      return inner(strings, ...values);
    }
    refusingInserts.state = inner.state;
    const fetch = modelFetch(reply(GOOD_PATCH));
    const warn = console.warn;
    console.warn = () => {};
    let out;
    try {
      out = await sweep(refusingInserts, { fetch, gluecron: fakeGluecron() });
    } finally {
      console.warn = warn;
    }
    assert.equal(fetch.calls, 1);
    assert.equal(inner.state.usage.length, 0);
    assert.equal(inner.state.healLog[0].status, 'proposed', 'the row whose tokens are spent is finished honestly');
    const [fixer, escalate] = actionsOf(refusingInserts);
    assert.equal(fixer.status, 'failed');
    assert.equal(fixer.detail.ledgerWriteFailed, true);
    assert.equal(fixer.detail.rows[0].ledgerRecorded, false);
    assert.match(fixer.detail.reason, /spend could not be booked/);
    assert.equal(escalate.status, 'done');
    assert.equal(out.delivered.length, 1);
    assert.match(out.delivered[0].text, /ledgerWriteFailed":true/);
  });

  it('note 4: a heal_log write that throws → row failed "heal store write failed", action failed storeWriteFailed, a human is paged', async () => {
    const inner = arm(withQueue(makeMockSql()));
    async function flakyStore(strings, ...values) {
      const text = strings.join(' ').replace(/\s+/g, ' ').toLowerCase();
      if (text.includes("set status = 'proposed'")) throw new Error('heal_log is read-only right now');
      return inner(strings, ...values);
    }
    flakyStore.state = inner.state;
    const fetch = modelFetch(reply(GOOD_PATCH));
    const { delivered } = await sweep(flakyStore, { fetch, gluecron: fakeGluecron() });
    assert.equal(fetch.calls, 1);
    assert.equal(inner.state.healLog[0].status, 'failed');
    assert.match(inner.state.healLog[0].failure_reason, /^heal store write failed: heal_log is read-only/);
    const [fixer, escalate] = actionsOf(flakyStore);
    assert.equal(fixer.status, 'failed');
    assert.equal(fixer.detail.storeWriteFailed, true);
    assert.equal(escalate.status, 'done');
    assert.equal(delivered.length, 1);
  });

  it('log names only refused paths and the model names a denylisted FILE → row failed "file path not allowed", NO fetchBlob, nothing written to the host; the page carries the diagnosis', async () => {
    const sql = arm(withQueue(makeMockSql()));
    const logs = logsAnswer();
    logs.data.jobs[0].logs = 'error at website/package.json:3\n  at tests/x.test.js:1:1\n[exit 1]';
    const fetch = modelFetch(reply(GOOD_PATCH, { file: 'website/package.json' }));
    const gluecron = fakeGluecron({ logs });
    const { delivered } = await sweep(sql, { fetch, gluecron });
    assert.equal(fetch.calls, 1, 'the diagnosis still runs (without source) so the page carries it');
    const row = sql.state.healLog[0];
    assert.equal(row.status, 'failed');
    assert.match(row.failure_reason, /^file path not allowed: package manifest/);
    // the workflow definitions themselves are refused one rule earlier (outside website/ and src/)
    const { repoPathFor } = require('../website/app/lib/heal/repo-path');
    assert.match(repoPathFor('.gluecron/workflows/ci.yml').reason, /^file path not safe: outside website\/ or src\//);
    assert.match(repoPathFor('website/.gluecron/workflows/ci.yml').reason, /^file path not allowed: CI workflow definitions/);
    assert.match(repoPathFor('website/app/lib/gluecron-client.ts').reason, /^file path not allowed: .*opens the surgeon/);
    assert.equal(row.diagnosis, DIAGNOSIS);
    const names = gluecron.calls.map((c) => c.name);
    assert.ok(!names.includes('fetchBlob'), 'no host read for a refused path');
    assert.ok(!names.includes('createBranch') && !names.includes('upsertFile') && !names.includes('openPullRequest'));
    assert.deepEqual(actionsOf(sql).map((a) => [a.action_id, a.status]), [['fixer', 'failed'], ['escalate', 'done']]);
    assert.equal(delivered.length, 1);
    assert.ok(delivered[0].text.includes(DIAGNOSIS));
    assert.match(delivered[0].text, /file path not allowed/);
  });

  it('the model names an unsafe FILE (../) → failed "file path not safe"; names no FILE with no sourced file → failed "names no file"', async () => {
    const sqlA = arm(withQueue(makeMockSql()));
    const logsNoFiles = logsAnswer();
    logsNoFiles.data.jobs[0].logs = 'something broke\n[exit 1]';
    const gluecronA = fakeGluecron({ logs: logsNoFiles });
    await sweep(sqlA, { fetch: modelFetch(reply(GOOD_PATCH, { file: '../../etc/passwd' })), gluecron: gluecronA });
    assert.equal(sqlA.state.healLog[0].status, 'failed');
    assert.match(sqlA.state.healLog[0].failure_reason, /^file path not safe: /);
    assert.doesNotMatch(sqlA.state.healLog[0].failure_reason, /passwd/, 'a refusal never echoes the raw path');
    assert.ok(!gluecronA.calls.some((c) => c.name === 'fetchBlob'));

    const sqlB = arm(withQueue(makeMockSql()));
    await sweep(sqlB, { fetch: modelFetch(reply(GOOD_PATCH, { file: null })), gluecron: fakeGluecron({ logs: logsNoFiles }) });
    assert.equal(sqlB.state.healLog[0].status, 'failed');
    assert.match(sqlB.state.healLog[0].failure_reason, /the diagnosis names no file/);
  });

  it('the model names a different safe FILE than the one sourced from the log → that file is fetched and the patch applied there', async () => {
    const OTHER = 'src/core/other.js';
    const otherPatch = GOOD_PATCH.split(FILE_PATH).join(OTHER);
    const sql = arm(withQueue(makeMockSql()));
    const gluecron = fakeGluecron({ files: { [FILE_PATH]: FILE, [OTHER]: FILE } });
    await sweep(sql, { fetch: modelFetch(reply(otherPatch, { file: OTHER })), gluecron });
    assert.equal(sql.state.healLog[0].status, 'proposed');
    assert.equal(sql.state.healLog[0].file_path, OTHER);
    assert.deepEqual(gluecron.calls.filter((c) => c.name === 'fetchBlob').map((c) => c.args[2]), [FILE_PATH, OTHER]);
    assert.equal(gluecron.calls.find((c) => c.name === 'upsertFile').args[2], OTHER);
  });

  it('run logs not readable (ZIP body / HTTP 404) → row failed, NO model call, a human is paged', async () => {
    for (const logs of [{ status: 200, data: { raw: 'PK\u0003\u0004' } }, { status: 404, data: { error: 'no such run' } }]) {
      const sql = arm(withQueue(makeMockSql()));
      const fetch = modelFetch(reply(GOOD_PATCH));
      const { delivered } = await sweep(sql, { fetch, gluecron: fakeGluecron({ logs }) });
      assert.equal(fetch.calls, 0, 'nothing to diagnose on — nothing spent');
      assert.equal(sql.state.healLog[0].status, 'failed');
      assert.match(sql.state.healLog[0].failure_reason, /run logs not readable/);
      assert.equal(sql.state.usage.length, 0);
      assert.deepEqual(actionsOf(sql).map((a) => [a.action_id, a.status]), [['fixer', 'failed'], ['escalate', 'done']]);
      assert.equal(delivered.length, 1);
    }
  });

  it('a git host client that cannot read run logs → row failed with that reason, no model call', async () => {
    const sql = arm(withQueue(makeMockSql()));
    const gluecron = fakeGluecron();
    delete gluecron.fetchWorkflowRunLogs;
    const fetch = modelFetch(reply(GOOD_PATCH));
    await sweep(sql, { fetch, gluecron });
    assert.equal(fetch.calls, 0);
    assert.equal(sql.state.healLog[0].status, 'failed');
    assert.match(sql.state.healLog[0].failure_reason, /cannot read run logs/);
  });

  it('a patch that does not apply → row failed with the reason, the diagnosis stays, the spend is booked, nothing written to the host', async () => {
    const sql = arm(withQueue(makeMockSql()));
    const fetch = modelFetch(reply(BAD_PATCH));
    const gluecron = fakeGluecron();
    const { delivered } = await sweep(sql, { fetch, gluecron });
    assert.equal(fetch.calls, 1);
    const row = sql.state.healLog[0];
    assert.equal(row.status, 'failed');
    assert.match(row.failure_reason, /patch did not apply: hunk 1: context does not match/);
    assert.equal(row.diagnosis, DIAGNOSIS);
    assert.equal(sql.state.usage.length, 1);
    const names = gluecron.calls.map((c) => c.name);
    assert.ok(!names.includes('createBranch') && !names.includes('openPullRequest'));
    assert.deepEqual(actionsOf(sql).map((a) => [a.action_id, a.status]), [['fixer', 'failed'], ['escalate', 'done']]);
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /patch did not apply/);
  });

  it('a log longer than the cap reaches the model cut to LOG_TAIL_MAX_CHARS from the end', async () => {
    const sql = arm(withQueue(makeMockSql()));
    const logs = logsAnswer();
    const filler = Array.from({ length: 4000 }, (_, i) => `noise line ${i} ${'y'.repeat(30)}`).join('\n');
    logs.data.jobs[0].logs = `${filler}\n${LOG}`;
    const fetch = modelFetch(reply(GOOD_PATCH));
    await sweep(sql, { fetch, gluecron: fakeGluecron({ logs }) });
    const prompt = fetch.bodies[0].messages[0].content;
    const wrapped = /<untrusted_ci_log_[0-9a-f]{24}>\n([\s\S]*?)\n<\/untrusted_ci_log_[0-9a-f]{24}>/.exec(prompt);
    assert.ok(wrapped, 'the log is wrapped as untrusted');
    assert.ok(wrapped[1].length <= ciLog.LOG_TAIL_MAX_CHARS, `prompt log ${wrapped[1].length} > cap`);
    assert.ok(wrapped[1].includes('[exit 1 in 1234ms]'), 'the end of the log is kept');
    assert.ok(!wrapped[1].includes('noise line 0 '), 'the start is what is dropped');
  });
});

describe('diagnose.js — the CI diagnosis shares the surgeon\'s model path', () => {
  it('parseDiagnosis reads an optional FILE line; a Sentry reply without one still parses', () => {
    const withFile = diagnose.parseDiagnosis(reply(GOOD_PATCH));
    assert.equal(withFile.file, FILE_PATH);
    assert.equal(withFile.patch, GOOD_PATCH);
    assert.equal(withFile.confidence, 'HIGH');
    const without = diagnose.parseDiagnosis(reply(GOOD_PATCH, { file: null }));
    assert.equal(without.file, '');
    assert.equal(without.diagnosis, DIAGNOSIS);
    assert.equal(diagnose.parseDiagnosis('DIAGNOSIS: x\nFILE: `src/a.js`\nCONFIDENCE: LOW').file, 'src/a.js', 'backticks stripped');
  });

  it('diagnoseCiFailure: no key → ok false and zero tokens, no call; a model answer → one call, the usage block booked', async () => {
    const ci = { workflow: GLUECRON_MERGE_GATE.name, runNumber: 1, sha: SHA, failedSteps: ['gate / x'], logTail: 'boom' };
    const noKey = await diagnose.diagnoseCiFailure(ci, { fetch: async () => { throw new Error('must not call'); }, env: {} });
    assert.equal(noKey.ok, false);
    assert.equal(noKey.inputTokens, 0);
    const fetch = modelFetch(reply(GOOD_PATCH), { inputTokens: 7, outputTokens: 3 });
    const out = await diagnose.diagnoseCiFailure(ci, { fetch, env: { ANTHROPIC_API_KEY: 'sk-ant-fixture-not-a-key' }, source: null }); // gluecron:allow-secret
    assert.equal(out.ok, true);
    assert.equal(out.file, FILE_PATH);
    assert.equal(out.inputTokens, 7);
    assert.equal(out.outputTokens, 3);
    assert.equal(out.model, CHEAP_MODEL);
    assert.equal(fetch.calls, 1);
    const init = fetch.bodies[0];
    assert.equal(init.model, CHEAP_MODEL);
  });

  it('one model path: diagnoseWithClaude and diagnoseCiFailure both go through askModel (source pin)', () => {
    const src = read('website/app/lib/heal/diagnose.js');
    assert.equal((src.match(/\bcallModel\(/g) || []).length, 1, 'exactly one canonical ai-gateway call');
    assert.equal((src.match(/'x-api-key'/g) || []).length, 0, 'API key is attached only inside canonical ai-gateway');
    assert.match(src, /async function askModel\(/);
  });
});

describe('source-level invariants — the fixer never merges, never dispatches, never names a model or a price', () => {
  const code = (rel) => read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split(/\r?\n/)
    .filter((l) => !/^\s*\/\//.test(l))
    .join('\n');

  it('control: the merge-call walk in tests/medic-surgeon.test.js sees the fixer, the shared proposer and the CI modules', () => {
    const DIRS = ['website/app/lib/medic', 'website/app/lib/heal'];
    const files = DIRS.flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => f.endsWith('.js')).map((f) => `${d}/${f}`));
    for (const rel of ['website/app/lib/medic/fixer.js', 'website/app/lib/medic/propose.js', 'website/app/lib/heal/ci-run.js', 'website/app/lib/heal/ci-log.js']) {
      assert.ok(files.includes(rel), rel);
    }
  });

  it('propose.js is the ONE place a pull request is opened, and it is a draft; surgeon.js and fixer.js never call openPullRequest themselves', () => {
    const propose = code('website/app/lib/medic/propose.js');
    assert.match(propose, /openPullRequest\([\s\S]*?\{ draft: true \}/);
    assert.equal((propose.match(/openPullRequest\(/g) || []).length, 1);
    for (const rel of ['website/app/lib/medic/surgeon.js', 'website/app/lib/medic/fixer.js']) {
      assert.doesNotMatch(code(rel), /openPullRequest\(|createBranch\(|upsertFile\(/, `${rel} proposes through propose.js only`);
    }
  });

  it('neither rung names a dispatch, cancel, rerun or workflow-trigger endpoint; the fixer never writes to main', () => {
    const FORBIDDEN = /\/dispatches\b|dispatchWorkflow|trigger_workflow|triggerWorkflow|\/cancel\b|cancelWorkflowRun|cancel_workflow|\/rerun\b|rerunFailedJobs|rerun_failed|refs\/heads\/main/;
    for (const rel of ['website/app/lib/medic/fixer.js', 'website/app/lib/medic/propose.js', 'website/app/lib/medic/cases.js', 'website/app/lib/heal/ci-run.js', 'website/app/lib/heal/ci-log.js']) {
      const hits = code(rel).split('\n').filter((l) => FORBIDDEN.test(l));
      assert.deepEqual(hits, [], rel);
    }
    for (const line of ["post('/api/v2/repos/o/r/actions/workflows/ci.yml/dispatches')", 'await client.dispatchWorkflow(x)', "mcp.call('trigger_workflow')", 'await cancelWorkflowRun(id)', "post('/actions/runs/1/rerun')"]) {
      assert.match(line, FORBIDDEN, line);
    }
  });

  it('the new client functions are GET-only and Gluecron-only (no GitHub fallback, no token in a URL)', () => {
    const src = read('website/app/lib/gluecron-client.ts');
    for (const name of ['listWorkflowRuns', 'fetchWorkflowRunLogs']) {
      const start = src.indexOf(`export async function ${name}(`);
      assert.ok(start > 0, `${name} exported`);
      const end = src.indexOf('\nexport ', start + 1);
      const body = src.slice(start, end < 0 ? undefined : end);
      assert.match(body, /gluecronApi\(\s*"GET"/);
      assert.doesNotMatch(body, /"POST"|"PUT"|"PATCH"|"DELETE"|api\.github\.com|fetchWithTimeout|\/merge\b|\/dispatches\b|\/cancel\b|\/rerun\b/);
      assert.doesNotMatch(body, /token=|access_token/, 'the token travels in the Authorization header gluecronApi sets, never in a URL');
    }
  });

  it('fixer.js takes its budget from budget.js and its model path from heal/diagnose.js — no USD, no model literal, no per-sweep literal', () => {
    const src = code('website/app/lib/medic/fixer.js');
    assert.doesNotMatch(src, /["']claude-[a-z0-9.-]+["']/);
    assert.doesNotMatch(src, /\$\d|USD|usd:\s*\d/);
    assert.match(src, /budget\.FIXER_MAX_PER_SWEEP/);
    assert.match(src, /budget\.FIXER_ROUTE/);
    assert.match(src, /control: CONTROL_FIXER|control: medicStore\.CONTROL_FIXER|control: store\.CONTROL_FIXER/);
  });

  it('budget.js: the per-sweep cap of the fixer is one named constant equal to 1, documented as a count', () => {
    const src = read('website/app/lib/medic/budget.js');
    assert.match(src, /^const FIXER_MAX_PER_SWEEP = 1;/m);
  });

  it('the status route exposes the fixer control beside autopilot and surgeon', () => {
    const src = read('website/app/api/medic/status/route.ts');
    assert.match(src, /fixerEnabled\(sql\)/);
    assert.match(src, /\bfixer,\n/);
  });

  it('the watchdog tick hands the fixer its two read-only client functions', () => {
    const src = read('website/app/api/watches/tick/route.ts');
    assert.match(src, /listWorkflowRuns,\n/);
    assert.match(src, /fetchWorkflowRunLogs,\n/);
  });

  it('MEDIC.md documents the case, the rung, its control and the heal_log kind/source_id rule', () => {
    const doc = read('docs/ops/MEDIC.md');
    assert.match(doc, /`ci:main-red`/);
    assert.match(doc, /medic_controls.*`fixer`/s);
    assert.match(doc, /source_id/);
    assert.match(doc, /medic:fixer/);
    assert.match(doc, /medic\/fixer\//);
    assert.doesNotMatch(doc, /fixer rung[^\n]*not built yet|Not built yet:\*\* the fixer/);
  });
});

// =============================================================================
// Follow-ups from the adversarial review of PR 6965 (comment 04c91058):
//   H1  redaction — a secret in the log tail, in a failed step's name, or
//       echoed by the model never lands in heal_log, the PR, the commit, the
//       branch, medic_actions or the email; a clean log is byte-identical
//   N4  one step-label helper for the title / commit / branch slug
//   H3  `run logs not readable` is re-treatable; every other failure is final
//   H2  the (kind, source_id) unique index, created only when the legacy rows
//       carry no duplicate key; a unique-violation race reads as "exists"
// =============================================================================

describe('fixer follow-ups (review 04c91058)', () => {
  const KEY = `sk-${'a1'.repeat(24)}`; // built at run time: never a literal credential in the tree
  const PAT = `ghp_${'B2c3'.repeat(9)}`;
  const SECRET_RE = new RegExp(`${KEY}|${PAT}|${KEY.slice(0, 20)}|${PAT.slice(0, 12)}`);
  const SECRET_LOG = `${LOG}\nAuthorization: Bearer ${KEY}\nusing token ${PAT}\n[exit 1 in 1234ms]`;

  function secretLogs() {
    const logs = logsAnswer();
    logs.data.jobs[0].logs = SECRET_LOG;
    logs.data.failedSteps = [`gate / Deploy with ${PAT}`];
    logs.data.jobs[0].steps[1].name = `Deploy with ${PAT}`;
    return logs;
  }

  it('H1: a secret in the log, in the step name and echoed by the model reaches neither the prompt, heal_log, the PR, the commit, the branch, the action detail nor the email', async () => {
    const echo = `DIAGNOSIS: the key ${KEY} is hardcoded and the token ${PAT} is stale.\nFILE: ${FILE_PATH}\nPATCH:\n\`\`\`diff\n${BAD_PATCH}\n\`\`\`\nCONFIDENCE: HIGH`;
    const sql = arm(withQueue(makeMockSql()));
    const fetch = modelFetch(echo);
    const gluecron = fakeGluecron({ logs: secretLogs() });
    const { delivered } = await sweep(sql, { fetch, gluecron });
    assert.equal(fetch.calls, 1);
    const prompt = fetch.bodies[0].messages[0].content;
    assert.doesNotMatch(prompt, SECRET_RE, 'redacted BEFORE the model sees the log');
    assert.match(prompt, /\[REDACTED /);
    assert.doesNotMatch(JSON.stringify(sql.state.healLog), SECRET_RE, 'heal_log');
    assert.match(sql.state.healLog[0].diagnosis, /\[REDACTED /);
    assert.doesNotMatch(JSON.stringify(sql.state.actions), SECRET_RE, 'medic_actions');
    assert.equal(delivered.length, 1, 'the bad patch pages');
    assert.doesNotMatch(delivered[0].text + delivered[0].subject, SECRET_RE, 'email');
    assert.match(delivered[0].text, /\[REDACTED /);
  });

  it('H1 + N4: with a good patch the PR title, body, commit message and branch carry no secret, one line, capped', async () => {
    const sql = arm(withQueue(makeMockSql()));
    const logs = secretLogs();
    const longStep = `Deploy with ${PAT}\nthen ${'x'.repeat(200)}`;
    logs.data.failedSteps = [`gate / ${longStep}`];
    const fetch = modelFetch(reply(GOOD_PATCH));
    const gluecron = fakeGluecron({ logs });
    await sweep(sql, { fetch, gluecron });
    const pr = gluecron.calls.find((c) => c.name === 'openPullRequest');
    assert.ok(pr, 'proposed');
    for (const [what, text] of [['title', pr.args[2]], ['body', pr.args[3]], ['branch', pr.args[4]], ['commit', gluecron.calls.find((c) => c.name === 'upsertFile').args[4]]]) {
      assert.doesNotMatch(text, SECRET_RE, what);
    }
    assert.doesNotMatch(pr.args[2], /\n/, 'the title is one line');
    assert.ok(pr.args[2].length <= 120, `title ${pr.args[2].length} chars`);
    assert.match(pr.args[2], /^medic\(fixer\): Deploy with \[REDACTED GitHub PAT\]/);
    assert.match(pr.args[4], /^medic\/fixer\/2782-deploy-with-redacted-github-pat/);
    assert.ok(pr.args[4].length <= 'medic/fixer/2782-'.length + 40);
    assert.doesNotMatch(JSON.stringify(sql.state.healLog), SECRET_RE);
  });

  it('H1 control: a clean log reaches the model byte-identical and the title is the plain step name', async () => {
    const sql = arm(withQueue(makeMockSql()));
    const fetch = modelFetch(reply(GOOD_PATCH));
    const gluecron = fakeGluecron();
    await sweep(sql, { fetch, gluecron });
    const prompt = fetch.bodies[0].messages[0].content;
    const wrapped = /<untrusted_ci_log_[0-9a-f]{24}>\n([\s\S]*?)\n<\/untrusted_ci_log_[0-9a-f]{24}>/.exec(prompt);
    assert.equal(wrapped[1], ciLog.stripAnsi(LOG), 'nothing but ANSI removed');
    assert.doesNotMatch(prompt, /\[REDACTED /);
    const pr = gluecron.calls.find((c) => c.name === 'openPullRequest');
    assert.equal(pr.args[2], 'medic(fixer): All tests pass red on main (run 2782)');
    assert.equal(sql.state.healLog[0].diagnosis, DIAGNOSIS);
  });

  it('N4: stepLabel is the one helper — strips the job prefix, control characters and newlines, redacts, caps', () => {
    const { stepLabel, STEP_LABEL_MAX_CHARS } = require('../website/app/lib/medic/fixer');
    assert.equal(stepLabel('gate / All tests pass'), 'All tests pass');
    assert.equal(stepLabel('All tests pass'), 'All tests pass');
    assert.equal(stepLabel('gate / a\nb\t c\x1b[31m d'), 'a b c d');
    assert.equal(stepLabel(`gate / Deploy with ${PAT}`), 'Deploy with [REDACTED GitHub PAT]');
    assert.equal(stepLabel('gate / ' + 'y'.repeat(300)).length, STEP_LABEL_MAX_CHARS);
    assert.equal(stepLabel(''), 'merge gate');
    assert.equal(stepLabel(undefined), 'merge gate');
    const src = fs.readFileSync(path.join(ROOT, 'website/app/lib/medic/fixer.js'), 'utf8');
    assert.equal((src.match(/replace\(\/\^\[\^\/\]\*\\\/\\s\*\/, ''\)/g) || []).length, 1, 'the job-prefix strip lives once, inside stepLabel');
  });

  it('H1: diagnoseCiFailure and diagnoseWithClaude both redact the diagnosis the model returns (one parsedOrRefused)', async () => {
    const echo = `DIAGNOSIS: leaked ${KEY}\nFILE: ${FILE_PATH}\nPATCH:\n\`\`\`diff\n${GOOD_PATCH}\n\`\`\`\nCONFIDENCE: LOW`;
    const env = { ANTHROPIC_API_KEY: 'sk-ant-fixture-not-a-key' }; // gluecron:allow-secret
    const ci = await diagnose.diagnoseCiFailure({ workflow: 'x', runNumber: 1, sha: SHA, failedSteps: [], logTail: 'boom' }, { fetch: modelFetch(echo), env });
    assert.equal(ci.ok, true);
    assert.doesNotMatch(ci.diagnosis, SECRET_RE);
    assert.match(ci.diagnosis, /\[REDACTED OpenAI\/Stripe Key\]/);
    const sentry = await diagnose.diagnoseWithClaude({ errorType: 'E', message: 'm', file: FILE_PATH, functionName: 'f', frames: [] }, { fetch: modelFetch(echo), env });
    assert.doesNotMatch(sentry.diagnosis, SECRET_RE);
    const src = fs.readFileSync(path.join(ROOT, 'website/app/lib/heal/diagnose.js'), 'utf8');
    assert.equal((src.match(/redactSecrets\(/g) || []).length, 1, 'one redaction site in diagnose.js, in parsedOrRefused');
  });

  it('H3: a row failed "run logs not readable" is re-treated on the next sweep — readable logs then → proposed, same row, one call in all', async () => {
    const sql = arm(withQueue(makeMockSql()));
    const fetch = modelFetch(reply(GOOD_PATCH));
    const first = fakeGluecron({ logs: { status: 404, data: { error: 'no such run' } } });
    const { delivered } = await sweep(sql, { fetch, gluecron: first });
    assert.equal(fetch.calls, 0);
    assert.equal(sql.state.healLog[0].status, 'failed');
    assert.match(sql.state.healLog[0].failure_reason, /^run logs not readable: HTTP 404/);
    const second = fakeGluecron();
    const retry = await sweep(sql, { fetch, gluecron: second, now: new Date('2026-10-09T12:40:00Z') });
    assert.equal(fetch.calls, 1, 'the retry is the first and only spend');
    assert.equal(sql.state.healLog.length, 1, 'the same row');
    assert.equal(sql.state.healLog[0].status, 'proposed');
    assert.equal(sql.state.healLog[0].proposal_url, 'https://gluecron.com/ccantynz/gatetest/pulls/78');
    const acts = actionsOf(sql);
    assert.deepEqual(acts.map((a) => [a.action_id, a.status]), [['fixer', 'failed'], ['escalate', 'done'], ['fixer', 'done']]);
    assert.match(acts[2].detail.reason, /draft PR proposed/);
    assert.equal(acts[2].detail.retreated, true);
    assert.equal(acts[0].detail.retreated, false, 'control: the first treatment is not a retry');
    assert.equal(delivered.length, 1, 'paged once, for the unreadable logs');
    assert.equal(retry.delivered.length, 0, 'the retry proposed, so it did not page');
  });

  it('H3 control: a failed row with any other reason stays final — skipped "already treated", no second call', async () => {
    const sql = arm(withQueue(makeMockSql()));
    const bad = modelFetch(reply(BAD_PATCH));
    await sweep(sql, { fetch: bad, gluecron: fakeGluecron() });
    assert.match(sql.state.healLog[0].failure_reason, /^patch did not apply/);
    const good = modelFetch(reply(GOOD_PATCH));
    await sweep(sql, { fetch: good, gluecron: fakeGluecron(), now: new Date('2026-10-09T12:40:00Z') });
    assert.equal(good.calls, 0);
    assert.equal(sql.state.healLog[0].status, 'failed');
    const acts = actionsOf(sql);
    assert.deepEqual(acts.map((a) => [a.action_id, a.status]), [['fixer', 'failed'], ['escalate', 'done'], ['fixer', 'skipped'], ['escalate', 'skipped']]);
    assert.match(acts[2].detail.reason, /already treated: failed \(patch did not apply/);
    assert.equal(acts[3].detail.reason, 'cooldown');
  });

  it('H3: the re-treatable prefix is one constant, used by the reasons and by the retry rule', () => {
    const { REASON_LOGS_UNREADABLE } = require('../website/app/lib/medic/fixer');
    assert.equal(REASON_LOGS_UNREADABLE, 'run logs not readable');
    const src = fs.readFileSync(path.join(ROOT, 'website/app/lib/medic/fixer.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    assert.equal((src.match(/'run logs not readable'/g) || []).length, 1, 'the literal appears once');
  });

  it('H2: the (kind, source_id) unique index is baseline-owned; the store only measures duplicates and says so', async () => {
    async function recorderWith(duplicates) {
      const statements = [];
      async function sql(strings) {
        const text = strings.join('$').replace(/\s+/g, ' ').trim();
        statements.push(text);
        if (/AS duplicates FROM/.test(text)) return [{ duplicates }];
        return [];
      }
      const out = await healStore.ensureHealLogTable(sql);
      return { statements, out };
    }
    const joined = fs.readFileSync(path.join(ROOT, 'website/migrations/schema/0001_baseline.sql'), 'utf8').replace(/\s+/g, ' ');
    assert.match(joined, /CREATE UNIQUE INDEX IF NOT EXISTS idx_heal_log_kind_source_unique ON heal_log \(kind, source_id\) WHERE source_id IS NOT NULL/);
    const clean = await recorderWith(0);
    assert.equal(clean.statements.filter((s) => /CREATE/.test(s)).length, 0, clean.statements.join('\n'));
    assert.equal(clean.out.duplicateKeys, 0);
    assert.equal(clean.out.uniqueIndex, 'ensured');
    const dirty = await recorderWith(2);
    assert.equal(dirty.statements.filter((s) => /CREATE UNIQUE INDEX/.test(s)).length, 0, 'never created over duplicates');
    assert.equal(dirty.out.duplicateKeys, 2);
    assert.match(dirty.out.uniqueIndex, /^skipped: 2 duplicate/);
    // the duplicates query is answered from the rows, not guessed
    assert.ok(clean.statements.some((s) => /SELECT COUNT\(\*\)::int AS duplicates FROM \(SELECT kind, source_id FROM heal_log WHERE source_id IS NOT NULL GROUP BY kind, source_id HAVING COUNT\(\*\) > 1\)/.test(s)));
  });

  it('H2: a duplicates measurement the database refuses never takes the sweep down — reported, not thrown', async () => {
    async function sql(strings) {
      const text = strings.join('$').replace(/\s+/g, ' ');
      if (/AS duplicates FROM/.test(text)) throw new Error('relation "heal_log" is locked');
      return [];
    }
    const out = await healStore.ensureHealLogTable(sql);
    assert.equal(out.duplicateKeys, null);
    assert.match(out.uniqueIndex, /^refused: duplicates not measurable: relation "heal_log" is locked/);
    const sweepSql = withQueue(makeMockSql());
    const summary = await runMedicSweep(healthyDeps(sweepSql));
    assert.equal(summary.ran, true, 'the sweep still runs over the fake (which answers 0 duplicates)');
  });

  it('H2: a unique-violation on the insert (two sweeps racing) reads as the existing row, never a crash and never a second row', async () => {
    const inner = withQueue(makeMockSql(), { healLog: [ciRow(1)] });
    async function racing(strings, ...values) {
      const text = strings.join(' ').replace(/\s+/g, ' ').trim().toLowerCase();
      if (text.startsWith('insert into heal_log')) {
        const err = new Error('duplicate key value violates unique constraint');
        err.code = '23505';
        throw err;
      }
      return inner(strings, ...values);
    }
    racing.state = inner.state;
    const out = await healStore.observeCiRun(racing, { runId: 'older-run-1', repoName: 'o/r', target: {} }, { now: new Date('2026-10-09T12:00:00Z') });
    assert.deepEqual([out.id, out.created, out.status], [1, false, 'observed']);
    assert.equal(inner.state.healLog.length, 1);
    const other = new Error('connection reset');
    async function broken(strings, ...values) {
      if (strings.join(' ').toLowerCase().includes('insert into heal_log')) throw other;
      return inner(strings, ...values);
    }
    await assert.rejects(healStore.observeCiRun(broken, { runId: 'x', repoName: 'o/r', target: {} }), /connection reset/, 'only a unique violation is swallowed');
  });

  it('the medic-deps fake answers the duplicates query from its rows (control for the index tests)', async () => {
    const sql = withQueue(makeMockSql(), { healLog: [ciRow(1), ciRow(1), sentryRow(2)] });
    const out = await healStore.ensureHealLogTable(sql);
    assert.equal(out.duplicateKeys, 1);
    assert.match(out.uniqueIndex, /^skipped/);
    const clean = withQueue(makeMockSql(), { healLog: [ciRow(1), sentryRow(2)] });
    assert.equal((await healStore.ensureHealLogTable(clean)).uniqueIndex, 'ensured');
  });

  it('MEDIC.md documents the redaction rule, the re-treatable reason and the unique index', () => {
    const doc = read('docs/ops/MEDIC.md');
    assert.match(doc, /redactSecrets/);
    assert.match(doc, /run logs not readable/);
    assert.match(doc, /re-treat/);
    assert.match(doc, /unique index/i);
  });
});

// =============================================================================
// Review of PR 6967 (comment 5e02c04d): the index decision reaches the sweep
// summary (note 1); redaction before the tail cap (note 3); no trailing dash
// on a slug (note 6); the doc says what the redactor covers (note 2) and
// what a permanently unreadable run costs (note 5).
// =============================================================================

describe('fixer follow-ups, round two (review 5e02c04d)', () => {
  const KEY = `sk-${'c3'.repeat(24)}`;

  it('note 1: the sweep summary carries ensureHealLogTable\'s index decision — ensured vs skipped are both visible', async () => {
    const clean = withQueue(makeMockSql(), { healLog: [ciRow(1), sentryRow(2)] });
    const a = await runMedicSweep(healthyDeps(clean));
    assert.equal(a.ran, true);
    assert.deepEqual(a.healLog, { duplicateKeys: 0, uniqueIndex: 'ensured' });
    const dirty = withQueue(makeMockSql(), { healLog: [ciRow(1), ciRow(1)] });
    const b = await runMedicSweep(healthyDeps(dirty));
    assert.equal(b.ran, true);
    assert.equal(b.healLog.duplicateKeys, 1);
    assert.match(b.healLog.uniqueIndex, /^skipped: 1 duplicate/);
  });

  it('note 3: a key straddling the tail cut never reaches the prompt — the whole log is redacted, then capped; a clean log keeps the identical tail', async () => {
    const sql = arm(withQueue(makeMockSql()));
    const logs = logsAnswer();
    // The cut lands inside the key: `junk…` fills the log so that only the
    // key's last 40 characters would survive a tail-then-redact order.
    const tailAfterKey = `\n${LOG}`;
    const keepFromKey = 40;
    const junk = 'j'.repeat(ciLog.LOG_TAIL_MAX_CHARS * 2);
    const padding = 'p'.repeat(ciLog.LOG_TAIL_MAX_CHARS - keepFromKey - tailAfterKey.length);
    logs.data.jobs[0].logs = `${junk} ${KEY}${padding}${tailAfterKey}`;
    const fetch = modelFetch(reply(GOOD_PATCH));
    await sweep(sql, { fetch, gluecron: fakeGluecron({ logs }) });
    const prompt = fetch.bodies[0].messages[0].content;
    assert.doesNotMatch(prompt, new RegExp(KEY.slice(-40)), 'no fragment of the key');
    assert.doesNotMatch(prompt, /c3c3c3c3/);
    const wrapped = /<untrusted_ci_log_[0-9a-f]{24}>\n([\s\S]*?)\n<\/untrusted_ci_log_[0-9a-f]{24}>/.exec(prompt);
    assert.ok(wrapped[1].length <= ciLog.LOG_TAIL_MAX_CHARS);
    assert.ok(wrapped[1].includes('[exit 1 in 1234ms]'));
    // control: the same log without the key is cut at the same place
    const sql2 = arm(withQueue(makeMockSql()));
    const clean = logsAnswer();
    clean.data.jobs[0].logs = `${junk} ${'k'.repeat(KEY.length)}${padding}${tailAfterKey}`;
    const fetch2 = modelFetch(reply(GOOD_PATCH));
    await sweep(sql2, { fetch: fetch2, gluecron: fakeGluecron({ logs: clean }) });
    const wrapped2 = /<untrusted_ci_log_[0-9a-f]{24}>\n([\s\S]*?)\n<\/untrusted_ci_log_[0-9a-f]{24}>/.exec(fetch2.bodies[0].messages[0].content);
    assert.equal(wrapped2[1], ciLog.tailOf(ciLog.stripAnsi(clean.data.jobs[0].logs)), 'byte-identical to the plain (ANSI-stripped) tail');
    const src = read('website/app/lib/medic/fixer.js');
    assert.match(src, /ciLog\.tailOf\(redactSecrets\(ciLog\.stripAnsi\(/, 'redact, then cap');
  });

  it('note 6: a slug never ends in a dash — the cut comes before the trim', () => {
    const { slugify, SLUG_MAX_LENGTH } = require('../website/app/lib/medic/propose');
    const label = `${'a'.repeat(SLUG_MAX_LENGTH - 1)} b`; // the cut lands on the separator
    const slug = slugify(label);
    assert.ok(slug.length <= SLUG_MAX_LENGTH);
    assert.doesNotMatch(slug, /-$/);
    assert.equal(slug, 'a'.repeat(SLUG_MAX_LENGTH - 1));
    assert.equal(slugify('  --x--  '), 'x');
    assert.equal(slugify(''), '');
  });

  it('notes 2 and 5: MEDIC.md says the redaction covers the scanner\'s pattern table, names PEM bodies and JWTs as not covered, and prices a permanently unreadable run', () => {
    const doc = read('docs/ops/MEDIC.md');
    assert.match(doc, /buildSecretPatterns/);
    assert.match(doc, /PEM/);
    assert.match(doc, /JWT/);
    assert.match(doc, /not covered|NOT covered/);
    assert.match(doc, /unbounded in time/);
    assert.match(doc, /healLog/);
  });
});
