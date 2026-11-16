// =============================================================================
// rules-deploy-registry.test.js — RULES-DEPLOY follow-up B3
//
// deployContract / deployScriptValidator raised NEW errors where the route
// registry could not see the real route: it read only `app|router|fastify|hono
// .<verb>(...)`, so `health.get("/readyz")`, `status.get("/status")`,
// `apiRouter.get(...)` were invisible and main's string-prefix match had been
// hiding it. Now: (i) discovery sees <any identifier>.<verb|use|route>('/path'),
// chains, mounts, Express optional params and Express 5 groups; (ii) "matches no
// route" is an ERROR only when the registry is demonstrably complete, a WARNING
// when it may not be, NOT CHECKED when no or too few routes were found; (iii) a
// URL with a glob / variable path segment, and a monitoring ping, are not
// contract checks.
//
// Control pair (Doctrine 3): the line that fires beside the look-alike that stays
// quiet.
// =============================================================================

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');

const DeployContract = require('../src/modules/deploy-contract');
const DeployScriptValidator = require('../src/modules/deploy-script-validator');
const { pathMatches } = require('../src/core/route-registry');

function makeResult() {
  const checks = [];
  return { checks, addCheck(n, p, d = {}) { checks.push({ name: n, passed: p, ...d }); } };
}

async function scan(Mod, files) {
  const tmp = makeTempDir('gt-rules-registry-');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  const r = makeResult();
  await new Mod().run(r, { projectRoot: tmp });
  const failing = r.checks.filter(c => !c.passed && !c.notChecked);
  return {
    errors: failing.filter(c => c.severity === 'error').map(c => c.name),
    warnings: failing.filter(c => c.severity === 'warning').map(c => c.name),
    notChecked: r.checks.find(c => c.notChecked === true),
    r,
  };
}

const probe = (url) => `#!/bin/bash\ncurl -fsS ${url}\n`;
const BOTH = [['deployContract', DeployContract], ['deployScriptValidator', DeployScriptValidator]];

describe('registry sees routes on any router-like identifier', () => {
  const SERVER = [
    "import { Hono } from 'hono';",
    'const health = new Hono();',
    'const status = new Hono();',
    "const apiRouter = express.Router();",
    "health.get('/readyz', (c) => c.text('ok'));",
    "status.get('/status', (c) => c.text('ok'));",
    "apiRouter.get('/api/version', (req, res) => res.send('1'));",
    "app.get('/', (req, res) => res.send('home'));",
    "app.get('/a', h).post('/b', h);",
    '',
  ].join('\n');

  for (const [name, Mod] of BOTH) {
    test(`${name}: routes registered on health / status / apiRouter are found (no error)`, async () => {
      for (const url of ['/readyz', '/status', '/api/version']) {
        const r = await scan(Mod, { 'src/server.js': SERVER, 'scripts/deploy.sh': probe(`http://localhost:3000${url}`) });
        assert.deepStrictEqual(r.errors, [], url);
        assert.deepStrictEqual(r.warnings, [], url);
      }
    });

    test(`${name}: a path no identifier registers still fires (complete registry -> error)`, async () => {
      const r = await scan(Mod, { 'src/server.js': SERVER, 'scripts/deploy.sh': probe('http://localhost:3000/nope-health') });
      assert.strictEqual(r.errors.length, 1);
    });
  }

  test('a mount across files: app.use("/v1", users) + users.get("/health") serves /v1/health', async () => {
    const files = {
      'src/app.js': "const users = require('./users');\napp.use('/v1', users);\napp.get('/ready', h);\n",
      'src/users.js': "const users = express.Router();\nusers.get('/health', h);\nmodule.exports = users;\n",
    };
    assert.deepStrictEqual((await scan(DeployContract, { ...files, 'scripts/deploy.sh': probe('http://localhost:3000/v1/health') })).errors, []);
    assert.strictEqual((await scan(DeployContract, { ...files, 'scripts/deploy.sh': probe('http://localhost:3000/v2/health') })).errors.length, 1);
  });

  test('an HTTP client call is not a route: axios.get("/api/x", cfg) and Map.get("/k") register nothing', async () => {
    const r = await scan(DeployContract, {
      'src/client.js': "axios.get('/api/ready', cfg);\ncache.get('/api/ready');\napp.get('/real', h);\n",
      'scripts/deploy.sh': probe('http://localhost:3000/api/ready'),
    });
    assert.strictEqual(r.errors.length, 1);
  });
});

