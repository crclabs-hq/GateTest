'use strict';
// openapi-drift: a router's mount prefix is found in a TypeScript ESM app.
//
// Found 2026-11-19 on a customer PR: `router.post("/resend")` in
// routes/delivery-reports.ts, mounted by `app.route("/v1/delivery-reports", deliveryReports)`,
// was reported as undocumented `POST /resend` although the spec documents
// `/v1/delivery-reports/resend`. Two causes in src/core/route-registry.js:
//   1. the import is written "./routes/delivery-reports.js" for a .ts file on disk
//      (TypeScript NodeNext), which the mount analysis did not resolve;
//   2. the line above the mount is `app.use("/v1/delivery-reports/*", limiter)`, and the
//      `/*` inside that string was read as the start of a block comment that swallowed the mount.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const OpenApiDriftModule = require('../src/modules/openapi-drift');
const { analyseMounts } = require('../src/core/route-registry');

async function run(projectRoot) {
  const result = { checks: [], addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); } };
  await new OpenApiDriftModule().run(result, { projectRoot });
  return result;
}
function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}
const spec = (entries) => ['openapi: 3.0.0', 'info:', '  title: A', '  version: "1"', 'paths:']
  .concat(entries.flatMap(([p, verb]) => [`  ${p}:`, `    ${verb}:`, '      summary: x'])).concat(['']).join('\n');
const undoc = (r) => r.checks.filter((c) => c.name.startsWith('openapi-drift:undocumented-route')).map((c) => c.name).sort();
const ghosts = (r) => r.checks.filter((c) => c.name.startsWith('openapi-drift:spec-ghost-route')).map((c) => c.name).sort();

const ROUTER = [
  'import { Hono } from "hono";',
  'function createDeliveryReportsRouter() {',
  '  const router = new Hono();',
  '  router.post("/tallrig", async (c) => c.json({}));',
  '  router.post("/resend", async (c) => c.json({}));',
  '  return router;',
  '}',
  'export const deliveryReports = createDeliveryReportsRouter();',
  '',
].join('\n');
const SERVER = (importSpec, guard) => [
  'import { Hono } from "hono";',
  `import { deliveryReports } from "${importSpec}";`,
  'const app = new Hono();',
  guard,
  'app.route("/v1/delivery-reports", deliveryReports);',
  'export default app;',
  '',
].join('\n');
const BOTH = [['/v1/delivery-reports/tallrig', 'post'], ['/v1/delivery-reports/resend', 'post']];

