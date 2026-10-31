'use strict';

// Precision from the 2026-10-31 full scans of two platforms (synthetic
// fixtures, not their code). Each exemption is a control pair: the shape that
// must go quiet, and the neighbouring shape that must keep firing.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AuthBypass = require('../src/modules/auth-bypass');

async function findings(content, rel = 'src/server.ts') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-authbypass-scoped-'));
  try {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    const checks = [];
    await new AuthBypass().run({ addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); } }, { projectRoot: root });
    return checks.filter((c) => !c.passed);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const ids = (f) => f.map((x) => x.id.split(':').slice(0, 2).join(':'));
const HONO = 'import { Hono } from "hono";\nconst app = new Hono();\n';

describe('authBypass — credential checked inside the handler', () => {
  it('named handler with a constant-time token compare returning 404 is protected', async () => {
    const f = await findings(HONO + [
      'function handleSetup(c) {',
      '  if (!setupTokenMatches(c.req.header("x-setup"))) return c.text("not found", 404);',
      '  return c.json({ ok: true });',
      '}',
      'app.post("/setup/init", handleSetup);',
    ].join('\n'));
    assert.deepEqual(ids(f), []);
  });

  it('arrow-const handler comparing with timingSafeEqual is protected', async () => {
    const f = await findings(HONO + [
      'const handle = async (c) => {',
      '  const ok = crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));',
      '  if (!ok) return c.json({}, 401);',
      '  return c.json({ ok });',
      '};',
      'app.post("/jobs/run", handle);',
    ].join('\n'));
    assert.deepEqual(ids(f), []);
  });

  it('CONTROL: a named handler with no check still fires', async () => {
    const f = await findings(HONO + [
      'function handleSetup(c) { return c.json({ ok: true }); }',
      'app.post("/setup/init", handleSetup);',
    ].join('\n'));
    assert.deepEqual(ids(f), ['auth-bypass:src/server.ts']);
  });

  it('CONTROL: a mutating inline route with no auth anywhere fires', async () => {
    const f = await findings(HONO + 'app.post("/orders", async (c) => c.json(await create(await c.req.json())));\n');
    assert.deepEqual(ids(f), ['auth-bypass:src/server.ts']);
  });
});

describe('authBypass — loopback', () => {
  it('a route behind an isOnBoxCaller guard is quiet when it is not a control route', async () => {
    const f = await findings(HONO + [
      'app.post("/internal/ingest", async (c) => {',
      '  if (!isOnBoxCaller(c)) return c.text("no", 403);',
      '  return c.json({ ok: true });',
      '});',
    ].join('\n'));
    assert.deepEqual(ids(f), []);
  });

  it('a loopback bind visible in the module silences ordinary routes', async () => {
    const f = await findings(HONO + [
      'app.post("/ingest", async (c) => c.json({ ok: true }));',
      'Bun.serve({ hostname: "127.0.0.1", port: 8080, fetch: app.fetch });',
    ].join('\n'));
    assert.deepEqual(ids(f), []);
  });

  it('CONTROL: loopback guard in front of /deploy is a distinct lower-confidence finding', async () => {
    const f = await findings(HONO + [
      'app.post("/deploy", async (c) => {',
      '  if (!isOnBoxCaller(c)) return c.text("no", 403);',
      '  return c.json({ started: true });',
      '});',
    ].join('\n'));
    assert.deepEqual(ids(f), ['auth-bypass:loopback-only']);
    assert.equal(f[0].meta.severity, 'warning');
    assert.match(f[0].meta.message, /control route relies only on loopback; reachable by any process on the host/);
  });

  it('CONTROL: a loopback bind does not excuse /rollback either', async () => {
    const f = await findings(HONO + [
      'app.post("/rollback", async (c) => c.json({ ok: true }));',
      'serve({ hostname: "127.0.0.1", fetch: app.fetch });',
    ].join('\n'));
    assert.deepEqual(ids(f), ['auth-bypass:loopback-only']);
  });

  it('CONTROL: a control route with a bearer check is plainly protected (no finding at all)', async () => {
    const f = await findings(HONO + [
      'app.post("/deploy", async (c) => {',
      '  if (!isOnBoxCaller(c)) return c.text("no", 403);',
      '  if (c.req.header("authorization") !== `Bearer ${process.env.DEPLOY_TOKEN}`) return c.text("no", 401);',
      '  return c.json({ started: true });',
      '});',
    ].join('\n'));
    assert.deepEqual(ids(f), []);
  });
});

