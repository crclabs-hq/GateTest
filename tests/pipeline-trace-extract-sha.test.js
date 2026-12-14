'use strict';

// Behaviour test for extractSha in /api/admin/triage/pipeline/route.ts.
// The live-stage SHA it returns decides whether the trace calls the deploy
// "behind" or "stuck", so the key priority matters: a JSON "commit" key wins
// over "buildId", which wins over "version", wherever each sits in the body.
// A single alternation regex returned whichever key came first in the body
// (review of #12145 at e58fe6a); these cases pin the priority order.
//
// Loads the real route via tests/helpers/load-ts-route.js and drives POST()
// with a mocked guardedFetch live body while stubbing globalThis.fetch offline.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { loadTsRoute } = require('./helpers/load-ts-route');

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);

describe('pipeline route extractSha: key priority, not body position', () => {
  let liveBody = '';
  let origFetch;
  let POST;

  before(() => {
    origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('{"message":"offline stub"}', {
      status: 503,
      headers: { 'content-type': 'application/json' },
    });
    const route = loadTsRoute('app/api/admin/triage/pipeline/route.ts', {
      'next/server': {
        NextResponse: {
          json: (body, init) => ({ status: (init && init.status) || 200, body }),
        },
      },
      '@/app/lib/admin-guard': {
        requireAdminRouteAsync: async () => null,
      },
      '@/app/lib/admin-github-profiles': {
        getBestGitHubToken: async () => 'test-token',
      },
      '@/app/lib/guarded-fetch': {
        guardedFetch: async () => ({
          response: new Response(liveBody, { status: 200, headers: { 'content-type': 'text/html' } }),
        }),
      },
    });
    POST = route.POST;
  });

  after(() => {
    globalThis.fetch = origFetch;
  });

  async function probeLiveSha(htmlOrJson) {
    liveBody = htmlOrJson;
    const req = {
      json: async () => ({ repoUrl: 'owner/repo', liveUrl: 'https://example.test/' }),
    };
    const res = await POST(req);
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    const liveEntry = res.body.stages.find((s) => s.name === 'live');
    const live = liveEntry && liveEntry.state;
    assert.ok(live && live.ok, 'live stage must succeed');
    const buildIdDetail = (live.details || []).find((d) => d.startsWith('nextBuildId: '));
    return {
      sha: live.sha,
      nextBuildId: buildIdDetail ? buildIdDetail.slice('nextBuildId: '.length) : null,
    };
  }

  it('"commit" wins over an earlier "version"', async () => {
    assert.equal((await probeLiveSha(`{"version":"${A}","commit":"${B}"}`)).sha, B);
  });

  it('"commit" wins over an earlier "buildId"', async () => {
    assert.equal((await probeLiveSha(`{"buildId":"${A}","commit":"${B}"}`)).sha, B);
  });

  it('"buildId" wins over an earlier "version"', async () => {
    assert.equal((await probeLiveSha(`{"version":"${C}","buildId":"${A}"}`)).sha, A);
  });

  it('a lone "version" is still read (control)', async () => {
    assert.equal((await probeLiveSha(`{"version":"${C}"}`)).sha, C);
  });

  it('a commit meta tag still outranks every JSON key (control)', async () => {
    const body = `{"commit":"${A}"}<meta name="commit" content="${B}">`;
    assert.equal((await probeLiveSha(body)).sha, B);
  });

  it('no 40-hex SHA falls back to the Next.js build id', async () => {
    assert.deepEqual(
      await probeLiveSha('<script src="/_next/static/abc123XYZ/_buildManifest.js">'),
      { sha: null, nextBuildId: 'abc123XYZ' },
    );
  });

  it('non-40-hex JSON "buildId" falls back to nextBuildId when no SHA matches', async () => {
    assert.deepEqual(
      await probeLiveSha('{"buildId":"deploy_2026_12_14"}'),
      { sha: null, nextBuildId: 'deploy_2026_12_14' },
    );
  });
});
