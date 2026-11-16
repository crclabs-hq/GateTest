'use strict';

// Guard shapes on a Next.js route. A guard's own definition decides whether a
// discarded or untested result matters, read through the import graph:
//   verdict  -- in the repo, its failure path returns a value, Response included
//               (requireActor returns { ok, response }): the result must be
//               tested by an `if` that exits.
//   stops    -- in the repo, throws (or calls next/navigation redirect() and
//               friends): a guard whether the result is discarded or used.
//               A guard that RETURNS a Response is a verdict: the caller must
//               return it.
//   unresolved -- a package import or a member call (`auth.protect`): counts
//               as a guard, as it always has; it never produces a finding.
// Each rule has its control: the quiet shape and the neighbour that must fire.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AuthBypass = require('../src/modules/auth-bypass');

async function findings(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-authbypass-actor-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    const checks = [];
    await new AuthBypass().run({ addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); } }, { projectRoot: root });
    return checks.filter((c) => !c.passed);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const ROUTE = 'app/api/things/route.ts';
const route = (imports, body) =>
  `${imports}\nexport async function POST(req: Request) {\n${body}\n  return Response.json({ ok: true });\n}\n`;
const withLib = (lib, imports, body) => ({ 'app/lib/guard.ts': lib, [ROUTE]: route(imports, body) });

const VERDICT_LIB = [
  'export async function requireActor(req: Request, opts: { role: string }) {',
  '  if (!req.headers.get("x-actor")) return { ok: false as const, response: new Error("no") };',
  '  return { ok: true as const };',
  '}',
].join('\n');
const THROWING_LIB = [
  'export async function requireAuth(req: Request) {',
  '  if (!req.url) throw new Response("no", { status: 401 });',
  '}',
].join('\n');
const RESPONDING_LIB = [
  'import { NextResponse } from "next/server";',
  'export async function requireAuth(req: Request) {',
  '  if (!req.headers.get("authorization")) return NextResponse.json({}, { status: 401 });',
  '  return null;',
  '}',
].join('\n');
const IMPORT_LOCAL = 'import { requireActor } from "../../lib/guard";';
const IMPORT_AUTH = 'import { requireAuth } from "../../lib/guard";';

describe('authBypass -- guard judged by its definition: QUIET', () => {
  it('verdict guard: assigned, failure returns the response', async () => {
    const f = await findings(withLib(VERDICT_LIB, IMPORT_LOCAL, [
      '  const auth = await requireActor(req, { role: "admin" });',
      '  if (!auth.ok) return auth.response;',
    ].join('\n')));
    assert.equal(f.length, 0);
  });

  it('in-repo throwing guard, result discarded', async () => {
    assert.equal((await findings(withLib(THROWING_LIB, IMPORT_AUTH, '  await requireAuth(req);'))).length, 0);
  });

  it('in-repo throwing guard, assigned and used', async () => {
    const f = await findings(withLib(THROWING_LIB, IMPORT_AUTH, '  const who = await requireAuth(req);\n  console.info(who);'));
    assert.equal(f.length, 0);
  });

  it('Remix requireUserId (package import), value used', async () => {
    const f = await findings({ [ROUTE]: route('import { requireUserId } from "@remix-run/auth";', '  const userId = await requireUserId(req);\n  console.info(userId);') });
    assert.equal(f.length, 0);
  });

  it('await auth.protect() (member call)', async () => {
    assert.equal((await findings({ [ROUTE]: route('import { auth } from "@clerk/nextjs/server";', '  await auth.protect();') })).length, 0);
  });

  it('unresolvable imported requireAuth', async () => {
    assert.equal((await findings({ [ROUTE]: route('import { requireAuth } from "some-auth-package";', '  await requireAuth(req);') })).length, 0);
  });

  it('assertAdmin defined in the route file and throwing', async () => {
    const f = await findings({ [ROUTE]: route('', '  assertAdmin(req);').replace('export async function POST', 'function assertAdmin(r: Request) { if (!r.url) throw new Error("no"); }\nexport async function POST') });
    assert.equal(f.length, 0);
  });

  it('verifyToken(header) imported from a package, result discarded', async () => {
    const f = await findings({ [ROUTE]: route('import { verifyToken } from "jwt-lib";', '  verifyToken(req.url);') });
    assert.equal(f.length, 0);
  });
});

