'use strict';

// Real-world false positives reported by Tallrig (#28925, #28852, #28743):
// Hono `app.route("/build-lease", buildLeaseRoutes(...))` mounts guarded by
// (a) an earlier unconditional `app.use("*" | "/*" | "<prefix>/*", mw)` on the
//     same app instance whose imported/local middleware enforces auth, or
// (b) the mounted sub-app registering `.use("*", auth)` (or `"/*"` / omitted)
//     itself before its routes.
// Every quiet case is paired with hostile positive controls that MUST still fire.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AuthBypass = require('../src/modules/auth-bypass');
const { collectRouterAuthRules, parseUsePath } = require('../src/core/hono-auth-guard');
const { tsToEstree } = require('../src/core/ts-estree-adapter');
const { ParseIndex } = require('../src/core/parse-index');

function loadTypeScript() {
  try { return require('typescript'); } catch {
    try { return require(path.join(__dirname, '..', 'website', 'node_modules', 'typescript')); } catch { return null; }
  }
}

async function scanFiles(files, extraCfg = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-hono-route-auth-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    const checks = [];
    const cfg = { projectRoot: root, ...extraCfg };
    if (extraCfg.ts) cfg.parseIndex = new ParseIndex(root, { ts: extraCfg.ts });
    await new AuthBypass().run(
      { addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); } },
      cfg,
    );
    return checks.filter((c) => !c.passed);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const REAL_AUTH = 'export function controlAuth() { return async (c: any, next: any) => { const a = c.req.header("authorization"); if (!a) return c.json({ error: "unauthorized" }, 401); return next(); }; }\n';
const NOOP_AUTH = 'export function controlAuth() { return async (c: any, next: any) => { console.log(c.req.path); return next(); }; }\n';
const NOOP_REQUIRE_AUTH = 'export function requireAuth() { return async (_c: any, next: any) => next(); }\n';
const NOOP_APIKEY_PARAM_AUTH = 'export function controlAuth(apiKey?: string) { return async (_c: any, next: any) => next(); }\n';
const NOOP_NESTED_REQUIRE_AUTH = 'export function controlAuth() { return function requireAuth(c: any, next: any) { return next(); }; }\n';
const NOOP_NESTED_APIKEY_AUTH = 'export function controlAuth() { return async (apiKey: any, next: any) => next(); }\n';
const DEAD_BRANCH_AUTH = [
  'function innerCheck(c: any) { const a = c.req.header("authorization"); if (!a) return c.json({ error: "unauthorized" }, 401); return null; }',
  'export function controlAuth() { return async (c: any, next: any) => { if (false) { innerCheck(c); } return next(); }; }',
].join('\n') + '\n';
const DEAD_AFTER_RETURN_AUTH = [
  'function innerCheck(c: any) { const a = c.req.header("authorization"); if (!a) return c.json({ error: "unauthorized" }, 401); return null; }',
  'export function controlAuth() { return async (c: any, next: any) => { return next(); innerCheck(c); }; }',
].join('\n') + '\n';
const WRAPPER_AUTH = [
  'function innerCheck(c: any) { const a = c.req.header("authorization"); if (!a) return c.json({ error: "unauthorized" }, 401); return null; }',
  'export function controlAuth() { return async (c: any, next: any) => { const denied = innerCheck(c); if (denied) return denied; return next(); }; }',
].join('\n') + '\n';

