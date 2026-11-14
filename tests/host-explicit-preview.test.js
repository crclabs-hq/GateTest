'use strict';
/**
 * The free preview (POST /api/scan/preview) states the host it reads from: the
 * parsed hostname of the pasted URL, passed to the loader. Gluecron-hosted input
 * never contacts a GitHub host (even when the ping is refused and a GitHub PAT is
 * configured); GitHub-hosted input never contacts Gluecron; a file the host
 * refused makes the answer partial / not checked, never a clean result.
 * Real gluecron-client, recording transports (tests/helpers/recording-host-client.js).
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { loadRoute } = require('./helpers/route-harness');
const { loadRecordingClient, setHostEnv, fastClient } = require('./helpers/recording-host-client');

let restoreEnv;
let savedFetch;
beforeEach(() => { savedFetch = global.fetch; });
afterEach(() => { global.fetch = savedFetch; if (restoreEnv) restoreEnv(); });

function previewPost({ glcAnswer, pat = true } = {}) {
  restoreEnv = setHostEnv({ pat });
  const { client, log } = loadRecordingClient({ glcAnswer });
  const { POST } = loadRoute('website/app/api/scan/preview/route.ts', {
    '@/app/lib/gluecron-client': fastClient(client),
    '@/app/lib/scan-engine-dispatch': {
      hostedModulesForTier: () => [],
      runEngineForTier: async () => ({ engineUsed: 'cli', modules: [{ name: 'syntax', status: 'passed', issues: 0 }], findings: [] }),
    },
    '@/app/lib/free-suite-limit': { createFreeSuiteGuard: () => async () => ({ allowed: true }), freeSuiteLimitWords: () => '', FREE_SUITE_RATE_LIMIT_MS: 0 },
  });
  const post = async (repoUrl) => {
    const res = await POST({ json: async () => ({ repoUrl }) });
    return { status: res.status, body: await res.json() };
  };
  return { post, log };
}

describe('POST /api/scan/preview: the host is the pasted URL\'s parsed host', () => {
  for (const ping of [429, 503, 404, 401]) {
    it(`Gluecron URL, every Gluecron read answers ${ping}, GitHub PAT configured: zero GitHub requests, no clean result`, async () => {
      const { post, log } = previewPost({ glcAnswer: () => ping });
      const { body } = await post('https://gluecron.com/o/r');
      assert.equal(log.github.length, 0, `GitHub contacted: ${log.github}`);
      assert.ok(log.gluecron.length >= 1, 'positive control: the Gluecron recorder saw the request');
      assert.equal(body.ok, false, 'a refused host is an error, never a scan of other content');
    });
  }

  it('Gluecron URL, healthy: reads Gluecron only and is a full, clean result', async () => {
    const { post, log } = previewPost({});
    const { body } = await post('https://gluecron.com/o/r');
    assert.deepEqual(log.github, []);
    assert.ok(log.gluecron.some((u) => u.includes('/contents/')));
    assert.equal(body.ok, true);
    assert.equal(body.checked, 'full');
    assert.equal(body.partial, null);
  });

  it('GitHub URL: reads GitHub only (zero Gluecron requests even with a Gluecron token configured)', async () => {
    const { post, log } = previewPost({});
    const { body } = await post('https://github.com/o/r');
    assert.deepEqual(log.gluecron, []);
    assert.ok(log.github.length >= 1, 'positive control: the GitHub recorder saw the request');
    assert.equal(body.ok, true);
    assert.equal(body.checked, 'full');
  });

  it('a host name inside the path is not the host: github.com/gluecron.com/x/y is GitHub, evil.test/github.com/o/r is refused', async () => {
    const a = previewPost({});
    await a.post('https://github.com/gluecron.com/y');
    assert.deepEqual(a.log.gluecron, []);
    const b = previewPost({});
    const refused = await b.post('https://evil.test/github.com/o/r');
    assert.equal(refused.status, 400);
    assert.deepEqual([b.log.gluecron, b.log.github], [[], []]);
  });

  it('a pasted deep link (/o/r/tree/main) still previews, on its own host', async () => {
    const { post, log } = previewPost({});
    const { body } = await post('https://gluecron.com/o/r/tree/main');
    assert.equal(body.ok, true);
    assert.deepEqual(log.github, []);
  });
});

describe('POST /api/scan/preview: a file the host refused is not clean', () => {
  const refuseContents = (p) => (p.includes('/contents/') ? 429 : 200);

  it('Gluecron file read refused: not_checked, the sentence says so, nothing graded as clean', async () => {
    const { post, log } = previewPost({ glcAnswer: refuseContents });
    const { body } = await post('https://gluecron.com/o/r');
    assert.deepEqual(log.github, []);
    assert.equal(body.ok, true);
    assert.equal(body.checked, 'not_checked');
    assert.equal(body.total, 0);
    assert.match(body.partial.sentence, /1 files could not be read from the git host \(HTTP 429 x1\)|none of 1 files could be read/);
    assert.match(body.partial.sentence, /not a pass/);
    assert.match(body.nextStep.message, /could be read|could not be read/);
  });

  it('control: the same repository with a readable file is checked: full', async () => {
    const { post } = previewPost({});
    const { body } = await post('https://gluecron.com/o/r');
    assert.equal(body.checked, 'full');
  });
});
