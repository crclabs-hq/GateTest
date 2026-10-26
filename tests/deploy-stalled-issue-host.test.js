// =============================================================================
// DEPLOY-STALLED-ISSUE ON TWO HOSTS — scripts/ops/deploy-stalled-issue.js
// =============================================================================
// The script now runs from .gluecron/workflows/estate-probe.yml (the Readiness
// steps; readiness-probe.yml until 2026-10-26) as well as
// from GitHub Actions. What must hold, with the control that keeps each rule
// honest (all HTTP is stubbed; no network):
//   - the API base is GITHUB_API_URL when set (Gluecron) and api.github.com when
//     not; the GitHub-only behaviour (label filter, assignee) stays on GitHub
//     and is absent elsewhere, because Gluecron ignores/refuses both;
//   - a listing the host refuses is "not checked", never "no issue is open" —
//     nothing is opened, commented on or closed;
//   - a readiness report the script cannot read, or that has no deploy/fresh
//     verdict, leaves the issue exactly as it is (the GitHub workflow's inline
//     snippet closed it);
//   - a missing token prints NOT CHECKED and touches nothing.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const mod = require('../scripts/ops/deploy-stalled-issue');
const { MARKER, resolveApiBase, stateFromReadiness, unshippedMerges, upsertDeployStalledIssue, lookupOpenIssue, main } = mod;

const ROOT = path.join(__dirname, '..');
const GLUECRON_API = 'https://gluecron.com/api/v3';
const GITHUB_API = 'https://api.github.com';

function makeFetch(responses) {
  const calls = [];
  let i = 0;
  return {
    calls,
    fetchImpl: async (url, init) => {
      calls.push({ url, init: init || {} });
      const r = responses[i++] || { status: 200, body: [] };
      return { status: r.status, json: async () => r.body };
    },
  };
}

const step = (over) => ({ name: 'deploy/fresh', ok: true, severity: 'info', detail: 'commit abc matches expected abc', ...over });
const criticalStep = step({ ok: false, severity: 'critical', detail: 'live commit aaa != expected bbb', commit: 'aaaaaaaaaaaa' });

describe('resolveApiBase: GITHUB_API_URL, else api.github.com', () => {
  it('uses GITHUB_API_URL when the runner sets it (trailing slash trimmed)', () => {
    assert.equal(resolveApiBase({ GITHUB_API_URL: `${GLUECRON_API}/` }), GLUECRON_API);
  });
  it('control: unset, empty or blank falls back to api.github.com', () => {
    assert.equal(resolveApiBase({}), GITHUB_API);
    assert.equal(resolveApiBase({ GITHUB_API_URL: '' }), GITHUB_API);
    assert.equal(resolveApiBase({ GITHUB_API_URL: '   ' }), GITHUB_API);
  });
});

describe('upsert on a Gluecron base vs the GitHub base', () => {
  const opts = { stalled: true, reason: 'r', source: 's', owner: 'ccantynz', repo: 'gatetest', token: 'gcwt_x' };

  it('Gluecron: every call goes to the Gluecron base; no label filter; no owner/collaborator lookup; no assignees', async () => {
    const { fetchImpl, calls } = makeFetch([
      { status: 200, body: [] },          // list
      { status: 201, body: { number: 7 } }, // create
    ]);
    const r = await upsertDeployStalledIssue({ ...opts, fetchImpl, githubApi: GLUECRON_API });
    assert.equal(r.action, 'opened');
    assert.equal(calls.length, 2, 'list + create only: no repo or collaborators lookup');
    for (const c of calls) assert.ok(c.url.startsWith(`${GLUECRON_API}/repos/ccantynz/gatetest/issues`), c.url);
    assert.ok(!/labels=/.test(calls[0].url), 'the label filter would hide an issue Gluecron created unlabelled');
    assert.ok(/state=open/.test(calls[0].url));
    const payload = JSON.parse(calls[1].init.body);
    assert.equal(payload.assignees, undefined);
    assert.deepEqual(payload.labels, ['ops'], 'still sent: attached when the label exists on the host');
    assert.match(calls[1].init.headers.Authorization, /^Bearer gcwt_x$/);
  });

  it('control: GitHub base keeps the label filter, the owner lookup and the assignee', async () => {
    const { fetchImpl, calls } = makeFetch([
      { status: 200, body: [] },
      { status: 200, body: { owner: { login: 'ccantynz-alt', type: 'User' } } },
      { status: 201, body: { number: 8 } },
    ]);
    const r = await upsertDeployStalledIssue({ ...opts, fetchImpl, githubApi: GITHUB_API });
    assert.equal(r.action, 'opened');
    assert.ok(calls[0].url.startsWith(`${GITHUB_API}/repos/`));
    assert.match(calls[0].url, /labels=ops/);
    assert.equal(calls.length, 3);
    assert.deepEqual(JSON.parse(calls[2].init.body).assignees, ['ccantynz-alt']);
  });

  it('Gluecron: an unlabelled issue we opened is found again by its marker (no duplicate on the next tick)', async () => {
    const { fetchImpl, calls } = makeFetch([
      { status: 200, body: [{ number: 7, labels: [], body: `${MARKER}\nopened last tick, no ops label` }] },
      { status: 201, body: {} },
    ]);
    const r = await upsertDeployStalledIssue({ ...opts, fetchImpl, githubApi: GLUECRON_API });
    assert.equal(r.action, 'commented');
    assert.equal(calls.filter((c) => c.init.method === 'POST' && /\/issues$/.test(c.url)).length, 0, 'no second issue');
  });
});

