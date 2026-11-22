// envVars: a read is guarded only when a test of THAT variable provably excludes
// `undefined` on every path to it; when unsure it is unguarded (an error). Every
// FIRES case sits beside the QUIET twin that differs in exactly the property the
// rule is about (the control pair, Doctrine 3). Review of PR 10011 (2026-11-23)
// found each FIRES shape quiet.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const EnvVarsModule = require('../src/modules/env-vars');

async function errorKeys(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-env-gr2-'));
  try {
    fs.writeFileSync(path.join(root, '.env.example'), 'DATABASE_URL=\n');
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    }
    const checks = [];
    await new EnvVarsModule().run({ addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } }, { projectRoot: root });
    return checks.filter((c) => !c.p && c.n.startsWith('env-vars:missing-from-example') && c.severity === 'error').map((c) => c.key).sort();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const js = (code) => errorKeys({ 'src/app.js': code });
const py = (code) => errorKeys({ 'app/settings.py': code });
const lines = (...l) => `${l.join('\n')}\n`;
const fn = (...body) => lines('function f() {', ...body.map((l) => `  ${l}`), '}');
const E = (k) => `process.env.${k}`;

describe('1. an exit is a top-level statement of the guard block, synchronous and unconditional', () => {
  it('FIRES: a nested conditional return, a short-circuit, a callback, a ternary, an if/else with a non-exit arm', async () => {
    assert.deepStrictEqual(await js(fn(`if (!${E('EX_A')}) { if (dev) return; }`, `use(${E('EX_A')});`)), ['EX_A']);
    assert.deepStrictEqual(await js(fn(`if (!${E('EX_B')}) { dev && process.exit(1); }`, `use(${E('EX_B')});`)), ['EX_B']);
    assert.deepStrictEqual(await js(fn(`if (!${E('EX_C')}) { setTimeout(() => process.exit(1), 10); }`, `use(${E('EX_C')});`)), ['EX_C']);
    assert.deepStrictEqual(await js(fn(`if (!${E('EX_D')}) { dev ? log() : process.exit(1); }`, `use(${E('EX_D')});`)), ['EX_D']);
    assert.deepStrictEqual(await js(fn(`if (!${E('EX_E')}) { if (strict) throw e; else log(); }`, `use(${E('EX_E')});`)), ['EX_E']);
  });
  it('QUIET twins: the same blocks with the exit at their top level', async () => {
    const src = [
      fn(`if (!${E('EX_A2')}) { log(); return; }`, `use(${E('EX_A2')});`),
      fn(`if (!${E('EX_B2')}) { log(); process.exit(1); }`, `use(${E('EX_B2')});`),
      fn(`if (!${E('EX_C2')}) { throw new Error('x'); }`, `use(${E('EX_C2')});`),
      fn(`if (!${E('EX_D2')}) return;`, `use(${E('EX_D2')});`),
      fn(`if (!${E('EX_E2')}) {`, '  if (strict) { throw e; } else { return; }', '}', `use(${E('EX_E2')});`),
      fn(`if (!${E('EX_F2')}) {`, '  log()', '  return', '}', `use(${E('EX_F2')});`),
    ].join('');
    assert.deepStrictEqual(await js(src), []);
  });
  it('FIRES: an operator at the end of the line makes the next line part of the same statement, not an exit', async () => {
    assert.deepStrictEqual(await js(fn(`if (!${E('EX_G')}) {`, '  dev &&', '    process.exit(1)', '}', `use(${E('EX_G')});`)), ['EX_G']);
  });
});

