'use strict';
const { merjaxEnv } = require('../../src/core/git-host-config');

/**
 * forge-rest — the ONE minimal REST client the bot workflows use to talk to
 * the git host's issue / label / pull-request API (Doctrine #4: one
 * definition, imported). It replaces `gh`, which is not on Gluecron's runner
 * image and needs GraphQL that Gluecron does not serve
 * (Gluecron docs/GITHUB_API_COMPAT.md "Not covered: GraphQL").
 *
 * Host selection is by environment, so the same code runs on both hosts:
 *   GITHUB_API_URL      REST base. Gluecron steps get `<server>/api/v3`
 *                       (src/lib/workflow-token.ts workflowTokenApiEnv);
 *                       unset means GitHub, `https://api.github.com`.
 *   MERJAX_API_URL      (alias GLUECRON_API_URL) Merjax's native `/api/v2`, set on the same steps.
 *                       Label creation and workflow dispatch go here: the
 *                       job token's `/api/v3` allowlist has neither (V3_RULES
 *                       in workflow-token.ts), `/api/v2` has both. Unset means
 *                       the same base as GITHUB_API_URL (GitHub has both).
 *   GITHUB_TOKEN | GH_TOKEN
 *   GITHUB_REPOSITORY   `owner/name`
 *
 * Three states, never two (Doctrine #1): a call either worked, or threw
 * ForgeNotChecked (no token, token refused, host unreachable: we do not know
 * the answer), or threw ForgeError (the host answered and said no). Neither
 * is ever turned into a quiet success. Node built-ins only.
 */

const DEFAULT_API = 'https://api.github.com';
const PER_PAGE = 100;
const MAX_PAGES = 20;
const USER_AGENT = 'GateTest-Forge/1.0';

/** We do not know the answer: no credential, refused, or unreachable. */
class ForgeNotChecked extends Error {
  constructor(message) {
    super(message);
    this.name = 'ForgeNotChecked';
  }
}

/** The host answered and the answer was a failure. */
class ForgeError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ForgeError';
    this.status = status || null;
  }
}

const trimSlash = (s) => String(s).replace(/\/+$/, '');

/** A secret that Gluecron could not fill stays as literal `${{ secrets.X }}` text. */
const isPlaceholder = (s) => typeof s === 'string' && s.includes('${{');

function resolveConfig(env = process.env) {
  const api = trimSlash(env.GITHUB_API_URL || DEFAULT_API);
  const rawToken = env.GITHUB_TOKEN || env.GH_TOKEN || '';
  return {
    api,
    native: trimSlash(merjaxEnv('API_URL', env) || api),
    token: isPlaceholder(rawToken) ? '' : rawToken,
    repo: env.GITHUB_REPOSITORY || '',
    isDefaultHost: api === DEFAULT_API,
  };
}

