'use strict';
/**
 * scripts/ops/forge-rest.js — the one REST client the bot workflows use
 * instead of `gh`. Control pairs (Doctrine #3), all against a stubbed fetch
 * that behaves like a small in-memory forge, so nothing touches the network:
 *   - host: the Gluecron base is used when GITHUB_API_URL is set, api.github.com
 *     when it is unset; label create and workflow dispatch use GLUECRON_API_URL
 *     when set and the same base when not
 *   - three states: no token, a placeholder token, 401/403 and an unreachable
 *     host are ForgeNotChecked (never success); a 5xx or 404 is ForgeError
 *   - idempotency: a second run updates the existing issue / PR, never a second
 *   - a PR is never merged and auto-merge is never armed
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createClient, ForgeError, ForgeNotChecked, DEFAULT_API } = require('../scripts/ops/forge-rest');

const GLUE_V3 = 'https://gluecron.test/api/v3';
const GLUE_V2 = 'https://gluecron.test/api/v2';
const REPO = 'ccantynz/gatetest';
const MARKER = '<!-- test:managed -->';

/** A small in-memory forge behind a fetch-shaped function. */
function makeForge(opts = {}) {
  const state = {
    labels: (opts.labels || []).map((name) => ({ name })),
    issues: opts.issues || [],
    pulls: opts.pulls || [],
    nextIssue: 100,
    nextPull: 200,
  };
  const calls = [];
  const json = (status, data) => ({
    status,
    statusText: String(status),
    text: async () => (data === undefined ? '' : JSON.stringify(data)),
  });
  const page = (list, q) => {
    const per = Number(q.get('per_page') || 30);
    const n = Number(q.get('page') || 1);
    return list.slice((n - 1) * per, n * per);
  };

  async function fetchImpl(url, init) {
    const u = new URL(url);
    const method = init.method;
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, url: u.toString(), origin: u.origin, path: u.pathname, query: u.search, body, auth: init.headers.Authorization });
    if (opts.status) return json(opts.status, { message: 'forced' });
    if (opts.throws) throw new Error('getaddrinfo ENOTFOUND');
    const path = u.pathname.replace(/^.*\/repos\/[^/]+\/[^/]+/, '');
    const q = u.searchParams;

    if (method === 'GET' && path === '/labels') return json(200, page(state.labels, q));
    if (method === 'POST' && path === '/labels') {
      if (!opts.dropLabelCreate) state.labels.push({ name: body.name });
      return json(opts.labelCreateStatus || 201, { name: body.name });
    }
    if (method === 'GET' && path === '/issues') {
      let list = state.issues.filter((i) => (q.get('state') || 'open') === i.state);
      if (q.get('labels')) list = list.filter((i) => i.labels.some((l) => l.name === q.get('labels')));
      return json(200, page(list, q));
    }
    if (method === 'POST' && path === '/issues') {
      const issue = { number: state.nextIssue++, title: body.title, body: body.body, state: 'open',
        labels: opts.dropIssueLabels ? [] : (body.labels || []).map((name) => ({ name })) };
      state.issues.push(issue);
      return json(201, issue);
    }
    let m = /^\/issues\/(\d+)$/.exec(path);
    if (method === 'PATCH' && m) {
      const issue = state.issues.find((i) => i.number === Number(m[1]));
      Object.assign(issue, body);
      return json(200, issue);
    }
    m = /^\/issues\/(\d+)\/comments$/.exec(path);
    if (method === 'POST' && m) return json(201, { body: body.body });
    if (method === 'GET' && path === '/pulls') {
      return json(200, page(state.pulls.filter((p) => p.state === (q.get('state') || 'open')), q));
    }
    if (method === 'POST' && path === '/pulls') {
      if (opts.pullCreate422) {
        if (opts.pullRacesInto) state.pulls.push(opts.pullRacesInto);
        return json(422, { message: 'A pull request already exists' });
      }
      const pr = {
        number: state.nextPull++, state: 'open', title: body.title, body: body.body,
        head: { ref: body.head }, html_url: 'https://gluecron.test/pr',
        ...(opts.forceDraft !== undefined ? { draft: opts.forceDraft } : (typeof body.draft === 'boolean' ? { draft: body.draft } : {})),
      };
      state.pulls.push(pr);
      return json(201, pr);
    }
    m = /^\/pulls\/(\d+)$/.exec(path);
    if (method === 'PATCH' && m) {
      const pr = state.pulls.find((p) => p.number === Number(m[1]));
      Object.assign(pr, body);
      return json(200, pr);
    }
    if (method === 'POST' && /^\/actions\/workflows\/[^/]+\/dispatches$/.test(path)) return json(204);
    return json(404, { message: `no route ${method} ${path}` });
  }
  return { fetchImpl, calls, state };
}

