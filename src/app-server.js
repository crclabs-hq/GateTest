/**
 * GateTest GitHub App Server
 *
 * A lightweight GitHub App that:
 *   1. Receives webhooks (push, pull_request)
 *   2. Clones the repo
 *   3. Runs GateTest scan
 *   4. Posts results back (commit status + PR comment)
 *
 * Setup:
 *   1. Create GitHub App at github.com/settings/apps/new
 *   2. Set webhook URL to your server
 *   3. Download private key, set env vars
 *   4. Install the app on your repos
 *
 * Env vars:
 *   GATETEST_APP_ID          — GitHub App ID
 *   GATETEST_PRIVATE_KEY     — Contents of the .pem file (or path)
 *   GATETEST_WEBHOOK_SECRET  — Webhook secret for signature verification
 *   PORT                     — Server port (default: 3333)
 *
 * Trust (every scan is UNTRUSTED by default):
 *   The scanned tree is attacker-controlled (a pull request, or a push by an
 *   outside collaborator), so the scan child runs with GATETEST_TRUST=untrusted,
 *   the engine's one definition (core/trust-context.js): the tree's own
 *   .gatetest.json softening (reportOnlyUntil, severity, gate, suites, paths ...),
 *   .gatetestignore, baseline, accepted risks, noise memory and
 *   .gatetest/modules/*.js (which would EXECUTE on this server) are NOT applied,
 *   and the PR comment says so. The child never receives this server's own
 *   secrets or GATETEST_ADMIN. The scan runs in HOSTED mode (core/hosted-mode.js,
 *   like the hosted worker): modules that execute the tree's own tests, lint or
 *   tooling are not run and are listed as not checked with the reason, and the
 *   child's environment is an ALLOW-LIST (PATH, locale, a private HOME and TMPDIR,
 *   the report dir, the trust switch), never the server's environment. The clone runs no hooks, filters or submodules,
 *   writes no symlinks, and the installation token travels in the environment,
 *   never in argv, a log line or the clone's .git/config.
 *   GATETEST_APP_TRUST=trusted                 operator opt-in, every repository
 *   GATETEST_APP_TRUSTED_REPOS=owner/a,owner/b operator opt-in, listed repositories
 *   A TRUSTED scan runs the repository's own tests, lint and custom modules on this
 *   server, with this server's environment minus the four App secrets (the private
 *   key, webhook secret, App id and GATETEST_ADMIN). List only repositories whose
 *   every contributor you would trust with everything else in that environment.
 *   Server-side only: nothing in the webhook payload or the tree can raise trust.
 *   A trusted repository's committed config applies (reportOnlyUntil gives
 *   "Report only", exactly as the CLI does). The mode is printed at start-up.
 */

const http = require('http');
const crypto = require('crypto');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { TRUST, TRUST_ENV, disclosureSentence } = require('./core/trust-context');
// One definition of the refused-module set and the allow-list child env: the hosted worker's.
const { HOSTED_UNSAFE_MODULES, hostedScanEnv } = require('./core/hosted-mode');
const { siteUrl } = require('./core/site-url');
const { withRef } = require('./core/attribution');
// execFileSync only — this file must never build a shell command string out
// of webhook-supplied owner/repo/branch text. Deliberately not importing
// execSync, so reaching for it is a visible change rather than a one-liner.
const { execFileSync } = require('child_process');
// A budget-cut verdict (PARTIAL / NOT_CHECKED) exits 0 or 3 by contract, but
// its commit status must never read "All clear" (gate-status.js).
const { GATE_LABELS } = require('./core/gate-status');
// The ONE commit state and description for a finished scan (success only for a
// full, judged, clean run; anything not judged is `error`, never a green tick).
const { commitStatusOf, SCAN_FAILED_DESCRIPTION } = require('./core/commit-status');
const { isolatedChildReport } = require('./core/report-paths');
// The ONE GateTest PR comment (marker + find-and-update), shared with the
// Action, the hosted App, the HostBridge and the Gluecron path. Until
// 2026-10-15 this server POSTed a new comment on every PR event.
const { PR_COMMENT_MARKER, STATE_MARKS, upsertPrComment, githubCommentPort, describeUpsert } = require('../lib/pr-comment');

