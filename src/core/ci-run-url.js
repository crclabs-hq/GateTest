'use strict';

/**
 * Where is this scan running, and how does a developer get it back on their
 * own machine?
 *
 * The Fifty, move 28: "couldn't reproduce it locally" is the most expensive
 * sentence in CI. `gatetest replay <run-url>` already exists; what was
 * missing was the URL, printed where the failure is read. GitHub Actions
 * exposes everything needed as environment variables, so a blocked gate can
 * lead with the one command that reproduces it.
 *
 * Host-aware: the run URL follows GITHUB_SERVER_URL, which Actions-compatible
 * runners other than github.com also set (the Gluecron runner sets
 * https://gluecron.com). `gatetest replay` can only fetch runs from the
 * github.com REST API (lib/github-runs.js), so on any other host we never
 * print a replay command that would fail — we say so plainly and hand over
 * the local command instead.
 *
 * Pure: takes `env` so it can be tested without touching process.env.
 */

/** Hosts whose run URLs `gatetest replay` can actually fetch. */
const { isGitHostDomain } = require('./git-host-config');

const REPLAYABLE_HOSTS = new Set(['github.com', 'www.github.com']);

/** Fallback local command when the caller has nothing more specific. */
const DEFAULT_LOCAL_COMMAND = 'npx gatetest';

/**
 * The URL of the current Actions run, or null when not in one.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string|null}
 */
function ciRunUrl(env = process.env) {
  if (env.GITHUB_ACTIONS !== 'true') return null;
  const repo = env.GITHUB_REPOSITORY;
  const runId = env.GITHUB_RUN_ID;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !runId || !/^\d+$/.test(runId)) return null;
  const server = (env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, '');
  return `${server}/${repo}/actions/runs/${runId}`;
}

function _hostname(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * True when `gatetest replay <url>` can fetch this run.
 * @param {string|null} url
 * @returns {boolean}
 */
function isReplayableRunUrl(url) {
  const host = url ? _hostname(url) : null;
  return Boolean(host && REPLAYABLE_HOSTS.has(host));
}

/**
 * A human name for the host behind a run URL ("Gluecron", or the hostname).
 * @param {string} url
 * @returns {string}
 */
function runHostLabel(url) {
  const host = _hostname(url) || 'this host';
  if (isGitHostDomain(host)) return 'Gluecron';
  if (REPLAYABLE_HOSTS.has(host)) return 'GitHub';
  return host;
}

/**
 * The `gatetest replay` command that reproduces this run locally, or null
 * when not in CI or when the run lives on a host replay cannot fetch from.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string|null}
 */
function replayCommand(env = process.env) {
  const url = ciRunUrl(env);
  return url && isReplayableRunUrl(url) ? `npx gatetest replay ${url}` : null;
}

/**
 * The one line a blocked gate leads with in CI, or null outside CI:
 *   - github.com run  → `npx gatetest replay <url>`
 *   - any other host  → an honest "not supported yet" plus the local command
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [localCommand] — the local reproduce command, when the caller knows the suite
 * @returns {string|null}
 */
function reproduceHint(env = process.env, localCommand) {
  const url = ciRunUrl(env);
  if (!url) return null;
  if (isReplayableRunUrl(url)) return `npx gatetest replay ${url}`;
  const local = (localCommand && String(localCommand).trim()) || DEFAULT_LOCAL_COMMAND;
  return `replay from ${runHostLabel(url)} run URLs is not supported yet; run: ${local}`;
}

module.exports = {
  ciRunUrl,
  replayCommand,
  reproduceHint,
  isReplayableRunUrl,
  runHostLabel,
  REPLAYABLE_HOSTS,
  DEFAULT_LOCAL_COMMAND,
};