describe('a refused call is not checked, never success', () => {
  for (const [label, api] of [['Gluecron', GLUECRON_API], ['GitHub', GITHUB_API]]) {
    it(`${label}: a refused listing opens, comments and closes nothing (stalled and resolved)`, async () => {
      for (const stalled of [true, false]) {
        const { fetchImpl, calls } = makeFetch([{ status: 403, body: { message: 'refused' } }]);
        const r = await upsertDeployStalledIssue({ stalled, source: 's', owner: 'o', repo: 'r', token: 't', fetchImpl, githubApi: api });
        assert.equal(r.action, 'not_checked');
        assert.match(r.reason, /HTTP 403/);
        assert.equal(calls.length, 1, 'only the listing was attempted');
      }
    });
  }

  it('lookupOpenIssue separates "none open" (ok, null) from "could not list" (not ok)', async () => {
    const none = await lookupOpenIssue({ owner: 'o', repo: 'r', token: 't', fetchImpl: makeFetch([{ status: 200, body: [] }]).fetchImpl });
    assert.deepEqual(none, { ok: true, issue: null });
    const refused = await lookupOpenIssue({ owner: 'o', repo: 'r', token: 't', fetchImpl: makeFetch([{ status: 401, body: {} }]).fetchImpl });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 401);
  });

  it('lookupOpenIssue finds the marker issue behind a full first page, and never calls a full last page "none open"', async () => {
    const filler = (n, from) => Array.from({ length: n }, (_, k) => ({ number: from + k, body: 'unrelated' }));
    const ours = { number: 7, body: `stalled ${MARKER}` };
    const behind = makeFetch([{ status: 200, body: filler(100, 1000) }, { status: 200, body: [...filler(20, 2000), ours] }]);
    const found = await lookupOpenIssue({ owner: 'o', repo: 'r', token: 't', fetchImpl: behind.fetchImpl, labelFilter: false });
    assert.deepEqual(found, { ok: true, issue: ours });
    assert.match(behind.calls[1].url, /page=2/);

    const full = makeFetch(Array.from({ length: 5 }, (_, p) => ({ status: 200, body: filler(100, p * 100) })));
    const unknown = await lookupOpenIssue({ owner: 'o', repo: 'r', token: 't', fetchImpl: full.fetchImpl, labelFilter: false });
    assert.equal(unknown.ok, false, 'five full pages without the marker prove nothing');
    assert.equal(full.calls.length, 5);
  });

  it('a refused comment is reported as an error, not "commented" (and not closed)', async () => {
    const { fetchImpl, calls } = makeFetch([
      { status: 200, body: [{ number: 9, body: `${MARKER}\nx` }] },
      { status: 403, body: {} },
    ]);
    const r = await upsertDeployStalledIssue({ stalled: false, source: 's', owner: 'o', repo: 'r', token: 't', fetchImpl, githubApi: GLUECRON_API });
    assert.equal(r.action, 'error');
    assert.equal(r.status, 403);
    assert.equal(calls.length, 2, 'the close PATCH was not attempted after the refused comment');
  });
});

