const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const OpenApiDriftModule = require('../src/modules/openapi-drift');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) {
      this.checks.push({ name, passed, ...details });
    },
  };
}

function run(projectRoot) {
  const mod = new OpenApiDriftModule();
  const result = makeResult();
  return mod.run(result, { projectRoot }).then(() => result);
}

function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

describe('OpenApiDriftModule — no-spec', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-oa-no-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('is a no-op when no spec is present', async () => {
    write(tmp, 'src/a.ts', 'app.get("/x", h);\n');
    const r = await run(tmp);
    assert.ok(r.checks.find((c) => c.name === 'openapi-drift:no-spec'));
  });
});

describe('OpenApiDriftModule — undocumented-route', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-oa-undoc-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('errors when Express route is missing from spec', async () => {
    write(tmp, 'openapi.yaml', [
      'openapi: 3.0.0',
      'info:',
      '  title: API',
      '  version: "1.0"',
      'paths:',
      '  /users:',
      '    get:',
      '      summary: list',
      '',
    ].join('\n'));
    write(tmp, 'src/routes.ts', [
      'app.get("/users", listUsers);',
      'app.post("/admin/backdoor", secretRoute);',
      '',
    ].join('\n'));
    const r = await run(tmp);
    const hit = r.checks.find((c) => c.name === 'openapi-drift:undocumented-route:POST:/admin/backdoor');
    assert.ok(hit);
    assert.strictEqual(hit.severity, 'error');
  });

  it('errors when Fastify route is missing from spec', async () => {
    write(tmp, 'openapi.yaml', [
      'paths:',
      '  /a:',
      '    get: { summary: a }',
      '',
    ].join('\n'));
    write(tmp, 'src/server.ts', 'fastify.post("/b", handler);\n');
    const r = await run(tmp);
    assert.ok(r.checks.find((c) => c.name === 'openapi-drift:undocumented-route:POST:/b'));
  });

  it('errors when Next.js App Router route is missing from spec', async () => {
    write(tmp, 'openapi.json', JSON.stringify({ paths: { '/api/users': { get: {} } } }));
    write(tmp, 'app/api/secret/route.ts', [
      'export async function POST(req) { return Response.json({}); }',
      '',
    ].join('\n'));
    const r = await run(tmp);
    assert.ok(r.checks.find((c) => c.name === 'openapi-drift:undocumented-route:POST:/api/secret'));
  });

  it('does NOT flag when route is declared in spec (both Express and Fastify path shape)', async () => {
    write(tmp, 'openapi.yaml', [
      'paths:',
      '  /users/{id}:',
      '    get:',
      '      summary: get-one',
      '',
    ].join('\n'));
    write(tmp, 'src/routes.ts', 'router.get("/users/:id", getOne);\n');
    const r = await run(tmp);
    const hits = r.checks.filter(
      (c) => c.passed === false && c.name && c.name.startsWith('openapi-drift:undocumented-route:'),
    );
    assert.strictEqual(hits.length, 0);
  });
});

describe('OpenApiDriftModule — spec-ghost-route', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-oa-ghost-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('warns when spec declares a path with no matching handler', async () => {
    write(tmp, 'openapi.yaml', [
      'paths:',
      '  /users:',
      '    get:',
      '      summary: list',
      '  /dead-endpoint:',
      '    post:',
      '      summary: nothing here',
      '',
    ].join('\n'));
    write(tmp, 'src/routes.ts', 'app.get("/users", listUsers);\n');
    const r = await run(tmp);
    const hit = r.checks.find((c) => c.name === 'openapi-drift:spec-ghost-route:POST:/dead-endpoint');
    assert.ok(hit);
    assert.strictEqual(hit.severity, 'warning');
  });

  it('matches Next.js App Router route against spec path with dynamic segment', async () => {
    write(tmp, 'openapi.yaml', [
      'paths:',
      '  /api/users/{id}:',
      '    get: { summary: one }',
      '',
    ].join('\n'));
    write(tmp, 'app/api/users/[id]/route.ts', [
      'export async function GET(req) { return Response.json({}); }',
      '',
    ].join('\n'));
    const r = await run(tmp);
    const hits = r.checks.filter(
      (c) => c.passed === false && c.name && c.name.startsWith('openapi-drift:'),
    );
    assert.strictEqual(hits.length, 0);
  });
});

describe('OpenApiDriftModule — path-param normalisation', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-oa-norm-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('treats :id and {userId} as matching shapes', async () => {
    write(tmp, 'openapi.yaml', [
      'paths:',
      '  /users/{userId}:',
      '    get: { summary: by-id }',
      '',
    ].join('\n'));
    write(tmp, 'src/routes.ts', 'app.get("/users/:id", h);\n');
    const r = await run(tmp);
    const hits = r.checks.filter(
      (c) => c.passed === false && c.name && c.name.startsWith('openapi-drift:'),
    );
    assert.strictEqual(hits.length, 0);
  });

  it('treats trailing slash as equivalent', async () => {
    write(tmp, 'openapi.yaml', [
      'paths:',
      '  /things:',
      '    get: { summary: all }',
      '',
    ].join('\n'));
    write(tmp, 'src/routes.ts', 'app.get("/things/", h);\n');
    const r = await run(tmp);
    const hits = r.checks.filter(
      (c) => c.passed === false && c.name && c.name.startsWith('openapi-drift:'),
    );
    assert.strictEqual(hits.length, 0);
  });
});

