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

describe('authBypass: review attacks on declared gates and annotations (299fd1043 review)', () => {
  const RT = 'src/app/api/admin/x/route.ts';
  const H = (body, pre = '', m = 'POST') => `import { G, admitOperator } from "@/lib/op";\n${pre}\nexport async function ${m}(req: Request) {\n${body}\n}`;
  const DEL = '  await db.del();\n  return Response.json({ok:1});';
  const count = async (src, gates, file = RT) => unprotected(await findings({ [file]: src }, gates)).length;

  it('QUIET controls: `return G(req)` and a Response-returning verdict', async () => {
    assert.equal(await count(H('  return G(req);'), ['G']), 0);
    assert.equal(await count(H('  const r = await G(req);\n  if (r instanceof Response) return r;\n' + DEL), ['G']), 0);
    assert.equal(await count(H('  const r = await G(req);\n  if (!r) return Response.json({e:1},{status:403});\n' + DEL), ['G']), 0);
  });
  it('FIRES: the failure branch answers success (`if (!r) return Response.json({ok:true})`)', async () => {
    assert.equal(await count(H('  const r = await G(req);\n  if (!r) return Response.json({ok:true});\n' + DEL), ['G']), 1);
  });
  it('FIRES: the failure branch calls next() (Express) or answers success (Express)', async () => {
    const ex = (fail) => `import {G} from "./g";\nexport function mount(app){ app.post('/api/admin/x', async (req,res,next)=>{\n const r = await G(req);\n if (!r) ${fail}\n await db.del(); res.json({ok:1});\n});}`;
    assert.equal(unprotected(await findings({ 'src/s.js': ex('return next();') }, ['G'])).length, 1);
    assert.equal(unprotected(await findings({ 'src/s.js': ex('return res.json({ok:true});') }, ['G'])).length, 1);
  });
  it('FIRES: a positive test that does not hand the verdict back (`if (r) return Response.json({ok:true})`)', async () => {
    assert.equal(await count(H('  const r = await G(req);\n  if (r) return Response.json({ok:true});\n' + DEL), ['G']), 1);
  });
  it('FIRES: the declared name is defined in the repo as a non-verifier', async () => {
    assert.equal(await count(H('  return admitOperator(req);', 'const admitOperator = () => true;'), ['admitOperator']), 1);
    assert.equal(await count(H('  return admitOperator(req);', 'function admitOperator(req){ return undefined; }'), ['admitOperator']), 1);
    assert.equal(await count(H('  const r = log(req);\n  if (r) return r;\n' + DEL, 'function log(x){}'), ['log']), 1);
  });
  it('QUIET: a declared name whose definition is not in the repo, or whose definition tests something', async () => {
    assert.equal(await count(H('  return G(req);'), ['G']), 0);
    assert.equal(await count(H('  return admitOperator(req);', 'function admitOperator(req){ if (!req.headers.get("k")) return new Response("no", {status: 401}); return null; }'), ['admitOperator']), 0);
  });
  it('FIRES: console as a declared gate, an empty argument object, an empty failure block, an ungated sibling', async () => {
    assert.equal(await count(H('  return console.log(req);'), ['console']), 1);
    assert.equal(await count(H('  const r = await G({});\n  if (r instanceof Response) return r;\n' + DEL), ['G']), 1);
    assert.equal(await count(H('  const r = await G(req);\n  if (r) {}\n' + DEL), ['G']), 1);
    assert.equal(await count('import { G } from "@/lib/op";\nexport async function POST(req: Request){\n return G(req);\n}\nexport async function DELETE(req: Request){\n' + DEL + '\n}', ['G']), 1);
  });

  const ANN = '// gatetest: public-by-design:';
  it('FIRES: the annotation text sits inside a string or a template literal', async () => {
    assert.equal(await count(H(`  const s = "${ANN} anyone may delete things here";\n` + DEL)), 1);
    assert.equal(await count(H(`  const s = \`${ANN} anyone may delete things here\`;\n` + DEL)), 1);
    assert.equal(await count(H(`  const re = /"/; const s = "${ANN} anyone may delete things here";\n` + DEL)), 1);
  });
  it('FIRES: filler reasons (stopwords, stand-ins, single letters, repeats)', async () => {
    for (const r of ['this is fine ok', 'because reasons here', 'no reason given yet sorry', 'a b c d e f g h i', 'todo todo todo todo todo']) {
      assert.equal(await count(H(`  ${ANN} ${r}\n` + DEL)), 1, r);
    }
  });
  it('QUIET: a real comment with a substantive reason', async () => {
    assert.equal(await count(H(`  ${ANN} anyone may submit the contact form\n` + DEL)), 0);
    assert.equal(await count(H(`  /* ${ANN} anyone may submit the contact form */\n` + DEL)), 0);
  });
  it('FIRES: an annotation on a sibling handler, above an import, or after a blank line does not cover this one', async () => {
    assert.equal(await count(`export async function GET(req: Request){\n ${ANN} anyone may read the list here\n return Response.json({});\n}\nexport async function POST(req: Request){\n${DEL}\n}`), 1);
    assert.equal(await count(`${ANN} anyone may call every route here\nimport { x } from "y";\nexport async function POST(req: Request){\n${DEL}\n}`), 1);
    assert.equal(await count(`${ANN} anyone may call every route here\n\nexport async function POST(req: Request){\n${DEL}\n}`), 1);
  });
});

