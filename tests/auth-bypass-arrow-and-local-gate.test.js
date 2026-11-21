'use strict';

// KI 174 / 175 (GT-F.221, GT-F.222): a gate result the handler ignores.
// 174: an exported ARROW route handler is read the way a `function` handler is.
// 175: a same-file gate helper, resolved by its definition, whose result is dropped.
// Every firing shape has a quiet neighbour (`if (r instanceof Response) return r`).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AuthBypass = require('../src/modules/auth-bypass');

async function findings(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-authbypass-arrow-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    const checks = [];
    await new AuthBypass().run({ addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); } }, { projectRoot: root });
    return checks.filter((c) => !c.passed && /unprotected/i.test(JSON.stringify(c)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const ROUTE = 'app/api/sites/route.ts';
const TSCONFIG = JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } });
const dump = (f) => f.map((x) => JSON.stringify(x)).join('|');

const AUTH_LIB = [
  'export async function requireAuth(req: Request) {',
  '  if (!req.headers.get("authorization")) return new Response("no", { status: 401 });',
  '  return { ok: true };',
  '}',
].join('\n');

const arrow = (tail) => [
  'import { requireAuth } from "@/lib/auth";',
  'export const POST = async (req: Request) => {',
  '  const r = await requireAuth(req);',
  ...tail,
  '  await db.insert({ ok: true });',
  '  return Response.json({ ok: true });',
  '};',
].join('\n');

describe('authBypass: an exported arrow handler that ignores its gate result (KI 174)', () => {
  it('FIRES: the arrow handler drops the gate result', async () => {
    const f = await findings({ 'tsconfig.json': TSCONFIG, 'src/lib/auth.ts': AUTH_LIB, [ROUTE]: arrow([]) });
    assert.equal(f.length, 1, dump(f));
  });
  it('QUIET: the same arrow handler returns on `r instanceof Response`', async () => {
    const f = await findings({ 'tsconfig.json': TSCONFIG, 'src/lib/auth.ts': AUTH_LIB, [ROUTE]: arrow(['  if (r instanceof Response) return r;']) });
    assert.equal(f.length, 0, dump(f));
  });
  it('FIRES: an arrow handler with no gate at all', async () => {
    const f = await findings({ [ROUTE]: 'export const POST = async (req: Request) => {\n  await db.insert({});\n  return Response.json({});\n};\n' });
    assert.equal(f.length, 1, dump(f));
  });
});

const local = (tail) => [
  'async function guard(req: Request) {',
  '  if (!req.headers.get("authorization")) return new Response("no", { status: 401 });',
  '  return { ok: true };',
  '}',
  'export async function POST(req: Request) {',
  '  const r = await guard(req);',
  ...tail,
  '  await db.insert({ ok: true });',
  '  return Response.json({ ok: true });',
  '}',
].join('\n');

describe('authBypass: a same-file gate helper whose result is ignored (KI 175)', () => {
  it('FIRES: the same-file helper result is dropped', async () => {
    const f = await findings({ [ROUTE]: local([]) });
    assert.equal(f.length, 1, dump(f));
  });
  it('QUIET: the same helper with `if (r instanceof Response) return r`', async () => {
    const f = await findings({ [ROUTE]: local(['  if (r instanceof Response) return r;']) });
    assert.equal(f.length, 0, dump(f));
  });
});

// A same-file helper whose failure path THROWS enforces by itself: a bound-but-unchecked
// result from it is protection (review of 008ab25fa). A helper that RETURNS its failure
// still needs the handler to act on the result.
const THROWING = [
  'async function guard(req: Request) {',
  '  if (!req.headers.get("authorization")) throw new Response("no", { status: 401 });',
  '  return { id: 1 };',
  '}',
].join('\n');
const throwingFn = (call) => [
  THROWING,
  'export async function POST(req: Request) {',
  ...call,
  '  return Response.json({ ok: true });',
  '}',
].join('\n');
const throwingArrow = (call) => [
  THROWING,
  'export const POST = async (req: Request) => {',
  ...call,
  '  return Response.json({ ok: true });',
  '};',
].join('\n');

describe('authBypass: a same-file helper that throws on failure enforces by itself', () => {
  const used = ['  const user = await guard(req);', '  await db.insert({ owner: user.id });'];
  const unused = ['  const user = await guard(req);', '  await db.insert({ ok: true });'];
  const unbound = ['  await guard(req);', '  await db.insert({ ok: true });'];
  it('QUIET: throwing helper, result bound and used', async () => {
    const f = await findings({ [ROUTE]: throwingFn(used) });
    assert.equal(f.length, 0, dump(f));
  });
  it('QUIET: throwing helper, result bound and unused', async () => {
    const f = await findings({ [ROUTE]: throwingFn(unused) });
    assert.equal(f.length, 0, dump(f));
  });
  it('QUIET: throwing helper, arrow handler, bound and used', async () => {
    const f = await findings({ [ROUTE]: throwingArrow(used) });
    assert.equal(f.length, 0, dump(f));
  });
  it('QUIET: throwing helper, arrow handler, bound and unused', async () => {
    const f = await findings({ [ROUTE]: throwingArrow(unused) });
    assert.equal(f.length, 0, dump(f));
  });
  it('QUIET: throwing helper, unbound call', async () => {
    const f = await findings({ [ROUTE]: throwingFn(unbound) });
    assert.equal(f.length, 0, dump(f));
  });
  it('FIRES: a returning helper whose result is dropped (control)', async () => {
    const f = await findings({ [ROUTE]: local([]) });
    assert.equal(f.length, 1, dump(f));
  });
});