describe('a receiver is a router only with evidence', () => {
  const REAL = "const app = express();\napp.get('/ready', (req, res) => res.send('ok'));\n";
  const BOGUS = [
    "db.get('/health', cb);",
    "kv.get('/health', 1);",
    "service.get('/health', 1);",
    "tmpl.get('/health', 'a');",
    "x.get('/health', y);",
    "jQuery.get('/health', cb);",
    "$.get('/health', function (data) { render(data); });",
    "fetchMock.get('/health', 200);",
    "rest.get('/health', (req, res, ctx) => res(ctx.json({ ok: true })));",
    "nock.get('/health', 200);",
  ];
  for (const [name, Mod] of BOTH) {
    for (const line of BOGUS) {
      test(`${name}: \`${line}\` registers nothing, so a wrong health URL still fires`, async () => {
        const r = await scan(Mod, { 'src/server.js': REAL + line + '\n', 'scripts/deploy.sh': probe('http://localhost:3000/health') });
        assert.strictEqual(r.errors.length, 1, line);
      });
    }

    test(`${name}: routers with evidence register, whatever they are called`, async () => {
      const files = {
        'src/a.js': "const health = Router();\nhealth.get('/readyz', (req, res) => res.send('ok'));\nmodule.exports = health;\n",
        'src/b.js': "const probes = getProbes();\nprobes.get('/livez2', async (request, reply) => reply.send('ok'));\n",
        'src/c.js': "import widgets from './widgets';\napp.use('/w', widgets);\n",
        'src/widgets.js': "const widgets = makeThing();\nwidgets.get('/ping2', handler);\nmodule.exports = widgets;\n",
        'src/d.js': "app.get('/seed', h);\n",
      };
      for (const url of ['/readyz', '/livez2', '/w/ping2', '/seed']) {
        const r = await scan(Mod, { ...files, 'scripts/deploy.sh': probe(`http://localhost:3000${url}`) });
        assert.deepStrictEqual(r.errors, [], url);
        assert.deepStrictEqual(r.warnings, [], url);
      }
    });
  }
});

describe('name-only, factory-only and mount evidence each register (and override the client-name list)', () => {
  const CASES = {
    'a *Router name with a non-function handler': ["healthRouter.get('/health', ctrl.check);\n", '/health'],
    'a factory-only router with an arbitrary name': ["const hz = express.Router();\nhz.get('/health', ctrl.check);\nmodule.exports = hz;\n", '/health'],
    'a Hono app named api': ["const api = new Hono();\napi.get('/health', ctrl.check);\n", '/health'],
    'an express.Router named api, mounted from another file': ["const api = express.Router();\napi.get('/health', ctrl.check);\nmodule.exports = api;\n", '/v1/health', { 'src/app.js': "const api = require('./routes');\napp.use('/v1', api);\napp.get('/seed', h);\n" }],
    'a local function factory (makeRouter) assigned to h': ["function makeRouter() {\n  return express.Router();\n}\nconst h = makeRouter();\nh.get('/health', ctrl.check);\nexport default h;\n", '/health'],
    'a local arrow factory assigned to h': ["const makeRouter = () => express.Router();\nconst h = makeRouter();\nh.get('/health', ctrl.check);\nexport { h };\n", '/health'],
    'a factory defined in another file': ["const h = makeRouter();\nh.get('/health', ctrl.check);\nmodule.exports = { h };\n", '/health', { 'src/lib.js': "export function makeRouter() { const r = Router(); return new Hono(); }\n" }],
  };
  for (const [name, Mod] of BOTH) {
    for (const [label, [code, url, extra]] of Object.entries(CASES)) {
      test(`${name}: ${label}`, async () => {
        const files = { 'src/routes.js': code, 'src/seed.js': "app.get('/seed', h);\n", ...(extra || {}), 'scripts/deploy.sh': probe(`http://localhost:3000${url}`) };
        const r = await scan(Mod, files);
        assert.deepStrictEqual(r.errors, [], label);
        assert.deepStrictEqual(r.warnings, [], label);
      });
    }
  }

  test('control: the same names WITHOUT evidence still register nothing (an `api` HTTP client, an `h` that is a hash)', async () => {
    for (const code of ["api.get('/health', (data) => data);\n", "const h = hash();\nh.get('/health', k);\n"]) {
      const r = await scan(DeployContract, { 'src/x.js': code, 'src/seed.js': "app.get('/seed', h);\n", 'scripts/deploy.sh': probe('http://localhost:3000/health') });
      assert.strictEqual(r.errors.length, 1, code);
    }
  });
});

