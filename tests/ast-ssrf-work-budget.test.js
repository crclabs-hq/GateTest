'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const acorn = require('acorn');
const { makeTempDir } = require('./helpers/tmp-dir');
const { analyzeSsrfAst } = require('../src/core/ast-ssrf');
const { WORK_LIMIT } = require('../src/core/ast-ssrf-loops');
const { astSsrfChecks } = require('../src/core/ast-ssrf-checks');
const SsrfModule = require('../src/modules/ssrf');
const { TestResult } = require('../src/core/runner');

function loadTs() {
  try { return require('typescript'); } catch {
    try { return require(path.join(__dirname, '..', 'website', 'node_modules', 'typescript')); } catch { return null; }
  }
}

const ts = loadTs();
const wrap = (body) => `export async function h(req, res) {\n${body}\n}`;

/** The reviewer's shape: per level ten resets, then a while whose reverse chain ends in the request. */
function nested(depth) {
  let inner = '';
  for (let d = depth - 1; d >= 0; d -= 1) {
    const n = Array.from({ length: 10 }, (_, k) => `v${d}_${k}`);
    const resets = n.map((x) => `${x} = null;`).join(' ');
    const moves = n.slice(0, -1).map((x, k) => `${x} = ${n[k + 1]};`).join(' ');
    inner = `${resets}\nwhile (go()) {\n await fetch(${n[0]});\n ${moves} ${n[9]} = req.query.u;\n ${inner}\n}`;
  }
  return wrap(inner);
}

/** Counts every read of an AST node's `type` and stops at `ceiling`: the same meter for any implementation. */
function metered(code, ceiling) {
  const ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true, allowAwaitOutsideFunction: true });
  const meter = { reads: 0 };
  (function instrument(node) {
    if (!node || typeof node !== 'object') return;
    for (const v of Array.isArray(node) ? node : Object.values(node)) instrument(v);
    if (typeof node.type !== 'string') return;
    const type = node.type;
    Object.defineProperty(node, 'type', {
      enumerable: true,
      get() {
        meter.reads += 1;
        if (meter.reads > ceiling) throw new Error(`more than ${ceiling} node visits`);
        return type;
      },
    });
  })(ast);
  meter.parseIndex = { parse: () => ({ ok: true, dialect: 'estree', ast }) };
  return meter;
}

describe('AST SSRF prover: total work budget', () => {
  // Visits per step are a small constant (a statement's `type` is compared against each kind).
  const CEILING = 10 * WORK_LIMIT;
  for (const depth of [1, 2, 4, 6, 8, 12]) {
    it(`depth ${depth}: node visits stay under the ceiling and the first flow is reported`, () => {
      const code = nested(depth);
      const meter = metered(code, CEILING);
      const res = analyzeSsrfAst(code, 'src/h.js', { parseIndex: meter.parseIndex });
      assert.equal(res.status, 'analyzed');
      assert.ok(res.findings.length >= 1, 'the innermost flow is proven before the budget ends');
      assert.ok(res.work.steps <= WORK_LIMIT + code.length, `${res.work.steps} steps`);
    });
  }
  it('the work is the same number on every run', () => {
    const steps = () => analyzeSsrfAst(nested(6), 'src/h.js').work.steps;
    assert.equal(steps(), steps());
  });
  it('FIRE: past the budget the result names the loops it did not finish', () => {
    const res = analyzeSsrfAst(nested(12), 'src/h.js');
    assert.equal(res.notChecked.reason, 'work_budget');
    assert.ok(res.notChecked.lines.length > 1);
    assert.ok(res.notChecked.lines.every((l) => l > 0));
  });
  it('QUIET: a nest inside the budget has nothing unchecked', () => {
    const res = analyzeSsrfAst(nested(3), 'src/h.js');
    assert.equal(res.notChecked, undefined);
    assert.equal(res.findings.length, 3);
  });
  it('past the budget straight-line findings and one-pass loop findings are kept', () => {
    const code = `${nested(12)}\nexport async function g(req) {\n await fetch(req.query.a);\n for (const x of xs) { await fetch(req.query.b); }\n}`;
    const res = analyzeSsrfAst(code, 'src/h.js', { workLimit: 2000 });
    const last = code.split('\n').length;
    const found = res.findings.map((f) => f.line);
    assert.ok(found.includes(last - 2) && found.includes(last - 1), JSON.stringify(found));
  });
  it('past twice the budget loops are not entered: main-line findings stay, the rest is not checked', () => {
    const code = wrap('let u = req.query.u;\nwhile (go()) { u = "https://api.example.com"; }\nswitch (m) { case 1: u = "x"; break; }\nawait fetch(u);');
    const res = analyzeSsrfAst(code, 'src/h.js', { workLimit: 0 });
    assert.deepEqual(res.findings.map((f) => f.line), [5]);
    assert.deepEqual(res.notChecked.lines, [3, 4]);
  });
  it('a recursive helper that reaches a sink terminates and its caller is reported', () => {
    const code = 'function f(p, n) {\n fetch(p);\n if (n) f(p, n - 1);\n}\nfunction h(req) {\n f(req.query.u, 3);\n}';
    assert.deepEqual(analyzeSsrfAst(code, 'src/h.js').findings.map((f) => f.line), [6]);
  });
  it('a 3000-case switch over 3000 names is bounded', () => {
    const names = Array.from({ length: 3000 }, (_, i) => `let n${i} = req.query.u;`).join('\n');
    const cases = Array.from({ length: 3000 }, (_, i) => `case ${i}: x = ${i}; break;`).join('\n');
    const code = wrap(`${names}\nswitch (m) {\n${cases}\n}\nawait fetch(n0);`);
    const res = analyzeSsrfAst(code, 'src/h.js');
    assert.equal(res.findings.length, 1);
    assert.ok(res.work.steps <= 2 * WORK_LIMIT + code.length, `${res.work.steps} steps`);
    assert.ok(res.notChecked);
  });
});

