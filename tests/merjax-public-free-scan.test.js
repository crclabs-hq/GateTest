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

const { loadTsTree } = require('./helpers/load-ts-tree');
const guard = { createFreeSuiteGuard: () => async () => ({ allowed: true }), freeSuiteLimitWords: () => '', FREE_SUITE_RATE_LIMIT_MS: 0 };

const dispatch = {
  CLI_ENGINE_TIERS: new Set(['quick']),
  runEngineForTier: async () => ({ engineUsed: 'cli', modules: [{ name: 'syntax', status: 'passed', issues: 0 }], findings: [], totalIssues: 0 }),
};

// The free preview is enqueue-and-poll (GT-F.116): the worker's runScan reads the repo, so the Merjax gate lives in
// scan-executor.ts (`gatePublicMerjax`) and the answers below are what the queue row ends up holding.
function previewRun(route, archive) {
  const { client: c, log } = loadRecordingClient({ glcAnswer: (p) => route(p).status, glcBody: (p) => route(p).body });
  const archiveAnswer = archive || (async () => ({ paths: ['src/a.js'], contents: new Map([['src/a.js', 'const a = 1;\n']]), truncated: false, warning: null, source: 'gluecron-archive' }));  // retired-ok: compatibility identifier
  const seen = { archive: 0 };
  global.__GT_S__.fetchGluecronArchiveSnapshot = async (...a) => { seen.archive++; return archiveAnswer(...a); };  // retired-ok: compatibility identifier
  const { runScan } = loadTsTree('app/lib/scan-executor.ts', {
    './db': { getDb: () => { throw new Error('no database'); } },
    './gluecron-client': fastClient(c),  // retired-ok: compatibility identifier
    './scan-engine-dispatch': dispatch,
  });
  return async (repoUrl) => {
    const result = await runScan(repoUrl, 'quick', { freeSuite: true, credential: { token: '', source: 'anonymous' }, gatePublicMerjax: true });
    return { result, log, seen };
  };
}

describe('the free preview worker read (runScan, gatePublicMerjax): Merjax URLs', () => {
  it('a public repository scans, read anonymously, GitHub never asked', async () => {
    const { result, log, seen } = await previewRun(healthy())('https://merjax.com/o/r');
    assert.equal(seen.archive, 1, 'POSITIVE CONTROL: the public repo really was read');
    assert.equal(result.status, 'complete');
    assert.equal(result.error, undefined);
    assert.ok(log.gluecronAuth.length > 0 && log.gluecronAuth.every((a) => a.auth === null));  // retired-ok: compatibility identifier
    assert.deepEqual(log.github, []);
  });

  for (const [name, answer] of [
    ['404', () => ({ status: 404, body: { error: 'Not found' } })],
    ['isPrivate: true', () => ({ status: 200, body: meta({ isPrivate: true }) })],
    ['isPrivate missing', () => ({ status: 200, body: {} })],
    ['5xx', () => ({ status: 502, body: {} })],
  ]) {
    it(`${name}: not checked as private, nothing read`, async () => {
      const { result, seen } = await previewRun(answer)('https://merjax.com/o/r');
      assert.equal(result.notChecked, true);
      assert.equal(result.notCheckedReason, 'git-host:merjax-private');
      assert.deepEqual(result.modules, []);
      assert.equal(seen.archive, 0, 'a repository the host does not call public is never read');
    });
  }

  it('429 on the host: a retryable failure (busy), never a pass and never not_checked-forever', async () => {
    const { result } = await previewRun(() => ({ status: 429, body: {} }))('https://merjax.com/o/r');
    assert.equal(result.status, 'failed');
    assert.notEqual(result.notChecked, true, 'busy is retried by the worker, not recorded as a terminal answer');
    assert.match(result.error, /busy/);
  });

  it('the archive answering 429 after the check: busy too', async () => {
    const { result } = await previewRun(healthy(), async () => { throw Object.assign(new Error('429'), { httpStatus: 429 }); })('https://merjax.com/o/r');
    assert.equal(result.status, 'failed');
    assert.match(result.error, /Merjax is busy, try again in a minute/);
  });

  it('a public repository with no commits: its own state, not a pass', async () => {
    const { result } = await previewRun((p) => (p.includes('/commits') ? { status: 200, body: [] } : { status: 200, body: meta() }))('https://merjax.com/o/r');
    assert.equal(result.notChecked, true);
    assert.equal(result.notCheckedReason, 'git-host:merjax-empty');
  });

  it('CONTROL: without gatePublicMerjax a GitHub URL never asks Merjax', async () => {
    const { client: c, log } = loadRecordingClient({ glcAnswer: (p) => healthy()(p).status, glcBody: (p) => healthy()(p).body });
    global.__GT_S__.fetchPublicRepoSnapshot = async () => ({ paths: ['src/a.js'], contents: new Map([['src/a.js', 'const a = 1;\n']]), truncated: false, warning: null, source: 'tarball' });
    const { runScan } = loadTsTree('app/lib/scan-executor.ts', { './db': { getDb: () => { throw new Error('no database'); } }, './gluecron-client': fastClient(c), './scan-engine-dispatch': dispatch });  // retired-ok: compatibility identifier
    const result = await runScan('https://github.com/o/r', 'quick', { freeSuite: true, credential: { token: '', source: 'anonymous' }, gatePublicMerjax: true });
    assert.equal(result.status, 'complete');
    assert.deepEqual(log.gluecron, []);  // retired-ok: compatibility identifier
  });
});

describe('GET /api/scan/request/:id: a not_checked Merjax row keeps the free scan notice', () => {
  const { merjaxGateRefusal } = require('../website/app/lib/read-coverage');
  it('private reads as the sign-in notice, empty as its own state; both match the gate copy', () => {
    assert.equal(merjaxGateRefusal({ state: 'private' }, 'o', 'r').code, 'private_repo_sign_in');
    assert.match(merjaxGateRefusal({ state: 'empty' }, 'o', 'r').error, /no commits yet/);
    assert.equal(merjaxGateRefusal({ state: 'public' }, 'o', 'r'), null);
  });
  it('the poll route maps git-host:merjax-private to that notice', () => {
    const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'website/app/api/scan/request/[id]/route.ts'), 'utf8');
    assert.match(src, /git-host:merjax-\(private\|empty\)/);
    assert.match(src, /merjaxGateRefusal\(\{ state: gate\[1\] \}, slug\[1\], slug\[2\]\)/);
  });
});

describe('GET /api/scan/request/:id: the poll answer for a Merjax row the worker refused', () => {
  const poll = async (reason) => (await loadRoute('website/app/api/scan/request/[id]/route.ts', {
    '@/app/lib/db': { getDb: () => () => null },
    '@/app/lib/scan-request-handlers': { handleScanRequestGet: async () => ({ status: 200, headers: {}, body: { state: 'not_checked', repository: 'merjax.com/o/r', result: { reason } } }) },
  }).GET({ headers: { get: () => '198.51.100.9' } }, { params: Promise.resolve({ id: 'req:preview:x' }) })).json();
  it('a public repository with no commits: its own state, not a pass, no checked verdict', async () => {
    const out = { body: await poll('git-host:merjax-empty') };
    assert.equal(out.body.ok, false);
    assert.match(out.body.error, /no commits yet/);
    assert.equal(out.body.checked, undefined);
  });
  it('CONTROL: a private repository reads as the sign-in notice, still with no checked verdict', async () => {
    const out = { body: await poll('git-host:merjax-private') };
    assert.equal(out.body.code, 'private_repo_sign_in');
    assert.equal(out.body.checked, undefined);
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
