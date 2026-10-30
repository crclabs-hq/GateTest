'use strict';
// GT-D.11: the Action's check run with annotations. No network: a fake HTTP
// client records the exact Checks API calls.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const R = require('../src/reporters/check-run-reporter');

const ROOT = path.resolve(__dirname, '..');
const finding = (i, over = {}) => ({ module: 'secrets', severity: 'error', blocking: true, message: `m${i}`, file: `src/f${i}.js`, line: i + 1, ...over });
const many = (n) => Array.from({ length: n }, (_, i) => finding(i));

describe('annotation batching (at most 50 per request)', () => {
  for (const [n, sizes] of [[0, []], [1, [1]], [50, [50]], [51, [50, 1]], [120, [50, 50, 20]]]) {
    it(`${n} findings -> batches ${JSON.stringify(sizes)}`, () => {
      const { annotations } = R.buildAnnotations(many(n));
      assert.equal(annotations.length, n);
      assert.deepEqual(R.batch(annotations).map((b) => b.length), sizes);
    });
  }
  it('findings past the total cap are counted in the summary, not dropped silently', () => {
    const built = R.buildAnnotations(many(R.MAX_ANNOTATIONS + 3));
    assert.equal(built.annotations.length, R.MAX_ANNOTATIONS);
    assert.equal(built.truncated, 3);
    assert.match(R.buildSummary({ report: {}, outcome: 'blocked', counts: 500, unlocated: 0, truncated: 3 }), /3 further finding/);
  });
});

describe('severity mapping', () => {
  it('blocking error -> failure, non-blocking error and warning -> warning, info -> notice', () => {
    assert.equal(R.levelFor({ severity: 'error', blocking: true }), 'failure');
    assert.equal(R.levelFor({ severity: 'error', blocking: false }), 'warning');
    assert.equal(R.levelFor({ severity: 'warning' }), 'warning');
    assert.equal(R.levelFor({ severity: 'info' }), 'notice');
  });
});

describe('path normalisation and line floor', () => {
  const opts = { workspace: '/home/runner/work/r/r' };
  it('makes paths repo-relative POSIX', () => {
    assert.equal(R.normalisePath('./src/a.js', opts), 'src/a.js');
    assert.equal(R.normalisePath('src\\win\\a.js', opts), 'src/win/a.js');
    assert.equal(R.normalisePath('/home/runner/work/r/r/src/a.js', opts), 'src/a.js');
    assert.equal(R.normalisePath('a.js', { prefix: 'packages/app' }), 'packages/app/a.js');
    assert.equal(R.normalisePath('packages/app/a.js', { prefix: 'packages/app' }), 'packages/app/a.js');
  });
  it('control: a path that cannot be placed is not annotated, it is counted', () => {
    for (const bad of ['', null, '/etc/passwd', '../x.js', 'C:/x.js']) assert.equal(R.normalisePath(bad, opts), null, String(bad));
    const out = R.buildAnnotations([finding(1, { file: null }), finding(2, { file: '/etc/passwd' }), finding(3)], opts);
    assert.equal(out.annotations.length, 1);
    assert.equal(out.unlocated, 2);
  });
  it('line is at least 1', () => {
    for (const line of [0, -4, null, undefined, 'x']) assert.equal(R.buildAnnotations([finding(1, { line })]).annotations[0].start_line, 1);
    assert.equal(R.buildAnnotations([finding(1, { line: 42 })]).annotations[0].end_line, 42);
  });
  it('a duplicate or suppressed finding is not annotated', () => {
    assert.equal(R.buildAnnotations([finding(1, { duplicateOf: 'x' }), finding(2, { suppressed: true })]).annotations.length, 0);
  });
});

describe('conclusion follows the verdict', () => {
  it('only a blocked gate fails and only a real pass succeeds', () => {
    assert.equal(R.conclusionFor('blocked'), 'failure');
    assert.equal(R.conclusionFor('passed'), 'success');
    for (const o of ['partial', 'notChecked', 'reportOnly', 'cannotTell']) assert.equal(R.conclusionFor(o), 'neutral', o);
  });
});