const PORT = process.env.PORT || 3333;
const APP_ID = process.env.GATETEST_APP_ID;
const WEBHOOK_SECRET = process.env.GATETEST_WEBHOOK_SECRET;
const GATETEST_DIR = path.resolve(__dirname, '..');

// ============================================================
//  Trust: who decides how much the scanned tree is believed
// ============================================================

/** This server's own secrets and the admin switch: never handed to the scan child. */
const CHILD_ENV_DENY = ['GATETEST_PRIVATE_KEY', 'GATETEST_WEBHOOK_SECRET', 'GATETEST_APP_ID', 'GATETEST_ADMIN'];

/** `owner/name` listed in GATETEST_APP_TRUSTED_REPOS, or every repo when GATETEST_APP_TRUST=trusted. Operator env only. */
function isTrustedRepo(owner, name, env = process.env) {
  if (String(env.GATETEST_APP_TRUST || '').trim().toLowerCase() === TRUST.TRUSTED) return true;
  const listed = String(env.GATETEST_APP_TRUSTED_REPOS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  return listed.includes(`${owner}/${name}`.toLowerCase());
}

/**
 * The environment of the scan child. Untrusted (the default): an ALLOW-LIST (hosted-mode.js hostedScanEnv),
 * with a private empty HOME/TMPDIR under `scratch` and GATETEST_NO_TELEMETRY if the server has it; GATETEST_API_KEY is
 * deliberately NOT passed (no licensed module runs for an untrusted tree on this server). Operator-trusted
 * repositories keep today's behaviour: this process's environment minus the server's own secrets.
 */
function scanEnv(owner, name, extra = {}, env = process.env, scratch = os.tmpdir()) {
  if (isTrustedRepo(owner, name, env)) {
    const out = { ...env, ...extra };
    for (const k of CHILD_ENV_DENY) delete out[k];
    delete out[TRUST_ENV];
    return out;
  }
  const keep = env.GATETEST_NO_TELEMETRY ? { GATETEST_NO_TELEMETRY: env.GATETEST_NO_TELEMETRY } : {};
  // No /etc/gitconfig and no global git config for module git calls (GIT_CONFIG_GLOBAL needs git >= 2.32; HOME is private and empty either way).
  const git = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull };
  return hostedScanEnv(env, { home: path.join(scratch, 'home'), tmp: path.join(scratch, 'tmp'), extra: { ...keep, ...git, ...extra, [TRUST_ENV]: TRUST.UNTRUSTED } });
}

function trustModeLine(env = process.env) {
  if (String(env.GATETEST_APP_TRUST || '').trim().toLowerCase() === TRUST.TRUSTED) return 'TRUSTED for every repository (GATETEST_APP_TRUST=trusted)';
  const n = String(env.GATETEST_APP_TRUSTED_REPOS || '').split(',').filter((x) => x.trim()).length;
  return n > 0 ? `UNTRUSTED, except ${n} operator-listed repositor${n === 1 ? 'y' : 'ies'} (GATETEST_APP_TRUSTED_REPOS)` : 'UNTRUSTED for every repository (default)';
}

// ============================================================
//  Clone: no hooks, no filters, no submodules, no token in argv
// ============================================================

const GIT_HOST_BASE = () => process.env.GATETEST_APP_GIT_BASE || 'https://github.com';

/** git -c flags and clone flags for content nobody here wrote. */
const CLONE_ARGS = [
  '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.symlinks=false',
  '-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false',
  'clone', '--depth', '1', '--single-branch', '--no-tags', '--no-recurse-submodules',
];

/** Remove every trace of the token from text (message, stderr, argv). */
function scrub(text, token) {
  let t = String(text == null ? '' : text);
  if (token) {
    for (const v of [token, Buffer.from(`x-access-token:${token}`).toString('base64')]) t = t.split(v).join('***');
  }
  return t.replace(/[^\s/:]*x-access-token[^@\s]*@/gi, '[credentials removed]@');
}

const CLONE_PASSTHROUGH = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];

