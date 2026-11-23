'use strict';

// auth-bypass: the Next.js owner-gate shape
//   const owner = requireOwner(req);          (sync, defined in the repo)
//   if (owner instanceof Response) return owner;
// is a guard (Nyilo 2026-11-23). Every quiet shape has a firing neighbour: the
// early return missing, the Response test that does not return, the result
// never read, and a route with no gate at all.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const AuthBypass = require('../src/modules/auth-bypass');
const { makeTempDir } = require('./helpers/tmp-dir');

const GATE = [
  'export type Owner = { keys: string[] };',
  'export function requireOwner(req: Request): Owner | Response {',
  '  const h = req.headers.get("authorization");',
  '  if (!h) return Response.json({ ok: false }, { status: 401 });',
  '  return { keys: [h] };',
  '}',
].join('\n');

async function unprotected(handlerBody, extra = {}) {
  const root = makeTempDir('gt-authbypass-resp-');
  const files = {
    'tsconfig.json': '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } }',
    'src/lib/site-owner.ts': GATE,
    'src/app/api/v2/sites/[id]/enquiries/route.ts': [
      'import { requireOwner } from "@/lib/site-owner";',
      'export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {',
      '  const { id } = await params;',
      ...handlerBody,
      '  return Response.json({ ok: true, id, keys: owner.keys });',
      '}',
    ].join('\n'),
    ...extra,
  };
  for (const [rel, body] of Object.entries(files)) {
    const f = path.join(root, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
  }
  const checks = [];
  await new AuthBypass().run({ addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); } }, { projectRoot: root });
  return checks.filter((c) => !c.passed && /unprotected/i.test(JSON.stringify(c))).length;
}

describe('auth-bypass: a gate whose Response result is returned', () => {
  it('quiet: `const owner = requireOwner(req); if (owner instanceof Response) return owner;`', async () => {
    assert.equal(await unprotected(['  const owner = requireOwner(req);', '  if (owner instanceof Response) return owner;']), 0);
  });
  it('quiet: the awaited form is the same guard', async () => {
    assert.equal(await unprotected(['  const owner = await requireOwner(req);', '  if (owner instanceof Response) return owner;']), 0);
  });
  it('control: the Response test does not return it', async () => {
    assert.equal(await unprotected(['  const owner = requireOwner(req);', '  if (owner instanceof Response) { console.warn("refused"); }']), 1);
  });
  it('control: the gate result is never read', async () => {
    assert.equal(await unprotected(['  const owner = requireOwner(req);', '  void id;']), 1);
  });
  it('control: no gate at all', async () => {
    assert.equal(await unprotected(['  const owner = { keys: [] as string[] };']), 1);
  });
});
