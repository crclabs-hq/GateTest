'use strict';

// Issue #30980: Next.js App Router early Response-return auth guard patterns + control pairs.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const AuthBypass = require('../src/modules/auth-bypass');
const { isSyncDefinition, topStatements } = require('../src/core/auth-bypass-stmt');
const { makeTempDir } = require('./helpers/tmp-dir');

const TSCONFIG = JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } });
const ROUTE = 'src/app/api/sites/[id]/route.ts';
const IMP_OWNER = 'import { requireOwner } from "@/lib/owner";';
const IMP_REL = 'import { requireOwner } from "./owner";';
const GATE_RESP = 'export async function requireOwner(req: Request): Promise<{ id: string } | Response> {\n  if (!req.headers.get("authorization")) return Response.json({ ok: false }, { status: 401 });\n  return { id: "1" };\n}\n';
const GATE_NEXT = 'import { NextResponse } from "next/server";\nexport function requireOwner(req: Request): { id: string } | NextResponse {\n  if (!req.headers.get("authorization")) return NextResponse.json({ ok: false }, { status: 401 });\n  return { id: "1" };\n}\n';
const GATE_NEW_NEXT = GATE_NEXT.replace('NextResponse.json({ ok: false }, { status: 401 })', 'new NextResponse("no", { status: 401 })');
const GATE_ARROW = 'export const requireOwner = (req: Request): { id: string } | Response => {\n  if (!req.headers.get("authorization")) return Response.json({ ok: false }, { status: 401 });\n  return { id: "1" };\n};\n';

const post = (imp, body, sig = 'export async function POST(req: Request)') => `${imp}\n${sig} {\n${body.join('\n')}\n  return Response.json({ ok: true });\n}\n`;
async function scan(files) {
  const root = makeTempDir('gt-authbypass-30980-');
  for (const [rel, body] of Object.entries(files)) { const full = path.join(root, rel); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, body); }
  const checks = [];
  await new AuthBypass().run({ addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); } }, { projectRoot: root });
  return checks.filter((c) => !c.passed && /unprotected/i.test(JSON.stringify(c)));
}
const scanProj = (extra, owner = GATE_RESP) => scan({ 'tsconfig.json': TSCONFIG, 'src/lib/owner.ts': owner, ...extra });
const assertQuiet = (f, msg) => assert.equal(f.length, 0, msg || JSON.stringify(f));

