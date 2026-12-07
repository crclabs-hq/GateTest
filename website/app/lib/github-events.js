/**
 * Pure helpers for the GitHub webhook endpoint at
 * `website/app/api/webhook/route.ts`.
 *
 * GateTest is dual-host: push / PR events can arrive from Gluecron (via
 * the Signal Bus at /api/events/push) OR directly from a GitHub App
 * webhook (this path). Once an event is in the shared `scan_queue`,
 * downstream scan execution is host-agnostic — `gluecron-client.ts`
 * resolves `owner/repo` through the Gluecron API when a `GLUECRON_*`
 * token is set, and falls back to the GitHub REST API when a GitHub PAT
 * (ghp_… / gho_… / GITHUB_TOKEN / GATETEST_GITHUB_TOKEN) is configured.
 *
 * This module contains NO network I/O so it can be unit-tested against
 * `node --test` from `tests/github-events.test.js`. The route handler
 * supplies the sql tagged template and the queue store.
 *
 * Wire contract (GitHub App → us):
 *   POST /api/webhook
 *   Headers:
 *     X-GitHub-Event: push | pull_request | ping | ...
 *     X-GitHub-Delivery: <uuid>        (idempotency key)
 *     X-Hub-Signature-256: sha256=<hmac(GITHUB_WEBHOOK_SECRET, rawBody)>
 *     Content-Type: application/json
 *
 * Event handling:
 *   - push: enqueue scan for `repository.full_name` @ `after` on `ref`
 *   - pull_request (opened|synchronize|reopened): enqueue for
 *     `repository.full_name` @ `pull_request.head.sha` on
 *     `pull_request.head.ref`, with PR number recorded
 *   - repository (privatized|publicized|deleted|renamed|transferred): write a "not public" mark for the
 *     repository's old and current names so every public read stops at once (privacy follow-up); publicized is
 *     "unknown until the next signed scan", never public. Other repository actions: 204
 *   - ping: 200 OK (no enqueue — GitHub sends on hook registration)
 *   - anything else: 204 No Content (acknowledge + drop)
 *
 * Security:
 *   - `GITHUB_WEBHOOK_SECRET` missing → 503 (fail closed, Forbidden #15)
 *   - Invalid signature → 401
 *   - Malformed body → 400
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { verifyGitHubSignature } = require('./github-signature');
const { checkWebhook } = require('./dead-repo-guard');
const { quotaRefusalResponse } = require('./scan-queue-fairness');
const { resolveWebhookInstallation } = require('./installation-store');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { visibilityOf, VISIBILITY } = require('../../../lib/public-pr-comment');
const { defaultBranchName, BASE_SOURCES } = require('./diff-scope');

const QUEUE_FULL_THRESHOLD = 500;
const RETRY_AFTER_SECONDS = 30;

/**
 * Log the answer the ci-fix route gave to the webhook's kick. Never throws and
 * never blocks the webhook: it runs after the 202 has gone out.
 * @param {unknown} res  the resolved fetch response (or a test stand-in)
 */
async function reportCiFixOutcome(res) {
  try {
    if (!res || typeof res !== 'object') return;
    const r = /** @type {{ok?: boolean, status?: number, json?: () => Promise<any>}} */ (res);
    const failed = r.ok === false || (typeof r.status === 'number' && r.status >= 400);
    if (!failed) return;
    let detail = '';
    if (typeof r.json === 'function') {
      try {
        const body = await r.json();
        detail = body && (body.status || body.reason || body.error)
          ? ` (${[body.status, body.reason, body.error].filter(Boolean).join(': ')})`
          : '';
      } catch { /* error-ok — the status alone is still reported */ }
    }
    console.error(`[github-webhook] ci-fix not dispatched: route answered ${r.status}${detail}`);
  } catch (err) { // error-ok — reporting must never throw out of a detached promise
    console.error('[github-webhook] ci-fix outcome unreadable:', err && err.message ? err.message : err);
  }
}