const glueEnv = (extra = {}) => ({
  GITHUB_API_URL: GLUE_V3, GLUECRON_API_URL: GLUE_V2, GITHUB_TOKEN: 'gcwt_x', GITHUB_REPOSITORY: REPO, ...extra,
});
const clientFor = (forge, env) => createClient({ env, fetchImpl: forge.fetchImpl });
const writes = (calls) => calls.filter((c) => c.method !== 'GET');

describe('forge-rest — which host it talks to', () => {
  it('POSITIVE: GITHUB_API_URL set -> every call goes to the Gluecron base', async () => {
    const forge = makeForge();
    await clientFor(forge, glueEnv()).listAll('/labels');
    assert.equal(forge.calls[0].url.startsWith(`${GLUE_V3}/repos/${REPO}/labels`), true);
    assert.equal(forge.calls[0].auth, 'Bearer gcwt_x');
  });

  it('CONTROL: GITHUB_API_URL unset -> api.github.com, and GH_TOKEN is accepted', async () => {
    const forge = makeForge();
    await clientFor(forge, { GH_TOKEN: 'ghp_x', GITHUB_REPOSITORY: REPO }).listAll('/labels');
    assert.equal(forge.calls[0].origin, new URL(DEFAULT_API).origin);
    assert.equal(forge.calls[0].auth, 'Bearer ghp_x');
  });

  it('label create and dispatch use GLUECRON_API_URL when set, the same base when not', async () => {
    const glue = makeForge();
    const gc = clientFor(glue, glueEnv());
    await gc.ensureLabel('craig-only');
    await gc.dispatchWorkflow('ci.yml', 'flywheel/trainer-report');
    const w = writes(glue.calls);
    assert.equal(w[0].url.startsWith(`${GLUE_V2}/repos/${REPO}/labels`), true);
    assert.equal(w[1].url, `${GLUE_V2}/repos/${REPO}/actions/workflows/ci.yml/dispatches`);
    assert.deepEqual(w[1].body, { ref: 'flywheel/trainer-report' });

    const gh = makeForge();
    const hc = clientFor(gh, { GITHUB_TOKEN: 't', GITHUB_REPOSITORY: REPO });
    await hc.ensureLabel('craig-only');
    await hc.dispatchWorkflow('ci.yml', 'x');
    assert.ok(writes(gh.calls).every((c) => c.origin === 'https://api.github.com'));
  });
});

describe('forge-rest — three states, never green by default', () => {
  const NOT_CHECKED = [
    ['no token', { GITHUB_API_URL: GLUE_V3, GITHUB_REPOSITORY: REPO }, {}],
    ['an unfilled secret placeholder', glueEnv({ GITHUB_TOKEN: '${{ secrets.GITHUB_TOKEN }}' }), {}],
    ['no repository', glueEnv({ GITHUB_REPOSITORY: '' }), {}],
    ['HTTP 401', glueEnv(), { status: 401 }],
    ['HTTP 403', glueEnv(), { status: 403 }],
    ['an unreachable host', glueEnv(), { throws: true }],
  ];
  for (const [label, env, forgeOpts] of NOT_CHECKED) {
    it(`${label} -> ForgeNotChecked, not success`, async () => {
      const forge = makeForge(forgeOpts);
      await assert.rejects(clientFor(forge, env).listAll('/labels'), ForgeNotChecked);
      if (label === 'no token' || label.startsWith('an unfilled') || label === 'no repository') {
        assert.equal(forge.calls.length, 0, 'must not even try without credentials');
      }
    });
  }

  it('CONTROL: HTTP 500 and 404 are ForgeError (the host answered), not NotChecked', async () => {
    for (const status of [500, 404]) {
      const err = await clientFor(makeForge({ status }), glueEnv()).listAll('/labels').catch((e) => e);
      assert.ok(err instanceof ForgeError && !(err instanceof ForgeNotChecked), `status ${status}`);
      assert.equal(err.status, status);
    }
  });

  it('a refused write names the status and does not return a result', async () => {
    const forge = makeForge({ status: 403 });
    const err = await clientFor(forge, glueEnv()).upsertManagedIssue({ label: 'l', marker: MARKER, title: 't', body: 'b' }).catch((e) => e);
    assert.ok(err instanceof ForgeNotChecked);
    assert.match(err.message, /refused \(HTTP 403\)/);
  });
});

