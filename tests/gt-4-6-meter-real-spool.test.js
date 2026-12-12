'use strict';

// GT-4.6 regression: the compute meter's byte total must be taken BEFORE the engine releases the spooled
// snapshot. Production died with "snapshot spool was disposed before .gatetest.json was read" on every hosted
// scan because runScan / runGitlabScan measured file bytes after runEngineForTier had disposed the spool.
// Real runScan, real archive parser and spool, real worker tick; only the git host (a local HTTP server /
// a stubbed fetch) and the queue store are doubles.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { loadTsTree } = require('./helpers/load-ts-tree');

const SHA = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const FILES = { '.gatetest.json': '{"modules":[]}\n', 'package.json': '{"name":"r","version":"1.0.0"}\n', 'src/a.js': 'module.exports = 1;\n' };
const BASE_FILES = { ...FILES, 'src/a.js': 'module.exports = 0;\n' };
const total = (files) => Object.values(files).reduce((n, c) => n + Buffer.byteLength(c, 'utf8'), 0);

function makeTgz(dir, name, files) {
  const root = path.join(dir, name, 'repo');
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  const out = path.join(dir, `${name}.tgz`);
  const r = spawnSync('tar', ['-czf', out, '-C', path.join(dir, name), 'repo']);
  assert.equal(r.status, 0, String(r.stderr));
  return fs.readFileSync(out);
}

const ENV_KEYS = () => Object.keys(process.env).filter((k) => /^(MERJAX|GLUECRON|GITHUB|GATETEST|DATABASE|ANTHROPIC)/.test(k)); // retired-ok: compatibility env names, cleared for the test
let saved; let runScan; let headTgz; let baseTgz;

before(() => {
  const dir = makeTempDir('gt-meter-spool-');
  headTgz = makeTgz(dir, 'head', FILES);
  baseTgz = makeTgz(dir, 'base', BASE_FILES);
  saved = Object.fromEntries(ENV_KEYS().map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS()) delete process.env[k];
  process.env.GATETEST_NO_TELEMETRY = '1';
  process.env.GATETEST_AI_MODE = 'byok';
  ({ runScan } = loadTsTree('app/lib/scan-executor.ts', { './db': { getDb: () => { throw new Error('no db'); } } }));
});
after(() => {
  for (const k of ENV_KEYS()) delete process.env[k];
  Object.assign(process.env, saved);
});

const archiveHits = [];
function startMerjax() {
  const srv = http.createServer((q, s) => {
    const u = q.url.split('?')[0];
    const j = (c, b) => { s.writeHead(c, { 'content-type': 'application/json' }); s.end(JSON.stringify(b)); };
    if (/^\/api\/v2\/repos\/o\/r$/.test(u)) return j(200, { name: 'r', owner: 'o', defaultBranch: 'main', default_branch: 'main' });
    if (/archive|tarball|\.tar/.test(u)) { archiveHits.push(u.includes(BASE) ? 'base' : 'head'); s.writeHead(200, { 'content-type': 'application/gzip' }); return s.end(u.includes(BASE) ? baseTgz : headTgz); }
    return j(404, { error: 'nf' });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv)));
}

async function tickOnce(readOptions, tier) {
  const { runWorkerTick } = require('../website/app/lib/scan-worker.js');
  const real = require('../website/app/lib/scan-queue-store.js');
  const row = { id: 1, event_id: 'e1', repository: 'o/r', sha: SHA, ref: 'refs/heads/main', host: 'gluecron', attempts: 0, status: 'queued', metadata: { tier }, created_at: new Date().toISOString(), ...readOptions }; // retired-ok: the stored scan_queue host value
  let result;
  const qs = {
    ...real,
    reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
    claimNextJob: async () => { row.attempts++; row.status = 'running'; return { ...row }; },
    markDone: async (_i, r) => { row.status = 'done'; result = r; return { updated: true, stale: false }; },
    markFailed: async (_i, e, retry) => { row.status = retry ? 'queued' : 'dead'; row.err = String(e); return { updated: true, stale: false }; },
    markNotChecked: async (_i, e) => { row.status = 'not_checked'; row.err = String(e); return { updated: true, stale: false }; },
  };
  delete qs.claimNextJobOutcome;
  let scanResult;
  const run = async (...a) => { scanResult = await runScan(...a); return scanResult; };
  await runWorkerTick({ sql: async () => [], queueStore: qs, runScan: run, sendCallback: async () => ({ delivery: 'not_configured', status: 0 }) });
  return { row, result, scanResult };
}

describe('[GT-4.6] meter reads the spooled snapshot before the engine releases it', () => {
  for (const [name, extra, expected] of [
    ['Merjax push', {}, total(FILES)],
    ['Merjax pull request / base diff', { base_sha: BASE }, total(FILES)],
  ]) {
    it(`${name}: worker marks the job done in 1 attempt with bytesAnalysed = fixture total`, async () => {
      const srv = await startMerjax();
      process.env.MERJAX_BASE_URL = `http://127.0.0.1:${srv.address().port}`;
      process.env.MERJAX_API_TOKEN = `glc_${'0'.repeat(64)}`;
      const quiet = console.error; console.error = () => {};
      archiveHits.length = 0;
      try {
        const { row, scanResult } = await tickOnce(extra, 'full');
        assert.equal(row.status, 'done', `status=${row.status} err=${row.err}`);
        assert.equal(row.attempts, 1);
        assert.equal(archiveHits.includes('base'), Boolean(extra.base_sha), `archives read: ${archiveHits}`);
        assert.equal(scanResult.bytesAnalysed, expected);
        assert.equal(scanResult.filesAnalysed, Object.keys(FILES).length);
      } finally { console.error = quiet; delete process.env.MERJAX_BASE_URL; delete process.env.MERJAX_API_TOKEN; srv.close(); }
    });
  }

  it('GitLab: runScan returns complete with bytesAnalysed = fixture total', async () => {
    const realFetch = global.fetch;
    global.fetch = async () => new Response(headTgz, { status: 200, headers: { 'content-type': 'application/gzip' } });
    try {
      const r = await runScan('https://gitlab.com/o/r', 'quick', { ref: SHA });
      assert.equal(r.status, 'complete', String(r.error));
      assert.equal(r.bytesAnalysed, total(FILES));
      assert.equal(r.filesAnalysed, Object.keys(FILES).length);
    } finally { global.fetch = realFetch; }
  });
});
