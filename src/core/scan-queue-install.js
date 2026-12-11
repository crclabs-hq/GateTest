'use strict';
/**
 * GT-C.31 — first verdict in under 60 s from a GitHub App install, zero configuration.
 *
 * `installation.created` and `installation_repositories.added` carry the repositories the customer just granted.
 * For each (bounded by MAX_INSTALL_REPOS) this module resolves the default branch head with the installation's own
 * token, enqueues ONE quick-suite scan at the highest claim priority (reason `install`, scan-queue-store.js bucket -2),
 * posts the enqueue-time `pending` commit status on that head, and kicks the worker. The verdict itself reaches the
 * commit through the same callback every GitHub-host job uses (github-callback.js).
 *
 * Three timestamps are recorded on the queue row's metadata so the time to first verdict is MEASURED, not claimed:
 *   install_received_at  the webhook arrived (this handler's first line)
 *   enqueued_at          the row was inserted
 *   first_verdict_at     stamped by markDone in the same statement that finishes the row
 * `scripts/ops/time-to-first-verdict.js` reports p50 / p90 from those rows, or not_checked when there are none.
 *
 * GitHub endpoints used are already declared in github-app-permissions.js: `GET /repos/{owner}/{repo}` (metadata)
 * and `GET /repos/{owner}/{repo}/commits/{ref}` (contents), plus the status POST the pending status always used.
 * No I/O is hard-wired: the signature verifier, the GitHub App, the status poster, fetch, the token mint, the queue store and the clock are injected (tests/gt-c31-first-verdict).
 */

const INSTALL_REASON = 'install';
const INSTALL_FIRST_VERDICT_KEY = 'first_verdict_at';
const INSTALL_EVENTS = Object.freeze({ installation: 'created', installation_repositories: 'added' });
/** One install may enqueue at most this many top-priority rows; the rest scan on their first push or PR. */
const MAX_INSTALL_REPOS = 10;
const INSTALL_SUITE = 'quick';
const GITHUB_API = 'https://api.github.com';
const FULL_NAME = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const SHA40 = /^[0-9a-f]{40}$/i;

function repositoriesOf(eventType, p) {
  const list = eventType === 'installation' ? p.repositories : p.repositories_added;
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const r of list) {
    const name = r && typeof r.full_name === 'string' ? r.full_name : '';
    if (!FULL_NAME.test(name) || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push({ fullName: name, isPrivate: r.private === true ? true : (r.private === false ? false : null) });
  }
  return out;
}

/**
 * Pure: classify an installation webhook.
 * @returns {{kind:'not_install'}|{kind:'ignore',reason:string}|{kind:'error',reason:string}|
 *   {kind:'install',installationId:number,repositories:object[],skipped:number}}
 */
function extractInstallEvent(eventType, parsed) {
  if (!Object.prototype.hasOwnProperty.call(INSTALL_EVENTS, eventType || '')) return { kind: 'not_install' };
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'error', reason: 'body must be a JSON object' };
  if (parsed.action !== INSTALL_EVENTS[eventType]) return { kind: 'ignore', reason: `${eventType} action=${parsed.action || '<none>'}` };
  const id = parsed.installation && Number(parsed.installation.id);
  if (!Number.isInteger(id) || id <= 0) return { kind: 'error', reason: 'installation.id is required' };
  const all = repositoriesOf(eventType, parsed);
  return { kind: 'install', installationId: id, repositories: all.slice(0, MAX_INSTALL_REPOS), skipped: Math.max(0, all.length - MAX_INSTALL_REPOS) };
}

async function getJson(fetchImpl, url, token) {
  const res = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'GateTest-install' },
  });
  if (!res || res.status !== 200) return { ok: false, status: res ? res.status : 0 };
  try { return { ok: true, data: await res.json() }; } catch { return { ok: false, status: 200 }; }
}

/** The default branch name and head sha of owner/repo, or `{ reason }` naming what could not be read. */
async function resolveDefaultHead({ owner, repo, token, fetchImpl }) {
  const meta = await getJson(fetchImpl, `${GITHUB_API}/repos/${owner}/${repo}`, token);
  const branch = meta.ok && meta.data && typeof meta.data.default_branch === 'string' ? meta.data.default_branch : '';
  if (!branch) return { reason: `default branch unreadable (status ${meta.status || 'n/a'})` };
  const head = await getJson(fetchImpl, `${GITHUB_API}/repos/${owner}/${repo}/commits/${encodeURIComponent(branch)}`, token);
  const sha = head.ok && head.data && typeof head.data.sha === 'string' ? head.data.sha : '';
  if (!SHA40.test(sha)) return { reason: `default branch head unreadable (status ${head.status || 'n/a'})` };
  return { branch, sha: sha.toLowerCase() };
}

function iso(now) { return new Date(now()).toISOString(); }