/** The token as an http header through git's environment config: not in argv, not in .git/config. Allow-list env. */
function cloneEnv(token, scratch) {
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  const extra = { GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull };
  if (GIT_HOST_BASE().startsWith('https://')) {
    Object.assign(extra, { GIT_CONFIG_COUNT: '2', GIT_ALLOW_PROTOCOL: 'https',
      GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
      GIT_CONFIG_KEY_1: 'protocol.allow', GIT_CONFIG_VALUE_1: 'never' });
  }
  return hostedScanEnv(process.env, { home: path.join(scratch, 'home'), tmp: path.join(scratch, 'tmp'), extra, passthrough: CLONE_PASSTHROUGH });
}

function cloneRepo(owner, name, branch, token, dest, scratch = path.dirname(dest)) {
  const url = `${GIT_HOST_BASE()}/${owner}/${name}.git`;
  try {
    // Array-args execFileSync, no shell, so a PR branch name can't be shell syntax.
    execFileSync('git', [...CLONE_ARGS, '--branch', branch, '--', url, dest], { stdio: 'pipe', timeout: 60000, env: cloneEnv(token, scratch) });
  } catch (err) { // error-ok — rethrown below with every token-bearing field scrubbed
    const clean = new Error(`git clone of ${owner}/${name} failed: ${scrub(err && err.message, token).split('\n')[0]}`);
    clean.code = err && err.code;
    throw clean;
  }
}

// ============================================================
//  Node 24 crash-on-unhandled-rejection safety net
//  Node.js v24 changed the default unhandledRejection behaviour
//  from 'warn' to 'throw', which crashes the process. The correct
//  fix is per-handler try/catch (applied throughout this file), but
//  this process-level guard is the last-resort safety net so a
//  single missed .catch() never takes the server down under HN load.
// ============================================================
process.on('unhandledRejection', (reason) => {
  console.error('[GateTest] CRITICAL unhandled rejection — would crash Node 24:', reason);
  // Do NOT exit. Per-request handlers are the first line of defence;
  // this is the safety net. Log loudly so the deploy log captures it.
});
process.on('uncaughtException', (err) => { // error-ok — deliberate log-and-stay-up: exiting would drop every in-flight webhook delivery (see the posture above)
  console.error('[GateTest] CRITICAL uncaught exception:', err);
  // Same posture — log, don't exit. A crash here would drop all
  // in-flight webhook deliveries from GitHub.
});

// ============================================================
//  GitHub App JWT Authentication
// ============================================================

function getPrivateKey() {
  const key = process.env.GATETEST_PRIVATE_KEY || '';
  // If it's a file path, read it
  if (key.startsWith('/') || key.startsWith('.')) {
    return fs.readFileSync(key, 'utf-8');
  }
  // If it's the actual key content
  if (key.includes('BEGIN')) {
    return key;
  }
  // Try default location
  const defaultPath = path.join(__dirname, '..', '.gatetest-app.pem');
  if (fs.existsSync(defaultPath)) {
    return fs.readFileSync(defaultPath, 'utf-8');
  }
  throw new Error('No private key found. Set GATETEST_PRIVATE_KEY env var.');
}

function base64url(data) {
  return Buffer.from(data).toString('base64')
    .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function createJWT() {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({
    iat: now - 60,
    exp: now + (10 * 60), // 10 min max
    iss: APP_ID,
  }));

  const privateKey = getPrivateKey();
  const signature = crypto.sign('sha256', Buffer.from(`${header}.${payload}`), privateKey);
  return `${header}.${payload}.${base64url(signature)}`;
}

// ============================================================
//  GitHub API helpers
// ============================================================

function githubApi(method, urlPath, token, body) {
  return githubApiWithStatus(method, urlPath, token, body).then((r) => r.data);
}