describe('2. a guard covers its own statement, however the lines are broken without semicolons', () => {
  it('FIRES: the next statement starts on the next line', async () => {
    assert.deepStrictEqual(await js(`if (${E('NS_A')}) init()\nconst c = new Client(${E('NS_A')})\n`), ['NS_A']);
    assert.deepStrictEqual(await js(`${E('NS_B')} && init()\nconnect(${E('NS_B')})\n`), ['NS_B']);
    assert.deepStrictEqual(await js(`const on = ${E('NS_C')} && 1\nconnect(${E('NS_C')})\n`), ['NS_C']);
    assert.deepStrictEqual(await js(`!${E('NS_D')} || log()\nconnect(${E('NS_D')})\n`), ['NS_D']);
    assert.deepStrictEqual(await js(`while (${E('NS_E')}) tick()\nconnect(${E('NS_E')})\n`), ['NS_E']);
  });
  it('QUIET twins: the read is in the guard\'s own statement, however it is wrapped', async () => {
    const src = lines(
      `if (${E('NS_A2')}) init(${E('NS_A2')})`,
      `if (${E('NS_A3')})`, `  init(${E('NS_A3')})`,
      `${E('NS_B2')} && connect(${E('NS_B2')})`,
      `const on = ${E('NS_C2')} &&`, `  use(${E('NS_C2')})`,
      `const d = ${E('NS_D2')}`, `  ? use(${E('NS_D2')})`, '  : null',
      `!${E('NS_E2')} ||`, `  use(${E('NS_E2')})`,
    );
    assert.deepStrictEqual(await js(src), []);
  });
});

describe('3. only a test that excludes undefined counts', () => {
  it('FIRES: tests that undefined passes, as a positive guard', async () => {
    const src = [
      `if (${E('TS_A')} !== 'off') { connect(${E('TS_A')}); }`,
      `if (${E('TS_B')} != 'off') { connect(${E('TS_B')}); }`,
      `if (${E('TS_C')} !== '') { connect(${E('TS_C')}); }`,
      `if (${E('TS_D')} !== null) { connect(${E('TS_D')}); }`,
      `if (typeof ${E('TS_E')} === 'undefined') { connect(${E('TS_E')}); }`,
      `if (${E('TS_F')} || other) { connect(${E('TS_F')}); }`,
      `if (!!${E('TS_G')} === false) { connect(${E('TS_G')}); }`,
    ].join('\n');
    assert.deepStrictEqual(await js(`${src}\n`), ['TS_A', 'TS_B', 'TS_C', 'TS_D', 'TS_E', 'TS_F', 'TS_G']);
  });
  it('FIRES: tests that undefined passes, as an exit guard', async () => {
    assert.deepStrictEqual(await js(fn(`if (${E('TS_H')} === '') return;`, `use(${E('TS_H')});`)), ['TS_H']);
    assert.deepStrictEqual(await js(fn(`if (${E('TS_I')} === null) return;`, `use(${E('TS_I')});`)), ['TS_I']);
    assert.deepStrictEqual(await js(fn(`if (typeof ${E('TS_J')} === 'string') return;`, `use(${E('TS_J')});`)), ['TS_J']);
  });
  it('QUIET twins: truthiness, != null, != undefined, !== undefined, typeof, and their exact negations', async () => {
    const src = [
      `if (${E('TS_A2')}) { connect(${E('TS_A2')}); }`,
      `if (!!${E('TS_B2')}) { connect(${E('TS_B2')}); }`,
      `if (${E('TS_C2')} != null) { connect(${E('TS_C2')}); }`,
      `if (${E('TS_D2')} != undefined) { connect(${E('TS_D2')}); }`,
      `if (${E('TS_E2')} !== undefined) { connect(${E('TS_E2')}); }`,
      `if (typeof ${E('TS_F2')} !== 'undefined') { connect(${E('TS_F2')}); }`,
      `if (typeof ${E('TS_G2')} === 'string') { connect(${E('TS_G2')}); }`,
      `if (a && ${E('TS_H2')}) { connect(${E('TS_H2')}); }`,
      fn(`if (${E('TS_I2')} == null) return;`, `use(${E('TS_I2')});`),
      fn(`if (${E('TS_J2')} === undefined) return;`, `use(${E('TS_J2')});`),
      fn(`if (typeof ${E('TS_K2')} === 'undefined') return;`, `use(${E('TS_K2')});`),
      fn(`if (typeof ${E('TS_L2')} !== 'string') return;`, `use(${E('TS_L2')});`),
      fn(`if (!${E('TS_M2')} || dev) return;`, `use(${E('TS_M2')});`),
    ].join('\n');
    assert.deepStrictEqual(await js(`${src}\n`), []);
  });
  it('precedence: `a && b || use(X)`, `!X && use(X)`, `a === X && use(X)`, `(X && a) || use(X)` and the true branch of `!X || a ? use(X) : b` guard nothing', async () => {
    assert.deepStrictEqual(await js(`${E('PR_A')} && a() || use(${E('PR_A')});\n`), ['PR_A']);
    assert.deepStrictEqual(await js(`!${E('PR_B')} && use(${E('PR_B')});\n`), ['PR_B']);
    assert.deepStrictEqual(await js(`a === ${E('PR_C')} && use(${E('PR_C')});\n`), ['PR_C']);
    assert.deepStrictEqual(await js(`(${E('PR_D')} && a()) || use(${E('PR_D')});\n`), ['PR_D']);
    assert.deepStrictEqual(await js(`!${E('PR_E')} || a ? use(${E('PR_E')}) : b;\n`), ['PR_E']);
  });
  it('QUIET twins of the precedence cases (the else of `!X || a ? b : use(X)` IS guarded: the test was false)', async () => {
    assert.deepStrictEqual(await js(lines(`a || ${E('PR_A2')} && use(${E('PR_A2')});`, `!${E('PR_B2')} || a && use(${E('PR_B2')});`, `${E('PR_C2')} && a && use(${E('PR_C2')});`, `!${E('PR_E2')} || a ? b : use(${E('PR_E2')});`)), []);
  });
});

