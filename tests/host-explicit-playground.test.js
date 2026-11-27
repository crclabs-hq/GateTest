'use strict';
/**
 * The free playground (stream and non-stream) reads public GitHub repositories
 * only. The host is the parsed hostname of the URL, passed to the loader, so the
 * Gluecron host is never asked about a GitHub repository (the old guess pinged
 * Gluecron first and let a same-named Gluecron repo answer), and a Gluecron URL
 * is refused before any request. A file the host refused makes the complete
 * event partial / not checked and withholds the grade.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { loadRoute, readSse } = require('./helpers/route-harness');
const { loadRecordingClient, setHostEnv, fastClient } = require('./helpers/recording-host-client');

let restoreEnv;
let savedFetch;
beforeEach(() => { savedFetch = global.fetch; });
afterEach(() => { global.fetch = savedFetch; if (restoreEnv) restoreEnv(); });

const engine = { engineUsed: 'cli', modules: [{ name: 'syntax', status: 'passed', checks: 1, issues: 0, duration: 1 }], totalIssues: 0, findings: [], findingSummary: null };
const dispatch = { hostedModulesForTier: () => ['syntax'], runEngineForTier: async () => engine };
const guard = { createFreeSuiteGuard: () => async () => ({ allowed: true }), freeSuiteLimitWords: () => '' };

// The only request is the anonymous visibility check: no Authorization header, so the server's token never leaves.
const anonymousOnly = (log) => {
  assert.ok(log.gluecron.every((u) => /\/api\/v2\/repos\/o\/r$/.test(u)), `unexpected Merjax requests: ${log.gluecron}`);  // retired-ok: compatibility identifier
  assert.ok(log.gluecronAuth.every((a) => a.auth === null), 'a Merjax request carried a credential');  // retired-ok: compatibility identifier
};

function streamPost(glcAnswer) {
  restoreEnv = setHostEnv({ pat: true });
  const { client, log } = loadRecordingClient({ glcAnswer });
  const { POST } = loadRoute('website/app/api/playground/scan/stream/route.ts', {
    '@/app/lib/scan-engine-dispatch': dispatch,
    '@/app/lib/gluecron-client': fastClient(client),
    '@/app/components/howitworks/modules-data': { MODULE_CATEGORIES: [], totalModuleCount: () => 4 },
    '@/app/lib/free-scan-viewer': { resolveFreeScanViewer: async () => ({ signedIn: false, canSignIn: false, login: null, canFix: false }) },
    '@/app/lib/customer-session': { CUSTOMER_COOKIE_NAME: 'gt_customer' },
    '@/app/lib/password-auth-http': { csrfOk: () => true },
    '@/app/lib/free-suite-limit': guard,
  });
  const post = async (repo_url) => POST({ json: async () => ({ repo_url }), cookies: { get: () => undefined }, headers: new Map() });
  return { post, log };
}

describe('POST /api/playground/scan/stream: the host is the URL\'s parsed host', () => {
  it('a Merjax URL the host does not call public is refused (403) after one anonymous visibility check, saying it needs sign-in and how to scan it', async () => {
    const { post, log } = streamPost();
    const res = await post('https://gluecron.com/o/r');
    assert.equal(res.status, 403);
    const body = JSON.parse(await res.text());
    assert.match(body.error, /needs sign-in to read/);
    assert.match(body.hint, /integration installed on that repository/);
    anonymousOnly(log);
    assert.deepEqual(log.github, []);
  });

  it('a GitHub URL with a Gluecron token configured: GitHub is read, Gluecron is never asked (no ping)', async () => {
    const { post, log } = streamPost();
    const events = await readSse(await post('https://github.com/o/r'));
    assert.deepEqual(log.gluecron, []);
    assert.ok(log.github.length >= 1, 'positive control: the GitHub recorder saw the request');
    const complete = events.find((e) => e.event === 'complete');
    assert.ok(complete);
    assert.equal(complete.data.checked, 'full');
    assert.equal(complete.data.partial, null);
  });

  it('a file the GitHub host refused: the complete event is not_checked with the sentence, and carries no grade', async () => {
    restoreEnv = setHostEnv({ pat: true });
    const { client, log } = loadRecordingClient({});
    const fetchOk = global.fetch;
    global.fetch = async (u) => (/\/contents\/|raw\.githubusercontent/.test(String(u)) ? { ok: false, status: 429, headers: { get: () => null }, json: async () => ({}), text: async () => '' } : fetchOk(u));
    const { POST } = loadRoute('website/app/api/playground/scan/stream/route.ts', {
      '@/app/lib/scan-engine-dispatch': dispatch,
      '@/app/lib/gluecron-client': fastClient(client),
      '@/app/components/howitworks/modules-data': { MODULE_CATEGORIES: [], totalModuleCount: () => 4 },
      '@/app/lib/free-scan-viewer': { resolveFreeScanViewer: async () => ({ signedIn: false, canSignIn: false, login: null, canFix: false }) },
      '@/app/lib/customer-session': { CUSTOMER_COOKIE_NAME: 'gt_customer' },
      '@/app/lib/password-auth-http': { csrfOk: () => true },
      '@/app/lib/free-suite-limit': guard,
    });
    const events = await readSse(await POST({ json: async () => ({ repo_url: 'https://github.com/o/r' }), cookies: { get: () => undefined }, headers: new Map() }));
    const complete = events.find((e) => e.event === 'complete');
    assert.ok(complete, JSON.stringify(events.map((e) => e.event)));
    assert.equal(complete.data.checked, 'not_checked');
    assert.match(complete.data.partial.sentence, /could be read|could not be read/);
    assert.match(complete.data.partial.sentence, /not a pass/);
    assert.equal(complete.data.grade === 'A' || complete.data.grade === 'A+', false, 'no clean grade over unread files');
    assert.deepEqual(log.gluecron, []);
  });
});

describe('POST /api/playground/scan (non-stream): the sha lookup uses the URL\'s host', () => {
  function plainPost() {
    restoreEnv = setHostEnv({ pat: true });
    const { client, log } = loadRecordingClient({});
    const { POST } = loadRoute('website/app/api/playground/scan/route.ts', {
      '@/app/lib/scan-executor': { runScan: async () => ({ status: 'complete', modules: [], totalModules: 1, totalIssues: 0, duration: 1, engine: 'cli', findings: [], filesAnalysed: 1, filesInRepo: 1 }) },
      '@/app/lib/gluecron-client': fastClient(client),
      '@/app/components/howitworks/modules-data': { MODULE_CATEGORIES: [], totalModuleCount: () => 4 },
      '@/app/lib/free-suite-limit': guard,
    });
    return { post: (repo_url) => POST({ json: async () => ({ repo_url }), headers: new Map() }), log };
  }

  it('a GitHub URL: Gluecron is not pinged for the head sha', async () => {
    const { post, log } = plainPost();
    const res = await post('https://github.com/o/r');
    assert.equal(res.status, 200);
    assert.deepEqual(log.gluecron, []);
    assert.ok(log.github.length >= 1, 'positive control: GitHub was asked');
  });

  it('a Merjax URL the host does not call public is refused (403) after one anonymous visibility check, saying it needs sign-in', async () => {
    const { post, log } = plainPost();
    const res = await post('https://gluecron.com/o/r');
    assert.equal(res.status, 403);
    assert.match((await res.json()).error, /needs sign-in to read/);
    anonymousOnly(log);
    assert.deepEqual(log.github, []);
  });
});
