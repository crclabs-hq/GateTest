'use strict';
/**
 * The free scan reads PUBLIC Merjax repositories (Craig 2026-11-24: promote our own git host).
 * The gate is gluecron-client.ts `gatePublicMerjaxRepo`: ONLY a 200 from GET /api/v2/repos/:o/:r with (retired-ok: compatibility file name)
 * `isPrivate === false` is public; a 404, 5xx, timeout, missing field or unparseable body is private
 * (Doctrine 1: unknown is private; private-repos-private). 429 is "Merjax is busy", never a pass.
 * Stubbed transports only: no live network.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { loadRoute } = require('./helpers/route-harness');
const { loadRecordingClient, setHostEnv, fastClient } = require('./helpers/recording-host-client');

const SHA = 'a'.repeat(40);
const meta = (over) => ({ name: 'r', isPrivate: false, defaultBranch: 'main', ...over });

let restoreEnv;
let savedFetch;
beforeEach(() => { savedFetch = global.fetch; restoreEnv = setHostEnv({ pat: true }); });
afterEach(() => { global.fetch = savedFetch; restoreEnv(); });

/** A client whose Merjax answers come from `route(path) -> {status, body}`. */
function client(route) {
  const { client: c, log } = loadRecordingClient({
    glcAnswer: (p) => route(p).status,
    glcBody: (p) => route(p).body,
  });
  return { c, log };
}
const healthy = (over = {}) => (p) => (p.includes('/commits') ? { status: 200, body: [{ sha: SHA }] } : { status: 200, body: meta(over) });

describe('gatePublicMerjaxRepo: only a 200 with isPrivate === false is public', () => {
  it('a public repository: public, asked for its head sha', async () => {
    const { c, log } = client(healthy());
    assert.deepEqual(await c.gatePublicMerjaxRepo('o', 'r'), { state: 'public', ref: SHA, defaultBranch: 'main' });
    assert.ok(log.gluecronAuth.every((a) => a.auth === null), 'no credential on any request (the server token is configured)');  // retired-ok: compatibility identifier
  });

  const PRIVATE_CASES = {
    '404': () => ({ status: 404, body: { error: 'Not found' } }),
    'isPrivate: true': () => ({ status: 200, body: meta({ isPrivate: true }) }),
    'isPrivate missing': () => ({ status: 200, body: { name: 'r' } }),
    'isPrivate a string "false"': () => ({ status: 200, body: meta({ isPrivate: 'false' }) }),
    '500': () => ({ status: 500, body: {} }),
    '503': () => ({ status: 503, body: {} }),
    'unparseable body': () => ({ status: 200, body: 'not an object' }),
  };
  for (const [name, answer] of Object.entries(PRIVATE_CASES)) {
    it(`${name}: private`, async () => {
      const { c, log } = client(answer);
      assert.deepEqual(await c.gatePublicMerjaxRepo('o', 'r'), { state: 'private' });
      assert.equal(log.gluecron.length, 1, 'a refusal asks nothing more');  // retired-ok: compatibility identifier
    });
  }

  it('a timeout: private', async () => {
    const { c } = client(healthy());
    global.__GT_T__.request = () => {
      const req = new EventEmitter();
      req.write = () => {}; req.destroy = () => {}; req.end = () => {};
      req.setTimeout = (_ms, cb) => setImmediate(cb);
      return req;
    };
    assert.deepEqual(await c.gatePublicMerjaxRepo('o', 'r'), { state: 'private' });
  });

  it('429 on the visibility check: busy, never public', async () => {
    const { c } = client(() => ({ status: 429, body: {} }));
    assert.deepEqual(await c.gatePublicMerjaxRepo('o', 'r'), { state: 'busy' });
  });

  it('429 on the head lookup: busy', async () => {
    const { c } = client((p) => (p.includes('/commits') ? { status: 429, body: {} } : { status: 200, body: meta() }));
    assert.deepEqual(await c.gatePublicMerjaxRepo('o', 'r'), { state: 'busy' });
  });

  it('a public repository with no commits: empty (the sample-api shape)', async () => {
    const { c } = client((p) => (p.includes('/commits') ? { status: 200, body: [] } : { status: 200, body: meta() }));
    assert.deepEqual(await c.gatePublicMerjaxRepo('o', 'r'), { state: 'empty', defaultBranch: 'main' });
  });

  it('a head the listing would not name: the branch itself is asked of the archive, never a guessed sha', async () => {
    const { c } = client((p) => (p.includes('/commits') ? { status: 500, body: {} } : { status: 200, body: meta({ defaultBranch: 'trunk' }) }));
    assert.deepEqual(await c.gatePublicMerjaxRepo('o', 'r'), { state: 'public', ref: 'trunk', defaultBranch: 'trunk' });
  });
});

