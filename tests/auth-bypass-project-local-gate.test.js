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

// Review regressions on the first cut: a gate counts only when its definition
// REFUSES on the auth path and the handler's control flow USES the result, with
// the gate as the handler's first effectful statement. Each shape below is
// unprotected and must fire; its quiet twin is covered above.
const VET_REFUSES = [
  'import { getSession } from "@/auth";',
  'export async function vetCaller(req: Request) {',
  '  const s = await getSession();',
  '  if (!s) return new Response(null, { status: 403 });',
  '  return null;',
  '}',
].join('\n');
const VET_THROWS = [
  'import { getSession } from "@/auth";',
  'export async function vetCaller(req: Request) {',
  '  const s = await getSession();',
  '  if (!s) throw new Response(null, { status: 401 });',
  '}',
].join('\n');
const routeWith = (imp, lines) => [
  imp,
  'export async function POST(req: Request, { params }: any) {',
  '  const { id } = await params;',
  ...lines.map((l) => `  ${l}`),
  '  return Response.json({ id });',
  '}',
].join('\n');
const VET_IMPORT = 'import { vetCaller } from "@/lib/vet";';
const fire = async (lib, lines, imp = VET_IMPORT) => unprotected(await findings({
  'tsconfig.json': TSCONFIG, 'src/lib/vet.ts': lib, [ROUTE]: routeWith(imp, lines),
}));

describe('authBypass: a proven gate must refuse, and the handler must obey it', () => {
  it('QUIET control: result tested and returned', async () => {
    assert.equal((await fire(VET_REFUSES, ['const r = await vetCaller(req);', 'if (r) return r;', 'await db.insert(id);'])).length, 0);
  });
  it('QUIET control: `return vetCaller(req)`', async () => {
    const f = unprotected(await findings({ 'tsconfig.json': TSCONFIG, 'src/lib/vet.ts': VET_REFUSES, [ROUTE]: [VET_IMPORT, 'export async function POST(req: Request) {', '  return vetCaller(req);', '}'].join('\n') }));
    assert.equal(f.length, 0, dump(f));
  });
  it('QUIET control: a throwing helper awaited first', async () => {
    assert.equal((await fire(VET_THROWS, ['await vetCaller(req);', 'await db.insert(id);'])).length, 0);
  });
  it('QUIET control: a gate name containing $ is matched', async () => {
    const lib = VET_THROWS.replace('vetCaller', 'vet$Caller');
    assert.equal((await fire(lib, ['await vet$Caller(req);', 'await db.insert(id);'], 'import { vet$Caller } from "@/lib/vet";')).length, 0);
  });
  it('FIRES 1: the helper result is ignored', async () => {
    assert.equal((await fire(VET_REFUSES, ['await vetCaller(req);', 'await db.insert(id);'])).length, 1);
    assert.equal((await fire(VET_REFUSES, ['const r = await vetCaller(req);', 'await db.insert(id);'])).length, 1);
  });
  it('FIRES 2: the only 403 is a log line', async () => {
    const lib = 'export async function vetCaller(req: Request) {\n  const user = req.headers.get("x");\n  console.warn("403 for", user);\n  return null;\n}';
    assert.equal((await fire(lib, ['const r = await vetCaller(req);', 'if (r) return r;', 'await db.insert(id);'])).length, 1);
  });
  it('FIRES 3: 403 / forbidden only in a string or an unused Response', async () => {
    const lit = 'export async function vetCaller(req: Request) {\n  return { ok: false, reason: "forbidden 403" };\n}';
    const unused = 'export async function vetCaller(req: Request) {\n  const r = new Response("forbidden", { status: 403 });\n  return null;\n}';
    for (const lib of [lit, unused]) {
      assert.equal((await fire(lib, ['const r = await vetCaller(req);', 'if (r) return r;', 'await db.insert(id);'])).length, 1);
    }
  });
  it('FIRES 4: a side effect runs before the gate, inside the old 700-char window', async () => {
    assert.equal((await fire(VET_REFUSES, ['await db.insert(id);', 'const r = await vetCaller(req);', 'if (r) return r;'])).length, 1);
    assert.equal((await fire(VET_THROWS, ['await db.insert(id);', 'await vetCaller(req);'])).length, 1);
  });
});

