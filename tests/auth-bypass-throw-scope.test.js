'use strict';

// A helper's `throw` enforces by itself only at the helper's own function scope.
// A rethrow inside `catch (e) { throw e }` or a throw inside a nested callback does not stop
// the handler when the helper RETURNS `{ ok: false }` on auth failure and the result is ignored.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AuthBypass = require('../src/modules/auth-bypass');

async function findings(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-authbypass-throw-'));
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
const dump = (f) => f.map((x) => JSON.stringify(x)).join('|');

const CATCH_RETHROW = [
  'async function guard(req: Request) {',
  '  try { await audit(req); } catch (e) { throw e; }',
  '  const session = await getServerSession(req); if (!session) return { ok: false };',
  '  return { ok: true };',
  '}',
].join('\n');
const NESTED_THROW = [
  'async function guard(req: Request) {',
  '  [1].forEach((x) => { throw new Error("bad " + x); });',
  '  const session = await getServerSession(req); if (!session) return { ok: false };',
  '  return { ok: true };',
  '}',
].join('\n');
const TOP_THROW = [
  'async function guard(req: Request) {',
  '  try { await audit(req); } catch (e) { log(e); }',
  '  const session = await getServerSession(req); if (!session) throw new Response("no", { status: 401 });',
  '  return { ok: true };',
  '}',
].join('\n');
const IF_BLOCK_THROW = [
  'async function guard(req: Request) {',
  '  const session = await getServerSession(req); if (!session) { throw new Response("no", { status: 401 }); }',
  '  return { ok: true };',
  '}',
].join('\n');

const plain = (helper) => [helper, 'export async function POST(req: Request) {', '  const r = await guard(req);', '  await db.insert({ ok: true });', '  return Response.json({});', '}'].join('\n');
const arrow = (helper) => [helper, 'export const POST = async (req: Request) => {', '  const r = await guard(req);', '  await db.insert({ ok: true });', '  return Response.json({});', '};'].join('\n');

describe('authBypass: only a top-level, non-rethrow throw is self-enforcing', () => {
  for (const [label, wrap] of [['plain', plain], ['arrow', arrow]]) {
    it(`FIRES: catch-rethrow helper returning {ok:false}, ${label} handler`, async () => {
      const f = await findings({ [ROUTE]: wrap(CATCH_RETHROW) });
      assert.equal(f.length, 1, dump(f));
    });
    it(`FIRES: throw only inside a nested callback, ${label} handler`, async () => {
      const f = await findings({ [ROUTE]: wrap(NESTED_THROW) });
      assert.equal(f.length, 1, dump(f));
    });
    it(`QUIET: helper throws on missing auth at top level, ${label} handler`, async () => {
      const f = await findings({ [ROUTE]: wrap(TOP_THROW) });
      assert.equal(f.length, 0, dump(f));
    });
    it(`QUIET: helper throws inside an if block, ${label} handler`, async () => {
      const f = await findings({ [ROUTE]: wrap(IF_BLOCK_THROW) });
      assert.equal(f.length, 0, dump(f));
    });
  }
});