describe('authBypass (#30980): requireOwner early Response-return guards (QUIET)', () => {
  it('QUIET 1: await requireOwner(req) + if (owner instanceof Response) return owner; before DB mutation', async () => assertQuiet(await scanProj({
    [ROUTE]: post(IMP_OWNER, ['  const owner = await requireOwner(req);', '  if (owner instanceof Response) return owner;', '  await db.sites.update({ where: { ownerId: owner.id }, data: { active: true } });']),
  })));
  it('QUIET 2: sync requireOwner(req) + if (owner instanceof NextResponse) return owner;', async () => assertQuiet(await scanProj({
    [ROUTE]: post(`import { NextResponse } from "next/server";\n${IMP_OWNER}`, ['  const owner = requireOwner(req);', '  if (owner instanceof NextResponse) return owner;', '  await db.sites.update({ where: { ownerId: owner.id }, data: { active: true } });']),
  }, GATE_NEXT)));
  it('QUIET 3: requireAdmin / requireSession / requireAuth / requireUser + instanceof Response', async () => {
    for (const fn of ['requireAdmin', 'requireSession', 'requireAuth', 'requireUser']) {
      assertQuiet(await scan({ 'tsconfig.json': TSCONFIG, 'src/lib/auth.ts': GATE_RESP.replace('requireOwner', fn),
        [ROUTE]: post(`import { ${fn} } from "@/lib/auth";`, [`  const actor = await ${fn}(req);`, '  if (actor instanceof Response) return actor;', '  await db.records.delete({ where: { actorId: actor.id } });']) }), fn);
    }
  });
  it('QUIET 4: braced return type Promise<{ ok: boolean } | Response> on function and arrow handlers', async () => {
    const fnSig = 'export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<{ ok: boolean } | Response>';
    const body = ['  const owner = await requireOwner(req);', '  if (owner instanceof Response) return owner;', '  await db.sites.update({ where: { ownerId: owner.id } });'];
    assertQuiet(await scanProj({ [ROUTE]: post(IMP_OWNER, body, fnSig) }));
    assertQuiet(await scanProj({ [ROUTE]: `${IMP_OWNER}\nexport const POST = async (req: Request): Promise<{ ok: boolean } | Response> => {\n${body.join('\n')}\n  return Response.json({ ok: true });\n};\n` }));
  });
  it('QUIET 5: ternary Response return, sync project-local wrapper, ASI (no semicolons + if/else), combined instanceof, and 20-step diamond DAG', async () => {
    assertQuiet(await scanProj({ [ROUTE]: `${IMP_OWNER}\nexport async function POST(req: Request) {\n  const owner = await requireOwner(req);\n  return owner instanceof Response ? owner : Response.json({ ok: true, id: owner.id });\n}\n` }));
    const route = 'import { NextResponse } from "next/server"\nimport { siteOwner } from "@/lib/site"\nexport async function POST(req: Request) {\n  const owner = siteOwner(req)\n  if (owner instanceof Response || owner instanceof NextResponse) return owner\n  await db.sites.update({ where: { ownerId: owner.id } })\n  return NextResponse.json({ ok: true })\n}\n';
    assertQuiet(await scanProj({ 'src/lib/site.ts': 'import { NextResponse } from "next/server"\nimport { requireOwner } from "./owner"\nexport function siteOwner(req: Request) {\n  const owner = requireOwner(req)\n  if (owner instanceof Response || owner instanceof NextResponse) return owner\n  return owner\n}\n', [ROUTE]: route }, GATE_NEXT));
    const asiPureBody = '{\n  if (!req)\n    return NextResponse.json({ ok: false })\n  else\n    return owner\n}';
    assert.equal(isSyncDefinition(`export function siteOwner(req: Request, owner: unknown) ${asiPureBody}`, 'siteOwner', asiPureBody, () => true), true);
    const asiIfElseLib = `import { NextResponse } from "next/server"\n${IMP_REL}\nexport function siteOwner(req: Request) {\n  const owner = requireOwner(req)\n  if (owner instanceof NextResponse) return owner\n  if (!req)\n    return NextResponse.json({ ok: false })\n  else\n    return owner\n}\n`;
    assertQuiet(await scanProj({ 'src/lib/site.ts': asiIfElseLib, [ROUTE]: route }, GATE_NEXT), 'ASI sync if/else');
    const dagSteps = ['const x0 = 1;'];
    for (let i = 1; i <= 20; i += 1) dagSteps.push(`const x${i} = x${i - 1} ? x${i - 1}.a : x${Math.max(0, i - 2)}.b;`);
    const dagBody = `{ ${dagSteps.join(' ')} return x20; }`;
    const t0 = Date.now();
    assert.equal(isSyncDefinition(`export function siteOwner(req: Request) ${dagBody}`, 'siteOwner', dagBody, () => true), true);
    assert.ok(Date.now() - t0 < 50, `diamond DAG took ${Date.now() - t0}ms`);
    assert.equal(topStatements('for await (const x of arr)\n  return x').length, 1);
  });
  it('QUIET 6: multi-line const owner =\\n await requireOwner(req) + valid negated ternary with object literal', async () => {
    assertQuiet(await scanProj({ [ROUTE]: post(IMP_OWNER, ['  const owner =', '    await requireOwner(req);', '  if (owner instanceof Response) return owner;', '  await db.sites.update({ where: { ownerId: owner.id } });']) }));
    assertQuiet(await scanProj({ [ROUTE]: `${IMP_OWNER}\nexport async function POST(req: Request) {\n  const owner = await requireOwner(req);\n  return !(owner instanceof Response) ? Response.json({ owner: owner }) : owner;\n}\n` }));
  });
  it('QUIET 7: sync expression-body arrow followed by async helper(): Promise<void> {} stays quiet', async () => {
    const lib = `${IMP_REL}\nexport const siteOwner = (req: Request) => requireOwner(req);\nasync function helper(): Promise<void> {}\n`;
    assertQuiet(await scanProj({ 'src/lib/site.ts': lib, [ROUTE]: post('import { NextResponse } from "next/server";\nimport { siteOwner } from "@/lib/site";', ['  const owner = siteOwner(req);', '  if (owner instanceof NextResponse) return owner;', '  await db.sites.update({ where: { ownerId: owner.id } });']) }, GATE_NEXT));
  });
});

