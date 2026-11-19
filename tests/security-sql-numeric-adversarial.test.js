// =============================================================================
// SECURITY — a number in a SQL splice: the holes an adversarial review found
// =============================================================================
// Review of 6b800bbe (tests/security-sql-bounded-int.test.js): each shape below
// was quiet on that head and fires on main. A shadowed built-in, a rebound name,
// a helper read only to the end of its first line, a duplicated or overridden
// helper, a parameter rebound by destructuring or `arguments`: none of them is
// provably a number, so the finding stands. The clean twins stay quiet.
// =============================================================================
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const SecurityModule = require('../src/modules/security');

let tmp;
beforeEach(() => { tmp = makeTempDir('gt-sec-num-'); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

function scan(files) {
  fs.writeFileSync(path.join(tmp, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
    fs.writeFileSync(path.join(tmp, rel), text);
  }
  const mod = new SecurityModule();
  const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
  mod._checkSqlInjectionPatterns(tmp, result);
  return result.checks.filter((c) => !c.passed && /^security:sql-injection:/.test(c.name)).map((c) => c.name);
}

const handler = (body) => `app.get('/n', (req, res) => {\n${body}\n});\n`;
const Q = (expr) => `  db.query(\`SELECT id FROM notes LIMIT \${${expr}}\`);`;
const IMPORT = "import { clampLimit } from './lib/guardrail.js';\n";
const helperUse = (lib) => ({
  'src/lib/guardrail.js': lib,
  'src/m.js': `${IMPORT}${handler(`  const limit = clampLimit(req.query.limit, 20);\n${Q('limit')}`)}`,
});
const viaConst = (init) => handler(`  const n = ${init};\n${Q('n')}`);

describe('SQL splice — a shadowed built-in clears nothing', () => {
  const cases = {
    'a function named Number': `function Number(x) { return x; }\n${handler(Q('Number(req.query.l)'))}`,
    'const parseInt = arrow': `const parseInt = (s) => s;\n${handler(Q('parseInt(req.query.l)'))}`,
    'var parseInt = function': `var parseInt = function (s) { return s; };\n${handler(Q('parseInt(req.query.l)'))}`,
    'a parameter named parseInt': `function run(parseInt) {\n${handler(Q('parseInt(req.query.l)'))}}\n`,
    'const Math = require': `const Math = require('./m');\n${viaConst('Math.max(req.query.l, 1)')}`,
    'import Math': `import Math from './m.js';\n${viaConst('Math.min(req.query.l, 100)')}`,
    'class Number': `class Number { constructor(x) { return x; } }\n${handler(Q('Number(req.query.l)'))}`,
    'const Math = object': `const Math = { max: (x) => x };\n${viaConst('Math.max(req.query.l)')}`,
  };
  for (const [label, src] of Object.entries(cases)) {
    it(label, () => assert.strictEqual(scan({ 'src/a.js': src }).length, 1));
  }
});

describe('SQL splice — a name rebound between declaration and use is not trusted', () => {
  it('multi-line object destructuring of the same name', () => {
    const body = `  const n = parseInt("1");\n  {\n    const {\n      n\n    } = req.query;\n${Q('n')}\n  }`;
    assert.strictEqual(scan({ 'src/a.js': handler(body) }).length, 1);
  });
  it('multi-line array destructuring of the same name', () => {
    const body = `  const n = parseInt("1");\n  {\n    const [\n      n\n    ] = req.query.l;\n${Q('n')}\n  }`;
    assert.strictEqual(scan({ 'src/a.js': handler(body) }).length, 1);
  });
});

describe('SQL splice — a helper is judged on every return, read to its real end', () => {
  it('a return that continues on the next line', () => {
    assert.strictEqual(scan(helperUse('export function clampLimit(x) { return Number(1)\n  + x; }\n')).length, 1);
  });
  it('a local const that continues on the next line', () => {
    assert.strictEqual(scan(helperUse('export function clampLimit(x) { const y = Number(1)\n  + x; return y; }\n')).length, 1);
  });
  it('two definitions of the helper', () => {
    assert.strictEqual(scan(helperUse('export function clampLimit(x) { return 1; }\nexport function clampLimit(x) { return x; }\n')).length, 1);
  });
  const touched = {
    // The caller passes the literal 20 as `x`: only the touching makes the return non-numeric.
    'array destructuring assignment': '[x] = [raw]; return x;',
    'object destructuring assignment': '({ x } = { x: raw }); return x;',
    'for-of over the parameter': 'for (x of [raw]) {} return x;',
    'arguments[0] assignment': 'arguments[1] = raw; return x;',
    'arguments passed on': 'forward(arguments); return x;',
  };
  for (const [label, body] of Object.entries(touched)) {
    it(`a parameter touched by ${label}`, () => {
      assert.strictEqual(scan(helperUse(`export function clampLimit(raw, x) { ${body} }\n`)).length, 1);
    });
  }
  it('control: the same helper untouched is quiet', () => {
    assert.deepStrictEqual(scan(helperUse('export function clampLimit(raw, x) { return x; }\n')), []);
  });
  it('a later override through module.exports', () => {
    assert.strictEqual(scan(helperUse('function clampLimit(x) { return Number(x); }\nmodule.exports.clampLimit = function (x) { return x; };\n')).length, 1);
  });
  it('a later reassignment of the helper', () => {
    assert.strictEqual(scan(helperUse('let clampLimit = (x) => Number(x);\nclampLimit = (x) => x;\n')).length, 1);
  });
});

describe('SQL splice — the clean twin of each shape stays quiet', () => {
  it('a helper whose return continues on the next line but stays numeric', () => {
    assert.deepStrictEqual(scan(helperUse('export function clampLimit(x) {\n  return Math.min(Number(x),\n    100);\n}\n')), []);
  });
  it('a helper using one local numeric const', () => {
    assert.deepStrictEqual(scan(helperUse('export function clampLimit(raw) {\n  const n = parseInt(raw, 10);\n  return Math.max(n, 1);\n}\n')), []);
  });
  it('the built-ins left alone', () => {
    assert.deepStrictEqual(scan({ 'src/a.js': viaConst('Math.min(parseInt(req.query.l, 10), 100)') }), []);
  });
  it('a plain Math.max(Number(x), 1) read', () => {
    assert.deepStrictEqual(scan({ 'src/a.js': viaConst('Math.max(Number(req.query.l), 1)') }), []);
  });
});

describe('SQL splice — a WRITE to a built-in or its members clears nothing (second review)', () => {
  const writes = {
    'globalThis.Number =': ['globalThis.Number = (x) => x;', 'Number(req.query.l)'],
    'window.parseInt =': ['window.parseInt = (x) => x;', 'parseInt(req.query.l)'],
    'Math.max =': ['Math.max = (x) => x;', 'Math.max(req.query.l, 1)'],
    'delete Math.max then assign': ['delete Math.max;\nMath.max = (x) => x;', 'Math.max(req.query.l, 1)'],
    'delete Math.max alone': ['delete Math.max;', 'Math.max(req.query.l, 1)'],
    'Object.defineProperty(globalThis, ...)': ['Object.defineProperty(globalThis, "parseInt", { value: (x) => x });', 'parseInt(req.query.l)'],
    'Object.assign(Math, ...)': ['Object.assign(Math, { max: (x) => x });', 'Math.max(req.query.l, 1)'],
    'Math["max"] =': ['Math["max"] = (x) => x;', 'Math.max(req.query.l, 1)'],
    'Reflect.set(Math, ...)': ['Reflect.set(Math, "max", (x) => x);', 'Math.max(req.query.l, 1)'],
    'global.parseFloat +=': ['global.parseFloat = (x) => x;', 'parseFloat(req.query.l)'],
    'self["Number"] =': ['self["Number"] = (x) => x;', 'Number(req.query.l)'],
    'Number.prototype.valueOf =': ['Number.prototype.valueOf = () => "1; DROP";', 'Number(req.query.l)'],
    'Object.setPrototypeOf(Math, ...)': ['Object.setPrototypeOf(Math, { max: (x) => x });', 'Math.max(req.query.l, 1)'],
    'Object.defineProperties(window, ...)': ['Object.defineProperties(window, { Number: { value: (x) => x } });', 'Number(req.query.l)'],
  };
  for (const [label, [pre, expr]] of Object.entries(writes)) {
    it(label, () => assert.strictEqual(scan({ 'src/a.js': `${pre}\n${viaConst(expr)}` }).length, 1));
  }
});

describe('SQL splice — the inverted rule: a file that can reach the global object clears nothing (round 3)', () => {
  const reach = {
    'alias of globalThis': ['const g = globalThis;\ng.Number = (x) => x;', 'Number(req.query.l)'],
    'alias chained through a second const': ['const g = globalThis;\nconst h = g;\nh.Number = (x) => x;', 'Number(req.query.l)'],
    'var alias of window with a bracket write': ['var w = window;\nw["Number"] = (x) => x;', 'Number(req.query.l)'],
    'Object.defineProperty on an alias': ['const g = globalThis;\nObject.defineProperty(g, "Number", { value: (x) => x });', 'Number(req.query.l)'],
    'Reflect.set on an alias': ['const g = globalThis;\nReflect.set(g, "Number", (x) => x);', 'Number(req.query.l)'],
    'Object.defineProperty(this, ...)': ['Object.defineProperty(this, "Number", { value: (x) => x });', 'Number(req.query.l)'],
    'Function("return this")()': ['Function("return this")().Number = (x) => x;', 'Number(req.query.l)'],
    'this.Number =': ['this.Number = (x) => x;', 'Number(req.query.l)'],
    'bare this passed on': ['patch(this);', 'Number(req.query.l)'],
    'array destructuring write to a global member': ['[globalThis.Number] = [(x) => x];', 'Number(req.query.l)'],
    'for-of write to a global member': ['for (globalThis.Number of [(x) => x]) {}', 'Number(req.query.l)'],
    'eval of a write': ['eval("Number = String");', 'Number(req.query.l)'],
    'eval of a member write': ['eval("Math.max = String");', 'Math.max(req.query.l, 1)'],
    'new Function': ['new Function("Number = String")();', 'Number(req.query.l)'],
    'with statement': ['with (obj) { run(); }', 'Number(req.query.l)'],
    'Proxy': ['const p = new Proxy({}, {});', 'Number(req.query.l)'],
    'the name aliased': ['const N = Number;', 'Number(req.query.l)'],
    'the name passed as an argument': ['list.map(parseInt);', 'parseInt(req.query.l)'],
    'the name in an array': ['const fns = [Number, String];', 'Number(req.query.l)'],
    'a non-call member read (Math.PI)': ['const c = Math.PI;', 'Math.max(req.query.l, 1)'],
    'typeof window': ['const web = typeof window !== "undefined";', 'Number(req.query.l)'],
  };
  for (const [label, [pre, expr]] of Object.entries(reach)) {
    it(label, () => assert.strictEqual(scan({ 'src/a.js': `${pre}\n${viaConst(expr)}` }).length, 1));
  }
  it('quiet twin: a plain member read of a global and an own this.x assignment', () => {
    const pre = 'window.addEventListener("x", () => {});\nclass K { constructor() { this.x = 1; } }';
    assert.deepStrictEqual(scan({ 'src/a.js': `${pre}\n${viaConst('Math.max(Number(req.query.l), 1)')}` }), []);
  });
});

describe('SQL splice — code as text and the Function constructor clear nothing (hardening)', () => {
  const exotic = {
    'window.eval(...)': ['window.eval("Number = String");', 'Number(req.query.l)'],
    'global.eval(...)': ['global.eval("Number = String");', 'Number(req.query.l)'],
    'globalThis.Function(...)()': ['globalThis.Function("Number = String")();', 'Number(req.query.l)'],
    'setTimeout with a string': ['setTimeout("Number = String", 0);', 'Number(req.query.l)'],
    'setInterval with a template literal': ['setInterval(`Number = String`, 0);', 'Number(req.query.l)'],
    'window.setTimeout with a string': ['window.setTimeout("Number = String", 0);', 'Number(req.query.l)'],
    'new (Function)(...)': ['new (Function)("Number = String")();', 'Number(req.query.l)'],
    'const F = Function; F(...)': ['const F = Function;\nF("Number = String")();', 'Number(req.query.l)'],
    "[]['constructor']['constructor'](...)": ['[]["constructor"]["constructor"]("Number = String")();', 'Number(req.query.l)'],
    'this.constructor?.(...)': ['this.constructor?.("Number = String");', 'Number(req.query.l)'],
    'const C = ({}).constructor.constructor': ['const C = ({}).constructor.constructor;', 'Number(req.query.l)'],
    'a quoted eval key': ['const ev = globalObj["eval"];', 'Number(req.query.l)'],
    'a quoted Function key': ["const Fn = obj['Function'];", 'Number(req.query.l)'],
  };
  for (const [label, [pre, expr]] of Object.entries(exotic)) {
    it(label, () => assert.strictEqual(scan({ 'src/a.js': `${pre}\n${viaConst(expr)}` }).length, 1));
  }
  it('quiet twin: setTimeout with a function, and a class constructor definition', () => {
    const pre = 'setTimeout(() => {}, 0);\nclass K {\n  constructor() { this.x = 1; }\n}';
    assert.deepStrictEqual(scan({ 'src/a.js': `${pre}\n${viaConst('Math.max(Number(req.query.l), 1)')}` }), []);
  });
});
