'use strict';
// Eighth review: a static prefix is path-normalised in ONE place before the root test;
// the declaration index sees for-head re-binds, Object.assign/defineProperty targets and
// ++/--; no cache keyed by scanned text is unbounded.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { maskSource } = require('../src/core/source-strip');
const { provenConstant, valueRegexCacheSize, VALUE_REGEX_CACHE_MAX } = require('../src/core/sink-prefix');
const SecurityModule = require('../src/modules/security');

function count(files) {
  const root = makeTempDir('gt-round8-');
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

describe('1: every static prefix is path-normalised before the root test', () => {
  it('FIRES: concatenated prefixes that normalise to the filesystem root', () => {
    const fires = [
      ["  fs.readFile('/./' + req.query.name, cb);", ''],
      ["  fs.readFile('/.' + req.query.name, cb);", ''],
      ["  fs.readFile('/../' + req.query.name, cb);", ''],
      ["  fs.readFile('/srv/x/../../' + req.query.name, cb);", ''],
      ["  fs.readFile('/a/b/../../' + req.query.name, cb);", ''],
      ["  fs.readFile('/srv/..' + '/' + req.query.name, cb);", ''],
      ["  fs.readFile(ROOT + '/' + req.query.name, cb);", "const ROOT = '/srv/..';"],
      ['  fs.readFile(`${ROOT}/${req.query.name}`, cb);', "const ROOT = '/srv/..';"],
      ['  fs.readFile(path.join(ROOT, req.query.name), cb);', "const ROOT = '/srv/..';"],
      ["  fs.readFile('\\\\.\\\\' + req.query.name, cb);", ''],
      ["  fs.readFile('C:\\\\.\\\\' + req.query.name, cb);", ''],
    ];
    for (const [sink, head] of fires) assert.strictEqual(guarded(sink, head), 1, `${sink} / ${head}`);
  });
  it('FIRES: an imported const that normalises to the root', () => {
    const sink = "  fs.readFile(ROOT + '/' + req.query.name, cb);";
    const imp = "const { ROOT } = require('./cfg');";
    assert.strictEqual(count({ 'a.js': wrap(imp, ABSG + sink), 'cfg.js': "const ROOT = '/srv/..';\nmodule.exports = { ROOT };\n" }), 1);
    assert.strictEqual(count({ 'a.js': wrap(imp, ABSG + sink), 'cfg.js': "const ROOT = '/srv';\nmodule.exports = { ROOT };\n" }), 0, 'control');
  });
  it('QUIET: relative prefixes and a real directory, including one reached through ..', () => {
    const quiet = [
      ["  fs.readFile('./' + req.query.name, cb);", ''],
      ["  fs.readFile('.' + req.query.name, cb);", ''],
      ["  fs.readFile('../' + req.query.name, cb);", ''],
      ["  fs.readFile('/srv/' + req.query.name, cb);", ''],
      ["  fs.readFile('/srv/data/../public/' + req.query.name, cb);", ''],
      ["  fs.readFile(ROOT + '/' + req.query.name, cb);", "const ROOT = '/srv/data/../public';"],
    ];
    for (const [sink, head] of quiet) assert.strictEqual(guarded(sink, head), 0, `${sink} / ${head}`);
  });
  it('the sendFile root is normalised the same way', () => {
    const send = (head) => count({ 'a.js': wrap(head, '  res.sendFile(req.query.name, { root: ROOT });') });
    assert.strictEqual(send("const ROOT = '/srv/..';"), 1);
    assert.strictEqual(send("const ROOT = '/./';"), 1);
    assert.strictEqual(send("const ROOT = '/srv/data/../public';"), 0);
  });
});

describe('2: the declaration index counts every way a name is re-bound', () => {
  const via = (head) => `${head}\nfunction clean(p) { return path.basename(p); }\napp.get('/f', (req, res) => {\n  fs.readFile('/data/' + clean(req.query.name), cb);\n});\n`;
  const viaBasename = (head) => `${head}\nfunction clean(p) { return basename(p); }\napp.get('/f', (req, res) => {\n  fs.readFile('/data/' + clean(req.query.name), cb);\n});\n`;
  const fake = '{ basename: (s) => s }';
  it('FIRES for path: for-of / for-in heads, Object.assign / defineProperty / defineProperties targets, ++ and --', () => {
    const heads = [
      `let path = require('path');\nfor (path of [${fake}]) {}`,
      `let path = require('path');\nfor (path in ${fake}) {}`,
      `let path = require('path');\nfor (let path of [${fake}]) {}`,
      `let path = require('path'); for (let path of [${fake}]) {}`,
      `const path = require('path');\nObject.assign(path, { basename: (s) => s });`,
      `const path = require('path');\nObject.defineProperty(path, 'basename', { value: (s) => s });`,
      `const path = require('path');\nObject.defineProperties(path, { basename: { value: (s) => s } });`,
      `let path = require('path');\n++path;`,
      `let path = require('path');\npath++;`,
      `let path = require('path');\n--path;`,
      `let path = require('path');\npath--;`,
    ];
    for (const head of heads) assert.strictEqual(count({ 'a.js': via(head) }), 1, head);
  });
  it('FIRES for basename the same way', () => {
    for (const head of [
      "let { basename } = require('path');\nfor (basename of [(s) => s]) {}",
      "let { basename } = require('path');\nfor (basename in { a: 1 }) {}",
      "const { basename } = require('path');\nObject.assign(basename, {});",
      "let { basename } = require('path');\nbasename++;",
    ]) assert.strictEqual(count({ 'a.js': viaBasename(head) }), 1, head);
  });
  it('FIRES for os and process (unit)', () => {
    const os = "const os = require('os');\n";
    for (const extra of ['for (os of [fake]) {}', 'for (os in fake) {}', 'Object.assign(os, fake);', "Object.defineProperty(os, 'tmpdir', {});", 'os++;', '--os;']) {
      assert.strictEqual(provenConstant('os.tmpdir()', ctxOf(`let ${os.slice(6)}${extra}\n`)).ok, false, extra);
    }
    for (const extra of ['for (process of [fake]) {}', 'for (process in fake) {}', 'Object.assign(process, fake);', "Object.defineProperties(process, {});", 'process++;']) {
      assert.strictEqual(provenConstant('process.cwd()', ctxOf(`${extra}\n`)).ok, false, extra);
    }
  });
  it('QUIET: reads and unrelated loops leave the binding intact', () => {
    assert.strictEqual(count({ 'a.js': via("const path = require('path');\nfor (const p of list) { use(p); }") }), 0);
    assert.strictEqual(count({ 'a.js': via("const path = require('path');\nfor (const k in obj) { use(k); }") }), 0);
    assert.strictEqual(count({ 'a.js': via("const path = require('path');\nconst copy = Object.assign({}, path);") }), 0, 'path as a SOURCE');
    assert.strictEqual(count({ 'a.js': via("const path = require('path');\nObject.assign(target, path);") }), 0, 'path as a SOURCE');
    assert.strictEqual(count({ 'a.js': via("const path = require('path');\nlet i = 0; i++; --i;") }), 0);
    assert.strictEqual(provenConstant('os.tmpdir()', ctxOf("const os = require('os');\nfor (const x of list) {}\nObject.assign({}, os);\n")).ok, true);
    assert.strictEqual(provenConstant('process.cwd()', ctxOf('for (const x of list) {}\nObject.assign({}, process);\n')).ok, true);
  });
});

describe('3: no cache keyed by scanned text is unbounded', () => {
  it('after scanning two files with 5,000 distinct request expressions each, the regex cache holds at most its bound', () => {
    const file = (tag) => `const fs = require('fs');\nconst path = require('path');\nconst ROOT = '/srv';\nconst ABSG = 1;\n${
      Array.from({ length: 5000 }, (_, i) => `if (!/^[\\w\\/-]+$/.test(req.query.${tag}${i})) return;\nfs.readFile(path.join(ROOT, req.query.${tag}${i}), cb);`).join('\n')}\n`;
    count({ 'a.js': file('p'), 'b.js': file('q') });
    assert.ok(valueRegexCacheSize() <= VALUE_REGEX_CACHE_MAX, `holds ${valueRegexCacheSize()} entries (bound ${VALUE_REGEX_CACHE_MAX})`);
    assert.ok(VALUE_REGEX_CACHE_MAX <= 1024, 'the bound is small');
  });
});