/** Same request, answering `{status, data}` — what lib/pr-comment.js ports need. */
function githubApiWithStatus(method, urlPath, token, body) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: 'api.github.com',
      path: urlPath,
      method,
      headers: {
        'User-Agent': 'GateTest-App/1.0.0',
        'Accept': 'application/vnd.github+json',
        'Authorization': `Bearer ${token}`,
      },
    };
    let payload = null;
    if (body) {
      payload = JSON.stringify(body);
      options.headers['Content-Type'] = 'application/json';
      options.headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = https.request(options, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf-8');
        let data;
        try { data = JSON.parse(raw); } catch { data = raw; } // error-ok — a non-JSON body is returned raw, the status says what happened
        resolve({ status: res.statusCode, data });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function getInstallationToken(installationId) {
  const jwt = createJWT();
  const result = await githubApi(
    'POST',
    `/app/installations/${installationId}/access_tokens`,
    jwt
  );
  return result.token;
}

// ============================================================
//  Webhook verification
// ============================================================

function verifySignature(payload, signature) {
  // FAIL CLOSED — if WEBHOOK_SECRET is unset, refuse the event. Accepting
  // unverified webhooks = attacker can spoof push events, trigger unlimited
  // clones, exhaust the server, and inject arbitrary repo URLs into the
  // scan pipeline. Bible Forbidden #15 + Known Issue #13 parity (the
  // Vercel-side stripe-webhook + GitHub webhook routes were fixed for this
  // in April 2026; the standalone app-server kept the old fail-open default
  // until pre-HN-launch audit caught it).
  if (!WEBHOOK_SECRET) return false;
  if (!signature) return false;
  const expected = 'sha256=' + crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(payload)
    .digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
  } catch {
    // Buffers of different lengths throw — treat as mismatch.
    return false;
  }
}

// ============================================================
//  Core: Clone, Scan, Report
// ============================================================

async function handlePush(event, token) {
  const repo = event.repository;
  const owner = repo.owner.login;
  const name = repo.name;
  const sha = event.after;
  const branch = event.ref.replace('refs/heads/', '');

  console.log(`[GateTest] Push to ${owner}/${name}@${branch} (${sha.slice(0, 7)})`);

  // Set pending status
  await postStatus(token, owner, name, sha, 'pending', 'Scanning...');

  // Clone and scan. A scan that throws is `error`, never left pending and never success.
  let result;
  try {
    result = await cloneAndScan(owner, name, branch, token);
  } catch (err) { // error-ok — reported to the host as an error status below, then re-thrown to the webhook logger
    await postStatus(token, owner, name, sha, 'error', SCAN_FAILED_DESCRIPTION);
    throw err;
  }

  // Set final status: the engine's verdict mapped by core/commit-status.js
  await postStatus(token, owner, name, sha, result.commit.state, result.commit.description);

  console.log(`[GateTest] ${owner}/${name}: ${gateLabel(result)} — ${result.issuesFound} issues`);
}

async function handlePullRequest(event, token) {
  const pr = event.pull_request;
  const repo = event.repository;
  const owner = repo.owner.login;
  const name = repo.name;
  const sha = pr.head.sha;
  const branch = pr.head.ref;

  if (!['opened', 'synchronize', 'reopened'].includes(event.action)) return;

  console.log(`[GateTest] PR #${pr.number} on ${owner}/${name} (${branch})`);

  // Set pending status
  await postStatus(token, owner, name, sha, 'pending', 'Scanning...');

  // Clone and scan. A scan that throws is `error`, never left pending and never success.
  let result;
  try {
    result = await cloneAndScan(owner, name, branch, token);
  } catch (err) { // error-ok — reported to the host as an error status below, then re-thrown to the webhook logger
    await postStatus(token, owner, name, sha, 'error', SCAN_FAILED_DESCRIPTION);
    throw err;
  }

  // A comment that cannot be built or posted must not leave the commit pending: the final status is posted regardless.
  try {
    // The ONE GateTest comment on this PR — updated in place on every push.
    const upsert = await upsertPrComment({
      port: githubCommentPort({
        request: (method, apiPath, payload) => githubApiWithStatus(method, apiPath, token, payload),
        owner,
        repo: name,
        prNumber: pr.number,
      }),
      body: formatPrComment(result),
    });
    const commentLine = `[GateTest] PR #${pr.number} comment: ${describeUpsert(upsert)}`;
    if (upsert.ok) console.log(commentLine);
    else console.error(commentLine);
  } catch (err) { // error-ok — logged; the verdict status below is the load-bearing output
    console.error(`[GateTest] PR #${pr.number} comment failed:`, scrub(err && err.message, ''));
  }

  // Set final status: the engine's verdict mapped by core/commit-status.js
  await postStatus(token, owner, name, sha, result.commit.state, result.commit.description);
}

/**
 * One commit status on the `GateTest` context, with ONE bounded retry (a transient failure must not leave the
 * commit pending) and a scrubbed log line when it still fails. Never throws: the verdict is the load-bearing output.
 */
async function postStatus(token, owner, name, sha, state, description, retryMs = 750) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const r = await githubApiWithStatus('POST', `/repos/${owner}/${name}/statuses/${sha}`, token, { state, context: 'GateTest', description });
      if (r.status >= 200 && r.status < 300) return r.data;
      console.error(`[GateTest] status ${state} on ${owner}/${name}@${String(sha).slice(0, 7)} not accepted (HTTP ${r.status}, attempt ${attempt})`);
    } catch (err) { // error-ok — logged, retried once below
      console.error(`[GateTest] status ${state} on ${owner}/${name}@${String(sha).slice(0, 7)} failed (attempt ${attempt}):`, scrub(err && err.message, token));
    }
    if (attempt === 1) await new Promise((res) => setTimeout(res, retryMs));
  }
  return null;
}

