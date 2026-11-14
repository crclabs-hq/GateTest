/**
 * A refused or failed git-host read is never an empty or missing file
 * (Doctrine 1). Measured 2026-11-14: a hosted scan of a Gluecron repo read
 * ~200 files one request each, 71 of 202 requests answered HTTP 429, and the
 * scan still finished "complete" on the files that happened to be served.
 *
 * Control pairs (injected transport, injected sleep, no network, no wall clock):
 *   file 429 then 200          -> content used, nothing unread
 *   file 429 on every attempt  -> counted unread with its status, never "complete"
 *   tree 429 on every attempt  -> the load fails; control: 429 once then 200 loads
 *   file 404                   -> absent (a real 404), nothing unread
 *   Retry-After honoured, and capped; concurrency cap respected.
 *   Verdict: some unread -> partial, none read -> error; none unread -> unchanged.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const ROOT = path.resolve(__dirname, '..');
const SRC_PATH = path.join(ROOT, 'website/app/lib/gluecron-client.ts');
const ts = require(path.join(ROOT, 'website/node_modules/typescript/lib/typescript.js'));
const hostRead = require(path.join(ROOT, 'website/app/lib/host-read.js'));
const verdict = require(path.join(ROOT, 'website/app/lib/gate-verdict.js'));

/** Scripted Gluecron: handler(urlPath, callIndexForThatPath) -> {status, headers?, body?} */
function makeTransport(handler) {
  const stats = { calls: {}, inFlight: 0, maxInFlight: 0 };
  return {
    stats,
    request(opts, cb) {
      const req = new EventEmitter();
      req.write = () => {};
      req.setTimeout = () => {};
      req.destroy = () => {};
      req.end = () => {
        const key = opts.path.split('?')[0];
        const n = (stats.calls[key] = (stats.calls[key] || 0) + 1);
        stats.inFlight++;
        stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
        setImmediate(() => {
          const r = handler(key, n);
          const res = new EventEmitter();
          res.statusCode = r.status;
          res.headers = r.headers || {};
          cb(res);
          res.emit('data', Buffer.from(JSON.stringify(r.body || {})));
          stats.inFlight--;
          res.emit('end');
        });
      };
      return req;
    },
  };
}

function loadClient(transport) {
  const source = fs.readFileSync(SRC_PATH, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: SRC_PATH,
  });
  const patched = outputText
    .replace('require("https")', 'global.__GT_MOCK_HTTPS__')
    .replace('require("http")', 'global.__GT_MOCK_HTTP__')
    .replace('require("./repo-snapshot")', 'global.__GT_MOCK_REPO_SNAPSHOT__');
  global.__GT_MOCK_HTTPS__ = transport;
  global.__GT_MOCK_HTTP__ = transport;
  const notFound = async () => { throw Object.assign(new Error('public archive for o/r not found (404)'), { httpStatus: 404 }); };
  global.__GT_MOCK_REPO_SNAPSHOT__ = { fetchPublicRepoSnapshot: notFound, fetchPublicGitlabSnapshot: notFound };
  const mod = new Module(SRC_PATH, module);
  mod.filename = SRC_PATH;
  mod.paths = Module._nodeModulePaths(path.dirname(SRC_PATH));
  mod._compile(patched, SRC_PATH);
  return mod.exports;
}

const b64 = (t) => Buffer.from(t).toString('base64');
const TREE = { tree: [{ path: 'a.js', type: 'blob' }, { path: 'b.js', type: 'blob' }, { path: 'c.js', type: 'blob' }] };
const TREE_PATH = '/api/v2/repos/o/r/tree/HEAD';
const file = (p) => `/api/v2/repos/o/r/contents/${p}`;
const ok = (p) => ({ status: 200, body: { content: b64(`// ${p}`), encoding: 'base64' } });

function fakeClock() {
  const sleeps = [];
  let t = 1_000_000;
  return { sleeps, sleep: async (ms) => { sleeps.push(ms); t += ms; }, now: () => t };
}

