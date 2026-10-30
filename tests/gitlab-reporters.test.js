// GT-D.12: GitLab Code Quality + SAST reports, the MR note, and the Catalog component file.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const { buildCodeQuality, buildSast, isSecurityModule } = require('../src/reporters/gitlab-reporter');
const { main: noteMain } = require('../src/reporters/gitlab-mr-note');
const { parseArgs } = require('../src/core/cli-args');
const { PR_COMMENT_MARKER } = require('../lib/pr-comment');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const SEV = ['info', 'minor', 'major', 'critical', 'blocker'];
const chk = (o) => ({ passed: false, severity: 'error', message: 'm', ...o });
const summary = (results) => ({ results, duration: 1500 });

const SECRET = chk({ name: 'secrets:aws-key:src/a.js:3', file: 'src/a.js', line: 3, message: 'hardcoded key' });
const NONSEC = chk({ name: 'lint:console-log:src/b.js:9', file: 'src/b.js', line: 9, severity: 'warning', message: 'console.log' });
const S = summary([{ module: 'secrets', checks: [SECRET] }, { module: 'lint', checks: [NONSEC] }]);

describe('gitlab code quality', () => {
  const cq = buildCodeQuality(S, { projectRoot: ROOT });
  it('has the Code Climate shape and a valid severity', () => {
    assert.ok(Array.isArray(cq) && cq.length === 2);
    for (const f of cq) {
      assert.strictEqual(typeof f.description, 'string');
      assert.strictEqual(typeof f.check_name, 'string');
      assert.match(f.fingerprint, /^[0-9a-f]{64}$/);
      assert.ok(SEV.includes(f.severity));
      assert.strictEqual(typeof f.location.path, 'string');
      assert.strictEqual(typeof f.location.lines.begin, 'number');
    }
    assert.strictEqual(cq[0].location.path, 'src/a.js');
    assert.strictEqual(cq[0].location.lines.begin, 3);
  });
  it('maps severity: blocking error critical, warning minor', () => {
    assert.strictEqual(cq[0].severity, 'critical');
    assert.strictEqual(cq[1].severity, 'minor');
  });
  it('omits info, passed and suppressed findings; a clean run is an empty array', () => {
    const r = buildCodeQuality(summary([{ module: 'lint', checks: [
      chk({ name: 'x', severity: 'info' }), { passed: true, name: 'ok' },
      chk({ name: 'y:src/z.js:1', file: 'src/z.js', suppressReason: 'gatetestignore' }),
    ] }]), { projectRoot: ROOT });
    assert.deepStrictEqual(r, []);
  });
  it('fingerprint is stable across runs and across a line move, and differs by file', () => {
    const again = buildCodeQuality(S, { projectRoot: ROOT });
    assert.strictEqual(again[0].fingerprint, cq[0].fingerprint);
    const moved = buildCodeQuality(summary([{ module: 'secrets', checks: [
      chk({ name: 'secrets:aws-key:src/a.js:40', file: 'src/a.js', line: 40 })] }]), { projectRoot: ROOT });
    assert.strictEqual(moved[0].fingerprint, cq[0].fingerprint, 'same finding on another line keeps its identity');
    assert.strictEqual(moved[0].location.lines.begin, 40);
    const other = buildCodeQuality(summary([{ module: 'secrets', checks: [
      chk({ name: 'secrets:aws-key:src/c.js:3', file: 'src/c.js', line: 3 })] }]), { projectRoot: ROOT });
    assert.notStrictEqual(other[0].fingerprint, cq[0].fingerprint);
  });
  it('two findings of one rule in one file keep distinct fingerprints', () => {
    const two = buildCodeQuality(summary([{ module: 'secrets', checks: [
      chk({ name: 'secrets:aws-key:src/a.js:3', file: 'src/a.js', line: 3 }),
      chk({ name: 'secrets:aws-key:src/a.js:8', file: 'src/a.js', line: 8 })] }]), { projectRoot: ROOT });
    assert.notStrictEqual(two[0].fingerprint, two[1].fingerprint);
  });
});