describe('4. a guard inside one `case` does not cover a sibling case', () => {
  it('FIRES: the guard is in case 1, the read in case 2', async () => {
    assert.deepStrictEqual(await js(fn('switch (k) {', '  case 1:', `    if (!${E('SW_A')}) return;`, '    break;', '  case 2:', `    use(${E('SW_A')});`, '}')), ['SW_A']);
  });
  it('QUIET twins: the read follows its guard in the same case; a guard before the switch covers every case', async () => {
    assert.deepStrictEqual(await js(fn('switch (k) {', '  case 1:', `    if (!${E('SW_A2')}) return;`, `    use(${E('SW_A2')});`, '    break;', '  case 2:', '    other();', '}')), []);
    assert.deepStrictEqual(await js(fn(`if (!${E('SW_B2')}) return;`, 'switch (k) {', `  case 2: use(${E('SW_B2')});`, '}')), []);
  });
});

describe('5. a binding tested at a distance without an exit is unguarded', () => {
  const pad = 'x();\n'.repeat(12);
  it('FIRES: module-level and local, a warning is not an exit', async () => {
    assert.deepStrictEqual(await js(`const tok = ${E('BD_A')};\n${pad}if (!tok) console.warn('x');\nconnect(tok);\n`), ['BD_A']);
    assert.deepStrictEqual(await js(`function f() {\n  const tok = ${E('BD_B')};\n${pad}  if (!tok) console.warn('x');\n  connect(tok);\n}\n`), ['BD_B']);
  });
  it('QUIET twins: every use sits under the test, or the binding is only ever tested', async () => {
    assert.deepStrictEqual(await js(`const tok = ${E('BD_A2')};\n${pad}if (!tok) throw new Error('x');\nconnect(tok);\n`), []);
    assert.deepStrictEqual(await js(`const tok = ${E('BD_B2')};\n${pad}if (tok) { connect(tok); }\n`), []);
    assert.deepStrictEqual(await js(`const tok = ${E('BD_C2')};\n${pad}export const enabled = !!tok;\n`), []);
  });
});

