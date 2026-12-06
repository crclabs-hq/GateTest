'use strict';
// GT-F.263 (Sazvy KIs 200 & 201): recall checks (apostrophe-broken strings, unused preload
// allow-lists, client calls to missing /api routes) & quiet controls (reduced-motion wrapper hook,
// opt-in debug console.log, deliberate per-account loop) with strict control pairs.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SyntaxModule = require('../src/modules/syntax');
const { scanTsStringsFallback } = require('../src/core/syntax-ts-parse');
const DeadCodeModule = require('../src/modules/dead-code');
const DeployContractModule = require('../src/modules/deploy-contract');
const AccessibilityModule = require('../src/modules/accessibility');
const CodeQualityModule = require('../src/modules/code-quality');
const NPlusOneModule = require('../src/modules/n-plus-one');
const { GateTestConfig } = require('../src/core/config');

async function withProject(files, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f263-ctrl-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const abs = path.join(root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body, 'utf-8');
    }
    const checks = [];
    const sink = { checks, addCheck(name, passed, meta = {}) { checks.push({ name, passed, ...meta }); }, addInfo() {} };
    return await fn(root, sink);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('GT-F.263 / KI 200: apostrophe breaking string literal in TS/TSX/JSX', () => {
  it('MUST FIRE on broken single-quoted strings (.ts line 52, .tsx, .jsx) and stay QUIET on escaped/JSX apostrophes', async () => {
    await withProject({
      'src/banner.ts': `${'// filler\n'.repeat(51)}export const msg = 'Don't forget to verify';\n`,
      'src/card.tsx': "export function Card() {\n  const title = 'User's account';\n  return <p>{title}</p>;\n}\n",
      'src/toast.jsx': "export function Toast() {\n  const text = 'Can't save draft';\n  return <span>{text}</span>;\n}\n",
    }, async (root, sink) => {
      await new SyntaxModule().run(sink, { projectRoot: root });
      const failed = sink.checks.filter((c) => !c.passed && c.name.startsWith('syntax:'));
      assert.deepEqual(failed.map((c) => c.file).sort(), ['src/banner.ts', 'src/card.tsx', 'src/toast.jsx']);
      assert.equal(failed.find((c) => c.file === 'src/banner.ts').line, 52);
    });
    await withProject({
      'src/ok.ts': "export const a = 'Don\\'t forget';\nexport const b = \"User's account\";\n",
      'src/ok.tsx': "export const View = () => <p>Don't forget your account's settings</p>;\n",
      'src/ok.jsx': "export const Note = () => <span>It's ready</span>;\n",
    }, async (root, sink) => {
      await new SyntaxModule().run(sink, { projectRoot: root });
      assert.deepEqual(sink.checks.filter((c) => !c.passed && c.name.startsWith('syntax:')), []);
    });
  });

  it('scanTsStringsFallback: QUIET on regex literals, template ${...} holes & JSX prose/comments; MUST FIRE on broken apostrophe', () => {
    assert.equal(scanTsStringsFallback("export const esc = (s: string) => s.replace(/'/g, '&#39;').replace(/[&<>\"']/g, '');\n"), null);
    assert.equal(scanTsStringsFallback("export const r = (s: string) => { return /'/.test(s) ? `ok ${s.replace(/'/g, \"\")}` : `a ${`b ${s}`}`; };\n"), null);
    assert.equal(scanTsStringsFallback("export const V = () => <div /* page's data */><p>Don't forget</p></div>;\n", true), null);
    assert.equal(scanTsStringsFallback("const ok = /[&<>\"']/g;\nconst bad = 'Don't break';\n")?.line, 2);
    assert.equal(scanTsStringsFallback("export function C() {\n  const t = 'User's card';\n  return <p>{t}</p>;\n}\n", true)?.line, 2);
    assert.equal(scanTsStringsFallback("export const C = () => <p title='Can't'>ok</p>;\n", true)?.line, 1);
  });
});

