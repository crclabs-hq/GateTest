'use strict';

// Real-world false positives reported by Tallrig (#28925, #28852, #28743):
// Hono `app.route("/build-lease", buildLeaseRoutes(...))` mounts guarded by
// (a) an earlier unconditional `app.use("*" | "<prefix>/*", mw)` on the same app
//     instance whose imported/local middleware enforces auth, or
// (b) the mounted sub-app registering `.use("*", auth)` itself before its routes.
// Every quiet case is paired with hostile positive controls that MUST still fire.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AuthBypass = require('../src/modules/auth-bypass');

async function scanFiles(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-hono-route-auth-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    const checks = [];
    await new AuthBypass().run(
      { addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); } },
      { projectRoot: root },
    );
    return checks.filter((c) => !c.passed);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const REAL_AUTH = 'export function controlAuth() { return async (c: any, next: any) => { const a = c.req.header("authorization"); if (!a) return c.json({ error: "unauthorized" }, 401); return next(); }; }\n';
const NOOP_AUTH = 'export function controlAuth() { return async (c: any, next: any) => { console.log(c.req.path); return next(); }; }\n';
const BARE_SUB = 'import { Hono } from "hono";\nexport function buildLeaseRoutes(_t?: unknown) { const r = new Hono(); r.post("/acquire", async (c) => c.json({ ok: true })); return r; }\n';
const SELF_SUB = 'import { Hono } from "hono";\nimport { controlAuth } from "./control-auth";\nexport function buildLeaseRoutes(_t?: unknown, auth = controlAuth()) { const r = new Hono(); r.use("*", auth); r.post("/acquire", async (c) => c.json({ ok: true })); return r; }\n';
const LATE_SUB = 'import { Hono } from "hono";\nimport { controlAuth } from "./control-auth";\nexport function buildLeaseRoutes() { const r = new Hono(); r.post("/acquire", async (c) => c.json({ ok: true })); r.use("*", controlAuth()); return r; }\n';
const COND_SUB = 'import { Hono } from "hono";\nimport { controlAuth } from "./control-auth";\nexport function buildLeaseRoutes() { const r = new Hono(); if (process.env.ENABLE_AUTH) { r.use("*", controlAuth()); } r.post("/acquire", async (c) => c.json({ ok: true })); return r; }\n';
const DEFAULT_SUB = 'import { Hono } from "hono";\nimport { controlAuth } from "./control-auth";\nconst adminRoutes = new Hono();\nadminRoutes.use("*", controlAuth());\nadminRoutes.post("/purge", async (c) => c.json({ ok: true }));\nexport default adminRoutes;\n';

const deployApp = (body, extraImport = 'import { controlAuth } from "./control-auth";\n') =>
  `import { Hono } from "hono";\n${extraImport}import { buildLeaseRoutes } from "./build-lease-api";\n${body}\n`;

describe('authBypass — Hono app.route() mounts (#28925, #28852, #28743)', () => {
  const quietCases = [
    ['app.use("*", controlAuth()) before app.route("/build-lease", ...)', {
      'src/control-auth.ts': REAL_AUTH, 'src/build-lease-api.ts': BARE_SUB,
      'src/deploy-api.ts': deployApp('export function createApp(t: unknown) { const app = new Hono(); app.use("*", controlAuth()); app.route("/build-lease", buildLeaseRoutes(t)); return app; }'),
    }],
    ['path-scoped app.use("/build-lease/*", controlAuth()) before app.route', {
      'src/control-auth.ts': REAL_AUTH, 'src/build-lease-api.ts': BARE_SUB,
      'src/deploy-api.ts': deployApp('const app = new Hono(); app.use("/build-lease/*", controlAuth()); app.route("/build-lease", buildLeaseRoutes()); export default app;'),
    }],
    ['bare app mounting sub-app with r.use("*", auth) default controlAuth()', {
      'src/control-auth.ts': REAL_AUTH, 'src/build-lease-api.ts': SELF_SUB,
      'src/deploy-api.ts': deployApp('const app = new Hono(); app.route("/build-lease", buildLeaseRoutes({})); export default app;', ''),
    }],
    ['bare app mounting default-exported guarded Hono sub-app instance', {
      'src/control-auth.ts': REAL_AUTH, 'src/admin-routes.ts': DEFAULT_SUB,
      'src/deploy-api.ts': 'import { Hono } from "hono";\nimport adminRoutes from "./admin-routes";\nconst app = new Hono();\napp.route("/admin", adminRoutes);\nexport default app;\n',
    }],
  ];

  for (const [label, files] of quietCases) {
    it(`QUIET: ${label}`, async () => {
      const f = await scanFiles(files);
      assert.deepEqual(f.map((x) => x.id), []);
    });
  }

  const flagCases = [
    ['app.route registered BEFORE app.use("*", controlAuth())', REAL_AUTH, BARE_SUB,
      deployApp('const app = new Hono(); app.route("/build-lease", buildLeaseRoutes()); app.use("*", controlAuth()); export default app;')],
    ['app.use on a DIFFERENT app instance', REAL_AUTH, BARE_SUB,
      deployApp('const other = new Hono(); other.use("*", controlAuth()); const app = new Hono(); app.route("/build-lease", buildLeaseRoutes()); export default app;')],
    ['app.use("*", controlAuth()) in sibling function does not leak', REAL_AUTH, BARE_SUB,
      deployApp('export function a() { const app = new Hono(); app.use("*", controlAuth()); return app; }\nexport function b() { const app = new Hono(); app.route("/build-lease", buildLeaseRoutes()); return app; }')],
    ['non-matching prefix app.use("/other/*", controlAuth())', REAL_AUTH, BARE_SUB,
      deployApp('const app = new Hono(); app.use("/other/*", controlAuth()); app.route("/build-lease", buildLeaseRoutes()); export default app;')],
    ['project-local middleware that is a no-op is rejected on app.use', NOOP_AUTH, BARE_SUB,
      deployApp('const app = new Hono(); app.use("*", controlAuth()); app.route("/build-lease", buildLeaseRoutes()); export default app;')],
    ['caller overriding sub-app auth parameter with a no-op', REAL_AUTH, SELF_SUB,
      deployApp('const app = new Hono(); app.route("/build-lease", buildLeaseRoutes({}, async (_c: any, next: any) => next())); export default app;', '')],
    ['sub-app registering route BEFORE r.use("*", auth)', REAL_AUTH, LATE_SUB,
      deployApp('const app = new Hono(); app.route("/build-lease", buildLeaseRoutes()); export default app;', '')],
    ['conditional if (flag) app.use("*", controlAuth())', REAL_AUTH, BARE_SUB,
      deployApp('const app = new Hono(); if (process.env.ENABLE_AUTH) { app.use("*", controlAuth()); } app.route("/build-lease", buildLeaseRoutes()); export default app;')],
    ['conditional if (flag) r.use("*", controlAuth()) inside sub-app', REAL_AUTH, COND_SUB,
      deployApp('const app = new Hono(); app.route("/build-lease", buildLeaseRoutes()); export default app;', '')],
  ];

  for (const [label, authSrc, subSrc, deploySrc] of flagCases) {
    it(`CONTROL (MUST FLAG): ${label}`, async () => {
      const f = await scanFiles({ 'src/control-auth.ts': authSrc, 'src/build-lease-api.ts': subSrc, 'src/deploy-api.ts': deploySrc });
      assert.equal(f.length, 1);
      assert.match(f[0].meta.message, /ROUTE \/build-lease/);
    });
  }
});