describe('an unmounted router serves nothing; the prefix of a mount applies to any router', () => {
  const SEED = "app.get('/seed', h);\n";
  for (const [name, Mod] of BOTH) {
    test(`${name}: a Router() never mounted and never exported does not satisfy a health URL (error); exported registers; mounted from another file registers`, async () => {
      const handler = "x.get('/ready-probe', (req, res) => res.send('ok'));\n";
      const unmounted = await scan(Mod, { 'src/x.js': 'const x = Router();\n' + handler, 'src/seed.js': SEED, 'scripts/deploy.sh': probe('http://localhost:3000/ready-probe') });
      assert.strictEqual(unmounted.errors.length, 1);
      for (const tail of ['module.exports = x;\n', 'export default x;\n', 'export { x };\n', 'exports.router = x;\n']) {
        const r = await scan(Mod, { 'src/x.js': 'const x = Router();\n' + handler + tail, 'src/seed.js': SEED, 'scripts/deploy.sh': probe('http://localhost:3000/ready-probe') });
        assert.deepStrictEqual(r.errors, [], tail);
      }
      const mounted = await scan(Mod, { 'src/x.js': 'const x = Router();\n' + handler, 'src/app.js': "const x = require('./x');\napp.use('/', x);\n", 'src/seed.js': SEED, 'scripts/deploy.sh': probe('http://localhost:3000/ready-probe') });
      assert.deepStrictEqual(mounted.errors, []);
    });

    test(`${name}: an app (express(), new Hono()) serves by itself: unmounted and unexported still registers`, async () => {
      for (const decl of ['const web = express();', 'const web = new Hono();']) {
        const r = await scan(Mod, { 'src/x.js': `${decl}\nweb.get('/ready-probe', ctrl.check);\n`, 'src/seed.js': SEED, 'scripts/deploy.sh': probe('http://localhost:3000/ready-probe') });
        assert.deepStrictEqual(r.errors, [], decl);
      }
    });
  }

  test('deployContract: app.use("/api", api) gives an api-named express.Router the prefix: /api/health passes and /health is the basepath error, as for a router named router', async () => {
    for (const ident of ['api', 'router', 'healthRoutes']) {
      const files = {
        'src/routes.js': `const ${ident} = express.Router();\n${ident}.get('/health', ctrl.check);\nmodule.exports = ${ident};\n`,
        'src/app.js': `const ${ident} = require('./routes');\napp.use('/api', ${ident});\napp.get('/seed', h);\n`,
      };
      const ok = await scan(DeployContract, { ...files, 'scripts/deploy.sh': probe('http://localhost:3000/api/health') });
      assert.deepStrictEqual(ok.errors, [], ident);
      const bad = await scan(DeployContract, { ...files, 'scripts/deploy.sh': probe('http://localhost:3000/health') });
      assert.deepStrictEqual(bad.errors, ['deploy-contract:basepath:/health'], ident);
    }
  });

  test('middleware before the router in a mount: app.use("/v1", auth, x) mounts x at /v1; app.use(auth, x) mounts it at /', async () => {
    const routes = { 'src/routes.js': "const x = express.Router();\nx.get('/health', ctrl.check);\nmodule.exports = x;\n" };
    const prefixed = { ...routes, 'src/app.js': "const x = require('./routes');\napp.use('/v1', auth, x);\napp.get('/seed', h);\n" };
    assert.deepStrictEqual((await scan(DeployContract, { ...prefixed, 'scripts/deploy.sh': probe('http://localhost:3000/v1/health') })).errors, []);
    assert.deepStrictEqual((await scan(DeployContract, { ...prefixed, 'scripts/deploy.sh': probe('http://localhost:3000/health') })).errors, ['deploy-contract:basepath:/health']);
    const root = { ...routes, 'src/app.js': "const x = require('./routes');\napp.use(auth, x);\napp.get('/seed', h);\n" };
    for (const [, Mod] of BOTH) assert.deepStrictEqual((await scan(Mod, { ...root, 'scripts/deploy.sh': probe('http://localhost:3000/health') })).errors, []);
    // control: an unmounted, unexported router next to the same middleware shape still registers nothing
    const lone = { 'src/routes.js': "const x = express.Router();\nx.get('/health', ctrl.check);\n", 'src/app.js': "app.use(auth, other);\napp.get('/seed', h);\n" };
    assert.strictEqual((await scan(DeployContract, { ...lone, 'scripts/deploy.sh': probe('http://localhost:3000/health') })).errors.length, 1);
  });

  test('a middleware ARRAY before the router: app.use("/a", [m1, m2], x) mounts x at /a (and the unprefixed route gets the basepath error)', async () => {
    const files = {
      'src/routes.js': "const x = express.Router();\nx.get('/health', ctrl.check);\nmodule.exports = x;\n",
      'src/app.js': "const x = require('./routes');\napp.use('/a', [m1, m2], x);\napp.get('/seed', h);\n",
    };
    assert.deepStrictEqual((await scan(DeployContract, { ...files, 'scripts/deploy.sh': probe('http://localhost:3000/a/health') })).errors, []);
    assert.deepStrictEqual((await scan(DeployContract, { ...files, 'scripts/deploy.sh': probe('http://localhost:3000/health') })).errors, ['deploy-contract:basepath:/health']);
  });

  test('a factory exported from another file counts: exports.makeRouter = function, module.exports.makeRouter = arrow, export function', async () => {
    const LIBS = {
      'exports.makeRouter = function () { return express.Router(); };\n': 'const { makeRouter } = require("./lib");\n',
      'module.exports.makeRouter = () => express.Router();\n': 'const { makeRouter } = require("./lib");\n',
      'export function makeRouter() { return express.Router(); }\n': 'import { makeRouter } from "./lib";\n',
    };
    for (const [lib, imp] of Object.entries(LIBS)) {
      for (const [name, Mod] of BOTH) {
        const r = await scan(Mod, { 'src/lib.js': lib, 'src/h.js': `${imp}const h = makeRouter();\nh.get('/health', ctrl.check);\nexport default h;\n`, 'src/seed.js': SEED, 'scripts/deploy.sh': probe('http://localhost:3000/health') });
        assert.deepStrictEqual(r.errors, [], `${name}: ${lib}`);
      }
    }
  });
});

