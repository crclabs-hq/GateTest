/**
 * `gatetest ci-fix --from-report` — KI #120.
 *
 * The composite Action's auto-fix step never ran: it set no WORKFLOW_RUN_ID,
 * and the log-driven fixer reads the FAILED jobs of a finished run, while the
 * job running the Action is still in progress. Report mode feeds the fixer
 * the gate's own JSON report instead (file, line, module, message).
 *
 * Control pairs:
 *   - a report with one blocking finding + a stub model produces a patch
 *     attempt on that file:line; the same run on a report with none makes no
 *     model call;
 *   - the real engine produces the report and re-verifies the patch, so the
 *     fixture is "a blocked gate in a repo", not a hand-written JSON;
 *   - the log-driven mode still requires and uses a workflow run.
 * No network and no real model: the model client, the git runner and the
 * recipe store are all local.
 */

'use strict';

const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('node:fs');
const http   = require('node:http');
const os     = require('node:os');
const path   = require('node:path');
const { spawnSync } = require('node:child_process');

const fixer = require('../scripts/ai-ci-fixer');
const { DEFAULT_REPORT_DIR, REPORT_FILE_NAMES } = require('../src/core/report-paths');

// The default flywheel writes its recipe store under the home directory.
const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-fix-report-home-'));
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
test.after(() => { try { fs.rmSync(FAKE_HOME, { recursive: true, force: true }); } catch { /* error-ok: temp dir cleanup only */ } });

const ENV = Object.freeze({
  ANTHROPIC_API_KEY: 'k',
  GITHUB_TOKEN: 't',
  GITHUB_REPOSITORY: 'o/r',
  GITHUB_API_URL: 'https://api.github.com',
  GITHUB_RUN_ID: '4242',
  GITHUB_HEAD_REF: 'feature/x',
  MAX_FIX_ATTEMPTS: '1',
});

// ── helpers ─────────────────────────────────────────────────────────────────

function tmp(prefix = 'ci-fix-report-') { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function rm(dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* error-ok: temp dir cleanup only */ } }

/** A report holding the given findings, in the shape the JSON reporter writes. */
function writeReport(dir, findings, relPath = path.join(DEFAULT_REPORT_DIR, REPORT_FILE_NAMES.latestJson)) {
  const abs = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, JSON.stringify({ schemaVersion: 1, summary: {}, results: [], findings }));
  return abs;
}

function finding(over = {}) {
  return {
    id: 'secrets:hardcoded', module: 'secrets', severity: 'error', blocking: true, duplicateOf: null,
    file: 'broken.js', line: 3, message: 'hardcoded credential', suggestion: 'read it from the environment',
    ...over,
  };
}

/** A transport that records every path asked for and answers PR / issue creation. */
function recordingTransport() {
  const paths = [];
  return {
    paths,
    request(opts, cb) {
      paths.push(`${opts.method} ${opts.path}`);
      const status = /\/pulls$/.test(opts.path) ? 201 : (/\/issues$/.test(opts.path) ? 201 : 404);
      setImmediate(() => {
        const raw = JSON.stringify(status === 201 ? { number: 9, html_url: 'http://example/pr/9' } : { message: 'unmatched' });
        cb({
          statusCode: status,
          headers: { 'content-type': 'application/json' },
          on(event, fn) { if (event === 'data') fn(Buffer.from(raw)); if (event === 'end') fn(); },
        });
      });
      return { on() {}, write() {}, end() {}, destroy() {} };
    },
  };
}

const noDiagnosis = async () => ({ ok: false, rootCause: '', plan: '', confidence: 0 });
const okGit = () => ({ ok: true, status: 0, stdout: '', stderr: '' });

function modelStub(reply) {
  const calls = [];
  const fn = async (req) => { calls.push(req); return reply; };
  fn.calls = calls;
  return fn;
}

// ── the control pair ────────────────────────────────────────────────────────

test('report mode: one blocking finding + a stub model makes a patch attempt on that file:line, with no run fetched', async () => {
  const dir = tmp();
  try {
    fs.writeFileSync(path.join(dir, 'broken.js'), 'const a = 1;\nconst b = 2;\nconst key = "hunter2hunter2";\n');
    const reportPath = writeReport(dir, [finding()]);
    const model = modelStub('FILE: broken.js\nPATCH:\nconst a = 1;\nconst b = 2;\nconst key = process.env.KEY;\nEND_PATCH');
    const transport = recordingTransport();
    const gates = [];
    const result = await fixer.runFixer({
      env: { ...ENV }, repoRoot: dir, transport, fromReport: reportPath, flywheel: null,
      callClaude: model, diagnose: noDiagnosis, git: okGit,
      gate: () => { gates.push(1); return { ok: true, stdout: '', stderr: '' }; },
    });
    assert.equal(result.status, 'pr-opened');
    assert.ok(model.calls.length >= 1, 'the model was asked for a patch');
    assert.match(model.calls[0].user, /broken\.js:3/, 'the prompt carries the finding file:line');
    assert.match(model.calls[0].user, /\[secrets\] hardcoded credential/, 'and its module and message');
    assert.match(model.calls[0].user, /const key = "hunter2hunter2"/, 'and the file body to repair');
    assert.match(fs.readFileSync(path.join(dir, 'broken.js'), 'utf-8'), /process\.env\.KEY/, 'the patch was written');
    assert.ok(gates.length >= 2, 'the gate ran before and after the patch');
    assert.equal(transport.paths.filter((p) => /\/actions\/runs/.test(p)).length, 0, 'no workflow run or log was fetched');
    assert.ok(transport.paths.some((p) => p.includes('/pulls')), 'a PR was opened');
    const body = JSON.parse(JSON.stringify(result.pr));
    assert.equal(body.number, 9);
  } finally { rm(dir); }
});

