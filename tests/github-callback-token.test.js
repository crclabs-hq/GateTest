'use strict';

/**
 * 2026-11-24: commit statuses and PR comments for a private repo answered 401 because the worker wrote them with the
 * box-wide PAT (dead, ROADMAP KI 112): resolveGithubToken prefers a set PAT over the App. githubCallbackToken puts the
 * job's App installation first. Harness: github-app.ts transpiled like tests/gluecron-client-archive-not-found.test.js,
 * with the two token sources injected (no network).
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'website/app/lib/github-app.ts');
const ts = require(path.join(ROOT, 'website/node_modules/typescript/lib/typescript.js'));

function loadGithubApp() {
  const { outputText } = ts.transpileModule(fs.readFileSync(SRC, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: SRC,
  });
  const mod = new Module(SRC, module);
  mod.filename = SRC;
  mod.paths = Module._nodeModulePaths(path.dirname(SRC));
  mod._compile(outputText, SRC);
  return mod.exports;
}

describe('githubCallbackToken: the job\'s installation first, the PAT only as a fallback', () => {
  it('a live installation wins over a set (dead) PAT, and the installation id is passed through', async () => {
    const { githubCallbackToken } = loadGithubApp();
    const seen = [];
    const r = await githubCallbackToken('crclabs-hq', 'gatetest-e2e', 133653881, {
      installationTokenForRepo: async (...a) => { seen.push(a); return { token: 'ghs_inst', installationId: 133653881 }; },
      resolveGithubToken: async () => ({ token: 'ghp_dead', source: 'pat' }),
    });
    assert.deepStrictEqual(seen[0], ['crclabs-hq', 'gatetest-e2e', 133653881]);
    assert.deepStrictEqual(r, { token: 'ghs_inst', source: 'app' });
  });

  it('control: with no installation the PAT / App lookup is still used (the self-hosted path)', async () => {
    const { githubCallbackToken } = loadGithubApp();
    const r = await githubCallbackToken('o', 'r', null, {
      installationTokenForRepo: async () => ({ token: null, installationId: null, error: 'not installed' }),
      resolveGithubToken: async () => ({ token: 'ghp_live', source: 'pat' }),
    });
    assert.deepStrictEqual(r, { token: 'ghp_live', source: 'pat' });
  });

  it('neither source: no token, and the reason is kept', async () => {
    const { githubCallbackToken } = loadGithubApp();
    const r = await githubCallbackToken('o', 'r', 5, {
      installationTokenForRepo: async () => ({ token: null, installationId: null, error: 'not installed' }),
      resolveGithubToken: async () => ({ token: null, source: null }),
    });
    assert.strictEqual(r.token, null);
    assert.strictEqual(r.error, 'not installed');
  });
});