const BARE_SUB = 'import { Hono } from "hono";\nexport function buildLeaseRoutes(_t?: unknown) { const r = new Hono(); r.post("/acquire", async (c) => c.json({ ok: true })); return r; }\n';
const SELF_SUB = 'import { Hono } from "hono";\nimport { controlAuth } from "./control-auth";\nexport function buildLeaseRoutes(_t?: unknown, auth = controlAuth()) { const r = new Hono(); r.use("*", auth); r.post("/acquire", async (c) => c.json({ ok: true })); return r; }\n';
const SELF_SUB_SLASH_STAR = 'import { Hono } from "hono";\nimport { controlAuth } from "./control-auth";\nexport function buildLeaseRoutes() { const r = new Hono(); r.use("/*", controlAuth()); r.post("/acquire", async (c) => c.json({ ok: true })); return r; }\n';
const SELF_SUB_OMITTED = 'import { Hono } from "hono";\nimport { controlAuth } from "./control-auth";\nexport function buildLeaseRoutes() { const r = new Hono(); r.use(controlAuth()); r.post("/acquire", async (c) => c.json({ ok: true })); return r; }\n';
const SELF_SUB_ROOT_ONLY = 'import { Hono } from "hono";\nimport { controlAuth } from "./control-auth";\nexport function buildLeaseRoutes() { const r = new Hono(); r.use("/", controlAuth()); r.post("/acquire", async (c) => c.json({ ok: true })); return r; }\n';
const SELF_SUB_MID_WILD = 'import { Hono } from "hono";\nimport { controlAuth } from "./control-auth";\nexport function buildLeaseRoutes() { const r = new Hono(); r.use("/*/admin", controlAuth()); r.post("/acquire", async (c) => c.json({ ok: true })); return r; }\n';
const LATE_SUB = 'import { Hono } from "hono";\nimport { controlAuth } from "./control-auth";\nexport function buildLeaseRoutes() { const r = new Hono(); r.post("/acquire", async (c) => c.json({ ok: true })); r.use("*", controlAuth()); return r; }\n';
const LATE_ON_SUB = 'import { Hono } from "hono";\nimport { controlAuth } from "./control-auth";\nexport function buildLeaseRoutes() { const r = new Hono(); r.on("POST", "/acquire", async (c) => c.json({ ok: true })); r.use("*", controlAuth()); return r; }\n';
const LATE_MOUNT_SUB = 'import { Hono } from "hono";\nimport { controlAuth } from "./control-auth";\nexport function buildLeaseRoutes() { const r = new Hono(); r.mount("/legacy", legacyHandler); r.use("*", controlAuth()); return r; }\n';
const CHAINED_LATE_SUB = 'import { Hono } from "hono";\nimport { controlAuth } from "./control-auth";\nexport function buildLeaseRoutes() { const r = new Hono().post("/acquire", async (c) => c.json({ ok: true })); r.use("*", controlAuth()); return r; }\n';
const CHAINED_INLINE_LATE_SUB = 'import { Hono } from "hono";\nimport { controlAuth } from "./control-auth";\nexport function buildLeaseRoutes() { const r = new Hono().post("/acquire", async (c) => c.json({ ok: true })).use("*", controlAuth()); return r; }\n';
const CHAINED_GUARDED_SUB = 'import { Hono } from "hono";\nimport { controlAuth } from "./control-auth";\nexport function buildLeaseRoutes() { const r = new Hono().use("*", controlAuth()).post("/acquire", async (c) => c.json({ ok: true })); return r; }\n';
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
    ['bare app mounting sub-app with r.use("/*", controlAuth())', {
      'src/control-auth.ts': REAL_AUTH, 'src/build-lease-api.ts': SELF_SUB_SLASH_STAR,
      'src/deploy-api.ts': deployApp('const app = new Hono(); app.route("/build-lease", buildLeaseRoutes()); export default app;', ''),
    }],
    ['bare app mounting sub-app with omitted-path r.use(controlAuth())', {
      'src/control-auth.ts': REAL_AUTH, 'src/build-lease-api.ts': SELF_SUB_OMITTED,
      'src/deploy-api.ts': deployApp('const app = new Hono(); app.route("/build-lease", buildLeaseRoutes()); export default app;', ''),
    }],
    ['bare app mounting chained new Hono().use("*", controlAuth()).post(...)', {
      'src/control-auth.ts': REAL_AUTH, 'src/build-lease-api.ts': CHAINED_GUARDED_SUB,
      'src/deploy-api.ts': deployApp('const app = new Hono(); app.route("/build-lease", buildLeaseRoutes()); export default app;', ''),
    }],
    ['bare app mounting default-exported guarded Hono sub-app instance', {
      'src/control-auth.ts': REAL_AUTH, 'src/admin-routes.ts': DEFAULT_SUB,
      'src/deploy-api.ts': 'import { Hono } from "hono";\nimport adminRoutes from "./admin-routes";\nconst app = new Hono();\napp.route("/admin", adminRoutes);\nexport default app;\n',
    }],
    ['wrapper middleware unconditionally delegating to inner auth helper', {
      'src/control-auth.ts': WRAPPER_AUTH, 'src/build-lease-api.ts': BARE_SUB,
      'src/deploy-api.ts': deployApp('const app = new Hono(); app.use("*", controlAuth()); app.route("/build-lease", buildLeaseRoutes()); export default app;'),
    }],
    ['unresolved external auth middleware requireAuth() by callee name', {
      'src/control-auth.ts': REAL_AUTH, 'src/build-lease-api.ts': BARE_SUB,
      'src/deploy-api.ts': deployApp('import { requireAuth } from "@acme/auth";\nconst app = new Hono(); app.use("*", requireAuth()); app.route("/build-lease", buildLeaseRoutes()); export default app;', ''),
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
    ['exact non-wildcard app.use("/build-lease", controlAuth()) does NOT guard sub-routes', REAL_AUTH, BARE_SUB,
      deployApp('const app = new Hono(); app.use("/build-lease", controlAuth()); app.route("/build-lease", buildLeaseRoutes()); export default app;')],
    ['exact root app.use("/", controlAuth()) does NOT guard mounted sub-app', REAL_AUTH, BARE_SUB,
      deployApp('const app = new Hono(); app.use("/", controlAuth()); app.route("/build-lease", buildLeaseRoutes()); export default app;')],
    ['embedded wildcard app.use("/*/admin", controlAuth()) fails closed', REAL_AUTH, BARE_SUB,
      deployApp('const app = new Hono(); app.use("/*/admin", controlAuth()); app.route("/build-lease", buildLeaseRoutes()); export default app;')],
    ['sub-app with exact r.use("/", controlAuth()) is rejected', REAL_AUTH, SELF_SUB_ROOT_ONLY,
      deployApp('const app = new Hono(); app.route("/build-lease", buildLeaseRoutes()); export default app;', '')],
    ['sub-app with embedded wildcard r.use("/*/admin", controlAuth()) is rejected', REAL_AUTH, SELF_SUB_MID_WILD,
      deployApp('const app = new Hono(); app.route("/build-lease", buildLeaseRoutes()); export default app;', '')],
    ['project-local middleware that is a no-op is rejected on app.use', NOOP_AUTH, BARE_SUB,
      deployApp('const app = new Hono(); app.use("*", controlAuth()); app.route("/build-lease", buildLeaseRoutes()); export default app;')],
    ['project-local no-op named requireAuth() cannot self-match its own name', NOOP_REQUIRE_AUTH, BARE_SUB,
      deployApp('import { requireAuth } from "./control-auth";\nconst app = new Hono(); app.use("*", requireAuth()); app.route("/build-lease", buildLeaseRoutes()); export default app;', '')],
    ['inline named function requireAuth(c, next) no-op cannot self-match its own name', REAL_AUTH, BARE_SUB,
      deployApp("const app = new Hono(); app.use('*', function requireAuth(c: any, next: any) { return next(); }); app.route('/build-lease', buildLeaseRoutes()); export default app;", '')],
    ['no-op factory with unused apiKey parameter cannot self-match its own parameter', NOOP_APIKEY_PARAM_AUTH, BARE_SUB,
      deployApp('const app = new Hono(); app.use("*", controlAuth()); app.route("/build-lease", buildLeaseRoutes()); export default app;')],
    ['no-op factory returning nested named function requireAuth cannot self-match nested name', NOOP_NESTED_REQUIRE_AUTH, BARE_SUB,
      deployApp('const app = new Hono(); app.use("*", controlAuth()); app.route("/build-lease", buildLeaseRoutes()); export default app;')],
    ['no-op factory returning nested arrow with unused apiKey parameter cannot self-match nested param', NOOP_NESTED_APIKEY_AUTH, BARE_SUB,
      deployApp('const app = new Hono(); app.use("*", controlAuth()); app.route("/build-lease", buildLeaseRoutes()); export default app;')],
    ['middleware with auth helper only inside dead if (false) branch is rejected', DEAD_BRANCH_AUTH, BARE_SUB,
      deployApp('const app = new Hono(); app.use("*", controlAuth()); app.route("/build-lease", buildLeaseRoutes()); export default app;')],
    ['middleware with auth helper only after return next() is rejected', DEAD_AFTER_RETURN_AUTH, BARE_SUB,
      deployApp('const app = new Hono(); app.use("*", controlAuth()); app.route("/build-lease", buildLeaseRoutes()); export default app;')],
    ['benign cors({ allowHeaders: ["x-signature", "authorization"] }) cannot masquerade as auth', REAL_AUTH, BARE_SUB,
      deployApp('import { cors } from "hono/cors";\nconst app = new Hono(); app.use("*", cors({ allowHeaders: ["x-signature", "authorization"] })); app.route("/build-lease", buildLeaseRoutes()); export default app;', '')],
    ['caller overriding sub-app auth parameter with a no-op', REAL_AUTH, SELF_SUB,
      deployApp('const app = new Hono(); app.route("/build-lease", buildLeaseRoutes({}, async (_c: any, next: any) => next())); export default app;', '')],
    ['caller spreading arguments before auth parameter fails closed', REAL_AUTH, SELF_SUB,
      deployApp('const app = new Hono(); const args: any[] = [{}, async (_c: any, next: any) => next()]; app.route("/build-lease", buildLeaseRoutes(...args)); export default app;', '')],
    ['sub-app registering route BEFORE r.use("*", auth)', REAL_AUTH, LATE_SUB,
      deployApp('const app = new Hono(); app.route("/build-lease", buildLeaseRoutes()); export default app;', '')],
    ['sub-app registering r.on() BEFORE r.use("*", auth)', REAL_AUTH, LATE_ON_SUB,
      deployApp('const app = new Hono(); app.route("/build-lease", buildLeaseRoutes()); export default app;', '')],
    ['sub-app registering r.mount() BEFORE r.use("*", auth)', REAL_AUTH, LATE_MOUNT_SUB,
      deployApp('const app = new Hono(); app.route("/build-lease", buildLeaseRoutes()); export default app;', '')],
    ['sub-app chaining new Hono().post(...) BEFORE r.use("*", auth)', REAL_AUTH, CHAINED_LATE_SUB,
      deployApp('const app = new Hono(); app.route("/build-lease", buildLeaseRoutes()); export default app;', '')],
    ['sub-app chaining new Hono().post(...).use("*", auth)', REAL_AUTH, CHAINED_INLINE_LATE_SUB,
      deployApp('const app = new Hono(); app.route("/build-lease", buildLeaseRoutes()); export default app;', '')],
    ['conditional if (flag) app.use("*", controlAuth())', REAL_AUTH, BARE_SUB,
      deployApp('const app = new Hono(); if (process.env.ENABLE_AUTH) { app.use("*", controlAuth()); } app.route("/build-lease", buildLeaseRoutes()); export default app;')],
    ['loop for-of around app.use("*", controlAuth()) is conditional', REAL_AUTH, BARE_SUB,
      deployApp('const app = new Hono(); for (const _ of items) { app.use("*", controlAuth()); } app.route("/build-lease", buildLeaseRoutes()); export default app;')],
    ['while loop around app.use("*", controlAuth()) is conditional', REAL_AUTH, BARE_SUB,
      deployApp('const app = new Hono(); while (cond) { app.use("*", controlAuth()); } app.route("/build-lease", buildLeaseRoutes()); export default app;')],
    ['try block around app.use("*", controlAuth()) is conditional', REAL_AUTH, BARE_SUB,
      deployApp('const app = new Hono(); try { app.use("*", controlAuth()); } catch {} app.route("/build-lease", buildLeaseRoutes()); export default app;')],
    ['conditional if (flag) r.use("*", controlAuth()) inside sub-app', REAL_AUTH, COND_SUB,
      deployApp('const app = new Hono(); app.route("/build-lease", buildLeaseRoutes()); export default app;', '')],
    ['unparseable file with commented-out app.use fails closed (no regex fallback)', REAL_AUTH, BARE_SUB,
      'import { Hono } from "hono";\nconst app = new Hono();\n// app.use("*", controlAuth());\nconst broken = ((;\napp.route("/build-lease", buildLeaseRoutes());\nexport default app;\n'],
  ];

  for (const [label, authSrc, subSrc, deploySrc] of flagCases) {
    it(`CONTROL (MUST FLAG): ${label}`, async () => {
      const f = await scanFiles({ 'src/control-auth.ts': authSrc, 'src/build-lease-api.ts': subSrc, 'src/deploy-api.ts': deploySrc });
      assert.equal(f.length, 1);
      assert.match(f[0].meta.message, /ROUTE \/build-lease/);
    });
  }

  it('parseUsePath rejects embedded wildcards and distinguishes exact vs trailing wildcard', () => {
    assert.deepEqual(parseUsePath('*'), { prefix: '', wildcard: true, isAllWildcard: true });
    assert.deepEqual(parseUsePath('/*'), { prefix: '', wildcard: true, isAllWildcard: true });
    assert.deepEqual(parseUsePath('/'), { prefix: '', wildcard: false, isAllWildcard: false });
    assert.deepEqual(parseUsePath('/build-lease/*'), { prefix: '/build-lease', wildcard: true, isAllWildcard: false });
    assert.deepEqual(parseUsePath('/build-lease'), { prefix: '/build-lease', wildcard: false, isAllWildcard: false });
    assert.equal(parseUsePath('/*/admin'), null);
    assert.equal(parseUsePath('/v1/*/admin'), null);
    assert.equal(parseUsePath('/v1/*/admin/*'), null);
    assert.equal(parseUsePath('/**'), null);
  });

  it('tsToEstree attaches start/end spans on FunctionDeclaration, FunctionExpression, ArrowFunctionExpression', (t) => {
    const ts = loadTypeScript();
    if (!ts) { t.skip('typescript not installed'); return; }
    const src = 'export function a() { return 1; }\nconst b = function() { return 2; };\nconst c = () => 3;\n';
    const sf = ts.createSourceFile('sample.ts', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const ast = tsToEstree(sf, sf, ts);
    const fnDecl = ast.body[0];
    const fnExpr = ast.body[1].declarations[0].init;
    const arrowFn = ast.body[2].declarations[0].init;
    for (const [name, node] of [['FunctionDeclaration', fnDecl], ['FunctionExpression', fnExpr], ['ArrowFunctionExpression', arrowFn]]) {
      assert.equal(node.type, name);
      assert.equal(typeof node.start, 'number', `${name} must have numeric start`);
      assert.equal(typeof node.end, 'number', `${name} must have numeric end`);
      assert.ok(node.end > node.start, `${name} end must exceed start`);
    }
  });

  it('sibling function app.use does not leak when parsed via TypeScript tsToEstree adapter', async (t) => {
    const ts = loadTypeScript();
    if (!ts) { t.skip('typescript not installed'); return; }
    const f = await scanFiles({
      'src/control-auth.ts': REAL_AUTH,
      'src/build-lease-api.ts': BARE_SUB,
      'src/deploy-api.ts': deployApp('export function a() { const app = new Hono(); app.use("*", controlAuth()); return app; }\nexport function b() { const app = new Hono(); app.route("/build-lease", buildLeaseRoutes()); return app; }'),
    }, { ts });
    assert.equal(f.length, 1);
    assert.match(f[0].meta.message, /ROUTE \/build-lease/);
  });

  it('collectRouterAuthRules fails closed when AST nodes lack start/end ranges', () => {
    const fakeAst = {
      type: 'Program',
      body: [
        {
          type: 'FunctionDeclaration',
          id: { type: 'Identifier', name: 'a' },
          params: [],
          // Deliberately missing start/end/range on function node
          body: {
            type: 'BlockStatement',
            body: [{
              type: 'ExpressionStatement',
              expression: {
                type: 'CallExpression',
                start: 10,
                end: 30,
                callee: {
                  type: 'MemberExpression',
                  computed: false,
                  object: { type: 'Identifier', name: 'app' },
                  property: { type: 'Identifier', name: 'use' },
                },
                arguments: [{ type: 'Literal', value: '*' }, { type: 'Identifier', name: 'requireAuth' }],
              },
            }],
          },
        },
        {
          // Top-level app.use call deliberately missing start/end/range
          type: 'ExpressionStatement',
          expression: {
            type: 'CallExpression',
            callee: {
              type: 'MemberExpression',
              computed: false,
              object: { type: 'Identifier', name: 'app' },
              property: { type: 'Identifier', name: 'use' },
            },
            arguments: [{ type: 'Literal', value: '*' }, { type: 'Identifier', name: 'requireAuth' }],
          },
        },
      ],
    };
    const fakeParseIndex = { parse: () => ({ ok: true, dialect: 'estree', ast: fakeAst }) };
    const { rules } = collectRouterAuthRules({
      file: 'src/app.js',
      content: 'function a() { app.use("*", requireAuth); } app.use("*", requireAuth);',
      kindOf: () => 'unknown',
      kindOfFor: () => () => 'unknown',
      hasAuth: () => true,
      withoutInertGuards: (s) => s,
      stripComments: (s) => s,
      parseIndex: fakeParseIndex,
    });
    assert.deepEqual(rules, []);
  });
});