describe('authBypass -- guard judged by its definition: FIRES', () => {
  it('verdict guard with its result ignored', async () => {
    const f = await findings(withLib(VERDICT_LIB, IMPORT_LOCAL, '  await requireActor(req, { role: "admin" });'));
    assert.equal(f.length, 1);
  });

  it('verdict guard whose failure branch does not return', async () => {
    const f = await findings(withLib(VERDICT_LIB, IMPORT_LOCAL, [
      '  const auth = await requireActor(req, { role: "admin" });',
      '  if (!auth.ok) console.warn("x");',
    ].join('\n')));
    assert.equal(f.length, 1);
  });

  it('verdict guard assigned but never tested', async () => {
    const f = await findings(withLib(VERDICT_LIB, IMPORT_LOCAL, '  const auth = await requireActor(req, { role: "admin" });\n  console.info(auth);'));
    assert.equal(f.length, 1);
  });

  it('guard named only in a comment', async () => {
    const f = await findings(withLib(VERDICT_LIB, IMPORT_LOCAL, '  // TODO requireActor(req) goes here'));
    assert.equal(f.length, 1);
  });

  it('guard defined but never called', async () => {
    const f = await findings({ 'app/api/things/route.ts': 'async function requireActor(req: Request) { return { ok: true as const }; }\nexport async function POST(req: Request) { return Response.json({ ok: true }); }\n' });
    assert.equal(f.length, 1);
  });

  it('in-repo guard returning NextResponse 401, result discarded', async () => {
    const f = await findings(withLib(RESPONDING_LIB, IMPORT_AUTH, '  await requireAuth(req);'));
    assert.equal(f.length, 1);
  });

  it('local redirect() that returns a value, discarded', async () => {
    const lib = 'function redirect(to: string) { return new Response(null, { status: 302, headers: { location: to } }); }\nexport async function requireAuth(req: Request) {\n  if (!req.url) return redirect("/login");\n}\n';
    assert.equal((await findings(withLib(lib, IMPORT_AUTH, '  await requireAuth(req);'))).length, 1);
  });
});

describe('authBypass -- a returned Response counts only when the caller returns it: QUIET', () => {
  it('const r = await guard(req); if (r) return r;', async () => {
    const f = await findings(withLib(RESPONDING_LIB, IMPORT_AUTH, '  const r = await requireAuth(req);\n  if (r) return r;'));
    assert.equal(f.length, 0);
  });

  it('return (await guard(req)) ?? doWork() (the guard result is returned)', async () => {
    const f = await findings({ 'app/lib/guard.ts': RESPONDING_LIB, [ROUTE]: `${IMPORT_AUTH}\nexport async function POST(req: Request) {\n  return (await requireAuth(req)) ?? Response.json({ ok: true });\n}\n` });
    assert.equal(f.length, 0);
  });

  it('next/navigation redirect() inside the guard, discarded', async () => {
    const lib = 'import { redirect } from "next/navigation";\nexport async function requireAuth(req: Request) {\n  if (!req.url) redirect("/login");\n}\n';
    assert.equal((await findings(withLib(lib, IMPORT_AUTH, '  await requireAuth(req);'))).length, 0);
  });
});