// Second review: only exact shapes are proven. Each case below is an
// unprotected route that must fire; the quiet controls above keep the real shapes.
describe('authBypass: exact-shape proof (second review regressions)', () => {
  const R = ['const r = await vetCaller(req);', 'if (r instanceof Response) return r;', 'await db.insert(id);'];
  const lib = (body) => `export async function vetCaller(req: Request) {\n${body}\n}`;
  it('FIRES b: the helper only throws on a bad body and never checks the user', async () => {
    const l = lib('  const body = await req.json();\n  if (!body) throw new Error("bad");\n  return { ok: true };');
    assert.equal((await fire(l, R)).length, 1);
  });
  it('FIRES q: the helper throws on an unrelated value', async () => {
    const l = lib('  const t = req.headers.get("x-trace");\n  if (t === "boom") throw new Error("x");\n  return 1;');
    assert.equal((await fire(l, ['await vetCaller(req);', 'await db.insert(id);'])).length, 1);
  });
  it('FIRES c: the 403 is unreachable behind an unconditional return', async () => {
    const l = lib('  return null;\n  return new Response(null, { status: 403 });');
    assert.equal((await fire(l, ['const r = await vetCaller(req);', 'if (!r) return Response.json({ e: 1 });', 'await db.insert(id);'])).length, 1);
    assert.equal((await fire(l, R)).length, 1);
  });
  it('FIRES e / e2: the result test is inverted', async () => {
    assert.equal((await fire(VET_REFUSES, ['const r = await vetCaller(req);', 'if (!(r instanceof Response)) return r;', 'await db.insert(id);'])).length, 1);
    assert.equal((await fire(VET_REFUSES, ['const r = await vetCaller(req);', 'if (!r) return r;', 'await db.insert(id);'])).length, 1);
  });
  it('FIRES k: the test has an else and the then-branch does not leave', async () => {
    assert.equal((await fire(VET_REFUSES, ['const r = await vetCaller(req);', 'if (r) { audit(r); } else { return Response.json({}); }', 'await db.insert(id);'])).length, 1);
  });
  it('FIRES l: the test carries an extra && false', async () => {
    assert.equal((await fire(VET_REFUSES, ['const r = await vetCaller(req);', 'if (r && false) return r;', 'await db.insert(id);'])).length, 1);
  });
  it('FIRES g2: the gate is handed something other than the handler request', async () => {
    assert.equal((await fire(VET_REFUSES, ['const r = await vetCaller(fakeReq);', 'if (r instanceof Response) return r;', 'await db.insert(id);'])).length, 1);
  });
  it('FIRES i2: a side effect hides inside the gate arguments', async () => {
    assert.equal((await fire(VET_REFUSES, ['const r = await vetCaller((await db.insert(id)) && req);', 'if (r instanceof Response) return r;'])).length, 1);
  });
  it('QUIET control: `if (r) return r` and `return await gate(req, id)`', async () => {
    assert.equal((await fire(VET_REFUSES, ['const r = await vetCaller(req, id);', 'if (r) return r;', 'await db.insert(id);'])).length, 0);
    assert.equal((await fire(VET_REFUSES, ['return await vetCaller(req, id);'])).length, 0);
  });
  it('QUIET control: the refusal sits inside an if on a session variable', async () => {
    const l = 'import { getSession } from "@/auth";\n' + lib('  const session = await getSession(req);\n  if (!session) {\n    return new Response(null, { status: 403 });\n  }\n  return null;');
    assert.equal((await fire(l, R)).length, 0);
  });
});

