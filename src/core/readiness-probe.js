'use strict';

/**
 * Production readiness probe — proves the CUSTOMER JOURNEY works against a
 * live deployment, rather than proving the code compiles.
 *
 * WHY THIS EXISTS. On 2026-07-27/28 the test suite was green — 6,700+ tests
 * passing, website build clean, self-scan gate PASSED — while all of the
 * following were true in production:
 *
 *   * the deployment was 102 commits and one minor version stale
 *   * `/billing`, the self-serve Stripe portal, returned 404
 *   * `POST /api/watches/tick` returned 405, so the Continuous tier's
 *     scheduler silently did nothing
 *   * paid MCP customers received no API key, because the env var was
 *     stored under a typo'd name
 *
 * Not one of those is visible to a test suite. Every one is obvious to
 * something that asks the live site a question. "Tests pass" is not a
 * readiness signal; "a stranger can arrive, get value, pay, and get value
 * again, with no human involved" is.
 *
 * DESIGN RULES
 *   1. SIDE-EFFECT FREE. This runs on a schedule against production. It
 *      never completes a payment, never writes customer data, never mutates
 *      anything. Every step is a GET, a POST that we expect to be REJECTED
 *      (auth probes), or the free public scan of our OWN public repo —
 *      read-only, no third party's resources, no customer data. That last
 *      one was added 2026-08-16: see checkProductWorks() for why a probe
 *      that never runs the product cannot tell you the product works.
 *   2. NO SECRETS REQUIRED. Every check is unauthenticated, so it can run
 *      from CI or a laptop without handing credentials to a cron job.
 *   3. A step reports WHY, not just red. A failure that does not tell you
 *      what to do next is barely better than silence.
 *
 * Pure module: no I/O at import, `fetch` injected, so it is testable without
 * a network.
 */

const { isSafeRevision } = require('./diff-base');

const DEFAULT_TIMEOUT_MS = 10_000;
// The free preview is enqueue-and-poll (GT-F.116): poll its pollUrl this often, for at most this long.
const SCAN_POLL_INTERVAL_MS = 5_000;
const SCAN_POLL_DEADLINE_MS = 120_000;

/** Severity of a failed step. `critical` fails the probe. */
const CRITICAL = 'critical';
const WARNING = 'warning';

/**
 * How old a production build may get before it is a defect rather than a
 * quiet week. Two days warns; a week is the point at which "we shipped that
 * fix" has become false without anyone noticing.
 */
const STALE_BUILD_WARN_DAYS = 2;
const STALE_BUILD_CRITICAL_DAYS = 7;

/**
 * deploy/fresh drift thresholds (issue #683) — the live commit is compared
 * against origin/main by ACTUAL history, not by how old the build
 * timestamp looks. On 2026-09-23 this step passed "commit 7026fbec, 0.4d
 * old" while origin/main was five merges ahead and the box had not
 * deployed in ten hours — a young build can still be badly behind.
 *
 * pass:     live == main, or <= DRIFT_PASS_MAX_BEHIND commit(s) behind AND
 *           the oldest unshipped commit is younger than DRIFT_PASS_MAX_MINUTES
 * critical: >= DRIFT_CRITICAL_MIN_BEHIND commits behind, or the oldest
 *           unshipped commit is older than DRIFT_CRITICAL_MIN_MINUTES
 * warning:  everything in between
 */
const DRIFT_PASS_MAX_BEHIND = 1;
const DRIFT_PASS_MAX_MINUTES = 20;
const DRIFT_CRITICAL_MIN_BEHIND = 5;
const DRIFT_CRITICAL_MIN_MINUTES = 180;

/**
 * Our own public repo — the canary target. No third party is involved.
 * It must stay PUBLIC: the free scan reads it anonymously, the way a stranger's
 * repo is read. Until 2026-10-06 this was the GateTest source repo, which is
 * private, so product/scan reported "could not read repo file tree" — a probe
 * defect wearing the shape of an outage.
 */
const DEFAULT_CANARY_REPO = 'https://github.com/crclabs-hq/gatetest-arena';

/** Build age in days from an ISO timestamp, or null if unusable. */
function buildAgeDays(builtAt, now = Date.now()) {
  if (!builtAt) return null;
  const t = Date.parse(builtAt);
  if (Number.isNaN(t)) return null;
  return (now - t) / 86_400_000;
}

/**
 * A git adapter for the deploy/fresh drift check (issue #683). The
 * adapter is `(args: string[]) => string`, injected so this stays a pure,
 * testable module — see checkDeployDrift. Any failure is swallowed to
 * `null`: a probe step must report a red result, never throw.
 */
function tryAdapter(adapter, args) {
  try {
    return adapter(args);
  } catch {
    return null;
  }
}

function minutesSince(iso, now) {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return (now - t) / 60_000;
}

