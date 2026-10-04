// =============================================================================
// FP shape 9 from the Gluecron scan (2026-10-03 triage): deploy-script and
// contract rules matching non-health text. Each rule has the real Gluecron
// line as the quiet fixture and a control that must still fire.
//
//   deployScriptValidator  src/routes/admin-deploys-page.tsx:891 and
//                          src/routes/claude-deploy.tsx:774/808 — in-page
//                          `fetch(..., { method: 'POST' })` in a file whose NAME
//                          contains "deploy".
//   deployContract         scripts/standalone-deploy.sh:236 — `curl … /healthz`
//                          flagged against /api, /api/v2 and /api/v2/agents,
//                          none of which mounts the router declaring /healthz.
//   rollbackHonesty        scripts/standalone-deploy.sh — an `echo "curl -sI
//                          …/healthz"` hint compared with itself.
// =============================================================================
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const DeployContract = require('../src/modules/deploy-contract');
const DeployScriptValidator = require('../src/modules/deploy-script-validator');
const RollbackHonesty = require('../src/modules/rollback-honesty');

function withTmp(files, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-gluecron-9-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    }
    return fn(root);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

async function run(Mod, root) {
  const checks = [];
  await new Mod().run({ addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } }, { projectRoot: root });
  return checks.filter((c) => !c.passed && (c.severity || 'error') === 'error').map((c) => c.name);
}

describe('deployScriptValidator — in-page fetch POST in a file named *deploy* (Gluecron FP shape 9)', () => {
  const ROUTES = "app.get('/health', (c) => c.json({ ok: true }));\n";

  test('NEGATIVE: fetch(\'/admin/deploys/trigger\', { method: \'POST\' }) (admin-deploys-page.tsx:891)', () => withTmp({
    'src/routes/admin-deploys-page.tsx': [
      "e.preventDefault();",
      "fetch('/admin/deploys/trigger', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })",
      "  .then(function(){ return fetch('/admin/deploys/latest.json'); });",
    ].join('\n'),
    'src/app.ts': ROUTES,
  }, async (root) => {
    assert.deepStrictEqual(await run(DeployScriptValidator, root), []);
  }));

  test('NEGATIVE: await fetch(\'/api/v2/claude-loops\', { method: \'POST\' }) (claude-deploy.tsx:774)', () => withTmp({
    'src/routes/claude-deploy.tsx': [
      "const res = await fetch('/api/v2/claude-loops', {",
      "  method: 'POST',",
      "  credentials: 'same-origin',",
      "});",
      "const r2 = await fetch('/api/v2/claude-loops/' + id + '/invoke', { method: 'POST' });",
    ].join('\n'),
    'src/app.ts': ROUTES,
  }, async (root) => {
    assert.deepStrictEqual(await run(DeployScriptValidator, root), []);
  }));

  test('CONTROL: a curl health check with no matching route still fires', () => withTmp({
    'scripts/deploy.sh': '#!/bin/bash\ncurl http://localhost:3000/api/healthz-missing || exit 1\n',
    'src/app.ts': ROUTES,
  }, async (root) => {
    const errors = await run(DeployScriptValidator, root);
    assert.ok(errors.includes('deploy-script-validator:mismatch:/api/healthz-missing'), errors.join(', '));
  }));

  test('CONTROL: a health-shaped fetch GET in a deploy file with no matching route still fires', () => withTmp({
    'scripts/deploy-check.js': "const r = await fetch('/api/health-nope');\n",
    'src/app.ts': ROUTES,
  }, async (root) => {
    const errors = await run(DeployScriptValidator, root);
    assert.ok(errors.includes('deploy-script-validator:mismatch:/api/health-nope'), errors.join(', '));
  }));
});

describe('deployContract — a base path mounts its own router only (Gluecron standalone-deploy.sh:236)', () => {
  const HINT = '#!/bin/bash\necho "Verify with:"\ncurl -sI https://gluecron.com/healthz\n';

  test('NEGATIVE: /healthz declared in health-probe.ts is not under /api from api.ts', () => withTmp({
    'scripts/standalone-deploy.sh': HINT,
    'src/routes/api.ts': 'const api = new Hono().basePath("/api");\napi.get("/users", (c) => c.json([]));\n',
    'src/routes/api-v2.ts': 'const apiv2 = new Hono().basePath("/api/v2");\n',
    'src/routes/health-probe.ts': 'app.get("/healthz", (c) => c.text("ok"));\n',
  }, async (root) => {
    assert.deepStrictEqual(await run(DeployContract, root), []);
  }));

  test('CONTROL: /health declared on the app that calls .basePath("/api") still fires', () => withTmp({
    'scripts/deploy.sh': '#!/bin/bash\ncurl -f http://localhost:3000/health || exit 1\n',
    'src/server.ts': "const app = new Hono().basePath('/api');\napp.get('/health', (c) => c.json({ ok: true }));\n",
  }, async (root) => {
    assert.ok((await run(DeployContract, root)).includes('deploy-contract:basepath:/health'));
  }));

  test('CONTROL: /health in a router file mounted by app.use("/api", router) in another file still fires', () => withTmp({
    'scripts/deploy.sh': '#!/bin/bash\ncurl -f http://localhost:3000/health || exit 1\n',
    'src/health-router.js': "router.get('/health', (req, res) => res.send('ok'));\nmodule.exports = router;\n",
    'src/server.js': "const apiRouter = require('./health-router');\napp.use('/api', apiRouter);\n",
  }, async (root) => {
    assert.ok((await run(DeployContract, root)).includes('deploy-contract:basepath:/health'));
  }));
});

describe('rollbackHonesty — an echoed hint is not an executed health check (Gluecron standalone-deploy.sh)', () => {
  test('NEGATIVE: no rollback; header says "restores", an echo prints the curl hint', () => withTmp({
    'scripts/standalone-deploy.sh': [
      '#!/bin/bash',
      '# (e.g. `scp` it from the old box). The script restores it automatically.',
      'set -e',
      'if ! docker info >/dev/null 2>&1; then fail "docker missing"; fi',
      'echo "Verify with:"',
      'echo "    curl -sI https://gluecron.com/healthz"',
      '',
    ].join('\n'),
  }, async (root) => {
    assert.deepStrictEqual(await run(RollbackHonesty, root), []);
  }));

  test('CONTROL: a rollback block that EXECUTES the identical curl still fires', () => withTmp({
    'deploy-rollback.sh': [
      '#!/bin/bash',
      'curl -sf https://example.com/healthz || {',
      '  echo "Deploy failed — rollback"',
      '  git reset --hard $PREV_SHA',
      '  curl -sf https://example.com/healthz',
      '}',
      '',
    ].join('\n'),
  }, async (root) => {
    const errors = await run(RollbackHonesty, root);
    assert.ok(errors.some((n) => n.startsWith('rollback:same-health-check:')), errors.join(', '));
  }));
});
