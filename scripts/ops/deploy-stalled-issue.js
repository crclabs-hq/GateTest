#!/usr/bin/env node
'use strict';

/**
 * deploy-stalled-issue — upserts the one "Production deploy stalled" GitHub
 * issue (issue #706 part 2).
 *
 * Why: production sat on one commit for 16 hours while main moved ten merges
 * ahead; deploy-box.yml's poll job failed nine times and nothing told anyone.
 * `deploy-drift` (same workflow, verify job) answers "is the live commit
 * behind main"; this answers "is the box's OWN pull-deploy.sh reporting
 * failure", from the reason it wrote to its status file — a narrower signal
 * that survives even when the live commit still looks fresh.
 *
 * Shape: same as scripts/post-tracking-issues.js — idempotent upsert on one
 * issue (HTML-comment marker, never a second issue), plain REST with an
 * injectable `fetchImpl` so tests never touch the network, thin CLI at the
 * bottom. Every entry point is best-effort: a problem managing the ISSUE never
 * fails the workflow step that already knows the deploy state.
 *
 * Called from deploy-box.yml (poll-pull-deploy: missed merge, then catch-up)
 * and readiness-probe.yml (deploy/fresh CRITICAL, #700) — on GitHub Actions
 * and, since 2026-10-18, from .gluecron/workflows/estate-probe.yml (Readiness steps; it was
 * readiness-probe.yml until 2026-10-26).
 *
 * TWO HOSTS, one script. The API base is `GITHUB_API_URL` when the runner sets
 * it (Gluecron exports `<gluecron>/api/v3` into every step, lib/workflow-token.ts:570
 * workflowTokenApiEnv) and https://api.github.com when it does not. Three
 * things differ on a non-GitHub base, each for a reason read from Gluecron's
 * source (ccantynz/Gluecron.com, main):
 *   - The open-issue lookup does not filter by the `ops` label. Gluecron
 *     attaches a label at create time only if it already exists on the repo
 *     (src/routes/github-compat.ts:964-1010) and its job token cannot create
 *     one (workflow-token.ts:395-424 V3_RULES has no POST /labels), so an issue it
 *     opened could be unlabelled and a label-filtered lookup would never see
 *     it again: a new issue every 30 minutes. The marker in the body is the
 *     identity on both hosts; the label is only an optimisation on GitHub.
 *   - No assignee. The create handler reads title, body and labels only
 *     (github-compat.ts:964-1010) and the token may not call
 *     POST .../assignees (not in V3_RULES, workflow-token.ts:395-424), so the issue opens unassigned.
 *   - Collaborators are not looked up (the token may not read them).
 * A lookup the host refuses is NOT "no issue is open": it is reported as
 * not checked and nothing is opened, commented on or closed.
 */

const GITHUB_API = 'https://api.github.com';
const USER_AGENT = 'GateTest-Deploy-Stalled/1.0';
const TITLE = 'Production deploy stalled';
const LABEL = 'ops';
const MARKER = '<!-- gatetest-bot:deploy-stalled -->';

function log(...args) { console.log('[deploy-stalled-issue]', ...args); }

/** The API base for this runner: GITHUB_API_URL when set, else api.github.com. */
function resolveApiBase(env = process.env) {
  const raw = String((env && env.GITHUB_API_URL) || '').trim();
  return (raw || GITHUB_API).replace(/\/+$/, '');
}

const isGitHubDotCom = (githubApi) => githubApi === GITHUB_API;
const isOk = (res) => res && res.status >= 200 && res.status < 300;

function short(sha) {
  return String(sha || '').slice(0, 12);
}

function authHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': USER_AGENT,
  };
}