function formatDuration(minutes) {
  if (minutes === null) return 'an unknown time';
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return `${Math.round(minutes)} minute${Math.round(minutes) === 1 ? '' : 's'}`;
  const hours = minutes / 60;
  if (hours < 48) return `${hours.toFixed(1)} hours`;
  return `${(hours / 24).toFixed(1)} days`;
}

/**
 * Commits reachable from `main` but not from `live`, oldest first. `null`
 * means the adapter could not answer (unreadable ref, no adapter) — the
 * caller must not treat that as "zero commits behind".
 */
function unshippedCommits(adapter, live, main) {
  if (!isSafeRevision(live) || !isSafeRevision(main)) return null; // never handed to git
  const raw = tryAdapter(adapter, ['log', '--reverse', '--format=%H%x1f%s%x1f%cI', `${live}..${main}`]);
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return [];
  return trimmed.split('\n').map((line) => {
    const [sha, subject, date] = line.split('\x1f');
    return { sha, subject, date };
  });
}

/**
 * Compare the live commit against origin/main by real history, instead of
 * trusting a build timestamp (issue #683: a build can be "0.4d old" and
 * still be five merges behind, because the box simply stopped deploying).
 * Returns `null` when the adapter is not usable at all (no adapter,
 * unreadable origin/main) so the caller can fall back to the age-only
 * signal; returns `{ notAncestor: true, mainSha }` when the live commit is
 * not in main's history at all — a hotfix or a rollback, which cannot be
 * counted in commits and must not be reported as an ordinary lag.
 */
function checkDeployDrift(adapter, liveCommit) {
  if (typeof adapter !== 'function') return null;
  if (!isSafeRevision(String(liveCommit))) return null; // never handed to git: see checkDeployFreshness
  tryAdapter(adapter, ['fetch', '--quiet', 'origin', 'main']);
  const mainSha = tryAdapter(adapter, ['rev-parse', 'origin/main']);
  if (!mainSha) return null;

  const live = String(liveCommit);
  if (mainSha.toLowerCase().startsWith(live.toLowerCase()) || live.toLowerCase().startsWith(mainSha.toLowerCase())) {
    return { behind: 0, unshipped: [], mainSha };
  }

  const knownCommit = tryAdapter(adapter, ['cat-file', '-e', `${live}^{commit}`]) !== null;
  const isAncestor = knownCommit && tryAdapter(adapter, ['merge-base', '--is-ancestor', live, mainSha]) !== null;
  if (!isAncestor) {
    return { notAncestor: true, mainSha };
  }

  const unshipped = unshippedCommits(adapter, live, mainSha);
  if (unshipped === null) return { behind: null, unshipped: null, mainSha };
  return { behind: unshipped.length, unshipped, mainSha };
}

function ok(name, detail, extra = {}) {
  return { name, ok: true, detail, ...extra };
}
function fail(name, detail, severity, fix, extra = {}) {
  return { name, ok: false, detail, severity, fix, ...extra };
}
/**
 * The third state (Doctrine #1): the step had nothing to compare against.
 * `ok: false` so it can never be read as a pass; WARNING so it never fails
 * readiness on its own; `notChecked: true` so every renderer can pull it
 * out of the pass/fail count and print it as its own bucket.
 */
function notChecked(name, detail, fix, extra = {}) {
  return { name, ok: false, notChecked: true, detail, severity: WARNING, fix, ...extra };
}

/**
 * One HTTP call with a timeout that never throws — a network blip must be a
 * reported step failure, not a crashed probe.
 */
