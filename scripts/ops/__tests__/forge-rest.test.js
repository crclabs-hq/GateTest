import { describe, expect, test } from 'bun:test';
import forgeRest from '../forge-rest.js';

const {
  DEFAULT_API,
  ForgeError,
  ForgeNotChecked,
  createClient,
  resolveConfig,
} = forgeRest;

const BASE_ENV = {
  GITHUB_API_URL: 'https://git.example.test/api/v3',
  MERJAX_API_URL: 'https://git.example.test/api/v2',
  GITHUB_TOKEN: 'tok_test_123',
  GITHUB_REPOSITORY: 'acme/widget',
};

function makeResponse(body, status = 200, statusText = '') {
  const text =
    body === null || body === undefined
      ? ''
      : typeof body === 'string'
        ? body
        : JSON.stringify(body);
  return {
    status,
    statusText,
    async text() {
      return text;
    },
  };
}

async function expectReject(promise, ErrorClass) {
  let caught = null;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ErrorClass);
  return caught;
}

describe('error classes and constants', () => {
  test('exports DEFAULT_API and typed error classes', () => {
    expect(DEFAULT_API).toBe('https://api.github.com');

    const notChecked = new ForgeNotChecked('no credentials');
    expect(notChecked).toBeInstanceOf(Error);
    expect(notChecked.name).toBe('ForgeNotChecked');
    expect(notChecked.message).toBe('no credentials');

    const errWithStatus = new ForgeError('bad request', 422);
    expect(errWithStatus).toBeInstanceOf(Error);
    expect(errWithStatus.name).toBe('ForgeError');
    expect(errWithStatus.status).toBe(422);

    const errNoStatus = new ForgeError('unexpected payload');
    expect(errNoStatus.status).toBeNull();
  });
});

describe('resolveConfig', () => {
  test('uses GitHub defaults when env is empty', () => {
    const cfg = resolveConfig({});
    expect(cfg).toEqual({
      api: DEFAULT_API,
      native: DEFAULT_API,
      token: '',
      repo: '',
      isDefaultHost: true,
    });
  });

  test('trims trailing slashes and separates api vs native bases', () => {
    const cfg = resolveConfig({
      GITHUB_API_URL: 'https://forge.internal/api/v3///',
      MERJAX_API_URL: 'https://forge.internal/api/v2/',
      GITHUB_TOKEN: 'secret-token',
      GITHUB_REPOSITORY: 'org/repo',
    });
    expect(cfg).toEqual({
      api: 'https://forge.internal/api/v3',
      native: 'https://forge.internal/api/v2',
      token: 'secret-token',
      repo: 'org/repo',
      isDefaultHost: false,
    });
  });

  test('falls back native to api and GH_TOKEN when GITHUB_TOKEN is unset', () => {
    const cfg = resolveConfig({
      GITHUB_API_URL: 'https://forge.internal/api/v3/',
      GH_TOKEN: 'gh-fallback',
      GITHUB_REPOSITORY: 'org/repo',
    });
    expect(cfg.native).toBe('https://forge.internal/api/v3');
    expect(cfg.token).toBe('gh-fallback');
    expect(cfg.isDefaultHost).toBe(false);
  });

  test('prefers GITHUB_TOKEN over GH_TOKEN and rejects unfilled secret placeholders', () => {
    const preferred = resolveConfig({
      GITHUB_TOKEN: 'primary',
      GH_TOKEN: 'secondary',
    });
    expect(preferred.token).toBe('primary');

    const placeholder = resolveConfig({
      GITHUB_TOKEN: '${{ secrets.GITHUB_TOKEN }}',
      GH_TOKEN: 'fallback-unused-when-primary-set',
    });
    expect(placeholder.token).toBe('');
  });
});