test('report mode control: a report with no blocking finding makes no model call, exits 0 and says so', async () => {
  const dir = tmp();
  try {
    fs.writeFileSync(path.join(dir, 'broken.js'), 'x');
    // Present but not blocking: a warning, a soft error, and a duplicate of a blocking one.
    const reportPath = writeReport(dir, [
      finding({ severity: 'warning', blocking: false }),
      finding({ id: 'a:b', blocking: false }),
      finding({ id: 'dup:x', duplicateOf: 'secrets:hardcoded' }),
    ]);
    const model = modelStub('FILE: broken.js\nPATCH:\nz\nEND_PATCH');
    const result = await fixer.runFixer({
      env: { ...ENV }, repoRoot: dir, transport: recordingTransport(), fromReport: reportPath, flywheel: null,
      callClaude: model, diagnose: noDiagnosis, git: okGit, gate: () => ({ ok: true }),
    });
    assert.equal(result.status, 'no-blocking-findings');
    assert.equal(model.calls.length, 0, 'no model call');
    assert.equal(fs.readFileSync(path.join(dir, 'broken.js'), 'utf-8'), 'x', 'nothing was written');
  } finally { rm(dir); }
});

test('report mode: no report file is "not checked", never a quiet success, and makes no model call', async () => {
  const dir = tmp();
  try {
    const model = modelStub('GIVE_UP');
    const err = [];
    const orig = process.stderr.write;
    process.stderr.write = (s) => { err.push(String(s)); return true; };
    let result;
    try {
      result = await fixer.runFixer({
        env: { ...ENV }, repoRoot: dir, transport: recordingTransport(), fromReport: '.gatetest/reports/missing.json', flywheel: null,
        callClaude: model, diagnose: noDiagnosis, git: okGit, gate: () => ({ ok: true }),
      });
    } finally { process.stderr.write = orig; }
    assert.equal(result.status, 'no-report');
    assert.equal(model.calls.length, 0);
    assert.match(err.join(''), /not checked: no gate report at \.gatetest\/reports\/missing\.json/);
  } finally { rm(dir); }
});

test('report mode: an unreadable report is "not checked" too', async () => {
  const dir = tmp();
  try {
    const abs = path.join(dir, 'r.json');
    fs.writeFileSync(abs, '{ not json');
    const result = await fixer.runFixer({ env: { ...ENV }, repoRoot: dir, fromReport: abs, flywheel: null, callClaude: modelStub(''), git: okGit });
    assert.equal(result.status, 'no-report');
    assert.match(result.reason, /unreadable/);
  } finally { rm(dir); }
});

test('report mode: blocking findings but no ANTHROPIC_API_KEY says "not checked: no ANTHROPIC_API_KEY" and sends nothing', async () => {
  const dir = tmp();
  try {
    fs.writeFileSync(path.join(dir, 'broken.js'), 'x');
    const reportPath = writeReport(dir, [finding()]);
    const model = modelStub('x');
    const env = { ...ENV }; delete env.ANTHROPIC_API_KEY;
    const result = await fixer.runFixer({ env, repoRoot: dir, fromReport: reportPath, flywheel: null, callClaude: model, git: okGit });
    assert.equal(result.status, 'disabled');
    assert.match(result.reason, /^not checked: no ANTHROPIC_API_KEY/);
    assert.equal(model.calls.length, 0);
  } finally { rm(dir); }
});

test('report mode: findings with no file (repo-wide) cannot be patched by file — no-files, no model call', async () => {
  const dir = tmp();
  try {
    const reportPath = writeReport(dir, [finding({ file: null, line: null })]);
    const model = modelStub('x');
    const result = await fixer.runFixer({ env: { ...ENV }, repoRoot: dir, fromReport: reportPath, flywheel: null, callClaude: model, git: okGit });
    assert.equal(result.status, 'no-files');
    assert.equal(model.calls.length, 0);
  } finally { rm(dir); }
});

test('report mode: a patch that leaves a blocking finding in place opens no PR', async () => {
  const dir = tmp();
  try {
    fs.writeFileSync(path.join(dir, 'broken.js'), 'const a = 1;\n');
    const reportPath = writeReport(dir, [finding({ line: 1 })]);
    const transport = recordingTransport();
    const result = await fixer.runFixer({
      env: { ...ENV }, repoRoot: dir, transport, fromReport: reportPath, flywheel: null,
      callClaude: modelStub('FILE: broken.js\nPATCH:\nconst a = 2;\nEND_PATCH'), diagnose: noDiagnosis, git: okGit,
      gate: () => ({ ok: false, stdout: '1 blocking finding(s) remain', stderr: '' }),
    });
    assert.equal(result.status, 'gave-up');
    assert.equal(transport.paths.filter((p) => p.includes('/pulls')).length, 0, 'no PR for an unverified patch');
  } finally { rm(dir); }
});

