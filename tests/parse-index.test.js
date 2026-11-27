'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { ParseIndex, detectLanguage } = require('../src/core/parse-index');
const { GateTestRunner } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');

describe('ParseIndex — single-pass AST parsing with content-hash caching', () => {
  it('parses a JS file ONCE across repeated queries and invalidates on content change', () => {
    const idx = new ParseIndex('/virtual');
    const srcV1 = [
      "import fs from 'node:fs';",
      "import { join as pathJoin } from 'node:path';",
      "const { exec } = require('node:child_process');",
      '// import fake from "commented-out"; exec("nope");',
      'const str = "import alsoFake from \'string\'";',
      'export async function handleUser(req, res) {',
      '  const target = pathJoin("/tmp", req.query.name);',
      '  exec(target);',
      '  return fs.readFileSync(target, "utf8");',
      '}',
    ].join('\n');

    const p1 = idx.parse('/virtual/app.js', srcV1);
    const p2 = idx.parse('/virtual/app.js', srcV1);
    const p3 = idx.parse('/virtual/app.js', srcV1);

    assert.equal(p1.ok, true);
    assert.equal(p1.dialect, 'estree');
    assert.strictEqual(p1, p2, 'identical content hash must return the same cached parse object');
    assert.strictEqual(p2, p3);
    assert.equal(idx.stats().misses, 1);
    assert.equal(idx.stats().hits, 2);

    // Structural facts ignore comments & strings and extract exact imports/exports/functions/calls
    const facts = p1.facts;
    assert.deepEqual(
      facts.imports.map((i) => ({ source: i.source, kind: i.kind })),
      [
        { source: 'node:fs', kind: 'esm' },
        { source: 'node:path', kind: 'esm' },
        { source: 'node:child_process', kind: 'cjs' },
      ],
    );
    assert.equal(facts.imports.some((i) => i.source === 'commented-out' || i.source === 'string'), false);
    assert.equal(facts.exports.some((e) => e.name === 'handleUser'), true);
    assert.equal(facts.functions.some((f) => f.name === 'handleUser' && f.async === true && f.exported === true && f.startLine === 6), true);
    assert.equal(facts.calls.some((c) => c.callee === 'exec' && c.line === 8), true);
    assert.equal(facts.calls.some((c) => c.object === 'fs' && c.property === 'readFileSync' && c.line === 9), true);

    // Changing a single character changes SHA-256 and triggers a fresh parse
    const srcV2 = srcV1.replace('"/tmp"', '"/var/tmp"');
    const p4 = idx.parse('/virtual/app.js', srcV2);
    assert.notEqual(p4.hash, p1.hash);
    assert.equal(idx.stats().misses, 2);
  });

  it('parses TypeScript and TSX files with exact line numbers and distinguishes import type', () => {
    let ts;
    try { ts = require('typescript'); } catch {
      try { ts = require(path.join(__dirname, '..', 'website', 'node_modules', 'typescript')); } catch { ts = null; }
    }
    const idx = new ParseIndex('/virtual', { ts });
    const tsx = [
      "import type { NextRequest } from 'next/server';",
      "import { NextResponse } from 'next/server';",
      'export interface User { id: string; }',
      'export async function GET(req: NextRequest) {',
      '  const url = req.nextUrl.pathname;',
      '  return NextResponse.json({ ok: true, url });',
      '}',
    ].join('\n');

    const parsed = idx.parse('/virtual/route.tsx', tsx);
    assert.equal(parsed.ok, true, `expected TypeScript parser to succeed: ${parsed.reason || parsed.error}`);
    assert.equal(parsed.dialect, 'typescript');
    const facts = parsed.facts;
    const typeImp = facts.imports.find((i) => i.typeOnly);
    const valImp = facts.imports.find((i) => !i.typeOnly);
    assert.ok(typeImp && typeImp.source === 'next/server', 'captures import type');
    assert.ok(valImp && valImp.source === 'next/server' && valImp.specifiers[0].local === 'NextResponse');
    assert.equal(facts.functions.some((f) => f.name === 'GET' && f.exported === true && f.startLine === 4), true);
    assert.equal(facts.calls.some((c) => c.object === 'NextResponse' && c.property === 'json' && c.line === 6), true);
  });

  it('reports syntax errors and unsupported languages honestly (three-state, never silent empty facts)', () => {
    const idx = new ParseIndex('/virtual');
    const brokenJs = idx.parse('/virtual/broken.js', 'function oops( { return 1;');
    assert.equal(brokenJs.ok, false);
    assert.equal(brokenJs.reason, 'parse_error');
    assert.equal(idx.facts('/virtual/broken.js', 'function oops( { return 1;'), null);

    const py = idx.parse('/virtual/app.py', 'def f():\n  return 1\n');
    assert.equal(py.ok, false);
    assert.equal(py.language, 'python');
    assert.equal(py.reason, 'unsupported_language');
    assert.equal(detectLanguage('main.go'), 'go');
    assert.equal(detectLanguage('Main.java'), 'java');
  });

  it('TestRunner injects one shared _parseIndex and _sourceCache into every module invocation', async () => {
    const dir = makeTempDir('parse-index-runner-');
    try {
      const sampleFile = path.join(dir, 'sample.js');
      fs.writeFileSync(sampleFile, 'export function greet(name) { return `hi ${name}`; }\n', 'utf8');

      const seenIndexes = [];
      const makeMod = (name) => ({
        name,
        async run(result, cfg) {
          seenIndexes.push(cfg._parseIndex);
          const parsed = cfg._parseIndex.parse(sampleFile);
          result.addCheck(`${name}:parsed`, parsed.ok && parsed.facts.functions[0].name === 'greet');
        },
      });

      const config = new GateTestConfig(dir);
      const runner = new GateTestRunner(config, {});
      runner.register('modA', makeMod('modA'));
      runner.register('modB', makeMod('modB'));
      const report = await runner.run(['modA', 'modB']);

      assert.equal(report.gateStatus, 'PASSED');
      assert.equal(seenIndexes.length, 2);
      assert.strictEqual(seenIndexes[0], seenIndexes[1], 'both modules must share the exact same ParseIndex instance');
      assert.equal(runner._parseIndex.stats().misses, 1, 'file was parsed only once across both modules');
      assert.equal(runner._parseIndex.stats().hits, 1, 'second module hit the content-hash cache');
    } finally {
      removeTempDir(dir);
    }
  });
});
