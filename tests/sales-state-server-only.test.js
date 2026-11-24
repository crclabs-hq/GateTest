'use strict';
// The sales switch is read on the server only. A "use client" module (and
// everything it imports) is bundled for the browser, where process.env has no
// GATETEST_SALES_PAUSED: a readSalesState() there answers "paused" while the
// server rendered "open", a hydration mismatch on every page. Client trees get
// the state as a prop (layout -> SiteChrome -> Footer -> ScanCtaView).
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const APP = path.join(__dirname, '..', 'website', 'app');
const EXTS = ['', '.tsx', '.ts', '.js', '.jsx', '/index.tsx', '/index.ts', '/index.js'];
const CLIENT = /^\s*(['"])use client\1/;
const CALL = /\breadSalesState\s*\(/;
const IMPORT = /(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g;

function strip(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function resolve(from, spec) {
  let base;
  if (spec.startsWith('@/app/')) base = path.join(APP, spec.slice(6));
  else if (spec.startsWith('.')) base = path.resolve(path.dirname(from), spec);
  else return null;
  for (const e of EXTS) {
    const f = base + e;
    if (fs.existsSync(f) && fs.statSync(f).isFile()) return f;
  }
  return null;
}

function walk(dir, out = []) {
  for (const n of fs.readdirSync(dir)) {
    const f = path.join(dir, n);
    if (fs.statSync(f).isDirectory()) walk(f, out);
    else if (/\.(tsx?|jsx?)$/.test(n)) out.push(f);
  }
  return out;
}

/** Files reachable from any "use client" module in `files` that call readSalesState(). */
function violations(files) {
  const clients = files.filter((f) => CLIENT.test(fs.readFileSync(f, 'utf8').replace(/^﻿/, '')));
  const seen = new Set();
  const bad = [];
  const stack = [...clients];
  while (stack.length) {
    const f = stack.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    const src = strip(fs.readFileSync(f, 'utf8'));
    if (CALL.test(src) && !/export\s+function\s+readSalesState/.test(src)) bad.push(f);
    for (const m of src.matchAll(IMPORT)) {
      const r = resolve(f, m[1]);
      if (r) stack.push(r);
    }
  }
  return bad.map((f) => path.relative(APP, f));
}

describe('sales state is read on the server only', () => {
  it('no file reachable from a "use client" module calls readSalesState()', () => {
    assert.deepEqual(violations(walk(APP)), []);
  });

  it('control pair: a client fixture that calls it fires; a server file stays quiet', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sales-srv-'));
    try {
      const client = path.join(dir, 'client.tsx');
      const helper = path.join(dir, 'helper.ts');
      const server = path.join(dir, 'server.tsx');
      fs.writeFileSync(client, '"use client";\nimport { h } from "./helper";\nexport default () => h();\n');
      fs.writeFileSync(helper, 'export const h = () => readSalesState();\n');
      fs.writeFileSync(server, 'export default () => readSalesState();\n');
      assert.equal(violations([client, helper]).length, 1, 'transitive client call fires');
      assert.deepEqual(violations([server]), [], 'server-only call is quiet');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('control: the real chain layout -> SiteChrome -> Footer carries the state as a prop', () => {
    const chrome = fs.readFileSync(path.join(APP, 'components', 'SiteChrome.tsx'), 'utf8');
    assert.match(chrome, /^"use client"/);
    assert.match(fs.readFileSync(path.join(APP, 'layout.tsx'), 'utf8'), /salesState=\{readSalesState\(\)\}/);
  });
});