describe('file-system routes are complete knowledge', () => {
  const next = () => {
    const files = {
      'app/api/health/route.ts': 'export async function GET() { return Response.json({ ok: true }); }',
      'app/api/users/route.ts': 'export async function GET() { return Response.json([]); }',
    };
    for (let i = 0; i < 80; i++) files[`app/components/C${i}.tsx`] = `export const C${i} = () => null;\n`;
    return files;
  };
  for (const [name, Mod] of BOTH) {
    test(`${name}: a Next app with 2 route files and 80 components: a wrong /api/ready is an ERROR; the real /api/health is fine`, async () => {
      const wrong = await scan(Mod, { ...next(), 'scripts/deploy.sh': probe('http://localhost:3000/api/ready') });
      assert.strictEqual(wrong.errors.length, 1);
      assert.strictEqual(wrong.notChecked, undefined);
      const right = await scan(Mod, { ...next(), 'scripts/deploy.sh': probe('http://localhost:3000/api/health') });
      assert.deepStrictEqual(right.errors, []);
    });
  }
});

describe('segment matching: optional params, Express 5 groups, splats', () => {
  const YES = [
    ['/users', '/users/:id?'], ['/users/5', '/users/:id?'],
    ['/v/12', '/v/:id(\\d+)?'], ['/v', '/v/:id(\\d+)?'],
    ['/file.json', '/file.:ext'], ['/docs', '/docs{/:id}'], ['/docs/1', '/docs{/:id}'],
    ['/files/a/b', '/files/*splat'], ['/files/a', '/files/*'], ['/x/y', '/:a/:b'],
    ['/api/health', '/api/[...slug]'], ['/blog/7', '/blog/[id]'],
  ];
  const NO = [
    ['/healthz', '/health'], ['/anything', '/'], ['/users/5/x', '/users/:id?'],
    ['/v/abc', '/v/:id(\\d+)'], ['/files', '/files/x'], ['/health/deep', '/health'],
  ];
  for (const [url, route] of YES) test(`matches ${url} <- ${route}`, () => assert(pathMatches(url, route)));
  for (const [url, route] of NO) test(`does not match ${url} <- ${route}`, () => assert(!pathMatches(url, route)));
});