test('report mode: the fix PR does not stage the gate\'s own .gatetest/ output', async () => {
  const dir = tmp();
  try {
    fs.writeFileSync(path.join(dir, 'broken.js'), 'x');
    const reportPath = writeReport(dir, [finding({ line: 1 })]);
    const calls = [];
    await fixer.runFixer({
      env: { ...ENV }, repoRoot: dir, transport: recordingTransport(), fromReport: reportPath, flywheel: null,
      callClaude: modelStub('FILE: broken.js\nPATCH:\ny\nEND_PATCH'), diagnose: noDiagnosis,
      git: (args) => { calls.push(args); return { ok: true, status: 0, stdout: '', stderr: '' }; },
      gate: () => ({ ok: true }),
    });
    const add = calls.findIndex((a) => a[0] === 'add');
    const reset = calls.findIndex((a) => a[0] === 'reset' && a.includes('.gatetest'));
    const commit = calls.findIndex((a) => a[0] === 'commit');
    assert.ok(add >= 0 && reset > add && commit > reset, 'git add, then unstage .gatetest, then commit');
  } finally { rm(dir); }
});

// ── the log-driven mode is unchanged ────────────────────────────────────────

test('log mode control: without a report the fixer still needs WORKFLOW_RUN_ID and still reads the run\'s log', async () => {
  const env = { ...ENV }; delete env.GITHUB_RUN_ID; delete env.GITHUB_HEAD_REF;
  assert.equal(fixer.readEnv(env).ok, false);
  assert.match(fixer.readEnv(env).reason, /no WORKFLOW_RUN_ID/);
  // GITHUB_RUN_ID is not a substitute in log mode: that run is the one in progress.
  assert.match(fixer.readEnv({ ...ENV }).reason, /no WORKFLOW_RUN_ID/);
  assert.equal(fixer.readEnv({ ...ENV, WORKFLOW_RUN_ID: '7' }).runId, '7');

  const dir = tmp();
  try {
    const transport = recordingTransport();
    const model = modelStub('x');
    const result = await fixer.runFixer({ env: { ...ENV, WORKFLOW_RUN_ID: '7' }, repoRoot: dir, transport, flywheel: null, callClaude: model, git: okGit });
    assert.equal(result.status, 'no-run', 'log mode asked the host for run 7 (the stub answers 404)');
    assert.ok(transport.paths.some((p) => p.includes('/actions/runs/7')));
    assert.equal(model.calls.length, 0);
  } finally { rm(dir); }
});

test('readEnv: report mode takes the run id from the job and needs no WORKFLOW_RUN_ID', () => {
  assert.equal(fixer.readEnv({ ...ENV }, { reportMode: true }).runId, '4242');
  assert.equal(fixer.readEnv({ ...ENV, WORKFLOW_RUN_ID: '9' }, { reportMode: true }).runId, '9');
  const bare = { ...ENV }; delete bare.GITHUB_RUN_ID;
  assert.match(fixer.readEnv(bare, { reportMode: true }).runId, /^local-/);
});

// ── entry point ─────────────────────────────────────────────────────────────

test('parseFromReport: flag with a path, with =, bare, and absent', () => {
  assert.equal(fixer.parseFromReport(['--from-report', 'a/b.json']), 'a/b.json');
  assert.equal(fixer.parseFromReport(['--from-report=a/b.json']), 'a/b.json');
  assert.equal(fixer.parseFromReport(['--from-report']), true);
  assert.equal(fixer.parseFromReport(['--from-report', '--other']), true);
  assert.equal(fixer.parseFromReport([]), undefined);
});

test('main: --from-report <path> drives report mode and always resolves 0', async () => {
  const dir = tmp();
  try {
    const reportPath = writeReport(dir, []);
    const code = await fixer.main(['--from-report', reportPath], { env: { ...ENV }, repoRoot: dir, flywheel: null, callClaude: modelStub('x') });
    assert.equal(code, 0);
  } finally { rm(dir); }
});

test('GATETEST_FIX_REPORT selects report mode without the flag', async () => {
  const dir = tmp();
  try {
    const reportPath = writeReport(dir, []);
    const result = await fixer.runFixer({ env: { ...ENV, GATETEST_FIX_REPORT: reportPath }, repoRoot: dir, flywheel: null, callClaude: modelStub('x') });
    assert.equal(result.status, 'no-blocking-findings');
  } finally { rm(dir); }
});

// ── the verification re-run (stub runner) ───────────────────────────────────

function gateRunner(findingsByCall) {
  const seen = [];
  const runner = (cmd, args) => {
    seen.push({ cmd, args });
    const outDir = args[args.indexOf('--report-dir') + 1];
    const next = findingsByCall.shift();
    if (next !== null) {
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, REPORT_FILE_NAMES.latestJson), JSON.stringify({ findings: next }));
    }
    return { status: 1, stdout: '', stderr: '' };
  };
  runner.seen = seen;
  return runner;
}