describe('authBypass — path token and "public by design"', () => {
  it('an unguessable token in the path that the handler reads is the credential', async () => {
    const f = await findings(HONO + [
      'app.get("/handoff/:token", async (c) => {',
      '  const row = await lookup(c.req.param("token"));',
      '  if (!row) return c.notFound();',
      '  return c.json(row);',
      '});',
    ].join('\n'));
    assert.deepEqual(ids(f), []);
  });

  it('CONTROL: a token param the handler never reads, and an :id param, still fire', async () => {
    const a = await findings(HONO + 'app.post("/handoff/:token", async (c) => c.json({ ok: true }));\n');
    assert.deepEqual(ids(a), ['auth-bypass:src/server.ts']);
    const b = await findings(HONO + 'app.post("/users/:id", async (c) => c.json(await del(c.req.param("id"))));\n');
    assert.deepEqual(ids(b), ['auth-bypass:src/server.ts']);
  });

  it('"public by design" with a stated reason suppresses', async () => {
    const f = await findings(HONO + [
      '// Public by design: usernames are public on every profile page.',
      'app.get("/lookup", async (c) => c.json(await find(c.req.query())));',
    ].join('\n'));
    assert.deepEqual(ids(f), []);
  });

  it('CONTROL: a bare "public by design" does not suppress', async () => {
    const f = await findings(HONO + [
      '// public by design',
      'app.post("/lookup", async (c) => c.json(await find(await c.req.json())));',
    ].join('\n'));
    assert.deepEqual(ids(f), ['auth-bypass:src/server.ts']);
  });
});

// Review of PR 7636 (security rule: every exemption needs an enforcement, not a
// mention). Each fixture below is the must-FIRE half of a control pair.
const FIRES = ['auth-bypass:src/server.ts'];

describe('authBypass — a loopback bind belongs to the route\'s own server', () => {
  it('CONTROL: a DB/Redis client host:"localhost" does not silence an admin route', async () => {
    const f = await findings(HONO + [
      'const db = connect({ host: "localhost", port: 5432 });',
      'app.post("/admin/users/delete", async (c) => c.json(await db.del(await c.req.json())));',
    ].join('\n'));
    assert.deepEqual(ids(f), FIRES);
  });

  it('CONTROL: app on 0.0.0.0 plus an internal server on 127.0.0.1 -- the route on app fires', async () => {
    const f = await findings([
      'const express = require("express");',
      'const app = express(); const internal = express();',
      'app.post("/orders", (req, res) => res.json({ ok: true }));',
      'app.listen(3000, "0.0.0.0");',
      'internal.listen(8080, "127.0.0.1");',
    ].join('\n'), 'src/server.js');
    assert.deepEqual(ids(f), ['auth-bypass:src/server.js']);
  });

  it('a route on the loopback-bound server object is quiet', async () => {
    const f = await findings([
      'const express = require("express");',
      'const internal = express();',
      'internal.post("/ingest", (req, res) => res.json({ ok: true }));',
      'internal.listen(8080, "127.0.0.1");',
    ].join('\n'), 'src/server.js');
    assert.deepEqual(ids(f), []);
  });
});

describe('authBypass — a guard counts only when it gates', () => {
  const route = (...body) => HONO + ['app.post("/ingest", async (c) => {', ...body, '  return c.json({ ok: true });', '});'].join('\n');
  it('CONTROL: an alias, an ignored call and a comment of isOnBoxCaller all fire', async () => {
    assert.deepEqual(ids(await findings(route('  const x = isOnBoxCaller;'))), FIRES);
    assert.deepEqual(ids(await findings(route('  isOnBoxCaller(c);'))), FIRES);
    assert.deepEqual(ids(await findings(route('  // isOnBoxCaller(c) would reject here'))), FIRES);
  });
  it('`if (!isOnBoxCaller(c)) return` and middleware in the arguments gate', async () => {
    assert.deepEqual(ids(await findings(route('  if (!isOnBoxCaller(c)) return c.text("no", 403);'))), []);
    assert.deepEqual(ids(await findings(HONO + 'app.post("/ingest", isOnBoxCaller, async (c) => c.json({}));\n')), []);
  });
});