// TODO(host-parity): Merjax's Signal Bus (/api/events/push, events-push.js) sends `push.received` only: no
// visibility field and no repository-visibility-change event exists, so a Merjax repository that goes private keeps
// whatever its last scan row says (every Merjax row is stored private today, so nothing of one is served). When
// Merjax states visibility, write the same repo_visibility_marks row from its event (scan-history-store.js
// markRepoNotPublic takes a host).
/** The repository actions that change who may read a repository's score, and the reason each records. */
const VISIBILITY_ACTIONS = {
  privatized: 'privatized',
  publicized: 'publicized-unknown',
  deleted: 'deleted',
  renamed: 'renamed',
  transferred: 'transferred',
};

const NAME_RE = /^[A-Za-z0-9_.-]+$/;

/** Every name the repository was served under that a visibility-changing action leaves behind (old and current). */
function repositoryNames(p, fullName) {
  const names = new Set([fullName]);
  const [owner, name] = fullName.split('/');
  const changes = p.changes && typeof p.changes === 'object' ? p.changes : {};
  const oldName = changes.repository && changes.repository.name && changes.repository.name.from;
  if (typeof oldName === 'string' && NAME_RE.test(oldName)) names.add(`${owner}/${oldName}`);
  const from = changes.owner && changes.owner.from;
  const oldOwner = from && ((from.user && from.user.login) || (from.organization && from.organization.login));
  if (typeof oldOwner === 'string' && NAME_RE.test(oldOwner)) names.add(`${oldOwner}/${name}`);
  return [...names];
}

/** `repository` event: a visibility-changing action is `{ kind: 'visibility' }`; every other action is ignored. */
function extractRepositoryEvent(p, fullName) {
  const action = typeof p.action === 'string' ? p.action : '';
  const reason = VISIBILITY_ACTIONS[action];
  if (!reason) return { kind: 'ignore', reason: `repository action=${action || '<none>'}` };
  return { kind: 'visibility', payload: { names: repositoryNames(p, fullName), reason } };
}

/**
 * Translate a GitHub webhook payload into the canonical scan-queue shape.
 * Returns one of:
 *   { kind: 'enqueue', payload: { eventId, repository, sha, ref, pullRequestNumber } }
 *   { kind: 'ping' }        — acknowledge without enqueue
 *   { kind: 'ignore', reason } — non-actionable event; 204
 *   { kind: 'error', reason } — malformed payload; 400
 *
 * @param {string|null} eventType   X-GitHub-Event value
 * @param {string|null} delivery    X-GitHub-Delivery value (UUID)
 * @param {unknown} parsed           JSON.parse(rawBody)
 */