test('runReportGate: ok only when no blocking finding remains in the re-checked files; runs the engine beside lib/, not the repo\'s bin/', () => {
  const core = require('../lib/ai-ci-fixer-core');
  const runner = gateRunner([[finding({ file: 'a.js' })], [finding({ file: 'other.js' })], [], null]);
  const run = () => core.runReportGate('/repo', { files: ['a.js'], suite: 'standard', runner });
  const red = run();
  assert.equal(red.ok, false);
  assert.match(red.stdout, /a\.js:3/);
  assert.equal(run().ok, true, 'a finding in a file outside the re-checked set does not count');
  assert.equal(run().ok, true);
  const noReport = run();
  assert.equal(noReport.ok, false, 'no readable report is not a pass');
  assert.match(noReport.stderr, /not checked/);
  const { args } = runner.seen[0];
  assert.equal(args[0], core.ENGINE_BIN);
  assert.ok(path.isAbsolute(args[0]));
  assert.deepEqual(args.slice(1, 5), ['--suite', 'standard', '--project', '/repo']);
  assert.deepEqual(args.slice(args.indexOf('--file')), ['--file', 'a.js']);
});

// ── real engine: a blocked gate in a fixture repo becomes a verified patch ──

function engineReport(dir, reportDir) {
  return spawnSync(process.execPath, [
    path.join(__dirname, '..', 'bin', 'gatetest.js'), '--suite', 'quick', '--project', dir, '--report-dir', reportDir,
  ], { cwd: dir, encoding: 'utf-8', timeout: 120_000, env: { ...process.env, GATETEST_NO_TELEMETRY: '1' } });
}

test('real engine: the gate blocks a fixture repo, the report drives a stub-model patch, the engine re-run verifies it', async () => {
  const dir = tmp();
  try {
    const { crc32, base62x6 } = require('../src/core/live-credential-format'); // runtime-built checksummed token
    const token = `ghp_q7X2p9M4k8R3t6V1n5B0c9W2z4H7jL${base62x6(crc32('q7X2p9M4k8R3t6V1n5B0c9W2z4H7jL'))}`;
    const bad = `const express = require('express');\nconst app = express();\nconst token = '${token}';\napp.get('/', (req, res) => res.send('ok'));\n`;
    fs.writeFileSync(path.join(dir, 'server.js'), bad);
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"fx","version":"1.0.0"}\n');
    const reportDir = path.join(dir, DEFAULT_REPORT_DIR);
    engineReport(dir, reportDir);
    const reportPath = path.join(reportDir, REPORT_FILE_NAMES.latestJson);
    const loaded = require('../lib/ai-ci-fixer-core').loadReportFindings(reportPath, dir);
    assert.equal(loaded.state, 'found', 'positive control: the real gate reports a blocking finding for the planted secret');
    assert.ok(loaded.findings.some((f) => f.file === 'server.js' && f.line >= 1));

    const good = bad.replace(`'${token}'`, 'process.env.TOKEN');
    const model = modelStub(`FILE: server.js\nPATCH:\n${good}END_PATCH`);
    const result = await fixer.runFixer({
      env: { ...ENV }, repoRoot: dir, transport: recordingTransport(), fromReport: reportPath, flywheel: null,
      callClaude: model, diagnose: noDiagnosis, git: okGit,
    });
    assert.equal(result.status, 'pr-opened', 'the engine re-run saw no blocking finding left in server.js');
    assert.equal(fs.readFileSync(path.join(dir, 'server.js'), 'utf-8'), good.replace(/\n$/, ''), 'the model reply, less the trailing newline its delimiter takes');
    assert.match(model.calls[0].user, /server\.js:\d+/);
  } finally { rm(dir); }
});

// ── pull_request events: the fix branch is cut from the PR head, not the merge ref ──