/** Render the issue title + body for a stalled deploy. Pure — no I/O. */
function renderIssue({ reason, unshipped = [], boxCommand, source, checkedAt }) {
  const when = checkedAt || new Date().toISOString();
  const unshippedList = unshipped.length
    ? unshipped.map((c) => `- \`${short(c.sha)}\` ${c.subject || '(no subject)'}`).join('\n')
    : '_none resolved — see reason below_';
  const command = boxCommand || 'journalctl -u gatetest-pull-deploy -n 100 --no-pager';

  const body = [
    MARKER,
    '',
    `Production is not deploying. Detected by **${source}** at ${when}. This issue is updated on every later failure and closes itself once a run sees the box caught up to \`main\`.`,
    '',
    `**Reason:** ${reason}`,
    '',
    '**Unshipped merges (live commit → main):**',
    unshippedList,
    '',
    '**Box command (see docs/deploy/PULL-DEPLOY.md "Seeing the last result"):**',
    '```bash',
    command,
    '```',
    '',
    '<sub>This issue is **auto-managed by GateTest** (issue #706). Do not edit the marker above.</sub>',
  ].join('\n');

  return { title: TITLE, body };
}

const ISSUE_PAGE_SIZE = 100; // Gluecron and GitHub both cap per_page at 100
const MAX_ISSUE_PAGES = 5;

/**
 * The one open "Production deploy stalled" issue, identified by marker (not
 * just title — a title match alone could pick up something a human opened
 * coincidentally with the same words).
 *
 * Three-state: `{ ok: true, issue }` (issue is null when none is open) or
 * `{ ok: false, status }` when the host refused or failed the listing. An
 * unknown is not "none open" (Doctrine #1). The `ops` label narrows the list
 * on GitHub only; the header says why it cannot be relied on elsewhere.
 */
async function lookupOpenIssue({ owner, repo, token, fetchImpl, githubApi = GITHUB_API, labelFilter = isGitHubDotCom(githubApi) }) {
  // Every page, not just the first: off GitHub the label filter is dropped, so
  // the marker issue can sit behind the newest 100 open issues. Missing it there
  // would open a duplicate, so a full last page proves nothing (NOT CHECKED).
  for (let page = 1; page <= MAX_ISSUE_PAGES; page++) {
    const query = `state=open${labelFilter ? `&labels=${encodeURIComponent(LABEL)}` : ''}&per_page=${ISSUE_PAGE_SIZE}&page=${page}`;
    const res = await fetchImpl(`${githubApi}/repos/${owner}/${repo}/issues?${query}`, {
      method: 'GET',
      headers: authHeaders(token),
    });
    if (res.status !== 200) {
      log(`list issues non-200: ${res.status}`);
      return { ok: false, status: res.status };
    }
    const issues = await res.json().catch(() => null);
    if (!Array.isArray(issues)) return { ok: false, status: res.status };
    const issue = issues.find((i) => i && !i.pull_request && typeof i.body === 'string' && i.body.includes(MARKER)) || null;
    if (issue) return { ok: true, issue };
    if (issues.length < ISSUE_PAGE_SIZE) return { ok: true, issue: null };
  }
  log(`more than ${MAX_ISSUE_PAGES * ISSUE_PAGE_SIZE} open issues; cannot prove none carries the marker`);
  return { ok: false, status: 'too-many-open-issues' };
}

/** The open issue, or null when none is open OR the listing failed. Kept for
 * callers that only want the issue; the upsert uses lookupOpenIssue so a
 * refused listing is never mistaken for an empty one. */
async function findOpenIssue(opts) {
  const found = await lookupOpenIssue(opts);
  return found.ok ? found.issue : null;
}

/**
 * "assignee: the repo owner" (issue #706) cannot mean the literal GitHub
 * account/org that owns the repo when that owner is an Organization —
 * GitHub does not allow assigning an issue to an org. When the repo owner
 * IS a user, that user is the assignee outright; when it is an org, the
 * practical equivalent is the human who actually administers this repo —
 * resolved as the collaborator with the `admin` role, first match wins.
 * Best-effort: any failure (network, permissions) resolves to null, which
 * upsertDeployStalledIssue treats as "open unassigned" rather than failing
 * the whole operation over an assignee.
 */