describe('"Not checked" in the summary', () => {
  const clean = { gatetest: { gateStatus: 'PASSED' }, summary: { checks: { errors: 0, warnings: 0, blockingErrors: 0 }, deferred: [], notChecked: [] } };
  it('control: nothing skipped -> no Not checked line', () => {
    assert.deepEqual(R.notCheckedLines(clean), []);
    assert.doesNotMatch(R.buildSummary({ report: clean, outcome: 'passed', counts: 0, unlocated: 0, truncated: 0 }), /Not checked/i);
  });
  it('skipped modules, oversized files and a budget cut each say so', () => {
    const report = { ...clean, summary: { ...clean.summary, deferred: [{ module: 'mutation' }, { module: 'chaos' }], notChecked: [{ path: 'big.js' }] } };
    const lines = R.notCheckedLines(report);
    assert.match(lines.join('\n'), /Not checked: 2 modules skipped \(mutation, chaos\)/);
    assert.match(lines.join('\n'), /Not checked: 1 file over the size limit/);
    const cut = { gatetest: { gateStatus: 'PARTIAL' }, summary: { budget: { seconds: 5, ran: 3, intended: 10, deferredCount: 7 }, deferred: [] } };
    assert.match(R.notCheckedLines(cut).join('\n'), /never started/);
  });
});

describe('the exact Checks API calls', () => {
  function run(n, outcome = 'blocked', report = { summary: { checks: { errors: n, warnings: 0, blockingErrors: n } } }) {
    const sent = [];
    const { calls } = R.buildCalls({ report, findings: many(n), outcome, headSha: 'abc123', opts: {} });
    const request = async (method, apiPath, body) => { sent.push({ method, apiPath, body }); return { status: method === 'POST' ? 201 : 200, data: { id: 777 } }; };
    return R.publish({ calls, owner: 'o', repo: 'r', request }).then((res) => ({ res, sent }));
  }
  it('120 findings -> one POST with 50, then two PATCHes (50, 20) to the returned id', async () => {
    const { res, sent } = await run(120);
    assert.equal(res.ok, true);
    assert.deepEqual(sent.map((c) => `${c.method} ${c.apiPath}`), ['POST /repos/o/r/check-runs', 'PATCH /repos/o/r/check-runs/777', 'PATCH /repos/o/r/check-runs/777']);
    assert.deepEqual(sent.map((c) => c.body.output.annotations.length), [50, 50, 20]);
    assert.deepEqual({ ...sent[0].body, output: undefined }, { name: 'GateTest', head_sha: 'abc123', status: 'completed', conclusion: 'failure', output: undefined });
    assert.equal(sent[1].body.output.title, sent[0].body.output.title, 'PATCH resends the title and summary');
    assert.equal(sent[1].body.conclusion, undefined);
    assert.deepEqual(sent[0].body.output.annotations[0], { path: 'src/f0.js', start_line: 1, end_line: 1, annotation_level: 'failure', title: 'GateTest / secrets', message: 'm0' });
  });
  it('control: 0 findings and a pass is one POST, success, no annotations, no PATCH', async () => {
    const { sent } = await run(0, 'passed', { summary: { checks: {} } });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body.conclusion, 'success');
    assert.deepEqual(sent[0].body.output.annotations, []);
  });
  it('a refused POST (no checks: write) stops and says why; nothing is claimed posted', async () => {
    const { calls } = R.buildCalls({ report: {}, findings: many(60), outcome: 'blocked', headSha: 's', opts: {} });
    const res = await R.publish({ calls, owner: 'o', repo: 'r', request: async () => ({ status: 403, data: null }) });
    assert.equal(res.ok, false);
    assert.match(res.reason, /HTTP 403/);
    assert.equal(res.calls, 1);
  });
});