describe('authBypass — a credential mention is not enforcement', () => {
  const route = (...body) => HONO + ['app.post("/ingest", async (c) => {', ...body, '  return c.json({ ok: true });', '});'].join('\n');
  it('CONTROL: Bearer / authorization in a log line, or read and never compared, fire', async () => {
    assert.deepEqual(ids(await findings(route('  console.log("Bearer", c.req.header("authorization"));'))), FIRES);
    assert.deepEqual(ids(await findings(route('  const auth = c.req.header("authorization");'))), FIRES);
    assert.deepEqual(ids(await findings(route('  // requires a Bearer token'))), FIRES);
  });
  it('CONTROL: a token compare whose result is ignored fires', async () => {
    assert.deepEqual(ids(await findings(route('  const ok = timingSafeEqual(a, b);'))), FIRES);
    assert.deepEqual(ids(await findings(route('  timingSafeEqual(a, b);'))), FIRES);
  });
  it('a compare whose result reaches a rejecting branch is enforcement', async () => {
    assert.deepEqual(ids(await findings(route('  const ok = timingSafeEqual(a, b);', '  if (!ok) return c.json({}, 401);'))), []);
    assert.deepEqual(ids(await findings(route('  if (c.req.header("authorization") !== expected) throw new Error("no");'))), []);
  });
});

describe('authBypass — path token must be verified, not merely read', () => {
  it('CONTROL: :token read but never compared fires; so do :key, :code and :ticket', async () => {
    const read = HONO + 'app.get("/handoff/:token", async (c) => { const t = c.req.param("token"); return c.json({ t }); });\n';
    assert.deepEqual(ids(await findings(read)), FIRES);
    for (const p of ['key', 'code', 'ticket']) {
      const src = HONO + `app.post("/x/:${p}", async (c) => { if (!(await check(c.req.param("${p}")))) return c.text("no", 404); return c.json({}); });\n`;
      assert.deepEqual(ids(await findings(src)), FIRES, p);
    }
  });
  it('a :token passed to a verify call with a rejecting branch is the credential', async () => {
    const src = HONO + 'app.post("/redeem/:token", async (c) => { const ok = await verifyRedeem(c.req.param("token")); if (!ok) return c.notFound(); return c.json({}); });\n';
    assert.deepEqual(ids(await findings(src)), []);
  });
});

describe('authBypass — "public by design" needs a recognised reason', () => {
  it('CONTROL: filler words do not suppress', async () => {
    const f = await findings(HONO + '// public by design, trust me it is fine\napp.get("/lookup", async (c) => c.json({}));\n');
    assert.deepEqual(ids(f), FIRES);
  });
  it('CONTROL: a read-only reason does not excuse a mutating route', async () => {
    const f = await findings(HONO + '// public by design: public read of usernames\napp.post("/lookup", async (c) => c.json({}));\n');
    assert.deepEqual(ids(f), FIRES);
  });
  it('a recognised reason suppresses (webhook signature verified, any method)', async () => {
    const f = await findings(HONO + '// public by design: webhook signature verified upstream\napp.post("/intake", async (c) => c.json({}));\n');
    assert.deepEqual(ids(f), []);
  });
});