function gateLabel(result) {
  if (result.gateStatus && GATE_LABELS[result.gateStatus]) return GATE_LABELS[result.gateStatus];
  return result.commit.state === 'success' ? 'PASSED' : 'NOT A PASS';
}

async function cloneAndScan(owner, name, branch, token) {
  // A private (0700), unique directory per run; the clone lives in a subdirectory.
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gatetest-app-'));
  const tmpDir = path.join(tmpRoot, 'repo');
  // A private empty HOME and TMPDIR for every child: no ~/.npmrc, ~/.gitconfig or ambient temp files.
  for (const d of ['home', 'tmp']) fs.mkdirSync(path.join(tmpRoot, d), { mode: 0o700 });
  // This scan's own report dir, passed to the child as --report-dir: never
  // the ambient GATETEST_REPORT_DIR, which concurrent scans for different
  // customers would share (report-paths.js isolatedChildReport).
  const childReport = isolatedChildReport('webhook');

  try {
    cloneRepo(owner, name, branch, token, tmpDir, tmpRoot);

    // Run GateTest
    let output = '';
    try {
      // Array-args execFileSync, same reasoning as the clone above. The child
      // is UNTRUSTED unless the operator listed this repository (scanEnv).
      // Untrusted: the hosted-mode child (src/app-scan-child.js). Operator-trusted: the plain CLI, as before.
      const trusted = isTrustedRepo(owner, name);
      const argv = trusted
        ? [path.join(GATETEST_DIR, 'bin/gatetest.js'), '--suite', 'standard', '--project', tmpDir, ...childReport.args]
        : [path.join(GATETEST_DIR, 'src/app-scan-child.js'), tmpDir];
      const extra = trusted ? childReport.env : { ...childReport.env, GATETEST_REPORT_DIR: childReport.dir };
      output = execFileSync(process.execPath, argv,
        { stdio: 'pipe', timeout: 120000, encoding: 'utf-8', env: scanEnv(owner, name, extra, process.env, tmpRoot) });
    } catch (e) {
      output = e.stdout || '';
    }

    // Parse results from JSON report
    // Where THIS child was told to write it — nothing another scan can touch.
    const reportPath = childReport.latestReport;
    let report = null;
    if (fs.existsSync(reportPath)) {
      try { report = JSON.parse(fs.readFileSync(reportPath, 'utf-8')); } catch {} // error-ok — malformed JSON treated as missing report
    }

    if (report) {
      // Info-only findings (markdown nits, missing Stylelint config, etc.)
      // never block and are never even a warning — excluded here so the
      // GitHub commit-status message a customer sees on their PR doesn't
      // read as "35 issues found" for housekeeping that isn't a real issue
      // (see console-reporter.js for the same fix on the CLI output).
      // Malformed fields never reach arithmetic or .map: commit-status.js has already said "not a pass".
      const count = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
      const sum = report.summary && typeof report.summary === 'object' ? report.summary : {};
      const checks = sum.checks && typeof sum.checks === 'object' ? sum.checks : {};
      const mods = sum.modules && typeof sum.modules === 'object' ? sum.modules : {};
      const infoFindings = count(checks.infoFindings);
      return {
        // The host status (state + description) for this report: one mapping,
        // core/commit-status.js. Never derived from the exit code, which is 0
        // for PARTIAL and REPORT_ONLY.
        commit: withNotRun(commitStatusOf(report), notRunNames(sum.deferred)),
        gateStatus: report.gatetest && report.gatetest.gateStatus,
        issuesFound: count(checks.failed) - infoFindings,
        checksPassed: count(checks.passed),
        checksTotal: count(checks.total) - infoFindings,
        modulesPassed: count(mods.passed),
        modulesTotal: count(mods.total),
        results: Array.isArray(report.results) ? report.results : [],
        failures: Array.isArray(report.failures) ? report.failures.filter((f) => f && typeof f === 'object') : [],
        duration: count(sum.duration),
        trustNote: trustNoteOf(sum.trust, owner, name),
        notRun: notRunOf(sum.deferred),
      };
    }

    // Fallback: parse console output
    const issueMatch = output.match(/Checks:\s+(\d+)\/(\d+)/);
    return {
      // No report: nothing was verified, so never a pass (commit-status.js).
      commit: commitStatusOf(null, output),
      issuesFound: issueMatch ? (parseInt(issueMatch[2]) - parseInt(issueMatch[1])) : 0,
      checksPassed: issueMatch ? parseInt(issueMatch[1]) : 0,
      checksTotal: issueMatch ? parseInt(issueMatch[2]) : 0,
      modulesPassed: 0,
      modulesTotal: 0,
      results: [],
      failures: [],
      duration: 0,
    };

  } finally {
    // Cleanup
    // fs.rmSync, not `rm -rf ${tmpDir}` through a shell. `tmpDir` is built
    // from the webhook's owner/repo names, and `rm -rf` is the worst possible
    // sink to interpolate untrusted text into. It is also no longer
    // POSIX-only, and no longer silently a no-op on Windows.
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch (err) { // error-ok — logged; a leftover scratch dir must not mask the scan result
      console.error('[GateTest] scratch cleanup failed:', scrub(err && err.message, ''));
    }
    childReport.cleanup();
  }
}