describe('main() end to end with a fake fetch', () => {
  it('reads the report, uses the PR head sha, posts, and never fails; no token -> warning, no call', async () => {
    const dir = makeTempDir('gt-d11-');
    const reports = path.join(dir, '.gatetest', 'reports');
    fs.mkdirSync(reports, { recursive: true });
    fs.writeFileSync(path.join(reports, 'gatetest-report-latest.json'), JSON.stringify({
      gatetest: { gateStatus: 'BLOCKED' },
      summary: { checks: { errors: 1, warnings: 0, blockingErrors: 1 }, deferred: [] },
      findings: [finding(1)],
    }));
    const ev = path.join(dir, 'event.json');
    fs.writeFileSync(ev, JSON.stringify({ pull_request: { head: { sha: 'headsha' } } }));
    const env = { GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r', GITHUB_API_URL: 'https://api.example.test', GITHUB_WORKSPACE: dir, GITHUB_EVENT_PATH: ev, GITHUB_SHA: 'mergesha' };
    const seen = [];
    const fetchImpl = async (url, init) => { seen.push({ url, init }); return { status: 201, text: async () => '{"id":9}' }; };
    const out = await R.main([], { env, fetchImpl });
    assert.equal(out.posted, true);
    assert.equal(seen[0].url, 'https://api.example.test/repos/o/r/check-runs');
    assert.equal(seen[0].init.headers.Authorization, 'Bearer t');
    const body = JSON.parse(seen[0].init.body);
    assert.equal(body.head_sha, 'headsha');
    assert.equal(body.conclusion, 'failure');
    assert.equal(body.output.annotations[0].path, 'src/f1.js');
    const none = await R.main([], { env: { ...env, GITHUB_TOKEN: '' }, fetchImpl: async () => { throw new Error('must not be called'); } });
    assert.equal(none.posted, false);
    assert.equal(none.code, 0);
  });
});

describe('--working-directory', () => {
  it('reads the report from the subdirectory and prefixes annotation paths with it', async () => {
    const dir = makeTempDir('gt-d11-wd-');
    const reports = path.join(dir, 'app', '.gatetest', 'reports');
    fs.mkdirSync(reports, { recursive: true });
    fs.writeFileSync(path.join(reports, 'gatetest-report-latest.json'), JSON.stringify({
      gatetest: { gateStatus: 'BLOCKED' }, summary: { checks: { errors: 1, blockingErrors: 1 } }, findings: [finding(1)],
    }));
    const env = { GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r', GITHUB_API_URL: 'https://api.example.test', GITHUB_WORKSPACE: dir, GITHUB_SHA: 's' };
    const seen = [];
    const fetchImpl = async (url, init) => { seen.push(JSON.parse(init.body)); return { status: 201, text: async () => '{"id":1}' }; };
    const out = await R.main(['--working-directory', 'app'], { env, fetchImpl });
    assert.equal(out.posted, true);
    assert.equal(seen[0].output.annotations[0].path, 'app/src/f1.js');
  });
});

describe('wiring', () => {
  const yml = fs.readFileSync(path.join(ROOT, 'action.yml'), 'utf8');
  it('action.yml runs the check-run step, on by default, and the table knows it', () => {
    assert.match(yml, /\$\{GATETEST_BIN\} check-run/);
    assert.match(yml, /\n {2}check-run:\n(?: {4}.*\n)*? {4}default: 'true'/);
    assert.ok(require('../src/core/action-steps').isActionStep('check-run'));
  });
  it('SARIF upload is on by default, off by input, and pinned by SHA', () => {
    assert.match(yml, /\n {2}sarif-upload:\n(?: {4}.*\n)*? {4}default: 'true'/);
    assert.match(yml, /inputs\.sarif-upload == 'true'/);
    assert.match(yml, /uses: github\/codeql-action\/upload-sarif@[0-9a-f]{40}\s/);
  });
  it('the README snippet is three lines and names the permissions', () => {
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    assert.match(readme, /- uses: actions\/checkout@v4\n- uses: crclabs-hq\/GateTest@v1\n {2}with: \{ suite: quick \}\n/);
    assert.match(readme, /checks: write[\s\S]{0,200}security-events: write/);
  });
});
