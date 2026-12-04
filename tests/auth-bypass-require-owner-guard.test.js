'use strict';

// Issue #30980: Next.js App Router early Response-return auth guard patterns:
//   const owner = await requireOwner(req); if (owner instanceof Response) return owner;
// (plus sync / NextResponse / braced return types / ternary / ASI / project-local gates)
// paired with unguarded, passive-decoder, ignored-verdict, and missing-await FIRES controls.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const AuthBypass = require('../src/modules/auth-bypass');
const { makeTempDir } = require('./helpers/tmp-dir');

const TSCONFIG = JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } });
const ROUTE = 'src/app/api/sites/[id]/route.ts';
const GATE_RESP = 'export async function requireOwner(req: Request): Promise<{ id: string } | Response> {\n  if (!req.headers.get("authorization")) return Response.json({ ok: false }, { status: 401 });\n  return { id: "1" };\n}\n';
const GATE_NEXT = 'import { NextResponse } from "next/server";\nexport function requireOwner(req: Request): { id: string } | NextResponse {\n  if (!req.headers.get("authorization")) return NextResponse.json({ ok: false }, { status: 401 });\n  return { id: "1" };\n}\n';
const GATE_NEW_NEXT = GATE_NEXT.replace('NextResponse.json({ ok: false }, { status: 401 })', 'new NextResponse("no", { status: 401 })');
const GATE_ARROW = 'export const requireOwner = (req: Request): { id: string } | Response => {\n  if (!req.headers.get("authorization")) return Response.json({ ok: false }, { status: 401 });\n  return { id: "1" };\n};\n';

const post = (imp, body, sig = 'export async function POST(req: Request)') =>
  `${imp}\n${sig} {\n${body.join('\n')}\n  return Response.json({ ok: true });\n}\n`;

async function scan(files) {
  const root = makeTempDir('gt-authbypass-30980-');
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  const checks = [];
  await new AuthBypass().run({ addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); } }, { projectRoot: root });
  return checks.filter((c) => !c.passed && /unprotected/i.test(JSON.stringify(c)));
}

describe('authBypass (#30980): requireOwner early Response-return guards (QUIET)', () => {
  it('QUIET 1: await requireOwner(req) + if (owner instanceof Response) return owner; before DB mutation', async () => {
    const f = await scan({ 'tsconfig.json': TSCONFIG, 'src/lib/owner.ts': GATE_RESP,
      [ROUTE]: post('import { requireOwner } from "@/lib/owner";', ['  const owner = await requireOwner(req);', '  if (owner instanceof Response) return owner;', '  await db.sites.update({ where: { ownerId: owner.id }, data: { active: true } });']) });
    assert.equal(f.length, 0, JSON.stringify(f));
  });

  it('QUIET 2: sync requireOwner(req) + if (owner instanceof NextResponse) return owner;', async () => {
    const f = await scan({ 'tsconfig.json': TSCONFIG, 'src/lib/owner.ts': GATE_NEXT,
      [ROUTE]: post('import { NextResponse } from "next/server";\nimport { requireOwner } from "@/lib/owner";', ['  const owner = requireOwner(req);', '  if (owner instanceof NextResponse) return owner;', '  await db.sites.update({ where: { ownerId: owner.id }, data: { active: true } });']) });
    assert.equal(f.length, 0, JSON.stringify(f));
  });

  it('QUIET 3: requireAdmin / requireSession / requireAuth / requireUser + instanceof Response', async () => {
    for (const fn of ['requireAdmin', 'requireSession', 'requireAuth', 'requireUser']) {
      const f = await scan({ 'tsconfig.json': TSCONFIG, 'src/lib/auth.ts': GATE_RESP.replace('requireOwner', fn),
        [ROUTE]: post(`import { ${fn} } from "@/lib/auth";`, [`  const actor = await ${fn}(req);`, '  if (actor instanceof Response) return actor;', '  await db.records.delete({ where: { actorId: actor.id } });']) });
      assert.equal(f.length, 0, `${fn}: ${JSON.stringify(f)}`);
    }
  });

  it('QUIET 4: braced return type Promise<{ ok: boolean } | Response> on function and arrow handlers', async () => {
    const fnSig = 'export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<{ ok: boolean } | Response>';
    const body = ['  const owner = await requireOwner(req);', '  if (owner instanceof Response) return owner;', '  await db.sites.update({ where: { ownerId: owner.id } });'];
    assert.equal((await scan({ 'tsconfig.json': TSCONFIG, 'src/lib/owner.ts': GATE_RESP, [ROUTE]: post('import { requireOwner } from "@/lib/owner";', body, fnSig) })).length, 0);
    const arrow = `import { requireOwner } from "@/lib/owner";\nexport const POST = async (req: Request): Promise<{ ok: boolean } | Response> => {\n${body.join('\n')}\n  return Response.json({ ok: true });\n};\n`;
    assert.equal((await scan({ 'tsconfig.json': TSCONFIG, 'src/lib/owner.ts': GATE_RESP, [ROUTE]: arrow })).length, 0);
  });

  it('QUIET 5: ternary Response return, sync project-local wrapper, ASI (no semicolons), and combined instanceof', async () => {
    const ternary = await scan({
      'tsconfig.json': TSCONFIG, 'src/lib/owner.ts': GATE_RESP,
      [ROUTE]: 'import { requireOwner } from "@/lib/owner";\nexport async function POST(req: Request) {\n  const owner = await requireOwner(req);\n  return owner instanceof Response ? owner : Response.json({ ok: true, id: owner.id });\n}\n',
    });
    assert.equal(ternary.length, 0, JSON.stringify(ternary));
    const syncLocal = await scan({
      'tsconfig.json': TSCONFIG, 'src/lib/owner.ts': GATE_NEXT,
      'src/lib/site.ts': 'import { NextResponse } from "next/server"\nimport { requireOwner } from "./owner"\nexport function siteOwner(req: Request) {\n  const owner = requireOwner(req)\n  if (owner instanceof Response || owner instanceof NextResponse) return owner\n  return owner\n}\n',
      [ROUTE]: 'import { NextResponse } from "next/server"\nimport { siteOwner } from "@/lib/site"\nexport async function POST(req: Request) {\n  const owner = siteOwner(req)\n  if (owner instanceof Response || owner instanceof NextResponse) return owner\n  await db.sites.update({ where: { ownerId: owner.id } })\n  return NextResponse.json({ ok: true })\n}\n',
    });
    assert.equal(syncLocal.length, 0, JSON.stringify(syncLocal));
  });
});

