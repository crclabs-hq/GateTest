'use strict';
/**
 * The medic and the fix flow state their host and treat a refused read as
 * unreadable. Medic: Gluecron only (the merge gate runs there), so resolveRepoAuth
 * and fetchBlob get host "gluecron" and a read that returns "" never becomes a
 * proposal. Fix route: the URL's parsed host reaches resolveRepoAuth, readBlob and
 * the workspace hydrator, and a file the host refused stops with a clear error and
 * is never treated as "" (no fix built, nothing written over the real file).
 * The watches tick scans a GitHub target through /api/scan/run, whose cut verdict
 * it records as "unknown", not "healthy".
 */
const { describe, it, afterEach, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { resolveHost, readSource, MEDIC_HOST } = require('../website/app/lib/medic/propose');
const { sourceReadProblem } = require('../website/app/lib/fix-source-read');
const { loadRecordingClient, setHostEnv, fastClient } = require('./helpers/recording-host-client');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('medic: host "gluecron" is stated on every read', () => {
  const repoCfg = { owner: 'ccantynz', repo: 'gatetest' };
  function client(blob) {
    const calls = [];
    return {
      calls,
      resolveRepoAuth: async (...a) => { calls.push(['resolveRepoAuth', ...a]); return { token: 'glc_fixture_not_a_token', source: 'gluecron' }; }, // gluecron:allow-secret
      resolveBaseBranchSha: async () => ({ sha: 'a'.repeat(40), defaultBranch: 'main' }),
      fetchBlob: async (...a) => { calls.push(['fetchBlob', ...a]); return blob; },
    };
  }
  it('resolveRepoAuth gets { host: "gluecron" }; fetchBlob gets "gluecron" as its host', async () => {
    const c = client('const a = 1;\n');
    const host = await resolveHost({ gluecron: c }, repoCfg);
    assert.equal(host.ok, true);
    const src = await readSource(host, repoCfg, { ok: true, path: 'src/a.js' });
    assert.equal(src.ok, true);
    assert.equal(MEDIC_HOST, 'gluecron');
    assert.deepEqual(c.calls[0].slice(0, 3), ['resolveRepoAuth', 'ccantynz', 'gatetest']);
    assert.deepEqual(c.calls[0][3], { host: 'gluecron' });
    assert.equal(c.calls[1][0], 'fetchBlob');
    assert.equal(c.calls[1][c.calls[1].length - 1], 'gluecron');
  });
  it('a read that comes back "" (refused or missing) is not a source: no proposal is built from it', async () => {
    const c = client('');
    const host = await resolveHost({ gluecron: c }, repoCfg);
    const src = await readSource(host, repoCfg, { ok: true, path: 'src/a.js' });
    assert.equal(src.ok, false);
    assert.match(src.reason, /file not readable at src\/a\.js/);
  });
  it('the main-red probe states the same host (pin)', () => {
    assert.match(read('website/app/lib/medic/cases.js'), /client\.resolveRepoAuth\(repoCfg\.owner, repoCfg\.repo, \{ host: MEDIC_HOST \}\)/);
  });
});

describe('fix route: an unreadable file stops the fix with a clear error', () => {
  it('sourceReadProblem: refused, absent and empty are each a sentence; a readable file is null', () => {
    assert.match(sourceReadProblem('a.js', { state: 'unreadable', content: '', status: 429 }), /Could not read a\.js from the git host \(HTTP 429\) - not checked, no fix was built from it/);
    assert.match(sourceReadProblem('a.js', { state: 'unreadable', content: '', status: null }), /Could not read a\.js from the git host - not checked/);
    assert.match(sourceReadProblem('a.js', { state: 'unreadable', content: '', status: '404-listed' }), /\(404-listed\)/);
    assert.match(sourceReadProblem('a.js', { state: 'absent', content: '', status: 404 }), /was not found on the default branch/);
    assert.match(sourceReadProblem('a.js', { state: 'ok', content: '', status: 200 }), /is empty/);
    assert.equal(sourceReadProblem('a.js', { state: 'ok', content: 'x', status: 200 }), null);
    assert.match(sourceReadProblem('a.js', undefined), /Could not read/);
  });

  describe('with the real client', () => {
    let restore; let savedFetch;
    beforeEach(() => { savedFetch = global.fetch; });
    afterEach(() => { global.fetch = savedFetch; if (restore) restore(); });
    const readFor = async (host, glcAnswer) => {
      restore = setHostEnv({ pat: true });
      const { client, log } = loadRecordingClient({ glcAnswer });
      const c = fastClient(client);
      if (host === 'github') {
        const ok = global.fetch;
        global.fetch = async (u) => (/\/contents\/|raw\.githubusercontent/.test(String(u)) && glcAnswer ? { ok: false, status: 429, headers: { get: () => null }, json: async () => ({}), text: async () => '' } : ok(u));
      }
      const r = await c.readBlob('o', 'r', 'src/a.js', '', 'tok', { host });
      return { r, log };
    };
    it('Gluecron file refused (429), GitHub PAT configured: unreadable, the sentence, zero GitHub requests', async () => {
      const { r, log } = await readFor('gluecron', (p) => (p.includes('/contents/') ? 429 : 200));
      assert.equal(r.state, 'unreadable');
      assert.equal(r.content, '');
      assert.match(sourceReadProblem('src/a.js', r), /HTTP 429/);
      assert.deepEqual(log.github, []);
      assert.ok(log.gluecron.length >= 1);
    });
    it('GitHub file refused (429): unreadable, zero Gluecron requests', async () => {
      const { r, log } = await readFor('github', () => 200);
      assert.equal(r.state, 'unreadable');
      assert.match(sourceReadProblem('src/a.js', r), /Could not read src\/a\.js/);
      assert.deepEqual(log.gluecron, []);
    });
    it('control: a readable file is used as it is, on either host', async () => {
      const g = await readFor('gluecron');
      assert.equal(g.r.state, 'ok');
      assert.equal(sourceReadProblem('src/a.js', g.r), null);
      assert.deepEqual(g.log.github, []);
      const h = await readFor('github');
      assert.equal(h.r.state, 'ok');
      assert.deepEqual(h.log.gluecron, []);
    });
  });

  describe('the route wiring (pins)', () => {
    const src = read('website/app/api/scan/fix/route.ts');
    it('no fetchBlob (which returns "" for a refused read) remains in the route', () => {
      assert.doesNotMatch(src, /\bfetchBlob\b/);
    });
    it('the host is the URL\'s parsed host and reaches auth, both file reads, the tree and the hydrator', () => {
      assert.match(src, /const parsedRepo = parseHostedRepoUrl\(repoUrl\);/);
      assert.match(src, /const \{ host, owner, repo \} = parsedRepo;/);
      assert.match(src, /resolveRepoAuth\(owner, repo, \{ host \}\)/);
      assert.equal((src.match(/readBlob\(owner, repo, filePath, "", token, \{ host \}\)/g) || []).length, 2);
      assert.match(src, /fetchTree: \(o, r, ref, t\) => fetchTree\(o, r, ref, t, \{ host \}\)/);
      assert.match(src, /readBlob: \(o, r, p, ref, t\) => readBlob\(o, r, p, ref, t, \{ host \}\)/);
    });
    it('both reads stop on a problem before any model call: the problem is pushed to errors and the file returns', () => {
      assert.equal((src.match(/sourceReadProblem\(filePath, /g) || []).length, 2);
      assert.match(src, /errors\.push\(cveProblem\);\s+return;/);
      assert.match(src, /errors\.push\(sourceProblem\);\s+return;/);
    });
  });
});

describe('watches tick: a cut or unread scan is recorded as unknown, never healthy', () => {
  // main moved the tick scan and fix calls into watch-tick-calls.js.
  const src = read('website/app/lib/watch-tick-calls.js');
  it('the watch scans an explicit GitHub URL through /api/scan/run and maps checked partial / not_checked to "unknown"', () => {
    assert.match(src, /repoUrl: `https:\/\/github\.com\/\$\{target\}`, tier: 'quick'/);
    assert.match(src, /data\.checked === 'partial' \|\| data\.checked === 'not_checked'/);
    assert.match(src, /cutRun \? 'unknown' : 'healthy'/);
  });
  it('/api/scan/run feeds the loader\'s unread tally into checked', () => {
    const run = read('website/app/api/scan/run/route.ts');
    assert.match(run, /readCoverage: loaded\.readCoverage && loaded\.readCoverage\.unread > 0 \? loaded\.readCoverage : null/);
  });
});