async function request(fetchFn, url, { method = 'GET', timeoutMs = DEFAULT_TIMEOUT_MS, json = null } = {}) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const headers = { accept: 'application/json,text/html' };
    if (json) headers['content-type'] = 'application/json';
    const res = await fetchFn(url, {
      method,
      headers,
      body: json ? JSON.stringify(json) : undefined,
      signal: controller ? controller.signal : undefined,
    });
    let body = '';
    try { body = await res.text(); } catch { /* error-ok — body is optional */ }
    return { ok: true, status: res.status, body };
  } catch (err) {
    const aborted = err && err.name === 'AbortError';
    return { ok: false, status: 0, error: aborted ? `timeout after ${timeoutMs}ms` : (err && err.message) || 'network error' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function parseJson(body) {
  try { return JSON.parse(body); } catch { return null; }
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

/**
 * Is the deployed build the one we think it is?
 *
 * This is the single most valuable check here. The stale deploy went
 * unnoticed for 11 days and broke four customer-facing things at once; it is
 * invisible to every test and obvious to this one question.
 */
async function checkDeployFreshness(fetchFn, base, expectedCommit, deployAdapter, now = Date.now()) {
  const r = await request(fetchFn, `${base}/api/platform-status`);
  if (!r.ok) return fail('deploy/reachable', `/api/platform-status unreachable: ${r.error}`, CRITICAL, 'Is the site up? Check the host and DNS.');
  if (r.status !== 200) return fail('deploy/reachable', `/api/platform-status returned HTTP ${r.status}`, CRITICAL, 'The app is not serving. Check the process and the reverse proxy.');

  const data = parseJson(r.body);
  if (!data) return fail('deploy/reachable', '/api/platform-status returned non-JSON', CRITICAL, 'Something other than the app is answering — check the proxy.');

  const commit = String(data.commit || '');
  if (!commit || commit === 'unknown') {
    return fail(
      'deploy/stamped', `commit reports "${commit || 'missing'}"`, CRITICAL,
      'Build with `npm run build` (the prebuild step stamps the git SHA), or set GIT_COMMIT in the build env. Without this you cannot tell a fresh deploy from a stale one.',
      { commit },
    );
  }
  if (expectedCommit && !commit.startsWith(expectedCommit) && !expectedCommit.startsWith(commit)) {
    return fail(
      'deploy/fresh', `live commit ${commit.slice(0, 12)} != expected ${expectedCommit.slice(0, 12)}`, CRITICAL,
      'The deploy did not take. Redeploy before trusting anything else in this report — every check below is measuring the OLD build.',
      { commit, expectedCommit },
    );
  }
  // The stamp comes from the live site and is later an argument to git: a value
  // git would read as an option (`--output=…`) is never passed. Not checked.
  if (!isSafeRevision(commit)) {
    return notChecked(
      'deploy/fresh', `live commit stamp ${JSON.stringify(commit.slice(0, 40))} — NOT CHECKED: unsafe ref ignored (not a plain commit reference, so it was not handed to git)`,
      'Rebuild with `npm run build` so prebuild stamps a real git sha.', { commit: commit.slice(0, 40) },
    );
  }
  const expectedMatched = Boolean(expectedCommit);
  // A commit stamp only proves we can TELL fresh from stale — it does not
  // prove fresh. On 2026-08-16 this step printed a green "deploy/fresh" for a
  // build that was ten days old, because it only asserted the stamp existed.
  // A check named "fresh" that passes a stale deploy is worse than no check:
  // it answers the question the reader actually asked, wrongly.
  //
  // issue #683: age is not enough either — production sat five merges
  // behind origin/main and reported "commit 7026fbec, 0.4d old" because the
  // build genuinely WAS young when it was made; the box simply never
  // redeployed for the ten hours after that. When the probe runs in
  // Actions (repo checked out with full history) it compares the live
  // commit against origin/main directly; the age fact is kept as a second
  // signal, never the deciding one when the comparison is available.
  const age = buildAgeDays(data.builtAt);
  const agePart = age === null ? '' : `, ${age.toFixed(1)}d old`;
  const versionPart = data.version ? ` (v${data.version})` : '';
  const deployedAt = data.deployedAt ? String(data.deployedAt) : null;
  const lastDeployPart = deployedAt ? `; last deploy ${deployedAt}` : '; last deploy time unknown';

  // issue #706 part 4: the box's OWN pull-deploy.sh status
  // (/api/platform-status `lastPullDeploy`, part 1) — a signal that can be
  // present even when the drift/age checks below look fine, because a box
  // that has stopped deploying can still be serving a recent-looking build
  // from before it stalled. Only printed when the last attempt actually
  // failed; a healthy or unknown status adds nothing here (the admin
  // overview and the "Production deploy stalled" issue, #706 parts 2 and 4,
  // are where "unknown" itself is worth surfacing).
  const lastPullDeploy = data.lastPullDeploy && typeof data.lastPullDeploy === 'object' ? data.lastPullDeploy : null;
  // "backoff" (PR 6994) is the box holding a retry after failed deploys of
  // the same commit — a failure state, printed as one.
  const pullDeployPart =
    lastPullDeploy && (lastPullDeploy.result === 'failed' || lastPullDeploy.result === 'backoff')
      ? `; last deploy attempt: ${lastPullDeploy.result}, ${lastPullDeploy.reason || 'no reason recorded'}, at ${lastPullDeploy.at || 'unknown time'}`
      : '';

  const drift = checkDeployDrift(deployAdapter, commit);
  if (!drift) {
    // No adapter available (e.g. running outside a checkout) — fall back
    // to the age-only signal this step used before #683. Age alone is not
    // freshness (see checkDeployDrift for why), but it is the only signal
    // available when origin/main can't be resolved.
    if (age !== null && age >= STALE_BUILD_CRITICAL_DAYS) {
      return fail(
        'deploy/fresh', `live build is ${age.toFixed(1)} days old (commit ${commit.slice(0, 12)}, built ${data.builtAt})${lastDeployPart}${pullDeployPart}`, CRITICAL,
        'Deploys have stopped reaching production. Check that BOX_SSH_KEY / BOX_SSH_HOST are set on the repo so .github/workflows/deploy-box.yml can actually ship, then compare /api/platform-status `commit` against `git rev-parse HEAD`.',
        { commit, ageDays: age },
      );
    }
    if (age !== null && age >= STALE_BUILD_WARN_DAYS) {
      return fail(
        'deploy/fresh', `live build is ${age.toFixed(1)} days old (commit ${commit.slice(0, 12)})${lastDeployPart}${pullDeployPart}`, WARNING,
        'Not yet critical, but nothing has shipped in a while — confirm that is deliberate and not a broken deploy path.',
        { commit, ageDays: age },
      );
    }
    // issue #807 R5 (served sha vs expected): with no expected commit, no
    // origin/main and no build time there is NOTHING to compare the served
    // sha against, and this step used to print a green "deploy/fresh" from
    // the commit stamp alone — the exact claim the 2026-08-16 note above
    // says is worse than no check. Say so instead.
    if (expectedMatched) {
      return ok('deploy/fresh', `commit ${commit.slice(0, 12)}${versionPart} matches expected ${expectedCommit.slice(0, 12)}${agePart}${lastDeployPart}${pullDeployPart}`, { commit, expectedCommit, ageDays: age });
    }
    if (age === null) {
      return notChecked(
        'deploy/fresh',
        `commit ${commit.slice(0, 12)}${versionPart} — NOT CHECKED: no expected commit, no origin/main to compare against, and /api/platform-status carries no builtAt${lastDeployPart}${pullDeployPart}`,
        'Pass --expect <sha> or set GITHUB_SHA, run inside a checkout that can resolve origin/main, or build with `npm run build` so prebuild stamps builtAt. Until one of these exists this step cannot tell a fresh deploy from a stale one.',
        { commit },
      );
    }
    return ok('deploy/fresh', `commit ${commit.slice(0, 12)}${versionPart}${agePart} (age only — no expected commit or origin/main to compare against)${lastDeployPart}${pullDeployPart}`, { commit, ageDays: age });
  }

  if (drift.notAncestor) {
    return fail(
      'deploy/fresh',
      `live commit ${commit.slice(0, 12)} is not an ancestor of origin/main (${drift.mainSha.slice(0, 12)}) — cannot count commits behind${agePart}${lastDeployPart}${pullDeployPart}`,
      WARNING,
      'This looks like a hotfix applied directly to production, or a rollback — not ordinary lag. If it is a deliberate hotfix, confirm it gets merged back to main; if it is a rollback, confirm that was intentional.',
      { commit, mainSha: drift.mainSha },
    );
  }

  if (drift.behind === null) {
    return fail(
      'deploy/fresh',
      `commit ${commit.slice(0, 12)}${versionPart} — could not determine how many commits behind origin/main it is${agePart}${lastDeployPart}${pullDeployPart}`,
      WARNING,
      'The comparison against origin/main failed. Check that the checkout has full history (fetch-depth: 0) and that origin/main resolves.',
      { commit, mainSha: drift.mainSha },
    );
  }

  const behind = drift.behind;
  const oldest = drift.unshipped[0] || null;
  const oldestAgeMinutes = oldest ? minutesSince(oldest.date, now) : null;
  const oldestFact = oldest
    ? `oldest unshipped: ${oldest.sha.slice(0, 12)} ${oldest.subject}, merged ${formatDuration(oldestAgeMinutes)} ago`
    : null;
  const unshippedList = drift.unshipped.map((c) => `${c.sha.slice(0, 12)} ${c.subject}`).join('; ');

  if (behind === 0) {
    return ok('deploy/fresh', `commit ${commit.slice(0, 12)}${versionPart} matches origin/main${agePart}${lastDeployPart}${pullDeployPart}`, { commit, behind: 0 });
  }

  const plural = behind === 1 ? '' : 's';
  const isCritical = behind >= DRIFT_CRITICAL_MIN_BEHIND || (oldestAgeMinutes !== null && oldestAgeMinutes >= DRIFT_CRITICAL_MIN_MINUTES);
  if (isCritical) {
    return fail(
      'deploy/fresh',
      `production is ${behind} commit${plural} behind main (${oldestFact})${agePart}${lastDeployPart}${pullDeployPart}`,
      CRITICAL,
      `Deploys have stopped reaching production. Unshipped merges: ${unshippedList}. Check the deploy pipeline and redeploy.`,
      { commit, behind, mainSha: drift.mainSha },
    );
  }

  const isFresh = behind <= DRIFT_PASS_MAX_BEHIND && oldestAgeMinutes !== null && oldestAgeMinutes < DRIFT_PASS_MAX_MINUTES;
  if (isFresh) {
    return ok('deploy/fresh', `commit ${commit.slice(0, 12)}${versionPart}, ${behind} commit${plural} behind main (within grace)${agePart}${lastDeployPart}${pullDeployPart}`, { commit, behind, mainSha: drift.mainSha });
  }

  return fail(
    'deploy/fresh',
    `production is ${behind} commit${plural} behind main (${oldestFact})${agePart}${lastDeployPart}${pullDeployPart}`,
    WARNING,
    `Not yet critical, but production has fallen behind. Unshipped merges: ${unshippedList}. Confirm the deploy pipeline is still running.`,
    { commit, behind, mainSha: drift.mainSha },
  );
}

/** Is the deployment actually configured, by its own account? */
async function checkConfig(fetchFn, base) {
  const r = await request(fetchFn, `${base}/api/status`);
  if (!r.ok || r.status !== 200) {
    return [fail('config/reachable', `/api/status ${r.ok ? `HTTP ${r.status}` : r.error}`, CRITICAL, 'The status endpoint is the deployment self-report. If it is down, treat everything else as unknown.')];
  }
  const data = parseJson(r.body);
  if (!data) return [fail('config/reachable', '/api/status returned non-JSON', CRITICAL, 'Check the proxy.')];

  const steps = [];
  const missingRequired = Array.isArray(data.missing_required) ? data.missing_required : [];
  const missingImportant = Array.isArray(data.missing_important) ? data.missing_important : [];

  steps.push(missingRequired.length === 0
    ? ok('config/required', 'all required env vars set')
    : fail('config/required', `missing: ${missingRequired.map((m) => m.name || m).join(', ')}`, CRITICAL,
      'The site returns 503 until these are set. Set them on the host and restart.'));

  // "Important" means a paid feature silently degrades — which is worse than
  // an outage, because nobody notices while money still changes hands.
  steps.push(missingImportant.length === 0
    ? ok('config/important', 'all important env vars set')
    : fail('config/important', `missing: ${missingImportant.map((m) => m.name || m).join(', ')}`, CRITICAL,
      'These do not break the site, they break a feature a customer has PAID for, silently. Treat as critical.'));

  // A SET-BUT-WRONG secret is invisible to every "missing" list — the var is
  // present, so `missing_required` is empty and `config/required` goes green.
  // /api/status has reported GATETEST_PRIVATE_KEY under `invalid_placeholders`
  // (the pasted documentation example, not the real .pem) since 2026-08-06,
  // and this probe read straight past it for ten days while printing "all
  // required env vars set". scripts/marketplace-preflight.js already read this
  // field; the two disagreed about whether production was configured, and the
  // one running every 30 minutes was the one that was wrong.
  const placeholders = Array.isArray(data.invalid_placeholders) ? data.invalid_placeholders : [];
  steps.push(placeholders.length === 0
    ? ok('config/placeholders', 'no documentation filler in live secrets')
    : fail('config/placeholders',
      `documentation filler: ${placeholders.map((p) => p.name || p).join(', ')}`, CRITICAL,
      'The variable is SET but holds the example value from the docs, so every call it authenticates fails. Replace it with the real secret on the host and restart. GATETEST_PRIVATE_KEY in this state means GitHub App auth is dead: no commit statuses, no PR comments, and no repo reads.'));

  return steps;
}

/**
 * Surfaces a paying customer needs. A 404 here is exactly the shape the
 * stale deploy took: the code existed, the deployment did not have it.
 */
/**
 * True only when the site itself answers `{paused: true}` from the one sales
 * switch the pricing section renders from (PaidOnly -> lib/sales-pause).
 * Unreachable, non-200 or unparseable is not proof of a pause: false.
 */
async function salesArePaused(fetchFn, base) {
  const r = await request(fetchFn, `${base}/api/sales-status`);
  if (!r.ok || r.status !== 200) return false;
  const body = parseJson(r.body);
  return body !== null && typeof body === 'object' && body.paused === true;
}

async function checkCustomerSurfaces(fetchFn, base, surfaces) {
  const steps = [];
  for (const s of surfaces) {
    const r = await request(fetchFn, `${base}${s.path}`);
    if (!r.ok) {
      steps.push(fail(`surface${s.path}`, r.error, s.severity || CRITICAL, `${s.why} — the page is unreachable.`));
      continue;
    }
    if (r.status === 404) {
      steps.push(fail(`surface${s.path}`, 'HTTP 404', s.severity || CRITICAL,
        `${s.why} This is what a stale deploy looks like: the route exists in the repo but not in the running build.`));
      continue;
    }
    if (r.status >= 400) {
      steps.push(fail(`surface${s.path}`, `HTTP ${r.status}`, s.severity || CRITICAL, s.why));
      continue;
    }
    // A 200 is not the same as "the page still does its job" — a route can
    // survive a refactor with its content gutted.
    if (s.content && !String(r.body || '').includes(s.content)) {
      if (s.hiddenWhileSalesPaused && await salesArePaused(fetchFn, base)) {
        steps.push(ok(`surface${s.path}`, `HTTP ${r.status} (no ${s.content}: sales are paused, /api/sales-status says so)`));
        continue;
      }
      steps.push(fail(`surface${s.path}`, `HTTP 200 but missing ${s.content}`, s.severity || CRITICAL, s.contentWhy || s.why));
      continue;
    }
    steps.push(ok(`surface${s.path}`, `HTTP ${r.status}${s.content ? ` (contains ${s.content})` : ''}`));
  }
  return steps;
}

/**
 * Scheduler endpoints must accept BOTH methods and must be authenticated.
 *
 * Two distinct past failures, both silent: `/api/watches/tick` was GET-only
 * so every POST scheduler got a 405 while reporting success; and an older
 * build failed OPEN when CRON_SECRET was unset, leaving the worker publicly
 * triggerable. A 401/403 is the PASS here — 405 means the scheduler is
 * broken, 200 means it is unauthenticated.
 */
async function checkSchedulerEndpoints(fetchFn, base, paths) {
  const steps = [];
  for (const p of paths) {
    for (const method of ['GET', 'POST']) {
      const r = await request(fetchFn, `${base}${p}`, { method });
      const name = `cron${p}[${method}]`;
      if (!r.ok) { steps.push(fail(name, r.error, CRITICAL, 'Endpoint unreachable.')); continue; }
      if (r.status === 405) {
        steps.push(fail(name, 'HTTP 405 Method Not Allowed', CRITICAL,
          `Any scheduler using ${method} silently fails while reporting success. Both methods must be accepted.`));
        continue;
      }
      if (r.status === 200) {
        // Two very different causes, and the probe cannot tell them apart
        // from outside — so say both rather than assert the scarier one.
        // The first draft claimed "publicly triggerable"; the actual cause
        // on /api/scan/worker/tick was a GET handler that returned a
        // self-documenting blob and did no work. Both are real problems,
        // but reporting the wrong one sends the reader down the wrong path.
        steps.push(fail(name, 'HTTP 200 without credentials', CRITICAL,
          `Either this endpoint is publicly triggerable (it must require Authorization: Bearer $CRON_SECRET and fail CLOSED when unset), `
          + `or ${method} is a documentation stub that does no work — in which case a ${method}-based scheduler reports success while nothing runs. `
          + 'Check the handler: a 200 here is the one status nobody investigates.'));
        continue;
      }
      steps.push(ok(name, `HTTP ${r.status} (rejected unauthenticated, as it should)`));
    }
  }
  return steps;
}

/**
 * Does the product actually DO ITS JOB?
 *
 * Every other check here asks whether a page loads or a variable is set. None
 * of them run the product. On 2026-08-16 all of them were green while the free
 * scan — the top of the entire funnel — returned "appears to be empty or
 * unreachable" for expressjs/express, vercel/next.js and every other repo on
 * earth, because production's GitHub credential was a placeholder returning
 * 401. A visitor was told THEIR repo was broken. That had been true for ten
 * days, through roughly 480 runs of this probe, and this probe reported the
 * site 10/11 healthy the whole time.
 *
 * A monitor that never exercises the product cannot tell you the product
 * works. This step is the difference between "the site is up" and "the site
 * is useful", and they are not the same claim.
 *
 * Read-only and free: it scans our own public repo through the same public
 * endpoint a stranger uses. No third party's resources, no payment, no
 * customer data, no credentials.
 */
async function checkProductWorks(fetchFn, base, repoUrl, poll = {}) {
  const name = 'product/scan';
  const posted = await request(fetchFn, `${base}/api/scan/preview`, {
    method: 'POST',
    json: { repoUrl },
    // A real scan does real work — the 10s default would report our own
    // impatience as an outage.
    timeoutMs: 45_000,
  });

  if (!posted.ok) return fail(name, `free scan unreachable: ${posted.error}`, CRITICAL, 'The free preview is the top of the funnel. If it does not answer, no visitor can ever become a customer.');

  // GT-F.116 (ADR-010 stage 3): the preview enqueues and answers 202 { id, pollUrl };
  // GET pollUrl carries the result. Reading the 202 itself as the answer held the
  // Estate Probe red with the scan working (issue #32786).
  let r = posted;
  if (posted.status === 202) {
    const queued = parseJson(posted.body);
    const pollUrl = queued && typeof queued.pollUrl === 'string' ? queued.pollUrl : '';
    if (!pollUrl) {
      return fail(name, 'free scan answered 202 with no pollUrl: the result cannot be read', CRITICAL,
        'POST /api/scan/preview must answer 202 { id, pollUrl } (website/app/lib/scan-request-handlers.js).',
        { status: posted.status, body: String(posted.body || '').slice(0, 300) });
    }
    const intervalMs = poll.intervalMs ?? SCAN_POLL_INTERVAL_MS;
    const deadlineMs = poll.deadlineMs ?? SCAN_POLL_DEADLINE_MS;
    const sleepFn = poll.sleepFn || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const target = /^https?:\/\//.test(pollUrl) ? pollUrl : `${base}${pollUrl}`;
    let waited = 0;
    let state = 'queued';
    while (state === 'queued' || state === 'running') {
      if (waited >= deadlineMs) {
        return fail(name, `free scan still ${state} after ${Math.round(deadlineMs / 1000)}s: no result to read`, CRITICAL,
          'A visitor waiting this long sees nothing. Check the scan worker lanes draining scan_queue and /api/scan/worker/tick.',
          { pollUrl });
      }
      await sleepFn(intervalMs);
      waited += intervalMs;
      r = await request(fetchFn, target);
      if (!r.ok) return fail(name, `free scan result unreachable: ${r.error}`, CRITICAL, `The scan was queued but GET ${pollUrl} did not answer.`);
      const polled = parseJson(r.body);
      state = r.status === 200 && polled && typeof polled.state === 'string' ? polled.state : 'answered';
    }
  }

  const data = parseJson(r.body);
  const excerpt = String(r.body || '').slice(0, 300);
  // The visitor got NOTHING: every scanner slot was held (or the budget was spent), so the preview says not_checked.
  // That is the product failing its funnel, not a quiet probe: CRITICAL, never a pass (doctrine 1).
  if (r.status === 503 && data && data.code === 'not_checked') {
    return fail(name, `free scan not checked: scanners busy (reason: ${data.reason || 'unspecified'})`, CRITICAL,
      'A visitor scanning a public repo is told nothing was scanned. Check the queue drain lanes holding both engine slots (queue scans may use all but one), the box memory plan, and /api/scan/preview timing in the proxy log.',
      { status: r.status, body: excerpt });
  }
  if (r.status === 429 || (data && typeof data.error === 'string' && /rate limit/i.test(data.error))) {
    // Our own per-visitor limiter answered, so NO scan ran: self-inflicted, not an outage, but also not a pass.
    // Reported as NOT CHECKED (a warning), never as a green tick.
    return notChecked(name, 'free scan not checked: the per-visitor rate limit answered before any scan ran (probe ran too soon after the last one)',
      'Re-run the probe after the limiter window; a 429 proves nothing about whether the scan works.', { status: r.status, body: excerpt });
  }
  if (r.status !== 200 || !data) {
    const why = data && data.error ? data.error : `HTTP ${r.status}`;
    return fail(name, `free scan failed: ${why}`, CRITICAL,
      'Run it yourself: POST /api/scan/preview {"repoUrl":"' + repoUrl + '"}. If it reports the repo is empty or unreachable, check config/placeholders above — a dead GitHub credential surfaces here as a lie about the customer\'s repository.',
      { status: r.status, body: excerpt });
  }
  if (data.ok === false) {
    return fail(name, `free scan returned an error: ${data.error || 'unspecified'}`, CRITICAL,
      'The endpoint answered but refused to scan a known-good public repo. This is the exact shape of the 2026-08-16 outage.',
      { body: String(r.body || '').slice(0, 300) });
  }

  // A 200 that says it was cut or not checked is not a pass either (the preview's own `checked` / `partial` fields).
  if (data.checked === 'not_checked') {
    return fail(name, 'free scan returned 200 but reports not_checked: nothing was scanned', CRITICAL,
      'The preview must answer 503 not_checked when it scanned nothing; a 200 with checked:not_checked is the old empty-success shape.',
      { body: excerpt });
  }

  // Answered 200 but found nothing in a repo we know has findings — that is
  // an empty scan dressed as a successful one, which is the failure mode a
  // naive "did it return 200" check would wave through.
  // /api/scan/preview answers { moduleSummary: [...], findings: [...], total }
  // — not { modules, filesScanned }. Reading only the latter made a HEALTHY
  // funnel read as "scanned nothing" the moment it came back (2026-08-18).
  const moduleCount = Array.isArray(data.modules) ? data.modules.length
    : Array.isArray(data.moduleSummary) ? data.moduleSummary.length : 0;
  const fileCount = Number(data.filesScanned || data.files || 0);
  const findingCount = Array.isArray(data.findings) ? data.findings.length : Number(data.total || 0);
  if (moduleCount === 0 && fileCount === 0 && findingCount > 0) {
    return ok(name, `free scan works (${findingCount} finding(s))`);
  }
  if (moduleCount === 0 && fileCount === 0) {
    return fail(name, 'free scan returned 200 but scanned nothing (no modules, no files)', CRITICAL,
      'A scan that reads zero files is a failure wearing a success status code. Check that the git host credential can read the tree.',
      { body: String(r.body || '').slice(0, 300) });
  }
  const cut = data.checked === 'partial' || (data.partial && typeof data.partial === 'object') ? ' — partial: the budget cut the run' : '';
  return ok(name, `free scan works (${moduleCount} module result(s)${fileCount ? `, ${fileCount} files` : ''})${cut}`);
}

// ---------------------------------------------------------------------------
// Public
// ---------------------------------------------------------------------------

/**
 * NOT a guess at what "should" exist — every entry was checked against the
 * repo. The first draft of this list included `/pricing`, which 404s in
 * production and looked like more stale-deploy damage. It is not: pricing is
 * an anchor on the home page (`/#pricing`, rendered by components/Pricing.tsx)
 * and `website/app/pricing/` has never existed. That was a bug in the PROBE.
 *
 * Worth stating plainly, because a monitor that cries wolf gets muted, and a
 * muted monitor is worse than none. Anything added here must be verified to
 * exist at HEAD first — see the `content` check below for surfaces that are
 * sections rather than routes.
 */
const DEFAULT_SURFACES = [
  { path: '/', why: 'The front door.', content: 'id="pricing"', hiddenWhileSalesPaused: true, contentWhy: 'Pricing is a section on the home page, not a route. If the anchor is gone, nobody can see what anything costs.' },
  { path: '/billing', why: 'Self-serve subscription management. Without it every cancellation becomes a support email, then a dispute.' },
  { path: '/checkout', why: 'The payment entry point.' },
  { path: '/mcp', why: 'The $29/mo tier landing page.' },
];

const DEFAULT_CRON_PATHS = ['/api/watches/tick', '/api/scan/worker/tick'];

/**
 * Run the probe.
 *
 * @param {object} opts
 * @param {string} opts.baseUrl
 * @param {string} [opts.expectedCommit] — usually `git rev-parse HEAD` of main
 * @param {Function} [opts.fetchFn]
 * @param {Function} [opts.deployAdapter] — `(args: string[]) => string` git
 *   adapter for the deploy/fresh drift check (issue #683); omit to fall
 *   back to the age-only signal (no origin/main comparison available)
 * @param {number} [opts.now] — injectable clock for tests
 * @param {Array}  [opts.surfaces]
 * @param {Array}  [opts.cronPaths]
 * @param {Function} [opts.sleepFn] — `(ms) => Promise` between scan polls; injectable for tests
 * @param {number} [opts.scanPollIntervalMs]
 * @param {number} [opts.scanPollDeadlineMs]
 * @returns {Promise<{ready: boolean, steps: Array, failures: Array, summary: object}>}
 */
async function runReadinessProbe(opts = {}) {
  const base = String(opts.baseUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('runReadinessProbe: baseUrl is required');
  const fetchFn = opts.fetchFn || (typeof fetch === 'function' ? fetch : null);
  if (!fetchFn) throw new Error('runReadinessProbe: no fetch available');

  const steps = [];
  steps.push(await checkDeployFreshness(fetchFn, base, opts.expectedCommit, opts.deployAdapter, opts.now));
  steps.push(...await checkConfig(fetchFn, base));
  steps.push(...await checkCustomerSurfaces(fetchFn, base, opts.surfaces || DEFAULT_SURFACES));
  steps.push(...await checkSchedulerEndpoints(fetchFn, base, opts.cronPaths || DEFAULT_CRON_PATHS));
  if (opts.skipProductCheck !== true) {
    steps.push(await checkProductWorks(fetchFn, base, opts.canaryRepo || DEFAULT_CANARY_REPO, {
      sleepFn: opts.sleepFn,
      intervalMs: opts.scanPollIntervalMs,
      deadlineMs: opts.scanPollDeadlineMs,
    }));
  }

  // A not-checked step is neither a pass nor a failure (Doctrine #1) — it is
  // its own bucket, counted and printed, never folded into either side.
  const unchecked = steps.filter((s) => s.notChecked === true);
  const failures = steps.filter((s) => !s.ok && s.notChecked !== true);
  const critical = failures.filter((s) => s.severity === CRITICAL);
  return {
    ready: critical.length === 0,
    steps,
    failures,
    summary: {
      total: steps.length,
      passed: steps.length - failures.length - unchecked.length,
      failed: failures.length,
      notChecked: unchecked.length,
      critical: critical.length,
      warnings: failures.length - critical.length,
      // The headline. This probe has sat red for 100 consecutive runs over
      // missing env vars, and a permanently-red alarm is one nobody can read
      // a NEW failure out of. Splitting "the product does not work" from
      // "something is misconfigured" keeps the first legible while the
      // second is still outstanding — they need different people and
      // different urgency.
      productBroken: failures.some((s) => s.name.startsWith('product/') && s.severity === CRITICAL),
      brokenAreas: [...new Set(critical.map((s) => s.name.split('/')[0]))].sort(),
    },
  };
}

module.exports = {
  runReadinessProbe,
  DEFAULT_SURFACES,
  DEFAULT_CRON_PATHS,
  DEFAULT_CANARY_REPO,
  STALE_BUILD_WARN_DAYS,
  STALE_BUILD_CRITICAL_DAYS,
  buildAgeDays,
  DRIFT_PASS_MAX_BEHIND,
  DRIFT_PASS_MAX_MINUTES,
  DRIFT_CRITICAL_MIN_BEHIND,
  DRIFT_CRITICAL_MIN_MINUTES,
  CRITICAL,
  WARNING,
  // exposed for tests
  _checkDeployFreshness: checkDeployFreshness,
  _checkConfig: checkConfig,
  _checkCustomerSurfaces: checkCustomerSurfaces,
  _checkSchedulerEndpoints: checkSchedulerEndpoints,
  _checkProductWorks: checkProductWorks,
  _checkDeployDrift: checkDeployDrift,
};