describe('createClient().request', () => {
  test('throws ForgeNotChecked without calling fetch when token is missing or placeholder', async () => {
    let called = 0;
    const fetchImpl = async () => {
      called += 1;
      return makeResponse({});
    };

    const noToken = createClient({
      env: { GITHUB_REPOSITORY: 'acme/widget' },
      fetchImpl,
    });
    await expectReject(noToken.request('GET', '/labels'), ForgeNotChecked);

    const placeholderToken = createClient({
      env: {
        GITHUB_REPOSITORY: 'acme/widget',
        GITHUB_TOKEN: '${{ secrets.GITHUB_TOKEN }}',
      },
      fetchImpl,
    });
    await expectReject(placeholderToken.request('GET', '/labels'), ForgeNotChecked);
    expect(called).toBe(0);
  });

  test('throws ForgeNotChecked when GITHUB_REPOSITORY is malformed', async () => {
    let called = 0;
    const fetchImpl = async () => {
      called += 1;
      return makeResponse({});
    };

    for (const badRepo of ['', 'only-owner', 'a/b/c', 'acme /widget']) {
      const client = createClient({
        env: { GITHUB_TOKEN: 'tok', GITHUB_REPOSITORY: badRepo },
        fetchImpl,
      });
      await expectReject(client.request('GET', '/labels'), ForgeNotChecked);
    }
    expect(called).toBe(0);
  });

  test('sends expected URL, query params, headers, and JSON body', async () => {
    const calls = [];
    const client = createClient({
      env: BASE_ENV,
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return makeResponse({ ok: true }, 201);
      },
    });

    const res = await client.request('POST', '/issues', {
      query: { state: 'open', page: 2 },
      body: { title: 'Hello' },
    });

    expect(res).toEqual({ status: 201, data: { ok: true } });
    expect(calls).toHaveLength(1);
    expect(calls[0].url.toString()).toBe(
      'https://git.example.test/api/v3/repos/acme/widget/issues?state=open&page=2',
    );
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.headers).toEqual({
      Authorization: 'Bearer tok_test_123',
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'GateTest-Forge/1.0',
    });
    expect(calls[0].init.body).toBe(JSON.stringify({ title: 'Hello' }));
  });

  test('uses native base when requested and handles empty and plain-text responses', async () => {
    const urls = [];
    let callIndex = 0;
    const responses = [
      makeResponse(null, 204),
      makeResponse('plain-text-ok', 200),
    ];
    const client = createClient({
      env: BASE_ENV,
      fetchImpl: async (url) => {
        urls.push(url.toString());
        return responses[callIndex++];
      },
    });

    const empty = await client.request('POST', '/actions/workflows/nightly.yml/dispatches', {
      base: 'native',
      body: { ref: 'main' },
    });
    expect(empty).toEqual({ status: 204, data: null });
    expect(urls[0]).toBe(
      'https://git.example.test/api/v2/repos/acme/widget/actions/workflows/nightly.yml/dispatches',
    );

    const plain = await client.request('GET', '/status');
    expect(plain).toEqual({ status: 200, data: 'plain-text-ok' });
  });

  test('maps network failures and 401/403 responses to ForgeNotChecked', async () => {
    const unreachable = createClient({
      env: BASE_ENV,
      fetchImpl: async () => {
        throw new TypeError('connection refused');
      },
    });
    const netErr = await expectReject(
      unreachable.request('GET', '/pulls'),
      ForgeNotChecked,
    );
    expect(netErr.message).toContain('unreachable: connection refused');

    for (const status of [401, 403]) {
      const refused = createClient({
        env: BASE_ENV,
        fetchImpl: async () => makeResponse({ message: 'bad token' }, status),
      });
      const err = await expectReject(
        refused.request('GET', '/pulls', { accept: [status] }),
        ForgeNotChecked,
      );
      expect(err.message).toContain(`HTTP ${status}`);
      expect(err.message).toContain('bad token');
    }
  });

  test('honors accept statuses and throws ForgeError with status for other failures', async () => {
    const accepted = createClient({
      env: BASE_ENV,
      fetchImpl: async () => makeResponse({ message: 'already exists' }, 422),
    });
    const res = await accepted.request('POST', '/pulls', { accept: [422] });
    expect(res).toEqual({ status: 422, data: { message: 'already exists' } });

    const longMessage = 'x'.repeat(250);
    const failed = createClient({
      env: BASE_ENV,
      fetchImpl: async () => makeResponse({ message: longMessage }, 500, 'Internal Server Error'),
    });
    const err = await expectReject(failed.request('GET', '/pulls'), ForgeError);
    expect(err.status).toBe(500);
    expect(err.message).toContain('HTTP 500');
    expect(err.message.endsWith('x'.repeat(200))).toBe(true);
  });
});