async function enqueueOne({ repo, installationId, delivery, receivedAt, token, deps }) {
  const [owner, name] = repo.fullName.split('/');
  const head = await resolveDefaultHead({ owner, repo: name, token, fetchImpl: deps.fetchImpl });
  if (!head.sha) return { repository: repo.fullName, queued: false, reason: head.reason };
  const metadata = {
    reason: INSTALL_REASON, tier: INSTALL_SUITE, suite: INSTALL_SUITE,
    installationId, defaultBranch: head.branch, install_received_at: receivedAt, enqueued_at: iso(deps.now),
  };
  if (repo.isPrivate !== null) metadata.repoVisibility = repo.isPrivate ? 'private' : 'public';
  const enq = await deps.queueStore.enqueueScan({
    eventId: `gh-install-${delivery}-${repo.fullName.toLowerCase()}`, repository: repo.fullName, sha: head.sha,
    ref: `refs/heads/${head.branch}`, host: 'github', metadata, env: deps.env, sql: deps.sql,
  });
  if (enq.duplicate) return { repository: repo.fullName, queued: false, reason: 'duplicate delivery' };
  if (enq.notChecked) return { repository: repo.fullName, queued: false, reason: 'tenant quota: not checked' };
  postPending({ owner, repo: name, sha: head.sha, token, deps });
  return { repository: repo.fullName, queued: true, sha: head.sha, ref: `refs/heads/${head.branch}`, id: enq.id };
}

/** Fire-and-forget enqueue-time pending status: a failure never touches the webhook answer. */
function postPending({ owner, repo, sha, token, deps }) {
  try {
    const p = deps.postCommitStatus({
      owner, repo, sha, state: 'pending', description: 'GateTest — first scan queued',
      targetUrl: deps.baseUrl ? `${deps.baseUrl}/scan/status` : undefined, token, fetchImpl: deps.fetchImpl,
    });
    if (p && typeof p.catch === 'function') p.catch((err) => console.error('[install-scan] pending status failed:', err && err.message ? err.message : err));
  } catch (err) {
    console.error('[install-scan] pending status threw:', err && err.message ? err.message : err);
  }
}

function kickWorker(deps) {
  if (!deps.fetchImpl || !deps.baseUrl) return;
  try {
    const p = deps.fetchImpl(`${deps.baseUrl}/api/scan/worker/tick`, {
      method: 'POST', headers: { 'X-Vercel-Cron-Secret': deps.env.CRON_SECRET || '', 'Content-Type': 'application/json' }, body: '{}',
    });
    if (p && typeof p.catch === 'function') p.catch((err) => console.error('[install-scan] worker kick failed:', err && err.message ? err.message : err));
  } catch (err) {
    console.error('[install-scan] worker kick threw:', err && err.message ? err.message : err);
  }
}

/**
 * Handle one webhook if it is an install event. Returns null for any other event so the caller falls through to
 * processGitHubEvent. Otherwise `{ status, body }` like processGitHubEvent.
 */
async function processInstallEvent({
  rawBody, eventType, delivery, signatureHeader, env, sql, queueStore, fetchImpl, baseUrl,
  githubApp, postCommitStatus, verifyGitHubSignature, now = Date.now,
}) {
  if (!Object.prototype.hasOwnProperty.call(INSTALL_EVENTS, eventType || '')) return null;
  if (!githubApp || typeof githubApp.getInstallationToken !== 'function' || typeof postCommitStatus !== 'function' || typeof verifyGitHubSignature !== 'function') {
    throw new TypeError('processInstallEvent requires injected githubApp, postCommitStatus and verifyGitHubSignature (src/core must not load website/)');
  }
  const receivedAt = iso(now);
  const secret = env.GITHUB_WEBHOOK_SECRET;
  if (!secret) return { status: 503, body: { error: 'GITHUB_WEBHOOK_SECRET is not set' } };
  if (!verifyGitHubSignature(rawBody, signatureHeader, secret)) return { status: 401, body: { error: 'invalid signature' } };
  let parsed;
  try { parsed = JSON.parse(rawBody); } catch { return { status: 400, body: { error: 'malformed: invalid JSON' } }; }
  const ex = extractInstallEvent(eventType, parsed);
  if (ex.kind === 'error') return { status: 400, body: { error: `malformed: ${ex.reason}` } };
  if (ex.kind === 'ignore') return { status: 204, body: null };
  if (!delivery) return { status: 400, body: { error: 'malformed: missing X-GitHub-Delivery header' } };
  if (ex.repositories.length === 0) return { status: 200, body: { queued: 0, results: [], skipped: ex.skipped } };

  const app = githubApp;
  let token;
  try { token = await app.getInstallationToken(ex.installationId); } catch { token = null; }
  if (!token) return { status: 502, body: { error: 'installation token unavailable', queued: 0, notChecked: true } };

  const post = postCommitStatus;
  const deps = { fetchImpl: fetchImpl || fetch, queueStore, sql, env, baseUrl, now, postCommitStatus: post };
  const results = [];
  for (const repo of ex.repositories) {
    try {
      results.push(await enqueueOne({ repo, installationId: ex.installationId, delivery, receivedAt, token, deps }));
    } catch (err) {
      const msg = err && err.message ? err.message : 'enqueue failed';
      console.error('[install-scan] enqueue failed:', msg);
      results.push({ repository: repo.fullName, queued: false, reason: msg });
    }
  }
  const queued = results.filter((r) => r.queued).length;
  if (queued > 0) kickWorker(deps);
  const body = { queued, results, skipped: ex.skipped, suite: INSTALL_SUITE };
  // Nothing queued and a real failure (not a redelivery): a 5xx shows in GitHub's delivery log and is redeliverable.
  const failed = results.some((r) => !r.queued && r.reason !== 'duplicate delivery');
  return { status: queued === 0 && failed ? 502 : 202, body };
}

module.exports = { INSTALL_REASON, INSTALL_FIRST_VERDICT_KEY, INSTALL_EVENTS, MAX_INSTALL_REPOS, INSTALL_SUITE, extractInstallEvent, resolveDefaultHead, processInstallEvent };
