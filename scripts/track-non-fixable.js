#!/usr/bin/env node
/**
 * `gatetest track-non-fixable` — run by action.yml after gate + auto-fix.
 * The entry point is defined once (src/core/action-steps.js) and ships in
 * @gatetest/cli, so the public thin action runs this same code.
 *
 * Opens one GitHub Issue per error-severity finding the gate flagged
 * but auto-fix didn't patch. Reuses the same idempotent signature-marker
 * pattern as PR comments — re-scans never spawn duplicate issues.
 *
 * Required env (GitHub Actions context):
 *   GITHUB_TOKEN       — token with issues: write
 *   GITHUB_REPOSITORY  — owner/repo
 *   GITHUB_API_URL     — the host's REST API (GitHub or Gluecron), or
 *                        GITHUB_SERVER_URL to derive it (src/core/git-host-api.js)
 *
 * Optional:
 *   GATETEST_MAX_ISSUES — cap issues opened per scan (default 20)
 *
 * Failures are never fatal. We `process.exit(0)` no matter what.
 */

'use strict';

const { runIssueTracker } = require('./post-tracking-issues');
const { gitHostApiBase, repoWebUrl, API_HOST_UNKNOWN } = require('../src/core/git-host-api');
const { ciRunUrl } = require('../src/core/ci-run-url');

function log(...args) { console.log('[track-non-fixable]', ...args); }

/**
 * Always resolves 0 — issue filing never fails the gate — and returns the
 * tracker outcome (or why it did not run), for tests.
 * @param {string[]} [_argv]
 * @param {{ env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch, cwd?: string }} [deps]
 */
async function main(_argv = [], deps = {}) {
  const env = deps.env || process.env;
  const skip = (reason) => { log(reason); return { code: 0, opened: 0, reason }; };

  const token = env.GITHUB_TOKEN;
  if (!token) return skip('GITHUB_TOKEN not present. Skipping.');
  const repoSlug = env.GITHUB_REPOSITORY || '';
  const [owner, repo] = repoSlug.split('/');
  if (!owner || !repo) return skip(`GITHUB_REPOSITORY missing or malformed: "${repoSlug}". Skipping.`);
  const githubApi = gitHostApiBase(env);
  if (!githubApi) return skip(API_HOST_UNKNOWN);

  const workspace = env.GITHUB_WORKSPACE || deps.cwd || process.cwd();
  const maxIssues = Number(env.GATETEST_MAX_ISSUES || 20);
  const repoUrl = ciRunUrl(env) || repoWebUrl(env, repoSlug);

  try {
    const r = await runIssueTracker({
      workspace, owner, repo, token, repoUrl, maxIssues, githubApi,
      fetchImpl: deps.fetchImpl || globalThis.fetch,
    });
    log(`outcome: opened=${r.opened}, skipped=${r.skipped}, errors=${r.errors}, total=${r.total}`);
    if (r.details && r.details.length > 0) {
      for (const d of r.details.slice(0, 10)) log('  •', d);
      if (r.details.length > 10) log(`  ... and ${r.details.length - 10} more`);
    }
    return { code: 0, ...r };
  } catch (err) {
    return skip(`unexpected error (non-fatal): ${err && err.message ? err.message : err}`);
  }
}

if (require.main === module) {
  main().then(() => process.exit(0), (err) => {
    log('top-level reject (non-fatal):', err && err.message ? err.message : err);
    process.exit(0);
  });
}

module.exports = { main };