describe('AST SSRF prover: an unfinished analysis is NOT CHECKED in the report', () => {
  it('the checks carry a partial not-checked entry, and only when something was cut', () => {
    const ctx = () => ({ rel: 'src/h.js', isTestFile: false, flaggedLines: new Set() });
    const cut = astSsrfChecks(analyzeSsrfAst(nested(12), 'src/h.js'), ctx()).find((c) => c.details.notChecked);
    assert.equal(cut.passed, true);
    assert.equal(cut.details.partial, true);
    assert.match(cut.details.message, /NOT CHECKED to completion .* work budget/);
    assert.equal(astSsrfChecks(analyzeSsrfAst(nested(2), 'src/h.js'), ctx()).some((c) => c.details.notChecked), false);
  });
  it('the ssrf module reports it for a real file', async () => {
    const dir = makeTempDir('ssrf-budget-');
    try {
      fs.mkdirSync(path.join(dir, 'src'));
      fs.writeFileSync(path.join(dir, 'src', 'h.js'), nested(8));
      const result = new TestResult('ssrf');
      await new SsrfModule().run(result, { projectRoot: dir });
      const cut = result.checks.find((c) => c.name === 'ssrf:not-checked:src/h.js');
      assert.ok(cut && cut.notChecked === true && cut.partial === true, JSON.stringify(result.checks.map((c) => c.name)));
      assert.ok(result.checks.some((c) => c.name.startsWith('ssrf:tainted-url:src/h.js') && c.passed === false));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

const OK = '"https://api.example.com"';
const FIRE = {
  'braced case without a break falls through': ['let u = null;\nswitch (m) {\n case 1: { u = req.query.u; }\n case 2: await fetch(u); break;\n}', [5]],
  'braced case that breaks on one branch only falls through': ['let u = null;\nswitch (m) {\n case 1: { u = req.query.u; if (a) break; }\n case 2: await fetch(u); break;\n}', [5]],
  'break of a label inside the case stays in the case': ['let u = null;\nswitch (m) {\n case 1: u = req.query.u; l: { break l; }\n case 2: await fetch(u); break;\n}', [5]],
  'the braced case itself': ['switch (m) {\n case 1: { const u = req.query.u; await fetch(u); break; }\n}', [3]],
  'a braced case assigns an outer name': [`let u = ${OK};\nswitch (m) {\n case 1: { u = req.query.u; break; }\n}\nawait fetch(u);`, [6]],
  'for-of binding inside the loop': [`const u = ${OK};\nfor (const u of req.body.urls) {\n await fetch(u);\n}\nawait fetch(u);`, [4]],
  'for-of onto an outer name': [`let u = ${OK};\nfor (u of req.body.urls) { x(); }\nawait fetch(u);`, [4]],
  'for (var ...) outlives the loop': [`for (var u of req.body.urls) { x(); }\nawait fetch(u);`, [3]],
  'for-let carries taint to the next iteration': [`for (let u = ${OK}; go(); u = req.query.u) {\n await fetch(u);\n}`, [3]],
  'outer taint is back after a shadowing loop': [`const u = req.query.u;\nfor (const u of [${OK}]) { await x(u); }\nawait fetch(u);`, [4]],
  'do-while test sees the outer name, not the body one': [`let u = req.query.u;\ndo {\n const u = ${OK};\n} while (await fetch(u));`, [5]],
};
const QUIET = {
  'braced case ends in break': 'let u = null;\nswitch (m) {\n case 1: { u = req.query.u; break; }\n case 2: await fetch(u); break;\n}',
  'braced case ends in return': 'let u = null;\nswitch (m) {\n case 1: { u = req.query.u; return u; }\n case 2: await fetch(u); break;\n}',
  'nested braces end in break': 'let u = null;\nswitch (m) {\n case 1: { { u = req.query.u; break; } }\n case 2: await fetch(u); break;\n}',
  'both branches break': 'let u = null;\nswitch (m) {\n case 1: { u = req.query.u; if (a) { break; } else return; }\n case 2: await fetch(u); break;\n}',
  'for-of binding does not reach an outer constant': `const u = ${OK};\nfor (const u of req.body.urls) { x(u); }\nawait fetch(u);`,
  'destructured for-of binding does not reach an outer constant': `const u = ${OK};\nfor (const { href: u } of req.body.urls) { x(u); }\nawait fetch(u);`,
  'for-in binding does not reach an outer constant': `const u = ${OK};\nfor (const u in req.query) { x(u); }\nawait fetch(u);`,
  'for-let binding does not reach an outer constant': `const u = ${OK};\nfor (let u = req.query.u; go(); ) { x(u); }\nawait fetch(u);`,
  'a const in the loop body does not reach an outer constant': `const u = ${OK};\nwhile (go()) { const u = req.query.u; x(u); }\nawait fetch(u);`,
  'a const in a braced case does not reach an outer constant': `const u = ${OK};\nswitch (m) { case 1: { const u = req.query.u; x(u); break; } }\nawait fetch(u);`,
  'a const in a case does not reach an outer constant': `const u = ${OK};\nswitch (m) { case 1: const u = req.query.u; x(u); break; }\nawait fetch(u);`,
  'a property of a shadowed name': 'const c = { url: req.query.u };\nfor (const c of list) { await fetch(c.url); }',
};

/** Findings main reported before loops were walked (measured on merjax/main 2fa5d1528): none may be lost. */
const KEPT = {
  'reassigned in a loop that may not run': `let u = req.query.u;\nwhile (go()) { u = ${OK}; }\nawait fetch(u);`,
  'shadowed by a for-let': `const u = req.query.u;\nfor (let u = ${OK}; go(); ) { x(u); }\nawait fetch(u);`,
  'reassigned in a for head': `let u = req.query.u;\nfor (u = ${OK}; go(); ) { x(); }\nawait fetch(u);`,
  'validated inside a loop only': 'const u = req.query.u;\nfor (const x of xs) { assertSafeUrl(u); }\nawait fetch(u);',
  'validated in a switch head': 'const u = req.query.u;\nswitch (isAllowedUrl(u)) { default: x(); }\nawait fetch(u);',
  'guard that leaves a label only': 'const u = req.query.u;\nl: { if (!isAllowedUrl(u)) break l; x(); }\nawait fetch(u);',
  'guard that leaves a loop only': 'const u = req.query.u;\nfor (const x of xs) { if (!isAllowedUrl(u)) break; }\nawait fetch(u);',
  'const in a labeled block': `const u = req.query.u;\nl: { const u = ${OK}; x(u); }\nawait fetch(u);`,
};
const KEPT_FILES = {
  // On the acorn path a same-named function has always replaced the earlier one; the TypeScript path never saw this one.
  'a same-named function inside a loop (TypeScript)': [`function f(req) {\n return fetch(req.query.u);\n}\nfor (const x of xs) { const f = () => x; f(); }`, 2],
  'a helper summary beside a loop source': ['function go(u, req) {\n let a = null;\n for (const x of xs) { a = req.query.z; }\n return fetch(a || u);\n}\nfunction h(req) {\n go(req.body.u);\n}', 7],
  'a helper that also returns request data from a loop': ['function pick(u, req) {\n for (const x of xs) { return req.query.x; }\n return u;\n}\nfunction go(u) {\n return fetch(pick(u));\n}\nfunction h(req) {\n go(req.query.u);\n}', 9],
};

for (const [file, options] of [['src/h.js', {}], ['src/h.ts', { ts }]]) {
  const skip = file.endsWith('.ts') && !ts ? 'typescript not resolvable (TS cases NOT RUN)' : false;
  const lines = (code) => analyzeSsrfAst(code, file, options).findings.map((f) => f.line);
  describe(`AST SSRF prover: case blocks and binding scope (${file})`, { skip }, () => {
    for (const [name, [body, want]] of Object.entries(FIRE)) it(`FIRE: ${name}`, () => assert.deepEqual(lines(wrap(body)), want));
    for (const [name, body] of Object.entries(QUIET)) it(`QUIET: ${name}`, () => assert.deepEqual(lines(wrap(body)), []));
    for (const [name, body] of Object.entries(KEPT)) it(`KEPT: ${name}`, () => assert.deepEqual(lines(wrap(body)), [4]));
    for (const [name, [code, line]] of Object.entries(KEPT_FILES)) if (file.endsWith('.ts') || !name.includes('TypeScript')) it(`KEPT: ${name}`, () => assert.ok(lines(code).includes(line), JSON.stringify(lines(code))));
  });
}