async function resolveRepoOwnerLogin({ owner, repo, token, fetchImpl, githubApi = GITHUB_API }) {
  try {
    const repoRes = await fetchImpl(`${githubApi}/repos/${owner}/${repo}`, { headers: authHeaders(token) });
    if (repoRes.status !== 200) return null;
    const repoData = await repoRes.json().catch((err) => {
      log(`resolveRepoOwnerLogin: repo response not JSON — ${err && err.message ? err.message : err}`);
      return null;
    });
    if (repoData && repoData.owner && repoData.owner.type === 'User' && repoData.owner.login) {
      return repoData.owner.login;
    }
  } catch (err) {
    log(`resolveRepoOwnerLogin: repo lookup failed — ${err && err.message ? err.message : err}`);
    return null;
  }

  try {
    const collabRes = await fetchImpl(
      `${githubApi}/repos/${owner}/${repo}/collaborators?affiliation=direct&per_page=100`,
      { headers: authHeaders(token) },
    );
    if (collabRes.status !== 200) return null;
    const collaborators = await collabRes.json().catch((err) => {
      log(`resolveRepoOwnerLogin: collaborators response not JSON — ${err && err.message ? err.message : err}`);
      return null;
    });
    if (!Array.isArray(collaborators)) return null;
    const admin = collaborators.find((c) => c && (c.role_name === 'admin' || (c.permissions && c.permissions.admin)));
    return admin && admin.login ? admin.login : null;
  } catch (err) {
    log(`resolveRepoOwnerLogin: collaborator lookup failed — ${err && err.message ? err.message : err}`);
    return null;
  }
}

/**
 * Idempotent upsert:
 *   stalled=true,  no open issue   -> create (assignee resolved, label `ops`)
 *   stalled=true,  open issue      -> comment (a later failure, not a new issue)
 *   stalled=false, open issue      -> comment "resolved" + close
 *   stalled=false, no open issue   -> nothing to do
 */
