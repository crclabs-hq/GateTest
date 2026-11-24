'use strict';
/**
 * The admin header's "vs main" read goes to MERJAX (the code of record), never the
 * frozen GitHub mirror (the header read "cannot tell — the compare API answered 401").
 * Control pair: identical / behind N read; a refused token, a timeout, no token and
 * a hung answer each say "not read" with the real reason.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const WEB = path.join(__dirname, '..', 'website');
const TS = path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js');
const DEPLOYED = 'a'.repeat(40);

function load(token) {
  const file = path.join(WEB, 'app/lib/admin-build-status.ts');
  const { outputText } = require(TS).transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: 1, target: 7, esModuleInterop: true },
    fileName: file,
  });
  const mocks = {
    '@/app/lib/engine-build': { buildStamp: () => ({ version: '1', commit: DEPLOYED, builtAt: new Date().toISOString() }) },
    '@/app/lib/git-host-config': { merjaxEnv: () => token, gitHostBaseUrl: () => 'https://merjax.test' },
  };
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  const real = m.require.bind(m);
  m.require = (id) => (id in mocks ? mocks[id] : real(id));
  m._compile(outputText, file);
  return m.exports;
}

async function read(fetchStub, token = 'tok') {
  const realFetch = global.fetch;
  global.fetch = fetchStub;
  try {
    return (await load(token).getBuildStatus()).main;
  } finally {
    global.fetch = realFetch;
  }
}
const list = (...shas) => async () => ({ ok: true, status: 200, json: async () => shas.map((sha) => ({ sha })) });

describe('admin main compare reads Merjax', () => {
  it('asks the Merjax commits listing with the read token, never api.github.com', async () => {
    let seen;
    await read(async (url, init) => { seen = { url, auth: init.headers.Authorization }; return list(DEPLOYED)(); });
    assert.equal(seen.url, 'https://merjax.test/api/v2/repos/ccantynz/gatetest/commits?ref=main&limit=100');
    assert.equal(seen.auth, 'Bearer tok');
    assert.ok(!/github\.com/.test(fs.readFileSync(path.join(WEB, 'app/lib/admin-build-status.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')));
  });
  it('identical when main head is the deployed commit', async () => {
    const m = await read(list(DEPLOYED, 'b'.repeat(40)));
    assert.deepEqual([m.status, m.behindBy, m.checked, m.commit], ['identical', 0, true, DEPLOYED]);
  });
  it('behind N when the deployed commit is N back in main', async () => {
    const m = await read(list('c'.repeat(40), 'd'.repeat(40), DEPLOYED));
    assert.deepEqual([m.status, m.behindBy, m.checked], ['behind', 2, true]);
  });
  it('a deployed commit outside main\'s page is diverged with the count not read', async () => {
    const m = await read(list('c'.repeat(40)));
    assert.equal(m.status, 'diverged');
    assert.equal(m.behindBy, null);
    assert.match(m.reason, /count not read/);
  });
  it('a 401 says the git host refused the read token', async () => {
    const m = await read(async () => ({ ok: false, status: 401, json: async () => ({}) }));
    assert.equal(m.checked, false);
    assert.equal(m.reason, 'not read: the git host refused the read token');
  });
  it('a timeout says the git host did not answer', async () => {
    const m = await read(async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; });
    assert.equal(m.checked, false);
    assert.match(m.reason, /^not read: the git host did not answer within \d+ ms$/);
  });
  it('no token configured is not read and makes no request', async () => {
    let called = false;
    const m = await read(async () => { called = true; return list(DEPLOYED)(); }, '');
    assert.equal(called, false);
    assert.equal(m.checked, false);
    assert.match(m.reason, /no git host read token is configured/);
  });
  it('any other status is reported with its number', async () => {
    const m = await read(async () => ({ ok: false, status: 502, json: async () => ({}) }));
    assert.equal(m.reason, 'not read: the git host answered 502');
  });
});
