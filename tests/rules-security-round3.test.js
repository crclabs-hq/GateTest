'use strict';
// Third review: a helper is judged by what it RETURNS, an imported list or helper
// is resolved ONE hop (or it does not count), and the second AWS documented key.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const SecurityModule = require('../src/modules/security');
const SecretsModule = require('../src/modules/secrets');

function project(files) {
  const root = makeTempDir('gt-round3-');
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  return root;
}
function fired(method, files) {
  const root = project(files);
  try {
    const checks = [];
    new SecurityModule()[method](root, { addCheck(n, p, m) { checks.push({ n, p, ...m }); } });
    return checks.filter((c) => !c.p);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
const SINK = "  fs.readFile('/data/' + req.query.name, cb);";
const handler = (head, guard) => `${head}\napp.get('/f', (req, res) => {\n${guard}\n${SINK}\n});\n`;
const KEY_SINK = '  target[req.body.key] = req.body.value;';
const keyHandler = (head, guard) => `${head}\napp.post('/s', (req, res) => {\n  const target = {};\n${guard}\n${KEY_SINK}\n});\n`;

describe('imported lists: ONE hop through a relative require, else the finding fires', () => {
  const guard = '  if (!ALLOWED.has(req.query.name)) return;';
  const head = "const { ALLOWED } = require('./cfg');";
  it('QUIET: the imported binding is a literal Set with visible, clean members', () => {
    assert.strictEqual(fired('_checkPathTraversal', {
      'h.js': handler(head, guard), 'cfg.js': "exports.ALLOWED = null;\nconst ALLOWED = new Set(['a.txt', 'b.txt']);\nmodule.exports = { ALLOWED };\n",
    }).length, 0);
  });
  it('FIRES: unresolvable (package import), a runtime-filled Set, a poisoned list, a second hop', () => {
    assert.strictEqual(fired('_checkPathTraversal', { 'h.js': handler("const { ALLOWED } = require('lodash');", guard) }).length, 1);
    assert.strictEqual(fired('_checkPathTraversal', { 'h.js': handler(head, guard) }).length, 1, 'file missing');
    assert.strictEqual(fired('_checkPathTraversal', { 'h.js': handler(head, guard), 'cfg.js': 'const ALLOWED = new Set();\nmodule.exports = { ALLOWED };\n' }).length, 1);
    assert.strictEqual(fired('_checkPathTraversal', { 'h.js': handler(head, guard), 'cfg.js': "const ALLOWED = new Set(['a', '../secret']);\nmodule.exports = { ALLOWED };\n" }).length, 1);
    assert.strictEqual(fired('_checkPathTraversal', { 'h.js': handler(head, guard), 'cfg.js': "const { ALLOWED } = require('./base');\nmodule.exports = { ALLOWED };\n", 'base.js': "const ALLOWED = new Set(['a']);\nmodule.exports = { ALLOWED };\n" }).length, 1, 'only ONE hop');
  });
  it('pollution: the same rule for a key allow-list, and a poison word in the members', () => {
    const g = '  if (!KEYS.has(req.body.key)) return;';
    const h = "const { KEYS } = require('./keys');";
    assert.strictEqual(fired('_checkPrototypePollution', { 'h.js': keyHandler(h, g), 'keys.js': "const KEYS = new Set(['a', 'b']);\nmodule.exports = { KEYS };\n" }).length, 0);
    assert.strictEqual(fired('_checkPrototypePollution', { 'h.js': keyHandler(h, g), 'keys.js': "const KEYS = new Set(['a', 'constructor']);\nmodule.exports = { KEYS };\n" }).length, 1);
    assert.strictEqual(fired('_checkPrototypePollution', { 'h.js': keyHandler(h, g) }).length, 1);
  });
});

describe('imported helpers: judged by their definition in the relative file, by what they return', () => {
  const head = "const { isSafe } = require('./validate');\nconst root = '/data';";
  const guard = '  if (!isSafe(req.query.name)) return res.sendStatus(400);';
  it('QUIET: the imported helper really checks its parameter', () => {
    assert.strictEqual(fired('_checkPathTraversal', {
      'h.js': handler(head, guard),
      'validate.js': "function isSafe(p) { return p.startsWith('/data/') && !p.includes('..'); }\nmodule.exports = { isSafe };\n",
    }).length, 0);
  });
  it('FIRES: an identity helper, an unresolvable one, and a throwing check on another parameter', () => {
    const v = (body) => ({ 'h.js': handler(head, guard), 'validate.js': `${body}\nmodule.exports = { isSafe };\n` });
    assert.strictEqual(fired('_checkPathTraversal', v('function isSafe(p) { return true; }')).length, 1);
    assert.strictEqual(fired('_checkPathTraversal', v('function isSafe(p, q) { return q.startsWith("/data/"); }')).length, 1);
    assert.strictEqual(fired('_checkPathTraversal', { 'h.js': handler(head, guard) }).length, 1);
  });
});

describe('a helper is a guard from its RETURN, not from words in its body', () => {
  const far = (def, guard) => handler(`${def}\n${'// filler\n'.repeat(20)}`, guard);
  it('QUIET: accepting predicate, rejecting predicate with the right caller polarity, throwing assert', () => {
    assert.strictEqual(fired('_checkPathTraversal', { 'h.js': far('function ok(p) { return !p.includes(".."); }', '  if (!ok(req.query.name)) return;') }).length, 0);
    assert.strictEqual(fired('_checkPathTraversal', { 'h.js': far('function bad(p) { return p.includes(".."); }', '  if (bad(req.query.name)) return;') }).length, 0);
    assert.strictEqual(fired('_checkPathTraversal', { 'h.js': far('function assertSafePath(p) { if (p.includes("..")) throw new Error("x"); }', '  assertSafePath(req.query.name);') }).length, 0);
  });
  it('FIRES: the polarity composed the wrong way round', () => {
    assert.strictEqual(fired('_checkPathTraversal', { 'h.js': far('function ok(p) { return !p.includes(".."); }', '  if (ok(req.query.name)) return;') }).length, 1);
    assert.strictEqual(fired('_checkPathTraversal', { 'h.js': far('function bad(p) { return p.includes(".."); }', '  if (!bad(req.query.name)) return;') }).length, 1);
  });
  it('FIRES: the assert helper whose check is a weak prefix, or that does not throw, or is not called as a statement', () => {
    assert.strictEqual(fired('_checkPathTraversal', { 'h.js': far('function a(p) { if (!p.startsWith("./")) throw new Error("x"); }', '  a(req.query.name);') }).length, 1);
    assert.strictEqual(fired('_checkPathTraversal', { 'h.js': far('function a(p) { if (p.includes("..")) log("x"); }', '  a(req.query.name);') }).length, 1);
    assert.strictEqual(fired('_checkPathTraversal', { 'h.js': far('function a(p) { if (p.includes("..")) throw new Error("x"); }', '  const r = a(req.query.name);') }).length, 1);
  });
});

describe('probes: trailing .., backslashes and absolute paths', () => {
  // `root` is a proven constant (declared once as a literal): a prefix counts only when proven.
  const rx = (re, sink) => `const root = '/data';\nconst path = require('path');\napp.get('/f', (req, res) => {\n  if (!${re}.test(req.query.name)) { return; }\n${sink}\n});\n`;
  it('FIRES: a regex that admits a trailing `a/..` or a backslash step', () => {
    assert.strictEqual(fired('_checkPathTraversal', { 'a.js': rx('/^[\\w-]+\\/\\.\\.$/', SINK) }).length, 1);
    assert.strictEqual(fired('_checkPathTraversal', { 'a.js': rx('/^[\\w.\\\\-]+$/', SINK) }).length, 1);
  });
  it('an absolute-path regex guards a sink with a literal prefix or path.join, not a whole-value sink', () => {
    const abs = '/^[\\w\\/-]+$/';
    assert.strictEqual(fired('_checkPathTraversal', { 'a.js': rx(abs, SINK) }).length, 0);
    assert.strictEqual(fired('_checkPathTraversal', { 'a.js': rx(abs, '  fs.readFile(path.join(root, req.query.name), cb);') }).length, 0);
    assert.strictEqual(fired('_checkPathTraversal', { 'a.js': rx(abs, '  fs.readFile(req.query.name, cb);') }).length, 1);
    assert.strictEqual(fired('_checkPathTraversal', { 'a.js': rx(abs, '  fs.readFile(path.resolve(root, req.query.name), cb);') }).length, 1);
    assert.strictEqual(fired('_checkPathTraversal', { 'a.js': rx(abs, '  res.sendFile(req.query.name);') }).length, 1);
    assert.strictEqual(fired('_checkPathTraversal', { 'a.js': rx('/^[\\w-]+$/', '  fs.readFile(req.query.name, cb);') }).length, 0);
  });
});

describe('the second AWS documented example (AWS CLI guide, configuration and credential files)', () => {
  async function secrets(body) {
    const root = project({ 'src/aws.js': body, '.gitignore': 'node_modules/\n.env\n*.pem\n*.key\n' });
    try {
      const checks = [];
      await new SecretsModule().run({ addCheck(id, passed, meta) { checks.push({ id, passed, ...(meta || {}) }); }, addInfo() {} }, { projectRoot: root });
      return checks.filter((c) => !c.passed && /^secrets:(?!gitignore|tracked)/.test(c.id));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
  it('is info, "documented example value"; a near-miss still blocks', async () => {
    const id = 'AKIAI44QH8DH' + 'BEXAMPLE';
    const pair = 'je7MtGbClwBF/2Zp9Utk/h3yCo8nvb' + 'EXAMPLEKEY';
    const ok = await secrets(`const id = '${id}';\nconst secret = '${pair}';\n`);
    assert.ok(ok.length >= 1 && ok.every((c) => c.severity === 'info'), JSON.stringify(ok));
    const near = await secrets(`const id = '${id.slice(0, -1)}F';\n`);
    assert.ok(near.some((c) => c.severity !== 'info'));
  });
});