describe('authBypass (#30980): unguarded, passive-decoder, and ignored-verdict controls (FIRES)', () => {
  const assertFires = (f, msg) => { assert.equal(f.length, 1, msg); assert.equal(f[0].meta.severity, 'error'); };
  const routeNoAwait = post('import { admitSite } from "@/lib/site";', ['  const owner = admitSite(req);', '  if (owner instanceof Response) return owner;', '  await db.sites.update({ data: { active: true } });']);

  it('FIRES 1: identical POST DB mutation with no auth guard (plain and braced-return arrow) still blocks', async () => {
    assertFires(await scan({ [ROUTE]: post('', ['  const p = await req.json();', '  await db.sites.update({ where: { id: p.id } });']) }));
    assertFires(await scan({ [ROUTE]: 'export const POST = async (req: Request): Promise<{ ok: boolean } | Response> => {\n  await db.sites.deleteMany({});\n  return Response.json({ ok: true });\n};\n' }));
  });
  it('FIRES 2: passive decodeToken / parseToken / extractUser helpers still fire and block', async () => {
    for (const h of ['decodeToken', 'parseToken', 'extractUser']) assertFires(await scan({ [ROUTE]: post(`import { ${h} } from "@/lib/jwt";`, [`  const data = ${h}(req);`, '  if (data instanceof Response) return data;', '  await db.sites.update({ where: { ownerId: data.sub } });']) }), h);
  });
  it('FIRES 3: verdict requireOwner whose Response/NextResponse is ignored (new NextResponse, ASI, typed arrow)', async () => {
    for (const [lib, src] of [
      [GATE_NEW_NEXT, post(IMP_OWNER, ['  const owner = requireOwner(req);', '  await db.sites.update({ data: { active: true } });'])],
      [GATE_RESP, 'import { requireOwner } from "@/lib/owner"\nexport async function POST(req: Request) {\n  const owner = await requireOwner(req)\n  await db.sites.update({ data: { active: true } })\n  return Response.json({ ok: true })\n}\n'],
      [GATE_ARROW, post(IMP_OWNER, ['  const owner: { id: string } | Response = requireOwner(req);', '  await db.sites.update({ data: { active: true } });'])],
    ]) assertFires(await scanProj({ [ROUTE]: src }, lib));
  });
  it('FIRES 4: async project-local gate called without await still fires (Promise is never instanceof Response)', async () => assertFires(await scanProj({
    'src/lib/site.ts': `${IMP_REL}\nexport async function admitSite(req: Request) {\n  const o = await requireOwner(req);\n  if (o instanceof Response) return o;\n  return o;\n}\n`, [ROUTE]: routeNoAwait,
  })));
  it('FIRES 5: single-line handler, try { ... }, same-line if () { ... }, and multi-line ignored requireOwner block', async () => {
    for (const src of [
      `${IMP_OWNER}\nexport async function POST(req: Request) { const owner = await requireOwner(req); await db.sites.update({ data: { active: true } }); return Response.json({ ok: true }); }\n`,
      `${IMP_OWNER}\nexport async function POST(req: Request) { try { const owner = await requireOwner(req); await db.sites.update({ data: { active: true } }); } catch {} return Response.json({ ok: true }); }\n`,
      `${IMP_OWNER}\nexport async function POST(req: Request) {\n  if (debug) { log(); } const owner = await requireOwner(req);\n  await db.sites.update({ data: { active: true } });\n  return Response.json({ ok: true });\n}\n`,
      post(IMP_OWNER, ['  const owner =', '    await requireOwner(req);', '  await db.sites.update({ data: { active: true } });']),
    ]) assertFires(await scanProj({ [ROUTE]: src }), src);
  });
  it('FIRES 6: ternary with object-literal colon, nested ternary, or nested callback return cannot spoof check', async () => {
    for (const stmt of [
      'return !(owner instanceof Response) ? Response.json({ owner: owner }) : Response.json({ ok: true });',
      'return db.sites.deleteMany({ onDone: () => { return owner instanceof Response ? owner : null; } });',
      'return !(owner instanceof Response) ? flag ? a : owner : Response.json({ ok: true });',
    ]) assertFires(await scanProj({ [ROUTE]: `${IMP_OWNER}\nexport async function POST(req: Request) {\n  const owner = await requireOwner(req);\n  ${stmt}\n}\n` }), stmt);
  });
  it('FIRES 7: commented sync sig, string paren default, or non-async wrapper returning async callee fails closed', async () => {
    const wrappers = [
      [GATE_RESP, `${IMP_REL}\n// function admitSite(req)\nexport async function admitSite(req: Request) { const o = await requireOwner(req); if (o instanceof Response) return o; return o; }\n`],
      [GATE_RESP, `${IMP_REL}\nexport function admitSite(req: Request) { return requireOwner(req); }\n`],
      [GATE_NEXT, `${IMP_REL}\nexport function admitSite(req: Request, tag = "a)b"): Promise<{ id: string } | Response> { const o = requireOwner(req); if (o instanceof Response) return o; return o; }\n`],
    ];
    for (const [ownerLib, lib] of wrappers) assertFires(await scanProj({ 'src/lib/site.ts': lib, [ROUTE]: routeNoAwait }, ownerLib), lib);
    assertQuiet(await scanProj({ 'src/lib/site.ts': wrappers[1][1], [ROUTE]: post('import { admitSite } from "@/lib/site";', ['  const owner = await admitSite(req);', '  if (owner instanceof Response) return owner;', '  await db.sites.update({ data: { active: true } });']) }));
  });
  it('FIRES 8: non-async wrapper returning async callee via control flow, aliases, compound exprs, destructuring, TS !:, or headers', async () => {
    for (const body of [
      '{ if (!req) return Response.json({ ok: false }, { status: 401 }); else return requireOwner(req); }',
      '{ let ok = 1\n  if (req)\n    ok = 2\n  else\n    return requireOwner(req)\n  return ok }',
      '{ let ok = 1\n  if (a)\n    ok = 2\n  else if (b)\n    ok = 3\n  else\n    return requireOwner(req)\n  return ok }',
      '{ let ok = 1\n  if (a)\n    if (b)\n      ok = 2\n    else\n      return requireOwner(req)\n  return ok }',
      '{ let ok = 1\n  outer: if (a)\n    ok = 2\n  else\n    return requireOwner(req)\n  return ok }',
      '{ let ok = 1\n  switch (req.method) { case "POST":\n    if (a)\n      ok = 2\n    else\n      return requireOwner(req)\n  }\n  return ok }',
      '{ switch (req.method) { case "POST": return requireOwner(req); default: return Response.json({ ok: false }, { status: 405 }); } }',
      '{ switch (req.method) { case a ? b : c: return requireOwner(req); case ({ a: 1 }).a: return Response.json({ ok: false }); } }',
      '{ outer: return requireOwner(req); }',
      '{ for (const _ of [1]) return requireOwner(req); }',
      '{ for (const { a: { o } } of [requireOwner(req)]) return o; }',
      '{ for (const [[o]] of [[requireOwner(req)]]) return o; }',
      '{ for (const o = requireOwner(req); ;) return o; }',
      '{ let o; if ((o = requireOwner(req))) return o; }',
      '{ let o; (o) = requireOwner(req); return o; }',
      '{ while (req) return requireOwner(req); }',
      '{ do return requireOwner(req); while (false); }',
      '{ do { x() } while (false)\n  return requireOwner(req) }',
      '{ const o = owner.requireOwner(req); return o; }',
      '{ const o = (requireOwner(req)); return o; }',
      '{ const o = req ? requireOwner(req) : null; return o; }',
      '{ let o; o = requireOwner(req); return o; }',
      '{ const p = requireOwner(req); const o = p; return o; }',
      '{ let o; const p = requireOwner(req); o = p; return o; }',
      '{ const p = requireOwner(req); return flag ? p : null; }',
      '{ const p = requireOwner(req); return p ?? null; }',
      '{ const { o = requireOwner(req) } = {}; return o; }',
      '{ let o; ({ o } = { o: requireOwner(req) }); return o; }',
      '{ let o!: Promise<Response>; return o; }',
      '{ let a, b; a = b; b = a; return a; }',
      '{ let a, o; a = o = requireOwner(req); return o; }',
    ]) {
      const fnSrc = `${IMP_REL}\nexport function admitSite(req: Request) ${body}\n`;
      assert.equal(isSyncDefinition(fnSrc, 'admitSite', body, () => false), false, body);
      assertFires(await scanProj({ 'src/lib/site.ts': fnSrc, [ROUTE]: routeNoAwait }), body);
    }
    const asyncArrow = `${IMP_REL}\nexport const admitSite = (req: Request) => requireOwner(req);\nasync function helper(): Promise<void> {}\n`;
    assert.equal(isSyncDefinition(asyncArrow, 'admitSite', asyncArrow, () => false), false);
    assertFires(await scanProj({ 'src/lib/site.ts': asyncArrow, [ROUTE]: routeNoAwait }), 'async expr arrow');
  });
  it('FIRES 9: template-literal brace/holes/multiline before ignored verdict and comma-operator ternary bypass block', async () => {
    for (const pre of [
      '  log(`{`); const owner = await requireOwner(req);',
      '  log(`a ${fmt(`(`)}`); const owner = await requireOwner(req);',
      '  log(`a ${"`"} ((`); const owner = await requireOwner(req);',
      '  log(`line1 {\n  line2 ${fmt(`(`)}`); const owner = await requireOwner(req);',
    ]) assertFires(await scanProj({ [ROUTE]: post(IMP_OWNER, [pre, '  await db.sites.update({ data: { active: true } });']) }), pre);
    assertFires(await scanProj({ [ROUTE]: `${IMP_OWNER}\nexport async function POST(req: Request) {\n  const owner = await requireOwner(req);\n  return owner instanceof Response ? owner : null, db.sites.deleteMany({});\n}\n` }), 'comma operator ternary bypass');
  });
});