describe('GT-F.263 / KI 200: unused preload allow-lists', () => {
  it('MUST FIRE on unexported & exported unused preload allow-lists; QUIET when referenced', async () => {
    await withProject({
      'src/index.ts': 'import { serve } from "./preload";\nserve();\n',
      'src/preload.ts': 'const PRELOAD_ALLOWLIST = ["/a.js"];\nconst allowedPreloadHosts = new Set(["cdn.example.test"]);\nexport const EXPORTED_PRELOAD_ALLOWLIST = ["/old.js"];\nexport function serve() { return true; }\n',
    }, async (root, sink) => {
      await new DeadCodeModule().run(sink, { projectRoot: root });
      assert.deepEqual(sink.checks.filter((c) => !c.passed && c.name.startsWith('dead-code:unused-preload-allowlist:')).map((c) => c.symbol).sort(), ['PRELOAD_ALLOWLIST', 'allowedPreloadHosts']);
      assert.equal(sink.checks.filter((c) => !c.passed && c.name.startsWith('dead-code:unused-export:') && c.export === 'EXPORTED_PRELOAD_ALLOWLIST').length, 1);
    });
    await withProject({
      'src/index.ts': 'import { canPreload } from "./preload";\ncanPreload("/a.js");\n',
      'src/preload.ts': 'const PRELOAD_ALLOWLIST = new Set(["/a.js"]);\nexport function canPreload(h: string) { return PRELOAD_ALLOWLIST.has(h); }\n',
    }, async (root, sink) => {
      await new DeadCodeModule().run(sink, { projectRoot: root });
      assert.deepEqual(sink.checks.filter((c) => !c.passed && c.name.startsWith('dead-code:unused-preload-allowlist:')), []);
    });
  });
});

describe('GT-F.263 / KI 200: client calls to nonexistent routes', () => {
  const srv = 'import express from "express";\nconst app = express();\napp.get("/api/users", (_q, r) => r.json([]));\napp.get("/api/users/:id", (_q, r) => r.json({}));\n';
  it('MUST FIRE on missing /api routes; QUIET on live static/param routes, comments, and dynamic templates', async () => {
    await withProject({
      'src/server.ts': srv,
      'src/client.ts': 'export async function load(qs: string) {\n  await fetch("/api/users");\n  await fetch("/api/ghost-endpoint");\n  await axios.post("/api/does-not-exist", {});\n  await fetch(`/api/ghost${qs}`);\n}\n',
    }, async (root, sink) => {
      await new DeployContractModule().run(sink, { projectRoot: root });
      assert.deepEqual(sink.checks.filter((c) => !c.passed && c.name.startsWith('deploy-contract:client-missing-route:')).map((h) => h.line), [3, 4, 5]);
    });
    await withProject({
      'src/server.ts': srv,
      'src/client.ts': 'export async function load(id: string, seg: string, qs: string) {\n  // fetch("/api/commented-out")\n  await fetch("/api/users?page=1");\n  await fetch(`/api/users${qs}`);\n  await fetch(`/api/users/${id}`);\n  await fetch(`/api/${seg}`);\n}\n',
    }, async (root, sink) => {
      await new DeployContractModule().run(sink, { projectRoot: root });
      assert.deepEqual(sink.checks.filter((c) => !c.passed && c.name.startsWith('deploy-contract:client-missing-route:')), []);
    });
  });
});

