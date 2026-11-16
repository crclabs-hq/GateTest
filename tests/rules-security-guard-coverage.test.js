'use strict';
// RULES-SECURITY item 1: an exemption must cover the SAME tainted value that
// reaches the sink (src/core/guard-coverage.js), not a keyword nearby.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const SecurityModule = require('../src/modules/security');

function scan(method, body) {
  const root = makeTempDir('gt-guard-');
  try {
    fs.mkdirSync(path.join(root, 'app'), { recursive: true });
    fs.writeFileSync(path.join(root, 'app', 'h.js'), body);
    const checks = [];
    const sink = { addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } };
    new SecurityModule()[method](root, sink);
    return checks.filter((c) => !c.passed);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
const traversal = (b) => scan('_checkPathTraversal', b);
const pollution = (b) => scan('_checkPrototypePollution', b);

describe('path traversal: the guard must cover the sink variable', () => {
  it('RED-BEFORE: an unrelated startsWith on another input does not clear the sink', () => {
    const f = traversal([
      "app.get('/f', (req, res) => {",
      "  if (req.query.mode.startsWith('x')) { log(1); }",
      "  fs.readFile('/data/' + req.query.name, (e, d) => res.send(d));",
      '});',
    ].join('\n'));
    assert.strictEqual(f.length, 1);
  });
  it('an unrelated basename() / allowed_files word nearby does not clear it', () => {
    const f = traversal([
      "app.get('/f', (req, res) => {",
      '  const allowed_files = 1; const b = path.basename(__filename);',
      "  fs.readFile('/data/' + req.query.name, cb);",
      '});',
    ].join('\n'));
    assert.strictEqual(f.length, 1);
  });
  it('a startsWith guard whose block closed before the sink does not dominate', () => {
    const f = traversal([
      "app.get('/f', (req, res) => {",
      '  if (req.query.name.startsWith(root)) {',
      '    log(1);',
      '  }',
      "  fs.readFile('/data/' + req.query.name, cb);",
      '});',
    ].join('\n'));
    assert.strictEqual(f.length, 1);
  });
  it('CONTROL: inline basename of the same value stays quiet', () => {
    assert.strictEqual(traversal("const path = require('path');\nfs.readFile(path.join('/d', path.basename(req.query.name)), cb);").length, 0);
  });
  it('CONTROL: resolved path checked with startsWith(root) on the same value, early exit', () => {
    const f = traversal([
      "app.get('/f', (req, res) => {",
      '  const full = path.resolve(root, req.query.name);',
      '  if (!full.startsWith(root)) return res.status(403).end();',
      '  fs.readFile(path.join(root, req.query.name), cb);',
      '});',
    ].join('\n'));
    assert.strictEqual(f.length, 0);
  });
  it('CONTROL: includes("..") rejection on the same value stays quiet', () => {
    const f = traversal([
      'function h(req, res) {',
      "  if (req.query.name.includes('..')) throw new Error('bad');",
      '  fs.readFile(base + req.query.name, cb);',
      '}',
    ].join('\n'));
    assert.strictEqual(f.length, 0);
  });
  it('CONTROL: positive guard enclosing the sink stays quiet', () => {
    const f = traversal([
      "const allowedFiles = ['a.txt', 'b.txt'];",
      'function h(req, res) {',
      '  if (allowedFiles.includes(req.query.name)) {',
      '    fs.readFile(base + req.query.name, cb);',
      '  }',
      '}',
    ].join('\n'));
    assert.strictEqual(f.length, 0);
  });
  it('CONTROL: an alias assigned from the request value, guarded, stays quiet', () => {
    const f = traversal([
      'function h(req, res) {',
      '  const n = req.query.name;',
      "  if (n.includes('..')) return res.sendStatus(400);",
      '  fs.readFile(base + req.query.name, cb);',
      '}',
    ].join('\n'));
    assert.strictEqual(f.length, 0);
  });
  it('POSITIVE CONTROL: the bare sink still fires', () => {
    assert.strictEqual(traversal("fs.readFile('/data/' + req.query.name, cb);").length, 1);
  });
});

describe('prototype pollution: the guard must cover the key', () => {
  it('RED-BEFORE: an unrelated constructor/Map word nearby does not clear it', () => {
    const f = pollution([
      'function h(req, res) {',
      '  const m = new Map(); const c = obj.constructor;',
      '  target[req.body.key] = req.body.value;',
      '}',
    ].join('\n'));
    assert.strictEqual(f.length, 1);
  });
  it('CONTROL: a denylist check on the same key stays quiet', () => {
    const f = pollution([
      'function h(req, res) {',
      "  if (req.body.key === '__proto__') return res.sendStatus(400);",
      '  target[req.body.key] = req.body.value;',
      '}',
    ].join('\n'));
    assert.strictEqual(f.length, 0);
  });
  it('CONTROL: hasOwnProperty on the same key stays quiet', () => {
    const f = pollution([
      'function h(req, res) {',
      '  if (!Object.prototype.hasOwnProperty.call(ALLOWED, req.body.key)) return;',
      '  target[req.body.key] = req.body.value;',
      '}',
    ].join('\n'));
    assert.strictEqual(f.length, 0);
  });
  it('POSITIVE CONTROL: the bare sink still fires', () => {
    assert.strictEqual(pollution('target[req.body.key] = req.body.value;').length, 1);
  });
});

describe('prototype pollution: target- and list-based defences (regression controls)', () => {
  it('CONTROL: target created with Object.create(null) stays quiet', () => {
    const f = pollution(['function h(req) {', '  const t = Object.create(null);', '  t[req.body.key] = req.body.value;', '}'].join('\n'));
    assert.strictEqual(f.length, 0);
  });
  it('CONTROL: a denylist array consulted for the same key stays quiet', () => {
    const f = pollution(['function h(req, res) {', "  const BLOCKED = ['__proto__', 'constructor'];", '  if (BLOCKED.includes(req.body.key)) return res.sendStatus(400);', '  target[req.body.key] = req.body.value;', '}'].join('\n'));
    assert.strictEqual(f.length, 0);
  });
  it('a Map created for a DIFFERENT object does not clear the sink', () => {
    const f = pollution(['function h(req) {', '  const cache = new Map();', '  target[req.body.key] = 1;', '}'].join('\n'));
    assert.strictEqual(f.length, 1);
  });
});
