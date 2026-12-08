'use strict';
// Item 12: the three AI modules record NOT CHECKED (with a class, never the key or body) when the
// review could not run: no key, an API error, a timeout, a refusal. A real answer is still a result.
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
// Pre-load guarded-fetch before stubApi replaces globalThis.fetch so NATIVE_FETCH captures real fetch.
require('../src/core/guarded-fetch');

const SECRET = 'sk-ant-TEST-SECRET-123';
const MODULES = [
  { file: '../src/modules/intent-verification', ok: '{"aligned":true,"confidence":90,"summary":"fine","risk_level":"low"}' },
  { file: '../src/modules/regression-predictor', ok: '{"risk_level":"low","top_risk_files":[],"test_gaps":[],"summary":"fine"}' },
  { file: '../src/modules/architecture-drift', ok: '{"violations":[],"summary":"fine"}' },
];

function git(cwd, ...args) {
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'ignore' });
}

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-ai-'));
  git(root, 'init', '-q');
  fs.writeFileSync(path.join(root, 'a.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), '# Rules\nAll database access goes through the service layer.\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'initial commit of the project');
  fs.writeFileSync(path.join(root, 'a.js'), 'module.exports = function add(a, b) {\n  return a + b;\n};\n// a longer change so the diff clears the minimum length\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'add an add function to the a module');
  return root;
}

const realFetch = globalThis.fetch;
const savedBaseUrl = process.env.ANTHROPIC_BASE_URL;
function stubApi(behaviour) {
  process.env.ANTHROPIC_BASE_URL = 'https://93.184.216.34';
  globalThis.fetch = async () => {
    if (behaviour.timeout) {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    }
    const status = behaviour.status || 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(behaviour.body),
    };
  };
}

async function runModule(file, root) {
  const Mod = require(file);
  const checks = [];
  await new Mod().run({ addCheck: (n, p, d = {}) => checks.push({ name: n, passed: p, ...d }) }, { projectRoot: root });
  return checks;
}

describe('AI modules report NOT CHECKED when the review did not run (item 12)', () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
    delete process.env.ANTHROPIC_API_KEY;
    if (savedBaseUrl === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = savedBaseUrl;
  });

  for (const { file, ok } of MODULES) {
    const label = path.basename(file);

    it(`${label}: no key is not checked, reason: no key`, async () => {
      delete process.env.ANTHROPIC_API_KEY;
      const root = makeRepo();
      try {
        const checks = await runModule(file, root);
        const nc = checks.filter((c) => c.notChecked);
        assert.strictEqual(nc.length, 1);
        assert.strictEqual(nc[0].passed, false);
        assert.match(nc[0].message, /no key/);
        assert.ok(!checks.some((c) => c.passed === true && /skipped/i.test(c.message || '')));
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });

    it(`${label}: an API error is not checked with its class, never the key or the body`, async () => {
      process.env.ANTHROPIC_API_KEY = SECRET;
      stubApi({ status: 401, body: { error: { type: 'authentication_error', message: `invalid x-api-key ${SECRET}` } } });
      const root = makeRepo();
      try {
        const checks = await runModule(file, root);
        const nc = checks.filter((c) => c.notChecked);
        assert.strictEqual(nc.length, 1, JSON.stringify(checks.map((c) => c.name)));
        assert.match(nc[0].message, /authentication_error/);
        assert.match(nc[0].message, /401/);
        assert.ok(!nc[0].message.includes(SECRET) && !nc[0].message.includes('invalid x-api-key'));
        assert.ok(!checks.some((c) => /error$/.test(c.name) && c.passed === true));
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });

    it(`${label}: a timeout and a refusal are not checked`, async () => {
      process.env.ANTHROPIC_API_KEY = SECRET;
      const root = makeRepo();
      try {
        stubApi({ timeout: true });
        assert.match((await runModule(file, root)).find((c) => c.notChecked).message, /timeout/);
        stubApi({ body: { stop_reason: 'refusal', content: [{ type: 'text', text: '' }] } });
        assert.match((await runModule(file, root)).find((c) => c.notChecked).message, /refusal/);
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });

    it(`${label}: control, a real answer is a result and not "not checked"`, async () => {
      process.env.ANTHROPIC_API_KEY = SECRET;
      stubApi({ body: { content: [{ type: 'text', text: ok }] } });
      const root = makeRepo();
      try {
        const checks = await runModule(file, root);
        assert.strictEqual(checks.filter((c) => c.notChecked).length, 0, JSON.stringify(checks.map((c) => c.name)));
        assert.ok(checks.some((c) => c.passed === true && /aligned|summary|clean/.test(c.name)));
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });
  }

  it('no diff, no commit message and no docs are not-checked / not-applicable, never a passed info', async () => {
    process.env.ANTHROPIC_API_KEY = SECRET;
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-ai-empty-'));
    try {
      for (const { file } of MODULES) {
        const checks = await runModule(file, empty);
        const skipped = checks.filter((c) => /no-diff|no-message|no-changes|no-docs|:running/.test(c.name));
        if (/architecture-drift/.test(file)) {
          assert.ok(checks.some((c) => c.name === 'architecture-drift:no-docs' && c.notApplicable === true));
        } else {
          assert.strictEqual(checks.filter((c) => c.notChecked).length, 1, `${file}: ${JSON.stringify(checks.map((c) => c.name))}`);
          assert.ok(!skipped.some((c) => c.passed === true));
        }
      }
      fs.writeFileSync(path.join(empty, 'CLAUDE.md'), '# Rules\nAll database access goes through the service layer.\n');
      const arch = await runModule('../src/modules/architecture-drift', empty);
      assert.strictEqual(arch.filter((c) => c.notChecked).length, 1);
    } finally { fs.rmSync(empty, { recursive: true, force: true }); }
  });
});