describe('authBypass -- wrappers, Promise.reject and aliased imports', () => {
  const WRAP = (inner, tail = '') => [
    `import { ${inner.name} } from "./inner";`,
    `export async function requireAuth(req: Request) {`,
    `  ${tail}await ${inner.name}(req);`,
    `}`,
  ].join('\n');
  const INNER_THROWS = 'export async function requireAdmin(req: Request) { if (!req.url) throw new Error("no"); }\n';
  const INNER_VERDICT = 'export async function requireAdmin(req: Request) { if (!req.headers.get("a")) return { ok: false }; return { ok: true }; }\n';
  const files = (inner, wrapper) => ({ 'app/lib/inner.ts': inner, 'app/lib/guard.ts': wrapper, [ROUTE]: route(IMPORT_AUTH, '  await requireAuth(req);') });

  it('QUIET: wrapper awaits an in-repo throwing guard, result discarded', async () => {
    assert.equal((await findings(files(INNER_THROWS, WRAP({ name: 'requireAdmin' })))).length, 0);
  });

  it('QUIET: wrapper awaits a guard it cannot resolve (package import)', async () => {
    const wrapper = 'import { requireAdmin } from "some-auth-package";\nexport async function requireAuth(req: Request) {\n  await requireAdmin(req);\n}\n';
    assert.equal((await findings(files(INNER_THROWS, wrapper))).length, 0);
  });

  it('FIRES: wrapper awaits an in-repo VERDICT guard, result discarded', async () => {
    assert.equal((await findings(files(INNER_VERDICT, WRAP({ name: 'requireAdmin' })))).length, 1);
  });

  it('QUIET: two guards that call each other (a cycle is unresolved, never a verdict)', async () => {
    const wrapper = 'export async function requireAuth(req: Request) { return requireOwner(req); }\nexport async function requireOwner(req: Request) { return requireAuth(req); }\n';
    assert.equal((await findings(files(INNER_THROWS, wrapper))).length, 0);
  });

  it('QUIET: failure path is return Promise.reject(new Error(..)), discarded', async () => {
    const lib = 'export async function requireAuth(req: Request) {\n  if (!req.url) return Promise.reject(new Error("no"));\n}\n';
    assert.equal((await findings(withLib(lib, IMPORT_AUTH, '  await requireAuth(req);'))).length, 0);
  });

  it('QUIET: aliased next/navigation import (redirect as r), discarded', async () => {
    const lib = 'import { redirect as r } from "next/navigation";\nexport async function requireAuth(req: Request) {\n  if (!req.url) r("/login");\n}\n';
    assert.equal((await findings(withLib(lib, IMPORT_AUTH, '  await requireAuth(req);'))).length, 0);
  });

  it('QUIET: the guard imported under an alias still resolves to a throwing definition', async () => {
    const f = await findings(withLib(THROWING_LIB, 'import { requireAuth as requireUser } from "../../lib/guard";', '  await requireUser(req);'));
    assert.equal(f.length, 0);
  });

  it('FIRES: a local function aliased as redirect from another module returns a value, discarded', async () => {
    const lib = 'import { redirect as r } from "./nav";\nexport async function requireAuth(req: Request) {\n  if (!req.url) return r("/login");\n}\n';
    const nav = 'export function redirect(to: string) { return new Response(null, { status: 302, headers: { location: to } }); }\n';
    const f = await findings({ 'app/lib/guard.ts': lib, 'app/lib/nav.ts': nav, [ROUTE]: route(IMPORT_AUTH, '  await requireAuth(req);') });
    assert.equal(f.length, 1);
  });
});

describe('authBypass -- verdict must be PROVEN: throwing guards stay quiet', () => {
  const guardRoute = (lib) => withLib(lib, IMPORT_AUTH, '  await requireAuth(req);');
  const quiet = (name, lib) => it(`QUIET: ${name}`, async () => assert.equal((await findings(guardRoute(lib))).length, 0));

  quiet('throw in a plain helper called from the guard', 'function fail() { throw new Error("no"); }\nexport async function requireAuth(req: Request) {\n  if (!req.url) fail();\n}\n');
  quiet('nested helper called from a catch', 'function boom() { throw new Error("no"); }\nfunction fail() { boom(); }\nexport async function requireAuth(req: Request) {\n  try { JSON.stringify(req.url); } catch { fail(); }\n}\n');
  quiet('catch block returns a helper that throws', 'function fail() { throw new Error("no"); }\nexport async function requireAuth(req: Request) {\n  try { return null; } catch { return fail(); }\n}\n');
  quiet('arrow helper typed never', 'const fail = (): never => { throw new Error("no"); };\nexport async function requireAuth(req: Request) {\n  if (!req.url) fail();\n}\n');
  quiet('wrapper over a throwing function with no guard name', 'async function loadSession(req: Request) { if (!req.url) throw new Error("no"); return req.url; }\nexport async function requireAuth(req: Request) {\n  return await loadSession(req);\n}\n');
  quiet('plain base function wrapped the same way', 'function base(req: Request) { if (!req.url) throw new Error("no"); }\nexport function requireAuth(req: Request) {\n  return base(req);\n}\n');
  quiet('package call that throws (jsonwebtoken verify)', 'import { verify } from "jsonwebtoken";\nexport async function requireAuth(req: Request) {\n  verify(req.url, "k");\n}\n');
  quiet('package member call (import * as sdk)', 'import * as sdk from "auth-sdk";\nexport async function requireAuth(req: Request) {\n  await sdk.verify(req);\n}\n');
  quiet('verdict guard that also calls a package (Clerk getAuth) is unresolved', 'import { getAuth } from "@clerk/nextjs/server";\nexport async function requireAuth(req: Request) {\n  const a = getAuth(req);\n  if (!a) return null;\n  return a;\n}\n');
  quiet('await req.json() can throw: the guard stays unresolved', 'export async function requireAuth(req: Request) {\n  const b = await req.json();\n  if (!b) return null;\n  return true;\n}\n');
  quiet('req.formData() can throw: the guard stays unresolved', 'export async function requireAuth(req: Request) {\n  const b = await req.formData();\n  if (!b) return null;\n  return true;\n}\n');
  quiet('a session-store call is never allow-listed', 'export async function requireAuth(req: Request) {\n  const row = await db.session.find(req.url);\n  if (!row) return null;\n  return true;\n}\n');
});

