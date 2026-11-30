'use strict';
// Drives the REAL src/app-server.js webhook handler with no network: https
// (GitHub API) and child_process.execFileSync (git clone, the scan child) are
// replaced BEFORE the server loads, and every GitHub request is recorded. Used
// by tests/app-server-commit-status.test.js (the truth table through the real
// handler, Doctrine 3/10).
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const { LATEST_JSON_REPORT } = require('../../src/core/report-paths');

const SECRET = 'harness-secret';
const SHA = 'a'.repeat(40);
const calls = [];
let scenario = null;
const realExec = childProcess.execFileSync;
/** Every child process the handler started: {file, args, env}. */
const execCalls = [];
const TOKEN = 'ghs_HARNESSTOKEN0123456789';

/** A JSON report as bin/gatetest.js writes it (json-reporter.js), overridable per row. */
function report(o = {}) {
  const failed = o.failed || 0;
  return {
    gatetest: { gateStatus: o.gateStatus || 'PASSED' },
    summary: {
      duration: 10,
      checks: { passed: o.passed === undefined ? 40 : o.passed, failed, total: (o.passed === undefined ? 40 : o.passed) + failed, infoFindings: 0 },
      modules: { passed: o.modulesPassed === undefined ? 10 : o.modulesPassed, total: o.modulesTotal || 10 },
      budget: o.budget || null,
      deferred: o.deferred || [],
      skippedNotChecked: o.skippedNotChecked || [],
      notChecked: o.notChecked || [],
      nothingChecked: o.nothingChecked === true,
    },
    results: o.results || [],
    failures: o.failures || [],
  };
}

function fakeExec(file, args, opts) {
  if (!scenario) throw new Error('no scenario');
  execCalls.push({ file, args: args.slice(), env: opts && opts.env ? { ...opts.env } : null });
  // `real: true` runs the REAL git clone and the REAL engine child (the repository comes from a local bare repo).
  if (scenario.real) return realExec(file, args, opts);
  if (file === 'git') {
    if (scenario.cloneLeaks) {
      // What the real execFileSync error carries: the whole argv in message, cmd, spawnargs and the streams.
      const url = `https://x-access-token:${TOKEN}@github.com/o/r.git`;
      const e = new Error(`Command failed: git clone ${url}\nfatal: unable to access '${url}'`);
      Object.assign(e, { cmd: `git clone ${url}`, spawnargs: ['clone', url], stderr: Buffer.from(url), stdout: Buffer.from('') });
      throw e;
    }
    if (scenario.cloneThrows) throw new Error('clone failed');
    return '';
  }
  // The CLI child gets --report-dir; the hosted-mode child gets GATETEST_REPORT_DIR in its env.
  const dir = args.includes('--report-dir') ? args[args.indexOf('--report-dir') + 1] : opts.env.GATETEST_REPORT_DIR;
  if (scenario.report) fs.writeFileSync(path.join(dir, LATEST_JSON_REPORT), JSON.stringify(scenario.report));
  return scenario.output || '';
}

