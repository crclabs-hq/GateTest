'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { analyzeSsrfAst, templateHoleControlsHost } = require('../src/core/ast-ssrf');
const SSRFModule = require('../src/modules/ssrf');

function loadTs() {
  try { return require('typescript'); } catch {
    try { return require(path.join(__dirname, '..', 'website', 'node_modules', 'typescript')); } catch { return null; }
  }
}

async function runSsrfModule(files) {
  const dir = makeTempDir('ast-ssrf-');
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
    }
    const checks = [];
    const result = { checks, addCheck(name, passed, details = {}) { checks.push({ name, passed, ...details }); } };
    await new SSRFModule().run(result, { projectRoot: dir });
    return checks.filter((c) => !c.passed);
  } finally {
    removeTempDir(dir);
  }
}

describe('AST SSRF Prover — control pairs for structural blind spots', () => {
  it('catches renamed destructuring, options-object axios({ url }), object-property taint, template-host URLs, and inter-procedural helpers', async () => {
    const code = [
      'import axios from "axios";',
      'function getWebhook(req) {',
      '  return req.body.webhook;',
      '}',
      'function callUpstream(u) {',
      '  return fetch(u);',
      '}',
      'export async function handler(req, res) {',
      '  const { target: endpoint } = req.query;',
      '  await axios({ url: endpoint, method: "POST" });', // line 10: options-object + renamed destructuring
      '  const cfg = { url: req.body.dest };',
      '  await fetch(cfg.url);', // line 12: object-property taint
      '  await fetch(`https://${req.query.host}/v1/status`);', // line 13: template host control
      '  const hook = getWebhook(req);',
      '  await fetch(hook);', // line 15: inter-procedural helper return
      '  await callUpstream(req.body.callback);', // line 16: inter-procedural helper sink
      '}',
    ].join('\n');

    const res = analyzeSsrfAst(code, 'src/handler.js');
    assert.equal(res.status, 'analyzed');
    const lines = res.findings.map((f) => f.line).sort((a, b) => a - b);
    assert.deepEqual(lines, [10, 12, 13, 15, 16]);

    // End-to-end through SSRFModule produces blocking errors with zero duplicates
    const findings = await runSsrfModule({ 'src/handler.js': code });
    const errorLines = findings.filter((f) => f.severity === 'error').map((f) => f.line).sort((a, b) => a - b);
    assert.deepEqual(errorLines, [10, 12, 13, 15, 16]);
  });

  it('analyzes TypeScript files with exact line numbers when ts is provided', () => {
    const ts = loadTs();
    assert.ok(ts, 'TypeScript compiler available in workspace');
    const tsCode = [
      'export async function proxy(req: { query: { host: string } }) {',
      '  const { host: upstream } = req.query;',
      '  return fetch(`https://${upstream}/health`);',
      '}',
    ].join('\n');
    const res = analyzeSsrfAst(tsCode, 'src/proxy.ts', { ts });
    assert.equal(res.status, 'analyzed');
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0].line, 3);
  });

  it('NEGATIVE CONTROLS: fixed-origin path/query templates and real allowlist/validator guards stay quiet', async () => {
    const safeCode = [
      'const ALLOWED = new Set(["hooks.example.com"]);',
      'export async function safeHandler(req) {',
      '  const id = req.params.id;',
      '  await fetch(`https://api.example.com/v1/users/${encodeURIComponent(id)}`);', // fixed origin + path
      '  await fetch(`https://api.example.com/search?q=${req.query.q}`);', // fixed origin + query
      '  const hook = req.body.hook;',
      '  const parsed = new URL(hook);',
      '  if (!ALLOWED.has(parsed.hostname)) return null;',
      '  await fetch(hook);', // guarded by allowlist early-return
      '  const target = req.query.target;',
      '  assertSafeUrl(target);',
      '  await axios({ url: target });', // guarded by assertSafeUrl
      '  const dotTarget = req.query.sub;',
      '  const u2 = new URL(dotTarget);',
      '  if (u2.hostname.endsWith(".example.com")) {',
      '    await fetch(dotTarget);', // guarded by dot-anchored endsWith
      '  }',
      '}',
    ].join('\n');

    const res = analyzeSsrfAst(safeCode, 'src/safe.js');
    assert.equal(res.status, 'analyzed');
    assert.deepEqual(res.findings, []);
  });

  it('BYPASS CONTROLS: scheme-only check and unanchored endsWith do NOT suppress SSRF', () => {
    const bypassCode = [
      'export async function weakGuards(req) {',
      '  const url1 = req.query.a;',
      '  const u1 = new URL(url1);',
      '  if (u1.protocol !== "https:") return;',
      '  await fetch(url1);', // line 5: scheme-only guard is bypassable
      '  const url2 = req.query.b;',
      '  const u2 = new URL(url2);',
      '  if (!u2.hostname.endsWith("example.com")) return;',
      '  await fetch(url2);', // line 9: evil-example.com bypasses unanchored endsWith
      '}',
    ].join('\n');

    const res = analyzeSsrfAst(bypassCode, 'src/weak.js');
    assert.equal(res.status, 'analyzed');
    assert.deepEqual(res.findings.map((f) => f.line).sort((a, b) => a - b), [5, 9]);
  });

  it('TypeScript: an if branch the normaliser does not model (loop, break, continue) never crashes the walk, and a real sink beside it still fires', () => {
    const ts = loadTs();
    assert.ok(ts, 'TypeScript compiler available in workspace');
    const tsCode = [
      'export async function run(req: { query: { host: string; skip: string } }, items: string[]) {',
      '  if (req.query.skip) for (const i of items) { void i; }',
      '  if (req.query.skip) break_out();',
      '  for (const i of items) { if (i) continue; else break; }',
      '  const { host: upstream } = req.query;',
      '  return fetch(`https://${upstream}/health`);',
      '}',
      'function break_out() {}',
    ].join('\n');
    const res = analyzeSsrfAst(tsCode, 'src/branches.ts', { ts });
    assert.equal(res.status, 'analyzed');
    assert.deepEqual(res.findings.map((f) => f.line), [6]);
  });

  it('templateHoleControlsHost classifies host vs path/query accurately', () => {
    assert.equal(templateHoleControlsHost([{ value: { cooked: '' } }, { value: { cooked: '/api' } }], 0), true);
    assert.equal(templateHoleControlsHost([{ value: { cooked: 'https://' } }, { value: { cooked: '/v1' } }], 0), true);
    assert.equal(templateHoleControlsHost([{ value: { cooked: 'https://api.stripe.com/v1/' } }, { value: { cooked: '' } }], 0), false);
    assert.equal(templateHoleControlsHost([{ value: { cooked: '/internal/items/' } }, { value: { cooked: '' } }], 0), false);
  });
});
