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
  'switch fallthrough': 'let u = null;\nswitch (m) {\n case 1: u = req.query.u;\n case 2: await fetch(u); break;\n}',
};

const QUIET = {
  'constant url in loop': 'for (const x of xs) { await fetch("https://api.example.com/v1"); }',
  'constant url in switch': 'switch (m) { case 1: await fetch("https://api.example.com/v1"); break; }',
  'allow-list guard + continue': 'for (const u of req.body.urls) {\n if (!isAllowedUrl(u)) continue;\n await fetch(u);\n}',
  'allow-list guard + break': 'for (const u of req.body.urls) {\n if (!isAllowedUrl(u)) break;\n await fetch(u);\n}',
  'allow-list guard + return': 'for (const u of req.body.urls) {\n if (!ALLOW.includes(new URL(u).hostname)) { return res.end(); }\n await fetch(u);\n}',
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
  const skip = ts ? false : 'typescript not resolvable';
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
