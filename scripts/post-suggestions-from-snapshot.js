#!/usr/bin/env node
/**
 * `gatetest suggestions` — run by action.yml after AI auto-repair. The entry
 * point is defined once (src/core/action-steps.js) and ships in
 * @gatetest/cli, so the public thin action runs this same code.
 *
 * Reads `.gatetest/fix-patches.json` (the snapshot written by
 * `applyPatches` in lib/ai-ci-fixer-core.js), figures out the GitHub PR
 * context from the workflow environment, and posts one inline review
 * comment with a ```suggestion``` block per patched file.
 *
 * The reviewer can then click "Commit suggestion" in GitHub to apply
 * the fix without leaving the UI — the headline feature for HN launch.
 *
 * Failures here are NEVER fatal. The auto-repair PR opens regardless;
 * inline suggestions are an additive surface, not a critical path.
 *
 * Required env (Actions context):
 *   GITHUB_TOKEN       — token with pull-requests: write
 *   GITHUB_REPOSITORY  — owner/repo
 *   GITHUB_EVENT_NAME  — must be `pull_request` (or `pull_request_target`)
 *   GITHUB_REF         — `refs/pull/<N>/merge` — used to extract PR number
 *   GITHUB_SHA         — head commit SHA the suggestions anchor to
 *   GITHUB_API_URL     — the host's REST API (GitHub or Gluecron), or
 *                        GITHUB_SERVER_URL to derive it (src/core/git-host-api.js)
 *
 * For non-PR triggers (push, workflow_dispatch), this script no-ops
 * silently. For workflow_run triggers (downstream of another workflow),
 * a follow-up will plumb the upstream PR number; the no-op shape is
 * the safe interim behaviour.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const { postInlineSuggestionsForPatches } = require('./post-inline-suggestions');
const { gitHostApiBase, API_HOST_UNKNOWN } = require('../src/core/git-host-api');
const {
  resolveContainedFile,
  isLexicallyContainedPath,
  screenPatches,
} = require('../src/core/patch-security-screen');

function log(...args) { console.log('[post-suggestions]', ...args); }

/**
 * Always resolves 0 — inline suggestions are additive and never fail the
 * gate — and returns why it did or did not post, for tests.
 * @param {string[]} [_argv]
 * @param {{ env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch, cwd?: string }} [deps]
 */