describe('gitlab sast', () => {
  const sast = buildSast(S, { projectRoot: ROOT, endTime: Date.UTC(2026, 9, 29, 12, 0, 2) });
  it('carries the 15.x schema fields', () => {
    assert.match(sast.version, /^15\./);
    assert.strictEqual(sast.scan.type, 'sast');
    assert.strictEqual(sast.scan.status, 'success');
    assert.match(sast.scan.start_time, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/);
    assert.strictEqual(sast.scan.end_time, '2026-10-29T12:00:02');
    for (const k of ['analyzer', 'scanner']) {
      assert.strictEqual(sast.scan[k].id, 'gatetest');
      assert.ok(sast.scan[k].vendor.name && sast.scan[k].version);
    }
    const v = sast.vulnerabilities[0];
    assert.ok(v.id && v.name && v.description);
    assert.ok(['Critical', 'High', 'Medium', 'Low', 'Info', 'Unknown'].includes(v.severity));
    assert.deepStrictEqual(v.location, { file: 'src/a.js', start_line: 3 });
    assert.ok(v.identifiers.some((i) => i.type === 'cwe' && i.name === 'CWE-798'));
  });
  it('severity follows the SARIF security-severity band (a 9.1 error is Critical)', () => {
    assert.strictEqual(sast.vulnerabilities[0].severity, 'Critical');
  });
  it('includes security-class findings only (control: the lint finding is excluded)', () => {
    assert.strictEqual(sast.vulnerabilities.length, 1);
    assert.strictEqual(sast.vulnerabilities[0].location.file, 'src/a.js');
    assert.ok(isSecurityModule('secrets'));
    assert.ok(!isSecurityModule('lint'));
    assert.ok(!isSecurityModule('undefinedRef'), 'reliability tags are not security-class');
  });
  it('a run with no security findings has an empty vulnerabilities array, not a missing report', () => {
    const clean = buildSast(summary([{ module: 'lint', checks: [NONSEC] }]), { projectRoot: ROOT });
    assert.deepStrictEqual(clean.vulnerabilities, []);
  });
});