let savedEnv, savedWarn, savedErr;
before(() => {
  savedEnv = { t: process.env.GLUECRON_API_TOKEN, b: process.env.GLUECRON_BASE_URL, g: process.env.GITHUB_TOKEN, g2: process.env.GATETEST_GITHUB_TOKEN };
  process.env.GLUECRON_API_TOKEN = 'glc_' + 'a'.repeat(64);
  process.env.GLUECRON_BASE_URL = 'https://git.example.test';
  delete process.env.GITHUB_TOKEN;
  delete process.env.GATETEST_GITHUB_TOKEN;
  savedWarn = console.warn; savedErr = console.error;
  console.warn = () => {}; console.error = () => {};
});
after(() => {
  for (const [k, v] of [['GLUECRON_API_TOKEN', savedEnv.t], ['GLUECRON_BASE_URL', savedEnv.b], ['GITHUB_TOKEN', savedEnv.g], ['GATETEST_GITHUB_TOKEN', savedEnv.g2]]) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  console.warn = savedWarn; console.error = savedErr;
});

async function load(handler, extra = {}) {
  const transport = makeTransport(handler);
  const client = loadClient(transport);
  const clock = fakeClock();
  const run = () => client.loadRepoFiles('o', 'r', 'HEAD', 'glc_' + 'a'.repeat(64), { readDeps: { sleep: clock.sleep, now: clock.now, ...extra } });
  return { transport, clock, run };
}

describe('file reads', () => {
  it('429 then 200: the content is used and nothing is unread', async () => {
    const { run, clock, transport } = await load((p, n) => {
      if (p === TREE_PATH) return { status: 200, body: TREE };
      if (p === file('b.js') && n === 1) return { status: 429, headers: { 'retry-after': '2' } };
      return ok(p.split('/contents/')[1]);
    });
    const r = await run();
    assert.deepStrictEqual(r.fileContents.map((f) => f.path).sort(), ['a.js', 'b.js', 'c.js']);
    assert.strictEqual(r.readCoverage.unread, 0);
    assert.strictEqual(transport.stats.calls[file('b.js')], 2);
    assert.ok(clock.sleeps.includes(2000), `Retry-After 2s honoured, saw ${clock.sleeps}`);
  });

  it('429 on every attempt: counted unread with its status, warning says not a full scan', async () => {
    const { run, transport } = await load((p) => {
      if (p === TREE_PATH) return { status: 200, body: TREE };
      if (p === file('b.js')) return { status: 429 };
      return ok(p.split('/contents/')[1]);
    });
    const r = await run();
    assert.deepStrictEqual(r.fileContents.map((f) => f.path).sort(), ['a.js', 'c.js']);
    assert.strictEqual(r.readCoverage.unread, 1);
    assert.strictEqual(r.readCoverage.intended, 3);
    assert.deepStrictEqual(r.readCoverage.statuses, { 429: 1 });
    assert.deepStrictEqual(r.readCoverage.unreadPaths, ['b.js']);
    assert.strictEqual(transport.stats.calls[file('b.js')], hostRead.READ_POLICY.maxAttempts);
    assert.match(r.warning, /1 of 3 files could not be read.*429 x1.*not a full scan/);
  });

  it('5xx every attempt is unread too; a network error is unread with status "network"', async () => {
    const a = await load((p) => (p === TREE_PATH ? { status: 200, body: TREE } : p === file('a.js') ? { status: 503 } : ok(p)));
    assert.deepStrictEqual((await a.run()).readCoverage.statuses, { 503: 1 });
    assert.deepStrictEqual(hostRead.makeCoverage().result().statuses, {});
    const cov = hostRead.makeCoverage();
    cov.fail('x', null);
    assert.deepStrictEqual(cov.result().statuses, { network: 1 });
  });

  it('control: a real 404 is an absent file, not an unread one', async () => {
    const { run, transport } = await load((p) => {
      if (p === TREE_PATH) return { status: 200, body: TREE };
      if (p === file('b.js')) return { status: 404 };
      return ok(p.split('/contents/')[1]);
    });
    const r = await run();
    assert.deepStrictEqual(r.fileContents.map((f) => f.path).sort(), ['a.js', 'c.js']);
    assert.strictEqual(r.readCoverage.unread, 0);
    assert.strictEqual(transport.stats.calls[file('b.js')], 1, 'a 404 is final, never retried');
  });

  it('a Retry-After far past the cap is capped', async () => {
    const { run, clock } = await load((p, n) => {
      if (p === TREE_PATH) return { status: 200, body: TREE };
      if (p === file('a.js') && n === 1) return { status: 429, headers: { 'retry-after': '3600' } };
      return ok(p.split('/contents/')[1]);
    });
    await run();
    assert.ok(clock.sleeps.length > 0);
    assert.ok(Math.max(...clock.sleeps) <= hostRead.READ_POLICY.maxWaitMs, `saw ${clock.sleeps}`);
    assert.ok(clock.sleeps.includes(hostRead.READ_POLICY.maxWaitMs));
  });

  it('never more reads in flight than the concurrency cap', async () => {
    const many = { tree: Array.from({ length: 30 }, (_, i) => ({ path: `f${i}.js`, type: 'blob' })) };
    const { run, transport } = await load((p) => (p === TREE_PATH ? { status: 200, body: many } : ok(p)), { policy: { concurrency: 3 } });
    const r = await run();
    assert.strictEqual(r.fileContents.length, 30);
    assert.ok(transport.stats.maxInFlight <= 3, `in flight ${transport.stats.maxInFlight}`);
    assert.ok(transport.stats.maxInFlight >= 2, 'the cap is a ceiling, reads still overlap');
  });
});

