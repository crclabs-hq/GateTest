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
  const stats = { calls: {}, fullPaths: [], inFlight: 0, maxInFlight: 0 };
  return {
    stats,
    request(opts, cb) {
      const req = new EventEmitter();
      req.write = () => {};
      req.setTimeout = () => {};
      req.destroy = () => {};
      req.end = () => {
        stats.fullPaths.push(opts.path);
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
          res.emit('data', Buffer.from(r.raw !== undefined ? r.raw : JSON.stringify(r.body || {})));
          stats.inFlight--;
          res.emit('end');
        });
      };
      return req;
    },
  };
}

function loadClient(transport) {
  global.__GT_SNAPSHOT_CALLS__ = 0;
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
  const notFound = async () => { global.__GT_SNAPSHOT_CALLS__++; throw Object.assign(new Error('public archive for o/r not found (404)'), { httpStatus: 404 }); };
  // The host's own archive is the first rung of a Gluecron-hosted load; here it is unavailable, so the per-file path under test runs.
  const archiveGone = async () => { throw Object.assign(new Error('git-host archive 404'), { httpStatus: 404 }); };
  global.__GT_MOCK_REPO_SNAPSHOT__ = { fetchPublicRepoSnapshot: notFound, fetchPublicGitlabSnapshot: notFound, fetchGluecronArchiveSnapshot: archiveGone };
  const mod = new Module(SRC_PATH, module);
  mod.filename = SRC_PATH;
  mod.paths = Module._nodeModulePaths(path.dirname(SRC_PATH));
  mod._compile(patched, SRC_PATH);
  return mod.exports;
}