describe('gitlab MR note', () => {
  const tmp = makeTempDir('gtd12-note-');
  fs.mkdirSync(path.join(tmp, '.gatetest', 'reports'), { recursive: true });
  fs.writeFileSync(path.join(tmp, '.gatetest', 'reports', 'gatetest-report-latest.json'), JSON.stringify({
    summary: { modules: { total: 2, passed: 1 }, checks: { errors: 1, warnings: 0 } },
    findings: [{ id: 'secrets:x', module: 'secrets', severity: 'error', blocking: true, file: 'src/a.js', line: 3, message: 'hardcoded key', confidence: 1 }],
  }));
  const env = {
    CI_MERGE_REQUEST_IID: '7', CI_PROJECT_ID: '42', CI_API_V4_URL: 'https://gitlab.example/api/v4',
    CI_PROJECT_PATH: 'grp/proj', CI_SERVER_URL: 'https://gitlab.example', GATETEST_GITLAB_TOKEN: 'tok',
  };
  const out = () => { const l = []; return { l, write: (s) => l.push(s) }; };
  const fake = (calls, existing) => async (url, init) => {
    calls.push({ url, method: init.method, token: init.headers['PRIVATE-TOKEN'], body: init.body });
    const json = (status, data) => ({ status, text: async () => JSON.stringify(data) });
    if (init.method === 'GET') return json(200, existing ? [{ id: 9, system: false, body: `${PR_COMMENT_MARKER}\nold` }] : []);
    return json(201, { id: 10 });
  };

  it('posts a new note with the summary body and the token header', async () => {
    const calls = []; const o = out();
    assert.strictEqual(await noteMain([], { env, cwd: tmp, fetchImpl: fake(calls), stdout: o }), 0);
    const post = calls.find((c) => c.method === 'POST');
    assert.ok(post && post.url.endsWith('/projects/42/merge_requests/7/notes'));
    assert.strictEqual(post.token, 'tok');
    assert.match(JSON.parse(post.body).body, /gatetest-bot:gate-summary/);
    assert.match(o.l.join(''), /posted note/);
  });
  it('updates the existing note in place instead of adding another', async () => {
    const calls = [];
    await noteMain([], { env, cwd: tmp, fetchImpl: fake(calls, true), stdout: out() });
    assert.ok(calls.some((c) => c.method === 'PUT' && c.url.endsWith('/notes/9')));
    assert.ok(!calls.some((c) => c.method === 'POST'));
  });
  it('no token: "not posted" with the reason, exit 0, no HTTP call', async () => {
    const calls = []; const o = out();
    const noTok = { ...env, CI_JOB_TOKEN: 'job' };
    delete noTok.GATETEST_GITLAB_TOKEN;
    assert.strictEqual(await noteMain([], { env: noTok, cwd: tmp, fetchImpl: fake(calls), stdout: o }), 0);
    assert.strictEqual(calls.length, 0);
    assert.match(o.l.join(''), /not posted: no GATETEST_GITLAB_TOKEN/);
  });
  it('not an MR pipeline, an HTTP error and a thrown fetch all say not posted and exit 0', async () => {
    let o = out();
    assert.strictEqual(await noteMain([], { env: { ...env, CI_MERGE_REQUEST_IID: '' }, cwd: tmp, fetchImpl: fake([]), stdout: o }), 0);
    assert.match(o.l.join(''), /not posted: not a merge request/);
    o = out();
    const e401 = async () => ({ status: 401, text: async () => '{}' });
    assert.strictEqual(await noteMain([], { env, cwd: tmp, fetchImpl: e401, stdout: o }), 0);
    assert.match(o.l.join(''), /not posted: listing notes failed \(HTTP 401\)/);
    o = out();
    const boom = async () => { throw new Error('network down'); };
    assert.strictEqual(await noteMain([], { env, cwd: tmp, fetchImpl: boom, stdout: o }), 0);
    assert.match(o.l.join(''), /not posted: network down/);
  });
  it('no report: not posted, not a crash', async () => {
    const o = out();
    assert.strictEqual(await noteMain([], { env, cwd: makeTempDir('gtd12-empty-'), fetchImpl: fake([]), stdout: o }), 0);
    assert.match(o.l.join(''), /not posted: no readable JSON report/);
  });
});

describe('catalog component file', () => {
  const text = fs.readFileSync(path.join(ROOT, 'templates', 'gatetest.yml'), 'utf8');
  const docs = yaml.loadAll(text);
  it('is two YAML documents: spec.inputs, then the job', () => {
    assert.strictEqual(docs.length, 2);
    const inputs = docs[0].spec.inputs;
    for (const k of ['stage', 'suite', 'cli_version', 'post_note']) assert.ok(inputs[k], `input ${k}`);
  });
  it('pins the CLI to this package version, never latest', () => {
    assert.strictEqual(docs[0].spec.inputs.cli_version.default, require('../package.json').version);
    assert.ok(!/@latest/.test(text));
  });
  it('declares both reports, and the gate job is not allow_failure', () => {
    const job = docs[1].gatetest;
    assert.strictEqual(job.artifacts.reports.codequality, '.gatetest/reports/gl-code-quality-report.json');
    assert.strictEqual(job.artifacts.reports.sast, '.gatetest/reports/gl-sast-report.json');
    assert.ok(!('allow_failure' in job));
    assert.ok(job.script.some((l) => /--gitlab/.test(l)));
  });
  it('the report paths match the reporter file names', () => {
    const { REPORT_FILE_NAMES } = require('../src/core/report-paths');
    assert.ok(text.includes(REPORT_FILE_NAMES.gitlabCodeQuality) && text.includes(REPORT_FILE_NAMES.gitlabSast));
  });
});

describe('--gitlab flag', () => {
  it('parses to options.gitlab; absent stays falsy', () => {
    assert.strictEqual(parseArgs(['--gitlab']).gitlab, true);
    assert.ok(!parseArgs([]).gitlab);
  });
});
