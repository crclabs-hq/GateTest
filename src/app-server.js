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
 */

const http = require('http');
const crypto = require('crypto');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { siteUrl } = require('./core/site-url');
const { withRef } = require('./core/attribution');
// execFileSync only — this file must never build a shell command string out
// of webhook-supplied owner/repo/branch text. Deliberately not importing
// execSync, so reaching for it is a visible change rather than a one-liner.
const { execFileSync } = require('child_process');
const { gateExitCode } = require('./core/report-schema');
// A budget-cut verdict (PARTIAL / NOT_CHECKED) exits 0 or 3 by contract, but
// its commit status must never read "All clear" (gate-status.js): the same
// sentence the console prints is the status description.
const { budgetVerdictSentence, GATE_LABELS } = require('./core/gate-status');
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
  await githubApi('POST', `/repos/${owner}/${name}/statuses/${sha}`, token, {
    state: 'pending',
    context: 'GateTest',
    description: 'Scanning...',
  });

  // Clone and scan
  const result = await cloneAndScan(owner, name, branch, token);

  // Set final status
  await githubApi('POST', `/repos/${owner}/${name}/statuses/${sha}`, token, {
    state: result.passed ? 'success' : 'failure',
    context: 'GateTest',
    description: statusDescription(result)
      || (result.reportOnly
        ? `Report only — ${result.issuesFound} issues found, gate not applied`
        : result.passed
          ? `All clear — ${result.checksPassed} checks passed`
          : `${result.issuesFound} issues found (${result.checksPassed}/${result.checksTotal} passed)`),
  });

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
  await githubApi('POST', `/repos/${owner}/${name}/statuses/${sha}`, token, {
    state: 'pending',
    context: 'GateTest',
    description: 'Scanning...',
  });

  // Clone and scan
  const result = await cloneAndScan(owner, name, branch, token);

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

  // Set final status
  await githubApi('POST', `/repos/${owner}/${name}/statuses/${sha}`, token, {
    state: result.passed ? 'success' : 'failure',
    context: 'GateTest',
    description: statusDescription(result)
      || (result.passed
        ? `All clear — ${result.checksPassed} checks passed`
        : `${result.issuesFound} issues found`),
  });
}

/**
 * The commit-status description for a budget-cut run, or null when the gate
 * verdict was a full one. PARTIAL exits 0 (the modules that ran were clean),
 * so `state` stays `success`, but the words must say what did not run —
 * "All clear" would be a fake pass (move 4). One definition: the console's
 * own sentence from gate-status.js.
 */
function statusDescription(result) {
  if (!result.gateStatus) return null;
  return budgetVerdictSentence({ gateStatus: result.gateStatus, budget: result.budget, modules: { total: result.modulesTotal } });
}

function gateLabel(result) {
  if (result.gateStatus && GATE_LABELS[result.gateStatus]) return GATE_LABELS[result.gateStatus];
  return result.passed ? 'PASSED' : 'BLOCKED';
}

async function cloneAndScan(owner, name, branch, token) {
  const tmpDir = path.join('/tmp', `gatetest-${owner}-${name}-${Date.now()}`);
  // This scan's own report dir, passed to the child as --report-dir: never
  // the ambient GATETEST_REPORT_DIR, which concurrent scans for different
  // customers would share (report-paths.js isolatedChildReport).
  const childReport = isolatedChildReport('webhook');

  try {
    // Clone — array-args execFileSync, no shell, so an attacker-controlled
    // PR branch name (git ref names allow $, (, ), ;, &, |, backticks —
    // only whitespace and a handful of other chars are forbidden) can't be
    // interpreted as shell syntax the way string-interpolated execSync would.
    const cloneUrl = `https://x-access-token:${token}@github.com/${owner}/${name}.git`;
    execFileSync('git', ['clone', '--depth', '1', '--branch', branch, cloneUrl, tmpDir], {
      stdio: 'pipe',
      timeout: 60000,
    });

    // Run GateTest
    let output = '';
    try {
      // Array-args execFileSync, same reasoning as the clone above: `tmpDir`
      // embeds the webhook-supplied owner and repo name, so the string form
      // put attacker-influenced text through a shell. GATETEST_DIR is also
      // deployment-controlled and may contain spaces.
      output = execFileSync(
        process.execPath,
        [path.join(GATETEST_DIR, 'bin/gatetest.js'), '--suite', 'standard', '--project', tmpDir, ...childReport.args],
        { stdio: 'pipe', timeout: 120000, encoding: 'utf-8', env: { ...process.env, ...childReport.env } }
      );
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
      const infoFindings = report.summary.checks.infoFindings || 0;
      return {
        // REPORT_ONLY (#842 DR-a) is not a failure — the customer asked for
        // advisory mode — but the status text must not read as clean.
        // NOT_CHECKED (nothing ran) is never a success status (gate-status.js).
        passed: gateExitCode(report.gatetest.gateStatus) === 0,
        gateStatus: report.gatetest.gateStatus,
        // The --budget record (json-reporter.js `summary.budget`), null when
        // no budget was set; statusDescription() reads it for PARTIAL.
        budget: report.summary.budget || null,
        reportOnly: report.gatetest.gateStatus === 'REPORT_ONLY',
        issuesFound: report.summary.checks.failed - infoFindings,
        checksPassed: report.summary.checks.passed,
        checksTotal: report.summary.checks.total - infoFindings,
        modulesPassed: report.summary.modules.passed,
        modulesTotal: report.summary.modules.total,
        results: report.results || [],
        failures: report.failures || [],
        duration: report.summary.duration,
      };
    }

    // Fallback: parse console output
    const issueMatch = output.match(/Checks:\s+(\d+)\/(\d+)/);
    return {
      // A console that printed "GATE: ◌ NOT CHECKED" is not a pass either.
      passed: !/BLOCKED|NOT CHECKED/.test(output),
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
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} // error-ok — cleanup in finally; failure is harmless
    childReport.cleanup();
  }
}

function formatPrComment(result) {
  // Shape, never hue (design law): the check and cross emoji this
  // replaced paint in the font's own colours in every theme.
  const status = result.passed
    ? `### ${STATE_MARKS.passed} GateTest: PASSED`
    : `### ${STATE_MARKS.failed} GateTest: BLOCKED`;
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

  return `${status}\n\n${summary}${failureList}${issueDetails}\n\n---\n*Scanned by [GateTest](${withRef(siteUrl(), 'pr-comment')}) — the QA gate for AI-generated code*\n\n${PR_COMMENT_MARKER}`;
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
        console.error(`[GateTest] Error processing webhook:`, err.message);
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