function sh(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf-8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}
const COMMIT = ['-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '-m'];

/**
 * origin (bare) holds main + feature. The work repo is checked out on the
 * MERGE of feature into main (what actions/checkout leaves on a pull_request
 * event), where main has one base-only commit. `baseTouchesServer` makes that
 * base commit also edit the file the finding is in.
 */
function mergeRefFixture({ baseTouchesServer = false } = {}) {
  const root = tmp('ci-fix-pr-');
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  sh(root, ['init', '-q', '--bare', '-b', 'main', origin]);
  sh(work, ['init', '-q', '-b', 'main']);
  sh(work, ['remote', 'add', 'origin', origin]);
  fs.writeFileSync(path.join(work, 'server.js'), 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
  sh(work, ['add', '-A']); sh(work, [...COMMIT, 'base']);
  sh(work, ['checkout', '-q', '-b', 'feature']);
  fs.writeFileSync(path.join(work, 'server.js'), 'const a = 1;\nconst b = 2;\nconst c = 3;\nconst key = "hunter2hunter2";\n');
  sh(work, ['add', '-A']); sh(work, [...COMMIT, 'feature adds the credential']);
  const headSha = sh(work, ['rev-parse', 'HEAD']);
  sh(work, ['checkout', '-q', 'main']);
  fs.writeFileSync(path.join(work, 'base-only.txt'), 'only on the base branch\n');
  if (baseTouchesServer) fs.writeFileSync(path.join(work, 'server.js'), 'const a = 100;\nconst b = 2;\nconst c = 3;\n');
  sh(work, ['add', '-A']); sh(work, [...COMMIT, 'base-only change']);
  sh(work, ['push', '-q', 'origin', 'main', 'feature']);
  sh(work, ['checkout', '-q', '--detach', 'main']);
  sh(work, ['-c', 'user.name=t', '-c', 'user.email=t@example.test', 'merge', '-q', '--no-ff', '-m', 'merge ref', headSha]);
  const mergeSha = sh(work, ['rev-parse', 'HEAD']);
  const eventPath = path.join(root, 'event.json');
  fs.writeFileSync(eventPath, JSON.stringify({ pull_request: { head: { sha: headSha, ref: 'feature', repo: { full_name: 'o/r' } }, base: { ref: 'main', repo: { full_name: 'o/r' } } } }));
  return { root, origin, work, headSha, mergeSha, eventPath };
}

/** Transport that keeps the body of each POST, so the PR's base branch can be read. */
function capturingTransport() {
  const posts = [];
  return {
    posts,
    request(opts, cb) {
      const chunks = [];
      const status = opts.method === 'POST' ? 201 : 404;
      setImmediate(() => {});
      return {
        on() {},
        write(d) { chunks.push(String(d)); },
        destroy() {},
        end() {
          if (opts.method === 'POST') posts.push({ path: opts.path, body: chunks.join('') ? JSON.parse(chunks.join('')) : null });
          const raw = JSON.stringify(status === 201 ? { number: 9, html_url: 'http://example/pr/9' } : { message: 'unmatched' });
          setImmediate(() => cb({
            statusCode: status,
            headers: { 'content-type': 'application/json' },
            on(event, fn) { if (event === 'data') fn(Buffer.from(raw)); if (event === 'end') fn(); },
          }));
        },
      };
    },
  };
}

const PR_ENV = (fx) => ({ ...ENV, GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: fx.eventPath });
const KEY_FIX = 'FILE: server.js\nPATCH:\nconst a = 1;\nconst b = 2;\nconst c = 3;\nconst key = process.env.KEY;\nEND_PATCH';

test('pull_request: the fix branch is cut from the PR head, so the fix PR holds only the patched lines', async () => {
  const fx = mergeRefFixture();
  try {
    const reportPath = writeReport(fx.work, [finding({ file: 'server.js', line: 4 })]);
    const transport = capturingTransport();
    const model = modelStub(KEY_FIX);
    const result = await fixer.runFixer({
      env: PR_ENV(fx), repoRoot: fx.work, transport, fromReport: reportPath, flywheel: null,
      callClaude: model, diagnose: noDiagnosis, gate: () => ({ ok: true, stdout: '', stderr: '' }),
    });
    assert.equal(result.status, 'pr-opened');
    const branch = sh(fx.origin, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/ai-fix/*']);
    assert.equal(branch, 'ai-fix/4242');
    assert.equal(sh(fx.origin, ['rev-parse', `${branch}^`]), fx.headSha, 'the fix commit sits directly on the PR head commit');
    assert.equal(sh(fx.origin, ['diff', '--name-only', `feature..${branch}`]), 'server.js', 'the PR diff names only the patched file');
    const diff = sh(fx.origin, ['diff', '-U0', `feature..${branch}`]);
    assert.match(diff, /^-const key = "hunter2hunter2";$/m);
    assert.match(diff, /^\+const key = process\.env\.KEY;$/m);
    assert.equal(sh(fx.origin, ['ls-tree', '-r', '--name-only', branch]).includes('base-only.txt'), false, 'no base-side file rides along');
    const pr = transport.posts.find((p) => /\/pulls$/.test(p.path));
    assert.equal(pr.body.base, 'feature', 'the PR targets the PR head branch');
    assert.equal(sh(fx.work, ['rev-parse', 'HEAD']), fx.mergeSha, 'the workspace is back on the merge ref for the steps after this one');
  } finally { rm(fx.root); }
});

test('pull_request control: a push event (no pull_request payload) still cuts the branch from the checked-out HEAD', async () => {
  const fx = mergeRefFixture();
  try {
    const reportPath = writeReport(fx.work, [finding({ file: 'server.js', line: 4 })]);
    const result = await fixer.runFixer({
      env: { ...ENV, GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_PATH: fx.eventPath }, repoRoot: fx.work, transport: capturingTransport(),
      fromReport: reportPath, flywheel: null, callClaude: modelStub(KEY_FIX), diagnose: noDiagnosis, gate: () => ({ ok: true }),
    });
    assert.equal(result.status, 'pr-opened');
    assert.equal(sh(fx.origin, ['rev-parse', 'ai-fix/4242^']), fx.mergeSha, 'today\'s behaviour: cut from HEAD');
    assert.ok(sh(fx.origin, ['ls-tree', '-r', '--name-only', 'ai-fix/4242']).includes('base-only.txt'));
  } finally { rm(fx.root); }
});

test('pull_request: a file the base side also changed is "not attempted" — no model call, no branch, no PR', async () => {
  const fx = mergeRefFixture({ baseTouchesServer: true });
  try {
    const reportPath = writeReport(fx.work, [finding({ file: 'server.js', line: 4 })]);
    const transport = capturingTransport();
    const model = modelStub(KEY_FIX);
    const err = [];
    const orig = process.stderr.write;
    process.stderr.write = (x) => { err.push(String(x)); return true; };
    let result;
    try {
      result = await fixer.runFixer({
        env: PR_ENV(fx), repoRoot: fx.work, transport, fromReport: reportPath, flywheel: null,
        callClaude: model, diagnose: noDiagnosis, gate: () => ({ ok: true }),
      });
    } finally { process.stderr.write = orig; }
    assert.equal(result.status, 'no-files');
    assert.equal(model.calls.length, 0);
    assert.equal(transport.posts.length, 0);
    assert.match(err.join(''), /not attempted: server\.js differs between the merge ref and the PR head/);
    assert.equal(sh(fx.origin, ['for-each-ref', 'refs/heads/ai-fix/*']), '', 'nothing was pushed');
    assert.equal(sh(fx.work, ['rev-parse', 'HEAD']), fx.mergeSha, 'workspace restored');
  } finally { rm(fx.root); }
});

test('pull_request: a PR head the checkout lacks and cannot fetch is "not checked", never a PR from the merge ref', async () => {
  const fx = mergeRefFixture();
  try {
    sh(fx.work, ['remote', 'set-url', 'origin', path.join(fx.root, 'nowhere.git')]);
    sh(fx.work, ['reflog', 'expire', '--expire=now', '--all']);
    // Point the payload at a commit this repo has never seen.
    fs.writeFileSync(fx.eventPath, JSON.stringify({ pull_request: { head: { sha: 'a'.repeat(40), ref: 'feature', repo: { full_name: 'o/r' } }, base: { repo: { full_name: 'o/r' } } } }));
    const reportPath = writeReport(fx.work, [finding({ file: 'server.js', line: 4 })]);
    const model = modelStub(KEY_FIX);
    const result = await fixer.runFixer({ env: PR_ENV(fx), repoRoot: fx.work, transport: capturingTransport(), fromReport: reportPath, flywheel: null, callClaude: model, gate: () => ({ ok: true }) });
    assert.equal(result.status, 'pr-head-unavailable');
    assert.equal(model.calls.length, 0);
  } finally { rm(fx.root); }
});

test('readPullRequestHead: names the head only for a pull_request event with a full sha and a ref', () => {
  const core = require('../lib/ai-ci-fixer-core');
  const dir = tmp();
  try {
    const ev = path.join(dir, 'e.json');
    fs.writeFileSync(ev, JSON.stringify({ pull_request: { head: { sha: 'b'.repeat(40), ref: 'f', repo: { full_name: 'o/r' } }, base: { repo: { full_name: 'o/r' } } } }));
    const named = { sha: 'b'.repeat(40), ref: 'f', headRepo: 'o/r', baseRepo: 'o/r' };
    assert.deepEqual(core.readPullRequestHead({ GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: ev }), named);
    assert.deepEqual(core.readPullRequestHead({ GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_EVENT_PATH: ev }), named);
    assert.equal(core.readPullRequestHead({ GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_PATH: ev }), null);
    assert.equal(core.readPullRequestHead({ GITHUB_EVENT_NAME: 'pull_request' }), null);
    fs.writeFileSync(ev, JSON.stringify({ pull_request: { head: { sha: 'short', ref: 'f' } } }));
    assert.equal(core.readPullRequestHead({ GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: ev }), null);
    fs.writeFileSync(ev, 'not json');
    assert.equal(core.readPullRequestHead({ GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: ev }), null);
  } finally { rm(dir); }
});

// ── fork PRs: never a fix branch carrying the fork's commits ───────────────

function forkEventFixture(fx, { headRepo = 'fork-owner/r', baseRepo = 'o/r' } = {}) {
  const pr = { head: { sha: fx.headSha, ref: 'feature' }, base: { ref: 'main', repo: { full_name: baseRepo } } };
  if (headRepo) pr.head.repo = { full_name: headRepo };
  fs.writeFileSync(fx.eventPath, JSON.stringify({ pull_request: pr }));
}

async function runCapturingStderr(opts) {
  const err = [];
  const orig = process.stderr.write;
  process.stderr.write = (x) => { err.push(String(x)); return true; };
  try { return { result: await fixer.runFixer(opts), err: err.join('') }; }
  finally { process.stderr.write = orig; }
}

test('fork PR control: a same-repo pull_request_target PR proceeds and opens its fix PR', async () => {
  const fx = mergeRefFixture();
  try {
    const reportPath = writeReport(fx.work, [finding({ file: 'server.js', line: 4 })]);
    const { result } = await runCapturingStderr({
      env: { ...PR_ENV(fx), GITHUB_EVENT_NAME: 'pull_request_target' }, repoRoot: fx.work, transport: capturingTransport(),
      fromReport: reportPath, flywheel: null, callClaude: modelStub(KEY_FIX), diagnose: noDiagnosis, gate: () => ({ ok: true }),
    });
    assert.equal(result.status, 'pr-opened');
    assert.equal(sh(fx.origin, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/ai-fix/*']), 'ai-fix/4242');
  } finally { rm(fx.root); }
});

for (const [label, headRepo, shown] of [
  ['a different head repo', 'fork-owner/r', 'fork-owner/r'],
  ['a head repo the payload does not name (deleted fork)', null, 'unknown'],
]) {
  test(`fork PR: ${label} is "not checked" — no model call, no push, no PR`, async () => {
    const fx = mergeRefFixture();
    try {
      forkEventFixture(fx, { headRepo });
      const reportPath = writeReport(fx.work, [finding({ file: 'server.js', line: 4 })]);
      const transport = capturingTransport();
      const model = modelStub(KEY_FIX);
      const { result, err } = await runCapturingStderr({
        env: { ...PR_ENV(fx), GITHUB_EVENT_NAME: 'pull_request_target' }, repoRoot: fx.work, transport,
        fromReport: reportPath, flywheel: null, callClaude: model, diagnose: noDiagnosis, gate: () => ({ ok: true }),
      });
      assert.equal(result.status, 'fork-pr');
      assert.ok(err.includes(`not checked: fork PR (head ${shown} is not o/r) — no fix PR opened`), err);
      assert.equal(model.calls.length, 0);
      assert.equal(transport.posts.length, 0, 'no PR or issue was opened');
      assert.equal(sh(fx.origin, ['for-each-ref', 'refs/heads/ai-fix/*']), '', 'nothing was pushed');
      assert.equal(sh(fx.work, ['rev-parse', 'HEAD']), fx.mergeSha, 'workspace untouched');
    } finally { rm(fx.root); }
  });
}

test('forkRefusal: same repo (any case) passes; null head passes; mismatch and missing repos refuse', () => {
  const core = require('../lib/ai-ci-fixer-core');
  assert.equal(core.forkRefusal(null), null);
  assert.equal(core.forkRefusal({ headRepo: 'O/R', baseRepo: 'o/r' }), null);
  assert.match(core.forkRefusal({ headRepo: 'x/r', baseRepo: 'o/r' }), /^not checked: fork PR \(head x\/r is not o\/r\)/);
  assert.match(core.forkRefusal({ headRepo: null, baseRepo: 'o/r' }), /head unknown is not o\/r/);
  assert.match(core.forkRefusal({ headRepo: 'o/r', baseRepo: null }), /not checked: fork PR/);
});

// ── stale reports: a reused workspace must not drive a fix ─────────────────

function writeStampedReport(dir, findings, stamp, { where = 'provenance' } = {}) {
  const abs = writeReport(dir, findings);
  const report = JSON.parse(fs.readFileSync(abs, 'utf-8'));
  if (where === 'provenance') report.provenance = { timestamp: stamp };
  else if (where === 'gatetest') report.gatetest = { timestamp: stamp };
  fs.writeFileSync(abs, JSON.stringify(report));
  return abs;
}

const STARTED = '2026-10-26T12:00:00Z';

test('stale report control: a report written after the job started is used', async () => {
  const dir = tmp();
  try {
    const reportPath = writeStampedReport(dir, [finding()], '2026-10-26T12:00:30.000Z');
    fs.writeFileSync(path.join(dir, 'broken.js'), 'const a = 1;\nconst b = 2;\nconst key = "hunter2hunter2";\n');
    const model = modelStub('FILE: broken.js\nPATCH:\nconst a = 1;\nconst b = 2;\nconst key = process.env.KEY;\nEND_PATCH');
    const { result, err } = await runCapturingStderr({
      env: { ...ENV, GATETEST_JOB_STARTED_AT: STARTED }, repoRoot: dir, transport: recordingTransport(), fromReport: reportPath,
      flywheel: null, callClaude: model, diagnose: noDiagnosis, git: okGit, gate: () => ({ ok: true }),
    });
    assert.notEqual(result.status, 'stale-report');
    assert.ok(model.calls.length >= 1, 'the fresh report drove a model call');
    assert.equal(err.includes('stale'), false);
  } finally { rm(dir); }
});

test('stale report: a report from before the job started is "not checked" — no model call, nothing sent', async () => {
  const dir = tmp();
  try {
    const reportPath = writeStampedReport(dir, [finding()], '2026-10-25T09:00:00.000Z');
    const model = modelStub(KEY_FIX);
    const transport = recordingTransport();
    const { result, err } = await runCapturingStderr({
      env: { ...ENV, GATETEST_JOB_STARTED_AT: STARTED }, repoRoot: dir, transport, fromReport: reportPath,
      flywheel: null, callClaude: model, diagnose: noDiagnosis, git: okGit, gate: () => ({ ok: true }),
    });
    assert.equal(result.status, 'stale-report');
    assert.ok(err.includes('not checked: gate report is stale (written 2026-10-25T09:00:00.000Z, job started 2026-10-26T12:00:00.000Z)'), err);
    assert.equal(model.calls.length, 0);
    assert.equal(transport.paths.length, 0);
  } finally { rm(dir); }
});

test('checkReportFresh: provenance beats the gatetest block beats mtime; no job start is "unknown", never a quiet pass', () => {
  const core = require('../lib/ai-ci-fixer-core');
  const dir = tmp();
  try {
    const env = { GATETEST_JOB_STARTED_AT: STARTED };
    const old = '2026-10-25T00:00:00.000Z', fresh = '2026-10-26T13:00:00.000Z';
    assert.equal(core.checkReportFresh(writeStampedReport(dir, [], old), dir, env).state, 'stale');
    assert.equal(core.checkReportFresh(writeStampedReport(dir, [], fresh), dir, env).state, 'fresh');
    assert.equal(core.checkReportFresh(writeStampedReport(dir, [], old, { where: 'gatetest' }), dir, env).state, 'stale');
    // No timestamp in the file: the mtime decides.
    const p = writeReport(dir, []);
    fs.utimesSync(p, new Date(old), new Date(old));
    assert.equal(core.checkReportFresh(p, dir, env).state, 'stale');
    fs.utimesSync(p, new Date(fresh), new Date(fresh));
    assert.equal(core.checkReportFresh(p, dir, env).state, 'fresh');
    // Same second as the job start is fresh (the stamp has second resolution).
    assert.equal(core.checkReportFresh(writeStampedReport(dir, [], '2026-10-26T12:00:00.900Z'), dir, env).state, 'fresh');
    const unknown = core.checkReportFresh(p, dir, {});
    assert.equal(unknown.state, 'unknown');
    assert.match(unknown.reason, /GATETEST_JOB_STARTED_AT/);
  } finally { rm(dir); }
});

// ── the proof table names the re-run that actually ran ─────────────────────

test('proof table: report mode labels the real command and suite; log mode\'s text is unchanged', () => {
  const proof = require('../lib/ai-ci-fixer-proof');
  const gateBefore = { ok: false, stdout: 'x', stderr: '' };
  const gateAfter = { ok: true, stdout: 'y', stderr: '' };
  const logMode = proof.renderProofSections({ gateBefore, gateAfter, repoRoot: '/r' });
  assert.match(logMode, /GateTest quick suite \(local re-run\)/);
  assert.ok(logMode.includes('node bin/gatetest.js --suite quick'), 'log mode keeps its command text');
  assert.equal(proof.GATE_COMMAND, 'node bin/gatetest.js --suite quick');
  assert.equal(proof.renderProofSections({ gateBefore, gateAfter, repoRoot: '/r', gate: undefined }), logMode);

  const gate = proof.reportGate('standard', ['src/a.js', 'src/b.js']);
  const reportMode = proof.renderProofSections({ gateBefore, gateAfter, repoRoot: '/r', gate });
  assert.ok(reportMode.includes('gatetest --suite standard --file src/a.js --file src/b.js'));
  assert.match(reportMode, /GateTest standard suite \(engine re-run on the patched files\)/);
  assert.equal(reportMode.includes('quick suite (local re-run)'), false);
  assert.equal(reportMode.includes('bin/gatetest.js'), false, 'no engine path in the report-mode table');
  assert.equal(proof.reportGate(undefined, []).command, 'gatetest --suite quick');
});

test('proof table: the report-mode PR body carries the real command, and no stopgap note', async () => {
  const dir = tmp();
  try {
    fs.writeFileSync(path.join(dir, 'broken.js'), 'x\n');
    const reportPath = writeReport(dir, [finding({ line: 1 })]);
    const transport = capturingTransport();
    await fixer.runFixer({
      env: { ...ENV, GATETEST_FIX_SUITE: 'standard' }, repoRoot: dir, transport, fromReport: reportPath, flywheel: null,
      callClaude: modelStub('FILE: broken.js\nPATCH:\ny\nEND_PATCH'), diagnose: noDiagnosis, git: okGit,
      gate: () => ({ ok: true, stdout: 'g', stderr: '' }),
    });
    const body = transport.posts.find((p) => /\/pulls$/.test(p.path)).body.body;
    assert.ok(body.includes('gatetest --suite standard --file broken.js'));
    assert.equal(body.includes('Report mode:'), false);
    assert.equal(body.includes('quick suite (local re-run)'), false);
  } finally { rm(dir); }
});

// ── share-learnings: the recipe sync is reachable from report mode ──────────

function recipeStoreServer() {
  const puts = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      puts.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, puts, url: `http://127.0.0.1:${server.address().port}/api/recipes` })));
}

async function reportModeWin(storeUrl) {
  const dir = tmp();
  const store = path.join(tmp(), 'recipes.json');
  try {
    fs.writeFileSync(path.join(dir, 'server.js'), 'const opts = { rejectUnauthorized: false };\nmodule.exports = opts;\n');
    const reportPath = writeReport(dir, [finding({ file: 'server.js', line: 1, message: 'rejectUnauthorized: false disables TLS verification' })]);
    const result = await fixer.runFixer({
      env: { ...ENV, ...(storeUrl ? { GATETEST_RECIPE_STORE_URL: storeUrl } : {}) },
      repoRoot: dir, transport: recordingTransport(), fromReport: reportPath, recipeStorePath: store,
      callClaude: modelStub('FILE: server.js\nPATCH:\nconst opts = { rejectUnauthorized: true };\nmodule.exports = opts;\nEND_PATCH'),
      diagnose: noDiagnosis, git: okGit, gate: () => ({ ok: true, stdout: '', stderr: '' }),
    });
    return { result, store: fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, 'utf8')) : null };
  } finally { rm(dir); rm(path.dirname(store)); }
}

test('share-learnings: a report-mode win with GATETEST_RECIPE_STORE_URL set PUTs the recipe to the store', async () => {
  const { server, puts, url } = await recipeStoreServer();
  try {
    const { result, store } = await reportModeWin(url);
    assert.equal(result.status, 'pr-opened');
    assert.equal(store && store.recipes.length, 1);
    assert.equal(puts.length, 1);
    assert.equal(puts[0].method, 'PUT');
    assert.match(puts[0].body.after, /rejectUnauthorized: true/);
  } finally { server.close(); }
});

test('share-learnings control: the same report-mode win without the URL sends nothing', async () => {
  const { server, puts } = await recipeStoreServer();
  try {
    const { result, store } = await reportModeWin('');
    assert.equal(result.status, 'pr-opened');
    assert.equal(store && store.recipes.length, 1);
    assert.equal(puts.length, 0);
  } finally { server.close(); }
});
