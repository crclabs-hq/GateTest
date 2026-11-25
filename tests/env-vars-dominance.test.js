// envVars: a guard counts only when it DOMINATES the read; a `runtimeEnv` entry is
// deferred only to a schema that names the key, inside the object's own braces;
// platform variables are exact names; every lookup is one pass per file.
// Every QUIET case sits beside the FIRES twin that differs in exactly the
// property the rule is about (the control pair, Doctrine 3).
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { assertGrowsLinearly } = require('./helpers/growth-guard');
const EnvVarsModule = require('../src/modules/env-vars');

async function findings(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-env-dom-'));
  try {
    fs.writeFileSync(path.join(root, '.env.example'), 'DATABASE_URL=\n');
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    }
    const checks = [];
    await new EnvVarsModule().run({ addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } }, { projectRoot: root });
    return checks.filter((c) => !c.p && c.n.startsWith('env-vars:missing-from-example'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const errorKeys = async (files) => (await findings(files)).filter((c) => c.severity === 'error').map((c) => c.key).sort();
const js = (code) => errorKeys({ 'src/app.js': code });
const py = (code) => errorKeys({ 'app/settings.py': code });
const lines = (...l) => `${l.join('\n')}\n`;

describe('envVars guards must dominate the read', () => {
  it('QUIET: the read is inside the block the test controls', async () => {
    assert.deepStrictEqual(await js(lines('function f() {', '  if (process.env.DOM_A) {', '    connect(process.env.DOM_A);', '  }', '}')), []);
  });
  it('FIRES: the same test, the read after its block', async () => {
    assert.deepStrictEqual(await js(lines('function f() {', '  if (process.env.DOM_B) {', '    log();', '  }', '  connect(process.env.DOM_B);', '}')), ['DOM_B']);
  });
  it('FIRES: the read sits in the block of a NEGATIVE test', async () => {
    assert.deepStrictEqual(await js(lines('function f() {', '  if (!process.env.DOM_C) {', '    connect(process.env.DOM_C);', '  }', '}')), ['DOM_C']);
  });
  it('QUIET: the else of a negative test', async () => {
    assert.deepStrictEqual(await js(lines('function f() {', '  if (!process.env.DOM_D) {', '    log();', '  } else {', '    connect(process.env.DOM_D);', '  }', '}')), []);
  });
  it('QUIET: the test block exits (return / throw / process.exit / continue) and the read follows in the same function', async () => {
    const src = lines(
      'function a() {', '  if (!process.env.DOM_E1) return;', '  connect(process.env.DOM_E1);', '}',
      'function b() {', '  if (!process.env.DOM_E2) { throw new Error("no"); }', '  connect(process.env.DOM_E2);', '}',
      'function c() {', '  if (!process.env.DOM_E3) { log(); process.exit(1); }', '  connect(process.env.DOM_E3);', '}',
      'function d(items) {', '  for (const i of items) {', '    if (process.env.DOM_E4 === undefined) continue;', '    connect(process.env.DOM_E4);', '  }', '}',
    );
    assert.deepStrictEqual(await js(src), []);
  });
  it('FIRES: a warning does not stop the code (console.warn, then the read)', async () => {
    assert.deepStrictEqual(await js(lines('if (!process.env.DOM_F) console.warn("missing");', 'connect(process.env.DOM_F);')), ['DOM_F']);
    assert.deepStrictEqual(await js(lines('if (!process.env.DOM_F2) {', '  console.warn("missing");', '}', 'connect(process.env.DOM_F2);')), ['DOM_F2']);
  });
  it('FIRES: the test is in a DIFFERENT function, however close', async () => {
    const src = lines('function a() {', '  if (!process.env.DOM_G) return;', '}', 'function b() {', '  connect(process.env.DOM_G);', '}');
    assert.deepStrictEqual(await js(src), ['DOM_G']);
  });
  it('FIRES: the exit guard sits in a conditional block that does not enclose the read', async () => {
    const src = lines('function f(c) {', '  if (c) {', '    if (!process.env.DOM_H) return;', '  }', '  connect(process.env.DOM_H);', '}');
    assert.deepStrictEqual(await js(src), ['DOM_H']);
  });
  it('FIRES: the read comes BEFORE the exit guard', async () => {
    const src = lines('function f() {', '  connect(process.env.DOM_I);', '  if (!process.env.DOM_I) return;', '}');
    assert.deepStrictEqual(await js(src), ['DOM_I']);
  });
  it('FIRES: an exit guard on a DIFFERENT key, and one that tests with && (both keys needed missing)', async () => {
    assert.deepStrictEqual(await js(lines('function f() {', '  if (!process.env.DOM_J1) return;', '  connect(process.env.DOM_J2);', '}')), ['DOM_J2']);
    assert.deepStrictEqual(await js(lines('function f() {', '  if (!process.env.DOM_J3 && !other) return;', '  connect(process.env.DOM_J3);', '}')), ['DOM_J3']);
  });
  it('FIRES: an exit guard that is an else-if arm does not dominate the code after the chain', async () => {
    const src = lines('function f(c) {', '  if (c) { go(); } else if (!process.env.DOM_K) return;', '  connect(process.env.DOM_K);', '}');
    assert.deepStrictEqual(await js(src), ['DOM_K']);
  });
  it('FIRES: a test in a comment or string is no test', async () => {
    assert.deepStrictEqual(await js(lines('// if (!process.env.DOM_L) return;', 'connect(process.env.DOM_L);')), ['DOM_L']);
    assert.deepStrictEqual(await js(lines('const m = "if (!process.env.DOM_L2) return;";', 'connect(process.env.DOM_L2);')), ['DOM_L2']);
  });
  it('FIRES: no proximity rule — a positive test five lines above that guards nothing', async () => {
    const src = lines('if (process.env.DOM_M) { a(); }', 'x();', 'y();', 'connect(process.env.DOM_M);');
    assert.deepStrictEqual(await js(src), ['DOM_M']);
  });
  it('QUIET / FIRES: the same statement — `X && use(X)`, `X ? use(X) : d`, `if (X) use(X);` — against a read after the `;`', async () => {
    assert.deepStrictEqual(await js(lines('const a = process.env.DOM_N1 && use(process.env.DOM_N1);', 'const b = process.env.DOM_N2 ? use(process.env.DOM_N2) : d;', 'if (process.env.DOM_N3) use(process.env.DOM_N3);')), []);
    assert.deepStrictEqual(await js(lines('if (process.env.DOM_N4) log();', 'use(process.env.DOM_N4);')), ['DOM_N4']);
    assert.deepStrictEqual(await js(lines('const c = process.env.DOM_N5 ? 1 : use(process.env.DOM_N5);')), ['DOM_N5']);
  });
  it('QUIET / FIRES: a ternary test covers an object argument in its true branch (papermark analytics), not its else branch or a sibling argument', async () => {
    assert.deepStrictEqual(await js(lines('const a = process.env.DOM_R1 && process.env.DOM_R2', '  ? make({', '      host: process.env.DOM_R1,', '      key: process.env.DOM_R2,', '    })', '  : empty;')), []);
    assert.deepStrictEqual(await js(lines('const a = process.env.DOM_R3 ? 1 : make({ k: process.env.DOM_R3 });')), ['DOM_R3']);
    assert.deepStrictEqual(await js(lines('call(process.env.DOM_R4 && 1, process.env.DOM_R4);')), ['DOM_R4']);
  });
  it('QUIET / FIRES: a multi-line condition names the key; a call inside the condition is not a test', async () => {
    assert.deepStrictEqual(await js(lines('if (', '  a &&', '  process.env.DOM_O1', ') {', '  go();', '}')), []);
    assert.deepStrictEqual(await js(lines('if (check(', '  process.env.DOM_O2', ')) {', '  go();', '}')), ['DOM_O2']);
  });
  it('FIRES: a next-line `&& other` is not a fallback; a next-line `|| d` is', async () => {
    assert.deepStrictEqual(await js(lines('const v = process.env.DOM_P1', '  && other;', 'send(v);')), ['DOM_P1']);
    assert.deepStrictEqual(await js(lines('const v = process.env.DOM_P2', '  || "d";')), []);
  });
  it('FIRES: a read in a deeply nested file never walks the whole nest (conservative, not slow)', async () => {
    const nest = `${'if (a) {\n'.repeat(200)}connect(process.env.DOM_Q);\n${'}\n'.repeat(200)}`;
    assert.deepStrictEqual(await js(nest), ['DOM_Q']);
  });
});

describe('envVars: a key read guarded first and bare later is judged read by read', () => {
  it('FIRES at the bare read, whichever comes first', async () => {
    const a = await findings({ 'src/a.js': lines('const x = process.env.ONE_A || "d";', 'connect(process.env.ONE_A);') });
    assert.strictEqual(a.length, 1);
    assert.strictEqual(a[0].severity, 'error');
    assert.strictEqual(a[0].line, 2, 'reported at the unguarded read');
    const b = await findings({ 'src/a.js': lines('connect(process.env.ONE_B);', 'const x = process.env.ONE_B || "d";') });
    assert.strictEqual(b[0].severity, 'error');
    assert.strictEqual(b[0].line, 1);
  });
  it('QUIET twin: every read has its fallback (a warning, never an error)', async () => {
    const f = await findings({ 'src/a.js': lines('const x = process.env.ONE_C || "d";', 'const y = process.env.ONE_C ?? "e";') });
    assert.deepStrictEqual(f.map((c) => c.severity), ['warning']);
  });
  it('FIRES across files: a guarded read in one, a bare read in another', async () => {
    assert.deepStrictEqual(await errorKeys({ 'src/a.js': 'const x = process.env.ONE_D || "d";\n', 'src/b.js': 'connect(process.env.ONE_D);\n' }), ['ONE_D']);
  });
});

const schemaFile = (body) => ({ 'src/env.ts': `import { createEnv } from "@t3-oss/env-nextjs";\nimport { z } from "zod";\n${body}` });
const bad = async (files) => (await findings(files)).filter((c) => c.severity === 'error').map((c) => `${c.key}@${c.file}:${c.line}`).sort();

describe('envVars runtimeEnv is deferred only to a schema that names the key', () => {
  const ml = (server, runtime, extra = '') => schemaFile(`export const env = createEnv({\n  server: {\n${server}\n  },\n  runtimeEnv: {\n${runtime}\n  },${extra}\n});\n`);
  it('QUIET: a schema-named optional key; FIRES once at the schema line for its required twin', async () => {
    assert.deepStrictEqual(await bad(ml('    RTE_A: z.string().optional(),', '    RTE_A: process.env.RTE_A,')), []);
    assert.deepStrictEqual(await bad(ml('    RTE_B: z.string().min(1),', '    RTE_B: process.env.RTE_B,')), ['RTE_B@src/env.ts:5']);
  });
  it('one-line schemas are read too: required fires at the schema, optional and defaulted are quiet', async () => {
    const src = schemaFile('export const env = createEnv({ server: { RTE_C: z.string(), RTE_D: z.string().optional(), RTE_E: z.string().default("x") }, runtimeEnv: { RTE_C: process.env.RTE_C, RTE_D: process.env.RTE_D, RTE_E: process.env.RTE_E } });\n');
    assert.deepStrictEqual(await bad(src), ['RTE_C@src/env.ts:3']);
  });
  it('FIRES: no schema in the file names the key (runtimeEnv alone is not a schema)', async () => {
    assert.deepStrictEqual(await bad(schemaFile('export const env = createEnv({\n  runtimeEnv: {\n    RTE_F: process.env.RTE_F,\n  },\n});\n')), ['RTE_F@src/env.ts:5']);
  });
  it('FIRES: the schema names a different key than the one read', async () => {
    assert.deepStrictEqual(await bad(ml('    RTE_G: z.string().optional(),', '    RTE_G: process.env.RTE_G_OTHER,')), ['RTE_G_OTHER@src/env.ts:8']);
  });
  it('FIRES: a property merely named runtimeEnv, outside a createEnv call, defers nothing', async () => {
    const src = 'const settings = {\n  runtimeEnv: {\n    RTE_H: process.env.RTE_H,\n  },\n};\nconst server = { RTE_H: z.string().optional() };\n';
    assert.deepStrictEqual(await bad({ 'src/c.ts': src }), ['RTE_H@src/c.ts:3']);
  });
  it('server and client disagree: the stricter (required) wins, in either order', async () => {
    const a = schemaFile('export const env = createEnv({\n  server: { RTE_I: z.string().optional() },\n  client: { RTE_I: z.string().min(1) },\n  runtimeEnv: { RTE_I: process.env.RTE_I },\n});\n');
    const b = schemaFile('export const env = createEnv({\n  client: { RTE_J: z.string().min(1) },\n  server: { RTE_J: z.string().optional() },\n  runtimeEnv: { RTE_J: process.env.RTE_J },\n});\n');
    assert.deepStrictEqual(await bad(a), ['RTE_I@src/env.ts:5']);
    assert.deepStrictEqual(await bad(b), ['RTE_J@src/env.ts:4']);
  });
  it('the deferral ends at the runtimeEnv object closing brace: a read after it on the same line is judged', async () => {
    const src = schemaFile('createEnv({ server: { RTE_K: z.string().optional() }, runtimeEnv: { RTE_K: process.env.RTE_K } }); connect(process.env.RTE_L);\n');
    assert.deepStrictEqual(await bad(src), ['RTE_L@src/env.ts:3']);
  });
  it('FIRES: a read after the runtimeEnv object, inside the same createEnv options', async () => {
    const src = schemaFile('const e = createEnv({ server: { RTE_M: z.string().optional() }, runtimeEnv: { RTE_M: process.env.RTE_M }, extra: process.env.RTE_N });\n');
    assert.deepStrictEqual(await bad(src), ['RTE_N@src/env.ts:3']);
  });
  it('QUIET twin of the two above: the same reads INSIDE the object stay deferred to their optional schema entries', async () => {
    const src = schemaFile('createEnv({ server: { RTE_O: z.string().optional(), RTE_P: z.string().optional() }, runtimeEnv: { RTE_O: process.env.RTE_O, RTE_P: process.env.RTE_P } });\n');
    assert.deepStrictEqual(await bad(src), []);
  });
  it('a bracketed key and a quoted schema key are read (process.env["X"], "X": z.string())', async () => {
    const src = schemaFile('createEnv({ server: { "RTE_Q": z.string() }, runtimeEnv: { "RTE_Q": process.env["RTE_Q"] } });\n');
    assert.deepStrictEqual(await bad(src), ['RTE_Q@src/env.ts:3']);
  });
  it('a runtimeEnv entry read bare elsewhere stays one finding for a required key', async () => {
    const files = ml('    RTE_R: z.string().min(1),', '    RTE_R: process.env.RTE_R,');
    files['src/use.ts'] = 'sign(process.env.RTE_R);\n';
    assert.deepStrictEqual(await errorKeys(files), ['RTE_R']);
  });
});

describe('envVars platform variables are exact names the platform documents', () => {
  const PLATFORM = ['VERCEL', 'VERCEL_ENV', 'VERCEL_URL', 'VERCEL_BRANCH_URL', 'VERCEL_PROJECT_PRODUCTION_URL', 'VERCEL_REGION', 'VERCEL_GIT_COMMIT_SHA', 'NEXT_PUBLIC_VERCEL_URL', 'NEXT_PUBLIC_VERCEL_ENV', 'NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA',
    'RENDER', 'RENDER_EXTERNAL_URL', 'RENDER_EXTERNAL_HOSTNAME', 'RENDER_GIT_COMMIT', 'RENDER_GIT_BRANCH', 'RENDER_SERVICE_ID', 'RENDER_SERVICE_NAME', 'RENDER_INSTANCE_ID', 'IS_PULL_REQUEST',
    'FLY_APP_NAME', 'FLY_REGION', 'FLY_ALLOC_ID', 'FLY_MACHINE_ID', 'FLY_PUBLIC_IP', 'FLY_IMAGE_REF', 'FLY_PRIVATE_IP',
    'RAILWAY_ENVIRONMENT', 'RAILWAY_ENVIRONMENT_NAME', 'RAILWAY_PUBLIC_DOMAIN', 'RAILWAY_PRIVATE_DOMAIN', 'RAILWAY_STATIC_URL', 'RAILWAY_PROJECT_ID', 'RAILWAY_SERVICE_ID', 'RAILWAY_SERVICE_NAME', 'RAILWAY_GIT_COMMIT_SHA', 'RAILWAY_GIT_BRANCH',
    'CF_PAGES', 'CF_PAGES_URL', 'CF_PAGES_BRANCH', 'CF_PAGES_COMMIT_SHA'];
  it('QUIET: every name the platforms document as set by the platform', async () => {
    const src = `${PLATFORM.map((k, n) => `use${n}(process.env.${k});`).join('\n')}\n`;
    assert.deepStrictEqual(await js(src), []);
  });
  it('FIRES: the keys a customer sets under the same prefix', async () => {
    const own = ['RENDER_API_KEY', 'FLY_API_TOKEN', 'RAILWAY_TOKEN', 'CF_PAGES_API_TOKEN', 'NEXT_PUBLIC_VERCEL_ANALYTICS_ID', 'CF_PAGESX', 'VERCEL_AUTOMATION_BYPASS_SECRET', 'RENDER_DEPLOY_HOOK_URL'];
    const src = `${own.map((k, n) => `use${n}(process.env.${k});`).join('\n')}\n`;
    assert.deepStrictEqual(await js(src), [...own].sort());
  });
});

describe('envVars Python block reads keep their guard, and the guard must name the key', () => {
  it('QUIET: inside `if "X" in os.environ:`; FIRES: after the block, in the else, under `not in`', async () => {
    assert.deepStrictEqual(await py('import os\nif "PYG_A" in os.environ:\n    a = os.environ["PYG_A"]\n'), []);
    assert.deepStrictEqual(await py('import os\nif "PYG_B" in os.environ:\n    a = 1\nb = os.environ["PYG_B"]\n'), ['PYG_B']);
    assert.deepStrictEqual(await py('import os\nif "PYG_C" in os.environ:\n    a = 1\nelse:\n    b = os.environ["PYG_C"]\n'), ['PYG_C']);
    assert.deepStrictEqual(await py('import os\nif "PYG_D" not in os.environ:\n    a = os.environ["PYG_D"]\n'), ['PYG_D']);
  });
  it('`.get("X") or d` is a fallback; `or None` is not', async () => {
    assert.deepStrictEqual(await py('import os\na = os.environ.get("PYG_E") or "d"\n'), []);
    assert.deepStrictEqual(await py('import os\na = os.environ.get("PYG_F") or None\nuse(a.strip())\n'), ['PYG_F']);
  });
  it('a default on ANOTHER read of the same line does not guard this one', async () => {
    assert.deepStrictEqual(await py('import os\na = os.getenv("PYG_G", "x"); b = os.environ["PYG_H"]\n'), ['PYG_H']);
  });
});

describe('envVars is one pass per file (no quadratic lookup)', () => {
  // Growth at 8x the input, not a millisecond ceiling (tests/helpers/growth-guard.js): the scratch repo is built outside the clock.
  const roots = [];
  after(() => { for (const r of roots) removeTempDir(r); });
  const growth = (label, make, sizes) => assertGrowsLinearly(assert, label, (n) => {
    const root = makeTempDir('gt-env-dom-');
    roots.push(root);
    fs.writeFileSync(path.join(root, '.env.example'), 'DATABASE_URL=\n');
    for (const [rel, text] of Object.entries(make(n))) {
      fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    }
    return () => new EnvVarsModule().run({ addCheck() {} }, { projectRoot: root });
  }, { sizes });
  it('20,000 `const tN = process.env.KN; use(tN);` pairs (0.9 MB) grow linearly', async () => {
    await growth('const/use pairs', (n) => ({ 'src/a.js': Array.from({ length: n }, (_, i) => `const t${i} = process.env.K${i};\nuse(t${i});\n`).join('') }), [2500, 20000]);
  });
  it('40,000 reads on ONE line (0.9 MB) grow linearly', async () => {
    await growth('reads on one line', (n) => ({ 'src/a.js': `${'a(process.env.XXX_KEY);'.repeat(n)}\n` }), [5000, 40000]);
  });
  it('30,000 reads on separate lines grow linearly', async () => {
    await growth('reads on separate lines', (n) => ({ 'src/a.js': 'connect(process.env.XXX_KEY);\n'.repeat(n) }), [3750, 30000]);
  });
  it('module-level bindings tested at the end, and unmatched `if (` openers, grow linearly', async () => {
    await growth('module-level bindings', (n) => ({ 'src/a.js': `const tok = process.env.XXX_TOKEN;\n${'x();\n'.repeat(n)}` }), [22500, 180000]);
    await growth('unmatched if openers', (n) => ({ 'src/b.js': `${'if (a(b(c(d('.repeat(n)}\nconnect(process.env.XXX_KEY);\n` }), [2500, 20000]);
  });
  it('an unbalanced runtimeEnv brace run and indented Python reads grow linearly', async () => {
    await growth('runtimeEnv brace run', (n) => ({ 'src/a.js': `foo({ runtimeEnv: {${' a: {'.repeat(n)}\n` }), [12500, 100000]);
    await growth('indented python reads', (n) => ({ 'app/a.py': `import os\n${'    a = os.environ["XXX_KEY"]\n'.repeat(n)}` }), [3750, 30000]);
  });
});