describe('listAll', () => {
  test('paginates until a short page is returned', async () => {
    const pagesRequested = [];
    const page1 = Array.from({ length: 100 }, (_, i) => ({ id: i + 1 }));
    const page2 = [{ id: 101 }, { id: 102 }];

    const client = createClient({
      env: BASE_ENV,
      fetchImpl: async (url) => {
        const page = Number(url.searchParams.get('page'));
        pagesRequested.push({
          page,
          perPage: Number(url.searchParams.get('per_page')),
          state: url.searchParams.get('state'),
        });
        return makeResponse(page === 1 ? page1 : page2);
      },
    });

    const items = await client.listAll('/issues', { state: 'open' });
    expect(items).toHaveLength(102);
    expect(items[0]).toEqual({ id: 1 });
    expect(items[101]).toEqual({ id: 102 });
    expect(pagesRequested).toEqual([
      { page: 1, perPage: 100, state: 'open' },
      { page: 2, perPage: 100, state: 'open' },
    ]);
  });

  test('throws ForgeError when endpoint returns non-array payload', async () => {
    const client = createClient({
      env: BASE_ENV,
      fetchImpl: async () => makeResponse({ items: [] }),
    });
    const err = await expectReject(client.listAll('/labels'), ForgeError);
    expect(err.message).toContain('expected a list');
  });

  test('refuses to paginate beyond 20 full pages', async () => {
    let calls = 0;
    const fullPage = Array.from({ length: 100 }, (_, i) => ({ id: i }));
    const client = createClient({
      env: BASE_ENV,
      fetchImpl: async () => {
        calls += 1;
        return makeResponse(fullPage);
      },
    });

    const err = await expectReject(client.listAll('/issues'), ForgeError);
    expect(calls).toBe(20);
    expect(err.message).toContain('more than 2000 items');
  });
});

describe('ensureLabel', () => {
  test('returns exists without posting when label is already present', async () => {
    const calls = [];
    const client = createClient({
      env: BASE_ENV,
      fetchImpl: async (url, init) => {
        calls.push({ method: init.method, url: url.toString() });
        return makeResponse([{ name: 'standing-update' }]);
      },
    });

    const result = await client.ensureLabel('standing-update');
    expect(result).toBe('exists');
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('GET');
  });

  test('creates label via native base and verifies readback including 409 race', async () => {
    const calls = [];
    let readCount = 0;
    const client = createClient({
      env: BASE_ENV,
      fetchImpl: async (url, init) => {
        calls.push({
          method: init.method,
          url: url.toString(),
          body: init.body ? JSON.parse(init.body) : undefined,
        });
        if (init.method === 'GET') {
          readCount += 1;
          return makeResponse(readCount === 1 ? [] : [{ name: 'precision' }]);
        }
        return makeResponse({ message: 'already exists' }, 409);
      },
    });

    const result = await client.ensureLabel('precision', {
      color: '0E8A16',
      description: 'Nightly precision updates',
    });
    expect(result).toBe('created');
    expect(calls).toHaveLength(3);
    expect(calls[1]).toEqual({
      method: 'POST',
      url: 'https://git.example.test/api/v2/repos/acme/widget/labels',
      body: {
        name: 'precision',
        color: '0E8A16',
        description: 'Nightly precision updates',
      },
    });
  });

  test('throws ForgeError if label is still missing after creation attempt', async () => {
    const client = createClient({
      env: BASE_ENV,
      fetchImpl: async (_url, init) => {
        if (init.method === 'POST') return makeResponse({ name: 'ghost' }, 201);
        return makeResponse([]);
      },
    });

    const err = await expectReject(client.ensureLabel('ghost'), ForgeError);
    expect(err.message).toContain('still missing');
  });
});