describe('tree listing', () => {
  it('429 on every attempt: the load fails (never an empty repo) and reads as a rate limit', async () => {
    const { run } = await load((p) => (p === TREE_PATH ? { status: 429 } : ok(p)));
    await assert.rejects(run(), (err) => {
      assert.match(err.message, /HTTP 429 after 4 attempts/);
      assert.strictEqual(require(path.join(ROOT, 'website/app/lib/scan-error.js')).classifyRepoReadFailure(err.message), 'rate-limit');
      return true;
    });
  });

  it('control: 429 once then 200 loads the whole tree', async () => {
    const { run } = await load((p, n) => (p === TREE_PATH ? (n === 1 ? { status: 429 } : { status: 200, body: TREE }) : ok(p)));
    assert.strictEqual((await run()).fileContents.length, 3);
  });
});

describe('host-read primitives', () => {
  it('parseRetryAfter reads seconds and HTTP dates, and rejects junk', () => {
    assert.strictEqual(hostRead.parseRetryAfter('7', 0), 7000);
    assert.strictEqual(hostRead.parseRetryAfter(new Date(5000).toUTCString(), 1000), 4000);
    assert.strictEqual(hostRead.parseRetryAfter('soon', 0), null);
    assert.strictEqual(hostRead.parseRetryAfter(undefined, 0), null);
  });

  it('total wait per read is bounded: Retry-After 15s on every attempt ends unreadable after 2 waits', async () => {
    const sleeps = [];
    let calls = 0;
    const r = await hostRead.readWithRetry(async () => { calls++; return { status: 429, headers: { 'retry-after': '15' } }; }, { sleep: async (ms) => { sleeps.push(ms); } });
    assert.strictEqual(r.kind, 'unreadable');
    assert.strictEqual(r.status, 429);
    assert.deepStrictEqual(sleeps, [15000, 15000]);
    assert.strictEqual(calls, 3);
  });

  it('a low X-RateLimit-Remaining pauses the pacer; a healthy one does not', async () => {
    const holds = [];
    const call = (remaining) => hostRead.readWithRetry(async () => ({ status: 200, headers: { 'x-ratelimit-remaining': remaining } }), { onThrottle: (ms) => holds.push(ms) });
    await call('300');
    assert.deepStrictEqual(holds, []);
    await call('12');
    assert.deepStrictEqual(holds, [hostRead.READ_POLICY.lowRemainingHoldMs]);
  });

  it('the pacer spaces request starts by the minimum interval', async () => {
    const sleeps = [];
    const p = hostRead.makePacer({ minIntervalMs: 150, now: () => 10, sleep: async (ms) => { sleeps.push(ms); } });
    await p.acquire(); await p.acquire(); await p.acquire();
    assert.deepStrictEqual(sleeps, [150, 300]);
  });
});

