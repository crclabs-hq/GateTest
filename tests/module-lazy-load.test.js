'use strict';
/**
 * GT-F.106: built-in modules load on first use. The registry lists all of them
 * from names alone, describes them from a generated manifest, and a one-module
 * run requires only that module's file.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const MODULES_DIR = path.join(ROOT, 'src', 'modules') + path.sep;
const { ModuleRegistry, BUILT_IN_MODULES } = require('../src/core/registry');
const { build } = require('../scripts/generate-module-manifest');
const manifest = require('../src/core/module-manifest');
// One definition: the registry table (tests/module-count-sync.test.js ties it to the site).
const MODULE_COUNT = Object.keys(BUILT_IN_MODULES).length;

const loadedModuleFiles = () => Object.keys(require.cache).filter((f) => f.startsWith(MODULES_DIR));

test('loadBuiltIn lists every module and requires none of their files', () => {
  const before = new Set(loadedModuleFiles());
  const registry = new ModuleRegistry().loadBuiltIn();
  assert.strictEqual(registry.list().length, Object.keys(BUILT_IN_MODULES).length);
  assert.strictEqual(registry.list().length, MODULE_COUNT);
  assert.deepStrictEqual(loadedModuleFiles().filter((f) => !before.has(f)), []);
});

test('every registry entry resolves to a loadable module with a name and run()', () => {
  const registry = new ModuleRegistry().loadBuiltIn();
  for (const name of registry.list()) {
    const mod = registry.get(name);
    assert.ok(mod, `module "${name}" did not load`);
    assert.strictEqual(typeof mod.run, 'function', `module "${name}" has no run()`);
  }
  assert.strictEqual(registry.getAll().size, MODULE_COUNT);
});

test('the manifest is current and describe() matches the instance (control: a stale copy is detected)', () => {
  const onDisk = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'module-manifest.js'), 'utf8');
  assert.strictEqual(onDisk, build(), 'run node scripts/generate-module-manifest.js');
  const registry = new ModuleRegistry().loadBuiltIn();
  for (const name of registry.list()) {
    assert.strictEqual(registry.describe(name), registry.get(name).description || '', name);
  }
  assert.notStrictEqual(onDisk.replace('Syntax & Compilation Checks', 'changed'), build());
  assert.strictEqual(manifest.syntax, 'Syntax & Compilation Checks');
});

test('an unknown name is undefined and does not throw', () => {
  const registry = new ModuleRegistry().loadBuiltIn();
  assert.strictEqual(registry.get('noSuchModule'), undefined);
  assert.strictEqual(registry.describe('noSuchModule'), '');
});

test('a one-module run requires only that module file (control: all-module load requires them all)', () => {
  const script = `
    const { GateTest } = require(${JSON.stringify(path.join(ROOT, 'src', 'index.js'))});
    const g = new GateTest(${JSON.stringify(ROOT)}, { silent: true });
    g.init();
    const idle = Object.keys(require.cache).filter((f) => f.startsWith(${JSON.stringify(MODULES_DIR)})).length;
    g.registry.get('syntax');
    const one = Object.keys(require.cache).filter((f) => f.startsWith(${JSON.stringify(MODULES_DIR)}))
      .map((f) => require('path').basename(f));
    g.registry.getAll();
    const all = Object.keys(require.cache).filter((f) => f.startsWith(${JSON.stringify(MODULES_DIR)})).length;
    process.stdout.write(JSON.stringify({ idle, one, all }));
  `;
  const out = JSON.parse(execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, GATETEST_NO_TELEMETRY: '1' }, encoding: 'utf8',
  }));
  assert.strictEqual(out.idle, 0, 'init() must not load module files');
  assert.ok(out.one.includes('syntax.js'));
  assert.ok(out.one.length < 8, `one module pulled ${out.one.length} module files: ${out.one.join(', ')}`);
  assert.ok(out.all >= MODULE_COUNT, `getAll must load every module, got ${out.all}`);
});

test('GateTest.runModule runs the module and loads no unrelated module file', () => {
  const { makeTempDir } = require('./helpers/tmp-dir');
  const dir = makeTempDir('gt-lazy-');
  fs.writeFileSync(path.join(dir, 'a.js'), 'module.exports = 1;\n');
  const script = `
    const { GateTest } = require(${JSON.stringify(path.join(ROOT, 'src', 'index.js'))});
    (async () => {
      const g = new GateTest(${JSON.stringify(dir)}, { silent: true });
      g.init();
      const summary = await g.runModule('syntax');
      const loaded = Object.keys(require.cache).filter((f) => f.startsWith(${JSON.stringify(MODULES_DIR)}))
        .map((f) => require('path').basename(f));
      process.stdout.write(JSON.stringify({ ran: summary.results.map((r) => r.module), loaded }));
    })();
  `;
  const out = JSON.parse(execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, GATETEST_NO_TELEMETRY: '1', GATETEST_NO_ARTIFACTS: '1' }, encoding: 'utf8',
  }));
  assert.deepStrictEqual(out.ran, ['syntax']);
  assert.ok(out.loaded.includes('syntax.js'));
  assert.ok(out.loaded.length < 8, `loaded ${out.loaded.length}: ${out.loaded.join(', ')}`);
});

test('GT-F.151: the generator rebuilds a deleted manifest from nothing, byte-identical to the committed one', () => {
  const { makeTempDir } = require('./helpers/tmp-dir');
  const tree = makeTempDir('gt-manifest-boot-');
  fs.cpSync(path.join(ROOT, 'src'), path.join(tree, 'src'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'lib'), path.join(tree, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(tree, 'scripts'));
  fs.copyFileSync(path.join(ROOT, 'scripts', 'generate-module-manifest.js'), path.join(tree, 'scripts', 'generate-module-manifest.js'));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(tree, 'node_modules'), 'dir');
  const copy = path.join(tree, 'src', 'core', 'module-manifest.js');
  fs.rmSync(copy);
  // Control: the tree really has no manifest, so the run below proves the bootstrap.
  assert.strictEqual(fs.existsSync(copy), false);
  execFileSync(process.execPath, [path.join(tree, 'scripts', 'generate-module-manifest.js')], { encoding: 'utf8', timeout: 50000 });
  assert.strictEqual(fs.readFileSync(copy, 'utf8'), fs.readFileSync(path.join(ROOT, 'src', 'core', 'module-manifest.js'), 'utf8'));
});

test('GT-F.151 control: only a missing manifest is tolerated; a missing module the manifest itself requires still throws', () => {
  const { makeTempDir } = require('./helpers/tmp-dir');
  const tree = makeTempDir('gt-manifest-dep-');
  fs.cpSync(path.join(ROOT, 'src'), path.join(tree, 'src'), { recursive: true });
  fs.writeFileSync(path.join(tree, 'src', 'core', 'module-manifest.js'), "'use strict';\nrequire('gatetest-no-such-package-xyz');\nmodule.exports = {};\n");
  const registry = path.join(tree, 'src', 'core', 'registry.js');
  assert.throws(
    () => execFileSync(process.execPath, ['-e', `require(${JSON.stringify(registry)})`], { encoding: 'utf8', stdio: 'pipe', timeout: 30000 }),
    (e) => /gatetest-no-such-package-xyz/.test(String(e.stderr)),
  );
  fs.rmSync(path.join(tree, 'src', 'core', 'module-manifest.js'));
  execFileSync(process.execPath, ['-e', `require(${JSON.stringify(registry)})`], { encoding: 'utf8', timeout: 30000 });
});