describe('forge-rest — labels', () => {
  it('existing label -> no POST', async () => {
    const forge = makeForge({ labels: ['craig-only'] });
    assert.equal(await clientFor(forge, glueEnv()).ensureLabel('craig-only'), 'exists');
    assert.equal(writes(forge.calls).length, 0);
  });

  it('missing label -> created once, and a second call is a no-op', async () => {
    const forge = makeForge();
    const c = clientFor(forge, glueEnv());
    assert.equal(await c.ensureLabel('craig-only'), 'created');
    assert.equal(await c.ensureLabel('craig-only'), 'exists');
    assert.equal(writes(forge.calls).length, 1);
  });

  it('a create the host acknowledged but did not keep is ForgeError, not success', async () => {
    const forge = makeForge({ dropLabelCreate: true });
    await assert.rejects(clientFor(forge, glueEnv()).ensureLabel('craig-only'), ForgeError);
  });
});

describe('forge-rest — idempotent issue upsert', () => {
  const args = { label: 'craig-only', marker: MARKER, title: 'Blocking — 2 items', body: `${MARKER}\n\nbody` };

  it('first run creates one labelled issue; second identical run changes nothing', async () => {
    const forge = makeForge({ labels: ['craig-only'] });
    const c = clientFor(forge, glueEnv());
    const first = await c.upsertManagedIssue(args);
    assert.equal(first.action, 'created');
    const before = writes(forge.calls).length;
    const second = await c.upsertManagedIssue(args);
    assert.deepEqual(second, { action: 'unchanged', number: first.number });
    assert.equal(writes(forge.calls).length, before, 'no second write');
    assert.equal(forge.state.issues.length, 1);
  });

  it('a changed title/body updates the same issue, never a second', async () => {
    const forge = makeForge({ labels: ['craig-only'] });
    const c = clientFor(forge, glueEnv());
    const first = await c.upsertManagedIssue(args);
    const next = await c.upsertManagedIssue({ ...args, title: 'Blocking — 1 item' });
    assert.deepEqual(next, { action: 'updated', number: first.number });
    assert.equal(forge.state.issues.length, 1);
    assert.equal(forge.state.issues[0].title, 'Blocking — 1 item');
  });

  it('a host that trims the body does not make every run an update', async () => {
    const forge = makeForge({ labels: ['craig-only'], issues: [{ number: 7, title: args.title, body: args.body.trim(), state: 'open', labels: [{ name: 'craig-only' }] }] });
    const r = await clientFor(forge, glueEnv()).upsertManagedIssue({ ...args, body: `${args.body}\n\n` });
    assert.equal(r.action, 'unchanged');
  });

  it('finds the managed issue by marker even when its label did not attach (no duplicate)', async () => {
    const forge = makeForge({ labels: ['craig-only'], issues: [{ number: 7, title: 'old', body: `${MARKER}\nx`, state: 'open', labels: [] }] });
    const r = await clientFor(forge, glueEnv()).upsertManagedIssue(args);
    assert.deepEqual(r, { action: 'updated', number: 7 });
    assert.equal(forge.state.issues.length, 1);
  });

  it('CONTROL: an unrelated craig-only issue without the marker is left alone', async () => {
    const other = { number: 3, title: 'human issue', body: 'no marker', state: 'open', labels: [{ name: 'craig-only' }] };
    const forge = makeForge({ labels: ['craig-only'], issues: [other] });
    const r = await clientFor(forge, glueEnv()).upsertManagedIssue(args);
    assert.equal(r.action, 'created');
    assert.equal(forge.state.issues.find((i) => i.number === 3).title, 'human issue');
  });

  it('a pull request that carries the marker is not mistaken for the issue', async () => {
    const forge = makeForge({ labels: ['craig-only'], issues: [{ number: 5, title: 'pr', body: MARKER, state: 'open', labels: [], pull_request: {} }] });
    const r = await clientFor(forge, glueEnv()).upsertManagedIssue(args);
    assert.equal(r.action, 'created');
  });

  it('an issue created without its label is ForgeError (it would be lost to the list filter)', async () => {
    const forge = makeForge({ labels: ['craig-only'], dropIssueLabels: true });
    await assert.rejects(clientFor(forge, glueEnv()).upsertManagedIssue(args), /label "craig-only" was not attached/);
  });

  it('close: comments then closes the managed issue; nothing open -> null', async () => {
    const forge = makeForge({ issues: [{ number: 9, title: 't', body: MARKER, state: 'open', labels: [{ name: 'craig-only' }] }] });
    const c = clientFor(forge, glueEnv());
    const closed = await c.closeManagedIssue({ label: 'craig-only', marker: MARKER, comment: 'done' });
    assert.deepEqual(closed, { action: 'closed', number: 9 });
    assert.deepEqual(writes(forge.calls).map((w) => `${w.method} ${w.path.replace(/^.*\/repos\/[^/]+\/[^/]+/, '')}`), ['POST /issues/9/comments', 'PATCH /issues/9']);
    assert.equal(forge.state.issues[0].state, 'closed');
    assert.equal(await c.closeManagedIssue({ label: 'craig-only', marker: MARKER, comment: 'again' }), null);
  });
});