describe('authBypass -- verdict must be PROVEN: pure in-repo guards still fire', () => {
  it('FIRES: a verdict guard whose only call is a pure in-repo helper', async () => {
    const lib = 'function deny() { return { ok: false as const }; }\nexport async function requireAuth(req: Request) {\n  if (!req.url) return deny();\n  return { ok: true as const };\n}\n';
    assert.equal((await findings(withLib(lib, IMPORT_AUTH, '  await requireAuth(req);'))).length, 1);
  });

  it('FIRES: a verdict guard using only allow-listed built-ins', async () => {
    const lib = 'export async function requireAuth(req: Request) {\n  console.warn(String(req.url));\n  if (!req.url) return Response.json({}, { status: 401 });\n  return null;\n}\n';
    assert.equal((await findings(withLib(lib, IMPORT_AUTH, '  await requireAuth(req);'))).length, 1);
  });

  it('exposes the allow-list as one constant', () => {
    assert.ok(Array.isArray(AuthBypass.SAFE_BUILTIN_CALLS.dotted) && AuthBypass.SAFE_BUILTIN_CALLS.dotted.includes('JSON.stringify'));
  });
});

describe('authBypass -- Web API reads that return null rather than throw', () => {
  const run = (lib, imports = IMPORT_AUTH) => findings(withLib(lib, imports, '  await requireAuth(req);'));

  it('FIRES: req.headers.get then return false / true, result discarded', async () => {
    const lib = 'export async function requireAuth(req: Request) {\n  const t = req.headers.get("authorization");\n  if (!t) return false;\n  return true;\n}\n';
    assert.equal((await run(lib)).length, 1);
  });

  it('QUIET: the same guard that also throws on failure', async () => {
    const lib = 'export async function requireAuth(req: Request) {\n  const t = req.headers.get("authorization");\n  if (!t) throw new Error("no");\n  if (!t.length) return false;\n  return true;\n}\n';
    assert.equal((await run(lib)).length, 0);
  });

  it('FIRES: cookies().get from next/headers, returns null on failure, result discarded', async () => {
    const lib = 'import { cookies } from "next/headers";\nexport async function requireAuth(req: Request) {\n  const s = (await cookies()).get("s");\n  if (!s) return null;\n  return s;\n}\n';
    assert.equal((await run(lib)).length, 1);
  });

  it('FIRES: headers().get / nextUrl.searchParams.get / nextUrl.searchParams.has reads', async () => {
    const lib = 'import { headers } from "next/headers";\nexport async function requireAuth(req: Request & { nextUrl: URL }) {\n  const h = headers().get("x");\n  const q = req.nextUrl.searchParams.get("k");\n  const p = req.nextUrl.searchParams.has("p");\n  if (!h || !q || !p) return false;\n  return true;\n}\n';
    assert.equal((await run(lib)).length, 1);
  });

  it('QUIET: cookies() NOT imported from next/headers is an unresolved call', async () => {
    const lib = 'import { cookies } from "some-cookie-lib";\nexport async function requireAuth(req: Request) {\n  const s = cookies().get("s");\n  if (!s) return null;\n  return s;\n}\n';
    assert.equal((await run(lib)).length, 0);
  });

  it('QUIET: a guard relying on new URL(raw) throwing is unresolved (URL is not allow-listed)', async () => {
    const lib = 'export async function requireAuth(req: Request) {\n  const u = new URL(req.url);\n  if (!u.searchParams.get("k")) return false;\n  return true;\n}\n';
    assert.equal((await run(lib)).length, 0);
  });
});