describe('openapi-drift: mounts in a TypeScript ESM app', () => {
  let tmp;
  beforeEach(() => { tmp = makeTempDir('gt-oa-tsesm-'); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const project = (importSpec, guard, entries) => {
    write(tmp, 'docs/api/openapi.yaml', spec(entries));
    write(tmp, 'apps/api/src/routes/delivery-reports.ts', ROUTER);
    write(tmp, 'apps/api/src/server.ts', SERVER(importSpec, guard));
  };

  it('QUIET: the customer shape (".js" import of a .ts router, wildcard middleware on the line above)', async () => {
    project('./routes/delivery-reports.js', 'app.use("/v1/delivery-reports/*", limiter);', BOTH);
    const r = await run(tmp);
    assert.deepEqual(undoc(r), []);
    assert.deepEqual(ghosts(r), [], 'the documented paths are matched to their handlers');
  });

  it('FIRES: a route of that router missing from the spec is reported under its full URL', async () => {
    project('./routes/delivery-reports.js', 'app.use("/v1/delivery-reports/*", limiter);', [BOTH[0]]);
    assert.deepEqual(undoc(await run(tmp)), ['openapi-drift:undocumented-route:POST:/v1/delivery-reports/resend']);
  });

  it('each cause alone: the ".js" import with no wildcard line; the wildcard line with an extensionless import', async () => {
    project('./routes/delivery-reports.js', '', BOTH);
    assert.deepEqual(undoc(await run(tmp)), [], '".js" written for a .ts file resolves');
    project('./routes/delivery-reports', "app.use('/v1/delivery-reports/*', limiter);", BOTH);
    assert.deepEqual(undoc(await run(tmp)), [], 'a "/*" inside a string does not open a comment');
  });

  it('FIRES: a commented-out mount is still not a mount (line and block comments)', async () => {
    for (const dead of ['// app.route("/v1/delivery-reports", deliveryReports);', '/* app.route("/v1/delivery-reports", deliveryReports); */']) {
      write(tmp, 'docs/api/openapi.yaml', spec(BOTH));
      write(tmp, 'apps/api/src/routes/delivery-reports.ts', ROUTER);
      write(tmp, 'apps/api/src/server.ts', `import { deliveryReports } from "./routes/delivery-reports.js";\n${dead}\n`);
      assert.deepEqual(undoc(await run(tmp)), ['openapi-drift:undocumented-route:POST:/resend', 'openapi-drift:undocumented-route:POST:/tallrig'], dead);
    }
  });

  it('FIRES: a ".js" import that names a different file does not borrow this prefix', async () => {
    write(tmp, 'docs/api/openapi.yaml', spec(BOTH));
    write(tmp, 'apps/api/src/routes/delivery-reports.ts', ROUTER);
    write(tmp, 'apps/api/src/routes/other.ts', 'import { Hono } from "hono";\nexport const deliveryReports = new Hono();\n');
    write(tmp, 'apps/api/src/server.ts', SERVER('./routes/other.js', ''));
    assert.deepEqual(undoc(await run(tmp)), ['openapi-drift:undocumented-route:POST:/resend', 'openapi-drift:undocumented-route:POST:/tallrig']);
  });
});

describe('route-registry: comments are stripped, strings are kept', () => {
  const mounts = (server) => {
    const files = ['/p/server.ts', '/p/r.ts'];
    const src = { '/p/server.ts': server, '/p/r.ts': 'export const r = 1;\n' };
    return analyseMounts(files, (f) => src[f]).forFile('/p/r.ts');
  };
  const head = 'import { r } from "./r.js";\n';

  it('a comment marker inside a string is not a comment', () => {
    for (const line of ['app.use("/a/*", x);', "app.use('/a/*', x);", 'app.use(`/a/*`, x);', 'const u = "http://e.example//x";', 'const s = "// not a comment";']) {
      assert.deepEqual(mounts(`${head}${line}\napp.route("/v1/r", r);\n`).prefixes, ['/v1/r'], line);
    }
  });

  it('a real comment still hides a mount, even with quotes or an apostrophe before it', () => {
    for (const body of ['// app.route("/v1/r", r);', '/* app.route("/v1/r", r); */', "// don't mount: app.route('/v1/r', r);", 'const a = "x"; // app.route("/v1/r", r);', '/* "quoted" */ // app.route("/v1/r", r);']) {
      assert.equal(mounts(`${head}${body}\n`).mounted, false, body);
    }
  });

  it('a block-comment marker inside a line comment does not open a block comment', () => {
    const src = `${head}// the /v1/r/* mount below keeps its own middleware\napp.route("/v1/r", r);\n// see /v1/other/*/x\n`;
    assert.deepEqual(mounts(src).prefixes, ['/v1/r']);
    assert.equal(mounts(`${head}// note /a/* here\n// app.route("/v1/r", r);\n`).mounted, false, 'the next commented line stays a comment');
  });

  it('a quote with no partner does not hide the comment after it (review of PR 9273)', () => {
    const dead = [
      "const t = <p>Don't</p>; // app.route('/v1/r', r);",
      "const q = /['\"]/; // app.route('/v1/r', r);",
      "const b = /`/;\n// app.route('/v1/r', r);\nconst c = `x`;",
      "const t = <p>Don't</p>; /* app.route('/v1/r', r); */",
      "/* app.use('/a/*', x); app.route('/v1/r', r); */",
    ];
    for (const body of dead) assert.equal(mounts(`${head}${body}\n`).mounted, false, body);
  });

  it('an apostrophe in text does not swallow the mount below it', () => {
    assert.deepEqual(mounts(`${head}const t = <p>don't</p>;\napp.route("/v1/r", r);\n`).prefixes, ['/v1/r']);
  });
});