describe('6. Python: only a condition every path through which proves the key', () => {
  it('FIRES: `or` in the condition, the inverted tests, `is None`', async () => {
    assert.deepStrictEqual(await py('import os\nif "PY_A" in os.environ or debug:\n    a = os.environ["PY_A"]\n'), ['PY_A']);
    assert.deepStrictEqual(await py('import os\nif debug or "PY_B" in os.environ:\n    a = os.environ["PY_B"]\n'), ['PY_B']);
    assert.deepStrictEqual(await py('import os\nif not os.environ.get("PY_C"):\n    a = os.environ["PY_C"]\n'), ['PY_C']);
    assert.deepStrictEqual(await py('import os\nif os.environ.get("PY_D") is None:\n    a = os.environ["PY_D"]\n'), ['PY_D']);
    assert.deepStrictEqual(await py('import os\nif "PY_E" not in os.environ:\n    a = os.environ["PY_E"]\n'), ['PY_E']);
    assert.deepStrictEqual(await py('import os\na = os.environ["PY_F"] if debug or "PY_F" in os.environ else d\n'), ['PY_F']);
  });
  it('QUIET twins: `and`, the same key on every `or` arm, `is not None`, a walrus, a one-line body, the ternary', async () => {
    const src = [
      'import os',
      'if "PY_A2" in os.environ and debug:', '    a = os.environ["PY_A2"]',
      'if "PY_B2" in os.environ or os.environ.get("PY_B2"):', '    b = os.environ["PY_B2"]',
      'if os.environ.get("PY_C2") is not None:', '    c = os.environ["PY_C2"]',
      'if (v := os.environ.get("PY_D2")):', '    d = os.environ["PY_D2"]',
      'if "PY_E2" in os.environ: e = os.environ["PY_E2"]',
      'f = os.environ["PY_F2"] if "PY_F2" in os.environ else None',
      '',
    ].join('\n');
    assert.deepStrictEqual(await py(src), []);
  });
});

describe('7. schema deferral: an IMPORTED createEnv, and only within the schema\'s own package', () => {
  const body = (entry) => `export const env = createEnv({\n  server: { SC_KEY: ${entry} },\n  runtimeEnv: { SC_KEY: process.env.SC_KEY },\n});\n`;
  const imported = (entry, from = '@t3-oss/env-nextjs') => `import { createEnv } from "${from}";\nimport { z } from "zod";\n${body(entry)}`;
  it('FIRES: a createEnv defined in the file, or imported from anywhere else, validates nothing', async () => {
    const local = `function createEnv(o) { return o.runtimeEnv; }\n${body('z.string().optional()')}`;
    assert.deepStrictEqual(await errorKeys({ 'src/env.ts': local }), ['SC_KEY']);
    assert.deepStrictEqual(await errorKeys({ 'src/env.ts': imported('z.string().optional()', './my-env') }), ['SC_KEY']);
  });
  it('QUIET twins: createEnv imported from @t3-oss/env-*, under its own name or an alias; a commented import is no import', async () => {
    assert.deepStrictEqual(await errorKeys({ 'src/env.ts': imported('z.string().optional()') }), []);
    assert.deepStrictEqual(await errorKeys({ 'src/env.ts': imported('z.string().optional()', '@t3-oss/env-core') }), []);
    const alias = `import { createEnv as mk } from "@t3-oss/env-nextjs";\n${body('z.string().optional()').replace('createEnv', 'mk')}`;
    assert.deepStrictEqual(await errorKeys({ 'src/env.ts': alias }), []);
    const commented = `// import { createEnv } from "@t3-oss/env-nextjs";\nfunction createEnv(o) { return o; }\n${body('z.string().optional()')}`;
    assert.deepStrictEqual(await errorKeys({ 'src/env.ts': commented }), ['SC_KEY']);
  });
  it('FIRES: an optional entry does not quiet a bare read in ANOTHER package', async () => {
    const files = {
      'package.json': '{"name":"root"}',
      'apps/web/package.json': '{"name":"web"}', 'apps/web/src/env.ts': imported('z.string().optional()'),
      'apps/api/package.json': '{"name":"api"}', 'apps/api/.env.example': 'API_ONLY=1\n', 'apps/api/src/use.ts': 'connect(process.env.SC_KEY);\nuse(process.env.API_ONLY);\n',
    };
    assert.deepStrictEqual(await errorKeys(files), ['SC_KEY']);
  });
  it('QUIET twin: the bare read is in the schema\'s own package', async () => {
    const files = {
      'package.json': '{"name":"root"}',
      'apps/web/package.json': '{"name":"web"}', 'apps/web/src/env.ts': imported('z.string().optional()'),
      'apps/web/.env.example': 'WEB_ONLY=1\n', 'apps/web/src/use.ts': 'connect(process.env.SC_KEY);\nuse(process.env.WEB_ONLY);\n',
    };
    assert.deepStrictEqual(await errorKeys(files), []);
  });
});