describe('OpenApiDriftModule — test files', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-oa-tests-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('ignores routes defined in test/spec paths', async () => {
    write(tmp, 'openapi.yaml', [
      'paths:',
      '  /users:',
      '    get: { summary: list }',
      '',
    ].join('\n'));
    write(tmp, 'tests/routes.test.ts', 'app.post("/fake-test-route", stub);\n');
    const r = await run(tmp);
    const hits = r.checks.filter(
      (c) => c.passed === false && c.name && c.name.startsWith('openapi-drift:undocumented-route:'),
    );
    assert.strictEqual(hits.length, 0);
  });
});

describe('OpenApiDriftModule — summary', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-oa-sum-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('records a summary', async () => {
    write(tmp, 'openapi.yaml', [
      'paths:',
      '  /users:',
      '    get: { summary: list }',
      '',
    ].join('\n'));
    write(tmp, 'src/routes.ts', 'app.get("/users", h);\n');
    const r = await run(tmp);
    const s = r.checks.find((c) => c.name === 'openapi-drift:summary');
    assert.ok(s);
    assert.match(s.message, /spec path\(s\).*code route\(s\)/);
  });
});

describe('OpenApiDriftModule — mount prefixes', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-oa-mount-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const spec = (paths) => ['openapi: 3.0.0', 'info:', '  title: A', '  version: "1"', 'paths:']
    .concat(paths.flatMap((p) => [`  ${p}:`, '    get:', '      summary: x'])).concat(['']).join('\n');
  const router = [
    "import { Hono } from 'hono';",
    'const router = new Hono();',
    "router.get('/', h);",
    "router.get('/stream', h);",
    'export default router;',
    '',
  ].join('\n');
  const undoc = (r) => r.checks.filter((c) => c.name.startsWith('openapi-drift:undocumented-route'));
  const mountApp = "import domainCheck from './routes/domain-check';\napp.route('/v1/public/domain-check', domainCheck);\n";

  it('QUIET: a Hono router mounted under a prefix whose paths are in the spec', async () => {
    write(tmp, 'docs/api/openapi.yaml', spec(['/v1/public/domain-check', '/v1/public/domain-check/stream']));
    write(tmp, 'src/routes/domain-check.ts', router);
    write(tmp, 'src/app.ts', mountApp);
    assert.deepStrictEqual(undoc(await run(tmp)), []);
  });

  it('FIRES: a mounted router with a path missing from the spec, under the full URL', async () => {
    write(tmp, 'docs/api/openapi.yaml', spec(['/v1/public/domain-check']));
    write(tmp, 'src/routes/domain-check.ts', router);
    write(tmp, 'src/app.ts', mountApp);
    const r = await run(tmp);
    assert.deepStrictEqual(undoc(r).map((c) => c.name), ['openapi-drift:undocumented-route:GET:/v1/public/domain-check/stream']);
  });

  it('QUIET: Express use() and nested mounts compose', async () => {
    write(tmp, 'openapi.yaml', spec(['/api/v2/users']));
    write(tmp, 'src/users.js', "const router = require('express').Router();\nrouter.get('/', h);\nmodule.exports = router;\n");
    write(tmp, 'src/v2.js', "const users = require('./users');\nconst r = require('express').Router();\nr.use('/users', users);\nmodule.exports = r;\n");
    write(tmp, 'src/app.js', "const v2 = require('./v2');\napp.use('/api/v2', v2);\n");
    assert.deepStrictEqual(undoc(await run(tmp)), []);
  });

  it('QUIET: Fastify register prefix', async () => {
    write(tmp, 'openapi.yaml', spec(['/items']));
    write(tmp, 'src/items.js', "module.exports = async (fastify) => { fastify.get('/', h); };\n");
    write(tmp, 'src/app.js', "const items = require('./items');\nfastify.register(items, { prefix: '/items' });\n");
    assert.deepStrictEqual(undoc(await run(tmp)), []);
  });

  it('NOT CHECKED: a dynamic mount prefix files no error and says why', async () => {
    write(tmp, 'docs/api/openapi.yaml', spec(['/other']));
    write(tmp, 'src/routes/domain-check.ts', router);
    write(tmp, 'src/app.ts', "import domainCheck from './routes/domain-check';\napp.route(`${BASE}/domain-check`, domainCheck);\n");
    const r = await run(tmp);
    assert.deepStrictEqual(undoc(r), []);
    const nc = r.checks.find((c) => c.notChecked && /mount prefix unresolved/.test(c.message));
    assert.ok(nc, 'reports not checked');
    assert.strictEqual(nc.passed, false);
  });

  it('a mount that only a TEST file declares does not prefix the real routes', async () => {
    write(tmp, 'openapi.yaml', spec(['/wrong', '/wrong/stream']));
    write(tmp, 'src/routes/domain-check.ts', router);
    write(tmp, 'tests/app.test.ts', "import domainCheck from '../src/routes/domain-check';\napp.route('/wrong', domainCheck);\n");
    const r = await run(tmp);
    assert.strictEqual(undoc(r).length, 2, 'raw paths still judged');
  });

  it('QUIET: a router imported through a re-export barrel is followed', async () => {
    write(tmp, 'docs/api/openapi.yaml', spec(['/v1/public/domain-check', '/v1/public/domain-check/stream']));
    write(tmp, 'src/routes/domain-check.ts', router);
    write(tmp, 'src/routes/index.ts', "export { default as domainCheck } from './domain-check';\n");
    write(tmp, 'src/app.ts', "import { domainCheck } from './routes';\napp.route('/v1/public/domain-check', domainCheck);\n");
    const r = await run(tmp);
    assert.deepStrictEqual(undoc(r), []);
    assert.deepStrictEqual(r.checks.filter((c) => c.name.startsWith('openapi-drift:spec-ghost-route')), []);
  });

  it('a static AND a dynamic mount: the static prefix is judged, the dynamic one is not checked and makes no ghost', async () => {
    write(tmp, 'docs/api/openapi.yaml', spec(['/a', '/a/stream', '/zzz/stream']));
    write(tmp, 'src/routes/domain-check.ts', router);
    write(tmp, 'src/app.ts', "import dc from './routes/domain-check';\napp.route('/a', dc);\napp.route(`${BASE}/dyn`, dc);\n");
    const r = await run(tmp);
    assert.deepStrictEqual(undoc(r), [], 'static prefix is documented');
    assert.deepStrictEqual(r.checks.filter((c) => c.name.startsWith('openapi-drift:spec-ghost-route')), [], 'no ghost from the unknown prefix');
    assert.ok(r.checks.find((c) => c.notChecked && /mount prefix unresolved/.test(c.message)));
  });

  it('FIRES: the known prefix of a half-dynamic router is still judged', async () => {
    write(tmp, 'docs/api/openapi.yaml', spec(['/a']));
    write(tmp, 'src/routes/domain-check.ts', router);
    write(tmp, 'src/app.ts', "import dc from './routes/domain-check';\napp.route('/a', dc);\napp.route(`${BASE}/dyn`, dc);\n");
    assert.deepStrictEqual(undoc(await run(tmp)).map((c) => c.name), ['openapi-drift:undocumented-route:GET:/a/stream']);
  });

  const ghosts = (r) => r.checks.filter((c) => c.name.startsWith('openapi-drift:spec-ghost-route')).map((c) => c.name);
  const rootRouter = "const router = new Hono();\nrouter.get('/', h);\nexport default router;\n";

  it('A: a root route mounted statically AND dynamically excuses only a one-segment spec path', async () => {
    write(tmp, 'openapi.yaml', spec(['/known', '/totally/ghost']));
    write(tmp, 'src/a.ts', rootRouter);
    write(tmp, 'src/app.ts', "import a from './a';\napp.route(prefix, a);\napp.route('/known', a);\n");
    assert.deepStrictEqual(ghosts(await run(tmp)), ['openapi-drift:spec-ghost-route:GET:/totally/ghost']);
  });

  it('I: a dynamic-only mount of a root route still ghosts a deeper spec path', async () => {
    write(tmp, 'openapi.yaml', spec(['/real/ghost']));
    write(tmp, 'src/a.ts', rootRouter);
    write(tmp, 'src/app.ts', "import a from './a';\napp.route(prefix, a);\n");
    assert.deepStrictEqual(ghosts(await run(tmp)), ['openapi-drift:spec-ghost-route:GET:/real/ghost']);
  });

  it('H: a dynamically mounted /x router does not excuse an unrelated spec path', async () => {
    write(tmp, 'openapi.yaml', spec(['/other/ghost']));
    write(tmp, 'src/a.ts', "const router = new Hono();\nrouter.get('/x', h);\nexport default router;\n");
    write(tmp, 'src/app.ts', "import a from './a';\napp.route(prefix, a);\n");
    assert.deepStrictEqual(ghosts(await run(tmp)), ['openapi-drift:spec-ghost-route:GET:/other/ghost']);
  });

  it('QUIET: a dynamically mounted /x router excuses a spec path ending in /x', async () => {
    write(tmp, 'openapi.yaml', spec(['/v9/x']));
    write(tmp, 'src/a.ts', "const router = new Hono();\nrouter.get('/x', h);\nexport default router;\n");
    write(tmp, 'src/app.ts', "import a from './a';\napp.route(prefix, a);\n");
    assert.deepStrictEqual(ghosts(await run(tmp)), []);
  });

  it('a router file mounted nowhere keeps the raw-path behaviour', async () => {
    write(tmp, 'openapi.yaml', spec(['/other']));
    write(tmp, 'src/routes/domain-check.ts', router);
    assert.strictEqual(undoc(await run(tmp)).length, 2);
  });
});