async function upsertDeployStalledIssue(opts) {
  const {
    stalled,
    reason = '',
    unshipped = [],
    boxCommand,
    source = 'deploy pipeline',
    owner,
    repo,
    token,
    fetchImpl,
    githubApi = GITHUB_API,
    checkedAt = new Date().toISOString(),
    runUrl = null,
  } = opts;
  if (!fetchImpl) throw new Error('upsertDeployStalledIssue: fetchImpl required');
  if (!owner || !repo || !token) throw new Error('upsertDeployStalledIssue: owner, repo and token are required');

  const lookup = await lookupOpenIssue({ owner, repo, token, fetchImpl, githubApi });
  if (!lookup.ok) {
    return { action: 'not_checked', reason: `could not list open issues on ${owner}/${repo} (${typeof lookup.status === 'number' ? `HTTP ${lookup.status}` : lookup.status}); nothing opened, commented on or closed` };
  }
  const existing = lookup.issue;

  if (!stalled) {
    if (!existing) return { action: 'none' };
    const resolvedRes = await fetchImpl(`${githubApi}/repos/${owner}/${repo}/issues/${existing.number}/comments`, {
      method: 'POST',
      headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body: `Resolved: production has caught up to \`main\` as of ${checkedAt} (**${source}**)${runUrl ? ` — [run](${runUrl})` : ''}. Closing.`,
      }),
    });
    if (!isOk(resolvedRes)) return { action: 'error', status: resolvedRes.status, number: existing.number };
    const closeRes = await fetchImpl(`${githubApi}/repos/${owner}/${repo}/issues/${existing.number}`, {
      method: 'PATCH',
      headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: 'closed', state_reason: 'completed' }),
    });
    return { action: closeRes.status === 200 ? 'closed' : 'comment-only', number: existing.number };
  }

  if (existing) {
    const commentRes = await fetchImpl(`${githubApi}/repos/${owner}/${repo}/issues/${existing.number}/comments`, {
      method: 'POST',
      headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body: [
          `Still stalled as of ${checkedAt} (**${source}**).`,
          '',
          `**Reason:** ${reason}`,
          runUrl ? `\n[run](${runUrl})` : '',
        ].join('\n'),
      }),
    });
    if (!isOk(commentRes)) return { action: 'error', status: commentRes.status, number: existing.number };
    return { action: 'commented', number: existing.number };
  }

  const { title, body } = renderIssue({ reason, unshipped, boxCommand, source, checkedAt });
  // GitHub only: Gluecron's create handler ignores `assignees` (see header).
  const assignee = isGitHubDotCom(githubApi) ? await resolveRepoOwnerLogin({ owner, repo, token, fetchImpl, githubApi }) : null;
  const payload = { title, body, labels: [LABEL] };
  if (assignee) payload.assignees = [assignee];

  const createRes = await fetchImpl(`${githubApi}/repos/${owner}/${repo}/issues`, {
    method: 'POST',
    headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (createRes.status !== 201) {
    log(`create issue non-201: ${createRes.status}`);
    return { action: 'error', status: createRes.status };
  }
  const created = await createRes.json().catch(() => ({}));
  return { action: 'opened', number: created && created.number, assignee };
}

/**
 * deploy/fresh out of a readiness-probe `--json` report, three-state:
 *   { checked: true, critical }   deploy/fresh ran; critical = it failed CRITICAL
 *   { checked: false, reason }    the report cannot say (absent or unreadable,
 *                                 no deploy/fresh step because the site was
 *                                 unreachable or unstamped, or the step itself
 *                                 reports NOT CHECKED)
 * The GitHub workflow's inline snippet reads "cannot say" as "not critical",
 * which closes an open stalled issue on a run that proved nothing. Here an
 * issue is closed only on a positive reading.
 */
function stateFromReadiness(report) {
  const steps = report && Array.isArray(report.steps) ? report.steps : null;
  if (!steps) return { checked: false, reason: 'the readiness report is missing or unreadable (the probe did not produce one)' };
  const step = steps.find((s) => s && s.name === 'deploy/fresh');
  if (!step) {
    const blocker = steps.find((s) => s && s.ok === false && /^deploy\//.test(String(s.name)));
    return { checked: false, reason: `the readiness report has no deploy/fresh step${blocker ? ` (${blocker.name}: ${blocker.detail})` : ''}` };
  }
  if (step.notChecked === true) return { checked: false, reason: `deploy/fresh reports NOT CHECKED: ${step.detail}` };
  const critical = step.ok === false && step.severity === 'critical';
  return { checked: true, critical, reason: step.detail || '', commit: step.commit || null };
}

/** Merge commits between the live commit and HEAD; [] when the live commit is
 * not in this checkout (the issue then says "none resolved"). `run` runs a
 * version-control command and returns its stdout. */
function unshippedMerges(commit, run) {
  if (!commit) return [];
  try {
    run(['cat-file', '-e', commit]);
    return run(['log', '--merges', '--oneline', `${commit}..HEAD`])
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const i = line.indexOf(' ');
        return i === -1 ? { sha: line, subject: '' } : { sha: line.slice(0, i), subject: line.slice(i + 1) };
      });
  } catch {
    return [];
  }
}

function argVal(argv, name) {
  const i = argv.indexOf(name);
  return i !== -1 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined;
}