describe('loadRepoFiles anonymousPublic: the archive is read with no credential, refusals are typed', () => {
  const snapshot = { paths: ['src/a.js'], contents: new Map([['src/a.js', 'const a = 1;\n']]), truncated: false, warning: null, source: 'gluecron-archive' };  // retired-ok: compatibility identifier
  const load = (c) => fastClient(c).loadRepoFiles('o', 'r', SHA, '', { host: 'gluecron', anonymousPublic: true });  // retired-ok: compatibility identifier

  it('reads the archive at the sha with an empty token', async () => {
    const { c } = client(healthy());
    const seen = [];
    global.__GT_S__.fetchGluecronArchiveSnapshot = async (o, r, ref, opts) => { seen.push({ o, r, ref, token: opts.token }); return snapshot; };  // retired-ok: compatibility identifier
    const out = await load(c);
    assert.deepEqual(seen, [{ o: 'o', r: 'r', ref: SHA, token: '' }]);
    assert.equal(out.source, 'gluecron-archive');  // retired-ok: compatibility identifier
    assert.deepEqual(out.fileContents, [{ path: 'src/a.js', content: 'const a = 1;\n' }]);
  });

  it('429 after the retries: "Merjax is busy, try again in a minute", retryable, not a pass', async () => {
    const { c } = client(healthy());
    global.__GT_S__.fetchGluecronArchiveSnapshot = async () => { throw Object.assign(new Error('429'), { httpStatus: 429 }); };  // retired-ok: compatibility identifier
    await assert.rejects(load(c), (e) => e.kind === 'host_busy' && e.retryable === true && /Merjax is busy, try again in a minute/.test(e.message));
  });

  it('404 on a repository the host called public: an honest empty/no-archive state', async () => {
    const { c } = client(healthy());
    global.__GT_S__.fetchGluecronArchiveSnapshot = async () => { throw Object.assign(new Error('404'), { httpStatus: 404 }); };  // retired-ok: compatibility identifier
    await assert.rejects(load(c), (e) => e.kind === 'archive_missing' && /may be empty/.test(e.message));
  });

  it('CONTROL: without anonymousPublic and with no credential the archive is never asked (as today)', async () => {
    const { c } = client(healthy());
    let asked = 0;
    global.__GT_S__.fetchGluecronArchiveSnapshot = async () => { asked++; return snapshot; };  // retired-ok: compatibility identifier
    await fastClient(c).loadRepoFiles('o', 'r', SHA, '', { host: 'gluecron', readDeps: { sleep: async () => {} } }).catch(() => {});  // retired-ok: compatibility identifier
    assert.equal(asked, 0);
  });
});

const guard = { createFreeSuiteGuard: () => async () => ({ allowed: true }), freeSuiteLimitWords: () => '', FREE_SUITE_RATE_LIMIT_MS: 0 };
const dispatch = {
  hostedModulesForTier: () => [],
  runEngineForTier: async () => ({ engineUsed: 'cli', modules: [{ name: 'syntax', status: 'passed', issues: 0 }], findings: [] }),
};

function previewPost(route, archive) {
  const { client: c, log } = loadRecordingClient({ glcAnswer: (p) => route(p).status, glcBody: (p) => route(p).body });
  global.__GT_S__.fetchGluecronArchiveSnapshot = archive || (async () => ({ paths: ['src/a.js'], contents: new Map([['src/a.js', 'const a = 1;\n']]), truncated: false, warning: null, source: 'gluecron-archive' }));  // retired-ok: compatibility identifier
  const { POST } = loadRoute('website/app/api/scan/preview/route.ts', {
    '@/app/lib/gluecron-client': fastClient(c),  // retired-ok: compatibility identifier
    '@/app/lib/scan-engine-dispatch': dispatch,
    '@/app/lib/free-suite-limit': guard,
  });
  return async (repoUrl) => {
    const res = await POST({ json: async () => ({ repoUrl }) });
    return { status: res.status, body: await res.json(), headers: res.headers, log };
  };
}

