'use strict';

/**
 * GT-F.327 Control-Pair Tests:
 * Shipped compiled-tarball consumer paths:
 *   1. plugins/claude-code/lib/engine.js (`isEngineRoot`, `load`, `runQuickSuite`)
 *   2. integrations/vscode/extension.js (`activate` default `lspCommand` resolution)
 *
 * Proves:
 *   - Positive compiled-only control (ONLY `dist/`, zero `bin/` and zero `src/`)
 *   - Source checkout control (ONLY `bin/` + `src/`, zero `dist/`, plus real repo checkout)
 *   - Negative fail-closed controls (empty dir, missing exports in `dist/index.js`)
 */

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const engine = require('../plugins/claude-code/lib/engine');
const vscodeExt = require('../integrations/vscode/extension');

const ROOT = path.resolve(__dirname, '..');
const EXT_SRC_PATH = path.join(ROOT, 'integrations', 'vscode', 'extension.js');

const createdDirs = [];
function mkTmp(prefix = 'gt-f327-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  createdDirs.push(dir);
  return dir;
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

function createMockVsCodeApi(configuredLspCommand) {
  const collection = { set() {}, delete() {}, dispose() {} };
  return {
    workspace: {
      getConfiguration: () => ({
        get: (key) => (key === 'lspCommand' ? configuredLspCommand : key === 'airgap' ? true : undefined),
      }),
      onDidOpenTextDocument: () => ({ dispose() {} }),
      onDidChangeTextDocument: () => ({ dispose() {} }),
      onDidCloseTextDocument: () => ({ dispose() {} }),
    },
    languages: { createDiagnosticCollection: () => collection },
    commands: { registerCommand: () => ({ dispose() {} }) },
    window: { showInformationMessage: () => {} },
    Uri: { parse: (u) => ({ toString: () => String(u) }) },
    Range: class Range {},
    Diagnostic: class Diagnostic {},
    DiagnosticSeverity: { Error: 0, Warning: 1 },
  };
}

function waitForFile(filePath, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (fs.existsSync(filePath)) {
        const text = fs.readFileSync(filePath, 'utf8');
        if (text.length > 0) return resolve(text);
      }
      if (Date.now() > deadline) return reject(new Error(`Timed out waiting for ${filePath}`));
      setTimeout(tick, 25);
    };
    tick();
  });
}