function readJsonFile(fs, file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/**
 * The CLI, injectable so the control pairs run with no network, no process
 * spawn and no disk. Returns the lines it printed. Never throws and the caller
 * exits 0: issue-management trouble must never fail the calling job, which
 * already has its own exit code for the actual deploy verdict. "Never fails"
 * is not "never says": everything it did not do is printed as NOT CHECKED.
 */
async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const fs = deps.fs || require('node:fs');
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const lines = [];
  const say = (text) => { lines.push(text); log(text); };

  let state = argVal(argv, '--state');
  let reason = argVal(argv, '--reason') || '';
  let commit = null;
  const readinessFile = argVal(argv, '--readiness');
  if (readinessFile) {
    const read = stateFromReadiness(readJsonFile(fs, readinessFile));
    if (!read.checked) {
      say(`NOT CHECKED: ${read.reason}. The "Production deploy stalled" issue is left exactly as it is.`);
      return lines;
    }
    state = read.critical ? 'stalled' : 'resolved';
    reason = read.reason;
    commit = read.commit;
  }
  if (state !== 'stalled' && state !== 'resolved') {
    say('NOT CHECKED: --state must be "stalled" or "resolved" (or --readiness <file>); no issue touched');
    return lines;
  }

  const [owner, repo] = String(env.GITHUB_REPOSITORY || '').split('/');
  const rawToken = env.GITHUB_TOKEN || env.GH_TOKEN || '';
  // An unsubstituted `${{ secrets.X }}` is text, not a token (Gluecron leaves a
  // missing secret as its literal expression); treat it as absent.
  const token = rawToken.startsWith('${{') ? '' : rawToken;
  if (!owner || !repo || !token) {
    say('NOT CHECKED: GITHUB_REPOSITORY and GITHUB_TOKEN (or GH_TOKEN) are required — the issue was not managed. Declare the token in the step env and the issues permission in the workflow.');
    return lines;
  }

  let unshipped = [];
  const unshippedFile = argVal(argv, '--unshipped-file');
  if (unshippedFile) {
    const fromFile = readJsonFile(fs, unshippedFile);
    unshipped = Array.isArray(fromFile) ? fromFile : [];
  } else if (readinessFile && state === 'stalled') {
    const run = deps.run || ((args) => require('node:child_process').execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    unshipped = unshippedMerges(commit, run);
  }

  const runUrl =
    argVal(argv, '--run-url') ||
    (env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
      ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
      : null);

  try {
    const result = await upsertDeployStalledIssue({
      stalled: state === 'stalled',
      reason,
      unshipped,
      boxCommand: argVal(argv, '--box-command'),
      source: argVal(argv, '--source') || 'deploy pipeline',
      owner,
      repo,
      token,
      fetchImpl,
      githubApi: resolveApiBase(env),
      runUrl,
    });
    if (result.action === 'not_checked') say(`NOT CHECKED: ${result.reason}`);
    else if (result.action === 'error') say(`NOT CHECKED: the host refused the issue write (HTTP ${result.status}${result.number ? ` on #${result.number}` : ''}); the issue is not up to date`);
    else if (result.action === 'comment-only') say(`commented on #${result.number} but the host refused to close it; the issue is still open`);
    else say(`${result.action}${result.number ? ` #${result.number}` : ''}`);
  } catch (err) {
    say(`NOT CHECKED: ${err && err.message ? err.message : err}; the issue was not managed`);
  }
  return lines;
}

module.exports = {
  TITLE,
  LABEL,
  MARKER,
  resolveApiBase,
  stateFromReadiness,
  unshippedMerges,
  renderIssue,
  lookupOpenIssue,
  findOpenIssue,
  resolveRepoOwnerLogin,
  upsertDeployStalledIssue,
  main,
};

// ---------------------------------------------------------------------------
// CLI — invoked directly from a workflow step.
//
//   node scripts/ops/deploy-stalled-issue.js --state stalled \
//     --reason "<reason>" --box-command "<cmd>" --source "<name>" \
//     [--unshipped-file unshipped.json] [--run-url <url>]
//   node scripts/ops/deploy-stalled-issue.js --state resolved --source "<name>"
//   node scripts/ops/deploy-stalled-issue.js --readiness readiness.json \
//     --box-command "<cmd>" --source "<name>"
//
// --readiness reads a `readiness-probe.js --json` report and decides the state
// itself (stateFromReadiness): critical -> stalled, passing or warning-only ->
// resolved, anything it cannot read -> NOT CHECKED, issue untouched.
//
// Env: GITHUB_TOKEN (or GH_TOKEN), GITHUB_REPOSITORY (owner/repo), and
// GITHUB_API_URL when the host is not GitHub (Gluecron sets it in every step).
// ---------------------------------------------------------------------------
if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      log('non-fatal error:', err && err.message ? err.message : err);
      process.exit(0);
    });
}