describe('severity follows how much of the route table was seen', () => {
  const ONE = "app.get('/ready', h);\n";
  for (const [name, Mod] of BOTH) {
    test(`${name}: a dynamic registration makes the miss a WARNING that says the table may be incomplete`, async () => {
      const r = await scan(Mod, {
        'src/server.js': ONE + 'for (const p of paths) app.get(p, h);\n',
        'scripts/deploy.sh': probe('http://localhost:3000/health'),
      });
      assert.deepStrictEqual(r.errors, []);
      assert.strictEqual(r.warnings.length, 1);
      const check = r.r.checks.find(c => !c.passed);
      const text = `${check.message || ''} ${check.fix || ''}`;
      assert.match(text, /may be incomplete/);
      assert.match(text, /1 route\(s\) found/);
    });

    test(`${name}: no route found at all is NOT CHECKED, never an error`, async () => {
      const r = await scan(Mod, { 'src/util.js': 'module.exports = 1;\n', 'scripts/deploy.sh': probe('http://localhost:3000/health') });
      assert.deepStrictEqual(r.errors, []);
      assert.deepStrictEqual(r.warnings, []);
      assert(r.notChecked, 'a not-checked check is emitted');
    });

    test(`${name}: a handful of routes in a large app is NOT CHECKED`, async () => {
      const files = { 'src/server.js': ONE, 'scripts/deploy.sh': probe('http://localhost:3000/health') };
      for (let i = 0; i < 30; i++) files[`src/lib/m${i}.js`] = `module.exports = ${i};\n`;
      const r = await scan(Mod, files);
      assert(r.notChecked);
      assert.deepStrictEqual(r.errors, []);
    });

    test(`${name}: other-language sources make the registry incomplete (warning, not error)`, async () => {
      const files = { 'src/server.js': ONE, 'scripts/deploy.sh': probe('http://localhost:3000/health') };
      for (let i = 0; i < 6; i++) files[`svc/h${i}.go`] = 'package main\n';
      const r = await scan(Mod, files);
      assert.deepStrictEqual(r.errors, []);
      assert.strictEqual(r.warnings.length, 1);
    });
  }
});

describe('deployContract: what is not a contract check', () => {
  const SERVER = "app.get('/health', h);\napp.get('/ready', h);\napp.get('/live', h);\n";

  test('a shell glob or unresolved variable segment is skipped and counted, not matched', async () => {
    const r = await scan(DeployContract, {
      'src/server.js': SERVER,
      'scripts/deploy.sh': 'curl -fsS http://localhost:3000/*/health\ncurl -fsS "http://localhost:3000/$SEG/health"\n',
    });
    assert.deepStrictEqual(r.errors, []);
    const skip = r.r.checks.find(c => c.name === 'deploy-health-url-unresolvable');
    assert(skip && /2 health URL\(s\)/.test(skip.fix));
  });

  test('monitoring pings are never matched against the registry; the app health URL still is', async () => {
    const script = [
      'curl -fsS -m 10 "$PING_URL/fail"',
      'curl -fsS https://hc-ping.example.com/1b6f8e7a-4c1d-45aa-9d21-0c2e1d6a7f10',
      'curl -fsS $HEALTHCHECK_PING_URL',
      'curl -fsS http://localhost:3000/nope-health',
      '',
    ].join('\n');
    const r = await scan(DeployContract, { 'src/server.js': SERVER, 'scripts/health-check.sh': script });
    assert.deepStrictEqual(r.errors, ['deploy-contract:/nope-health']);
  });

  test('regression: a curl inside an ssh command is still harvested', async () => {
    const r = await scan(DeployContract, {
      'src/server.js': SERVER,
      'scripts/deploy.sh': 'ssh deploy@host "curl -f http://localhost:3000/nope-health"\nssh host curl -f http://localhost:3000/health\n',
    });
    assert.deepStrictEqual(r.errors, ['deploy-contract:/nope-health']);
  });

  test('regression: unwrap handles sudo, docker exec and bash -c', async () => {
    const r = await scan(DeployContract, {
      'src/server.js': SERVER,
      'scripts/deploy.sh': 'sudo -u app curl -f http://localhost:3000/gone-health-a\ndocker exec app curl -f http://localhost:3000/gone-health-b\nbash -c "curl -f http://localhost:3000/gone-health-c"\n',
    });
    assert.deepStrictEqual(r.errors, ['deploy-contract:/gone-health-a', 'deploy-contract:/gone-health-b', 'deploy-contract:/gone-health-c']);
  });
});