describe('verdict: any intended file unread is `error`, never a pass', () => {
  const base = { status: 'complete', modules: [{ name: 'm', status: 'passed' }], totalIssues: 0, engineMeta: { gateStatus: 'PASSED' } };
  const gh = require(path.join(ROOT, 'website/app/lib/github-callback.js'));
  const gl = require(path.join(ROOT, 'website/app/lib/gluecron-callback.js'));
  const some = { ...base, readCoverage: { intended: 200, unread: 71, statuses: { 429: 71 }, unreadPaths: [] } };
  const none = { ...base, readCoverage: { intended: 5, unread: 5, statuses: { 429: 5 }, unreadPaths: [] } };

  it('some files unread: state error in every mode, sentence names count and status, no grade', () => {
    for (const mode of ['strict', 'advisory', 'admin']) {
      const v = verdict.computeGateVerdict(some, mode);
      assert.strictEqual(v.state, 'error', mode);
      assert.strictEqual(v.partial, 'PARTIAL');
      assert.match(v.reason, /71 of 200 files could not be read from the git host \(HTTP 429 x71\).*not a pass/);
    }
    assert.strictEqual(verdict.scoreForStorage(some), null);
    assert.strictEqual(verdict.partialSummaryOf(some).status, 'PARTIAL');
  });

  it('both hosts post error: the Gluecron payload status and the GitHub commit state', () => {
    const p = gl.buildGluecronPayload({ repository: 'o/r', sha: 'a'.repeat(40), scanResult: some });
    assert.strictEqual(p.status, 'error');
    assert.match(p.summary, /71 of 200 files could not be read/);
    assert.strictEqual(gh.toCommitState(some, 'strict'), 'error');
    assert.match(gh.buildDescription(some, 'strict'), /71 of 200 files could not be read/);
    assert.strictEqual(gl.buildGluecronPayload({ repository: 'o/r', sha: 'a'.repeat(40), scanResult: none }).status, 'error');
    assert.strictEqual(verdict.computeGateVerdict(none, 'strict').state, 'error');
    assert.match(verdict.computeGateVerdict(none, 'strict').reason, /none of 5 files could be read/);
  });

  it('control: nothing unread is exactly the old verdict (passed)', () => {
    for (const rc of [undefined, null, { intended: 200, unread: 0, statuses: {}, unreadPaths: [] }]) {
      const r = { ...base, readCoverage: rc };
      assert.strictEqual(verdict.computeGateVerdict(r, 'strict').state, 'success');
      assert.strictEqual(verdict.computeGateVerdict(r, 'strict').partial, null);
      assert.strictEqual(verdict.scoreForStorage(r), 100);
      assert.strictEqual(gl.buildGluecronPayload({ repository: 'o/r', sha: 'a'.repeat(40), scanResult: r }).status, 'passed');
    }
  });

  it('control: truncated by the maxBlobReads cap only (declared, not a read failure) is unchanged', () => {
    const r = { ...base, coverageTruncated: true, filesAnalysed: 200, filesInRepo: 5000, readCoverage: null };
    assert.strictEqual(verdict.computeGateVerdict(r, 'strict').state, 'success');
    assert.strictEqual(gl.buildGluecronPayload({ repository: 'o/r', sha: 'a'.repeat(40), scanResult: r }).status, 'passed');
  });

  it('the PR comment says unread files even when a crash line is present (both)', () => {
    const r = { ...some, modules: [{ name: 'a', status: 'passed' }, { name: 'b', status: 'failed', crashed: 'boom' }] };
    const lines = gh.notCheckedLines(r, r.modules).join('\n');
    assert.match(lines, /71 of 200 files could not be read/);
    assert.match(lines, /Did not complete/);
  });

  it('a result carrying readCoverage passes the isolated-worker schema', () => {
    const { validateScanResult } = require(path.join(ROOT, 'website/app/lib/scan-result-schema.js'));
    const out = validateScanResult({ ...some, totalModules: 1, completedModules: 1, totalFixed: 0, duration: 1 });
    assert.strictEqual(out.ok, true, JSON.stringify(out));
  });
});
