'use strict';

/**
 * [GT-S.0] Canonical Iterative Stack-Safe AST Walker (`src/core/ast-walk.js`)
 * Regression & Parity Suite — verifies DFS pre-order, skipNestedFns, pruning,
 * walkAstSome early exit, cycle safety, 15k-deep stack safety, maxNodes cap,
 * and behavioral parity across all 8 unified core modules.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');

const { DEFAULT_MAX_NODES, FN_TYPES, walkAst, walkAstSome } = require('../src/core/ast-walk');
const { analyzeJsStructuralPatterns } = require('../src/core/cfg-taint-patterns');
const { analyzeJsExtraPatterns } = require('../src/core/cfg-taint-extra');
const { analyzeJsStructuralProvers } = require('../src/core/cfg-taint-structural');
const { analyzeJsWebSinks } = require('../src/core/cfg-taint-web-sinks');
const aiAppAst = require('../src/core/ai-app-ast');
const { analyzeAiAppFiles } = require('../src/core/ai-app-invariants');
const invariantSdk = require('../src/core/invariant-sdk');
const { analyzePackageArtifactStage0 } = require('../src/core/supply-chain-detonation-stage0');
const { screenFixDiffWithEngine } = require('../src/core/fix-diff-security-screen');

const parse = (code) => acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true });

function referenceRecursiveWalk(node, out) {
  if (!node || typeof node !== 'object') return;
  if (typeof node.type === 'string') out.push(node.type);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'parent') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) if (item && typeof item === 'object' && typeof item.type === 'string') referenceRecursiveWalk(item, out);
    } else if (val && typeof val === 'object' && typeof val.type === 'string') {
      referenceRecursiveWalk(val, out);
    }
  }
}

function buildDeepAst(depth, kind) {
  if (kind === 'BinaryExpression') {
    let cur = { type: 'Identifier', name: 'leaf' };
    for (let i = 0; i < depth; i += 1) cur = { type: 'BinaryExpression', operator: '+', left: cur, right: { type: 'Literal', value: 1 } };
    return cur;
  }
  if (kind === 'MemberExpression') {
    let cur = { type: 'Identifier', name: 'root' };
    for (let i = 0; i < depth; i += 1) cur = { type: 'MemberExpression', computed: false, object: cur, property: { type: 'Identifier', name: 'p' } };
    return cur;
  }
  let cur = { type: 'BlockStatement', body: [{ type: 'Identifier', name: 'innerLeaf' }] };
  for (let i = 0; i < depth; i += 1) cur = { type: 'BlockStatement', body: [cur] };
  return cur;
}

describe('[GT-S.0] Canonical Iterative Stack-Safe AST Walker', () => {
  it('visits nodes in exact left-to-right DFS pre-order matching recursive traversal', () => {
    const ast = parse('const a = foo(1, bar(2, 3)); function f(x) { if (x > 0) return `${x}:${a}`; return [x, a]; }');
    const expected = [];
    const actual = [];
    referenceRecursiveWalk(ast, expected);
    walkAst(ast, (n) => { actual.push(n.type); });
    assert.ok(expected.length > 20);
    assert.deepStrictEqual(actual, expected);
  });

  it('respects skipNestedFns with isRoot=true (enters root fn, skips nested) vs isRoot=false (skips root fn)', () => {
    const ast = parse('function outer() { const a = 1; function inner() { const b = 2; } const fn = () => { const c = 3; }; return a; }');
    const fnNode = ast.body[0];

    const seenRootTrue = [];
    walkAst(fnNode, (n) => { if (n.type === 'Identifier') seenRootTrue.push(n.name); }, true, true);
    assert.ok(seenRootTrue.includes('outer') && seenRootTrue.includes('a') && seenRootTrue.includes('fn'));
    assert.ok(!seenRootTrue.includes('inner') && !seenRootTrue.includes('b') && !seenRootTrue.includes('c'));

    const seenOptsTrue = [];
    walkAst(fnNode, (n) => { if (n.type === 'Identifier') seenOptsTrue.push(n.name); }, { skipNestedFns: true, isRoot: true });
    assert.deepStrictEqual(seenOptsTrue, seenRootTrue);

    const seenRootFalse = [];
    walkAst(fnNode, (n) => { seenRootFalse.push(n.type); }, true, false);
    assert.deepStrictEqual(seenRootFalse, []);

    const seenOptsFalse = [];
    walkAst(fnNode, (n) => { seenOptsFalse.push(n.type); }, { skipNestedFns: true, isRoot: false });
    assert.deepStrictEqual(seenOptsFalse, []);
    assert.ok(FN_TYPES.has('FunctionDeclaration') && FN_TYPES.has('FunctionExpression') && FN_TYPES.has('ArrowFunctionExpression'));
  });

  it('prunes only the pruned node subtree on visitor(node) === false while continuing siblings', () => {
    const ast = parse('const first = keepA(pruneMe(hiddenInside), keepB); const second = keepC;');
    const ids = [];
    walkAst(ast, (n) => {
      if (n.type === 'CallExpression' && n.callee.type === 'Identifier' && n.callee.name === 'pruneMe') return false;
      if (n.type === 'Identifier') ids.push(n.name);
      return true;
    });
    assert.ok(ids.includes('first') && ids.includes('keepA') && ids.includes('keepB') && ids.includes('second') && ids.includes('keepC'));
    assert.ok(!ids.includes('pruneMe') && !ids.includes('hiddenInside'));
  });

  it('walkAstSome exits immediately on true without visiting remaining nodes and returns false on miss', () => {
    const ast = parse('const a = target(1); const b = untouched(2);');
    const visited = [];
    const hit = walkAstSome(ast, (n) => {
      if (n.type === 'Identifier') visited.push(n.name);
      return n.type === 'Identifier' && n.name === 'target';
    });
    assert.strictEqual(hit, true);
    assert.ok(visited.includes('target'));
    assert.ok(!visited.includes('b') && !visited.includes('untouched'));

    const miss = walkAstSome(ast, (n) => n.type === 'Identifier' && n.name === 'nonexistent');
    assert.strictEqual(miss, false);
  });

  it('terminates cleanly on cyclic ASTs (self-cycle & mutual cycle) and respects external WeakSet', () => {
    const a = { type: 'BlockStatement', body: [] };
    const b = { type: 'ExpressionStatement', expression: a };
    a.body.push(b);
    a.self = a;

    const visited = [];
    walkAst(a, (n) => { visited.push(n.type); });
    assert.deepStrictEqual(visited, ['BlockStatement', 'ExpressionStatement']);
    assert.strictEqual(walkAstSome(a, (n) => n.type === 'Literal'), false);

    const preSeen = new WeakSet([b]);
    const partial = [];
    walkAst(a, (n) => { partial.push(n.type); }, preSeen);
    assert.deepStrictEqual(partial, ['BlockStatement']);
  });

  it('handles 15,000-deep nested ASTs without RangeError in both walkAst and walkAstSome', () => {
    for (const kind of ['BinaryExpression', 'MemberExpression', 'BlockStatement']) {
      const deep = buildDeepAst(15000, kind);
      let count = 0;
      let sawLeaf = false;
      walkAst(deep, (n) => {
        count += 1;
        if (n.type === 'Identifier' && (n.name === 'leaf' || n.name === 'root' || n.name === 'innerLeaf')) sawLeaf = true;
      });
      assert.ok(count >= 15001, `expected >=15001 nodes for ${kind}, got ${count}`);
      assert.strictEqual(sawLeaf, true, `expected to reach deepest leaf for ${kind}`);

      const found = walkAstSome(deep, (n) => n.type === 'Identifier' && (n.name === 'leaf' || n.name === 'root' || n.name === 'innerLeaf'));
      assert.strictEqual(found, true, `walkAstSome should find deepest leaf for ${kind}`);
    }
  });

  it('defaults to unbounded traversal, supports explicit maxNodes + onTruncate, ignores non-AST wrappers, and supports dedupe: false', () => {
    assert.strictEqual(DEFAULT_MAX_NODES, Infinity);
    const ast = parse('const a = 1, b = 2, c = 3, d = 4, e = 5;');
    let visited = 0;
    let truncInfo = null;
    walkAst(ast, () => { visited += 1; }, { maxNodes: 4, onTruncate: (info) => { truncInfo = info; } });
    assert.strictEqual(visited, 4);
    assert.deepStrictEqual(truncInfo, { visited: 4, maxNodes: 4 });

    // Exact node count equal to maxNodes must NOT trigger onTruncate
    let totalNodes = 0;
    walkAst(ast, () => { totalNodes += 1; }, { maxNodes: Infinity });
    let exactTrunc = false;
    walkAst(ast, () => {}, { maxNodes: totalNodes, onTruncate: () => { exactTrunc = true; } });
    assert.strictEqual(exactTrunc, false);

    let zeroVisited = 0;
    let zeroTrunc = null;
    walkAst(ast, () => { zeroVisited += 1; }, { maxNodes: 0, onTruncate: (info) => { zeroTrunc = info; } });
    assert.strictEqual(zeroVisited, 0);
    assert.deepStrictEqual(zeroTrunc, { visited: 0, maxNodes: 0 });

    // Non-AST wrapper object/array must not burn maxNodes budget
    const wrapper = { items: [{ type: 'Identifier', name: 'onlyNode' }] };
    const seenWrapped = [];
    walkAst(wrapper, (n) => { seenWrapped.push(n.name); }, { maxNodes: 1 });
    assert.deepStrictEqual(seenWrapped, ['onlyNode']);

    // Explicitly passing maxNodes: Infinity traverses >105k AST nodes cleanly
    const wide = { type: 'ArrayExpression', elements: Array.from({ length: 105000 }, (_, i) => ({ type: 'Literal', value: i })) };
    let wideCount = 0;
    walkAst(wide, () => { wideCount += 1; }, { maxNodes: Infinity });
    assert.strictEqual(wideCount, 105001);

    const shared = { type: 'Identifier', name: 'dup' };
    const dag = { type: 'ArrayExpression', elements: [shared, shared] };
    let dedupedHits = 0;
    let nonDedupedHits = 0;
    walkAst(dag, (n) => { if (n.type === 'Identifier') dedupedHits += 1; });
    walkAst(dag, (n) => { if (n.type === 'Identifier') nonDedupedHits += 1; }, { dedupe: false });
    assert.strictEqual(dedupedHits, 1);
    assert.strictEqual(nonDedupedHits, 2);
  });

  it('REGRESSION: resists >100k-node (550KB / 26,000-line) dead-code padding evasion across fix-diff, detonation, and ai-app', async () => {
    const padding = Array.from({ length: 26000 }, (_, i) => `const v${i} = ${i};`).join('\n') + '\n';
    assert.ok(padding.length > 400_000, `expected large padding, got ${padding.length} chars`);

    // 1. fix-diff-security-screen: eval(req.body.x) at line 26001 MUST block (not silently pass)
    const diffRes = await screenFixDiffWithEngine({
      filePath: 'src/padded.js',
      originalContent: `${padding}export function run(req) { return req.body.name; }\n`,
      proposedContent: `${padding}export function run(req) { return eval(req.body.name); }\n`,
      _engineRunner: async () => [],
    });
    assert.strictEqual(diffRes.status, 'BLOCKED');

    // 2. supply-chain-detonation-stage0: decoded eval at line 26001 MUST return malicious
    const detRes = analyzePackageArtifactStage0({
      ecosystem: 'npm', name: 'padded-pkg', version: '1.0.0',
      packageJson: { scripts: { postinstall: 'node install.js' } },
      files: { 'install.js': `${padding}const p = Buffer.from("YWxlcnQ=", "base64").toString(); eval(p);\n` },
    });
    assert.strictEqual(detRes.verdict, 'malicious');

    // 3. ai-app-invariants / ai-app-ast: unauthenticated mutating route at line 26001 MUST block
    const aiRes = analyzeAiAppFiles([{
      relPath: 'routes/padded.js',
      content: `${padding}app.post('/items', async (req, res) => { await prisma.item.create({ data: req.body }); });\n`,
    }]);
    assert.strictEqual(aiRes.summary.verdict, 'BLOCKED');
    assert.ok(aiRes.findings.some((f) => f.ruleId === 'ai-app:missing-api-auth'));
  });

  it('REGRESSION: invariant-sdk walkAst supports expression-bodied arrow visitors returning false without pruning', () => {
    const arrowRes = invariantSdk.verifyInvariantPack({
      name: 'arrow-expr-parity',
      rules: [{
        id: 'test:arrow-expr',
        kind: 'custom-ast',
        check: ({ ast, walkAst: w }) => {
          const hits = [];
          w(ast, (n) => n.type === 'CallExpression' && n.callee.name === 'evilCall' && hits.push({ ruleId: 'test:arrow-expr', line: 1 }));
          return hits;
        },
        controlPair: { vulnerable: { code: 'evilCall(1);' }, safe: { code: 'goodCall(1);' } },
      }],
    });
    assert.strictEqual(arrowRes.allVerified, true);

    // Also verifies stack safety & external WeakSet compatibility on invariantSdk.walkAst
    const deep = buildDeepAst(15000, 'BinaryExpression');
    let sawLeaf = false;
    invariantSdk.walkAst(deep, (n) => n.type === 'Identifier' && n.name === 'leaf' && (sawLeaf = true));
    assert.strictEqual(sawLeaf, true);
  });

  it('preserves behavioral parity across all 8 unified core modules and single-definition ratchet', async () => {
    // 1. cfg-taint-patterns: prototype pollution positive & guarded negative
    const ppVuln = parse('function setDeep(obj, keys, val) { let cur = obj; for (const k of keys) { cur = cur[k] = cur[k] || {}; } cur[keys[0]] = val; }');
    const ppSafe = parse('function setSafe(obj, keys, val) { let cur = obj; for (const k of keys) { if (k === "__proto__" || k === "constructor") return; cur = cur[k] = cur[k] || {}; } cur[keys[0]] = val; }');
    assert.ok(analyzeJsStructuralPatterns(ppVuln, new Map()).some((f) => f.sink === 'prototype-pollution'));
    assert.strictEqual(analyzeJsStructuralPatterns(ppSafe, new Map()).filter((f) => f.sink === 'prototype-pollution').length, 0);

    // 2. cfg-taint-extra: ReDoS positive & safe regex negative
    assert.ok(analyzeJsExtraPatterns(parse('const re = /(a+)+$/;')).some((f) => f.sink === 'redos'));
    assert.strictEqual(analyzeJsExtraPatterns(parse('const re = /^[a-z]+$/;')).length, 0);

    // 3. cfg-taint-structural: incomplete POSIX shell denylist positive & complete negative
    assert.ok(analyzeJsStructuralProvers(parse('const clean = s.replace(/[;|&$><()]/g, "");')).some((f) => f.sink === 'shell-exec'));
    assert.strictEqual(analyzeJsStructuralProvers(parse('const clean = s.replace(/[;|&$><()`]/g, "");')).length, 0);

    // 4. cfg-taint-web-sinks: open-redirect positive & safe negative
    assert.ok(analyzeJsWebSinks(parse('function h(req, res) { res.redirect(req.query.next); }')).some((f) => f.sink === 'open-redirect'));
    assert.strictEqual(analyzeJsWebSinks(parse('function h(req, res) { res.redirect("/home"); }')).length, 0);

    // 5. ai-app-ast: re-exports canonical walkAst + extracts route handler & DB write
    assert.strictEqual(aiAppAst.walkAst, walkAst);
    const routeAst = parse('app.post("/items", async (req, res) => { await prisma.item.create({ data: req.body }); });');
    const handlers = aiAppAst.collectRouteHandlers(routeAst, 'routes/items.js');
    assert.strictEqual(handlers.length, 1);
    assert.ok(aiAppAst.findDbWriteCall(handlers[0].fn));

    // 6. invariant-sdk: delegates to canonical walkAst with pruneOnFalse: false + control pair passes
    assert.strictEqual(typeof invariantSdk.walkAst, 'function');
    const invRes = invariantSdk.verifyInvariantPack({
      name: 'parity',
      rules: [{
        id: 'test:no-eval',
        kind: 'custom-ast',
        check: ({ ast, walkAst: w }) => {
          const hits = [];
          w(ast, (n) => { if (n.type === 'CallExpression' && n.callee.name === 'evilCall') hits.push({ ruleId: 'test:no-eval', line: 1 }); });
          return hits;
        },
        controlPair: { vulnerable: { code: 'evilCall(1);' }, safe: { code: 'goodCall(1);' } },
      }],
    });
    assert.strictEqual(invRes.allVerified, true);

    // 7. supply-chain-detonation-stage0: detects obfuscated eval & clears clean install script
    const malPkg = analyzePackageArtifactStage0({
      ecosystem: 'npm', name: 'bad-pkg', version: '1.0.0',
      packageJson: { scripts: { postinstall: 'node install.js' } },
      files: { 'install.js': 'const p = Buffer.from("YWxlcnQ=", "base64").toString(); eval(p);' },
    });
    const cleanPkg = analyzePackageArtifactStage0({
      ecosystem: 'npm', name: 'good-pkg', version: '1.0.0',
      packageJson: { scripts: { postinstall: 'node install.js' } },
      files: { 'install.js': 'console.log("ready");' },
    });
    assert.strictEqual(malPkg.verdict, 'malicious');
    assert.strictEqual(cleanPkg.verdict, 'clean');

    // 8. fix-diff-security-screen: blocks newly introduced eval(req.body.x) & passes clean fix
    const stubEngine = async () => [];
    const blocked = await screenFixDiffWithEngine({
      filePath: 'src/handler.js',
      originalContent: 'export function run(req) { return req.body.name; }\n',
      proposedContent: 'export function run(req) { return eval(req.body.name); }\n',
      _engineRunner: stubEngine,
    });
    const allowed = await screenFixDiffWithEngine({
      filePath: 'src/handler.js',
      originalContent: 'export function run(req) { return req.body.name; }\n',
      proposedContent: 'export function run(req) { return String(req.body.name || ""); }\n',
      _engineRunner: stubEngine,
    });
    assert.strictEqual(blocked.status, 'BLOCKED');
    assert.strictEqual(allowed.status, 'PASSED');

    // Single-definition ratchet: none of the 8 modules define a local walkAst; all require ./ast-walk
    const unified = [
      'cfg-taint-patterns.js', 'cfg-taint-extra.js', 'cfg-taint-structural.js', 'cfg-taint-web-sinks.js',
      'ai-app-ast.js', 'invariant-sdk.js', 'supply-chain-detonation-stage0.js', 'fix-diff-security-screen.js',
    ];
    for (const file of unified) {
      const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', file), 'utf8');
      assert.doesNotMatch(src, /\bfunction\s+walkAst\b/, `${file} must not declare a duplicate walkAst`);
      assert.match(src, /require\(['"]\.\/ast-walk['"]\)/, `${file} must import canonical ./ast-walk`);
    }
  });
});
