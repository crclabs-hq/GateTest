// deploy-contract:basepath (ccantynz/gatetest #28311): a probe is judged against an
// app's basePath only when its port can be that app's; `app.use("*", mw)` is
// middleware, not a mount; curl flags that take values are tokenised, not skipped.
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { makeTempDir } = require('./helpers/tmp-dir');
const DeployContract = require('../src/modules/deploy-contract');

const API = {
  'apps/api/package.json': '{"name":"api"}',
  'apps/api/src/index.ts': "import { Hono } from 'hono';\nconst app = new Hono().basePath('/api');\napp.get('/health', (c) => c.json({ ok: true }));\nserve({ fetch: app.fetch, port: 3000 });\n",
  'services/deploy-agent/package.json': '{"name":"deploy-agent"}',
  'services/deploy-agent/src/index.ts': "Bun.serve({ port: 9099, fetch(req) { return new URL(req.url).pathname === '/health' ? new Response('ok') : new Response('no', { status: 404 }); } });\n",
};

async function errors(files) {
  const root = makeTempDir('dc-port-');
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  const checks = [];
  const result = { addCheck: (name, passed, d) => checks.push({ name, passed, ...d }), checks };
  await new DeployContract().run(result, { projectRoot: root });
  return checks.filter(c => c.passed === false && c.severity === 'error').map(c => c.name);
}
const probe = (cmd) => ({ 'scripts/deploy.sh': `#!/bin/sh\n${cmd}\n` });

describe('deploy-contract basepath: probe pairs with the app by port', () => {
  test('(a) a probe of another service port (9099) is quiet against the /api app on 3000', async () => {
    assert.deepStrictEqual(await errors({ ...API, ...probe('curl http://127.0.0.1:9099/health') }), []);
  });
  test('(b) CONTROL: the app port with /health missing /api still fires', async () => {
    assert.deepStrictEqual(await errors({ ...API, ...probe('curl http://127.0.0.1:3000/health') }), ['deploy-contract:basepath:/health']);
  });
  test('(b2) CONTROL: the app port with /api/health is quiet', async () => {
    assert.deepStrictEqual(await errors({ ...API, ...probe('curl http://127.0.0.1:3000/api/health') }), []);
  });
});

describe('deploy-contract basepath: one package, listen in another directory still fires', () => {
  const p3 = probe('curl http://localhost:3000/health');
  test('CONTROL: routes in src/routes/api.ts, app.listen(3000) in src/server.ts, root package', async () => {
    assert.deepStrictEqual(await errors({
      'package.json': '{"name":"app"}',
      'src/routes/api.ts': "const app = new Hono().basePath('/api');\napp.get('/health', (c) => c.text('ok'));\n",
      'src/server.ts': "import { app } from './routes/api';\napp.listen(3000);\n",
      ...p3,
    }), ['deploy-contract:basepath:/health']);
  });
  test('CONTROL: routes in src/api.ts, listen(3000) in a root index.js', async () => {
    assert.deepStrictEqual(await errors({
      'package.json': '{"name":"app"}',
      'src/api.ts': "const app = new Hono().basePath('/api');\napp.get('/health', (c) => c.text('ok'));\n",
      'index.js': "require('./src/api').app.listen(3000);\n",
      ...p3,
    }), ['deploy-contract:basepath:/health']);
  });
  test('CONTROL: a port in a comment of another package is not a listener', async () => {
    assert.deepStrictEqual(await errors({
      ...API,
      'services/deploy-agent/src/index.ts': "// port: 3000 (documented, not listened)\nBun.serve({ port: 9099, fetch() { return new Response('ok'); } });\n",
      ...probe('curl http://127.0.0.1:3000/health'),
    }), ['deploy-contract:basepath:/health']);
  });
});

describe('deploy-contract basepath: `*` is middleware, not a mount', () => {
  const files = (use) => ({
    'src/server.ts': `import express from 'express';\nconst app = express();\nconst apiRouter = express.Router();\n${use}\napp.get('/health', (q, r) => r.send('ok'));\napp.listen(3000);\n`,
    ...probe('curl http://localhost:3000/health'),
  });
  test('(c) app.use("*", mw) and app.use("/*", mw) mount nothing', async () => {
    assert.deepStrictEqual(await errors(files('app.use("*", apiRouter);')), []);
    assert.deepStrictEqual(await errors(files('app.use("/*", apiRouter);')), []);
  });
  test('(c) CONTROL: a real basePath is still recognised', async () => {
    const f = { 'src/server.ts': "const app = new Hono().basePath('/api');\napp.get('/health', (c) => c.text('ok'));\n", ...probe('curl http://localhost:3000/health') };
    assert.deepStrictEqual(await errors(f), ['deploy-contract:basepath:/health']);
  });
  test('(c) CONTROL: a real router mount is still recognised', async () => {
    const f = { 'src/server.ts': "const router = express.Router();\nrouter.get('/health', (q, r) => r.send('ok'));\napp.use('/api', router);\napp.listen(3000);\n", ...probe('curl http://localhost:3000/health') };
    assert.deepStrictEqual(await errors(f), ['deploy-contract:basepath:/health']);
  });
});

describe('deploy-contract basepath: curl flags that take values', () => {
  test('(d) curl -s -m 5 URL is parsed: fires without /api, quiet with it', async () => {
    assert.deepStrictEqual(await errors({ ...API, ...probe('curl -s -m 5 http://127.0.0.1:3000/health') }), ['deploy-contract:basepath:/health']);
    assert.deepStrictEqual(await errors({ ...API, ...probe('curl -s -m 5 http://127.0.0.1:3000/api/health') }), []);
  });
  test('(d) --max-time, -H and -o values are not the URL', async () => {
    const cmd = 'curl --max-time 5 -H "x-a: y" -o /tmp/out http://127.0.0.1:3000/health';
    assert.deepStrictEqual(await errors({ ...API, ...probe(cmd) }), ['deploy-contract:basepath:/health']);
  });
});
