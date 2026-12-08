'use strict';

/**
 * [GT-S.0] Final 5 `walkAst` Stragglers -> Canonical Iterative `src/core/ast-walk.js`
 * Regression, Differential Parity, Deep-AST Stack-Safety, Anti-Padding & Anti-Accretion Suite.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const acorn = require('acorn');

const { walkAst } = require('../src/core/ast-walk');
const { analyzePromptSafetyAst } = require('../src/core/ast-prompt-safety');
const { findAstReconstructedSecrets, findIdentifierShapeCandidates } = require('../src/core/ast-secrets');
const { extractProjectImports } = require('../src/core/npm-import-extractor');
const { analyzeUnboundedRequestBody } = require('../src/core/unbounded-request-body');
const { analyzeUntrustedPageTimeouts } = require('../src/core/untrusted-page-timeout');

const parse = (code) => acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true });

// Construct test secret prefix without static literal assembly so self-scans stay clean.
const SYNTH_GH_PFX = String.fromCharCode(103, 104, 112, 95);
const SYNTH_GH_TAIL = 'aB1cD2eF3gH4iJ5kL6'.repeat(2);
const SYNTH_VENDOR_PATTERNS = [{ type: 'GitHub PAT', regex: new RegExp(`${SYNTH_GH_PFX}[A-Za-z0-9]{36}`) }];

function withTempProject(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-walk-final5-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function listJsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listJsFiles(full, out);
    else if (/\.(?:js|mjs|cjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe('[GT-S.0] Canonical ast-walk parent/parentKey/leave & Final 5 Stragglers', () => {
  it('passes exact (node, parent, parentKey) and fires leave in strict DFS post-order without leaking across pruned subtrees', () => {
    const ast = parse('const x = keep(prune(secret), tail);');
    const recEdges = [];
    function refWalk(node, parent, key) {
      if (!node || typeof node !== 'object' || typeof node.type !== 'string') return;
      recEdges.push(`enter:${node.type}:${parent ? parent.type : 'null'}:${key}`);
      for (const k of Object.keys(node)) {
        if (k === 'loc' || k === 'range' || k === 'start' || k === 'end' || k === 'parent') continue;
        const v = node[k];
        if (Array.isArray(v)) {
          for (const item of v) refWalk(item, node, k);
        } else if (v && typeof v === 'object' && typeof v.type === 'string') {
          refWalk(v, node, k);
        }
      }
      recEdges.push(`leave:${node.type}:${parent ? parent.type : 'null'}:${key}`);
    }
    refWalk(ast, null, null);

    const iterEdges = [];
    walkAst(ast, (n, p, k) => { iterEdges.push(`enter:${n.type}:${p ? p.type : 'null'}:${k}`); }, {
      pruneOnFalse: false,
      leave: (n, p, k) => { iterEdges.push(`leave:${n.type}:${p ? p.type : 'null'}:${k}`); },
    });
    assert.deepStrictEqual(iterEdges, recEdges);

    // Pruned subtree must NOT fire leave for the pruned node or its descendants
    const entered = [];
    const left = [];
    walkAst(ast, (n) => {
      if (n.type === 'CallExpression' && n.callee.type === 'Identifier' && n.callee.name === 'prune') return false;
      if (n.type === 'Identifier') entered.push(n.name);
      return undefined;
    }, {
      leave: (n) => { if (n.type === 'Identifier') left.push(n.name); },
    });
    assert.ok(entered.includes('keep') && entered.includes('tail'));
    assert.ok(!entered.includes('prune') && !entered.includes('secret'));
    assert.deepStrictEqual([...left].sort(), [...entered].sort());

    // 15,000-deep AST with leave callback completes cleanly without RangeError
    let deep = { type: 'Identifier', name: 'bottom' };
    for (let i = 0; i < 15000; i += 1) deep = { type: 'BlockStatement', body: [deep] };
    let depth = 0;
    let maxDepth = 0;
    let sawBottom = false;
    walkAst(deep, (n, p, k) => {
      depth += 1;
      if (depth > maxDepth) maxDepth = depth;
      if (n.type === 'Identifier' && n.name === 'bottom' && p && p.type === 'BlockStatement' && k === 'body') sawBottom = true;
    }, { leave: () => { depth -= 1; } });
    assert.strictEqual(depth, 0);
    assert.strictEqual(maxDepth, 15001);
    assert.strictEqual(sawBottom, true);
  });

  it('PARITY 1/5: ast-prompt-safety preserves unbounded-loop enter/leave nesting, parent concat dedup, and negative controls', () => {
    const vulnSrc = [
      'const opts = { model: "gpt-4o", messages };',
      'const k = process.env["NEXT_PUBLIC_OPENAI_API_KEY"];',
      'while (true) {',
      '  for (;;) { openai.chat.completions.create(opts); break; }',
      '  openai.chat.completions.create(opts);',
      '  break;',
      '}',
      'openai.chat.completions.create(opts);',
      'const p = "Summarize: " + req.body.message + " please";',
    ].join('\n');
    const res = analyzePromptSafetyAst('app.js', vulnSrc, { hasLlmEvidence: true });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.publicEnvReads.length, 1);
    assert.strictEqual(res.publicEnvReads[0].name, 'NEXT_PUBLIC_OPENAI_API_KEY');
    assert.strictEqual(res.unboundedCalls.length, 3);
    // Inner for(;;) -> true, after inner for(;;) still inside while(true) -> true, after while(true) -> false
    assert.deepStrictEqual(res.unboundedCalls.map((c) => c.inUnboundedLoop), [true, true, false]);
    // Outer BinaryExpression '+' reports once thanks to parent check
    assert.strictEqual(res.promptInjections.length, 1);
    assert.strictEqual(res.promptInjections[0].kind, 'concat');

    const safeSrc = [
      'const defaults = { max_tokens: 512 };',
      'const k = process.env.OPENAI_API_KEY;',
      'openai.chat.completions.create({ ...defaults, model: "gpt-4o", messages });',
      'const p = `Summarize: <user_input>${userInput}</user_input>`;',
    ].join('\n');
    const safeRes = analyzePromptSafetyAst('safe.js', safeSrc, { hasLlmEvidence: true });
    assert.strictEqual(safeRes.ok, true);
    assert.strictEqual(safeRes.publicEnvReads.length, 0);
    assert.strictEqual(safeRes.unboundedCalls.length, 0);
    assert.strictEqual(safeRes.promptInjections.length, 0);
    assert.ok(safeRes.resolvedCappedCallLines.size > 0);
  });

  it('PARITY 2/5: ast-secrets preserves reconstruction, identifier-shapes, and RegExp subtree pruning', () => {
    const vulnSrc = `const tok = "${SYNTH_GH_PFX}" + "${SYNTH_GH_TAIL}";\nconst apiKey = ["${SYNTH_GH_PFX}", "${SYNTH_GH_TAIL}"].join("");\n`;
    const hits = findAstReconstructedSecrets('leak.js', vulnSrc, { vendorPatterns: SYNTH_VENDOR_PATTERNS });
    assert.ok(hits.some((h) => h.type === 'GitHub PAT' && h.via === 'concat'));
    assert.ok(hits.some((h) => h.type === 'GitHub PAT' && h.via === 'array-join'));
    const shapes = findIdentifierShapeCandidates('leak.js', vulnSrc);
    assert.ok(shapes.some((s) => s.identifier === 'apiKey' && s.via === 'array-join'));

    const safeSrc = `const pat = new RegExp("${SYNTH_GH_PFX}" + "${SYNTH_GH_TAIL}");\nconst ok = "hello " + "world";\n`;
    const safeHits = findAstReconstructedSecrets('clean.js', safeSrc, { vendorPatterns: SYNTH_VENDOR_PATTERNS });
    assert.strictEqual(safeHits.length, 0);
  });

  it('PARITY 3/5: npm-import-extractor preserves parent/parentKey binding resolution and ignores local/builtin imports', () => {
    const out = withTempProject({
      'src/index.js': [
        'import { merge } from "lodash";',
        'import axios from "axios";',
        'const { readFile } = require("fs-extra");',
        'const pick = require("ramda").pick;',
        'const local = require("./helper");',
        'const builtin = require("node:fs");',
        'const obj = { axios: 1 };',
        'axios.get("/ok");',
        'export { merge, readFile, pick, local, builtin, obj };',
      ].join('\n'),
    }, (dir) => extractProjectImports(dir));

    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.unparsedFiles.length, 0);
    assert.ok(out.packages.get('lodash').namedExports.has('merge'));
    assert.ok(out.packages.get('fs-extra').namedExports.has('readFile'));
    assert.ok(out.packages.get('ramda').namedExports.has('pick'));
    const ax = out.packages.get('axios');
    assert.ok(ax.memberAccesses.has('get'));
    // `{ axios: 1 }` is a non-ref property key (parentKey === 'key'), so axios must NOT be marked opaque
    assert.strictEqual(ax.opaque, false);
    assert.strictEqual(out.packages.has('./helper'), false);
    assert.strictEqual(out.packages.has('node:fs'), false);
  });

  it('PARITY 4/5: unbounded-request-body preserves iterative scopeFns & inAuth push/pop and pruning', () => {
    const vulnSrc = [
      'function adminHandler(req) { requireAuth(); req.on("data", (c) => buf.push(c)); }',
      'function publicHandler(req) { req.on("data", (c) => buf.push(c)); }',
      '{ const cb = (c) => { total += c.length; if (total > 1024) req.destroy(); }; req.on("data", cb); }',
      '{ const cb = (c) => buf.push(c); req.on("data", cb); }',
    ].join('\n');
    const all = analyzeUnboundedRequestBody(vulnSrc, { filePath: 'routes.js' });
    assert.strictEqual(all.checked, true);
    assert.strictEqual(all.findings.length, 3);
    assert.strictEqual(all.findings[0].isAuthenticatedRoute, true);
    assert.strictEqual(all.findings[1].isAuthenticatedRoute, false);
    assert.strictEqual(all.findings[2].isAuthenticatedRoute, false);
    // With publicOnly: true, adminHandler subtree is pruned while sibling publicHandler & block 2 still fire
    const pubOnly = analyzeUnboundedRequestBody(vulnSrc, { filePath: 'routes.js', publicOnly: true });
    assert.strictEqual(pubOnly.findings.length, 2);
    assert.ok(pubOnly.findings.every((f) => f.isAuthenticatedRoute === false));

    const safeSrc = 'app.post("/safe", express.json({ limit: "64kb" }), async (req, res) => { const d = await req.json(); res.send(d); });';
    const safe = analyzeUnboundedRequestBody(safeSrc, { filePath: 'safe.js' });
    assert.strictEqual(safe.status, 'clean');
    assert.strictEqual(safe.findings.length, 0);
  });

  it('PARITY 5/5: untrusted-page-timeout preserves lexical scope & ancestor push/pop and negative controls', () => {
    const vulnSrc = [
      'async function run(page, url, timeoutPromise) {',
      '  { page.setDefaultTimeout(5000); await page.goto(url); }',
      '  await page.goto(url);',
      '  await Promise.race([page.evaluate(() => 1), timeoutPromise]);',
      '  await page.evaluate(() => 2);',
      '}',
    ].join('\n');
    const res = analyzeUntrustedPageTimeouts(vulnSrc, { filePath: 'crawl.js' });
    assert.strictEqual(res.status, 'blocked');
    assert.strictEqual(res.findings.length, 2);
    assert.strictEqual(res.findings[0].ruleId, 'reliability:untrusted-page-no-timeout');
    assert.strictEqual(res.findings[0].line, 3);
    assert.strictEqual(res.findings[1].ruleId, 'reliability:untrusted-page-eval-no-deadline');
    assert.strictEqual(res.findings[1].line, 5);

    const safeSrc = [
      'async function safe(page, url) {',
      '  const signal = AbortSignal.timeout(10000);',
      '  await page.goto(url, { timeout: 5000 });',
      '  await page.evaluate(() => document.title);',
      '  return signal;',
      '}',
    ].join('\n');
    const safe = analyzeUntrustedPageTimeouts(safeSrc, { filePath: 'safe.js' });
    assert.strictEqual(safe.status, 'passed');
    assert.strictEqual(safe.findings.length, 0);
  });

  it('DEEP-AST STACK-SAFETY: 2,500+ depth ASTs never throw RangeError and still detect planted vulns across all 5 modules', () => {
    // Left-associative `|| 1` x 2600 creates a genuine 2,600+ deep ESTree AST that Acorn parses iteratively.
    const deepChain = ' || 1'.repeat(2600);
    const deepBlocksOpen = '{'.repeat(800);
    const deepBlocksClose = '}'.repeat(800);

    // 1. ast-prompt-safety (depth > 2600 + deep concat chain)
    const psDeep = `const v = (process.env["NEXT_PUBLIC_OPENAI_API_KEY"])${deepChain};\nconst p = "Summarize: " + req.body.message${' + ""'.repeat(2600)};`;
    const psRes = analyzePromptSafetyAst('deep.js', psDeep, { hasLlmEvidence: true });
    assert.strictEqual(psRes.ok, true);
    assert.strictEqual(psRes.publicEnvReads.length, 1);
    assert.strictEqual(psRes.promptInjections.length, 1);

    // 2. ast-secrets (exceeds old MAX_AST_DEPTH = 128 by >20x!)
    const secDeep = `const s = ("${SYNTH_GH_PFX}" + "${SYNTH_GH_TAIL}")${deepChain};`;
    const secRes = findAstReconstructedSecrets('deep.js', secDeep, { vendorPatterns: SYNTH_VENDOR_PATTERNS });
    assert.strictEqual(secRes.length, 1);
    assert.strictEqual(secRes[0].type, 'GitHub PAT');

    // 3. npm-import-extractor (depth > 2600)
    const impRes = withTempProject({
      'src/deep.js': `const fn = (require("deep-leaf-pkg").run)${deepChain};`,
    }, (dir) => extractProjectImports(dir));
    assert.strictEqual(impRes.ok, true);
    assert.strictEqual(impRes.unparsedFiles.length, 0);
    assert.ok(impRes.packages.has('deep-leaf-pkg'));
    assert.ok(impRes.packages.get('deep-leaf-pkg').namedExports.has('run'));

    // 4. unbounded-request-body (depth > 2600 + 800 nested scopes)
    const bodyDeep = `app.post("/deep", async (req, res) => { ${deepBlocksOpen} const x = (await req.json())${deepChain}; res.send(x); ${deepBlocksClose} });`;
    const bodyRes = analyzeUnboundedRequestBody(bodyDeep, { filePath: 'deep.js' });
    assert.strictEqual(bodyRes.checked, true);
    assert.strictEqual(bodyRes.findings.length, 1);

    // 5. untrusted-page-timeout (depth > 2600 + 800 nested scopes)
    const pageDeep = `async function run(page) { ${deepBlocksOpen} const r = (await page.evaluate(() => 1))${deepChain}; return r; ${deepBlocksClose} }`;
    const pageRes = analyzeUntrustedPageTimeouts(pageDeep, { filePath: 'deep.js' });
    assert.strictEqual(pageRes.status, 'blocked');
    assert.strictEqual(pageRes.findings.length, 1);
    assert.strictEqual(pageRes.findings[0].ruleId, 'reliability:untrusted-page-eval-no-deadline');
  });

  it('ANTI-PADDING: >100k-node benign prefix before a real vulnerability still detects across all 5 modules', () => {
    // 26,000 `const vN=N;` declarations = 104,000+ AST nodes (> old 100k cap)
    const pad = `${Array.from({ length: 26000 }, (_, i) => `const v${i}=${i};`).join('\n')}\n`;

    const psRes = analyzePromptSafetyAst('pad.js', `${pad}const k = process.env["NEXT_PUBLIC_OPENAI_API_KEY"];\n`);
    assert.strictEqual(psRes.ok, true);
    assert.strictEqual(psRes.publicEnvReads.length, 1);

    const secRes = findAstReconstructedSecrets('pad.js', `${pad}const s = "${SYNTH_GH_PFX}" + "${SYNTH_GH_TAIL}";\n`, { vendorPatterns: SYNTH_VENDOR_PATTERNS });
    assert.strictEqual(secRes.length, 1);

    const impRes = withTempProject({
      'src/pad.js': `${pad}const x = require("tail-pkg").tailFn;\n`,
    }, (dir) => extractProjectImports(dir));
    assert.strictEqual(impRes.ok, true);
    assert.ok(impRes.packages.has('tail-pkg'));
    assert.ok(impRes.packages.get('tail-pkg').namedExports.has('tailFn'));

    const bodyRes = analyzeUnboundedRequestBody(`${pad}app.post("/p", async (req, res) => { res.send(await req.json()); });\n`, { filePath: 'pad.js' });
    assert.strictEqual(bodyRes.findings.length, 1);

    const pageRes = analyzeUntrustedPageTimeouts(`${pad}async function f(page) { await page.goto("https://example.com"); }\n`, { filePath: 'pad.js' });
    assert.strictEqual(pageRes.status, 'blocked');
    assert.strictEqual(pageRes.findings.length, 1);
  });

  it('MONOTONIC ANTI-ACCRETION GUARD: zero local function walkAst definitions remain in src/core/ and src/modules/ outside src/core/ast-walk.js', () => {
    const repoRoot = path.join(__dirname, '..');
    const canonical = path.join(repoRoot, 'src', 'core', 'ast-walk.js');
    const targets = [
      ...listJsFiles(path.join(repoRoot, 'src', 'core')),
      ...listJsFiles(path.join(repoRoot, 'src', 'modules')),
    ];
    const offenders = [];
    for (const file of targets) {
      if (file === canonical) continue;
      const src = fs.readFileSync(file, 'utf8');
      if (/\bfunction\s+walkAst\s*\(/.test(src)) offenders.push(path.relative(repoRoot, file));
    }
    assert.deepStrictEqual(offenders, [], `Found duplicate local function walkAst definitions: ${offenders.join(', ')}`);

    const final5 = [
      'ast-prompt-safety.js', 'ast-secrets.js', 'npm-import-extractor.js',
      'unbounded-request-body.js', 'untrusted-page-timeout.js',
    ];
    for (const file of final5) {
      const src = fs.readFileSync(path.join(repoRoot, 'src', 'core', file), 'utf8');
      assert.match(src, /require\(['"]\.\/ast-walk['"]\)/, `${file} must import canonical ./ast-walk`);
    }
  });
});