function extractGitHubEvent(eventType, delivery, parsed) {
  if (eventType === 'ping') return { kind: 'ping' };

  if (!delivery || typeof delivery !== 'string') {
    return { kind: 'error', reason: 'missing X-GitHub-Delivery header' };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { kind: 'error', reason: 'body must be a JSON object' };
  }
  const p = /** @type {Record<string, unknown>} */ (parsed);

  const repo =
    p.repository && typeof p.repository === 'object'
      ? /** @type {Record<string, unknown>} */ (p.repository)
      : null;
  const fullName = repo && typeof repo.full_name === 'string' ? repo.full_name : null;
  if (!fullName || !/^[^/]+\/[^/]+$/.test(fullName)) {
    return { kind: 'error', reason: 'repository.full_name is required' };
  }

  if (eventType === 'repository') return extractRepositoryEvent(p, fullName);

  if (eventType === 'issue_comment') {
    // Suppression in place (advancement #13): a repo insider replies
    // `@gatetest ignore <rule>` under the PR comment. Anything else on
    // this event type is ignored.
    const action = typeof p.action === 'string' ? p.action : '';
    if (action !== 'created') return { kind: 'ignore', reason: `issue_comment action=${action || '<none>'}` };
    const issue = p.issue && typeof p.issue === 'object' ? /** @type {Record<string, unknown>} */ (p.issue) : null;
    const comment = p.comment && typeof p.comment === 'object' ? /** @type {Record<string, unknown>} */ (p.comment) : null;
    if (!issue || !comment) return { kind: 'ignore', reason: 'issue_comment without issue/comment' };
    if (!issue.pull_request) return { kind: 'ignore', reason: 'comment is not on a pull request' };
    // eslint-disable-next-line global-require
    const { parseSuppressionCommand, isAuthorizedCommenter } = require('./suppression-command');
    const cmd = parseSuppressionCommand(typeof comment.body === 'string' ? comment.body : '');
    if (!cmd) return { kind: 'ignore', reason: 'no suppression command in comment' };
    const user = comment.user && typeof comment.user === 'object' ? /** @type {Record<string, unknown>} */ (comment.user) : null;
    if (!isAuthorizedCommenter({
      authorAssociation: comment.author_association,
      userType: user && user.type,
    })) {
      return { kind: 'ignore', reason: 'commenter is not an owner/member/collaborator (or is a bot)' };
    }
    const prNumber = typeof issue.number === 'number' ? issue.number : null;
    if (!prNumber) return { kind: 'error', reason: 'issue.number is required' };
    return {
      kind: 'suppress',
      payload: {
        repository: fullName,
        prNumber,
        rule: cmd.rule,
        actor: user && typeof user.login === 'string' ? user.login : 'unknown',
        installationId: installationIdOf(p),
      },
    };
  }

  if (eventType === 'workflow_run') {
    const action = typeof p.action === 'string' ? p.action : '';
    if (action !== 'completed') {
      return { kind: 'ignore', reason: `workflow_run action=${action || '<none>'}` };
    }
    const wr =
      p.workflow_run && typeof p.workflow_run === 'object'
        ? /** @type {Record<string, unknown>} */ (p.workflow_run)
        : null;
    if (!wr) {
      return { kind: 'error', reason: 'workflow_run object is required' };
    }
    const conclusion = typeof wr.conclusion === 'string' ? wr.conclusion : null;
    if (conclusion !== 'failure') {
      return { kind: 'ignore', reason: `workflow_run conclusion=${conclusion || '<none>'}` };
    }
    const runId = typeof wr.id === 'number' ? wr.id : null;
    if (!runId) {
      return { kind: 'error', reason: 'workflow_run.id is required' };
    }
    const headSha = typeof wr.head_sha === 'string' ? wr.head_sha : null;
    if (!headSha || !/^[0-9a-f]{40}$/i.test(headSha)) {
      return { kind: 'error', reason: 'workflow_run.head_sha must be a 40-hex sha' };
    }
    const headBranch = typeof wr.head_branch === 'string' ? wr.head_branch : 'main';
    const workflowName = typeof wr.name === 'string' ? wr.name : '';
    return {
      kind: 'ci_fix',
      payload: {
        eventId: delivery,
        repository: fullName,
        runId,
        headSha,
        headBranch,
        workflowName,
      },
    };
  }

  if (eventType === 'push') {
    const sha = typeof p.after === 'string' ? p.after : null;
    const ref = typeof p.ref === 'string' ? p.ref : null;
    if (!sha || !/^[0-9a-f]{40}$/i.test(sha)) {
      return { kind: 'error', reason: 'push.after must be a 40-hex sha' };
    }
    if (!ref) {
      return { kind: 'error', reason: 'push.ref is required' };
    }
    // Ignore deletion pushes (sha = 40 zeros)
    if (/^0{40}$/.test(sha)) {
      return { kind: 'ignore', reason: 'branch delete push (all-zero sha)' };
    }
    // push.before is the previous tip — the base for "what did this push
    // change" attribution. All-zeros on a branch create → no base.
    const before = typeof p.before === 'string' && /^[0-9a-f]{40}$/i.test(p.before) && !/^0{40}$/.test(p.before) ? p.before : null;
    return {
      kind: 'enqueue',
      payload: {
        eventId: delivery,
        repository: fullName,
        sha,
        ref,
        pullRequestNumber: null,
        baseSha: before,
        // push.before is the branch's previous tip: the only base a merge head may be rebased from.
        baseSource: before ? BASE_SOURCES.PUSH_BEFORE : BASE_SOURCES.UNKNOWN,
        reason: 'push',
        // The signed payload's own default branch: diff scope never guesses it when it is stated (ADR-020).
        defaultBranch: defaultBranchName(p.repository && p.repository.default_branch),
        // The signed push payload states `repository.private` too; without it a push scan (the newest row)
        // would hide a public repository's score behind an unstated-visibility row.
        visibility: visibilityOf(p.repository),
        visibilityObservedAt: observedAtOf(p.repository && p.repository.pushed_at, null),
        // The signed payload's own installation: the worker mints its read token from it (a private repo is
        // unreadable without the installation the customer granted).
        installationId: installationIdOf(p),
      },
    };
  }

  if (eventType === 'pull_request') {
    const action = typeof p.action === 'string' ? p.action : '';
    const actionable = new Set(['opened', 'synchronize', 'reopened', 'ready_for_review']);
    if (!actionable.has(action)) {
      return { kind: 'ignore', reason: `pull_request action=${action || '<none>'}` };
    }
    const pr =
      p.pull_request && typeof p.pull_request === 'object'
        ? /** @type {Record<string, unknown>} */ (p.pull_request)
        : null;
    if (!pr) {
      return { kind: 'error', reason: 'pull_request object is required' };
    }
    const head =
      pr.head && typeof pr.head === 'object'
        ? /** @type {Record<string, unknown>} */ (pr.head)
        : null;
    const sha = head && typeof head.sha === 'string' ? head.sha : null;
    const refName = head && typeof head.ref === 'string' ? head.ref : null;
    const ref = refName ? `refs/heads/${refName}` : null;
    const number = typeof pr.number === 'number' ? pr.number : null;
    if (!sha || !/^[0-9a-f]{40}$/i.test(sha)) {
      return { kind: 'error', reason: 'pull_request.head.sha must be a 40-hex sha' };
    }
    if (!ref) {
      return { kind: 'error', reason: 'pull_request.head.ref is required' };
    }
    if (number === null) {
      return { kind: 'error', reason: 'pull_request.number is required' };
    }
    const base = pr.base && typeof pr.base === 'object' ? /** @type {Record<string, unknown>} */ (pr.base) : null;
    const baseSha = base && typeof base.sha === 'string' && /^[0-9a-f]{40}$/i.test(base.sha) ? base.sha : null;
    return {
      kind: 'enqueue',
      payload: {
        eventId: delivery,
        repository: fullName,
        sha,
        ref,
        pullRequestNumber: number,
        baseSha,
        // The PR's base sha is the target's tip: never rebased (it is a parent of a merge-of-main head).
        baseSource: baseSha ? BASE_SOURCES.PR_BASE : BASE_SOURCES.UNKNOWN,
        reason: 'pull_request',
        // Read off the signed payload here, once, and carried on the queue
        // row: the worker never asks a client, and never guesses (GT-D.7).
        visibility: visibilityOf(repo),
        visibilityObservedAt: observedAtOf(null, pr.updated_at),
        defaultBranch: defaultBranchName(repo && repo.default_branch),
        installationId: installationIdOf(p),
      },
    };
  }

  return { kind: 'ignore', reason: `unhandled event=${eventType || '<none>'}` };
}

