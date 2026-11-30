'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { analyzeSsrfAst } = require('../src/core/ast-ssrf');

function loadTs() {
  try { return require('typescript'); } catch {
    try { return require(path.join(__dirname, '..', 'website', 'node_modules', 'typescript')); } catch { return null; }
  }
}

const wrap = (body) => `export async function h(req, res) {\n${body}\n}`;
const lines = (code, file, options) => analyzeSsrfAst(code, file, options).findings.map((f) => f.line);

function longChain(n, tainted) {
  const names = Array.from({ length: n }, (_, i) => `v${i}`);
  const decl = `let ${names.map((x) => `${x} = null`).join(', ')};`;
  const moves = names.slice(0, -1).map((x, i) => `${x} = ${names[i + 1]};`).join(' ');
  const last = `${names[n - 1]} = ${tainted ? 'req.query.u' : '"https://api.example.com"'};`;
  return `${decl}\nwhile (go()) {\n await fetch(v0);\n ${moves} ${last}\n}`;
}

/** A reverse chain over 6 objects x 6 properties: 36 keys but only 12 distinct names. */
function propertyChain(tainted) {
  const objs = ['o', 'p', 'q', 'r', 's', 't'];
  const paths = ['a', 'b', 'c', 'd', 'e', 'f'].flatMap((k) => objs.map((o) => `${o}.${k}`));
  const moves = paths.slice(0, -1).map((x, i) => `${x} = ${paths[i + 1]};`).join(' ');
  return `const ${objs.map((o) => `${o} = {}`).join(', ')};\nwhile (go()) {\n await fetch(o.a);\n ${moves} ${paths[paths.length - 1]} = ${tainted ? 'req.query.u' : '"https://api.example.com"'};\n}`;
}

/** The past-the-cap tainted chain with a different sink statement at the top of the body. */
const pastCap = (sink, tail = '') => longChain(300, true).replace('await fetch(v0);', sink).replace(/\n\}$/, ` ${tail}\n}`);

const FIRE = {
  'for-of': 'for (const u of urls) await fetch(req.query.u);',
  'for-of over tainted list': 'const urls = req.body.urls;\nfor (const u of urls) { await fetch(u); }',
  for: 'for (let i = 0; i < 3; i++) { await fetch(req.query.u); }',
  'for-in': 'for (const k in req.query) { await fetch(k); }',
  while: 'while (go()) { await fetch(req.query.u); }',
  'do-while': 'do { await fetch(req.query.u); } while (go());',
  switch: 'switch (req.query.mode) {\n case "a": await fetch(req.query.u); break;\n default: break;\n}',
  'switch default': 'switch (mode) {\n case "a": break;\n default: await fetch(req.query.u);\n}',
  labeled: 'outer: for (const x of xs) { await fetch(req.query.u); continue outer; }',
  'iteration-2 use': 'let u = null;\nfor (let i = 0; i < 2; i++) {\n await fetch(u);\n u = req.query.u;\n}',
  'three-step chain': 'let a = null, b = null, c = null;\nwhile (go()) {\n await fetch(a);\n a = b; b = c; c = req.query.u;\n}',
  'four-step reverse chain': 'let a = null, b = null, c = null, d = null;\nwhile (go()) {\n await fetch(a);\n a = b; b = c; c = d; d = req.query.u;\n}',
  'six-step reverse chain': 'let a = null, b = null, c = null, d = null, e = null, f = null, g = null;\nwhile (go()) {\n await fetch(a);\n a = b; b = c; c = d; d = e; e = f; f = g; g = req.query.u;\n}',
  'long reverse chain (30)': longChain(30, true),
  'chain at the cap (256)': longChain(256, true),
  'chain past the cap (257)': longChain(257, true),
  'chain past the cap (300)': longChain(300, true),
  'property-path chain (36 keys, 12 names)': propertyChain(true),
  'past the cap: sink after the loop': `${pastCap('')}\nawait fetch(v0);`,
  'switch fallthrough': 'let u = null;\nswitch (m) {\n case 1: u = req.query.u;\n case 2: await fetch(u); break;\n}',
};

