'use strict';
// Seventh review: a root-directory prefix confines nothing; constant resolution is
// linear (one per-file index); a cycle ends at a visited set; the binding gaps close.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { maskSource } = require('../src/core/source-strip');
const { provenConstant } = require('../src/core/sink-prefix');
const { indexStats } = require('../src/core/decl-index');
const SecurityModule = require('../src/modules/security');

function count(files) {
  const root = makeTempDir('gt-round7-');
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
const ctxOf = (src) => ({ lines: src.split('\n'), masked: maskSource(src).split('\n'), resolve: null });

describe('blocker 1: a prefix that names the filesystem root confines nothing', () => {
  it('FIRES: "/", path.join("/", v), a const "/", "//", a backslash, a drive root, resolve("/")', () => {
    const fires = [
      ["  fs.readFile('/' + req.query.name, cb);", ''],
      ["  fs.readFile('//' + req.query.name, cb);", ''],
      ["  fs.readFile('\\\\' + req.query.name, cb);", ''],
      ["  fs.readFile('C:\\\\' + req.query.name, cb);", ''],
      ["  fs.readFile('C:/' + req.query.name, cb);", ''],
      ["  fs.readFile('c:' + req.query.name, cb);", ''],
      ["  fs.readFile(path.join('/', req.query.name), cb);", ''],
      ["  fs.readFile(path.join('/', '', req.query.name), cb);", ''],
      ['  fs.readFile(path.join(ROOT, req.query.name), cb);', "const ROOT = '/';"],
      ['  fs.readFile(ROOT + req.query.name, cb);', "const ROOT = '/';"],
      ['  fs.readFile(`${ROOT}${req.query.name}`, cb);', "const ROOT = '/';"],
      ['  fs.readFile(path.join(ROOT, req.query.name), cb);', "const ROOT = path.join('/');"],
      ['  fs.readFile(path.join(ROOT, req.query.name), cb);', "const ROOT = path.resolve('/');"],
      ['  fs.readFile(path.join(A, B, req.query.name), cb);', "const A = '/';\nconst B = '/';"],
    ];
    for (const [sink, head] of fires) assert.strictEqual(guarded(sink, head), 1, `${sink} / ${head}`);
  });
  it('FIRES: an IMPORTED const that is the filesystem root', () => {
    const sink = '  fs.readFile(path.join(ROOT, req.query.name), cb);';
    const imp = "const { ROOT } = require('./cfg');";
    assert.strictEqual(count({ 'a.js': wrap(imp, ABSG + sink), 'cfg.js': "const ROOT = '/';\nmodule.exports = { ROOT };\n" }), 1);
    assert.strictEqual(count({ 'a.js': wrap(imp, ABSG + sink), 'cfg.js': "const ROOT = '/srv/data';\nmodule.exports = { ROOT };\n" }), 0, 'control: a real directory');
  });
  it('QUIET: a real directory, "./", ".", __dirname-rooted paths, root plus a segment', () => {
    const quiet = [
      ["  fs.readFile('/srv/' + req.query.name, cb);", ''],
      ["  fs.readFile('./' + req.query.name, cb);", ''],
      ["  fs.readFile(path.join('.', req.query.name), cb);", ''],
      ["  fs.readFile(path.join('/', 'srv', req.query.name), cb);", ''],
      ["  fs.readFile(path.join('/srv', req.query.name), cb);", ''],
      ["  fs.readFile(path.join(ROOT, 'data', req.query.name), cb);", "const ROOT = '/';"],
      ["  fs.readFile(path.join(__dirname, req.query.name), cb);", ''],
    ];
    for (const [sink, head] of quiet) assert.strictEqual(guarded(sink, head), 0, `${sink} / ${head}`);
  });
  it('a sendFile root that is the filesystem root never counts, whatever holds it', () => {
    const send = (head) => count({ 'a.js': wrap(head, '  res.sendFile(req.query.name, { root: ROOT });') });
    assert.strictEqual(send("const ROOT = '/';"), 1);
    assert.strictEqual(send("const ROOT = path.join('/');"), 1);
    assert.strictEqual(send("const ROOT = '/srv/public';"), 0);
  });
});

describe('constant resolution: cycles end at a visited set, depth is capped, unknown shapes do not count', () => {
  it('a const cycle terminates and fires', () => {
    assert.doesNotThrow(() => guarded('  fs.readFile(path.join(A, req.query.name), cb);', 'const A = B;\nconst B = A;'));
    assert.strictEqual(guarded('  fs.readFile(path.join(A, req.query.name), cb);', 'const A = B;\nconst B = A;'), 1);
    assert.strictEqual(guarded('  fs.readFile(path.join(A, req.query.name), cb);', 'const A = path.join(A, "x");'), 1, 'self reference');
  });
  it('a chain of consts is followed to a bounded depth: 3 links count, 12 do not', () => {
    const chain = (n) => `const C0 = '/srv';\n${Array.from({ length: n }, (_, i) => `const C${i + 1} = path.join(C${i}, 'x');`).join('\n')}`;
    assert.strictEqual(guarded('  fs.readFile(path.join(C3, req.query.name), cb);', chain(3)), 0);
    assert.strictEqual(guarded('  fs.readFile(path.join(C12, req.query.name), cb);', chain(12)), 1);
  });
  it('an expression the parser does not understand before the value is NOT a prefix', () => {
    assert.strictEqual(guarded('  fs.readFile(flag ? ROOT : req.query.name, cb);', "const ROOT = '/srv';"), 1);
    assert.strictEqual(guarded('  fs.readFile(ROOT x + req.query.name, cb);', "const ROOT = '/srv';"), 1);
    assert.strictEqual(guarded('  fs.readFile(ROOT + req.query.name, cb);', "const ROOT = '/srv';"), 0, 'control');
  });
  it('join / resolve count only when path is Node\'s module in this file', () => {
    const sink = '  fs.readFile(path.join(ROOT, req.query.name), cb);';
    const head = "const ROOT = '/srv';";
    assert.strictEqual(count({ 'a.js': `const fs = require('fs');\nconst path = { join: (...a) => a[a.length - 1] };\n${head}\napp.get('/f', (req, res) => {\n${ABSG}${sink}\n});\n` }), 1);
    assert.strictEqual(count({ 'a.js': `const fs = require('fs');\nconst path = require('./my-path');\n${head}\napp.get('/f', (req, res) => {\n${ABSG}${sink}\n});\n` }), 1);
    assert.strictEqual(guarded(sink, head), 0, 'control: Node\'s path');
  });
  it('process.cwd() / os.tmpdir() are known constants only while process / os are the real thing (unit)', () => {
    const real = ctxOf("const os = require('os');\n");
    assert.strictEqual(provenConstant('process.cwd()', real).ok, true);
    assert.strictEqual(provenConstant('os.tmpdir()', real).ok, true);
    assert.strictEqual(provenConstant('__dirname', real).ok, true);
    assert.strictEqual(provenConstant('process.cwd()', ctxOf("const process = { cwd: () => req.query.dir };\n")).ok, false);
    assert.strictEqual(provenConstant('os.tmpdir()', ctxOf("const os = { tmpdir: () => req.query.dir };\n")).ok, false);
    assert.strictEqual(provenConstant('os.tmpdir()', ctxOf("const os = require('os');\nconst os2 = 1;\nfunction f(os) { return os; }\n")).ok, false, 'shadowed');
    assert.strictEqual(provenConstant('os.tmpdir()', ctxOf('')).ok, false, 'os never declared');
    assert.strictEqual(provenConstant('__dirname', ctxOf('const __dirname = req.query.d;\n')).ok, false);
    assert.strictEqual(provenConstant('FREE', real).ok, false);
  });
});

describe('the declaration index: built once per file, linear in its lines', () => {
  it('2,000 const+sink pairs: ONE index build, one visit per line, no per-sink scan', () => {
    const G = 'if (!/^[\\w\\/-]+$/.test(req.query.name)) return;';
    const body = Array.from({ length: 2000 }, (_, i) => `const R${i} = '/srv/${i}';\n${G}\nfs.readFile(path.join(R${i}, req.query.name), cb);`).join('\n');
    const src = `const fs = require('fs');\nconst path = require('path');\n${body}\n`;
    const builds = indexStats.builds;
    const visits = indexStats.lineVisits;
    assert.strictEqual(count({ 'a.js': src }), 0);
    assert.strictEqual(indexStats.builds - builds, 1, 'one build for the file');
    assert.strictEqual(indexStats.lineVisits - visits, src.split(/\r?\n/).length, 'one visit per line');
  });
  it('7,000 pairs: still one build (the work does not scale with sinks x lines)', () => {
    const body = Array.from({ length: 7000 }, (_, i) => `const R${i} = '/srv/${i}';\nfs.readFile(path.join(R${i}, req.query.name), cb);`).join('\n');
    const builds = indexStats.builds;
    count({ 'a.js': `const fs = require('fs');\nconst path = require('path');\n${ABSG.trim()}\n${body}\n` });
    assert.strictEqual(indexStats.builds - builds, 1);
  });
});

describe('small items: the binding gaps and the index counts', () => {
  const via = (head) => `${head}\nfunction clean(p) { return path.basename(p); }\napp.get('/f', (req, res) => {\n  fs.readFile('/data/' + clean(req.query.name), cb);\n});\n`;
  it('FIRES: ||=, &&=, ??=, array-destructuring assignment and a monkey-patch re-bind path / basename', () => {
    const fake = '(s) => s';
    for (const head of [
      `let path = require('path');\npath ||= { basename: ${fake} };`,
      `let path = require('path');\npath &&= { basename: ${fake} };`,
      `let path = require('path');\npath ??= { basename: ${fake} };`,
      `let path = require('path');\n[path] = [{ basename: ${fake} }];`,
      `const path = require('path');\npath.basename = ${fake};`,
    ]) assert.strictEqual(count({ 'a.js': via(head) }), 1, head);
    const bn = (head) => `${head}\nfunction clean(p) { return basename(p); }\napp.get('/f', (req, res) => {\n  fs.readFile('/data/' + clean(req.query.name), cb);\n});\n`;
    for (const head of [
      `let { basename } = require('path');\nbasename ||= ${fake};`,
      `let { basename } = require('path');\nbasename &&= ${fake};`,
      `let { basename } = require('path');\n[basename] = [${fake}];`,
    ]) assert.strictEqual(count({ 'a.js': bn(head) }), 1, head);
  });
  it('QUIET: path / basename bound once and only READ (control)', () => {
    assert.strictEqual(count({ 'a.js': via("const path = require('path');\nconst a = path.sep;\nif (path.sep === '/') { console.log(path.sep); }") }), 0);
  });
});