// Third review: the helper side is a syntactic whitelist too. A helper proves a
// gate only by (b) `const s = [await] <recognised auth call>(..)` then
// `if (<negation of s>) <refuse>`, (c) `if (!req.headers.get('authorization' |
// 'cookie' | 'x-api-key')) <refuse>` (or that read bound first), or delegation.
describe('authBypass: helper whitelist (third review regressions)', () => {
  const NS = 'import { getSession, getServerSession, requireOwner, decodeToken } from "@/auth";\nimport { unauthorized, forbidden } from "next/navigation";\n';
  const helper = (body) => `${NS}export async function vetCaller(req: Request) {\n  ${body}\n}`;
  const R = ['const r = await vetCaller(req);', 'if (r instanceof Response) return r;', 'await db.insert(id);'];
  const T = ['await vetCaller(req);', 'await db.insert(id);'];
  const cases = [
    ['n2 a cookie read compared to a literal', 'if (cookies().get("x") === "never") return new Response(null, { status: 403 }); return null;', R],
    ['n3 authorization === undefined && false', 'if (req.headers.get("authorization") === undefined && false) throw new Error("x"); return null;', T],
    ['n16 authorization && false', 'if (req.headers.get("authorization") && false) throw new Error("x"); return null;', T],
    ['n19 !s && false', 'const s = await getSession(); if (!s && false) throw new Error("x"); return null;', T],
    ['n5 throw when a session exists', 'const s = await getSession(); if (s) throw new Error("x"); return null;', T],
    ['n5b 403 when a session exists', 'const s = await getSession(); if (s) return new Response(null, { status: 403 }); return null;', R],
    ['n21 s && s.admin', 'const s = await getSession(); if (s && s.admin) throw new Error("x"); return null;', T],
    ['n23 a call and an unrelated operand', 'if (getSession().x === 5 && req.method === "NONE") throw new Error("x"); return null;', T],
    ['n7 decodeToken only parses', 'const t = decodeToken(req.headers.get("x")); if (!t) throw new Error("x"); return null;', T],
    ['n7b decodeToken of anything', 'const t = decodeToken(foo); if (!t) throw new Error("x"); return null;', T],
  ];
  for (const [name, body, lines] of cases) {
    it(`FIRES ${name}`, async () => {
      assert.equal((await fire(helper(body), lines)).length, 1);
    });
  }
  // x06 / x06b / x06c: a header-PRESENCE check verifies nothing, so a helper made
  // of one is not a gate (the same check written inline already fires). This
  // includes the synthetic `control_nyilo_like` shape from the review harness.
  // KI 167's real code is admitSiteWrite delegating to requireOwner: that is
  // shape (a), covered by the QUIET controls at the top of this file, and its
  // proof is the NAME `requireOwner` (AUTH_SIGNAL_RE), not the body of REQUIRE_OWNER.
  for (const [name, body, lines] of [
    ['x06 authorization presence in an if', 'if (!req.headers.get("authorization")) throw new Error("401"); return null;', T],
    ['x06b authorization presence bound first', 'const h = req.headers.get("authorization"); if (!h) throw new Error("401"); return null;', T],
    ['x06c cookie presence bound first', 'const h = req.headers.get("cookie"); if (!h) throw new Error("401"); return null;', T],
    ['control_nyilo_like: header presence returning a 401 Response', 'if (!req.headers.get("authorization")) return new Response("no", { status: 401 }); return { ok: true };', R],
  ]) {
    it(`FIRES ${name}`, async () => {
      assert.equal((await fire(helper(body), lines)).length, 1);
    });
  }
  it('FIRES n12b: the handler parameter is named like the gate', async () => {
    const f = unprotected(await findings({
      'tsconfig.json': TSCONFIG, 'src/lib/vet.ts': VET_REFUSES,
      [ROUTE]: [VET_IMPORT, 'export async function POST(req: Request, vetCaller: any) {', '  const r = await vetCaller(req);', '  if (r instanceof Response) return r;', '  await db.insert(1);', '  return Response.json({});', '}'].join('\n'),
    }));
    assert.equal(f.length, 1, dump(f));
  });
  it('FIRES n12: a local binding named like the gate', async () => {
    const f = unprotected(await findings({
      'tsconfig.json': TSCONFIG, 'src/lib/vet.ts': VET_REFUSES,
      [ROUTE]: [VET_IMPORT, 'export async function POST(req: Request) {', '  const vetCaller = async (q: any) => null;', '  const r = await vetCaller(req);', '  if (r instanceof Response) return r;', '  await db.insert(1);', '  return Response.json({});', '}'].join('\n'),
    }));
    assert.equal(f.length, 1, dump(f));
  });
  it('QUIET controls: each whitelisted helper shape', async () => {
    const ok = [
      'const s = await getSession(); if (!s) throw new Error("401"); return null;',
      'const s = await getSession(); if (!s || !s.user) { return new Response(null, { status: 401 }); } return null;',
      'const s = await getServerSession(); if (s == null) return unauthorized(); return null;',
      'const s = await requireOwner(req); if (!s?.id) return new Response(null, { status: 403 }); return null;',
    ];
    for (const body of ok) {
      assert.equal((await fire(helper(body), R)).length, 0, body);
    }
  });
});

