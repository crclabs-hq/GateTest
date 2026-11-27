'use strict';

/**
 * platform-feedback-inbox — high-signal cross-platform defect & false-positive
 * inbox for GateTest (one definition, imported by scripts/ops/platform-feedback-inbox.js).
 *
 * Why: sibling platforms (Merjax, Tallrig, Davenroe, Sazvo, Jarvis) file bugs,
 * misses, and false positives on ccantynz/gatetest using the `platform-feedback`
 * label. Reading only labelled `platform-feedback` issues keeps the session-start
 * intake zero-noise even when automated push scanners open general issues.
 *
 * Three states, never a quiet pass (Doctrine #1):
 *   ok             verified 0 open `platform-feedback` issues
 *   open_feedback  N open `platform-feedback` issues waiting for triage
 *   not_checked    no token, refused, unreachable, or malformed response
 */

const { DEFAULT_GIT_HOST_URL } = require('./git-host-config');
const { forgeToken } = require('./deploy-lag');

const FEEDBACK_LABEL = 'platform-feedback';
const DEFAULT_REPO = 'ccantynz/gatetest';
const PER_PAGE = 100;
const MAX_PAGES = 5;

function labelNamesOf(issue) {
  if (!issue || !Array.isArray(issue.labels)) return null;
  return issue.labels
    .map((l) => (typeof l === 'string' ? l : l && typeof l.name === 'string' ? l.name : ''))
    .filter(Boolean);
}

function normalizeIssue(raw, baseUrl, repo) {
  const number = Number(raw.number);
  return {
    number,
    title: String(raw.title || '').trim(),
    author: raw.user && typeof raw.user.login === 'string' ? raw.user.login : 'unknown',
    created_at: typeof raw.created_at === 'string' ? raw.created_at : null,
    url: typeof raw.html_url === 'string' && raw.html_url
      ? raw.html_url
      : `${baseUrl}/${repo}/issues/${number}`,
    labels: labelNamesOf(raw) || [FEEDBACK_LABEL],
  };
}

/**
 * @param {{
 *   fetchImpl?: Function,
 *   pat?: string,
 *   baseUrl?: string,
 *   repo?: string,
 *   label?: string,
 *   timeoutMs?: number,
 * }} [opts]
 */
async function readPlatformFeedbackInbox(opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const timeoutMs = opts.timeoutMs || 8000;
  const baseUrl = String(opts.baseUrl || DEFAULT_GIT_HOST_URL).replace(/\/+$/, '');
  const repo = opts.repo || DEFAULT_REPO;
  const label = opts.label || FEEDBACK_LABEL;
  const pat = opts.pat === undefined ? forgeToken() : opts.pat;

  if (!pat) {
    return {
      state: 'not_checked',
      code: 'no_forge_token',
      repo,
      label,
      count: null,
      issues: [],
      reason: 'no forge token configured (set MERJAX_PAT or the pull-deploy token file)',
    };
  }

  const headers = {
    accept: 'application/json',
    authorization: `Bearer ${pat}`,
    'user-agent': 'GateTest-Platform-Feedback-Inbox/1.0',
  };

  const rawItems = [];
  try {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const url = new URL(`${baseUrl}/api/v3/repos/${repo}/issues`);
      url.searchParams.set('state', 'open');
      url.searchParams.set('labels', label);
      url.searchParams.set('per_page', String(PER_PAGE));
      url.searchParams.set('page', String(page));

      const res = await fetchImpl(url.toString(), {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 401 || res.status === 403) {
        return {
          state: 'not_checked',
          code: 'auth_refused',
          repo,
          label,
          count: null,
          issues: [],
          reason: `forge refused inbox read (HTTP ${res.status})`,
        };
      }
      if (!res.ok) {
        return {
          state: 'not_checked',
          code: 'unreadable',
          repo,
          label,
          count: null,
          issues: [],
          reason: `forge answered HTTP ${res.status}`,
        };
      }
      const data = await res.json();
      if (!Array.isArray(data)) {
        return {
          state: 'not_checked',
          code: 'malformed',
          repo,
          label,
          count: null,
          issues: [],
          reason: `expected JSON array from issues API, got ${typeof data}`,
        };
      }
      rawItems.push(...data);
      if (data.length < PER_PAGE) break;
    }
  } catch (err) {
    return {
      state: 'not_checked',
      code: 'unreadable',
      repo,
      label,
      count: null,
      issues: [],
      reason: `forge inbox unreachable: ${err && err.message ? err.message : String(err)}`,
    };
  }

  // Filter out pull requests and defensively require the feedback label whenever labels are returned.
  const filtered = rawItems
    .filter((item) => item && !item.pull_request && Number.isInteger(Number(item.number)))
    .filter((item) => {
      const names = labelNamesOf(item);
      if (names === null) return true;
      return names.includes(label);
    })
    .map((item) => normalizeIssue(item, baseUrl, repo))
    .sort((a, b) => a.number - b.number);

  return {
    state: filtered.length > 0 ? 'open_feedback' : 'ok',
    code: null,
    repo,
    label,
    count: filtered.length,
    issues: filtered,
  };
}

/** One-line or multi-line summary and exit code: 0 ok, 1 open_feedback, 3 not_checked. */
function describeInbox(r) {
  if (r.state === 'ok') {
    return { code: 0, line: `ok: 0 open ${r.label} issues on ${r.repo}` };
  }
  if (r.state === 'open_feedback') {
    const rows = r.issues.map(
      (i) => `  #${i.number} ${i.title} (${i.url})`
    );
    return {
      code: 1,
      line: [`open_feedback: ${r.count} open ${r.label} issue(s) on ${r.repo}:`, ...rows].join('\n'),
    };
  }
  return { code: 3, line: `not_checked: ${r.reason}` };
}

module.exports = {
  FEEDBACK_LABEL,
  DEFAULT_REPO,
  readPlatformFeedbackInbox,
  describeInbox,
};
