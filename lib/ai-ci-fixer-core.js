/**
 * AI CI-fixer core helpers — extracted from scripts/ai-ci-fixer.js to keep
 * the script under the pr-size hard cap (500 lines per file). Every function
 * here is hermetically testable; the script is just the CLI wrapper +
 * orchestrator that wires them together.
 */

'use strict';

const fs    = require('node:fs');
const os    = require('node:os');
const path  = require('node:path');
const https = require('node:https');
const { spawnSync } = require('node:child_process'); const { childEnv } = require('./ai-ci-fixer-child-env');

// Claude API client + retry policy live in a sibling file to keep this file
// under the 500-line PR-size budget. Re-exported below for one-import-surface.
const fixerClient = require('./ai-ci-fixer-claude');
// Which git host this job runs on — one definition for every Action helper
// (GitHub Actions or Gluecron; both set GITHUB_API_URL / GITHUB_SERVER_URL).
const { gitHostApiBase, gitHostServerUrl, API_HOST_UNKNOWN } = require('../src/core/git-host-api');
// Report mode reads the gate's own JSON report. Where it lives and what counts
// as a finding are each defined once in the engine; this file imports both.
const { DEFAULT_REPORT_DIR, REPORT_FILE_NAMES } = require('../src/core/report-paths');
const { normalizeFindings } = require('../src/core/finding-registry');

// ── Constants ───────────────────────────────────────────────────────────────

const DEFAULT_MAX_ATTEMPTS  = 3;
const MAX_LOG_LINES         = 200;
const MAX_FILE_BYTES        = 50_000;

// Report mode (KI #120) bounds: the findings the prompt carries, and the files
// the fixer is asked to repair in one run. The rest are counted and named in
// the log, never dropped silently.
const MAX_REPORT_FINDINGS   = 25;
const MAX_REPORT_FILES      = 5;
const MAX_FINDING_TEXT      = 300;
// The engine this fixer re-runs to verify a patch: the one beside lib/ (the
// Action checkout, the npm package, or this repo), never the scanned repo's
// own bin/ — a customer repo has none.
const ENGINE_BIN            = path.resolve(__dirname, '..', 'bin', 'gatetest.js');

// ── Logging (stderr; never pollutes stdout) ─────────────────────────────────

function log(msg) {
  process.stderr.write(`[ai-ci-fixer] ${msg}\n`);
}

function logErr(msg, err) {
  const detail = err && err.message ? `: ${err.message}` : '';
  process.stderr.write(`[ai-ci-fixer] ERROR ${msg}${detail}\n`);
}

// ── Git host REST API (GitHub or Gluecron's GitHub-compatible API) ──────────

/**
 * `opts.apiBase` is the REST base of the job's git host (readEnv resolves it
 * through src/core/git-host-api.js). It is required: until 2026-10-16 this
 * dialled a fixed GitHub hostname, so on Gluecron the fixer sent the
 * Gluecron job token to GitHub and every call failed.
 */