after(() => {
  for (const dir of createdDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('GT-F.327: compiled-tarball consumer paths (Claude Code plugin + VS Code LSP)', () => {
  it('positive compiled-only control: dist-only package (zero bin/, zero src/) works end-to-end', async () => {
    const pkgRoot = mkTmp('gt-f327-compiled-');
    const projectRoot = mkTmp('gt-f327-proj-');
    const lspMarker = path.join(pkgRoot, 'lsp-invoked.txt');

    writeFile(pkgRoot, 'package.json', JSON.stringify({ name: '@gatetest/cli', version: '9.9.9-compiled', main: 'dist/index.js' }));

    // Compiled dist/index.js exporting loadInternalModule for the two internal engine modules
    writeFile(pkgRoot, 'dist/index.js', `'use strict';
const INTERNAL = {
  'src/modules/fake-fix-detector.js': {
    judgeDiffPatterns(diff) { return { source: 'compiled-dist', diffLen: String(diff || '').length }; },
  },
  'src/core/diff-base.js': {
    resolveDiffBase(dir) { return { source: 'compiled-dist', base: 'HEAD', dir }; },
  },
};
module.exports = {
  loadInternalModule(rel) {
    const key = String(rel).replace(/\\\\/g, '/');
    if (Object.prototype.hasOwnProperty.call(INTERNAL, key)) return INTERNAL[key];
    throw new Error('Unknown internal module: ' + key);
  },
};
`);

    // Compiled dist/gatetest.js emitting a JSON report proving dist/gatetest.js ran
    writeFile(pkgRoot, 'dist/gatetest.js', `'use strict';
const args = process.argv.slice(2);
const fileIdx = args.indexOf('--file');
const targetFile = fileIdx >= 0 ? args[fileIdx + 1] : '';
process.stdout.write(JSON.stringify({
  issues: [
    { module: 'secrets', ruleId: 'secrets:compiled-probe', file: targetFile, line: 4, blocking: true, message: 'invoked dist/gatetest.js' },
  ],
}));
`);

    // Compiled dist/gatetest-lsp.js recording invocation when spawned by extension.js
    writeFile(pkgRoot, 'dist/gatetest-lsp.js', `'use strict';
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(lspMarker)}, 'compiled-lsp-spawned');
process.stdin.resume();
`);

    // Copy integrations/vscode/extension.js into the compiled package root (still ZERO bin/ and ZERO src/)
    const extCopyPath = writeFile(pkgRoot, 'integrations/vscode/extension.js', fs.readFileSync(EXT_SRC_PATH, 'utf8'));
    assert.strictEqual(fs.existsSync(path.join(pkgRoot, 'bin')), false, 'compiled package must have ZERO bin/');
    assert.strictEqual(fs.existsSync(path.join(pkgRoot, 'src')), false, 'compiled package must have ZERO src/');

    // 1. engine.isEngineRoot + locate
    assert.strictEqual(engine.isEngineRoot(pkgRoot), true);
    const located = engine.locate({ env: { GATETEST_ENGINE_ROOT: pkgRoot }, cwd: projectRoot, pluginRoot: projectRoot });
    assert.deepStrictEqual(located, { root: pkgRoot, source: 'GATETEST_ENGINE_ROOT' });

    // 2. engine.load uses dist/index.js loadInternalModule with empty missing[]
    const loaded = engine.load(pkgRoot);
    assert.deepStrictEqual(loaded.missing, []);
    assert.strictEqual(typeof loaded.judgeDiffPatterns, 'function');
    assert.strictEqual(typeof loaded.resolveDiffBase, 'function');
    assert.deepStrictEqual(loaded.judgeDiffPatterns('abc'), { source: 'compiled-dist', diffLen: 3 });
    assert.deepStrictEqual(loaded.resolveDiffBase(projectRoot), { source: 'compiled-dist', base: 'HEAD', dir: projectRoot });

    // 3. engine.runQuickSuite executes dist/gatetest.js
    const suite = engine.runQuickSuite({ root: pkgRoot, projectRoot, files: ['src/app.js'], timeoutMs: 10000 });
    assert.strictEqual(suite.status, 'ok');
    assert.strictEqual(suite.total, 1);
    assert.strictEqual(suite.blocking.length, 1);
    assert.strictEqual(suite.blocking[0].ruleId, 'secrets:compiled-probe');
    assert.strictEqual(suite.blocking[0].message, 'invoked dist/gatetest.js');

    // 4. integrations/vscode/extension.js resolves and spawns dist/gatetest-lsp.js
    delete require.cache[require.resolve(extCopyPath)];
    const copiedExt = require(extCopyPath);
    const expectedLsp = path.join(pkgRoot, 'dist', 'gatetest-lsp.js');
    assert.strictEqual(copiedExt.resolveDefaultLspCommand(), expectedLsp);

    const state = copiedExt.activate({ subscriptions: [] }, createMockVsCodeApi(undefined));
    try {
      assert.strictEqual(state.active, true);
      assert.strictEqual(state.lspCommand, expectedLsp);
      const markerText = await waitForFile(lspMarker);
      assert.strictEqual(markerText, 'compiled-lsp-spawned');
    } finally {
      copiedExt.deactivate();
      delete require.cache[require.resolve(extCopyPath)];
    }
  });

  it('source checkout control: bin/ + src/ checkout (no dist/) continues to work identically', () => {
    const srcRoot = mkTmp('gt-f327-source-');
    const projectRoot = mkTmp('gt-f327-src-proj-');

    writeFile(srcRoot, 'package.json', JSON.stringify({ name: '@gatetest/cli', version: '9.9.9-source', main: 'src/index.js' }));
    writeFile(srcRoot, 'src/modules/fake-fix-detector.js', `'use strict';
module.exports = { judgeDiffPatterns(diff) { return { source: 'source-checkout', diff }; } };
`);
    writeFile(srcRoot, 'src/core/diff-base.js', `'use strict';
module.exports = { resolveDiffBase(dir) { return { source: 'source-checkout', dir }; } };
`);
    writeFile(srcRoot, 'bin/gatetest.js', `'use strict';
process.stdout.write(JSON.stringify({
  issues: [
    { module: 'syntax', ruleId: 'syntax:source-probe', file: 'index.js', line: 1, blocking: true, message: 'invoked bin/gatetest.js' },
  ],
}));
`);
    writeFile(srcRoot, 'bin/gatetest-lsp.js', `'use strict';\nprocess.stdin.resume();\n`);
    const extCopyPath = writeFile(srcRoot, 'integrations/vscode/extension.js', fs.readFileSync(EXT_SRC_PATH, 'utf8'));
    assert.strictEqual(fs.existsSync(path.join(srcRoot, 'dist')), false, 'source control must have ZERO dist/');

    // Synthetic source-only checkout checks
    assert.strictEqual(engine.isEngineRoot(srcRoot), true);
    const loaded = engine.load(srcRoot);
    assert.deepStrictEqual(loaded.missing, []);
    assert.deepStrictEqual(loaded.judgeDiffPatterns('x'), { source: 'source-checkout', diff: 'x' });
    assert.deepStrictEqual(loaded.resolveDiffBase(projectRoot), { source: 'source-checkout', dir: projectRoot });

    const suite = engine.runQuickSuite({ root: srcRoot, projectRoot, files: ['index.js'], timeoutMs: 10000 });
    assert.strictEqual(suite.status, 'ok');
    assert.strictEqual(suite.blocking.length, 1);
    assert.strictEqual(suite.blocking[0].message, 'invoked bin/gatetest.js');

    delete require.cache[require.resolve(extCopyPath)];
    const copiedExt = require(extCopyPath);
    assert.strictEqual(copiedExt.resolveDefaultLspCommand(), path.join(srcRoot, 'bin', 'gatetest-lsp.js'));
    delete require.cache[require.resolve(extCopyPath)];

    // Real repository source checkout checks (actual judgeDiffPatterns + resolveDiffBase + bin/gatetest-lsp.js fallback)
    assert.strictEqual(engine.isEngineRoot(ROOT), true);
    const realLoaded = engine.load(ROOT);
    assert.deepStrictEqual(realLoaded.missing, []);
    assert.strictEqual(typeof realLoaded.judgeDiffPatterns, 'function');
    assert.strictEqual(typeof realLoaded.resolveDiffBase, 'function');
    const expectedRepoLsp = fs.existsSync(path.join(ROOT, 'dist', 'gatetest-lsp.js'))
      ? path.join(ROOT, 'dist', 'gatetest-lsp.js')
      : path.join(ROOT, 'bin', 'gatetest-lsp.js');
    assert.strictEqual(vscodeExt.resolveDefaultLspCommand(), expectedRepoLsp);
  });

  it('negative fail-closed control: empty dir and partial dist/index.js never fail open', () => {
    // 1. Completely empty dir (neither dist/ nor bin/src/)
    const emptyDir = mkTmp('gt-f327-empty-');
    assert.strictEqual(engine.isEngineRoot(emptyDir), false);
    const emptyLoaded = engine.load(emptyDir);
    assert.strictEqual(emptyLoaded.judgeDiffPatterns, null);
    assert.strictEqual(emptyLoaded.resolveDiffBase, null);
    assert.deepStrictEqual(emptyLoaded.missing, ['judgeDiffPatterns', 'resolveDiffBase']);
    const emptySuite = engine.runQuickSuite({ root: emptyDir, projectRoot: emptyDir, files: ['a.js'], timeoutMs: 5000 });
    assert.strictEqual(emptySuite.status, 'failed');

    // 2. Package with matching name but no dist/gatetest.js and no bin/gatetest.js
    const manifestOnly = mkTmp('gt-f327-manifest-only-');
    writeFile(manifestOnly, 'package.json', JSON.stringify({ name: '@gatetest/cli', version: '9.9.9' }));
    assert.strictEqual(engine.isEngineRoot(manifestOnly), false);

    // 3. Compiled dir whose dist/index.js omits resolveDiffBase (partial failure must stay honest in missing[])
    const partialDir = mkTmp('gt-f327-partial-');
    writeFile(partialDir, 'package.json', JSON.stringify({ name: '@gatetest/cli', version: '9.9.9' }));
    writeFile(partialDir, 'dist/gatetest.js', `'use strict';\n`);
    writeFile(partialDir, 'dist/index.js', `'use strict';
module.exports = {
  loadInternalModule(rel) {
    if (rel === 'src/modules/fake-fix-detector.js') return { judgeDiffPatterns() { return []; } };
    return {};
  },
};
`);
    assert.strictEqual(engine.isEngineRoot(partialDir), true);
    const partialLoaded = engine.load(partialDir);
    assert.strictEqual(typeof partialLoaded.judgeDiffPatterns, 'function');
    assert.strictEqual(partialLoaded.resolveDiffBase, null);
    assert.deepStrictEqual(partialLoaded.missing, ['resolveDiffBase']);
  });
});
