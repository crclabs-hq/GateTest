#!/usr/bin/env node
'use strict';

/**
 * Nightly rule-standing update PR generator (GT-S.13 / ADR-015 §4).
 * Enforces src/core/standing-ratchet-guard.js fail-closed (exit 1 BLOCKED on
 * any loosening), no-ops on zero standing diff, and on --apply publishes
 * website/app/data/rule-standing.json + lib/rule-standing.json in a temp clone
 * on `precision/nightly-standing-update` and opens/updates a DRAFT PR (never
 * merges, never arms auto-merge; missing token / refusal -> exit 3 NOT CHECKED).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { evaluateStandingRatchet, buildStandingChangePrSummary } = require('../../src/core/standing-ratchet-guard');
const { PROVEN_BOUND, MIN_JUDGED, WARNING_BOUND, Z } = require('../../src/core/rule-standing');
const { merjaxEnv, gitHostBaseUrl } = require('../../src/core/git-host-config');
const { generate, render } = require('../generate-rule-standing');
const { createClient, ForgeNotChecked } = require('./forge-rest');

const ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_BRANCH = 'precision/nightly-standing-update';
const DEFAULT_BASE = 'main';
const WEB_LEDGER_REL = 'website/app/data/rule-standing.json';
const LIB_LEDGER_REL = 'lib/rule-standing.json';
const PROTECTED_BRANCHES = new Set(['main', 'master']);
const THRESHOLD_FLOORS = Object.freeze([
  ['provenBound', PROVEN_BOUND],
  ['minJudged', MIN_JUDGED],
  ['warningBound', WARNING_BOUND],
  ['z', Z],
]);
const GIT_NOT_CHECKED_RE = /\b(401|403)\b|Authentication failed|Invalid username or (password|token)|could not read Username|Permission denied|Could not resolve|unable to access|Connection refused|Failed to connect|timed out|Network is unreachable|Temporary failure in name resolution/i;
const isPlaceholder = (v) => typeof v === 'string' && v.includes('${{');

function scrubSecrets(text, token) {
  let out = String(text || '');
  if (typeof token === 'string' && token.length > 0) {
    out = out.split(token).join('[REDACTED]');
    const b64 = Buffer.from(token, 'utf8').toString('base64');
    if (b64.length >= 6) out = out.split(b64).join('[REDACTED]');
    const basicB64 = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
    if (basicB64.length >= 6) out = out.split(basicB64).join('[REDACTED]');
  }
  out = out.replace(/Authorization:\s*(Bearer|Basic)\s+\S+/gi, 'Authorization: $1 [REDACTED]');
  return out;
}

function buildIsolatedGitEnv(env = {}, token = '') {
  const clean = {};
  const source = env && typeof env === 'object' ? env : {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined || /^git_/i.test(k)) continue;
    clean[k] = v;
  }
  if (!clean.PATH && process.env.PATH) clean.PATH = process.env.PATH;
  clean.GIT_CONFIG_NOSYSTEM = '1';
  clean.GIT_CONFIG_GLOBAL = os.devNull;
  clean.GIT_TERMINAL_PROMPT = '0';
  if (token) {
    clean.GIT_CONFIG_COUNT = '1';
    clean.GIT_CONFIG_KEY_0 = 'http.extraHeader';
    clean.GIT_CONFIG_VALUE_0 = `Authorization: Bearer ${token}`;
  }
  return clean;
}

function classifyGitError(err, token, context) {
  if (err instanceof ForgeNotChecked) return new ForgeNotChecked(scrubSecrets(err.message, token));
  if (err && err._classified) return err;
  const detail = scrubSecrets([err && err.stderr, err && err.stdout, err && err.message].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim(), token);
  const msg = context ? `${context}: ${detail || `git exit ${err && err.status}`}` : (detail || `git failed (exit ${err && err.status})`);
  if (GIT_NOT_CHECKED_RE.test(detail)) return new ForgeNotChecked(msg);
  const wrapped = new Error(msg);
  wrapped._classified = true;
  return wrapped;
}

function resolveToken(env = process.env) {
  for (const [source, raw] of [['MERJAX_TOKEN', merjaxEnv('TOKEN', env)], ['GITHUB_TOKEN', env && env.GITHUB_TOKEN], ['GH_TOKEN', env && env.GH_TOKEN]]) {
    if (typeof raw === 'string' && raw.trim() !== '' && !isPlaceholder(raw)) return { token: raw.trim(), source };
  }
  return { token: '', source: null };
}
const readLedgerJson = (filePath) => { try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return null; } }; // error-ok — missing or corrupt ledger surfaces as NOT CHECKED

function countStandings(ledger) {
  const counts = { proven: 0, warning: 0, unproven: 0, total: 0 };
  for (const r of (ledger && Array.isArray(ledger.rules) ? ledger.rules : [])) {
    counts.total += 1;
    if (r.standing === 'proven' || r.standing === 'blocking') counts.proven += 1;
    else if (r.standing === 'warning' || r.standing === 'provisional' || r.standing === 'advisory') counts.warning += 1;
    else counts.unproven += 1;
  }
  return counts;
}

function enforceProvenBoundFloor(afterLedger, ratchet) {
  if (ratchet.status === 'NOT CHECKED') return ratchet;
  const added = [];
  const thresholds = afterLedger && afterLedger.thresholds;
  const hasKeyViolation = (key) => ratchet.violations.some((v) => v.code === 'threshold_loosened' && String(v.message || '').includes(`"${key}"`));
  if (!thresholds || typeof thresholds !== 'object' || Array.isArray(thresholds)) {
    if (!ratchet.violations.some((v) => v.code === 'threshold_loosened')) {
      added.push({ code: 'threshold_loosened', ruleId: null, message: 'after ledger is missing required thresholds block' });
    }
  } else {
    for (const [key, floor] of THRESHOLD_FLOORS) {
      const val = thresholds[key];
      if ((typeof val !== 'number' || !Number.isFinite(val) || val < floor) && !hasKeyViolation(key)) {
        added.push({ code: 'threshold_loosened', ruleId: null, message: `threshold "${key}" (${String(val)}) is below required floor (${floor})` });
      }
    }
  }
  if (!added.length) return ratchet;
  const violations = [...ratchet.violations, ...added];
  return {
    ...ratchet,
    status: 'BLOCKED',
    requiresPr: false,
    violations,
    summary: ratchet.summary.replace(/^(PASSED|BLOCKED)/, 'BLOCKED').replace(/violations=\d+/, `violations=${violations.length}`),
  };
}

function buildStandingPrProposal({ ratchet, beforeLedger, afterLedger, branch = DEFAULT_BRANCH, base = DEFAULT_BASE, date }) {
  const t = ratchet.transitions;
  const before = countStandings(beforeLedger);
  const after = countStandings(afterLedger);
  const parts = [
    t.promoted.length && `${t.promoted.length} promoted`,
    t.demoted.length && `${t.demoted.length} demoted`,
    t.added.length && `${t.added.length} added`,
    t.removed.length && `${t.removed.length} removed`,
  ].filter(Boolean);
  const title = `chore(precision): nightly rule standing update (${parts.join(', ') || 'standing update'})`;
  const body = [
    buildStandingChangePrSummary(ratchet).trimEnd(),
    '',
    '### Standing Counts & Ratchet Verdict',
    `- **Ratchet verdict:** \`${ratchet.status}\` (\`${ratchet.summary}\`)`,
    `- **Before:** ${before.proven} proven, ${before.warning} warning, ${before.unproven} unproven (${before.total} total)`,
    `- **After:** ${after.proven} proven, ${after.warning} warning, ${after.unproven} unproven (${after.total} total)`,
    `- **Branch:** \`${branch}\` -> \`${base}\`${date ? ` (${date})` : ''}`,
    '',
    '**Draft PR — never auto-merged.** Requires a green merge-gate run on this exact head SHA and independent review before merge.',
    '',
  ].join('\n');
  return {
    branch, base, draft: true, autoMerge: false, merge: false, title, body,
    counts: { before, after, promoted: t.promoted.length, demoted: t.demoted.length, added: t.added.length, removed: t.removed.length, unchanged: t.unchanged.length },
    promotedRules: t.promoted.map((r) => r.ruleId),
    demotedRules: t.demoted.map((r) => r.ruleId),
    addedRules: t.added.map((r) => r.ruleId),
    removedRules: t.removed.map((r) => r.ruleId),
    ratchetVerdict: ratchet.status,
  };
}

function resolveCloneUrl({ env, remoteUrl, allowLocalRemote }) {
  const assertHttpUrl = (raw, label) => {
    let parsed;
    try { parsed = new URL(raw); } catch { parsed = null; } // error-ok — invalid URL fails closed below
    if (!parsed || !/^https?:$/i.test(parsed.protocol) || !/^https?:\/\//i.test(raw)) {
      throw new Error(`refusing unsupported ${label} "${raw}" (expected http:// or https://)`);
    }
    return raw;
  };
  if (remoteUrl !== null && remoteUrl !== undefined) {
    const trimmed = String(remoteUrl).trim();
    if (allowLocalRemote === true && path.isAbsolute(trimmed) && !trimmed.startsWith('-')) return trimmed;
    return assertHttpUrl(trimmed, 'remote URL');
  }
  const repo = String((env && env.GITHUB_REPOSITORY) || '').trim();
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new ForgeNotChecked(`GITHUB_REPOSITORY is "${repo}", expected owner/name`);
  const serverUrl = assertHttpUrl(String((env && env.GITHUB_SERVER_URL) || gitHostBaseUrl(env)).trim().replace(/\/+$/, ''), 'server URL');
  return `${serverUrl}/${repo}.git`;
}

function publishStandingBranch({ branch, base, renderedLedger, token, env = process.env, commitMessage, remoteUrl = null, allowLocalRemote = false }) {
  if (!branch || PROTECTED_BRANCHES.has(branch) || branch === base) {
    throw new Error(`refusing to push standing update to protected/base branch "${branch}"`);
  }
  const cloneUrl = resolveCloneUrl({ env, remoteUrl, allowLocalRemote });
  const gitEnv = buildIsolatedGitEnv(env, token);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'precision-standing-pr-'));
  const git = (args, cwd = work) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    git(['clone', '--quiet', '--depth', '1', '--branch', base, '--', cloneUrl, work], os.tmpdir());
    git(['config', 'user.name', 'gatetest-precision[bot]']);
    git(['config', 'user.email', 'gatetest-precision@users.noreply.github.com']);
    git(['checkout', '-q', '-B', branch]);
    for (const rel of [WEB_LEDGER_REL, LIB_LEDGER_REL]) {
      const dest = path.join(work, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, renderedLedger);
    }
    git(['add', WEB_LEDGER_REL, LIB_LEDGER_REL]);
    try {
      git(['diff', '--cached', '--quiet']);
      return { pushed: false, branch, reason: 'already_up_to_date' };
    } catch (diffErr) {
      if (diffErr.status !== 1) throw classifyGitError(diffErr, token, 'git diff --cached failed');
    }
    git(['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', commitMessage]);
    let remoteSha = '';
    try { remoteSha = git(['ls-remote', '--exit-code', '--heads', 'origin', branch]).trim().split(/\s+/)[0] || ''; } catch (err) {
      if (err.status !== 2) throw classifyGitError(err, token, `cannot list remote branch "${branch}"`);
    }
    git(remoteSha ? ['push', `--force-with-lease=${branch}:${remoteSha}`, 'origin', branch] : ['push', 'origin', branch]);
    return { pushed: true, branch, sha: git(['rev-parse', 'HEAD']).trim() };
  } catch (err) {
    throw classifyGitError(err, token);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

async function runPrecisionStandingPr(options = {}) {
  const root = options.root || ROOT;
  const mode = options.mode === 'apply' ? 'apply' : 'dry-run';
  const branch = options.branch || DEFAULT_BRANCH;
  const base = options.base || DEFAULT_BASE;
  const date = options.date || new Date().toISOString().slice(0, 10);
  const env = options.env || process.env;
  const beforeLedger = Object.prototype.hasOwnProperty.call(options, 'beforeLedger') ? options.beforeLedger : readLedgerJson(path.join(root, WEB_LEDGER_REL));
  let afterLedger;
  if (Object.prototype.hasOwnProperty.call(options, 'afterLedger')) {
    afterLedger = options.afterLedger;
  } else {
    try {
      afterLedger = generate(root);
    } catch (err) {
      const reason = `NOT CHECKED: failed to generate rule standing ledger (${err && err.message ? err.message : String(err)})`;
      const ratchet = {
        status: 'NOT CHECKED',
        transitions: { status: 'NOT CHECKED', reason, promoted: [], demoted: [], added: [], removed: [], unchanged: [] },
        violations: [{ code: 'generator_failed', ruleId: null, message: reason }],
        requiresPr: false,
        summary: reason,
      };
      const summaryMarkdown = buildStandingChangePrSummary(ratchet);
      if (options.summaryOut) {
        fs.mkdirSync(path.dirname(options.summaryOut), { recursive: true });
        fs.writeFileSync(options.summaryOut, summaryMarkdown);
      }
      return { status: 'NOT CHECKED', action: 'not_checked', exitCode: 3, reason, ratchet, summaryMarkdown, proposal: null, pr: null };
    }
  }

  const ratchet = enforceProvenBoundFloor(afterLedger, evaluateStandingRatchet(beforeLedger, afterLedger, options.ratchetOptions || {}));
  const summaryMarkdown = buildStandingChangePrSummary(ratchet);
  if (options.summaryOut) {
    fs.mkdirSync(path.dirname(options.summaryOut), { recursive: true });
    fs.writeFileSync(options.summaryOut, summaryMarkdown);
  }
  if (ratchet.status === 'BLOCKED') return { status: 'BLOCKED', action: 'blocked', exitCode: 1, reason: ratchet.summary, ratchet, summaryMarkdown, proposal: null, pr: null };
  if (ratchet.status === 'NOT CHECKED') return { status: 'NOT CHECKED', action: 'not_checked', exitCode: 3, reason: ratchet.summary, ratchet, summaryMarkdown, proposal: null, pr: null };
  if (!ratchet.requiresPr) return { status: 'PASSED', action: 'noop', exitCode: 0, reason: 'no standing transitions detected', ratchet, summaryMarkdown, proposal: null, pr: null };

  const proposal = buildStandingPrProposal({ ratchet, beforeLedger, afterLedger, branch, base, date });
  if (mode !== 'apply') return { status: 'PASSED', action: 'dry_run_proposal', exitCode: 0, reason: 'dry-run standing PR proposal ready', ratchet, summaryMarkdown, proposal, pr: null };
  if (PROTECTED_BRANCHES.has(branch) || branch === base) {
    return { status: 'BLOCKED', action: 'blocked', exitCode: 1, reason: `refusing to push to protected/base branch "${branch}"`, ratchet, summaryMarkdown, proposal, pr: null };
  }
  const { token } = resolveToken(env);
  if (!token) {
    return { status: 'NOT CHECKED', action: 'not_checked', exitCode: 3, reason: 'NOT CHECKED: missing token (set MERJAX_TOKEN or GITHUB_TOKEN)', ratchet, summaryMarkdown, proposal, pr: null };
  }
  try {
    const published = await (options.publishBranch || publishStandingBranch)({ branch, base, renderedLedger: render(afterLedger), token, env, commitMessage: proposal.title });
    if (!published || published.pushed === false) {
      return { status: 'PASSED', action: 'noop', exitCode: 0, reason: (published && published.reason) || 'already_up_to_date', ratchet, summaryMarkdown, proposal, published: published || { pushed: false, branch, reason: 'already_up_to_date' }, dispatched: null, pr: null };
    }
    const client = options.client || createClient({ env: { ...env, GITHUB_TOKEN: token }, fetchImpl: options.fetchImpl });
    const pr = await client.upsertPull({ head: branch, base, title: proposal.title, body: proposal.body, draft: true });
    const dispatched = options.dispatch ? await client.dispatchWorkflow(options.dispatch, branch) : null;
    const actualDraft = typeof pr.draft === 'boolean' ? pr.draft : null;
    const prLabel = actualDraft === true ? 'draft PR' : (actualDraft === false ? 'PR (draft=false)' : 'PR (draft=unknown)');
    const action = pr.action === 'updated'
      ? (actualDraft === true ? 'updated_draft_pr' : 'updated_pr')
      : (actualDraft === true ? 'created_draft_pr' : 'created_pr');
    return { status: 'PASSED', action, exitCode: 0, reason: `${pr.action} ${prLabel} #${pr.number}`, ratchet, summaryMarkdown, proposal, published, dispatched, pr: { ...pr, draft: actualDraft, autoMerge: false } };
  } catch (err) {
    const safeMessage = scrubSecrets(err && err.message ? err.message : String(err), token);
    if (err instanceof ForgeNotChecked) return { status: 'NOT CHECKED', action: 'not_checked', exitCode: 3, reason: `NOT CHECKED: ${safeMessage}`, ratchet, summaryMarkdown, proposal, pr: null };
    return { status: 'BLOCKED', action: 'error', exitCode: 1, reason: safeMessage, ratchet, summaryMarkdown, proposal, pr: null };
  }
}

function parseArgs(argv) {
  const opts = { mode: 'dry-run', branch: DEFAULT_BRANCH, base: DEFAULT_BASE, date: null, dispatch: null, summaryOut: null, json: false };
  const valueFlags = { '--branch': 'branch', '--base': 'base', '--date': 'date', '--dispatch': 'dispatch', '--summary-out': 'summaryOut' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') opts.mode = 'dry-run';
    else if (a === '--apply') opts.mode = 'apply';
    else if (a === '--json') opts.json = true;
    else if (Object.prototype.hasOwnProperty.call(valueFlags, a) && argv[i + 1] !== undefined) opts[valueFlags[a]] = argv[++i];
    else throw new Error(`unknown or incomplete argument "${a}"`);
  }
  if (opts.date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(opts.date)) throw new Error(`--date must be YYYY-MM-DD, got "${opts.date}"`);
  return opts;
}

async function main(argv, io = { stdout: process.stdout, stderr: process.stderr }, deps = {}) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) { io.stderr.write(`precision-standing-pr: ${err.message}\n`); return 2; }
  const res = await runPrecisionStandingPr({ ...opts, ...deps });
  if (opts.json) io.stdout.write(`${JSON.stringify({ status: res.status, action: res.action, reason: res.reason, proposal: res.proposal, pr: res.pr })}\n`);
  else {
    io.stdout.write(`precision-standing-pr: ${res.status} (${res.action}) — ${res.reason}\n`);
    if (res.status === 'BLOCKED' && res.ratchet && res.ratchet.violations.length) {
      for (const v of res.ratchet.violations) io.stderr.write(`  - ${v.code}: ${v.message}\n`);
    }
  }
  return res.exitCode;
}

if (require.main === module) main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
module.exports = { DEFAULT_BRANCH, DEFAULT_BASE, resolveToken, scrubSecrets, buildIsolatedGitEnv, enforceProvenBoundFloor, buildStandingPrProposal, publishStandingBranch, runPrecisionStandingPr, parseArgs, main };