describe('POST /api/scan/preview: Merjax URLs', () => {
  it('a public repository scans, read anonymously, GitHub never asked', async () => {
    const out = await previewPost(healthy())('https://merjax.com/o/r');
    assert.equal(out.status, 200);
    assert.equal(out.body.ok, true);
    assert.equal(out.body.checked, 'full');
    assert.ok(out.log.gluecronAuth.every((a) => a.auth === null));  // retired-ok: compatibility identifier
    assert.deepEqual(out.log.github, []);
  });

  for (const [name, answer] of [
    ['404', () => ({ status: 404, body: { error: 'Not found' } })],
    ['isPrivate: true', () => ({ status: 200, body: meta({ isPrivate: true }) })],
    ['isPrivate missing', () => ({ status: 200, body: {} })],
    ['5xx', () => ({ status: 502, body: {} })],
  ]) {
    it(`${name}: the sign-in notice, nothing scanned`, async () => {
      const out = await previewPost(answer)('https://merjax.com/o/r');
      assert.equal(out.status, 403);
      assert.equal(out.body.ok, false);
      assert.match(out.body.error, /needs sign-in to read/);
    });
  }

  it('429 on the host: the busy state with Retry-After, never a pass', async () => {
    const out = await previewPost(() => ({ status: 429, body: {} }))('https://merjax.com/o/r');
    assert.equal(out.status, 429);
    assert.equal(out.body.ok, false);
    assert.equal(out.body.error, 'Merjax is busy, try again in a minute');
    assert.equal(out.headers.get('Retry-After'), '60');
  });

  it('the archive answering 429 after the check: busy too', async () => {
    const out = await previewPost(healthy(), async () => { throw Object.assign(new Error('429'), { httpStatus: 429 }); })('https://merjax.com/o/r');
    assert.equal(out.status, 429);
    assert.equal(out.body.error, 'Merjax is busy, try again in a minute');
  });

  it('a public repository with no commits: its own state, not a pass and not the sign-in notice', async () => {
    const out = await previewPost((p) => (p.includes('/commits') ? { status: 200, body: [] } : { status: 200, body: meta() }))('https://merjax.com/o/r');
    assert.equal(out.status, 422);
    assert.match(out.body.error, /no commits yet/);
    assert.equal(out.body.checked, undefined);
  });

  it('CONTROL: a public GitHub repository is unchanged (Merjax never asked)', async () => {
    const out = await previewPost(healthy())('https://github.com/o/r');
    assert.equal(out.body.ok, true);
    assert.deepEqual(out.log.gluecron, []);  // retired-ok: compatibility identifier
  });
});

describe('POST /api/playground/scan: Merjax URLs', () => {
  function plainPost(route) {
    const { client: c, log } = loadRecordingClient({ glcAnswer: (p) => route(p).status, glcBody: (p) => route(p).body });
    const calls = [];
    const { POST } = loadRoute('website/app/api/playground/scan/route.ts', {
      '@/app/lib/scan-executor': { runScan: async (url, tier, opts) => { calls.push({ url, opts }); return { status: 'complete', modules: [], totalModules: 1, totalIssues: 0, duration: 1, engine: 'cli', findings: [], filesAnalysed: 1, filesInRepo: 1 }; } },
      '@/app/lib/gluecron-client': fastClient(c),  // retired-ok: compatibility identifier
      '@/app/components/howitworks/modules-data': { MODULE_CATEGORIES: [], totalModuleCount: () => 4 },
      '@/app/lib/free-suite-limit': guard,
    });
    return { post: (repo_url) => POST({ json: async () => ({ repo_url }), headers: new Map() }), calls, log };
  }

  it('a public repository is scanned at its head sha with the anonymous credential', async () => {
    const { post, calls } = plainPost(healthy());
    const res = await post('https://merjax.com/o/r');
    assert.equal(res.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.ref, SHA);
    assert.equal(calls[0].opts.publicMerjax, true);
    assert.deepEqual(calls[0].opts.credential, { token: '', source: 'anonymous' });
  });

  it('a private repository keeps the sign-in notice and is never scanned', async () => {
    const { post, calls } = plainPost(() => ({ status: 200, body: meta({ isPrivate: true }) }));
    const res = await post('https://merjax.com/o/r');
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, 'private_repo_sign_in');
    assert.equal(calls.length, 0);
  });

  it('429 is the busy state, never scanned', async () => {
    const { post, calls } = plainPost(() => ({ status: 429, body: {} }));
    const res = await post('https://merjax.com/o/r');
    assert.equal(res.status, 429);
    assert.equal((await res.json()).error, 'Merjax is busy, try again in a minute');
    assert.equal(calls.length, 0);
  });
});
