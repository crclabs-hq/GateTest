'use strict';

/**
 * Follow-up to the callback-token fix: the box-wide GITHUB_TOKEN PAT is dead (ROADMAP KI 112) and
 * resolveGithubToken / resolveRepoAuth preferred it, so the feedback escalation and the GitHub-hosted
 * repo credential answered 401. Both now take the App installation first, the PAT only as a fallback,
 * and a 401 from the host is said as a refused credential.
 */
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const ts = require(path.join(ROOT, 'website/node_modules/typescript/lib/typescript.js'));
const PAT = 'ghp_' + 'b'.repeat(36);
const INST = 'ghs_' + 'c'.repeat(36);

function loadClient() {
  const src = path.join(ROOT, 'website/app/lib/gluecron-client.ts'); // retired-ok: compatibility file name of the git-host client
  const { outputText } = ts.transpileModule(fs.readFileSync(src, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: src,
  });
  global.__GT_S__ = {};
  const mod = new Module(src, module);
  mod.filename = src;
  mod.paths = Module._nodeModulePaths(path.dirname(src));
  mod._compile(outputText.replace('require("./repo-snapshot")', 'global.__GT_S__'), src);
  return mod.exports;
}

const saved = { g: process.env.GITHUB_TOKEN, a: process.env.GATETEST_GITHUB_TOKEN };
afterEach(() => {
  for (const [k, v] of [['GITHUB_TOKEN', saved.g], ['GATETEST_GITHUB_TOKEN', saved.a]]) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

describe('resolveRepoAuth (github host): the installation first, the PAT as fallback', () => {
  it('a set PAT does not shadow a working installation', async () => {
    process.env.GITHUB_TOKEN = PAT;
    const seen = [];
    const auth = await loadClient().resolveRepoAuth('acme', 'priv', {
      host: 'github',
      installationTokenForRepo: async (...a) => { seen.push(a); return { token: INST }; },
    });
    assert.equal(auth.token, INST);
    assert.equal(auth.source, 'github-app');
    assert.deepEqual(seen, [['acme', 'priv']]);
  });

  it('control: no installation (or a lookup that throws) falls back to the PAT', async () => {
    process.env.GITHUB_TOKEN = PAT;
    const c = loadClient();
    for (const lookup of [async () => ({ token: null }), async () => { throw new Error('boom'); }]) {
      const auth = await c.resolveRepoAuth('acme', 'priv', { host: 'github', installationTokenForRepo: lookup });
      assert.equal(auth.token, PAT);
      assert.equal(auth.source, 'github-pat');
    }
  });

  it('control: no installation and no PAT is still the honest "only a public repository" answer', async () => {
    delete process.env.GITHUB_TOKEN; delete process.env.GATETEST_GITHUB_TOKEN;
    const auth = await loadClient().resolveRepoAuth('a', 'b', { host: 'github', installationTokenForRepo: async () => ({ token: null }) });
    assert.equal(auth.token, null);
    assert.match(auth.error, /only a public repository/);
  });
});

describe('feedback escalation: Merjax vault token via HostBridge, and a 401 is a refused credential', () => {
  const route = fs.readFileSync(path.join(ROOT, 'website/app/api/feedback/route.ts'), 'utf8');
  const { escalate } = require('../website/app/lib/feedback-escalation');
  const decision = { kind: 'issue', title: 't', label: 'l' };
  const event = { surface: 'finding', tier: null, page: 'p', scanId: null, text: 'x' };

  it('the route resolves the GateTest vault token (ADR-007), never resolveGithubToken or githubCallbackToken', () => {
    assert.match(route, /resolveFeedbackToken\(\)/);
    assert.doesNotMatch(route, /await resolveGithubToken\(/);
    assert.doesNotMatch(route, /githubCallbackToken\(/);
  });

  for (const status of [401, 403]) {
    it(`${status} from the host reads as a refused credential, not a generic failure`, async () => {
      const r = await escalate({ decision, event, rowId: null, token: PAT, fetchImpl: async () => ({ status }) });
      assert.equal(r.escalated, false);
      assert.equal(r.credentialRefused, true);
      assert.match(r.reason, /refused the credential/);
    });
  }

  it('control: 201 escalates and a 500 is a plain failure, not a refusal', async () => {
    const ok = await escalate({ decision, event, rowId: null, token: INST, fetchImpl: async () => ({ status: 201, json: async () => ({ number: 7, html_url: 'u' }) }) });
    assert.equal(ok.escalated, true);
    const bad = await escalate({ decision, event, rowId: null, token: INST, fetchImpl: async () => ({ status: 500 }) });
    assert.equal(bad.credentialRefused, undefined);
  });

  it('the route reports the refusal with its own fixed reason', () => {
    assert.match(route, /credentialRefused \? "git host refused the credential"/);
  });
});