describe('authBypass — an awaited admin gate must reject, and an empty-body guard is inert', () => {
  const NEXT = 'src/app/api/scan/fleet/route.ts';
  const next = (...body) => ['export async function POST(req) {', ...body, '  return Response.json({ ok: true });', '}'].join('\n');
  const nextIds = (f) => f.map((x) => x.id);

  it('Next route: `if (!(await isAdminRequestSameOriginAsync(req))) return 403` is enforcement (quiet)', async () => {
    const f = await findings(next('  if (!(await isAdminRequestSameOriginAsync(req))) {', '    return Response.json({ error: "Admin only" }, { status: 403 });', '  }'), NEXT);
    assert.deepEqual(nextIds(f), []);
  });

  it('CONTROL: the same gate with an EMPTY body fires (Next and Express shapes)', async () => {
    const f = await findings(next('  if (!(await isAdmin(req))) {}'), NEXT);
    assert.deepEqual(nextIds(f), ['auth-bypass:' + NEXT]);
    const g = await findings(HONO + 'app.post("/ingest", async (c) => { if (!(await isAdmin(c))) {} return c.json({}); });\n');
    assert.deepEqual(ids(g), FIRES);
    const h = await findings(next('  if (!(await isAdmin(req))) { console.log("not admin"); }'), NEXT);
    assert.deepEqual(nextIds(h), ['auth-bypass:' + NEXT]);
  });

  it('CONTROL: a failure branch that logs, counts or sets a status WITHOUT returning falls through and fires', async () => {
    for (const branch of [
      "{ log('x'); }",
      '{ metrics.inc(); }',
      '{ res.status(403); }',
      '{ res.status(403).end(); }',
      '{ res.status(403).json({ error: "no" }); }',
    ]) {
      const f = await findings(next(`  if (!isAdmin(req)) ${branch}`), NEXT);
      assert.deepEqual(nextIds(f), ['auth-bypass:' + NEXT], branch);
    }
  });

  it('a failure branch that exits is enforcement: return, throw, return res.status().json(), next(err), process.exit', async () => {
    for (const branch of [
      '{ return; }',
      '{ throw new Error("no"); }',
      '{ return res.status(403).json({ error: "no" }); }',
      '{ metrics.inc(); return; }',
      '{ next(new Error("no")); return; }',
      '{ process.exit(1); }',
    ]) {
      const f = await findings(next(`  if (!isAdmin(req)) ${branch}`), NEXT);
      assert.deepEqual(nextIds(f), [], branch);
    }
  });

  it('CONTROL: a no-argument next() passes the request on, so it is not enforcement (even with a return)', async () => {
    for (const branch of ['{ return next(); }', '{ next(); return; }', "{ return next('route'); }"]) {
      const f = await findings(next(`  if (!isAdmin(req)) ${branch}`), NEXT);
      assert.deepEqual(nextIds(f), ['auth-bypass:' + NEXT], branch);
    }
    const ok = await findings(next("  if (!isAdmin(req)) { return next(new Error('no')); }"), NEXT);
    assert.deepEqual(nextIds(ok), []);
  });

  it('CONTROL: expression-statement guards with no early exit fire', async () => {
    for (const stmt of [
      '  isAdmin(req) || res.status(403).end();',
      '  isAdmin(req) ? null : res.status(403).end();',
      '  const ok = isAdmin(req) ? true : res.status(403).end();',
      '  await isAdmin(req) || res.status(403).end();',
    ]) {
      const f = await findings(next(stmt), NEXT);
      assert.deepEqual(nextIds(f), ['auth-bypass:' + NEXT], stmt);
    }
  });

  it('decision: a RETURNED guard expression exits the handler, so it stays a guard; an if-wrapped one is judged as an if', async () => {
    const r = await findings(next('  return isAdmin(req) || res.status(403).end();'), NEXT);
    assert.deepEqual(nextIds(r), []);
    const w = await findings(next('  if (!(isAdmin(req) || res.status(403).end())) {}'), NEXT);
    assert.deepEqual(nextIds(w), ['auth-bypass:' + NEXT]);
  });

  it('CONTROL: success form with an else -- the else is the failure path and must exit', async () => {
    const bad = await findings(next('  if (await isAdmin(req)) { doWork(); } else { doWork(); }'), NEXT);
    assert.deepEqual(nextIds(bad), ['auth-bypass:' + NEXT]);
    const good = await findings(next('  if (await isAdmin(req)) { doWork(); } else { return res.status(403).end(); }'), NEXT);
    assert.deepEqual(nextIds(good), []);
  });

  it('`return void 0;` and `return res;` are exits', async () => {
    for (const branch of ['{ return void 0; }', '{ return res; }']) {
      const f = await findings(next(`  if (!isAdmin(req)) ${branch}`), NEXT);
      assert.deepEqual(nextIds(f), [], branch);
    }
  });

  it('a positive gate that does work inside the branch is not mistaken for an empty guard', async () => {
    const f = await findings(next('  if (await isAdmin(req)) { await run(); }'), NEXT);
    assert.deepEqual(nextIds(f), []);
  });
});