async function main(_argv = [], deps = {}) {
  const env = deps.env || process.env;
  const skip = (reason) => { log(reason); return { code: 0, posted: 0, reason }; };

  const eventName = env.GITHUB_EVENT_NAME || '';
  const isPrTrigger = eventName === 'pull_request' || eventName === 'pull_request_target';
  if (!isPrTrigger) {
    return skip(`event is "${eventName}" — only pull_request triggers post inline suggestions today. Skipping.`);
  }
  const token = env.GITHUB_TOKEN;
  if (!token) return skip('GITHUB_TOKEN not present. Skipping.');
  const repoSlug = env.GITHUB_REPOSITORY || '';
  const [owner, repo] = repoSlug.split('/');
  if (!owner || !repo) return skip(`GITHUB_REPOSITORY missing or malformed: "${repoSlug}". Skipping.`);
  const githubApi = gitHostApiBase(env);
  if (!githubApi) return skip(API_HOST_UNKNOWN);

  // PR number: the event payload names it on both hosts; `refs/pull/<N>/merge`
  // is the fallback for a payload that could not be read.
  const prNumber = readPrFromEvent(env, 'number') || prNumberFromRef(env.GITHUB_REF || '');
  if (!prNumber) return skip(`could not determine the PR number (GITHUB_EVENT_PATH, GITHUB_REF "${env.GITHUB_REF || ''}"). Skipping.`);

  // For pull_request triggers GITHUB_SHA is the MERGE commit; the review
  // comment API anchors to the PR HEAD, which the event payload carries.
  const headSha = readPrFromEvent(env, 'headSha') || env.GITHUB_SHA;
  if (!headSha) return skip('Could not determine head SHA. Skipping.');

  const workspace = env.GITHUB_WORKSPACE || deps.cwd || process.cwd();
  const patchFile = path.join(workspace, '.gatetest', 'fix-patches.json');
  if (!fs.existsSync(patchFile)) {
    return skip(`no patch snapshot at ${patchFile} — fix engine did not produce patches. Skipping.`);
  }

  let rawPatches;
  try {
    rawPatches = JSON.parse(fs.readFileSync(patchFile, 'utf-8'));
  } catch (err) {
    return skip(`patch snapshot could not be parsed (fail-closed): ${err && err.message ? err.message : err}`);
  }
  const originals = {};
  const pathWithheld = [];
  const candidates = [];
  if (Array.isArray(rawPatches)) {
    for (const p of rawPatches) {
      const file = p && (p.file ?? p.path ?? '');
      if (!isLexicallyContainedPath(workspace, file)) {
        pathWithheld.push({ file: file || null, state: 'refused', reason: 'path-escapes-workspace', classes: ['path-escape'] });
        continue;
      }
      if (typeof p.originalContent === 'string') {
        candidates.push(p);
        continue;
      }
      const resolved = resolveContainedFile(workspace, file);
      if (!resolved.ok) {
        pathWithheld.push({ file, state: 'refused', reason: resolved.reason, classes: ['path-rejected'] });
        continue;
      }
      try {
        originals[file] = fs.readFileSync(resolved.realPath, 'utf-8');
      } catch (err) {
        pathWithheld.push({ file, state: 'not_checked', reason: `file-unreadable: ${err && err.message ? err.message : err}`, classes: ['read-error'] });
        continue;
      }
      candidates.push(p);
    }
  }
  const screened = Array.isArray(rawPatches)
    ? screenPatches(candidates, originals, { screenFn: deps.screenPatch, timeoutMs: deps.screenTimeoutMs })
    : screenPatches(rawPatches, originals, { screenFn: deps.screenPatch, timeoutMs: deps.screenTimeoutMs });
  const allWithheld = [...pathWithheld, ...screened.withheld];
  for (const w of allWithheld) {
    log(`withheld patch for ${w.file || '<unknown>'} (${w.state}): ${w.reason}`);
  }
  if (screened.passed.length === 0) {
    return {
      code: 0,
      posted: 0,
      withheld: allWithheld.length,
      reason: allWithheld.length > 0 ? 'all patches withheld by security screen' : 'no patches in snapshot',
      details: allWithheld,
    };
  }

  log(`posting inline suggestions for ${owner}/${repo}#${prNumber} (head=${String(headSha).slice(0, 7)})`);
  try {
    const r = await postInlineSuggestionsForPatches({
      patches: screened.passed,
      workspace, owner, repo, prNumber, headSha, token, githubApi,
      fetchImpl: deps.fetchImpl || globalThis.fetch,
      screenPatch: deps.screenPatch,
      screenTimeoutMs: deps.screenTimeoutMs,
    });
    log(`outcome: posted=${r.posted}, skipped=${r.skipped}, errors=${r.errors}, total=${r.total}`);
    for (const d of r.details || []) log('  •', d);
    return { code: 0, posted: r.posted, withheld: allWithheld.length, reason: 'done' };
  } catch (err) {
    return skip(`unexpected error (non-fatal): ${err && err.message ? err.message : err}`);
  }
}

function prNumberFromRef(ref) {
  const m = ref.match(/^refs\/pull\/(\d+)\/(merge|head)$/);
  return m ? Number(m[1]) : null;
}

/** `number` or `headSha` of the PR in the event payload, or null. */
function readPrFromEvent(env, field) {
  try {
    const eventPath = env.GITHUB_EVENT_PATH;
    if (!eventPath || !fs.existsSync(eventPath)) return null;
    const pr = JSON.parse(fs.readFileSync(eventPath, 'utf-8'))?.pull_request;
    if (!pr) return null;
    if (field === 'number') return Number.isInteger(pr.number) && pr.number > 0 ? pr.number : null;
    return (pr.head && typeof pr.head.sha === 'string' && pr.head.sha) || null;
  } catch {
    return null;
  }
}

if (require.main === module) {
  main().then(() => process.exit(0), (err) => {
    log('top-level reject (non-fatal):', err && err.message ? err.message : err);
    process.exit(0);
  });
}

module.exports = { main };