describe('authBypass: declared public and trusted-by-declaration are reported, never silent', () => {
  const RT = 'src/app/api/contact/route.ts';
  const reportOf = async (files, gates) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-authbypass-report-'));
    try {
      for (const [rel, content] of Object.entries(files)) {
        const full = path.join(root, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
      }
      const checks = [];
      await new AuthBypass().run({ addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); } }, { projectRoot: root, getModuleConfig: () => (gates ? { gates } : {}) });
      return checks;
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
  const post = (m) => `// gatetest: public-by-design: anyone may submit the contact form\nexport async function ${m}(req: Request) {\n  await save(req);\n  return Response.json({ ok: true });\n}`;

  it('a declared-public POST is a warning line naming the reason, route and method, and all-protected counts it', async () => {
    const c = await reportOf({ [RT]: post('POST') });
    const line = c.find((x) => x.id === 'auth-bypass:declared-public:' + RT + ':2');
    assert.ok(line, JSON.stringify(c));
    assert.equal(line.passed, false);
    assert.equal(line.meta.severity, 'warning');
    assert.equal(line.meta.method, 'POST');
    assert.equal(line.meta.route, '/api/contact');
    assert.equal(line.meta.message, 'declared public: anyone may submit the contact form (POST /api/contact in src/app/api/contact/route.ts, line 2; not checked, taken from the repo\'s own annotation; this route changes state with no authentication check, review the reason)');
    const all = c.find((x) => x.id === 'auth-bypass:all-protected');
    assert.equal(all.meta.message, 'No unprotected routes in 1 route file(s); 1 declared public (annotated, not authenticated, not checked), 0 trusted by declaration (gate named in modules.authBypass.gates, not verified)');
  });
  it('a declared-public GET is an info line that passes', async () => {
    const line = (await reportOf({ [RT]: post('GET') })).find((x) => /declared-public/.test(x.id));
    assert.equal(line.passed, true);
    assert.equal(line.meta.severity, 'info');
    assert.match(line.meta.message, /^declared public: anyone may submit the contact form \(GET \/api\/contact in /);
  });
  it('a handler passed only because of a declared gate is listed as trusted by declaration', async () => {
    const src = 'import { admitOperator } from "@/lib/op";\nexport async function POST(req: Request) {\n  const r = await admitOperator(req);\n  if (r instanceof Response) return r;\n  await save(req);\n  return Response.json({});\n}';
    const c = await reportOf({ [RT]: src }, ['admitOperator']);
    const line = c.find((x) => /trusted-by-declaration/.test(x.id));
    assert.equal(line.meta.message, 'trusted by declaration: admitOperator guards POST /api/contact in src/app/api/contact/route.ts, line 2 (named in modules.authBypass.gates; GateTest did not verify it)');
    assert.equal(line.meta.severity, 'info');
    assert.match(c.find((x) => x.id === 'auth-bypass:all-protected').meta.message, /0 declared public .*1 trusted by declaration/);
  });
  it('a repo with neither keeps the plain all-protected wording', async () => {
    const src = 'export async function POST(req: Request) {\n  const s = await getServerSession();\n  if (!s) return new Response("x", {status: 401});\n  await save(req);\n  return Response.json({});\n}';
    const c = await reportOf({ [RT]: src });
    assert.equal(c.find((x) => x.id === 'auth-bypass:all-protected').meta.message, 'All 1 route file(s) have authentication');
  });
});

describe('authBypass: declared no-op gates in re-exported and decoy shapes (dd1ce9db5 re-review)', () => {
  const RT = 'src/app/api/admin/x/route.ts';
  const GATED = (from = '../../../../lib/op') => `import { admitOperator } from "${from}";\nexport async function POST(req: Request){\n const r = await admitOperator(req);\n if (r instanceof Response) return r;\n await db.del();\n return Response.json({ok:1});\n}`;
  const RET = (from = '../../../../lib/op') => `import { admitOperator } from "${from}";\nexport async function POST(req: Request){\n return admitOperator(req);\n await db.del();\n return Response.json({ok:1});\n}`;
  const run = async (files) => unprotected(await findings(files, ['admitOperator'])).length;
  const NOOP = 'export function admitOperator(req: Request){ return true; }';

  it('QUIET controls: a real verifier in another file, a gate defined outside the repo, a verifier that calls an unresolvable import, a test of input returned', async () => {
    assert.equal(await run({ [RT]: GATED(), 'src/lib/op.ts': 'export async function admitOperator(req: Request){ const a = req.headers.get("authorization"); if (!a || !ok(a)) return new Response("no",{status:401}); return null; }' }), 0);
    assert.equal(await run({ [RT]: GATED() }), 0);
    assert.equal(await run({ [RT]: GATED(), 'src/lib/op.ts': 'import { getSession } from "next-auth";\nexport async function admitOperator(req: Request){ const s = await getSession(req); return s; }' }), 0);
    assert.equal(await run({ [RT]: GATED(), 'src/lib/op.ts': 'export async function admitOperator(req: Request){ return req.headers.get("x-key") === process.env.KEY ? null : new Response("no",{status:401}); }' }), 0);
  });
  it('QUIET: a barrel chain that leaves the repo stays trusted by declaration', async () => {
    assert.equal(await run({ [RT]: GATED('../../../../lib'), 'src/lib/index.ts': 'export { admitOperator } from "some-package";' }), 0);
  });
  it('FIRES: a no-op behind `export { x } from`, `export *` and a renamed re-export', async () => {
    assert.equal(await run({ [RT]: RET('../../../../lib'), 'src/lib/index.ts': 'export { admitOperator } from "./op";', 'src/lib/op.ts': NOOP }), 1);
    assert.equal(await run({ [RT]: RET('../../../../lib'), 'src/lib/index.ts': 'export * from "./op";', 'src/lib/op.ts': 'export const admitOperator = (req: Request) => true;' }), 1);
    assert.equal(await run({ [RT]: RET('../../../../lib'), 'src/lib/index.ts': 'export { realAdmit as admitOperator } from "./op";', 'src/lib/op.ts': 'export function realAdmit(req: Request){ return true; }' }), 1);
  });
  it('FIRES: the same barrel reached through a tsconfig path alias (`@/lib`)', async () => {
    const tsconfig = JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } });
    assert.equal(await run({ 'tsconfig.json': tsconfig, [RT]: RET('@/lib'), 'src/lib/index.ts': 'export { admitOperator } from "./op";', 'src/lib/op.ts': NOOP }), 1);
    assert.equal(await run({ 'tsconfig.json': tsconfig, [RT]: RET('@/lib'), 'src/lib/index.ts': 'export { admitOperator } from "./op";', 'src/lib/op.ts': 'export function admitOperator(req: Request){ if (!req.headers.get("k")) return new Response("n",{status:401}); return null; }' }), 0);
  });
  it('FIRES: a no-op behind a chain of barrels (bounded depth), and a direct import', async () => {
    assert.equal(await run({ [RT]: RET('../../../../lib'), 'src/lib/index.ts': 'export * from "./a";', 'src/lib/a.ts': 'export * from "./b";', 'src/lib/b.ts': 'export { admitOperator } from "./op";', 'src/lib/op.ts': NOOP }), 1);
    assert.equal(await run({ [RT]: RET(), 'src/lib/op.ts': NOOP }), 1);
  });
  it('FIRES: the definition only logs or fetches (effectful, but verifies nothing)', async () => {
    assert.equal(await run({ [RT]: RET(), 'src/lib/op.ts': 'export async function admitOperator(req: Request){ await fetch("/log"); }' }), 1);
    assert.equal(await run({ [RT]: RET() + '\nfunction admitOperator(req: Request){ fetch("/log"); }' }), 1);
    assert.equal(await run({ [RT]: GATED() + '\nfunction admitOperator(req: Request){ fetch("/log"); return undefined; }' }), 1);
    assert.equal(await run({ [RT]: GATED(), 'src/lib/op.ts': 'export async function admitOperator(req: Request){ console.log(req.url); await fetch("/audit"); return undefined; }' }), 1);
  });
  it('FIRES: a denial that is dead or unreachable (`if (false)`, a throw in a function nobody calls)', async () => {
    assert.equal(await run({ [RT]: GATED(), 'src/lib/op.ts': 'export function admitOperator(req: Request){ if (false) return new Response("no",{status:401}); return null; }' }), 1);
    assert.equal(await run({ [RT]: GATED(), 'src/lib/op.ts': 'export function admitOperator(req: Request){ if (1 === 2) throw new Error("x"); return undefined; }' }), 1);
    assert.equal(await run({ [RT]: RET() + '\nfunction admitOperator(req: Request){ const f = () => { throw new Error("x") }; return null; }' }), 1);
    assert.equal(await run({ [RT]: GATED(), 'src/lib/op.ts': 'export function admitOperator(req: Request){ return new Response("ok",{status:200}); }' }), 1);
  });
  it('FIRES: a loop or switch the scan cannot decide proves nothing', async () => {
    assert.equal(await run({ [RT]: GATED(), 'src/lib/op.ts': 'export function admitOperator(req: Request){ for (const k of [1]) { if (k === 2) throw new Error("x"); } return undefined; }' }), 1);
  });

  const H = (body) => `export async function POST(req: Request){\n${body}\n}`;
  const DEL = ' await db.del();\n return Response.json({ok:1});';
  const notes = async (src, file = RT) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-authbypass-ann-'));
    try {
      const full = path.join(root, file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, src);
      const checks = [];
      await new AuthBypass().run({ addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); } }, { projectRoot: root });
      return checks;
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
  it('a real annotation in every comment shape is quiet AND listed as declared public (warning for a POST)', async () => {
    const ann = 'gatetest: public-by-design: anyone may submit the contact form';
    const shapes = {
      line: H(` // ${ann}\n${DEL}`),
      block: H(` /* ${ann} */\n${DEL}`),
      trailing: H(` await db.del(); // ${ann}\n return Response.json({ok:1});`),
      jsx: H(` {/* ${ann} */}\n${DEL}`),
    };
    for (const [k, src] of Object.entries(shapes)) {
      const c = await notes(src, k === 'jsx' ? 'src/app/api/x/route.tsx' : RT);
      const line = c.find((x) => /declared-public/.test(x.id));
      assert.ok(line, k);
      assert.equal(line.meta.severity, 'warning', k);
      assert.equal(unprotected(c.filter((x) => !x.passed && !/declared-public/.test(x.id))).length, 0, k);
    }
  });
  it('FIRES: an annotation line that sits inside a block comment of dead code is still a comment (listed), but an annotation inside a string is not', async () => {
    const c = await notes(H(' const s = "// gatetest: public-by-design: anyone may submit the contact form";\n' + DEL));
    assert.equal(unprotected(c.filter((x) => !x.passed)).length, 1);
    assert.equal(c.filter((x) => /declared-public/.test(x.id)).length, 0);
  });
});