function fakeRequest(options, cb) {
  const listeners = {};
  let body = '';
  const req = {
    on(ev, fn) { listeners[ev] = fn; return req; },
    write(b) { body += b; },
    end() {
      const parsed = body ? JSON.parse(body) : null;
      calls.push({ method: options.method, path: options.path, body: parsed });
      let status = 200; let data = {};
      // `statusFailures: n` fails the first n FINAL status posts with HTTP 502 (transient host trouble).
      if (/\/statuses\//.test(options.path) && parsed && parsed.state !== 'pending' && scenario && scenario.statusFailures > 0) { scenario.statusFailures -= 1; status = 502; }
      if (/access_tokens$/.test(options.path)) { status = 201; data = { token: TOKEN }; }
      else if (/\/comments/.test(options.path)) data = options.method === 'GET' ? [] : { id: 1 };
      const res = { statusCode: status, on(ev, fn) { if (ev === 'data') fn(Buffer.from(JSON.stringify(data))); if (ev === 'end') setImmediate(fn); return res; } };
      setImmediate(() => cb(res));
    },
  };
  return req;
}

function serverPort(srv) {
  const addr = srv && typeof srv.address === 'function' ? srv.address() : null;
  return addr && typeof addr === 'object' ? addr.port : 0;
}

function waitForListening(srv) {
  if (!srv) return Promise.reject(new Error('app-server failed to export http.Server'));
  if (srv.listening) {
    const port = serverPort(srv);
    if (port > 0) return Promise.resolve(port);
  }
  return new Promise((resolve, reject) => {
    const onListening = () => {
      srv.off('error', onError);
      const port = serverPort(srv);
      if (port > 0) resolve(port);
      else reject(new Error('app-server bound without a valid TCP port'));
    };
    const onError = (err) => {
      srv.off('listening', onListening);
      reject(err);
    };
    srv.once('listening', onListening);
    srv.once('error', onError);
  });
}

let loaded = null;
function load() {
  if (loaded) return loaded;
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  Object.assign(process.env, {
    GATETEST_APP_ID: '1', GATETEST_WEBHOOK_SECRET: SECRET, PORT: '0',
    GATETEST_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  });
  https.request = fakeRequest;
  childProcess.execFileSync = fakeExec;
  const mod = require('../../src/app-server.js');
  const srv = mod && mod.server;
  loaded = {
    server: srv,
    get port() { return serverPort(srv); },
  };
  return loaded;
}

function post(port, event, payload) {
  const body = JSON.stringify(payload);
  const sig = 'sha256=' + crypto.createHmac('sha256', SECRET).update(body).digest('hex');
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: '/webhook', method: 'POST', agent: false, headers: { 'x-github-event': event, 'x-hub-signature-256': sig, 'Content-Length': Buffer.byteLength(body) } }, (res) => { res.resume(); res.on('end', resolve); });
    req.on('error', reject);
    req.end(body);
  });
}

const statuses = () => calls.filter((c) => /\/statuses\//.test(c.path)).map((c) => c.body);

/** Deliver one event under `sc` and answer the statuses posted (interim + final). */
async function run(sc, event = 'push', waitMs = 4000) {
  const { server } = load();
  const port = await waitForListening(server);
  scenario = sc; calls.length = 0; execCalls.length = 0;
  const payload = event === 'push'
    ? { installation: { id: 1 }, repository: { name: 'r', owner: { login: 'o' } }, after: SHA, ref: 'refs/heads/main' }
    : { action: 'opened', installation: { id: 1 }, repository: { name: 'r', owner: { login: 'o' } }, pull_request: { number: 7, head: { sha: SHA, ref: 'feat' } } };
  await post(port, event, payload);
  const end = Date.now() + waitMs;
  while (Date.now() < end && !statuses().some((s) => s.state !== 'pending')) await new Promise((r) => setTimeout(r, 25));
  return { statuses: statuses(), calls: calls.slice() };
}

const finalStatus = (r) => r.statuses.filter((s) => s.state !== 'pending').pop() || null;

/** Let code under test call the real git / engine (a test of a helper that is not behind the webhook). */
function useRealChildren() { load(); scenario = { real: true }; }

/** A bare repo `<base>/o/r.git` holding `files` (path -> text, or {text, mode}) on branches main and feat; returns the file:// base. */
function bareRepo(files) {
  const { makeTempDir } = require('./tmp-dir');
  const root = makeTempDir('gt-appsrv-');
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  const git = (cwd, ...a) => realExec('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, stdio: 'pipe' });
  git(work, 'init', '-q', '-b', 'main');
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(work, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof body === 'string' ? body : body.text);
    if (body && body.mode) fs.chmodSync(file, body.mode);
  }
  git(work, 'add', '-A'); git(work, 'commit', '-q', '-m', 'x'); git(work, 'branch', 'feat');
  fs.mkdirSync(path.join(root, 'o'));
  git(root, 'clone', '-q', '--bare', work, path.join(root, 'o', 'r.git'));
  return `file://${root}`;
}

module.exports = { bareRepo, useRealChildren, report, run, finalStatus, load, waitForListening, execCalls, TOKEN, calls };