describe('managed issue lifecycle', () => {
  test('findManagedIssue ignores PRs and falls back to unfiltered open issues', async () => {
    const queries = [];
    const client = createClient({
      env: BASE_ENV,
      fetchImpl: async (url) => {
        const labels = url.searchParams.get('labels');
        queries.push(labels);
        if (labels) {
          return makeResponse([
            { number: 10, body: '<!-- marker -->', pull_request: { url: '...' } },
          ]);
        }
        return makeResponse([
          { number: 11, body: 'unrelated' },
          { number: 12, body: 'status\n<!-- marker -->' },
        ]);
      },
    });

    const found = await client.findManagedIssue({
      label: 'ops-alert',
      marker: '<!-- marker -->',
    });
    expect(found).toEqual({ number: 12, body: 'status\n<!-- marker -->' });
    expect(queries).toEqual(['ops-alert', null]);
  });

  test('upsertManagedIssue creates, skips unchanged, and updates existing issues', async () => {
    const requests = [];
    let existingIssue = null;

    const client = createClient({
      env: BASE_ENV,
      fetchImpl: async (url, init) => {
        const body = init.body ? JSON.parse(init.body) : undefined;
        requests.push({ method: init.method, path: url.pathname, body });
        if (init.method === 'GET') {
          return makeResponse(existingIssue ? [existingIssue] : []);
        }
        if (init.method === 'POST') {
          existingIssue = {
            number: 55,
            title: body.title,
            body: body.body,
            labels: body.labels.map((name) => ({ name })),
          };
          return makeResponse(existingIssue, 201);
        }
        if (init.method === 'PATCH') {
          existingIssue = { ...existingIssue, title: body.title, body: body.body };
          return makeResponse(existingIssue, 200);
        }
        return makeResponse({}, 404);
      },
    });

    const created = await client.upsertManagedIssue({
      label: 'ops',
      marker: '<!-- m -->',
      title: 'Status',
      body: 'Body <!-- m -->',
    });
    expect(created).toEqual({ action: 'created', number: 55 });

    const unchanged = await client.upsertManagedIssue({
      label: 'ops',
      marker: '<!-- m -->',
      title: 'Status',
      body: '  Body <!-- m -->  ',
    });
    expect(unchanged).toEqual({ action: 'unchanged', number: 55 });
    expect(requests.some((r) => r.method === 'PATCH')).toBe(false);

    const updated = await client.upsertManagedIssue({
      label: 'ops',
      marker: '<!-- m -->',
      title: 'Status v2',
      body: 'Updated <!-- m -->',
    });
    expect(updated).toEqual({ action: 'updated', number: 55 });
    expect(requests.at(-1)).toEqual({
      method: 'PATCH',
      path: '/api/v3/repos/acme/widget/issues/55',
      body: { title: 'Status v2', body: 'Updated <!-- m -->' },
    });
  });

  test('upsertManagedIssue throws ForgeError when created issue lacks the requested label', async () => {
    const client = createClient({
      env: BASE_ENV,
      fetchImpl: async (_url, init) => {
        if (init.method === 'GET') return makeResponse([]);
        return makeResponse({ number: 99, labels: [] }, 201);
      },
    });

    const err = await expectReject(
      client.upsertManagedIssue({
        label: 'ops',
        marker: '<!-- m -->',
        title: 'Status',
        body: 'Body <!-- m -->',
      }),
      ForgeError,
    );
    expect(err.message).toContain('label "ops" was not attached');
  });

  test('closeManagedIssue returns null when absent and comments before closing when present', async () => {
    const absent = createClient({
      env: BASE_ENV,
      fetchImpl: async () => makeResponse([]),
    });
    expect(
      await absent.closeManagedIssue({ label: 'ops', marker: '<!-- m -->', comment: 'done' }),
    ).toBeNull();

    const actions = [];
    const present = createClient({
      env: BASE_ENV,
      fetchImpl: async (url, init) => {
        const body = init.body ? JSON.parse(init.body) : undefined;
        actions.push({ method: init.method, path: url.pathname, body });
        if (init.method === 'GET') {
          return makeResponse([{ number: 7, body: 'hello <!-- m -->' }]);
        }
        return makeResponse({ ok: true }, 200);
      },
    });

    const closed = await present.closeManagedIssue({
      label: 'ops',
      marker: '<!-- m -->',
      comment: 'resolved automatically',
    });
    expect(closed).toEqual({ action: 'closed', number: 7 });
    expect(actions.slice(1)).toEqual([
      {
        method: 'POST',
        path: '/api/v3/repos/acme/widget/issues/7/comments',
        body: { body: 'resolved automatically' },
      },
      {
        method: 'PATCH',
        path: '/api/v3/repos/acme/widget/issues/7',
        body: { state: 'closed' },
      },
    ]);
  });
});

