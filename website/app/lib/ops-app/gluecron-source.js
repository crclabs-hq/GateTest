'use strict';

/**
 * GateTest Ops app — everything the app reads from, or does to, the code host.
 *
 * `api(method, path, body)` is the site's existing Gluecron client
 * (lib/gluecron-client.ts `gluecronApi`, authenticated with the server's own
 * GLUECRON_API_TOKEN) handed in by the route — this module owns the repo's
 * paths and the shapes of the answers, never the HTTP or the token. Every
 * function throws on a failed read (the assembler turns that into
 * `notChecked`); none returns a guess.
 *
 * Paths and shapes were read from the live /api/v2 surface on 2026-10-22:
 *   GET  pulls?state=…        -> [PR]            (PR has no head sha)
 *   GET  pulls/:n             -> PR + comments[] (body, createdAt, author.username)
 *   GET  pulls/:n/checks      -> { head_sha, ci:{state,passed,details}, check_runs[] }
 *   GET  commits/:sha         -> { sha, message, parentShas[] }
 *   GET  commits?sha=main&limit=&offset= -> [commit] (at most 100 a page, measured
 *        2026-10-26: limit=200 still answers 100; `offset` pages, `page` is ignored)
 *   GET  actions/runs         -> { workflow_runs:[{ name, event, status, conclusion, head_sha }] }
 *   GET  contents/:path?ref=  -> { content, encoding }
 *   POST pulls/:n/merge       -> { merged, reason?, sha? }   body { sha: <verified head> }
 *   PUT  contents/:path       -> file written on a branch
 */

const { OPS_REPO } = require('./config');

const base = (repo) => `/api/v2/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`;
const encodePath = (p) => p.split('/').map(encodeURIComponent).join('/');
/** The host's largest commits page; a longer history is read in pages of this size. */
const COMMITS_PAGE = 100;

function createGluecronSource({ api, repo = OPS_REPO }) {
  const root = base(repo);

  async function get(path) {
    const res = await api('GET', `${root}${path}`);
    if (!res || res.status < 200 || res.status >= 300) {
      throw new Error(`gluecron GET ${path.split('?')[0]} answered HTTP ${res ? res.status : 'none'}`);
    }
    return res.data;
  }
  const asList = (data) => (Array.isArray(data) ? data : (data && (data.prs || data.pulls || data.items)) || []);

  return {
    repo,
    async listPrs(state, limit = 100) {
      return asList(await get(`/pulls?state=${state}&limit=${limit}`));
    },
    async getPr(number) {
      return get(`/pulls/${Number(number)}`);
    },
    async getChecks(number) {
      return get(`/pulls/${Number(number)}/checks`);
    },
    async getCommit(sha) {
      return get(`/commits/${encodeURIComponent(sha)}?include_files=false`);
    },
    /** Newest-first commits on main: [{ sha, date, message }]. */
    async mainCommits(limit = 100) {
      const list = [];
      while (list.length < limit) {
        const size = Math.min(COMMITS_PAGE, limit - list.length);
        const page = asList(await get(`/commits?sha=main&limit=${size}&offset=${list.length}`));
        list.push(...page);
        if (page.length < size) break;
      }
      if (!list[0] || !list[0].sha) throw new Error('gluecron main has no commits listed');
      return list.map((c) => ({ sha: c.sha, date: c.date || null, message: String(c.message || '').split('\n')[0] }));
    },
    async workflowRuns(branch = 'main', limit = 40) {
      const data = await get(`/actions/runs?branch=${encodeURIComponent(branch)}&limit=${limit}`);
      return (data && (data.workflow_runs || data.runs)) || [];
    },
    async readFile(path, ref = 'main') {
      const data = await get(`/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`);
      if (!data || typeof data.content !== 'string') throw new Error(`gluecron file ${path} came back without content`);
      const text = data.encoding === 'base64' ? Buffer.from(data.content, 'base64').toString('utf8') : data.content;
      return { text, sha: data.sha || null };
    },
    async writeFile({ path, text, message, branch, sha }) {
      const body = { message, content: Buffer.from(text, 'utf8').toString('base64'), branch };
      if (sha) body.sha = sha;
      return api('PUT', `${root}/contents/${encodePath(path)}`, body);
    },
    /** `sha` is the head the caller verified; the host merges that head or refuses. */
    async merge(number, sha) {
      return api('POST', `${root}/pulls/${Number(number)}/merge`, { sha });
    },
  };
}

module.exports = { createGluecronSource };