describe('forge-rest — idempotent pull request upsert, never merged', () => {
  const args = { head: 'flywheel/trainer-report', base: 'main', title: 'Report', body: 'b' };

  it('first run opens one PR; second run updates that PR', async () => {
    const forge = makeForge();
    const c = clientFor(forge, glueEnv());
    const first = await c.upsertPull(args);
    assert.equal(first.action, 'created');
    const second = await c.upsertPull({ ...args, title: 'Report 2' });
    assert.deepEqual([second.action, second.number], ['updated', first.number]);
    assert.equal(forge.state.pulls.length, 1);
    assert.equal(forge.state.pulls[0].title, 'Report 2');
  });

  it('CONTROL: a PR on another branch is not taken for ours', async () => {
    const forge = makeForge({ pulls: [{ number: 1, state: 'open', head: { ref: 'other' }, title: 'x', body: '' }] });
    const r = await clientFor(forge, glueEnv()).upsertPull(args);
    assert.equal(r.action, 'created');
    assert.equal(forge.state.pulls.length, 2);
  });

  it('a 422 from a race with an existing PR becomes an update; a bare 422 is ForgeError', async () => {
    const raced = { number: 50, state: 'open', head: { ref: args.head }, title: 'x', body: '' };
    const f1 = makeForge({ pullCreate422: true, pullRacesInto: raced });
    const r = await clientFor(f1, glueEnv()).upsertPull(args);
    assert.deepEqual([r.action, r.number], ['updated', 50]);
    const f2 = makeForge({ pullCreate422: true });
    await assert.rejects(clientFor(f2, glueEnv()).upsertPull(args), ForgeError);
  });

  it('never merges and never arms auto-merge', async () => {
    const forge = makeForge();
    const c = clientFor(forge, glueEnv());
    await c.upsertPull(args);
    await c.upsertPull(args);
    await c.dispatchWorkflow('ci.yml', args.head);
    assert.equal(forge.calls.some((x) => /merge/i.test(x.path)), false);
    assert.equal(forge.calls.some((x) => x.method === 'PUT'), false);
  });

  it('draft control pair: sends draft: true on POST and returns the forge-reported draft state honestly', async () => {
    const honoured = makeForge();
    const c1 = clientFor(honoured, glueEnv());
    const created = await c1.upsertPull({ ...args, draft: true });
    const post1 = honoured.calls.find((x) => x.method === 'POST' && x.path.endsWith('/pulls'));
    assert.equal(post1.body.draft, true);
    assert.equal(created.draft, true);
    const updated = await c1.upsertPull({ ...args, title: 'Report 2', draft: true });
    assert.equal(updated.draft, true);

    const ignored = makeForge({ forceDraft: false });
    const resFalse = await clientFor(ignored, glueEnv()).upsertPull({ ...args, draft: true });
    const post2 = ignored.calls.find((x) => x.method === 'POST' && x.path.endsWith('/pulls'));
    assert.equal(post2.body.draft, true);
    assert.equal(resFalse.draft, false, 'must report server draft: false honestly instead of hardcoding true');

    const omitted = makeForge();
    const resNull = await clientFor(omitted, glueEnv()).upsertPull(args);
    assert.equal(resNull.draft, null);
  });
});

describe('forge-rest — pagination', () => {
  it('reads every page of a list (150 labels over two pages)', async () => {
    const names = Array.from({ length: 150 }, (_, i) => `l${i}`);
    const forge = makeForge({ labels: names });
    const all = await clientFor(forge, glueEnv()).listAll('/labels');
    assert.equal(all.length, 150);
    assert.equal(forge.calls.length, 2);
  });
});
