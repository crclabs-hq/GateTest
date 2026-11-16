'use strict';
// Sixth review: a prefix or a sendFile root is credited only when PROVEN constant,
// never because it merely is not visibly request data.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { compileRegex } = require('../src/core/safe-regex-match');
const SecurityModule = require('../src/modules/security');

function count(files) {
  const root = makeTempDir('gt-round6-');
  try {
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    }
    const checks = [];
    new SecurityModule()._checkPathTraversal(root, { addCheck(n, p, m) { checks.push({ n, p, ...m }); } });
    return checks.filter((c) => !c.p).length;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
const ABSG = '  if (!/^[\\w\\/-]+$/.test(req.query.name)) { return res.sendStatus(400); }\n';
const wrap = (head, body) => `const fs = require('fs');\nconst path = require('path');\n${head}\napp.get('/f', (req, res) => {\n${body}\n});\n`;
const guarded = (sink, head = '') => count({ 'a.js': wrap(head, ABSG + sink) });
const unguarded = (sink, head = '') => count({ 'a.js': wrap(head, sink) });

describe('a prefix is credited only when PROVEN constant (absolute-admitting guard)', () => {
  it('FIRES: aliases and destructurings of request data, free identifiers, this.x, empty literals', () => {
    const fires = [
      '  const dir = req.query.dir;\n  fs.readFile(path.join(dir, req.query.name), cb);',
      '  const { dir } = req.query;\n  fs.readFile(path.join(dir, req.query.name), cb);',
      "  const dir = req.params.dir || 'x';\n  fs.readFile(path.join(dir, req.query.name), cb);",
      '  fs.readFile(path.join(dirArg, req.query.name), cb);',
      '  fs.readFile(dir + req.query.name, cb);',
      "  const base = req.query.base;\n  fs.readFile(base + '/' + req.query.name, cb);",
      '  fs.readFile(this.base + req.query.name, cb);',
      "  fs.readFile(path.join('', req.query.name), cb);",
      "  let dir = '/data';\n  fs.readFile(path.join(dir, req.query.name), cb);",
      "  var dir = '/data';\n  fs.readFile(path.join(dir, req.query.name), cb);",
      "  fs.readFile(UNDECLARED + '/' + req.query.name, cb);",
    ];
    for (const sink of fires) assert.strictEqual(guarded(sink), 1, sink);
  });
  it('FIRES: a const that is assigned again, built from an unproven value, or empty', () => {
    assert.strictEqual(guarded('  fs.readFile(path.join(ROOT, req.query.name), cb);', "const ROOT = process.env.ROOT;"), 1);
    assert.strictEqual(guarded('  fs.readFile(path.join(ROOT, req.query.name), cb);', "const ROOT = path.join(base(), 'x');"), 1);
    assert.strictEqual(guarded('  fs.readFile(ROOT + req.query.name, cb);', "const ROOT = '';"), 1);
    assert.strictEqual(guarded('  fs.readFile(ROOT + req.query.name, cb);', "const ROOT = '/data';\nconst ROOT2 = 1;\nfunction f(ROOT) { return ROOT; }"), 1, 'shadowed by a parameter');
  });
  it('QUIET: literals, __dirname, a const declared once, joins and concatenations of proven constants', () => {
    const quiet = [
      ["  fs.readFile(path.join(__dirname, 'public', req.query.name), cb);", ''],
      ['  fs.readFile(path.join(ROOT, req.query.name), cb);', "const ROOT = '/srv/data';"],
      ["  fs.readFile(ROOT + '/' + req.query.name, cb);", "const ROOT = path.join(__dirname, 'public');"],
      ['  fs.readFile(`${ROOT}/${req.query.name}`, cb);', "const ROOT = '/srv/data';"],
      ["  fs.readFile('/data/' + req.query.name, cb);", ''],
      ['  fs.readFile(path.join(process.cwd(), req.query.name), cb);', ''],
      ["  fs.readFile(path.join(os.tmpdir(), 'up', req.query.name), cb);", "const os = require('os');"],
      ['  fs.readFile(path.join(path.dirname(__filename), req.query.name), cb);', ''],
      ['  fs.readFile(path.join(A, B, req.query.name), cb);', "const A = '/srv';\nconst B = path.join(A, 'x');"],
    ];
    for (const [sink, head] of quiet) assert.strictEqual(guarded(sink, head), 0, sink);
  });
  it('one hop through a relative import of a proven const counts; an unresolvable one does not', () => {
    const sink = '  fs.readFile(path.join(UPLOAD_DIR, req.query.name), cb);';
    const imp = "const { UPLOAD_DIR } = require('./cfg');";
    assert.strictEqual(count({ 'a.js': wrap(imp, ABSG + sink), 'cfg.js': "const UPLOAD_DIR = '/srv/uploads';\nmodule.exports = { UPLOAD_DIR };\n" }), 0);
    assert.strictEqual(count({ 'a.js': wrap(imp, ABSG + sink), 'cfg.js': 'const UPLOAD_DIR = process.env.UPLOAD_DIR;\nmodule.exports = { UPLOAD_DIR };\n' }), 1);
    assert.strictEqual(count({ 'a.js': wrap(imp, ABSG + sink) }), 1, 'file missing');
    assert.strictEqual(count({ 'a.js': wrap("const { UPLOAD_DIR } = require('lodash');", ABSG + sink) }), 1, 'package import');
  });
  it('the credit gates ONLY the absolute probes: with no guard the .. probes still fire', () => {
    assert.strictEqual(unguarded('  fs.readFile(path.join(ROOT, req.query.name), cb);', "const ROOT = '/srv/data';"), 1);
    assert.strictEqual(unguarded("  fs.readFile('/data/' + req.query.name, cb);"), 1);
    assert.strictEqual(unguarded("  fs.readFile(path.join(__dirname, 'public', req.query.name), cb);"), 1);
  });
});

describe('a sendFile root is credited only when PROVEN constant and meaningful', () => {
  const send = (opts, head = '', call = 'res.sendFile') => unguarded(`  ${call}(req.query.name, ${opts});`, head);
  it('FIRES: request alias roots, free identifiers, calls, empty and "/" roots, a missing root', () => {
    assert.strictEqual(unguarded('  const root = req.query.dir;\n  res.sendFile(req.query.name, { root });'), 1);
    assert.strictEqual(unguarded('  const { dir: root } = req.query;\n  res.sendFile(req.query.name, { root });'), 1);
    assert.strictEqual(send('{ root: userRoot }'), 1);
    assert.strictEqual(send('{ root: someFn() }'), 1);
    assert.strictEqual(send("{ root: '' }"), 1);
    assert.strictEqual(send("{ root: '/' }"), 1);
    assert.strictEqual(send("{ dotfiles: 'allow' }"), 1);
    assert.strictEqual(send('{ root: req.query.dir }'), 1);
    assert.strictEqual(send('{ root }', "const root = '/';"), 1, 'a const that is the filesystem root');
    assert.strictEqual(send('{ root: ROOT }', "let ROOT = '/srv/public';"), 1, 'a let');
  });
  it('QUIET: a proven-constant root', () => {
    assert.strictEqual(send('{ root: PUBLIC_DIR }', "const PUBLIC_DIR = path.join(__dirname, 'public');"), 0);
    assert.strictEqual(send('{ root: __dirname }'), 0);
    assert.strictEqual(send('{ root }', "const root = '/srv/public';"), 0);
    assert.strictEqual(send("{ root: '/srv/public', maxAge: 1 }"), 0);
    assert.strictEqual(send('{ root: PUBLIC_DIR }', "const PUBLIC_DIR = '/srv/public';", 'res.download'), 0);
  });
});

describe('small items in the same commit', () => {
  it('an ASSIGNMENT to path / basename after the declaration un-binds it', () => {
    const helper = (head) => `${head}\nfunction clean(p) { return path.basename(p); }\napp.get('/f', (req, res) => {\n  fs.readFile('/data/' + clean(req.query.name), cb);\n});\n`;
    assert.strictEqual(count({ 'a.js': helper("let path = require('path');\npath = { basename: (s) => s };") }), 1);
    assert.strictEqual(count({ 'a.js': helper("let path = require('path');") }), 0, 'declared with let, never reassigned');
    const bn = (head) => `${head}\nfunction clean(p) { return basename(p); }\napp.get('/f', (req, res) => {\n  fs.readFile('/data/' + clean(req.query.name), cb);\n});\n`;
    assert.strictEqual(count({ 'a.js': bn("let { basename } = require('path');\nbasename = (s) => s;") }), 1);
  });
  it('stacked quantifiers stay Unsupported with the explicit check gone (parseAtom refuses a bare quantifier)', () => {
    for (const bad of ['^a**$', '^a+*$', '^a{2}{3}$', '^a?*$', '^a*+$', '^a{2}*$']) assert.strictEqual(compileRegex(bad), null, bad);
  });
});
