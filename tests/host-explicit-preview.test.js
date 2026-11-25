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

// The only request is the anonymous visibility check: no Authorization header, so the server's token never leaves.
const isVisibilityCheck = (u) => /\/api\/v2\/repos\/o\/r$/.test(u);
const anonymousOnly = (log) => {
  assert.ok(log.gluecron.every(isVisibilityCheck), `unexpected Merjax requests: ${log.gluecron}`);  // retired-ok: compatibility identifier
  assert.ok(log.gluecronAuth.every((a) => a.auth === null), 'a Merjax request carried a credential');  // retired-ok: compatibility identifier
};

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

describe('POST /api/scan/preview: the host is the pasted URL\'s parsed host, and the read is anonymous', () => {
  // 429 is the host's limit and has its own state (tests/merjax-public-free-scan.test.js); a 200 carrying no visibility field is private.
  for (const ping of [200, 503, 404, 401]) {
    it(`Merjax URL, Merjax answering ${ping}, server credentials configured: only the anonymous visibility check (no credential sent; an unproven repository is private), an error and no clean result`, async () => {
      const { post, log } = previewPost({ glcAnswer: () => ping });
      const { body } = await post('https://gluecron.com/o/r');
      assert.equal(log.github.length, 0, `GitHub contacted: ${log.github}`);
      // The old claim, kept whole: nothing but the one anonymous visibility check reached Merjax.
      assert.equal(log.gluecron.length - log.gluecron.filter(isVisibilityCheck).length, 0, `the server's Gluecron token was used: ${log.gluecron}`);  // retired-ok: compatibility identifier
      assert.equal(log.gluecronAuth.filter((a) => a.auth !== null).length, 0, 'the server\'s Merjax token was sent');  // retired-ok: compatibility identifier
      anonymousOnly(log);
      assert.equal(body.ok, false, 'an unreadable repository is an error, never a scan of other content');
      assert.match(body.error, /is on a git host that needs sign-in to read: the free scan reads anonymously and cannot see it/);
      assert.match(body.hint, /GateTest integration installed on that repository/);
    });
  }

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
    const { body } = await post('https://github.com/o/r/tree/main');
    assert.equal(body.ok, true);
    assert.deepEqual(log.gluecron, []);
  });
});

describe('POST /api/scan/preview: a file the host refused is not clean', () => {
  it('GitHub file read refused: not_checked, the sentence says so, nothing graded as clean', async () => {
    const { post, log } = previewPost({});
    const ok = global.fetch;
    global.fetch = async (u) => (/\/contents\/|raw\.githubusercontent/.test(String(u)) ? { ok: false, status: 429, headers: { get: () => null }, json: async () => ({}), text: async () => '' } : ok(u));
    const { body } = await post('https://github.com/o/r');
    assert.deepEqual(log.gluecron, []);
    assert.equal(body.ok, true);
    assert.equal(body.checked, 'not_checked');
    assert.equal(body.total, 0);
    assert.match(body.partial.sentence, /none of 1 files could be read/);
    assert.match(body.partial.sentence, /not a pass/);
    assert.match(body.nextStep.message, /could be read/);
  });

  it('control: the same repository with a readable file is checked: full', async () => {
    const { post } = previewPost({});
    const { body } = await post('https://github.com/o/r');
    assert.equal(body.checked, 'full');
    assert.equal(body.partial, null);
  });
});