describe('authBypass (#30980): unguarded, passive-decoder, and ignored-verdict controls (FIRES)', () => {
  it('FIRES 1: identical POST DB mutation with no auth guard (plain and braced-return arrow) still blocks', async () => {
    const plain = await scan({ [ROUTE]: post('', ['  const p = await req.json();', '  await db.sites.update({ where: { id: p.id } });']) });
    assert.equal(plain.length, 1);
    assert.equal(plain[0].meta.severity, 'error');
    const arrow = await scan({ [ROUTE]: 'export const POST = async (req: Request): Promise<{ ok: boolean } | Response> => {\n  await db.sites.deleteMany({});\n  return Response.json({ ok: true });\n};\n' });
    assert.equal(arrow.length, 1);
    assert.equal(arrow[0].meta.severity, 'error');
  });

  it('FIRES 2: passive decodeToken / parseToken / extractUser helpers still fire and block', async () => {
    for (const helper of ['decodeToken', 'parseToken', 'extractUser']) {
      const f = await scan({ [ROUTE]: post(`import { ${helper} } from "@/lib/jwt";`, [`  const data = ${helper}(req);`, '  if (data instanceof Response) return data;', '  await db.sites.update({ where: { ownerId: data.sub } });']) });
      assert.equal(f.length, 1, `${helper} must fire`);
      assert.equal(f[0].meta.severity, 'error');
    }
  });

  it('FIRES 3: verdict requireOwner whose Response/NextResponse is ignored (new NextResponse, ASI, typed arrow)', async () => {
    const cases = [
      [GATE_NEW_NEXT, post('import { requireOwner } from "@/lib/owner";', ['  const owner = requireOwner(req);', '  await db.sites.update({ data: { active: true } });'])],
      [GATE_RESP, 'import { requireOwner } from "@/lib/owner"\nexport async function POST(req: Request) {\n  const owner = await requireOwner(req)\n  await db.sites.update({ data: { active: true } })\n  return Response.json({ ok: true })\n}\n'],
      [GATE_ARROW, post('import { requireOwner } from "@/lib/owner";', ['  const owner: { id: string } | Response = requireOwner(req);', '  await db.sites.update({ data: { active: true } });'])],
    ];
    for (const [lib, src] of cases) {
      const f = await scan({ 'tsconfig.json': TSCONFIG, 'src/lib/owner.ts': lib, [ROUTE]: src });
      assert.equal(f.length, 1);
      assert.equal(f[0].meta.severity, 'error');
    }
  });

  it('FIRES 4: async project-local gate called without await still fires (Promise is never instanceof Response)', async () => {
    const f = await scan({
      'tsconfig.json': TSCONFIG, 'src/lib/owner.ts': GATE_RESP,
      'src/lib/site.ts': 'import { requireOwner } from "./owner";\nexport async function admitSite(req: Request) {\n  const o = await requireOwner(req);\n  if (o instanceof Response) return o;\n  return o;\n}\n',
      [ROUTE]: post('import { admitSite } from "@/lib/site";', ['  const owner = admitSite(req);', '  if (owner instanceof Response) return owner;', '  await db.sites.update({ data: { active: true } });']),
    });
    assert.equal(f.length, 1);
    assert.equal(f[0].meta.severity, 'error');
  });
});