/** What the engine's untrusted mode did not apply, plus how the operator opts this repository in. Null when nothing was withheld. */
function trustNoteOf(trust, owner, name) {
  const base = disclosureSentence(trust);
  if (!base) return null;
  return `${base} (Server operator: GATETEST_APP_TRUSTED_REPOS=${owner}/${name} or GATETEST_APP_TRUST=trusted opts this repository in.)`;
}

/** The modules this server refused to run (deferred in the report), as one sentence; null when none. */
function notRunNames(deferred) {
  return (Array.isArray(deferred) ? deferred : []).filter((d) => d && HOSTED_UNSAFE_MODULES.includes(String(d.module))).map((d) => String(d.module));
}

const NOT_RUN_LABEL = { lint: 'lint', unitTests: 'tests', integrationTests: 'tests', e2e: 'tests', mutation: 'mutation', chaos: 'chaos' };

/**
 * Doctrine 6 on the commit status, the only place a push event can say it: a clean or blocked untrusted run
 * names what this server did not run. Wording from the actual list ("lint and tests", or "N checks" when long).
 * The count and the verdict are never dropped for it; an error state already says "not a pass".
 */
function withNotRun(commit, names) {
  if (!names || names.length === 0 || (commit.state !== 'success' && commit.state !== 'failure')) return commit;
  const labels = [...new Set(names.map((n) => NOT_RUN_LABEL[n] || n))];
  const phrase = labels.length <= 3 ? labels.join(labels.length === 3 ? ', ' : ' and ').replace(/, ([^,]*)$/, ' and $1') : `${names.length} checks`;
  for (const tail of [` · ${phrase} not run on this server`, ` · ${names.length} checks not run on this server`, ` · ${names.length} not run here`]) {
    if ((commit.description + tail).length <= 140) return { ...commit, description: commit.description + tail };
  }
  return commit;
}

