'use strict';

// Guard shapes on a Next.js route. A guard's own definition decides whether a
// discarded or untested result matters, read through the import graph:
//   verdict  -- in the repo, returns a value, never stops the request
//               (requireActor returns { ok, response }): the result must be
//               tested by an `if` that exits.
//   stops    -- in the repo, throws / redirects / returns a Response: a guard
//               whether the result is discarded or used.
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
  '  if (!req.headers.get("authorization")) throw new Response("no", { status: 401 });',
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
    const f = await findings({ [ROUTE]: route('', '  assertAdmin(req);').replace('export async function POST', 'function assertAdmin(r: Request) { if (!r.headers.get("a")) throw new Error("no"); }\nexport async function POST') });
    assert.equal(f.length, 0);
  });

  it('verifyToken(header) imported from a package, result discarded', async () => {
    const f = await findings({ [ROUTE]: route('import { verifyToken } from "jwt-lib";', '  verifyToken(req.headers.get("authorization"));') });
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
});