function createClient({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const cfg = resolveConfig(env);

  async function request(method, path, { body, query, base = 'api', accept = [] } = {}) {
    if (!cfg.token) {
      throw new ForgeNotChecked('no token: GITHUB_TOKEN / GH_TOKEN is empty (or its secret was not filled in)');
    }
    if (!/^[^/\s]+\/[^/\s]+$/.test(cfg.repo)) {
      throw new ForgeNotChecked(`GITHUB_REPOSITORY is "${cfg.repo}", expected owner/name`);
    }
    const url = new URL(`${cfg[base]}/repos/${cfg.repo}${path}`);
    for (const [k, v] of Object.entries(query || {})) url.searchParams.set(k, String(v));
    let res;
    try {
      res = await fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'User-Agent': USER_AGENT,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw new ForgeNotChecked(`${method} ${url.origin}${url.pathname} unreachable: ${err.message}`);
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    const detail = () => String((data && data.message) || text || res.statusText || '').slice(0, 200);
    if (res.status === 401 || res.status === 403) {
      throw new ForgeNotChecked(`${method} ${url.pathname} refused (HTTP ${res.status}): ${detail()}`);
    }
    if ((res.status >= 200 && res.status < 300) || accept.includes(res.status)) {
      return { status: res.status, data };
    }
    throw new ForgeError(`${method} ${url.pathname} failed (HTTP ${res.status}): ${detail()}`, res.status);
  }

  /** Every item of a list endpoint, page by page; a full page means "ask again". */
  async function listAll(path, query = {}) {
    const items = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { data } = await request('GET', path, { query: { ...query, per_page: PER_PAGE, page } });
      if (!Array.isArray(data)) throw new ForgeError(`GET ${path}: expected a list, got ${typeof data}`);
      items.push(...data);
      if (data.length < PER_PAGE) return items;
    }
    throw new ForgeError(`GET ${path}: more than ${MAX_PAGES * PER_PAGE} items, refusing to guess`);
  }

  async function labelNames() {
    return (await listAll('/labels')).map((l) => l.name);
  }

  /** 'exists' | 'created'. Verified by reading the list again, not by the POST status. */
  async function ensureLabel(name, { color = 'B60205', description = '' } = {}) {
    if ((await labelNames()).includes(name)) return 'exists';
    await request('POST', '/labels', { base: 'native', body: { name, color, description }, accept: [409, 422] });
    if (!(await labelNames()).includes(name)) {
      throw new ForgeError(`label "${name}" is still missing after creating it`);
    }
    return 'created';
  }

  /** The one open issue carrying `marker` in its body (the label is a hint, the marker is the identity). */
  async function findManagedIssue({ label, marker }) {
    const real = (list) => list.filter((i) => !i.pull_request);
    const match = (list) => real(list).find((i) => String(i.body || '').includes(marker)) || null;
    return match(await listAll('/issues', { state: 'open', labels: label }))
      || match(await listAll('/issues', { state: 'open' }));
  }

  /** 'created' | 'updated' | 'unchanged', plus the number. Never a second issue. */
  async function upsertManagedIssue({ label, marker, title, body }) {
    const existing = await findManagedIssue({ label, marker });
    if (existing) {
      if (existing.title === title && String(existing.body || '').trim() === body.trim()) {
        return { action: 'unchanged', number: existing.number };
      }
      await request('PATCH', `/issues/${existing.number}`, { body: { title, body } });
      return { action: 'updated', number: existing.number };
    }
    const { data } = await request('POST', '/issues', { body: { title, body, labels: [label] } });
    if (!(data.labels || []).some((l) => (l && l.name) === label)) {
      throw new ForgeError(`issue #${data.number} was created but label "${label}" was not attached`);
    }
    return { action: 'created', number: data.number };
  }

  /** Comment, then close. Returns null when no managed issue is open. */
  async function closeManagedIssue({ label, marker, comment }) {
    const existing = await findManagedIssue({ label, marker });
    if (!existing) return null;
    await request('POST', `/issues/${existing.number}/comments`, { body: { body: comment } });
    await request('PATCH', `/issues/${existing.number}`, { body: { state: 'closed' } });
    return { action: 'closed', number: existing.number };
  }

  async function findOpenPull(head, base) {
    const owner = cfg.repo.split('/')[0];
    const open = await listAll('/pulls', { state: 'open', head: `${owner}:${head}`, base });
    return open.find((p) => p.head && p.head.ref === head) || null;
  }

  /** 'created' | 'updated', the number, URL, and actual server-reported draft state. One open PR per head branch. */
  async function upsertPull({ head, base, title, body, draft }) {
    const draftOf = (primary, fallback) => {
      if (primary && typeof primary.draft === 'boolean') return primary.draft;
      if (fallback && typeof fallback.draft === 'boolean') return fallback.draft;
      return null;
    };
    const existing = await findOpenPull(head, base);
    if (existing) {
      const patched = await request('PATCH', `/pulls/${existing.number}`, { body: { title, body } });
      return { action: 'updated', number: existing.number, url: existing.html_url || null, draft: draftOf(patched.data, existing) };
    }
    const payload = typeof draft === 'boolean' ? { title, head, base, body, draft } : { title, head, base, body };
    const res = await request('POST', '/pulls', { body: payload, accept: [422] });
    if (res.status === 422) {
      // A 422 is also "a pull request already exists" when two runs race.
      const raced = await findOpenPull(head, base);
      if (!raced) throw new ForgeError(`POST /pulls refused (HTTP 422): ${String((res.data && res.data.message) || '').slice(0, 200)}`, 422);
      const patched = await request('PATCH', `/pulls/${raced.number}`, { body: { title, body } });
      return { action: 'updated', number: raced.number, url: raced.html_url || null, draft: draftOf(patched.data, raced) };
    }
    const created = res.data && typeof res.data === 'object' ? res.data : {};
    return { action: 'created', number: created.number, url: created.html_url || null, draft: draftOf(created) };
  }

  /** Start a workflow on a ref (the one run kind a job token may still start). */
  async function dispatchWorkflow(file, ref) {
    await request('POST', `/actions/workflows/${encodeURIComponent(file)}/dispatches`, { base: 'native', body: { ref } });
    return { action: 'dispatched', file, ref };
  }

  return { config: cfg, request, listAll, ensureLabel, findManagedIssue, upsertManagedIssue, closeManagedIssue, findOpenPull, upsertPull, dispatchWorkflow };
}

module.exports = { DEFAULT_API, ForgeError, ForgeNotChecked, createClient, resolveConfig };
