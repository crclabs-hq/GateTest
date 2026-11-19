'use strict';

// KI 167: a handler whose first act is a call to a gate defined in the project's
// own code. The gate's DEFINITION decides (read through the import graph): it
// counts when it calls a recognised guard, or stops / returns a refusal itself.
// A name match is not required; a call that proves nothing stays unprotected.
// Controls: every quiet shape has a neighbour that must still fire.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AuthBypass = require('../src/modules/auth-bypass');

async function findings(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-authbypass-local-'));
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

const ROUTE = 'app/api/sites/[id]/route.ts';
const TSCONFIG = JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } });

const REQUIRE_OWNER = [
  'export async function requireOwner(req: Request) {',
  '  if (!req.headers.get("authorization")) return new Response("no", { status: 401 });',
  '  return { ok: true as const };',
  '}',
].join('\n');
const SITE_WRITE = [
  'import { requireOwner } from "./owner";',
  'export async function admitSiteWrite(req: Request, id: string) {',
  '  const who = await requireOwner(req);',
  '  if (who instanceof Response) return who;',
  '  return { ok: true as const, id };',
  '}',
].join('\n');
const OWNED_SET = [
  'import { requireOwner } from "./owner";',
  'export async function ownedSet(req: Request, id: string, write: boolean) {',
  '  const who = await requireOwner(req);',
  '  if (who instanceof Response) return who;',
  '  return { id, write };',
  '}',
].join('\n');
// same name as the real gate, no refusal and no auth anywhere
const HOLLOW_ADMIT = [
  'export async function admitSiteWrite(req: Request, id: string) {',
  '  return { ok: true as const, id };',
  '}',
].join('\n');
const PARSE_SITE = [
  'export async function parseSite(req: Request, id: string) {',
  '  return { id };',
  '}',
].join('\n');

const handler = (imp, call) => [
  imp,
  'export async function POST(req: Request, { params }: any) {',
  '  const { id } = await params;',
  `  const gate = await ${call};`,
  '  if (gate instanceof Response) return gate;',
  '  return Response.json({ id });',
  '}',
].join('\n');

const unprotected = (found) => found.filter((f) => /unprotected/i.test(JSON.stringify(f)));
const dump = (found) => unprotected(found).map((f) => JSON.stringify(f)).join('|');

describe('authBypass: a gate defined in the project, proven by its definition', () => {
  it('QUIET: admitSiteWrite via a relative import', async () => {
    const f = await findings({
      'src/lib/owner.ts': REQUIRE_OWNER, 'src/lib/site-write.ts': SITE_WRITE,
      [ROUTE]: handler('import { admitSiteWrite } from "../../../../src/lib/site-write";', 'admitSiteWrite(req, id)'),
    });
    assert.equal(unprotected(f).length, 0, dump(f));
  });

  it('QUIET: admitSiteWrite via the tsconfig @/ alias', async () => {
    const f = await findings({
      'tsconfig.json': TSCONFIG, 'src/lib/owner.ts': REQUIRE_OWNER, 'src/lib/site-write.ts': SITE_WRITE,
      [ROUTE]: handler('import { admitSiteWrite } from "@/lib/site-write";', 'admitSiteWrite(req, id)'),
    });
    assert.equal(unprotected(f).length, 0, dump(f));
  });

  it('QUIET: ownedSet via relative import and via the @/ alias', async () => {
    const lib = { 'src/lib/owner.ts': REQUIRE_OWNER, 'src/lib/sets.ts': OWNED_SET };
    const rel = await findings({ ...lib, [ROUTE]: handler('import { ownedSet } from "../../../../src/lib/sets";', 'ownedSet(req, id, true)') });
    const alias = await findings({ ...lib, 'tsconfig.json': TSCONFIG, [ROUTE]: handler('import { ownedSet } from "@/lib/sets";', 'ownedSet(req, id, true)') });
    assert.equal(unprotected(rel).length, 0, dump(rel));
    assert.equal(unprotected(alias).length, 0, dump(alias));
  });

  it('FIRES: an imported helper that never refuses on auth (parseSite)', async () => {
    const f = await findings({
      'tsconfig.json': TSCONFIG, 'src/lib/parse.ts': PARSE_SITE,
      [ROUTE]: handler('import { parseSite } from "@/lib/parse";', 'parseSite(req, id)'),
    });
    assert.equal(unprotected(f).length, 1, dump(f));
  });

  it('FIRES: an in-repo admitSiteWrite whose body does no auth check', async () => {
    const f = await findings({
      'tsconfig.json': TSCONFIG, 'src/lib/site-write.ts': HOLLOW_ADMIT,
      [ROUTE]: handler('import { admitSiteWrite } from "@/lib/site-write";', 'admitSiteWrite(req, id)'),
    });
    assert.equal(unprotected(f).length, 1, dump(f));
  });

  it('FIRES: an unresolved call with a non-guard name (doThing)', async () => {
    const f = await findings({
      [ROUTE]: handler('import { doThing } from "some-package";', 'doThing(req)'),
    });
    assert.equal(unprotected(f).length, 1, dump(f));
  });
});

describe('authBypass: a protected GET is not counted with its unprotected siblings', () => {
  it('GET with requireOwner + POST with an unrecognised non-auth helper reports exactly POST', async () => {
    const f = await findings({
      'tsconfig.json': TSCONFIG, 'src/lib/owner.ts': REQUIRE_OWNER, 'src/lib/parse.ts': PARSE_SITE,
      [ROUTE]: [
        'import { requireOwner } from "@/lib/owner";',
        'import { parseSite } from "@/lib/parse";',
        'export async function GET(req: Request, { params }: any) {',
        '  const { id } = await params;',
        '  const who = await requireOwner(req);',
        '  if (who instanceof Response) return who;',
        '  return Response.json({});',
        '}',
        'export async function POST(req: Request, { params }: any) {',
        '  const { id } = await params;',
        '  const s = await parseSite(req, id);',
        '  return Response.json(s);',
        '}',
      ].join('\n'),
    });
    const text = dump(f);
    assert.equal(unprotected(f).length, 1, text);
    assert.match(text, /POST/);
    assert.doesNotMatch(text, /GET/);
  });
});