function githubRequest(token, method, urlPath, body = null, opts = {}) {
  return new Promise((resolve, reject) => {
    let base;
    try { base = new URL(opts.apiBase); }
    catch { reject(new Error(`git host API base missing or invalid (${opts.apiBase === undefined ? 'not given' : opts.apiBase}) — ${API_HOST_UNKNOWN}`)); return; }
    const isHttps = base.protocol === 'https:';
    const data = body ? JSON.stringify(body) : null;
    const reqOpts = {
      hostname: base.hostname,
      port: base.port || (isHttps ? 443 : 80),
      // `/api/v3` on Gluecron and Enterprise Server; empty on GitHub's own API host.
      path: `${base.pathname.replace(/\/+$/, '')}${urlPath}`,
      method,
      headers: {
        'Accept':              'application/vnd.github+json',
        'Authorization':       `Bearer ${token}`,
        'User-Agent':          'gatetest-ai-ci-fixer',
        'X-GitHub-Api-Version':'2022-11-28',
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
      },
    };
    const transport = opts.transport || (isHttps ? https : require('node:http'));
    const req = transport.request(reqOpts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf-8');
        let parsed = raw;
        if (raw && (res.headers['content-type'] || '').includes('json')) {
          try { parsed = JSON.parse(raw); } catch { /* error-ok — a body that claims JSON but is not stays raw; the caller reads it as text */ }
        }
        resolve({ status: res.statusCode, body: parsed, headers: res.headers, raw });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function isRateLimited(response) {
  if (!response || typeof response.status !== 'number') return false;
  if (response.status === 429) return true;
  if (response.status === 403) {
    const remaining = response.headers?.['x-ratelimit-remaining'];
    if (remaining === '0') return true;
    const msg = typeof response.body === 'object' && response.body
      ? (response.body.message || '')
      : '';
    if (/rate limit|abuse|secondary/i.test(String(msg))) return true;
  }
  return false;
}

async function fetchWorkflowRun(token, repo, runId, opts = {}) {
  return githubRequest(token, 'GET', `/repos/${repo}/actions/runs/${runId}`, null, opts);
}

/**
 * Fetch a URL with no auth headers — used to follow GitHub's 302 redirects
 * to signed log-download URLs (the signed token IS the auth on those).
 *
 * Supports both http: and https: URLs and gives the test transport a way
 * to mock by exposing the same `{ request(opts, cb) }` shape.
 */
function fetchUrl(url, opts = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(url); }
    catch (err) { reject(new Error(`fetchUrl: invalid URL ${url}: ${err.message}`)); return; }
    const isHttps = parsed.protocol === 'https:';
    const reqOpts = {
      hostname: parsed.hostname,
      port:     parsed.port || (isHttps ? 443 : 80),
      path:     `${parsed.pathname}${parsed.search || ''}`,
      method:   'GET',
      headers: {
        'User-Agent': 'gatetest-ai-ci-fixer',
        'Accept':     '*/*',
      },
    };
    // Tests may supply a single transport. In real use we pick https vs http
    // based on the URL — these signed log URLs are always https in practice
    // but the helper stays correct for either.
    const transport = opts.transport || (isHttps ? https : require('node:http'));
    const req = transport.request(reqOpts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status:  res.statusCode,
          body:    Buffer.concat(chunks).toString('utf-8'),
          headers: res.headers,
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function fetchWorkflowLogs(token, repo, runId, opts = {}) {
  const jobsRes = await githubRequest(token, 'GET', `/repos/${repo}/actions/runs/${runId}/jobs?per_page=100`, null, opts);
  if (jobsRes.status !== 200 || !jobsRes.body || !Array.isArray(jobsRes.body.jobs)) {
    return { ok: false, response: jobsRes, text: '' };
  }
  const failedJobs = jobsRes.body.jobs.filter((j) => j.conclusion === 'failure');
  if (failedJobs.length === 0) return { ok: true, text: '', failedJobs: [] };
  const j = failedJobs[0];
  const logsRes = await githubRequest(token, 'GET', `/repos/${repo}/actions/jobs/${j.id}/logs`, null, opts);

  // GitHub returns 302 with a Location header pointing at a short-lived
  // signed blob URL where the actual log lives. Without following the
  // redirect, the body here is empty (or HTML noise) — the regex in
  // extractFailingFiles matches 0 files, and the fixer falsely concludes
  // there's nothing to repair. This was the silent killer that made the
  // arena demo's first real run say "no-files" despite obvious test
  // failures in the source log.
  if (logsRes.status >= 300 && logsRes.status < 400 && logsRes.headers && logsRes.headers.location) {
    try {
      const signed = await fetchUrl(logsRes.headers.location, opts);
      const followedText = typeof signed.body === 'string' ? signed.body : '';
      return { ok: true, text: followedText, failedJobs, followedRedirect: true };
    } catch (err) {
      logErr('following signed-log redirect', err);
      return { ok: true, text: '', failedJobs, redirectError: err.message };
    }
  }

  const text = typeof logsRes.body === 'string' ? logsRes.body : (logsRes.raw || '');
  return { ok: true, text, failedJobs };
}

async function createPullRequest({ token, repo, head, base, title, body, opts = {} }) {
  return githubRequest(token, 'POST', `/repos/${repo}/pulls`, { title, head, base, body, maintainer_can_modify: true }, opts);
}

async function createIssue({ token, repo, title, body, opts = {} }) {
  return githubRequest(token, 'POST', `/repos/${repo}/issues`, { title, body }, opts);
}

// ── Branch-collision handling ───────────────────────────────────────────────
// When a previous fix-PR for the same run still exists (customer hasn't
// reviewed/merged/closed it yet), rotate the branch name instead of
// force-overwriting their open work.

const MAX_BRANCH_ATTEMPTS = 10;

async function branchExists({ token, repo, branch, transport, apiBase }) {
  try {
    const res = await githubRequest(
      token, 'GET',
      `/repos/${repo}/branches/${encodeURIComponent(branch)}`,
      null,
      { transport, apiBase },
    );
    if (res.status === 200) return true;
    if (res.status === 404) return false;
    // Any other status (rate-limit, transient 5xx, auth): treat as exists.
    // Safer to rotate than to clobber.
    return true;
  } catch {
    return true;
  }
}

async function findFreeBranchName({ token, repo, baseRunId, transport, apiBase }) {
  // First try the canonical name.
  const first = `ai-fix/${baseRunId}`;
  if (!(await branchExists({ token, repo, branch: first, transport, apiBase }))) {
    return { branch: first, attemptNumber: 1 };
  }
  // Rotate ai-fix/<runId>-attempt-2 … ai-fix/<runId>-attempt-10.
  for (let n = 2; n <= MAX_BRANCH_ATTEMPTS; n++) {
    const candidate = `ai-fix/${baseRunId}-attempt-${n}`;
    if (!(await branchExists({ token, repo, branch: candidate, transport, apiBase }))) {
      return { branch: candidate, attemptNumber: n };
    }
  }
  return null; // Cap hit — caller should give up + open a fallback issue.
}

// ── Log parsing ─────────────────────────────────────────────────────────────

function tailLines(text, n = MAX_LOG_LINES) {
  if (!text) return '';
  const lines = String(text).split(/\r?\n/);
  if (lines.length <= n) return lines.join('\n');
  return lines.slice(lines.length - n).join('\n');
}

function _shouldKeepPath(p) {
  if (/^https?:/.test(p)) return false;
  if (p.startsWith('node:')) return false;
  if (p.includes('node_modules')) return false;
  if (p.includes('node:internal')) return false;
  return true;
}

/**
 * Split a GitHub Actions log into per-step blocks using ##[group] markers.
 *
 * Returns an array of `{ name, body, failed }`. `failed` is true if the
 * step body contains `##[error]` OR a non-zero exit-code marker.
 *
 * Returns `[]` when no `##[group]` markers are present — callers fall back
 * to whole-log tailing in that case.
 */
function parseStepsFromLog(logText) {
  if (!logText || typeof logText !== 'string') return [];
  if (logText.indexOf('##[group]') === -1) return [];

  const lines = logText.split(/\r?\n/);
  const steps = [];
  let current = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const groupIdx = line.indexOf('##[group]');
    const endgroupIdx = line.indexOf('##[endgroup]');
    if (groupIdx !== -1) {
      // Close any unterminated step before opening a new one.
      if (current) {
        current.failed = _stepBodyFailed(current.body);
        steps.push(current);
      }
      const name = line.slice(groupIdx + '##[group]'.length).trim() || `step-${steps.length + 1}`;
      current = { name, body: '', failed: false };
      continue;
    }
    if (endgroupIdx !== -1) {
      if (current) {
        current.failed = _stepBodyFailed(current.body);
        steps.push(current);
        current = null;
      }
      continue;
    }
    if (current) {
      current.body += (current.body ? '\n' : '') + line;
    }
  }
  // Tail the orphan step (some logs omit a trailing ##[endgroup]).
  if (current) {
    current.failed = _stepBodyFailed(current.body);
    steps.push(current);
  }
  return steps;
}

function _stepBodyFailed(body) {
  if (!body) return false;
  if (body.indexOf('##[error]') !== -1) return true;
  // Match "exit code 1", "exit code 137", "Process completed with exit code 2".
  const m = body.match(/exit code (\d+)/i);
  if (m && m[1] !== '0') return true;
  return false;
}

function extractFailingFiles(logText, repoRoot = process.cwd()) {
  if (!logText) return [];
  // Prefer the failing-step body if structured group markers exist.
  let target = logText;
  const steps = parseStepsFromLog(logText);
  if (steps.length > 0) {
    const failed = steps.filter((s) => s.failed);
    if (failed.length > 0) {
      target = failed.map((s) => s.body).join('\n');
    }
  }
  const out = new Set();
  const reAt   = /\bat\s+([^\s()]+\.[a-zA-Z0-9]+):(\d+)(?::\d+)?/g;
  const reBare = /(?:^|\s|\()((?:\/|[A-Za-z]:\\)?[^\s():]+?\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts|py|go|rs|java|rb|php|cs|kt|swift|json|yaml|yml|md))(?::(\d+))(?::\d+)?/g;
  let m;
  while ((m = reAt.exec(target)))   { if (_shouldKeepPath(m[1])) out.add(m[1]); }
  while ((m = reBare.exec(target))) { if (_shouldKeepPath(m[1])) out.add(m[1]); }
  const result = [];
  for (const p of out) {
    let rel = p;
    if (path.isAbsolute(p)) {
      try { rel = path.relative(repoRoot, p); } catch { rel = p; }
    }
    if (rel.startsWith('..') || rel.startsWith('/')) continue;
    result.push(rel.replace(/\\/g, '/'));
  }
  return result;
}

// (Claude prompt / parsing / retrying lives in ./ai-ci-fixer-claude.js)

// ── File ops ────────────────────────────────────────────────────────────────

function readFilesForClaude(filePaths, repoRoot) {
  const out = [];
  for (const rel of filePaths) {
    const abs = path.resolve(repoRoot, rel);
    if (!abs.startsWith(repoRoot)) continue;
    if (!fs.existsSync(abs)) continue;
    try {
      const stat = fs.statSync(abs);
      if (!stat.isFile()) continue;
      if (stat.size > MAX_FILE_BYTES) continue;
      const content = fs.readFileSync(abs, 'utf-8');
      out.push({ path: rel, content });
    } catch (err) {
      logErr(`reading ${rel}`, err);
    }
  }
  return out;
}

function applyPatches(patches, repoRoot) {
  const written = [];
  // Snapshot {file, originalContent, newContent, reason} for each patch
  // BEFORE writing to disk. Downstream consumers (in particular
  // scripts/post-inline-suggestions.js) need the pre-write originalContent
  // to compute the changed-line range for GitHub ```suggestion``` blocks.
  // Reading from disk after writing returns the FIXED content — too late.
  // The snapshot lands at `.gatetest/fix-patches.json` (created if missing).
  // Failures here are non-fatal — the patch write still happens.
  const snapshot = [];
  for (const patch of patches) {
    if (!patch || typeof patch.file !== 'string' || typeof patch.content !== 'string') continue;
    if (patch.file.includes('..') || path.isAbsolute(patch.file)) continue;
    const abs = path.resolve(repoRoot, patch.file);
    if (!abs.startsWith(repoRoot)) continue;
    try {
      // Read original BEFORE the write so the snapshot is accurate.
      let originalContent = '';
      try {
        if (fs.existsSync(abs)) originalContent = fs.readFileSync(abs, 'utf-8');
      } catch (readErr) {
        logErr(`reading pre-write original for ${patch.file}`, readErr);
      }
      snapshot.push({
        file: patch.file,
        originalContent,
        newContent: patch.content,
        reason: patch.reason || patch.message || '',
      });

      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, patch.content, 'utf-8');
      written.push(patch.file);
    } catch (err) {
      logErr(`writing ${patch.file}`, err);
    }
  }

  // Best-effort snapshot write. Skip when no patches actually applied
  // (don't pollute the workspace with empty arrays).
  if (snapshot.length > 0) {
    try {
      const snapshotDir = path.join(repoRoot, '.gatetest');
      fs.mkdirSync(snapshotDir, { recursive: true });
      fs.writeFileSync(
        path.join(snapshotDir, 'fix-patches.json'),
        JSON.stringify(snapshot, null, 2),
        'utf-8',
      );
    } catch (err) {
      logErr('writing .gatetest/fix-patches.json snapshot', err);
    }
  }

  return written;
}

// ── Gate + git runners ──────────────────────────────────────────────────────

/** The gate command the fixer re-runs — one definition, printed in the PR body. */
const GATE_ARGS = Object.freeze(['bin/gatetest.js', '--suite', 'quick']);

function runGate(repoRoot, opts = {}) {
  const runner = opts.runner || spawnSync;
  const r = runner(process.execPath, [...GATE_ARGS], {
    cwd: repoRoot, encoding: 'utf-8', timeout: opts.timeoutMs || 5 * 60_000, env: childEnv(),
  });
  return { ok: r.status === 0, status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error || null };
}

function git(args, repoRoot, opts = {}) {
  const runner = opts.runner || spawnSync;
  const r = runner('git', args, {
    cwd: repoRoot, encoding: 'utf-8', timeout: opts.timeoutMs || 60_000, env: childEnv(),
  });
  return { ok: r.status === 0, status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error || null };
}

// ── PR + issue bodies ───────────────────────────────────────────────────────

function buildPrBody({ runUrl, logExcerpt, attempt, model, diagnosis, patches, proofMarkdown }) {
  const safeLog = logExcerpt ? logExcerpt.split(/\r?\n/).slice(-80).join('\n') : '(no log captured)';
  const diag = diagnosis || { rootCause: '', plan: '', confidence: 0, confidenceReason: '' };

  let confidenceBlock = '';
  if (diag.confidence > 0) {
    const { confidenceBadge } = require('./ai-ci-fixer-diagnose');
    const badge = confidenceBadge(diag.confidence);
    confidenceBlock = `**Confidence:** ${badge.emoji} ${badge.label} (${diag.confidence}/5) — ${badge.tone}\n`;
    if (diag.confidenceReason) confidenceBlock += `> ${diag.confidenceReason}\n`;
    confidenceBlock += '\n';
  }

  let diagnosisBlock = '';
  if (diag.rootCause || diag.plan) {
    diagnosisBlock = '### Diagnosis\n\n';
    if (diag.rootCause) diagnosisBlock += `**Root cause:** ${diag.rootCause}\n\n`;
    if (diag.plan)      diagnosisBlock += `**Fix plan:** ${diag.plan}\n\n`;
  }

  let filesBlock = '';
  if (Array.isArray(patches) && patches.length > 0) {
    filesBlock = '### Files changed\n\n';
    for (const p of patches) {
      const tag = p.source === 'flywheel/ast'  ? '`AST`'
                : p.source === 'flywheel/rule' ? '`Rule`'
                : '`AI`';
      filesBlock += `- ${tag} \`${p.file}\`\n`;
    }
    filesBlock += '\nThe **AST** and **Rule** tags are deterministic flywheel fixes — no AI tokens spent. ' +
                  '**AI** tags are bespoke patches written by the AI fix engine.\n\n';
  }

  return `\
This PR was generated by the **GateTest AI CI-fixer**.

**Failing workflow:** ${runUrl}
**Attempt:** ${attempt} • **Model:** ${model}

${confidenceBlock}${diagnosisBlock}${filesBlock}${proofMarkdown ? `${proofMarkdown}

` : ''}<details>
<summary>CI log excerpt (last 80 lines)</summary>

\`\`\`
${safeLog}
\`\`\`

</details>

---

Review the diagnosis above, glance at the diff, and merge when satisfied.
The AI may have misread the failure or proposed a change that masks
rather than fixes the underlying bug — high-confidence (4-5) patches are
usually fine, lower scores deserve a careful read.

_Generated by GateTest_
`;
}

function buildIssueBody({ runUrl, logExcerpt, attempted, lastError, model }) {
  const safeLog = (logExcerpt || '').split(/\r?\n/).slice(-80).join('\n');
  const attemptsSummary = attempted.map(
    (a) => `- attempt ${a.attempt}: ${a.patchCount} patch(es) proposed`
  ).join('\n');
  return `\
The AI CI-fixer ran but couldn't repair this workflow run after all attempts.

**Failing workflow:** ${runUrl}
**Model:** ${model}

### Attempts
${attemptsSummary || '(no attempts recorded)'}

${lastError ? `### Last error\n\`\`\`\n${lastError.message}\n\`\`\`` : ''}

<details>
<summary>CI log excerpt</summary>

\`\`\`
${safeLog}
\`\`\`

</details>

A human will need to investigate. Generated by GateTest AI CI-fixer.
`;
}

// ── Env config ──────────────────────────────────────────────────────────────

function readEnv(env = process.env, opts = {}) {
  const reportMode = opts.reportMode === true;
  // ANTHROPIC_API_KEY presence IS the opt-in. The customer ships the key,
  // they get the fixer. No second flag needed.
  if (!env.ANTHROPIC_API_KEY) {
    return { ok: false, reason: reportMode
      ? 'not checked: no ANTHROPIC_API_KEY — auto-fix runs on the repository\'s own key and nothing was sent anywhere'
      : 'AI CI-fixer disabled (no ANTHROPIC_API_KEY)' };
  }
  // GATETEST_AI_CI_FIXER is now an OPT-OUT, not opt-in. Default = enabled
  // when the key is present. Setting it to "0" is the escape hatch for
  // a customer burning through tokens. Any other value (including "1",
  // "true", or undefined) leaves the fixer enabled.
  if (env.GATETEST_AI_CI_FIXER === '0') {
    return { ok: false, reason: 'AI CI-fixer disabled (GATETEST_AI_CI_FIXER=0 — explicitly opted out)' };
  }
  if (!env.GITHUB_TOKEN)      return { ok: false, reason: 'AI CI-fixer disabled (no GITHUB_TOKEN)' };
  if (!env.GITHUB_REPOSITORY) return { ok: false, reason: 'AI CI-fixer disabled (no GITHUB_REPOSITORY)' };
  // Log mode reads the FAILED jobs of a finished run, so it needs that run's
  // id. Report mode reads the gate's own report and only uses the id to name
  // the fix branch: the job's own run id will do, and a local stamp if even
  // that is absent.
  const runId = env.WORKFLOW_RUN_ID
    || (reportMode ? (env.GITHUB_RUN_ID || `local-${Date.now().toString(36)}`) : '');
  if (!runId)                 return { ok: false, reason: 'AI CI-fixer disabled (no WORKFLOW_RUN_ID)' };
  const apiBase = gitHostApiBase(env);
  if (!apiBase)               return { ok: false, reason: `AI CI-fixer disabled (${API_HOST_UNKNOWN})` };
  const max = parseInt(env.MAX_FIX_ATTEMPTS || '', 10);
  return {
    ok: true,
    apiBase,
    serverUrl:   gitHostServerUrl(env),
    apiKey:      env.ANTHROPIC_API_KEY,
    token:       env.GITHUB_TOKEN,
    repo:        env.GITHUB_REPOSITORY,
    runId,
    maxAttempts: Number.isFinite(max) && max > 0 ? max : DEFAULT_MAX_ATTEMPTS,
    model:       env.CLAUDE_MODEL || fixerClient.DEFAULT_MODEL,
  };
}

// ── Report mode: the gate's own JSON report instead of a CI log ─────────────
// `gatetest ci-fix --from-report <path>` (or GATETEST_FIX_REPORT). The job
// that runs the Action is still in progress, so it has no failed-job log to
// read (KI #120); the report it just wrote has the findings, with file and line.

/** Default report location inside a project — imported, never retyped. */
function defaultReportPath(repoRoot) {
  return path.join(repoRoot, DEFAULT_REPORT_DIR, REPORT_FILE_NAMES.latestJson);
}

/**
 * Read a gate report and return its blocking findings. Three states, never
 * a quiet empty: `found` (blocking findings), `clean` (a readable report with
 * none), `not-checked` (no report, unreadable, or not a gate report).
 *
 * @returns {{ state: 'found'|'clean'|'not-checked', reason?: string, findings: object[] }}
 */
function loadReportFindings(reportPath, repoRoot = process.cwd()) {
  const abs = path.resolve(repoRoot, reportPath);
  if (!fs.existsSync(abs)) return { state: 'not-checked', reason: `no gate report at ${reportPath}`, findings: [] };
  let report;
  try { report = JSON.parse(fs.readFileSync(abs, 'utf-8')); }
  catch (err) { return { state: 'not-checked', reason: `gate report at ${reportPath} is unreadable (${err.message})`, findings: [] }; }
  let all = report && Array.isArray(report.findings) ? report.findings : null;
  if (!all && report && Array.isArray(report.results)) all = normalizeFindings(report.results);
  if (!all) return { state: 'not-checked', reason: `${reportPath} has no findings or results — not a gate report`, findings: [] };
  // `blocking` is the engine's own verdict (confidence threshold, accepted
  // risks, suppressions); a duplicate is carried by its primary.
  const findings = all.filter((f) => f && f.blocking === true && !f.duplicateOf);
  return findings.length === 0 ? { state: 'clean', findings: [] } : { state: 'found', findings };
}

function oneLine(text, max = MAX_FINDING_TEXT) {
  const t = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/**
 * The pull request's own head commit, from the event payload GitHub (and
 * Gluecron) write at GITHUB_EVENT_PATH. `actions/checkout` leaves a
 * pull_request job on the MERGE ref, so the checked-out HEAD carries the base
 * branch's changes too; a fix branch cut from it would put them in the fix PR.
 * Returns null for any other event, or a payload that does not name both a
 * full commit sha and a branch — never a guess.
 *
 * `headRepo` / `baseRepo` are the `full_name` of the repository the PR comes
 * from and the one it targets (null when the payload does not say; the base
 * falls back to GITHUB_REPOSITORY). Use `forkRefusal` to decide whether a fix
 * PR may be opened.
 *
 * @returns {{ sha: string, ref: string, headRepo: string|null, baseRepo: string|null } | null}
 */
function readPullRequestHead(env = process.env) {
  if (!/^pull_request(_target)?$/.test(env.GITHUB_EVENT_NAME || '') || !env.GITHUB_EVENT_PATH) return null;
  try {
    const pr = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf-8')).pull_request;
    const head = pr.head;
    if (typeof head.sha !== 'string' || !/^[0-9a-f]{40}$/i.test(head.sha)) return null;
    if (typeof head.ref !== 'string' || !head.ref) return null;
    const name = (repo) => (repo && typeof repo.full_name === 'string' && repo.full_name ? repo.full_name : null);
    return {
      sha: head.sha, ref: head.ref,
      headRepo: name(head.repo),
      baseRepo: name(pr.base && pr.base.repo) || env.GITHUB_REPOSITORY || null,
    };
  } catch { return null; /* error-ok — no readable payload means "not a PR we can name"; the caller keeps today's behaviour */ }
}

/**
 * A fix PR is only ever opened for a PR whose head lives in the repository it
 * targets. Under `pull_request_target` the job holds a write token and the
 * head ref names the FORK's branch: pushing a fix branch cut from it would
 * copy the fork's commits into the base repo. A head repo that differs from
 * the base, or that the payload does not name (a deleted fork), is refused.
 *
 * @returns {string|null} the "not checked: ..." line to print, or null when the PR is same-repo
 */
function forkRefusal(head) {
  if (!head) return null;
  const same = head.headRepo && head.baseRepo && head.headRepo.toLowerCase() === head.baseRepo.toLowerCase();
  if (same) return null;
  return `not checked: fork PR (head ${head.headRepo || 'unknown'} is not ${head.baseRepo || 'unknown'}) — no fix PR opened`;
}

/**
 * Is the gate report from THIS job? A reused workspace (a self-hosted runner)
 * can still hold the previous run's `gatetest-report-latest.json`, and a fix
 * driven by it would repair findings that no longer exist (or miss new ones).
 * The report's own provenance timestamp is preferred (written by
 * src/core/report-provenance.js `buildProvenance`), then the `gatetest`
 * block's, then the file's mtime. The job start comes from
 * GATETEST_JOB_STARTED_AT, which action.yml stamps before the gate runs.
 *
 * Three states: `fresh`, `stale` (refuse), `unknown` (no job start given, or
 * no readable time — the caller says so and carries on).
 *
 * @returns {{ state: 'fresh'|'stale'|'unknown', reason?: string, writtenAt?: string, startedAt?: string }}
 */
function checkReportFresh(reportPath, repoRoot = process.cwd(), env = process.env) {
  const started = Date.parse(env.GATETEST_JOB_STARTED_AT || '');
  if (!Number.isFinite(started)) return { state: 'unknown', reason: 'GATETEST_JOB_STARTED_AT is not set, so the report\'s age cannot be compared with this job' };
  const abs = path.resolve(repoRoot, reportPath);
  let written = NaN;
  try {
    const report = JSON.parse(fs.readFileSync(abs, 'utf-8'));
    const stamp = (report.provenance && report.provenance.timestamp) || (report.gatetest && report.gatetest.timestamp);
    written = typeof stamp === 'string' || typeof stamp === 'number' ? Date.parse(stamp) : NaN;
  } catch { /* error-ok — an unreadable report is reported by loadReportFindings; the mtime below still answers */ }
  if (!Number.isFinite(written)) {
    try { written = fs.statSync(abs).mtimeMs; } catch { return { state: 'unknown', reason: 'the report has no readable timestamp or mtime' }; }
  }
  const iso = (ms) => new Date(ms).toISOString();
  const base = { writtenAt: iso(written), startedAt: iso(started) };
  // Whole seconds: the job start is stamped with second resolution.
  return Math.floor(written / 1000) < Math.floor(started / 1000)
    ? { ...base, state: 'stale', reason: `gate report is stale (written ${base.writtenAt}, job started ${base.startedAt})` }
    : { ...base, state: 'fresh' };
}

/**
 * Turn blocking findings into the fixer's failure set: the prompt text that
 * stands in for a CI log, and the files to repair (ranked order, bounded).
 * Repo-wide findings (no file) cannot be patched by file and are counted.
 */
function failureSetFromFindings(findings) {
  const shown = findings.slice(0, MAX_REPORT_FINDINGS);
  const lines = [`GateTest gate report: ${findings.length} blocking finding(s)` +
    (findings.length > shown.length ? `, first ${shown.length} shown` : '')];
  const files = [];
  let repoWide = 0;
  for (const f of shown) {
    const where = f.file ? (f.line ? `${f.file}:${f.line}` : f.file) : '(repo-wide)';
    const hint = f.suggestion ? ` | hint: ${oneLine(f.suggestion, 200)}` : '';
    lines.push(`${where}: [${f.module || 'unknown'}] ${oneLine(f.message || f.id)}${hint}`);
    if (!f.file) repoWide += 1;
    else if (!files.includes(f.file)) files.push(f.file);
  }
  return {
    logExcerpt: lines.join('\n'),
    files: files.slice(0, MAX_REPORT_FILES),
    filesBeyondCap: Math.max(0, files.length - MAX_REPORT_FILES),
    repoWide,
  };
}

/**
 * Re-run the gate on the files a report named and judge it by the same
 * blocking verdict: ok means no blocking finding remains in those files. The
 * run writes its report to a temp dir, so the Action's own report (read by
 * the steps after this one) is untouched. A run that leaves no readable
 * report is NOT ok — an unverified patch never reaches a PR.
 */
function runReportGate(repoRoot, opts = {}) {
  const runner = opts.runner || spawnSync;
  const files = opts.files || [];
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gatetest-fix-gate-'));
  try {
    const args = [ENGINE_BIN, '--suite', opts.suite || 'quick', '--project', repoRoot, '--report-dir', outDir];
    for (const f of files) args.push('--file', f);
    const r = runner(process.execPath, args, {
      cwd: repoRoot, encoding: 'utf-8', timeout: opts.timeoutMs || 5 * 60_000,
      env: { ...childEnv(), GATETEST_NO_TELEMETRY: '1' },
    });
    const base = { status: r.status, stdout: '', stderr: r.stderr || '', error: r.error || null };
    const loaded = loadReportFindings(path.join(outDir, REPORT_FILE_NAMES.latestJson), repoRoot);
    if (loaded.state === 'not-checked') {
      return { ...base, ok: false, stderr: `not checked: gate re-run left no readable report (${loaded.reason})\n${base.stderr}` };
    }
    const inScope = new Set(files);
    const remaining = loaded.findings.filter((f) => f.file && inScope.has(f.file));
    const out = remaining.map((f) => `${f.file}:${f.line || 0}: [${f.module}] ${oneLine(f.message || f.id)}`);
    return { ...base, ok: remaining.length === 0, stdout: remaining.length === 0
      ? `no blocking findings remain in the ${files.length} file(s) re-checked`
      : `${remaining.length} blocking finding(s) remain:\n${out.join('\n')}` };
  } finally {
    try { fs.rmSync(outDir, { recursive: true, force: true }); } catch { /* error-ok — temp dir cleanup only */ }
  }
}

// ── Exports ─────────────────────────────────────────────────────────────────

module.exports = {
  // Core constants
  childEnv, DEFAULT_MAX_ATTEMPTS, MAX_LOG_LINES, MAX_FILE_BYTES, MAX_BRANCH_ATTEMPTS,
  // Claude constants (re-exported from lib/ai-ci-fixer-claude.js)
  ANTHROPIC_API_HOST:    fixerClient.ANTHROPIC_API_HOST,
  ANTHROPIC_API_PATH:    fixerClient.ANTHROPIC_API_PATH,
  ANTHROPIC_VERSION:     fixerClient.ANTHROPIC_VERSION,
  DEFAULT_MODEL:         fixerClient.DEFAULT_MODEL,
  CLAUDE_TIMEOUT_MS:     fixerClient.CLAUDE_TIMEOUT_MS,
  MAX_INPUT_CHARS:       fixerClient.MAX_INPUT_CHARS,
  CLAUDE_SYSTEM_PROMPT:  fixerClient.CLAUDE_SYSTEM_PROMPT,
  CLAUDE_RETRY_ATTEMPTS: fixerClient.CLAUDE_RETRY_ATTEMPTS,
  CLAUDE_RETRY_DELAYS_MS:fixerClient.CLAUDE_RETRY_DELAYS_MS,
  CLAUDE_RETRY_BUDGET_MS:fixerClient.CLAUDE_RETRY_BUDGET_MS,
  // Logging
  log, logErr,
  // GitHub
  githubRequest, isRateLimited,
  fetchWorkflowRun, fetchWorkflowLogs, fetchUrl,
  createPullRequest, createIssue,
  branchExists, findFreeBranchName,
  // Parsing
  tailLines, extractFailingFiles, parseStepsFromLog,
  buildClaudePrompt:  fixerClient.buildClaudePrompt,
  parseClaudeResponse:fixerClient.parseClaudeResponse,
  callClaude:         fixerClient.callClaude,
  normaliseCiLog:     fixerClient.normaliseCiLog,
  // I/O
  readFilesForClaude, applyPatches,
  // Runners
  runGate, git, GATE_ARGS,
  // Bodies
  buildPrBody, buildIssueBody,
  // Config
  readEnv,
  // Report mode (KI #120)
  MAX_REPORT_FINDINGS, MAX_REPORT_FILES, ENGINE_BIN,
  defaultReportPath, loadReportFindings, failureSetFromFindings, runReportGate, readPullRequestHead,
  forkRefusal, checkReportFresh,
  // Test helpers
  _callClaudeOnce:        fixerClient._callClaudeOnce,
  _isRetryableClaudeError:fixerClient._isRetryableClaudeError,
  _parseRetryAfter:       fixerClient._parseRetryAfter,
};