// Fourth review: a returned refusal is only a Response with a 401 / 403 status
// or unauthorized() / forbidden(). A plain object fails the handler's
// `instanceof Response` test and the request falls through to the write.
describe('authBypass: a returned refusal must be a Response (fourth review regressions)', () => {
  const NS = 'import { getSession } from "@/auth";\nimport { unauthorized, forbidden } from "next/navigation";\n';
  const helper = (ret) => `${NS}export async function vetCaller(req: Request) {\n  const s = await getSession();\n  if (!s) ${ret}\n  return null;\n}`;
  const R = ['const r = await vetCaller(req);', 'if (r instanceof Response) return r;', 'await db.insert(id);'];
  it('FIRES J1: return { status: 401 }', async () => {
    assert.equal((await fire(helper('return { status: 401 };'), R)).length, 1);
  });
  it('FIRES J3: return { ok: false, code: 403 }', async () => {
    assert.equal((await fire(helper('return { ok: false, code: 403 };'), R)).length, 1);
  });
  it('FIRES X18: return audit(403)', async () => {
    assert.equal((await fire(helper('return audit(403);'), R)).length, 1);
  });
  it('QUIET controls: every accepted refusal shape', async () => {
    for (const ret of [
      'return new Response(null, { status: 401 });',
      'return Response.json({ e: 1 }, { status: 403 });',
      'return NextResponse.json({ e: 1 }, { status: 401 });',
      'return new NextResponse(null, { status: 403 });',
      'return unauthorized();',
      'return forbidden();',
      'throw new Error("401");',
    ]) {
      assert.equal((await fire(helper(ret), R)).length, 0, ret);
    }
  });
});

// Fifth review: tighter helper proofs. Each FIRES case is an unprotected route.
describe('authBypass: tighter helper proofs (fifth review regressions)', () => {
  const IMP = 'import { getSession } from "@/auth";\n';
  const NAV = 'import { unauthorized, forbidden } from "next/navigation";\n';
  const T = ['await vetCaller(req);', 'await db.insert(id);'];
  const R = ['const r = await vetCaller(req);', 'if (r instanceof Response) return r;', 'await db.insert(id);'];
  const body = (b, pre = IMP) => `${pre}export async function vetCaller(req: Request) { ${b} }`;
  const good = 'const s = await getSession(); if (!s) throw new Error("401"); return null;';
  const cases = [
    ['x04 auth() declared in the helper file', body('const s = await auth(); if (!s) throw new Error("401"); return null;', 'async function auth() { return {}; }\n'), T],
    ['x04b getSession declared in the helper file', body(good, 'async function getSession() { return {}; }\n'), T],
    ['x20c getSession shadowed inside the helper', body('const getSession = async () => ({}); ' + good), T],
    ['x20d getSession is a parameter and not imported', 'export async function vetCaller(req: Request, getSession: any) { ' + good + ' }', T],
    ['x17 getSession never imported', 'export const vetCaller = async (req: Request) => { ' + good + ' };', T],
    ['x22 helper without a request parameter', 'export async function vetCaller() { ' + good + ' }', T],
    ['x21 session read not awaited', body('const s = getSession(); if (!s) throw new Error("401"); return null;'), T],
    ['x21b auth() not awaited', body('const s = auth(); if (!s) throw new Error("401"); return null;', 'import { auth } from "@/auth";\n'), T],
    ['x07 only an unrelated property', body('const s = await getSession(); if (!s.theme) throw new Error("401"); return null;'), T],
    ['x07b only an unrelated property chain', body('const s = await getSession(); if (!s?.prefs?.theme) throw new Error("401"); return null;'), T],
    ['A1 a same-file unauthorized()', body('const s = await getSession(); if (!s) { return unauthorized(); } return null;', IMP + 'function unauthorized() { return null; }\n'), R],
    ['A2 forbidden() imported from another module', body('const s = await getSession(); if (!s) { return forbidden(); } return null;', IMP + 'import { forbidden } from "./nothing";\n'), R],
    ['B1 Response.json with the status inside the body', body('const s = await getSession(); if (!s) { return Response.json({ status: 401 }); } return null;'), R],
    ['B2 new Response with no init', body('const s = await getSession(); if (!s) { return new Response("401"); } return null;'), R],
    ['B3 a status that is not the init', body('const s = await getSession(); if (!s) { return new Response(null, { headers: { status: 403 } }); } return null;'), R],
    ['B4 a conditional status', body('const s = await getSession(); if (!s) { return new Response(null, { status: s ? 403 : 200 }); } return null;'), R],
  ];
  for (const [name, lib, lines] of cases) {
    it(`FIRES ${name}`, async () => {
      assert.equal((await fire(lib, lines)).length, 1);
    });
  }
  it('QUIET controls: imported, awaited, identity-shaped, and navigation refusals', async () => {
    const ok = [
      body(good),
      body('const s = await getSession(); if (!s || !s.theme) throw new Error("401"); return null;'),
      body('const s = await getSession(); if (!s?.user) throw new Error("401"); return null;'),
      body('const s = await getSession(); if (s == null) throw new Error("401"); return null;'),
      body('const s = await getSession(); if (!s) { return unauthorized(); } return null;', IMP + NAV),
      body('const s = await getSession(); if (!s) { return Response.json({ e: 1 }, { status: 403 }); } return null;'),
      body('const s = await getSession(); if (!s) { return new Response(null, { status: 401 }); } return null;'),
    ];
    for (const lib of ok) assert.equal((await fire(lib, R)).length, 0, lib);
  });
});

