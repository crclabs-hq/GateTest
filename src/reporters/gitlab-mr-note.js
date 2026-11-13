'use strict';
/**
 * Posts (or updates) ONE merge request note with the GateTest summary, built
 * by the same renderer the PR comment uses (scripts/post-scan-summary-comment.js
 * buildSummaryBody). Never fatal: every path returns 0 and says why it did
 * not post ("not posted: <reason>"), so the note can never fail a pipeline.
 *
 * Token: GitLab's CI_JOB_TOKEN cannot create merge request notes, so a
 * user-provided token (GATETEST_GITLAB_TOKEN: a project access token or PAT
 * with `api` scope) is required; without one the note is "not posted".
 */
const fs = require('fs');
const path = require('path');
const { PR_COMMENT_MARKER } = require('../../lib/pr-comment');
const { defaultReportPath } = require('../core/report-paths');

const ROOT = path.join(__dirname, '..', '..');
const MAX_PAGES = 5;

function notPosted(out, reason) {
  out.write(`gitlab-mr-note: not posted: ${reason}\n`);
  return 0;
}

function buildBody(report, env) {
  // Computed path on purpose: src/ does not import scripts/ statically.
  const { buildSummaryBody } = require(path.join(ROOT, 'scripts', 'post-scan-summary-comment.js'));
  const slug = String(env.CI_PROJECT_PATH || '');
  const at = slug.lastIndexOf('/');
  const base = buildSummaryBody(report, {
    env: { GITHUB_SERVER_URL: env.CI_SERVER_URL },
    owner: at > 0 ? slug.slice(0, at) : '',
    repo: at > 0 ? slug.slice(at + 1) : slug,
  });
  const link = env.CI_PIPELINE_URL ? `\n\n[GitLab pipeline](${env.CI_PIPELINE_URL})` : '';
  return `${PR_COMMENT_MARKER}\n${base}${link}`;
}

async function call(fetchImpl, method, url, token, body) {
  const res = await fetchImpl(url, {
    method,
    headers: { 'PRIVATE-TOKEN': token, 'Content-Type': 'application/json', 'User-Agent': 'GateTest-GitLab-Note/1.0' },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = JSON.parse(await res.text()); } catch { /* error-ok: a non-JSON body is treated as no data */ }
  return { status: res.status, data };
}

/**
 * @param {string[]} [_argv]
 * @param {{ env?: object, cwd?: string, fetchImpl?: Function, stdout?: {write(s:string):unknown} }} [deps]
 * @returns {Promise<number>} always 0
 */
async function main(_argv = [], deps = {}) {
  const env = deps.env || process.env;
  const out = deps.stdout || process.stdout;
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const iid = env.CI_MERGE_REQUEST_IID;
  if (!iid) return notPosted(out, 'not a merge request pipeline (CI_MERGE_REQUEST_IID is unset)');
  const token = env.GATETEST_GITLAB_TOKEN;
  if (!token) return notPosted(out, 'no GATETEST_GITLAB_TOKEN (CI_JOB_TOKEN cannot write merge request notes; give the component a project access token with api scope)');
  if (!env.CI_API_V4_URL || !env.CI_PROJECT_ID) return notPosted(out, 'CI_API_V4_URL or CI_PROJECT_ID is unset');
  if (typeof fetchImpl !== 'function') return notPosted(out, 'no fetch available');
  const reportPath = path.join(deps.cwd || process.cwd(), defaultReportPath('latestJson'));
  let report;
  try { report = JSON.parse(fs.readFileSync(reportPath, 'utf8')); } catch (err) {
    return notPosted(out, `no readable JSON report at ${reportPath} (${err.message})`);
  }
  try {
    const base = `${env.CI_API_V4_URL.replace(/\/+$/, '')}/projects/${encodeURIComponent(env.CI_PROJECT_ID)}/merge_requests/${encodeURIComponent(iid)}/notes`;
    const body = buildBody(report, env);
    let existing = null;
    for (let page = 1; page <= MAX_PAGES && !existing; page++) {
      const r = await call(fetchImpl, 'GET', `${base}?per_page=100&page=${page}`, token);
      if (r.status !== 200 || !Array.isArray(r.data)) {
        if (page === 1) return notPosted(out, `listing notes failed (HTTP ${r.status})`);
        break;
      }
      existing = r.data.find((n) => n && !n.system && typeof n.body === 'string' && n.body.includes(PR_COMMENT_MARKER)) || null;
      if (r.data.length < 100) break;
    }
    const r = existing
      ? await call(fetchImpl, 'PUT', `${base}/${existing.id}`, token, { body })
      : await call(fetchImpl, 'POST', base, token, { body });
    if (r.status >= 200 && r.status < 300) {
      out.write(`gitlab-mr-note: ${existing ? 'updated' : 'posted'} note on merge request !${iid}\n`);
      return 0;
    }
    return notPosted(out, `GitLab answered HTTP ${r.status}`);
  } catch (err) {
    return notPosted(out, err && err.message ? err.message : String(err));
  }
}

module.exports = { main, buildBody };