describe('findOpenPull and upsertPull', () => {
  test('findOpenPull filters by owner:head, base, and exact head.ref', async () => {
    const seenQueries = [];
    const client = createClient({
      env: BASE_ENV,
      fetchImpl: async (url) => {
        seenQueries.push({
          state: url.searchParams.get('state'),
          head: url.searchParams.get('head'),
          base: url.searchParams.get('base'),
        });
        return makeResponse([
          { number: 1, head: { ref: 'nightly/other' }, html_url: 'https://git.example.test/pr/1' },
          { number: 2, head: { ref: 'nightly/standing' }, html_url: 'https://git.example.test/pr/2', draft: true },
        ]);
      },
    });

    const pr = await client.findOpenPull('nightly/standing', 'main');
    expect(pr?.number).toBe(2);
    expect(seenQueries).toEqual([
      { state: 'open', head: 'acme:nightly/standing', base: 'main' },
    ]);
  });

  test('upsertPull creates a draft PR and reports server-returned draft state', async () => {
    const postedBodies = [];
    const client = createClient({
      env: BASE_ENV,
      fetchImpl: async (_url, init) => {
        if (init.method === 'GET') return makeResponse([]);
        const body = JSON.parse(init.body);
        postedBodies.push(body);
        return makeResponse(
          { number: 41, html_url: 'https://git.example.test/acme/widget/pulls/41', draft: true },
          201,
        );
      },
    });

    const res = await client.upsertPull({
      head: 'nightly/standing',
      base: 'main',
      title: 'Nightly standing update',
      body: 'Ratchet passed',
      draft: true,
    });
    expect(res).toEqual({
      action: 'created',
      number: 41,
      url: 'https://git.example.test/acme/widget/pulls/41',
      draft: true,
    });
    expect(postedBodies[0]).toEqual({
      title: 'Nightly standing update',
      head: 'nightly/standing',
      base: 'main',
      body: 'Ratchet passed',
      draft: true,
    });
  });

  test('upsertPull omits draft from payload when not boolean and returns null draft when server omits it', async () => {
    let postedBody = null;
    const client = createClient({
      env: BASE_ENV,
      fetchImpl: async (_url, init) => {
        if (init.method === 'GET') return makeResponse([]);
        postedBody = JSON.parse(init.body);
        return makeResponse({ number: 42 }, 201);
      },
    });

    const res = await client.upsertPull({
      head: 'nightly/standing',
      base: 'main',
      title: 'Update',
      body: 'Details',
    });
    expect('draft' in postedBody).toBe(false);
    expect(res).toEqual({
      action: 'created',
      number: 42,
      url: null,
      draft: null,
    });
  });

  test('upsertPull updates existing PR and falls back to existing draft state when PATCH omits draft', async () => {
    const calls = [];
    const client = createClient({
      env: BASE_ENV,
      fetchImpl: async (url, init) => {
        calls.push({ method: init.method, path: url.pathname, body: init.body ? JSON.parse(init.body) : undefined });
        if (init.method === 'GET') {
          return makeResponse([
            {
              number: 88,
              head: { ref: 'nightly/standing' },
              html_url: 'https://git.example.test/acme/widget/pulls/88',
              draft: true,
            },
          ]);
        }
        return makeResponse({ number: 88 }, 200);
      },
    });

    const res = await client.upsertPull({
      head: 'nightly/standing',
      base: 'main',
      title: 'Updated title',
      body: 'Updated body',
      draft: true,
    });
    expect(res).toEqual({
      action: 'updated',
      number: 88,
      url: 'https://git.example.test/acme/widget/pulls/88',
      draft: true,
    });
    expect(calls[1]).toEqual({
      method: 'PATCH',
      path: '/api/v3/repos/acme/widget/pulls/88',
      body: { title: 'Updated title', body: 'Updated body' },
    });
  });

  test('upsertPull recovers from a 422 create race by re-finding and patching the PR', async () => {
    let getCount = 0;
    const client = createClient({
      env: BASE_ENV,
      fetchImpl: async (_url, init) => {
        if (init.method === 'GET') {
          getCount += 1;
          if (getCount === 1) return makeResponse([]);
          return makeResponse([
            {
              number: 77,
              head: { ref: 'nightly/standing' },
              html_url: 'https://git.example.test/acme/widget/pulls/77',
              draft: false,
            },
          ]);
        }
        if (init.method === 'POST') {
          return makeResponse({ message: 'A pull request already exists' }, 422);
        }
        return makeResponse({ number: 77, draft: true }, 200);
      },
    });

    const res = await client.upsertPull({
      head: 'nightly/standing',
      base: 'main',
      title: 'Raced update',
      body: 'Body',
      draft: true,
    });
    expect(res).toEqual({
      action: 'updated',
      number: 77,
      url: 'https://git.example.test/acme/widget/pulls/77',
      draft: true,
    });
  });

  test('upsertPull throws ForgeError(422) when 422 is not caused by an existing open PR', async () => {
    const client = createClient({
      env: BASE_ENV,
      fetchImpl: async (_url, init) => {
        if (init.method === 'GET') return makeResponse([]);
        return makeResponse({ message: 'No commits between main and nightly/standing' }, 422);
      },
    });

    const err = await expectReject(
      client.upsertPull({
        head: 'nightly/standing',
        base: 'main',
        title: 'No diff',
        body: 'Body',
        draft: true,
      }),
      ForgeError,
    );
    expect(err.status).toBe(422);
    expect(err.message).toContain('No commits between main and nightly/standing');
  });
});

describe('dispatchWorkflow', () => {
  test('dispatches workflow on native base with URL-encoded file name', async () => {
    const calls = [];
    const client = createClient({
      env: BASE_ENV,
      fetchImpl: async (url, init) => {
        calls.push({
          method: init.method,
          url: url.toString(),
          body: JSON.parse(init.body),
        });
        return makeResponse(null, 204);
      },
    });

    const result = await client.dispatchWorkflow('nightly standing.yml', 'main');
    expect(result).toEqual({
      action: 'dispatched',
      file: 'nightly standing.yml',
      ref: 'main',
    });
    expect(calls).toEqual([
      {
        method: 'POST',
        url: 'https://git.example.test/api/v2/repos/acme/widget/actions/workflows/nightly%20standing.yml/dispatches',
        body: { ref: 'main' },
      },
    ]);
  });
});