describe('stateFromReadiness: only a positive reading changes the issue', () => {
  it('critical deploy/fresh -> stalled, with reason and commit', () => {
    const s = stateFromReadiness({ steps: [criticalStep] });
    assert.deepEqual(s, { checked: true, critical: true, reason: criticalStep.detail, commit: 'aaaaaaaaaaaa' });
  });
  it('control: passing deploy/fresh -> resolved; a WARNING-only failure also resolves (the original rule)', () => {
    assert.equal(stateFromReadiness({ steps: [step()] }).critical, false);
    assert.equal(stateFromReadiness({ steps: [step({ ok: false, severity: 'warning' })] }).critical, false);
    assert.equal(stateFromReadiness({ steps: [step({ ok: false, severity: 'warning' })] }).checked, true);
  });
  it('cannot say -> not checked: no report, no steps, no deploy/fresh, or the step says NOT CHECKED', () => {
    for (const report of [null, undefined, {}, { steps: 'x' }, { steps: [] }]) {
      assert.equal(stateFromReadiness(report).checked, false);
    }
    const unreachable = stateFromReadiness({ steps: [{ name: 'deploy/reachable', ok: false, severity: 'critical', detail: 'unreachable: timeout' }] });
    assert.equal(unreachable.checked, false);
    assert.match(unreachable.reason, /deploy\/reachable: unreachable: timeout/);
    const nc = stateFromReadiness({ steps: [step({ ok: false, notChecked: true, severity: 'warning', detail: 'NOT CHECKED: nothing to compare' })] });
    assert.equal(nc.checked, false);
    assert.match(nc.reason, /NOT CHECKED/);
  });
});

describe('unshippedMerges', () => {
  it('lists merges between the live commit and HEAD', () => {
    const run = (args) => (args[0] === 'log' ? 'bbbb Merge pull request #2\ncccc Merge pull request #3\n' : '');
    assert.deepEqual(unshippedMerges('aaaa', run), [
      { sha: 'bbbb', subject: 'Merge pull request #2' },
      { sha: 'cccc', subject: 'Merge pull request #3' },
    ]);
  });
  it('control: a live commit this checkout does not have, or no commit, yields none (said so by the issue)', () => {
    assert.deepEqual(unshippedMerges('aaaa', () => { throw new Error('bad object'); }), []);
    assert.deepEqual(unshippedMerges(null, () => 'x'), []);
  });
});

