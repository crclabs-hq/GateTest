'use strict';
// =============================================================================
// crossFileTaint must never outlive the time the runner gives it (2026-11-19:
// two concurrent hosted scans pushed it past the engine deadline, which took the
// whole scan down to the in-memory fallback). The analysis is synchronous, so the
// runner's timeout race cannot fire while it runs: the module stops itself, at
// config._moduleTimeoutMs * 0.75, and says what it did not analyse (not checked).
//   control pair: (1) a spent budget on a large synthetic graph reports the
//   remainder as not checked and returns promptly; (2) with no budget, and with
//   a generous one, the known taint flow is still found and nothing is flagged.
//   Plus a growth check on the hot spot found by profiling (a whole-file rescan
//   per declared function, in a file with no crypto import).
// =============================================================================
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CrossFileTaint = require('../src/modules/cross-file-taint.js');
const { assertNotSuperlinear } = require('./helpers/bounded-work');
const { bindingScopes } = require('../src/core/binding-scopes.js');

const FLOW = "const express = require('express');\nconst app = express();\napp.get('/x', (req, res) => {\n  const q = req.query.q;\n  eval(q);\n  res.send('ok');\n});\n";
const roots = [];

function project(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-taint-budget-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'src'));
  for (const [name, src] of Object.entries(files)) fs.writeFileSync(path.join(root, 'src', name), src);
  return root;
}
async function run(root, config = {}) {
  const checks = [];
  await new CrossFileTaint().run({ addCheck(rule, passed, meta = {}) { checks.push({ rule, passed, ...meta }); } }, { projectRoot: root, ...config });
  return checks;
}
const notChecked = (checks) => checks.filter((c) => c.notChecked === true);
const sinkRules = (checks) => checks.filter((c) => !c.passed && c.severity === 'error').map((c) => c.rule.split(':').slice(0, 3).join(':'));
const many = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}.js`, FLOW]));

afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

describe('crossFileTaint budget: spent', () => {
  it('a spent budget on a large graph reports the remainder as not checked, promptly', async () => {
    const root = project(many(1500));
    const started = Date.now();
    const checks = await run(root, { _moduleTimeoutMs: 1 }); // deadline 0.75 ms after start
    const took = Date.now() - started;
    const nc = notChecked(checks);
    assert.strictEqual(nc.length, 1, 'one not-checked check');
    assert.ok(nc[0].notAnalysed > 1000, `most files not analysed, got ${nc[0].notAnalysed}`);
    assert.match(nc[0].message, /not analysed/);
    assert.ok(took < 5000, `stopped promptly, took ${took} ms`);
    const full = await run(root);
    assert.ok(sinkRules(checks).length < sinkRules(full).length, 'a cut run never invents or keeps the unanalysed findings');
  });

  it('a budget that runs out part-way keeps what it analysed and flags the rest', async () => {
    const root = project(many(40));
    const realNow = Date.now;
    let t = 1_000_000;
    Date.now = () => { t += 100; return t; }; // every look at the clock costs 100 ms
    let checks;
    try { checks = await run(root, { _moduleTimeoutMs: 4000 }); } finally { Date.now = realNow; }
    const nc = notChecked(checks);
    assert.strictEqual(nc.length, 1);
    assert.ok(nc[0].notAnalysed > 0 && nc[0].notAnalysed < 40, `partial, got ${nc[0].notAnalysed}`);
    assert.ok(sinkRules(checks).length > 0, 'the analysed files still report their flow');
    assert.ok(checks.some((c) => c.rule === 'cross-file-taint:summary'), 'summary is still written');
  });
});

describe('crossFileTaint budget: recall unchanged', () => {
  it('no budget (direct call) finds the flow and flags nothing', async () => {
    const checks = await run(project({ 'a.js': FLOW }));
    assert.deepStrictEqual(sinkRules(checks), ['taint:sink:eval']);
    assert.deepStrictEqual(notChecked(checks), []);
  });
  it('a generous budget finds the flow and flags nothing', async () => {
    const checks = await run(project({ 'a.js': FLOW }), { _moduleTimeoutMs: 120000 });
    assert.deepStrictEqual(sinkRules(checks), ['taint:sink:eval']);
    assert.deepStrictEqual(notChecked(checks), []);
  });
  it('a cross-file flow (route passes input to a db helper) is still traced', async () => {
    const checks = await run(project({
      'user.js': "const { getUserById } = require('./queries');\nfunction getUser(req, res) {\n  const userId = req.body.id;\n  res.json(getUserById(userId));\n}\nmodule.exports = { getUser };\n",
      'queries.js': "const db = require('./db');\nfunction getUserById(userId) {\n  return db.query('SELECT * FROM users WHERE id = ' + userId);\n}\nmodule.exports = { getUserById };\n",
    }), { _moduleTimeoutMs: 120000 });
    const summary = checks.find((c) => c.rule === 'cross-file-taint:summary');
    assert.ok(summary.crossFileHops >= 1, `cross-file hop found: ${summary.message}`);
    assert.deepStrictEqual(notChecked(checks), []);
  });
  it('a digest-only function in a crypto-importing file still blanks the digest', async () => {
    const src = "const crypto = require('crypto');\nfunction fp(v) { return crypto.createHash('sha256').update(v).digest('hex'); }\napp.post('/x', (req, res) => {\n  const name = fp(req.body.name);\n  res.send(require('fs').readFileSync('/tmp/' + name));\n});\n";
    assert.deepStrictEqual(sinkRules(await run(project({ 'a.js': src }))), []);
  });
});

describe('crossFileTaint: growth in functions per file', () => {
  it('a file with many functions and no crypto import is not scanned once per function', async () => {
    const fns = (n) => Array.from({ length: n }, (_, i) => `function fn${i}(a) { const v${i} = a + ${i}; return v${i}; }\nconst ar${i} = (b) => b * ${i};`).join('\n');
    await assertNotSuperlinear(assert, 'crossFileTaint many functions', (n) => {
      const root = project({ 'big.js': fns(n) });
      return () => run(root);
    }, { sizes: [100, 800] });
  });
});

describe('bindingScopes.idAt: innermost callable, indexed lookup', () => {
  // The lookup was a pass over every range per query (quadratic on a file of thousands of functions);
  // it is now a sorted search. Control pair: nested, sibling and top-level offsets all answer as before.
  const src = 'const top = 1;\nfunction outer(a) {\n  const x = 1;\n  function inner(b) { return b; }\n  return x;\n}\nconst gap = 2;\nconst arrow = (c) => c;\n';
  it('nested, sibling and top-level offsets resolve to the innermost callable, or -1', () => {
    const s = bindingScopes(src);
    const at = (needle) => s.idAt(src.indexOf(needle));
    assert.strictEqual(at('const top'), -1, 'top level before any function');
    assert.strictEqual(at('const gap'), -1, 'top level between functions');
    const outerId = at('const x');
    const innerId = at('return b');
    assert.ok(outerId >= 0 && innerId >= 0 && innerId !== outerId, 'inner function is its own scope');
    assert.strictEqual(at('return x'), outerId, 'back in the outer function after the inner one');
  });
});