const QUIET = {
  'constant url in loop': 'for (const x of xs) { await fetch("https://api.example.com/v1"); }',
  'constant url in switch': 'switch (m) { case 1: await fetch("https://api.example.com/v1"); break; }',
  'allow-list guard + continue': 'for (const u of req.body.urls) {\n if (!isAllowedUrl(u)) continue;\n await fetch(u);\n}',
  'allow-list guard + break': 'for (const u of req.body.urls) {\n if (!isAllowedUrl(u)) break;\n await fetch(u);\n}',
  'allow-list guard + return': 'for (const u of req.body.urls) {\n if (!ALLOW.includes(new URL(u).hostname)) { return res.end(); }\n await fetch(u);\n}',
  'chain ending in a constant': 'let a = null, b = null, c = null, d = null;\nwhile (go()) {\n await fetch(a);\n a = b; b = c; c = d; d = "https://api.example.com";\n}',
  'long chain ending in a constant (30)': longChain(30, false),
  'constant state machine (300)': longChain(300, false),
  'property-path chain ending in a constant': propertyChain(false),
  'past the cap: constant sink': pastCap('await fetch("https://api.example.com/v1");'),
  'past the cap: validated before the sink': pastCap('if (!isAllowedUrl(v0)) continue;\n await fetch(v0);'),
  'past the cap: reassigned to a constant before the sink': pastCap('v0 = "https://api.example.com"; await fetch(v0);'),
  'property chain beside a constant url var': `let url = null;\n${propertyChain(true).replace('fetch(o.a)', 'fetch(url)').replace(/\n\}$/, ' url = "https://api.example.com";\n}')}`,
  'tainted var shadowed by constant element': 'for (const u of ["https://a.example.com"]) { await fetch(u); }',
};

describe('AST SSRF prover — loops and switch bodies are analysed (acorn)', () => {
  for (const [name, body] of Object.entries(FIRE)) {
    it(`FIRE: ${name}`, () => {
      const res = analyzeSsrfAst(wrap(body), 'src/h.js');
      assert.equal(res.status, 'analyzed');
      assert.equal(res.findings.length, 1, JSON.stringify(res.findings));
    });
  }
  for (const [name, body] of Object.entries(QUIET)) {
    it(`QUIET: ${name}`, () => {
      assert.deepEqual(lines(wrap(body), 'src/h.js'), []);
    });
  }
  it('break and continue outside a guard do not crash and keep the finding', () => {
    const body = 'for (const x of xs) { if (x) continue; await fetch(req.query.u); break; }';
    assert.equal(lines(wrap(body), 'src/h.js').length, 1);
  });
});

describe('AST SSRF prover — loops and switch bodies are analysed (TypeScript)', () => {
  const ts = loadTs();
  const skip = ts ? false : 'typescript not resolvable (TS cases NOT RUN)';
  it('typescript is resolvable (CI installs it; locally a miss reports NOT CHECKED)', (t) => {
    if (!ts) t.diagnostic('NOT CHECKED: typescript is not resolvable, the .ts cases below are skipped');
    if (process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true') assert.ok(ts, 'typescript must be installed in CI');
  });
  for (const [name, body] of Object.entries(FIRE)) {
    it(`FIRE: ${name}`, { skip }, () => {
      const res = analyzeSsrfAst(wrap(body), 'src/h.ts', { ts });
      assert.equal(res.status, 'analyzed');
      assert.equal(res.findings.length, 1, JSON.stringify(res.findings));
    });
  }
  for (const [name, body] of Object.entries(QUIET)) {
    it(`QUIET: ${name}`, { skip }, () => {
      assert.deepEqual(lines(wrap(body), 'src/h.ts', { ts }), []);
    });
  }
});

describe('AST SSRF prover — loop fixpoint stays fast on pathological input', () => {
  it('60 nested loops with a sink finish quickly and fire once', () => {
    let body = 'await fetch(req.query.u);';
    for (let i = 0; i < 60; i += 1) body = `while (go${i}()) { ${body} }`;
    const t0 = Date.now();
    const res = analyzeSsrfAst(wrap(body), 'src/h.js');
    assert.equal(res.findings.length, 1);
    assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0}ms`);
  });
  it('a 3000-case switch finishes quickly and fires once', () => {
    const cases = Array.from({ length: 3000 }, (_, i) => `case ${i}: x = ${i}; break;`).join('\n');
    const body = `let x = 0;\nswitch (m) {\n${cases}\n default: await fetch(req.query.u);\n}`;
    const t0 = Date.now();
    const res = analyzeSsrfAst(wrap(body), 'src/h.js');
    assert.equal(res.findings.length, 1);
    assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0}ms`);
  });
});