const crypto = require('node:crypto');
/** A contents body built from real bytes: size and the git blob sha are computed, not typed. */
function gitBlob(text) {
  const bytes = Buffer.from(text);
  return { size: bytes.length, sha: crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'), encoding: 'base64', content: bytes.toString('base64') };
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
  const run = () => client.loadRepoFiles('o', 'r', 'HEAD', 'glc_' + 'a'.repeat(64), { host: 'gluecron', readDeps: { sleep: clock.sleep, now: clock.now, ...extra } });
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

  it('404 on a path the tree listed is NOT proof of absence: unread "404-listed", not retried', async () => {
    const { run, transport } = await load((p) => {
      if (p === TREE_PATH) return { status: 200, body: TREE };
      if (p === file('b.js')) return { status: 404, body: { error: 'File not found' } };
      return ok(p.split('/contents/')[1]);
    });
    const r = await run();
    assert.deepStrictEqual(r.fileContents.map((f) => f.path).sort(), ['a.js', 'c.js']);
    assert.deepStrictEqual(r.readCoverage.statuses, { '404-listed': 1 });
    assert.strictEqual(transport.stats.calls[file('b.js')], 1, 'a 404 is final, never retried');
  });

  it('control: a path that did NOT come from the tree listing may be absent on a 404', async () => {
    const transport = makeTransport(() => ({ status: 404, body: { error: 'File not found' } }));
    const client = loadClient(transport);
    const read = await client.readBlob('o', 'r', 'nope.js', 'HEAD', 'glc_' + 'a'.repeat(64), { host: 'gluecron', sleep: async () => {} });
    assert.strictEqual(read.state, 'absent');
  });

  it('413 (over 10 MiB): unread with its own status, not retried', async () => {
    const { run, transport } = await load((p) => {
      if (p === TREE_PATH) return { status: 200, body: TREE };
      if (p === file('b.js')) return { status: 413, body: { error: 'File too large' } };
      return ok(p.split('/contents/')[1]);
    });
    const r = await run();
    assert.deepStrictEqual(r.readCoverage.statuses, { 413: 1 });
    assert.strictEqual(transport.stats.calls[file('b.js')], 1);
  });

  it('the reader always sends encoding=base64 and a ref, on every contents request', async () => {
    const { run, transport } = await load((p) => (p === TREE_PATH ? { status: 200, body: TREE } : ok(p.split('/contents/')[1])));
    await run();
    const reads = transport.stats.fullPaths.filter((x) => x.includes('/contents/'));
    assert.strictEqual(reads.length, 3);
    for (const x of reads) assert.match(x, /[?&]encoding=base64(&|$)/, x);
  });

  it('integrity: decoded size or git blob sha not matching the response is 200-invalid (real bytes, computed sha)', async () => {
    const good = gitBlob('console.log("hello");\n');
    for (const [name, body] of [
      ['size mismatch', { ...good, size: good.size + 1 }],
      ['sha mismatch', { ...good, sha: 'f'.repeat(40) }],
      ['content swapped for other valid base64', { ...good, content: Buffer.from('console.log("other");\n').toString('base64') }],
    ]) {
      const { run } = await load((p) => {
        if (p === TREE_PATH) return { status: 200, body: TREE };
        if (p === file('b.js')) return { status: 200, body };
        return ok(p.split('/contents/')[1]);
      });
      assert.deepStrictEqual((await run()).readCoverage.statuses, { '200-invalid': 1 }, name);
    }
  });

  it('control: matching size and sha is read, and a 0-byte file with size 0 is read-empty', async () => {
    const good = gitBlob('console.log("hello");\n');
    const empty = gitBlob('');
    const { run } = await load((p) => {
      if (p === TREE_PATH) return { status: 200, body: TREE };
      if (p === file('b.js')) return { status: 200, body: good };
      if (p === file('a.js')) return { status: 200, body: empty };
      return ok(p.split('/contents/')[1]);
    });
    const r = await run();
    assert.strictEqual(r.readCoverage.unread, 0);
    assert.strictEqual(r.fileContents.find((f) => f.path === 'b.js').content, 'console.log("hello");\n');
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

describe('a 200 that is not usable content is unreadable, never absent (reviewer case 1)', () => {
  const cases = [
    ['non-JSON body (proxy HTML)', { status: 200, raw: '<html>gateway</html>' }],
    ['truncated JSON', { status: 200, raw: '{"content":"QQ==","enc' }],
    ['JSON lacking content', { status: 200, body: { path: 'b.js' } }],
    ['encoding other than base64', { status: 200, body: { content: 'plain', encoding: 'none' } }],
  ];
  for (const [name, reply] of cases) {
    it(name, async () => {
      const { run, transport } = await load((p) => {
        if (p === TREE_PATH) return { status: 200, body: TREE };
        if (p === file('b.js')) return reply;
        return ok(p.split('/contents/')[1]);
      });
      const r = await run();
      assert.deepStrictEqual(r.fileContents.map((f) => f.path).sort(), ['a.js', 'c.js']);
      assert.strictEqual(r.readCoverage.unread, 1);
      assert.deepStrictEqual(r.readCoverage.statuses, { '200-invalid': 1 });
      assert.strictEqual(transport.stats.calls[file('b.js')], 1, 'a 200 is not retried');
      const v = verdict.computeGateVerdict({ status: 'complete', modules: [{ name: 'm' }], totalIssues: 0, engineMeta: { gateStatus: 'PASSED' }, readCoverage: r.readCoverage }, 'strict');
      assert.strictEqual(v.state, 'error');
    });
  }

  it('control: a 0-byte file (content "" + base64) is a READ, not unread, and not malformed', async () => {
    const { run } = await load((p) => {
      if (p === TREE_PATH) return { status: 200, body: TREE };
      if (p === file('b.js')) return { status: 200, body: { content: '', encoding: 'base64' } };
      return ok(p.split('/contents/')[1]);
    });
    const r = await run();
    assert.strictEqual(r.readCoverage.unread, 0);
    assert.strictEqual(r.readCoverage.intended, 3);
    assert.deepStrictEqual(r.fileContents.map((f) => f.path).sort(), ['a.js', 'c.js'], 'an empty file has nothing to analyse and is not handed to the engine');
  });
});

describe('the deadline bounds the load (reviewer case 3)', () => {
  it('past the deadline nothing is requested (the tree is not even read)', async () => {
    const { run, transport } = await load((p) => (p === TREE_PATH ? { status: 200, body: TREE } : ok(p)), { deadlineMs: 1 });
    // fake now() is far past deadlineMs 1: the tree itself is not read
    await assert.rejects(run());
    assert.strictEqual(Object.keys(transport.stats.calls).length, 0);
  });

  it('a request that hangs is abandoned at the deadline, and is not retried past it', async () => {
    let calls = 0;
    const t0 = 5000;
    const r = await hostRead.readWithRetry(() => { calls++; return new Promise(() => {}); }, { deadlineMs: t0 + 20, now: () => (calls === 0 ? t0 : t0 + 100), sleep: async () => {} });
    assert.strictEqual(r.kind, 'unreadable');
    assert.strictEqual(r.status, 'deadline');
    assert.strictEqual(calls, 1);
  });

  // The base-commit load skip is behavioural: tests/hosted-base-load-skip.test.js.
});

describe('strict base64 (reviewer: Buffer.from is lenient)', () => {
  const garbled = ['!!@@##', 'QQ=', 'QUJD_w==', 'QUJD-w==', 'QU JD', 'QQ==QQ==', 'abc'];
  for (const bad of garbled.filter((g) => g !== 'QU JD')) {
    it(`Gluecron branch: content ${JSON.stringify(bad)} is 200-invalid, not an empty file`, async () => {
      const { run } = await load((p) => {
        if (p === TREE_PATH) return { status: 200, body: TREE };
        if (p === file('b.js')) return { status: 200, body: { content: bad, encoding: 'base64' } };
        return ok(p.split('/contents/')[1]);
      });
      const r = await run();
      assert.deepStrictEqual(r.readCoverage.statuses, { '200-invalid': 1 });
    });
  }

  it('valid base64 text with an encoding other than "base64" is unusable, not decoded', async () => {
    const { run } = await load((p) => {
      if (p === TREE_PATH) return { status: 200, body: TREE };
      if (p === file('b.js')) return { status: 200, body: { content: b64('real text'), encoding: 'utf-8' } };
      return ok(p.split('/contents/')[1]);
    });
    assert.deepStrictEqual((await run()).readCoverage.statuses, { '200-invalid': 1 });
  });

  it('control: padded standard base64 with newlines every 60 chars (GitHub style) decodes', async () => {
    const text = 'x'.repeat(200);
    const wrapped = b64(text).replace(/(.{60})/g, '$1\n');
    const { run } = await load((p) => {
      if (p === TREE_PATH) return { status: 200, body: TREE };
      if (p === file('b.js')) return { status: 200, body: { content: wrapped, encoding: 'base64' } };
      return ok(p.split('/contents/')[1]);
    });
    const r = await run();
    assert.strictEqual(r.readCoverage.unread, 0);
    assert.strictEqual(r.fileContents.find((f) => f.path === 'b.js').content, text);
  });

  it('GitHub branch: the same garbled body is 200-invalid', async () => {
    const savedFetch = global.fetch;
    global.fetch = async (url) => {
      const u = String(url);
      if (u.startsWith('https://raw.githubusercontent.com/')) return { ok: false, status: 404, headers: { get: () => null }, text: async () => '' };
      const body = u.includes('/contents/') ? { content: '!!@@##', encoding: 'base64' } : {};
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => body, text: async () => '' };
    };
    try {
      const client = loadClient(makeTransport(() => ({ status: 404 })));
      // the GitHub rungs are exercised through the exported blob reader
      const read = await client.readBlob('o', 'r', 'b.js', 'HEAD', 'ghp_' + 'b'.repeat(36), { host: 'github', sleep: async () => {} });
      assert.strictEqual(read.state, 'unreadable');
      assert.strictEqual(read.status, '200-invalid');
    } finally { global.fetch = savedFetch; }
  });
});

describe('a Gluecron-hosted repo makes no request to any GitHub host', () => {
  async function githubTraffic(handler) {
    const savedFetch = global.fetch;
    const urls = [];
    global.fetch = async (url) => { urls.push(String(url)); throw new Error('no GitHub request is allowed'); };
    try {
      const { run } = await load(handler);
      let outcome;
      try { outcome = { ok: await run() }; } catch (err) { outcome = { err }; }
      return { urls, snapshotCalls: global.__GT_SNAPSHOT_CALLS__, outcome };
    } finally { global.fetch = savedFetch; }
  }

  it('clean load: zero GitHub fetches, zero snapshot (archive) attempts', async () => {
    const t = await githubTraffic((p) => (p === TREE_PATH ? { status: 200, body: TREE } : ok(p.split('/contents/')[1])));
    assert.deepStrictEqual(t.urls, []);
    assert.strictEqual(t.snapshotCalls, 0);
    assert.strictEqual(t.outcome.ok.fileContents.length, 3);
  });

  it('file refused on every attempt: zero GitHub traffic, the file is unread', async () => {
    const t = await githubTraffic((p) => (p === TREE_PATH ? { status: 200, body: TREE } : p === file('b.js') ? { status: 429 } : ok(p.split('/contents/')[1])));
    assert.deepStrictEqual(t.urls, []);
    assert.strictEqual(t.snapshotCalls, 0);
    assert.deepStrictEqual(t.outcome.ok.readCoverage.statuses, { 429: 1 });
  });

  it('tree refused: zero GitHub traffic, the load fails as a rate limit, not "not found"', async () => {
    const t = await githubTraffic((p) => (p === TREE_PATH ? { status: 429 } : ok(p)));
    assert.deepStrictEqual(t.urls, []);
    assert.strictEqual(t.snapshotCalls, 0);
    assert.strictEqual(t.outcome.err.kind, 'host_error');
    assert.strictEqual(t.outcome.err.httpStatus, 429);
    assert.match(t.outcome.err.message, /HTTP 429/);
  });

  it('Gluecron answers 404 for tree AND repo metadata: repository not found, said by Gluecron (main\'s recovery probe), no GitHub request', async () => {
    const savedFetch = global.fetch;
    global.fetch = async () => { throw new Error('no GitHub request is allowed'); };
    try {
      const client = loadClient(makeTransport(() => ({ status: 404, body: { error: 'Not found' } })));
      await assert.rejects(client.loadRepoFiles('o', 'r', 'HEAD', 'glc_' + 'a'.repeat(64), { host: 'gluecron', readDeps: { sleep: async () => {} } }), (e) => client.isRepoNotFound(e));
    } finally { global.fetch = savedFetch; }
  });

  it('Gluecron answers 404 for the tree but the repo metadata reads: tree refused (typed), not "not found"', async () => {
    const savedFetch = global.fetch;
    global.fetch = async () => { throw new Error('no GitHub request is allowed'); };
    try {
      const client = loadClient(makeTransport((p) => (p === TREE_PATH ? { status: 404 } : { status: 200, body: {} })));
      await assert.rejects(client.loadRepoFiles('o', 'r', 'HEAD', 'glc_' + 'a'.repeat(64), { host: 'gluecron', readDeps: { sleep: async () => {} } }), (e) => client.isGitHostReadError(e) && e.kind === 'tree_refused');
    } finally { global.fetch = savedFetch; }
  });

  it('control: a GitHub-hosted load still tries the GitHub archive first (unchanged)', async () => {
    const savedFetch = global.fetch;
    global.fetch = async () => ({ ok: false, status: 404, headers: { get: () => null }, json: async () => ({}), text: async () => '' });
    try {
      const client = loadClient(makeTransport(() => ({ status: 404 })));
      await assert.rejects(client.loadRepoFiles('o', 'r', 'HEAD', 'ghp_' + 'b'.repeat(36), { host: 'github', readDeps: { sleep: async () => {} } }));
      assert.ok(global.__GT_SNAPSHOT_CALLS__ >= 1, 'archive attempted for a GitHub-hosted repo');
    } finally { global.fetch = savedFetch; }
  });
});

describe('tree listing', () => {
  const entries = (n) => ({ tree: Array.from({ length: n }, (_, i) => ({ path: `f${i}.js`, type: 'blob' })) });
  it('exactly 50,000 entries and no truncation flag is treated as truncated; 49,999 is not', async () => {
    const transport = makeTransport(() => ({ status: 200, body: entries(50000) }));
    const client = loadClient(transport);
    const full = await client.loadRepoFiles('o', 'r', 'HEAD', 'glc_' + 'a'.repeat(64), { host: 'gluecron', maxFiles: 5, filter: () => false, readDeps: { sleep: async () => {} } });
    assert.strictEqual(full.truncated, true);
    assert.match(full.warning, /exactly 50000 entries, the listing cap/);
    const t2 = makeTransport(() => ({ status: 200, body: entries(49999) }));
    const under = await loadClient(t2).loadRepoFiles('o', 'r', 'HEAD', 'glc_' + 'a'.repeat(64), { host: 'gluecron', maxFiles: 5, filter: () => false, readDeps: { sleep: async () => {} } });
    assert.strictEqual(under.truncated, false);
  });

  it('429 on every attempt: the load fails (never an empty repo) and reads as a rate limit', async () => {
    const { run } = await load((p) => (p === TREE_PATH ? { status: 429 } : ok(p)));
    await assert.rejects(run(), (err) => {
      assert.strictEqual(err.kind, 'host_error');
      assert.strictEqual(err.httpStatus, 429);
      assert.match(err.message, /HTTP 429 \(after 4 attempts\)/);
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
