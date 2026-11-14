'use strict';

/**
 * AUDIT-1 B follow-up: after "a module that records no check is skipped", the two modules that
 * legitimately had nothing to record must say what they did. A clean tree reads passed WITH a check
 * that states what was inspected; a tree with nothing applicable reads not applicable.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.GATETEST_NO_TELEMETRY = '1';

const { makeTempDir } = require('./helpers/tmp-dir');
const { GateTest } = require('../src/index.js');

function repo(files) {
  const root = makeTempDir('gt-audit1clean-');
  for (const [rel, body] of Object.entries(files)) {
    const f = path.join(root, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
  }
  return root;
}

async function moduleResult(root, name) {
  const prev = process.exitCode;
  try {
    const s = await new GateTest(root, { silent: true }).init().runModule(name);
    return s.results.find((r) => r.module === name);
  } finally {
    process.exitCode = prev;
  }
}

const CLEAN_JS = "'use strict';\nfunction add(a, b) { return a + b; }\nmodule.exports = { add };\n";
const PKG = '{"name":"x","version":"1.0.0"}\n';

describe('codeQuality says what it did', () => {
  it('a clean tree is passed, with a check naming the files and rule families inspected', async () => {
    const r = await moduleResult(repo({ 'package.json': PKG, 'a.js': CLEAN_JS, 'b.js': CLEAN_JS }), 'codeQuality');
    assert.equal(r.status, 'passed');
    assert.ok(r.checks.length >= 1);
    const c = r.checks.find((x) => x.name === 'quality:scan');
    assert.match(c.message, /2 source files/);
    assert.match(c.message, /function length/);
    assert.match(c.message, /unused imports/);
  });

  it('a tree with no source files is not applicable, never a green tick', async () => {
    const r = await moduleResult(repo({ 'package.json': PKG, 'README.md': '# x\n' }), 'codeQuality');
    assert.equal(r.status, 'skipped');
    assert.match(r.error, /not applicable: .*No source files/);
  });

  it('control: a file with a real finding still fails (the clean line is for clean trees only)', async () => {
    const r = await moduleResult(repo({ 'package.json': PKG, 'a.js': "function run(x) { return eval(x); }\nmodule.exports = run;\n" }), 'codeQuality');
    assert.equal(r.status, 'failed');
    assert.ok(!r.checks.some((x) => x.name === 'quality:scan'));
  });
});

describe('cacheHeaders says what it did', () => {
  it('nothing to inspect is not applicable, with its reason', async () => {
    const r = await moduleResult(repo({ 'package.json': PKG, 'a.js': CLEAN_JS }), 'cacheHeaders');
    assert.equal(r.status, 'skipped');
    assert.match(r.error, /not applicable: .*no cache configuration/i);
  });

  it('control: a Next config with cache headers is inspected and passes', async () => {
    const next = "module.exports = { async headers() { return [{ source: '/_next/static/(.*)', headers: [{ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' }] }]; } };\n";
    const r = await moduleResult(repo({ 'package.json': PKG, 'next.config.js': next }), 'cacheHeaders');
    assert.ok(r.checks.length > 0);
    assert.notEqual(r.status, 'skipped');
  });
});