describe('GT-F.263 / KI 201: reduced-motion wrapper hook, debug console.log, and deliberate per-account loop', () => {
  const RAF = 'function tick() { draw(); requestAnimationFrame(tick); }\nrequestAnimationFrame(tick);';
  const checkMotion = (comp, extra) => withProject({ 'src/components/Canvas.tsx': comp, ...extra }, (root, sink) => {
    new AccessibilityModule()._checkReducedMotion('src/components/Canvas.tsx', comp, sink, { file: path.join(root, 'src/components/Canvas.tsx'), projectRoot: root, result: sink });
    return sink.checks.some((c) => !c.passed && c.name.startsWith('a11y:reduced-motion-js:'));
  });

  it('reduced-motion wrapper hook: QUIET on real wrapper/re-export; MUST FIRE on fake/uninvoked/discarded', async () => {
    const comp = `import { useAppReducedMotion } from '../hooks/useAppReducedMotion';\nexport function C() { const r = useAppReducedMotion(); if (r) return null; ${RAF} }\n`;
    const realW = `import { useReducedMotion } from 'framer-motion';\nexport function useAppReducedMotion() { return useReducedMotion() ?? false; }\n`;
    assert.equal(await checkMotion(comp, { 'src/hooks/useAppReducedMotion.ts': realW }), false);
    assert.equal(await checkMotion(`import { useMotionSafe } from '../hooks/m';\nexport function C() { if (useMotionSafe()) return null; ${RAF} }\n`,
      { 'src/hooks/m.ts': `export { useReducedMotion as useMotionSafe } from 'motion/react';\n` }), false);
    assert.equal(await checkMotion(comp, { 'src/hooks/useAppReducedMotion.ts': 'export function useAppReducedMotion() { return false; }\n' }), true);
    assert.equal(await checkMotion(comp, { 'src/hooks/useAppReducedMotion.ts': `import { useReducedMotion } from 'framer-motion';\nexport function useAppReducedMotion() { return false; }\n` }), true);
    assert.equal(await checkMotion(`import { useAppReducedMotion } from '../hooks/useAppReducedMotion';\nexport function C() { useAppReducedMotion(); ${RAF} }\n`, { 'src/hooks/useAppReducedMotion.ts': realW }), true);
  });

  it('debug console.log: QUIET (warning) on opt-in env/flag comparisons; MUST FIRE (error) on unguarded/negated/.env=1', async () => {
    const sevs = (src, extra = {}) => withProject({ 'package.json': '{"name":"sazvy-lib","version":"1.0.0","main":"src/index.js"}', 'src/a.js': src, ...extra }, async (root, sink) => {
      await new CodeQualityModule().run(sink, new GateTestConfig(root));
      return Object.fromEntries(sink.checks.filter((c) => !c.passed && /console\.log/.test(c.name) && c.file === 'src/a.js').map((c) => [c.line, c.severity || 'error']));
    });
    assert.deepEqual(await sevs('export function r(x) {\n  if (process.env.DEBUG === "1") { console.log(x); }\n  if (process.env.SAZVY_DEBUG === "true") console.log(x);\n  if (process.env.APP_DEBUG) { console.log(x); }\n}\nfunction h(opts, x) { if (opts.debug === true) { console.log(x); } }\nexport const call = (x) => h({ debug: false }, x);\n'), { 2: 'warning', 3: 'warning', 4: 'warning', 6: 'warning' });
    assert.deepEqual(await sevs('export function r(x) {\n  console.log(x);\n  if (process.env.DEBUG === "false") { console.log(x); }\n  if (process.env.DEBUG === "0") { console.log(x); }\n  if (process.env.DEBUG !== "1") { console.log(x); }\n}\n'), { 2: 'error', 3: 'error', 4: 'error', 5: 'error' });
    assert.deepEqual(await sevs('export function r(x) {\n  if (process.env.SAZVY_DEBUG === "1") { console.log(x); }\n}\n', { '.env': 'SAZVY_DEBUG=1\n' }), { 2: 'error' });
  });

  it('deliberate per-account loop: QUIET on reasoned loop-header marker & warning on isolated tx; MUST FIRE on plain/bare/req-scaled', async () => {
    const runN1 = (src) => withProject({ 'src/sync.ts': src }, async (root, sink) => {
      await new NPlusOneModule().run(sink, { projectRoot: root });
      return sink.checks.filter((c) => !c.passed).map((c) => ({ name: c.name, severity: c.severity, message: c.message }));
    });
    assert.deepEqual(await runN1('export async function f(accounts, db) {\n  // n-plus-one-ok: deliberate per-account isolation\n  for (const a of accounts) {\n    const c = cfg(a);\n    await db.query("SELECT * FROM quotas WHERE account_id = $1", [a.id]);\n  }\n}\n'), []);
    const txHits = await runN1('export async function f(accounts, db) {\n  for (const a of accounts) {\n    await db.transaction(async (client) => {\n      await client.query("SELECT * FROM balances WHERE account_id = $1", [a.id]);\n    });\n  }\n}\n');
    assert.equal(txHits.length, 1);
    assert.equal(txHits[0].severity, 'warning');
    assert.match(txHits[0].message, /per-iteration transaction/);
    assert.ok((await runN1('export async function f(accounts, db) {\n  for (const a of accounts) {\n    await db.query("SELECT * FROM quotas WHERE account_id = $1", [a.id]);\n  }\n}\n')).some((h) => h.name.includes('query-in-loop') && h.severity === 'error'));
    const bare = await runN1('export async function f(accounts, db) {\n  // n-plus-one-ok\n  for (const a of accounts) {\n    await db.query("SELECT * FROM quotas WHERE account_id = $1", [a.id]);\n  }\n}\n');
    assert.ok(bare.some((h) => h.name.includes('ok-no-reason')) && bare.some((h) => h.name.includes('query-in-loop') && h.severity === 'error'));
    assert.ok((await runN1('export async function f(req, db) {\n  for (const a of req.body.accounts) {\n    await db.transaction(async (client) => {\n      await client.query("SELECT * FROM quotas WHERE account_id = $1", [a.id]);\n    });\n  }\n}\n')).some((h) => h.name.includes('query-in-loop') && h.severity === 'error'));
  });
});