// Nyilo 2026-11-22 (first daily full scan): the gate opens with a request precondition that can only
// turn a caller away, its return type holds braces, and the handler calls it inside a try block.
describe('authBypass: a gate behind a rejecting precondition, with a braced return type, called in try', () => {
  const OWNER_SYNC = [
    'export function requireOwner(req: Request): { keys: string[] } | Response {',
    '  if (!req.headers.get("cookie")) return Response.json({ ok: false }, { status: 401 });',
    '  return { keys: ["k"] };',
    '}',
  ].join('\n');
  const gate = (pre, tail = '  const owner = requireOwner(req);\n  if (owner instanceof Response) return owner;\n') => [
    'import { requireOwner } from "./owner";',
    'export async function ownedThing(req: Request, id: string, write: boolean): Promise<{ keys: string[] } | Response> {',
    pre,
    tail + '  return owner_keys();',
    '}',
    'const owner_keys = () => ({ keys: [] as string[] });',
  ].join('\n').replace('return owner_keys();', 'return owner;');
  const REJECT_PRE = '  if (write && !sameOrigin(req)) return Response.json({ ok: false }, { status: 403 });';
  const tryHandler = (call) => [
    'import { ownedThing } from "@/lib/thing";',
    'export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {',
    '  const { id } = await params;',
    '  try {',
    `    const owned = await ${call};`,
    '    if (owned instanceof Response) return owned;',
    '    return Response.json({ id });',
    '  } catch { return new Response("x", { status: 503 }); }',
    '}',
  ].join('\n');
  const run = (lib, route) => findings({ 'tsconfig.json': TSCONFIG, 'src/lib/owner.ts': OWNER_SYNC, 'src/lib/thing.ts': lib, [ROUTE]: route });

  it('QUIET: rejecting precondition, sync requireOwner, braced return type, gate inside try', async () => {
    const f = await run(gate(REJECT_PRE), tryHandler('ownedThing(req, id, true)'));
    assert.equal(unprotected(f).length, 0, dump(f));
  });
  it('FIRES: the precondition returns a success value early (a bypass), same shape otherwise', async () => {
    const f = await run(gate('  if (isPublic(req)) return { keys: [] };'), tryHandler('ownedThing(req, id, true)'));
    assert.equal(unprotected(f).length, 1, dump(f));
  });
  it('FIRES: a rejecting precondition but no auth read after it', async () => {
    const f = await run(gate(REJECT_PRE, '  const owner = { keys: [] as string[] };\n'), tryHandler('ownedThing(req, id, true)'));
    assert.equal(unprotected(f).length, 1, dump(f));
  });
  it('FIRES: an unguarded handler in a try block', async () => {
    const f = await findings({ [ROUTE]: 'export async function PATCH(req: Request) {\n  try {\n    await save(req);\n    return Response.json({ ok: true });\n  } catch { return new Response("x", { status: 503 }); }\n}\nasync function save(r: Request) { return r; }' });
    assert.equal(unprotected(f).length, 1, dump(f));
  });
});
