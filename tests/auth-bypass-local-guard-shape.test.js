'use strict';

// GT-S.0: a same-file helper that wraps a session primitive and refuses with 401/403 is a guard by what
// it does, whatever it is called (PR #11834, website/app/api/account/clients/route.ts:26).
// Every quiet shape has a firing neighbour: a helper that never refuses, or a handler that drops the refusal.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AuthBypass = require('../src/modules/auth-bypass');
const { localGuardProtects } = require('../src/core/ast-local-guard');

async function findings(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-authbypass-localguard-'));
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

const ROUTE = 'app/api/account/clients/route.ts';
const dump = (f) => f.map((x) => JSON.stringify(x)).join('|');

const HELPER = [
  'import { sessionAccount } from "@/app/lib/verified-account";',
  'const json = (b: unknown, status = 200) => Response.json(b, { status });',
  'async function owner(): Promise<{ email: string } | { refusal: Response }> {',
  '  const a = await sessionAccount();',
  '  if (a.state === "verified") return { email: a.email };',
  '  return { refusal: json({ error: "Sign in" }, 401) };',
  '}',
].join('\n');

const route = (helper, gate) => [helper, 'export async function GET(req: Request) {', '  const who = await owner();', ...gate,
  '  const rows = await db.query("select 1 where e = $1", [(who as any).email]);', '  return json({ rows });', '}'].join('\n');

describe('authBypass: a local helper is a guard by shape (GT-S.0)', () => {
  it('QUIET: owner() wraps sessionAccount, returns 401, handler early-returns the refusal', async () => {
    const f = await findings({ [ROUTE]: route(HELPER, ['  if ("refusal" in who) return who.refusal;']) });
    assert.equal(f.length, 0, dump(f));
  });
  it('QUIET: a throwing helper gates a bare call', async () => {
    const helper = HELPER.replace('return { refusal: json({ error: "Sign in" }, 401) };', 'throw new Response("no", { status: 401 });');
    const f = await findings({ [ROUTE]: route(helper, []) });
    assert.equal(f.length, 0, dump(f));
  });
  it('QUIET: a const-arrow helper with `!who` early return', async () => {
    const helper = [
      'import { getServerSession } from "next-auth";',
      'const owner = async () => { const s = await getServerSession(); if (!s) return null; return s; };',
    ].join('\n').replace('return null;', 'return new Response("x", { status: 403 });');
    const f = await findings({ [ROUTE]: route(helper, ['  if (who instanceof Response) return who;']) });
    assert.equal(f.length, 0, dump(f));
  });
  it('FIRES: the helper wraps the session but never returns a refusal', async () => {
    const helper = HELPER.replace('return { refusal: json({ error: "Sign in" }, 401) };', 'return { refusal: null };');
    const f = await findings({ [ROUTE]: route(helper, ['  if ("refusal" in who) return who.refusal;']) });
    assert.equal(f.length, 1, dump(f));
  });
  it('FIRES: the handler ignores the helper refusal and reads data anyway', async () => {
    const f = await findings({ [ROUTE]: route(HELPER, []) });
    assert.equal(f.length, 1, dump(f));
  });
  it('FIRES: the handler tests something unrelated to the helper result', async () => {
    const f = await findings({ [ROUTE]: route(HELPER, ['  if (req.method === "X") return json({}, 400);']) });
    assert.equal(f.length, 1, dump(f));
  });
  it('FIRES: a helper that refuses but never touches a session primitive', async () => {
    const helper = 'async function owner() { if (Math.random() > 2) return { email: "a" }; return { refusal: Response.json({}, { status: 401 }) }; }';
    const f = await findings({ [ROUTE]: route(helper, ['  if ("refusal" in who) return who.refusal;']) });
    assert.equal(f.length, 1, dump(f));
  });
  it('FIRES: `if (who)` returns the result itself, which is truthy for a refusal too', async () => {
    const f = await findings({ [ROUTE]: [HELPER, 'export async function GET() {', '  const who = await owner();',
      '  if (who) return Response.json(who);', '  return Response.json(await db.query("select 1"));', '}'].join('\n') });
    assert.equal(f.length, 1, dump(f));
  });
  it('FIRES: a refusal answered with status 200 is not a gate', async () => {
    const f = await findings({ [ROUTE]: route(HELPER, ['  if ("refusal" in who) return Response.json({}, { status: 200 });']) });
    assert.equal(f.length, 1, dump(f));
  });
  it('FIRES: success-path polarity `!("refusal" in who)` returning a refusal-less value', async () => {
    const f = await findings({ [ROUTE]: route(HELPER, ['  if (!("refusal" in who)) return who;']) });
    assert.equal(f.length, 1, dump(f));
  });
  it('QUIET: `!who.ok` early-returning a 401 response', async () => {
    const helper = HELPER.replace('return { email: a.email };', 'return { ok: true, email: a.email };').replace('{ refusal:', '{ ok: false, refusal:');
    const f = await findings({ [ROUTE]: route(helper, ['  if (!who.ok) return json({}, 401);']) });
    assert.equal(f.length, 0, dump(f));
  });
  it('FIRES: destructured SUCCESS key `if (account) return account` is not a refusal gate', async () => {
    const helper = HELPER.replace('{ email: a.email }', '{ account: a.email }');
    const f = await findings({ [ROUTE]: [helper, 'export async function GET() {', '  const { account } = await owner();',
      '  if (account) return Response.json(account);', '  return Response.json(await db.query("select 1"));', '}'].join('\n') });
    assert.equal(f.length, 1, dump(f));
  });
  it('QUIET: destructured REFUSAL key early-returned gates the handler', async () => {
    const f = await findings({ [ROUTE]: [HELPER, 'export async function GET() {', '  const { refusal } = await owner();',
      '  if (refusal) return refusal;', '  return Response.json(await db.query("select 1"));', '}'].join('\n') });
    assert.equal(f.length, 0, dump(f));
  });
  it('FIRES: member access of the SUCCESS key is not a refusal gate', async () => {
    const f = await findings({ [ROUTE]: route(HELPER, ['  if (who.email) return json({}, 401);']) });
    assert.equal(f.length, 1, dump(f));
  });
  it('unit: non-handler methods and unparsable input are not protected', () => {
    assert.equal(localGuardProtects('a/route.ts', route(HELPER, ['  if ("refusal" in who) return who.refusal;']), 'GET', null), true);
    assert.equal(localGuardProtects('a/route.ts', route(HELPER, ['  if ("refusal" in who) return who.refusal;']), 'POST', null), false);
    assert.equal(localGuardProtects('a/route.ts', 'export function GET( {', 'GET', null), false);
  });
});