function notRunOf(deferred) {
  const list = notRunNames(deferred);
  if (list.length === 0) return null;
  const names = list.map((m) => `\`${m}\``).join(', ');
  return `Not checked on this server: ${names} — they run the repository's own tests, lint or tooling, and this server never executes code from the scanned tree. Run them in your own CI.`;
}

function formatPrComment(result) {
  // Shape, never hue (design law): the check and cross emoji this
  // replaced paint in the font's own colours in every theme.
  const status = result.commit.state === 'success'
    ? `### ${STATE_MARKS.passed} GateTest: PASSED`
    : result.commit.state === 'failure'
      ? `### ${STATE_MARKS.failed} GateTest: BLOCKED`
      : `### ${STATE_MARKS.cannotTell} GateTest: NOT A PASS\n\n${result.commit.description}`;
  const summary = `| Metric | Value |
|--------|-------|
| Pass Rate | ${result.checksTotal > 0 ? Math.round((result.checksPassed / result.checksTotal) * 100) : 0}% |
| Modules | ${result.modulesPassed}/${result.modulesTotal} passed |
| Checks | ${result.checksPassed}/${result.checksTotal} passed |
| Issues | ${result.issuesFound} |
| Time | ${result.duration}ms |`;

  let failureList = '';
  if (result.failures.length > 0) {
    failureList = '\n\n**Failed modules:**\n' +
      result.failures.map(f => `- **${f.module}**: ${f.error}`).join('\n');
  }

  // Top 20 issues with details
  let issueDetails = '';
  if (result.failures.length > 0) {
    const allFailed = [];
    for (const f of result.failures) {
      if (f.failedChecks) {
        for (const check of f.failedChecks.slice(0, 5)) {
          allFailed.push({
            module: f.module,
            name: check.name,
            file: check.file || '',
            suggestion: check.suggestion || '',
          });
        }
      }
    }
    if (allFailed.length > 0) {
      issueDetails = '\n\n<details><summary>Top issues (click to expand)</summary>\n\n' +
        '| Module | Issue | File | Fix |\n|--------|-------|------|-----|\n' +
        allFailed.slice(0, 20).map(i =>
          `| ${i.module} | ${i.name} | \`${i.file}\` | ${i.suggestion} |`
        ).join('\n') +
        '\n\n</details>';
    }
  }

  const trustNote = [result.trustNote, result.notRun].filter(Boolean).map((t) => `\n\n> ${t}`).join('');
  return `${status}${trustNote}\n\n${summary}${failureList}${issueDetails}\n\n---\n*Scanned by [GateTest](${withRef(siteUrl(), 'pr-comment')}) — the QA gate for AI-generated code*\n\n${PR_COMMENT_MARKER}`;
}

// ============================================================
//  HTTP Server
// ============================================================

