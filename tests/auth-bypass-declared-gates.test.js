'use strict';

// Nyilo daily scan 2026-11-22: a repo names its own gate functions in `.gatetest.json`
// (`modules.authBypass.gates`) and marks deliberately open handlers with
// `// gatetest: public-by-design: <reason>`. A declared name counts only as the handler's first
// effectful statement, called with the request, with its result gating the response; the reason is required.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AuthBypass = require('../src/modules/auth-bypass');

async function findings(files, gates) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-authbypass-declared-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    const checks = [];
    const cfg = { projectRoot: root, getModuleConfig: () => (gates === undefined ? {} : { gates }) };
    await new AuthBypass().run({ addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); } }, cfg);
    return checks.filter((c) => !c.passed);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const ROUTE = 'src/app/api/admin/sites/[id]/takedown/route.ts';
const unprotected = (f) => f.filter((c) => /unprotected/i.test(JSON.stringify(c)));
const next = (handlerBody, pre = '') => [
  'import { admitOperator, operatorBody } from "@/lib/operator";',
  pre,
  'export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {',
  handlerBody,
  '}',
].join('\n');
const run = async (src, gates = ['admitOperator']) => unprotected(await findings({ [ROUTE]: src }, gates)).length;

describe('authBypass: gates declared in modules.authBypass.gates', () => {
  const VERDICT = '  const { id } = await params;\n  const op = await admitOperator(req);\n  if (op instanceof Response) return op;\n  await takedown(id);\n  return Response.json({ ok: true });';

  it('QUIET: a declared gate leads the handler and its Response is returned', async () => {
    assert.equal(await run(next(VERDICT)), 0);
  });
  it('FIRES: the same handler with no declaration (control: the name alone proves nothing)', async () => {
    assert.equal(await run(next(VERDICT), []), 1);
  });
  it('FIRES: a different name declared (the declaration is per name)', async () => {
    assert.equal(await run(next(VERDICT), ['somethingElse']), 1);
  });
  it('QUIET: `if (!op.ok) return ..` and `return G(req)` shapes', async () => {
    assert.equal(await run(next('  const op = await admitOperator(req);\n  if (!op.ok) return Response.json({ e: 1 }, { status: 403 });\n  await takedown();\n  return Response.json({});')), 0);
    assert.equal(await run(next('  return admitOperator(req);')), 0);
  });
  it('FIRES: the gate is called AFTER the side effect', async () => {
    assert.equal(await run(next('  await takedown();\n  const op = await admitOperator(req);\n  if (op instanceof Response) return op;\n  return Response.json({});')), 1);
  });
  it('FIRES: the result is ignored', async () => {
    assert.equal(await run(next('  const op = await admitOperator(req);\n  await takedown();\n  return Response.json({});')), 1);
  });
  it('FIRES: a bare call whose definition is unknown (it may return a verdict instead of throwing)', async () => {
    assert.equal(await run(next('  await admitOperator(req);\n  await takedown();\n  return Response.json({});')), 1);
  });
  it('FIRES: the refusal branch does not leave (`if (op instanceof Response) log(op)`)', async () => {
    assert.equal(await run(next('  const op = await admitOperator(req);\n  if (op instanceof Response) { log(op); }\n  await takedown();\n  return Response.json({});')), 1);
  });
  it('FIRES: called inside a conditional branch, so a path skips it', async () => {
    assert.equal(await run(next('  if (params) { const op = await admitOperator(req); if (op instanceof Response) return op; }\n  await takedown();\n  return Response.json({});')), 1);
  });
  it('FIRES: the request is not passed to it', async () => {
    assert.equal(await run(next('  const op = await admitOperator();\n  if (op instanceof Response) return op;\n  await takedown();\n  return Response.json({});')), 1);
  });
  it('FIRES: a local variable of the same name shadows the declared gate', async () => {
    assert.equal(await run(next('  const admitOperator = async (_r: Request) => null;\n  const op = await admitOperator(req);\n  if (op instanceof Response) return op;\n  await takedown();\n  return Response.json({});')), 1);
  });
  it('QUIET: the caller key derived from the request, `ownedSet(id, ownerKey(req))`', async () => {
    const src = 'export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {\n  const { id } = await params;\n  const owned = await ownedSet(id, ownerKey(req));\n  if (!owned) return Response.json({ e: 1 }, { status: 404 });\n  await save(id);\n  return Response.json({});\n}';
    assert.equal(await run(src, ['ownedSet']), 0);
    assert.equal(await run(src, []), 1);
  });
  it('QUIET: a declared gate passed as middleware ahead of an Express handler; FIRES when it is the handler itself', async () => {
    const files = (mw) => ({ 'src/server.js': `function mount(app) {\n  app.post('/api/admin/x', ${mw}(req, res) => { db.save(req.body); res.json({ ok: true }); });\n}\nmodule.exports = { mount };` });
    assert.equal(unprotected(await findings(files('admitOperator, '), ['admitOperator'])).length, 0);
    assert.equal(unprotected(await findings(files(''), ['admitOperator'])).length, 1);
    assert.equal(unprotected(await findings(files('admitOperator, '), [])).length, 1);
  });
  it('WARNS and applies nothing for a gates entry that is not a function name', async () => {
    const f = await findings({ [ROUTE]: next(VERDICT) }, ['rm -rf /', 3]);
    assert.equal(f.filter((c) => c.id === 'auth-bypass:config:invalid-gate').length, 2);
    assert.equal(unprotected(f).length, 1);
  });
});

describe('authBypass: // gatetest: public-by-design: <reason>', () => {
  const POST = 'export async function POST(req: Request) {\n  await saveEnquiry(await req.json());\n  return Response.json({ ok: true });\n}';
  const PUB = 'src/app/api/waitlist/route.ts';
  const withComment = (c) => `${c}\n${POST}`;
  const count = async (src) => unprotected(await findings({ [PUB]: src })).length;

  it('FIRES: an unannotated mutating handler (control)', async () => {
    assert.equal(await count(POST), 1);
  });
  it('QUIET: annotation with a stated reason above a POST handler', async () => {
    assert.equal(await count(withComment('// gatetest: public-by-design: waitlist signup, rate limited per ip and takes no existing account data')), 0);
  });
  it('QUIET: the annotation inside the handler body', async () => {
    assert.equal(await count(POST.replace('{\n', '{\n  // gatetest: public-by-design: enquiry notices carry an HMAC token in the path\n')), 0);
  });
  it('FIRES: a bare marker, no reason', async () => {
    assert.equal(await count(withComment('// gatetest: public-by-design:')), 1);
    assert.equal(await count(withComment('// gatetest: public-by-design')), 1);
  });
  it('FIRES: a stand-in or too short a reason', async () => {
    for (const r of ['todo', 'because', 'n/a', 'it is ok', 'trust me']) assert.equal(await count(withComment(`// gatetest: public-by-design: ${r}`)), 1, r);
  });
  it('FIRES: the annotation is on a different handler in another file', async () => {
    const other = unprotected(await findings({ [PUB]: POST, 'src/app/api/other/route.ts': withComment('// gatetest: public-by-design: a long enough reason to count here') })).length;
    assert.equal(other, 1);
  });
  it('FIRES: a different tool name (`// other: public-by-design: ...`) is not the annotation', async () => {
    assert.equal(await count(withComment('// other: public-by-design: a long enough reason to count here')), 1);
  });
});
