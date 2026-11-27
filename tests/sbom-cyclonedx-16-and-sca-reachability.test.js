'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { buildCycloneDx, purlFor } = require('../src/core/sbom-cyclonedx');
const { buildSymbolReachabilityIndex, classifySymbolReachability } = require('../src/core/sca-reachability');

let tsCompiler = null;
try { tsCompiler = require('typescript'); } catch {
  try { tsCompiler = require('../website/node_modules/typescript'); } catch { tsCompiler = null; }
}

describe('CycloneDX 1.6 Multi-Ecosystem SBOM & Dependency Graph', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sbom16-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('builds a CycloneDX 1.6 dependency graph from package-lock.json v3 (root -> direct -> transitive)', () => {
    fs.writeFileSync(path.join(tmp, 'package-lock.json'), JSON.stringify({
      name: 'enterprise-api',
      lockfileVersion: 3,
      packages: {
        '': { name: 'enterprise-api', version: '1.0.0', dependencies: { express: '^4.19.0' } },
        'node_modules/express': { version: '4.19.2', dependencies: { qs: '6.12.0' } },
        'node_modules/qs': { version: '6.12.0' },
      },
    }));
    const r = buildCycloneDx(tmp);
    assert.strictEqual(r.status, 'generated');
    assert.strictEqual(r.bom.specVersion, '1.6');
    assert.deepStrictEqual(r.parsed, ['package-lock.json']);
    const rootDep = r.bom.dependencies.find((d) => d.ref === 'root');
    const expressDep = r.bom.dependencies.find((d) => d.ref === 'pkg:npm/express@4.19.2');
    assert.deepStrictEqual(rootDep.dependsOn, ['pkg:npm/express@4.19.2']);
    assert.deepStrictEqual(expressDep.dependsOn, ['pkg:npm/qs@6.12.0']);
  });

  it('parses pnpm-lock.yaml, yarn.lock, requirements.txt, poetry.lock, go.sum, and Cargo.lock into CycloneDX 1.6', () => {
    fs.writeFileSync(path.join(tmp, 'pnpm-lock.yaml'), [
      'lockfileVersion: 9.0',
      'packages:',
      "  'lodash@4.17.21':",
      '    resolution: {integrity: sha512-abc}',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(tmp, 'yarn.lock'), [
      '"axios@^1.7.0":',
      '  version "1.7.2"',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(tmp, 'requirements.txt'), [
      '# pinned python deps',
      'requests==2.32.3',
      'flask[async]==3.0.3',
      'unpinned-pkg>=1.0',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(tmp, 'poetry.lock'), [
      '[[package]]',
      'name = "urllib3"',
      'version = "2.2.2"',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(tmp, 'go.sum'), [
      'golang.org/x/crypto v0.25.0 h1:abc=',
      'golang.org/x/crypto v0.25.0/go.mod h1:def=',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(tmp, 'Cargo.lock'), [
      '[[package]]',
      'name = "serde"',
      'version = "1.0.204"',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(tmp, 'Pipfile.lock'), '{}');

    const r = buildCycloneDx(tmp);
    assert.strictEqual(r.status, 'generated');
    assert.strictEqual(r.bom.specVersion, '1.6');
    const purls = new Set(r.bom.components.map((c) => c.purl));
    assert.ok(purls.has('pkg:npm/lodash@4.17.21'));
    assert.ok(purls.has('pkg:npm/axios@1.7.2'));
    assert.ok(purls.has('pkg:pypi/requests@2.32.3'));
    assert.ok(purls.has('pkg:pypi/flask@3.0.3'));
    assert.ok(purls.has('pkg:pypi/urllib3@2.2.2'));
    assert.ok(purls.has('pkg:golang/golang.org/x/crypto@v0.25.0'));
    assert.ok(purls.has('pkg:cargo/serde@1.0.204'));
    // Still honestly lists unsupported Pipfile.lock under notChecked
    assert.deepStrictEqual(r.notChecked.map((n) => n.file), ['Pipfile.lock']);
    assert.strictEqual(purlFor('@scope/pkg', '1.0.0', 'npm'), 'pkg:npm/%40scope/pkg@1.0.0');
  });
});

describe('Symbol-Level AST SCA Reachability (src/core/sca-reachability.js)', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sca-sym-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  function write(rel, content) {
    const full = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }

  it('proves symbol_reachable for ESM named/default/namespace, CJS subpath require, and TypeScript calls', () => {
    write('src/render.js', [
      "import _ from 'lodash';",
      'export function render(tpl, data) {',
      '  return _.template(tpl)(data);',
      '}',
    ].join('\n'));
    write('src/merge.ts', [
      "import type { Dict } from 'type-only-pkg';",
      "import * as ld from 'deepmerge-ns';",
      'export function combine(a: Dict, b: Dict) {',
      '  return ld.merge(a, b);',
      '}',
    ].join('\n'));
    write('src/subpath.cjs', [
      "const set = require('lodash/set');",
      'module.exports = (o, k, v) => set(o, k, v);',
    ].join('\n'));
    write('src/safe-usage.js', [
      "import { debounce } from 'safe-util';",
      'export const run = debounce(() => {}, 100);',
    ].join('\n'));
    write('src/unused-import.js', [
      "import { dangerous } from 'dead-import-pkg';",
      'export const ok = 42;',
    ].join('\n'));
    write('tests/only-test.test.js', [
      "import { exploit } from 'test-only-pkg';",
      'exploit();',
    ].join('\n'));

    const idx = buildSymbolReachabilityIndex(tmp, { ts: tsCompiler });
    assert.strictEqual(idx.status, 'checked');
    assert.strictEqual(idx.parsedFiles, 5);

    // POSITIVE: _.template is imported AND invoked
    const lodashTpl = classifySymbolReachability('lodash', ['template'], idx);
    assert.strictEqual(lodashTpl.status, 'symbol_reachable');
    assert.strictEqual(lodashTpl.callSites[0].file, 'src/render.js');
    assert.strictEqual(lodashTpl.callSites[0].line, 3);

    // POSITIVE: subpath require('lodash/set') called directly
    const lodashSet = classifySymbolReachability('lodash', ['set'], idx);
    assert.strictEqual(lodashSet.status, 'symbol_reachable');
    assert.strictEqual(lodashSet.callSites[0].symbol, 'set');

    // POSITIVE: TypeScript namespace call ld.merge()
    const tsMerge = classifySymbolReachability('deepmerge-ns', ['merge'], idx);
    assert.strictEqual(tsMerge.status, 'symbol_reachable');
    assert.strictEqual(tsMerge.callSites[0].line, 4);

    // NEGATIVE CONTROL 1: package imported & called, but vulnerable symbol NOT called
    const safeUtil = classifySymbolReachability('safe-util', ['template', 'evalExpr'], idx);
    assert.strictEqual(safeUtil.status, 'imported_symbol_unused');

    // NEGATIVE CONTROL 2: imported in prod but never invoked
    const deadImport = classifySymbolReachability('dead-import-pkg', ['dangerous'], idx);
    assert.strictEqual(deadImport.status, 'imported_symbol_unused');
    const deadPkg = classifySymbolReachability('dead-import-pkg', [], idx);
    assert.strictEqual(deadPkg.status, 'imported_never_called');

    // NEGATIVE CONTROL 3: `import type` erased at compile time -> not_imported
    assert.strictEqual(classifySymbolReachability('type-only-pkg', ['Dict'], idx).status, 'not_imported');

    // NEGATIVE CONTROL 4: imported only in tests/ -> not_imported in prod
    assert.strictEqual(classifySymbolReachability('test-only-pkg', ['exploit'], idx).status, 'not_imported');
  });
});