/**
 * When the host observed the repository's visibility, as the signed payload dates it: a push's own
 * `repository.pushed_at` (unix seconds), a pull request's own `updated_at`. Used by the worker only when it is
 * EARLIER than the enqueue time (delivery latency makes the enqueue time later than the observation). null when
 * the payload carries no valid one: the enqueue time alone then stands.
 */
function observedAtOf(seconds, iso) {
  const ms = typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? seconds * 1000
    : (typeof iso === 'string' ? Date.parse(iso) : NaN);
  // A value past the Date range (8.64e15 ms, so seconds of 1e13 or more) makes toISOString throw: unknown, not a 500.
  return Number.isFinite(ms) && ms > 0 && !Number.isNaN(new Date(ms).getTime()) ? new Date(ms).toISOString() : null;
}

/** The App installation id the signed payload states, as a positive integer, else null (never guessed). */
function installationIdOf(p) {
  const id = p && p.installation && typeof p.installation === 'object' ? p.installation.id : null;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** The queue row's metadata: the stated visibility and default branch, when the host stated them. */
function enqueueMetadata(payload) {
  const meta = {};
  // What produced the row, by the names the queue already uses for `reason` (stats and the claim read it).
  if (payload.reason) meta.reason = payload.reason;
  if (payload.visibility === VISIBILITY.PUBLIC || payload.visibility === VISIBILITY.PRIVATE) meta.repoVisibility = payload.visibility;
  if (payload.installationId) meta.installationId = payload.installationId;
  if (payload.defaultBranch) meta.defaultBranch = payload.defaultBranch;
  if (payload.baseSource && payload.baseSource !== BASE_SOURCES.UNKNOWN) meta.baseSource = payload.baseSource;
  if (meta.repoVisibility && payload.visibilityObservedAt) meta.repoVisibilityObservedAt = payload.visibilityObservedAt;
  return Object.keys(meta).length > 0 ? meta : null;
}

// ── Exported for tests ──────────────────────────────────────────────────────

/**
 * End-to-end handler for a POST /api/webhook request. Returns
 * `{ status, body, headers? }` so the route file stays thin.
 *
 * @param {object} args
 * @param {string} args.rawBody
 * @param {string|null} args.eventType
 * @param {string|null} args.delivery
 * @param {string|null} args.signatureHeader
 * @param {Record<string, string | undefined>} args.env
 * @param {Function} args.sql
 * @param {Object} args.queueStore
 * @param {(url:string, init:object)=>Promise<unknown>} [args.fetchImpl]
 * @param {string} [args.baseUrl]
 */
async function processGitHubEvent({
  rawBody,
  eventType,
  delivery,
  signatureHeader,
  env,
  sql,
  queueStore,
  fetchImpl,
  baseUrl,
  githubApp,
}) {
  const secret = env.GITHUB_WEBHOOK_SECRET;
  if (!secret) {
    return {
      status: 503,
      body: { error: 'GITHUB_WEBHOOK_SECRET is not set' },
    };
  }
  if (!verifyGitHubSignature(rawBody, signatureHeader, secret)) {
    return { status: 401, body: { error: 'invalid signature' } };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { status: 400, body: { error: 'malformed: invalid JSON' } };
  }

  const extracted = extractGitHubEvent(eventType, delivery, parsed);
  if (extracted.kind === 'ping') {
    return { status: 200, body: { ok: true, pong: true } };
  }
  if (extracted.kind === 'error') {
    return { status: 400, body: { error: `malformed: ${extracted.reason}` } };
  }
  if (extracted.kind === 'ignore') {
    return { status: 204, body: null };
  }

  // Suppression command (advancement #13) — write .gatetestignore on the
  // PR head branch and record the dismissal for the precision flywheel.
  if (extracted.kind === 'suppress') {
    const { repository, prNumber, rule, actor, installationId } = extracted.payload;
    // eslint-disable-next-line global-require
    const { applySuppression, recordSuppression } = require('./suppression-command');
    // eslint-disable-next-line global-require
    const { resolveGitHubToken } = require('./github-callback');
    const [owner, repo] = repository.split('/');
    let token = null;
    if (installationId) {
      try {
        // eslint-disable-next-line global-require
        const app = githubApp || require('./github-app');
        const inst = await app.installationTokenForRepo(owner, repo, Number(installationId));
        token = inst && inst.token ? inst.token : null;
      } catch {
        token = null;
      }
      if (!token) {
        return { status: 200, body: { suppressed: false, reason: 'GitHub App installation token unavailable for this repository' } };
      }
    } else {
      token = resolveGitHubToken(env);
    }
    if (!token) {
      return { status: 200, body: { suppressed: false, reason: 'no GitHub token configured' } };
    }
    const outcome = await applySuppression({
      owner, repo, prNumber, rule, actor, token,
      fetchImpl: fetchImpl || fetch,
    });
    if (outcome.ok && !outcome.already && sql) {
      try {
        await recordSuppression(sql, { repository, rule, actor, prNumber });
      } catch (err) { // error-ok — telemetry must never undo a landed suppression
        console.error('[github-webhook] recordSuppression failed:', err && err.message ? err.message : err);
      }
    }
    return {
      status: 200,
      body: { suppressed: outcome.ok, ...(outcome.already ? { already: true } : {}), ...(outcome.reason ? { reason: outcome.reason } : {}) },
    };
  }

  // A repository changed hands or visibility: stop serving it publicly now. The mark must be durable before we
  // answer 200; a failed write is a 500 so GitHub shows the delivery failed and it can be redelivered.
  if (extracted.kind === 'visibility') {
    // eslint-disable-next-line global-require
    const { markRepoNotPublic } = require('./scan-history-store');
    try {
      for (const repository of extracted.payload.names) {
        await markRepoNotPublic(sql, { host: 'github.com', repository, reason: extracted.payload.reason });
      }
    } catch (err) {
      const msg = err && err.message ? err.message : 'visibility mark failed';
      console.error('[github-webhook] visibility mark failed:', msg);
      return { status: 500, body: { error: msg } };
    }
    return { status: 200, body: { marked: extracted.payload.names.length, reason: extracted.payload.reason } };
  }

  // workflow_run failure — kick the CI-fix route (fire-and-forget, never blocks).
  if (extracted.kind === 'ci_fix') {
    if (fetchImpl && baseUrl) {
      const ciFix = fetchImpl(`${baseUrl}/api/scan/ci-fix`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${env.CRON_SECRET || ''}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(extracted.payload),
      });
      if (ciFix && typeof ciFix.then === 'function') {
        // Still fire-and-forget: the 202 below never waits for this. But a
        // RESOLVED non-2xx answer (the route's 503 `not_checked` when no
        // operator token is set, a 502 from GitHub) is an outcome too, and it
        // was dropped on the floor until GT-F.91. The route records its own
        // not_checked outcome durably (audit_log); this line is the webhook
        // side of the same fact, so the two logs agree.
        ciFix.then(reportCiFixOutcome, (err) => {
          console.error(
            '[github-webhook] ci-fix kick failed:',
            err && err.message ? err.message : err
          );
        });
      }
    }
    return { status: 202, body: { queued: true, kind: 'ci_fix', eventId: extracted.payload.eventId } };
  }

  const payload = extracted.payload;

  const dead = await checkWebhook({ sql, host: 'github', repository: payload.repository, installationId: payload.installationId });
  if (dead.skip) return { status: 202, body: { queued: false, skipped: dead.reason, eventId: payload.eventId, since: dead.since } };
  // Backpressure, as on the Signal Bus path.
  let depth = 0;
  try {
    depth = await queueStore.getQueueDepth(sql);
  } catch (err) { // error-ok — queue depth check fails open; still enqueue rather than drop the event
    console.error('[github-webhook] getQueueDepth failed:', err && err.message ? err.message : err);
  }
  if (depth >= QUEUE_FULL_THRESHOLD) {
    return {
      status: 429,
      body: { error: 'queue full', depth },
      headers: { 'Retry-After': String(RETRY_AFTER_SECONDS) },
    };
  }

  let enq;
  try {
    enq = await queueStore.enqueueScan({
      eventId: payload.eventId,
      repository: payload.repository,
      sha: payload.sha,
      ref: payload.ref,
      pullRequestNumber: payload.pullRequestNumber,
      baseSha: payload.baseSha || null,
      host: 'github',
      supersedes: true,
      // Only a visibility the host actually stated is recorded (absent = fail closed).
      ...(enqueueMetadata(payload) ? { metadata: enqueueMetadata(payload) } : {}),
      env, sql,
    });
  } catch (err) {
    const msg = err && err.message ? err.message : 'enqueue failed';
    console.error('[github-webhook] enqueueScan failed:', msg);
    return { status: 500, body: { error: msg } };
  }
  const quotaRefused = quotaRefusalResponse(enq);
  if (quotaRefused) return { status: quotaRefused.status, body: { ...quotaRefused.body, eventId: payload.eventId }, headers: { 'Retry-After': quotaRefused.retryAfter } };

  // Enqueue-time `pending` commit status (2026-08-18 audit advancement #11): between the push and the scan
  // the commit showed NOTHING, indistinguishable from a dead integration. Fire-and-forget: a status failure
  // never affects the webhook response, and no token skips it (the callback path reports that).
  if (!enq.duplicate && payload.repository && payload.repository.includes('/') && payload.sha) {
    try {
      // eslint-disable-next-line global-require
      const { resolveGitHubToken, postCommitStatus } = require('./github-callback');
      const token = resolveGitHubToken(env);
      if (token) {
        const [owner, repo] = payload.repository.split('/');
        const p = postCommitStatus({
          owner,
          repo,
          sha: payload.sha,
          state: 'pending',
          description: 'GateTest — scan queued',
          targetUrl: baseUrl ? `${baseUrl}/scan/status` : undefined,
          token,
          fetchImpl: fetchImpl || fetch,
        });
        if (p && typeof p.catch === 'function') {
          p.catch((err) => {
            console.error(
              '[github-webhook] pending status failed:',
              err && err.message ? err.message : err
            );
          });
        }
      }
    } catch (err) {
      console.error(
        '[github-webhook] pending status threw:',
        err && err.message ? err.message : err
      );
    }
  }

  if (!enq.duplicate && fetchImpl && baseUrl) {
    try {
      const url = `${baseUrl}/api/scan/worker/tick`;
      const p = fetchImpl(url, {
        method: 'POST',
        headers: {
          'X-Vercel-Cron-Secret': env.CRON_SECRET || '',
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      if (p && typeof p.catch === 'function') {
        p.catch((err) => {
          console.error(
            '[github-webhook] worker kick failed:',
            err && err.message ? err.message : err
          );
        });
      }
    } catch (err) {
      console.error(
        '[github-webhook] worker kick threw:',
        err && err.message ? err.message : err
      );
    }
  }

  // Installation: the signed payload's id wins, the store fills the gap, and
  // neither is an explicit "not checked" (GT-F.66), never a silent success.
  const installation = await resolveWebhookInstallation({
    payload: parsed,
    owner: String(payload.repository || '').split('/')[0],
    sql,
  });
  if (installation.source === 'not_checked') {
    console.error('[github-webhook] installation not checked:', installation.reason);
  }
  const installationBody = installation.installationId
    ? { installation: { id: installation.installationId, source: installation.source } }
    : { installation: { id: null, source: 'not_checked', reason: installation.reason } };

  if (enq.duplicate) {
    return { status: 200, body: { duplicate: true, eventId: payload.eventId, ...installationBody } };
  }
  return { status: 202, body: { queued: true, eventId: payload.eventId, ...installationBody } };
}

module.exports = {
  QUEUE_FULL_THRESHOLD,
  RETRY_AFTER_SECONDS,
  verifyGitHubSignature,
  extractGitHubEvent,
  processGitHubEvent,
};