const server = http.createServer(async (req, res) => {
  // Health check
  if (req.method === 'GET' && req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', app: 'GateTest', version: '1.0.0' }));
    return;
  }

  // Webhook endpoint
  if (req.method === 'POST' && req.url === '/webhook') {
    const chunks = [];
    // Guard the incoming request stream. If the client disconnects mid-upload,
    // IncomingMessage emits 'error'. Without this listener the event becomes an
    // uncaughtException. Our process-level handler catches it via the safety net
    // above, but handling it here is the cleaner first line of defence.
    req.on('error', (err) => {
      console.error('[GateTest] Webhook request stream error (client disconnected?):', err.message);
      try { if (!res.headersSent) { res.writeHead(400); res.end('Request error'); } } catch { /* error-ok — the client socket is already gone; there is nobody to answer */ }
    });
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks).toString('utf-8');

      // Verify signature. Fail closed: with no secret configured nothing is
      // verifiable, so refuse every event (503 says "not configured", not
      // "your signature is wrong"). Until 2026-10-26 the `WEBHOOK_SECRET &&`
      // guard here skipped verification when the secret was unset, which made
      // verifySignature's own fail-closed check dead code.
      const sig = req.headers['x-hub-signature-256'];
      if (!WEBHOOK_SECRET) {
        console.log('[GateTest] Webhook refused: GATETEST_WEBHOOK_SECRET is not set');
        res.writeHead(503);
        res.end('Webhook secret not configured');
        return;
      }
      if (!verifySignature(body, sig)) {
        console.log('[GateTest] Invalid webhook signature — rejected');
        res.writeHead(401);
        res.end('Invalid signature');
        return;
      }

      // Respond immediately (GitHub expects fast response)
      res.writeHead(200);
      res.end('ok');

      // Process async
      try {
        const event = JSON.parse(body);
        const eventType = req.headers['x-github-event'];
        const installationId = event.installation?.id;

        if (!installationId) {
          console.log(`[GateTest] No installation ID in ${eventType} event`);
          return;
        }

        const token = await getInstallationToken(installationId);

        if (eventType === 'push') {
          await handlePush(event, token);
        } else if (eventType === 'pull_request') {
          await handlePullRequest(event, token);
        } else {
          console.log(`[GateTest] Ignoring event: ${eventType}`);
        }
      } catch (err) { // error-ok — webhook handler must not crash the server process
        console.error(`[GateTest] Error processing webhook:`, scrub(err && err.message, ''));
      }
    });
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

// ============================================================
//  Start
// ============================================================

if (!APP_ID) {
  console.log(`
╔══════════════════════════════════════════════════════════╗
║  GateTest GitHub App — Setup Required                    ║
╠══════════════════════════════════════════════════════════╣
║                                                          ║
║  1. Go to: github.com/settings/apps/new                 ║
║                                                          ║
║  2. Fill in:                                             ║
║     Name:        GateTest                                ║
║     Homepage:    https://gatetest.io                     ║
║     Webhook URL: https://your-server.com/webhook         ║
║     Secret:      (generate one, save it)                 ║
║                                                          ║
║  3. Permissions:                                         ║
║     Repository:                                          ║
║       - Contents:        Read                            ║
║       - Commit statuses: Read & Write                    ║
║       - Pull requests:   Read & Write                    ║
║       - Issues:          Read & Write                    ║
║     Subscribe to events:                                 ║
║       - Push                                             ║
║       - Pull request                                     ║
║                                                          ║
║  4. Generate a private key (.pem file)                   ║
║                                                          ║
║  5. Set environment variables:                           ║
║     GATETEST_APP_ID=123456                               ║
║     GATETEST_PRIVATE_KEY=/path/to/key.pem                ║
║     GATETEST_WEBHOOK_SECRET=your_secret                  ║
║                                                          ║
║  6. Install the app on your repos:                       ║
║     github.com/settings/apps/gatetest/installations      ║
║                                                          ║
║  7. Run this server again                                ║
║                                                          ║
╚══════════════════════════════════════════════════════════╝
`);
  process.exit(1);
}

// Catch malformed HTTP requests before they bubble as uncaught
// exceptions. Without this handler, a client that sends a
// truncated or garbage HTTP preamble logs an uncaught socket error.
server.on('clientError', (err, socket) => {
  console.error('[GateTest] HTTP client error:', err.message);
  try { socket.destroy(); } catch { /* error-ok — the socket may already be destroyed by the parser error */ }
});

server.listen(PORT, () => {
  console.log(`[GateTest] Scan trust: ${trustModeLine()}`);
  console.log(`
╔══════════════════════════════════════════════════════════╗
║  GateTest GitHub App — Running                           ║
╠══════════════════════════════════════════════════════════╣
║  Port:    ${String(PORT).padEnd(46)}║
║  App ID:  ${String(APP_ID).padEnd(46)}║
║  Webhook: POST /webhook                                  ║
║  Health:  GET  /                                         ║
╚══════════════════════════════════════════════════════════╝
  `);
});

module.exports = { server, isTrustedRepo, scanEnv, scrub, CLONE_ARGS, cloneRepo, formatPrComment };