describe('main(): the CLI end to end with stubs', () => {
  const baseEnv = { GITHUB_REPOSITORY: 'ccantynz/gatetest', GITHUB_TOKEN: 'gcwt_t', GITHUB_SERVER_URL: 'https://gluecron.com', GITHUB_RUN_ID: 'run-1' };
  const reportFs = (report) => ({ readFileSync: () => (typeof report === 'string' ? report : JSON.stringify(report)) });

  it('GITHUB_API_URL set: stalled readiness report opens an issue on the Gluecron base, with the unshipped merges', async () => {
    const { fetchImpl, calls } = makeFetch([{ status: 200, body: [] }, { status: 201, body: { number: 12 } }]);
    const out = await main(['--readiness', 'readiness.json', '--source', 'readiness-probe.yml (deploy/fresh)'], { ...baseEnv, GITHUB_API_URL: GLUECRON_API }, {
      fs: reportFs({ steps: [criticalStep] }), fetchImpl,
      run: (args) => (args[0] === 'log' ? 'bbbb Merge pull request #2\n' : ''),
    });
    assert.deepEqual(out, ['opened #12']);
    assert.ok(calls.every((c) => c.url.startsWith(`${GLUECRON_API}/`)), 'nothing went to api.github.com');
    const payload = JSON.parse(calls[1].init.body);
    assert.match(payload.body, /bbbb/);
    assert.match(payload.body, /live commit aaa != expected bbb/);
    assert.match(payload.body, /https:\/\/gluecron\.com|readiness-probe\.yml/);
  });

  it('control: GITHUB_API_URL unset uses api.github.com', async () => {
    const { fetchImpl, calls } = makeFetch([{ status: 200, body: [] }]);
    await main(['--state', 'resolved', '--source', 's'], baseEnv, { fetchImpl });
    assert.ok(calls[0].url.startsWith(`${GITHUB_API}/repos/ccantynz/gatetest/issues`), calls[0].url);
  });

  it('a passing deploy/fresh closes the open issue', async () => {
    const { fetchImpl, calls } = makeFetch([
      { status: 200, body: [{ number: 5, body: `${MARKER}\nx` }] },
      { status: 201, body: {} },
      { status: 200, body: {} },
    ]);
    const out = await main(['--readiness', 'r.json', '--source', 's'], { ...baseEnv, GITHUB_API_URL: GLUECRON_API }, { fs: reportFs({ steps: [step()] }), fetchImpl });
    assert.deepEqual(out, ['closed #5']);
    assert.equal(calls[2].init.method, 'PATCH');
  });

  it('an unreadable readiness report prints NOT CHECKED and makes no API call (the GitHub snippet would have closed the issue)', async () => {
    for (const bad of ['not json', '{}', JSON.stringify({ steps: [{ name: 'deploy/reachable', ok: false, severity: 'critical', detail: 'down' }] })]) {
      const { fetchImpl, calls } = makeFetch([]);
      const out = await main(['--readiness', 'r.json'], { ...baseEnv, GITHUB_API_URL: GLUECRON_API }, { fs: reportFs(bad), fetchImpl });
      assert.match(out[0], /^NOT CHECKED: .*left exactly as it is/);
      assert.equal(calls.length, 0);
    }
  });

  it('a missing token prints NOT CHECKED with the reason and makes no API call', async () => {
    const { fetchImpl, calls } = makeFetch([]);
    const out = await main(['--state', 'stalled', '--reason', 'x'], { GITHUB_REPOSITORY: 'ccantynz/gatetest', GITHUB_API_URL: GLUECRON_API }, { fetchImpl });
    assert.match(out[0], /^NOT CHECKED: GITHUB_REPOSITORY and GITHUB_TOKEN/);
    assert.equal(calls.length, 0);
  });

  it('a refused listing surfaces as NOT CHECKED in the output', async () => {
    const { fetchImpl } = makeFetch([{ status: 403, body: {} }]);
    const out = await main(['--state', 'stalled', '--reason', 'x'], { ...baseEnv, GITHUB_API_URL: GLUECRON_API }, { fetchImpl });
    assert.match(out[0], /^NOT CHECKED: could not list open issues .*HTTP 403/);
  });

  it('a network error never throws out of main()', async () => {
    const fetchImpl = async () => { throw new Error('ECONNREFUSED'); };
    const out = await main(['--state', 'resolved'], { ...baseEnv, GITHUB_API_URL: GLUECRON_API }, { fetchImpl });
    assert.match(out[0], /^NOT CHECKED: ECONNREFUSED/);
  });
});

describe('.gluecron/workflows/estate-probe.yml wires the issue step safely', () => {
  // Code only: the header comments name the very things the rules below forbid.
  const yml = fs.readFileSync(path.join(ROOT, '.gluecron/workflows/estate-probe.yml'), 'utf8')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');
  const stepsOf = (text) => text.slice(text.indexOf('    steps:\n') + 11).split(/\n(?=      - )/);
  const issueStep = stepsOf(yml).find((s) => /deploy-stalled-issue\.js/.test(s));

  it('has the issue step, after the JSON report step, running under always()', () => {
    assert.ok(issueStep, 'the deploy-stalled step exists');
    assert.match(issueStep, /if: always\(\)/);
    assert.match(issueStep, /--readiness readiness\.json/);
    assert.ok(yml.indexOf('readiness.json') < yml.indexOf('deploy-stalled-issue.js'));
  });

  it('asks for exactly contents:read and issues:write, and hands the token over through that step\'s env only', () => {
    assert.match(yml, /\npermissions:\n  contents: read\n  issues: write\n/);
    assert.doesNotMatch(yml, /(?:write-all|read-all|pull-requests|packages|actions: write|contents: write)/);
    assert.match(issueStep, /env:\n(?:.*\n)*? {10}GITHUB_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
    const others = stepsOf(yml).filter((s) => s !== issueStep);
    for (const s of others) assert.doesNotMatch(s, /secrets\./, 'no other step receives a secret');
  });

  it('does not set continue-on-error (a refused write is printed as NOT CHECKED by the script, the job verdict is the probe\'s)', () => {
    assert.doesNotMatch(yml, /continue-on-error/);
  });
});
