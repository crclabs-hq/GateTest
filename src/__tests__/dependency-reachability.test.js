'use strict';

const { describe, test, expect, afterEach } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  classifyAdvisories,
  gateSeverity,
  analyseProject,
  applyVex,
  vexForItem,
  collectImportedPackages,
  extractImports,
  buildSymbolReachabilityIndex,
} = require('../core/dependency-reachability');

const tmpDirs = [];

function makeProject(files) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dep-reach-')));
  tmpDirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return root;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function manifest(prod = [], dev = []) {
  return { prod: new Set(prod), dev: new Set(dev) };
}

function classifyOne(vuln, ctx = {}, name = 'pkg') {
  return classifyAdvisories({ vulnerabilities: { [name]: vuln } }, ctx)[0];
}

describe('extractImports', () => {
  test('reads require, import, dynamic import and export-from specifiers', () => {
    const src = [
      "const a = require('alpha');",
      "import b from 'beta';",
      "import 'gamma';",
      "const d = await import('delta');",
      "export * from 'epsilon';",
    ].join('\n');
    expect([...extractImports(src)].sort()).toEqual(['alpha', 'beta', 'delta', 'epsilon', 'gamma']);
  });

  test('reduces subpaths to the bare package name', () => {
    const src = "require('lodash/fp'); require('@scope/pkg/deep/path');";
    expect([...extractImports(src)].sort()).toEqual(['@scope/pkg', 'lodash']);
  });

  test('ignores relative, absolute, node: and # specifiers', () => {
    const src = "require('./a'); require('../b'); require('/c'); require('node:fs'); require('#internal');";
    expect(extractImports(src).size).toBe(0);
  });
});

describe('classifyAdvisories', () => {
  test('returns an empty list for a missing audit or no vulnerabilities', () => {
    expect(classifyAdvisories(null, {})).toEqual([]);
    expect(classifyAdvisories({}, {})).toEqual([]);
  });

  test('marks an imported production dependency reachable', () => {
    const item = classifyOne(
      { severity: 'HIGH', isDirect: true, range: '<2.0.0' },
      { manifest: manifest(['pkg']), imported: new Set(['pkg']) },
    );
    expect(item.class).toBe('reachable');
    expect(item.severity).toBe('high');
    expect(item.direct).toBe(true);
    expect(item.range).toBe('<2.0.0');
    expect(item.roots).toEqual(['pkg']);
  });

  test('marks a never-imported production dependency installed-unused', () => {
    const item = classifyOne({ severity: 'critical', isDirect: true }, { manifest: manifest(['pkg']) });
    expect(item.class).toBe('installed-unused');
  });

  test('marks a dependency dev-only even when it is imported', () => {
    const item = classifyOne(
      { severity: 'high', isDirect: true },
      { manifest: manifest([], ['pkg']), imported: new Set(['pkg']) },
    );
    expect(item.class).toBe('dev-only');
    expect(item.reason).toContain('devDependencies');
  });

  test('follows effects to the direct root of a transitive dependency', () => {
    const audit = {
      vulnerabilities: {
        qs: { severity: 'high', effects: ['express'] },
        express: { severity: 'high', isDirect: true, effects: [] },
      },
    };
    const items = classifyAdvisories(audit, { manifest: manifest(['express']), imported: new Set(['express']) });
    const qs = items.find((i) => i.name === 'qs');
    expect(qs.roots).toEqual(['express']);
    expect(qs.class).toBe('reachable');
    expect(qs.reason).toContain('via express');
  });

  test('is not dev-only when any root is a production dependency', () => {
    const audit = { vulnerabilities: { shared: { severity: 'high', effects: ['app-dep', 'build-dep'] } } };
    const [item] = classifyAdvisories(audit, { manifest: manifest(['app-dep'], ['build-dep']) });
    expect(item.class).toBe('installed-unused');
    expect(item.roots.sort()).toEqual(['app-dep', 'build-dep']);
  });

  test('terminates on a cyclic effects chain', () => {
    const audit = { vulnerabilities: { a: { effects: ['b'] }, b: { effects: ['a'] } } };
    const items = classifyAdvisories(audit, { manifest: manifest() });
    expect(items.map((i) => i.class)).toEqual(['installed-unused', 'installed-unused']);
  });

  test('workspace membership takes precedence over other classes', () => {
    const item = classifyOne(
      { severity: 'critical', isDirect: true },
      { manifest: manifest([], ['pkg']), imported: new Set(['pkg']), workspaces: new Set(['pkg']) },
    );
    expect(item.class).toBe('workspace');
  });

  test('defaults severity, fixAvailable, direct and range', () => {
    const item = classifyOne({});
    expect(item.severity).toBe('info');
    expect(item.fixAvailable).toBe(false);
    expect(item.direct).toBe(false);
    expect(item.range).toBeNull();
    expect(item.affectedSymbols).toEqual([]);
  });

  test('preserves a fixAvailable object', () => {
    const fix = { name: 'pkg', version: '3.0.0' };
    expect(classifyOne({ fixAvailable: fix }).fixAvailable).toEqual(fix);
  });

  test('takes affected symbols from the advisory first, then the context, dropping non-strings', () => {
    const ctx = { affectedSymbols: { pkg: ['fromContext'] } };
    expect(classifyOne({ affectedSymbols: ['own', '', 7, null] }, ctx).affectedSymbols).toEqual(['own']);
    expect(classifyOne({}, ctx).affectedSymbols).toEqual(['fromContext']);
  });
});

describe('gateSeverity', () => {
  const cases = [
    ['reachable', 'critical', 'error'],
    ['reachable', 'high', 'error'],
    ['reachable', 'moderate', 'warning'],
    ['not-affected', 'critical', 'warning'],
    ['not-affected', 'low', 'info'],
    ['installed-unused', 'high', 'warning'],
    ['installed-unused', 'low', 'info'],
    ['workspace', 'critical', 'warning'],
    ['workspace', 'moderate', 'info'],
    ['dev-only', 'critical', 'info'],
  ];

  for (const [cls, severity, expected] of cases) {
    test(`${cls} ${severity} gates as ${expected}`, () => {
      expect(gateSeverity({ class: cls, severity })).toBe(expected);
    });
  }
});

describe('VEX state', () => {
  function projectIndex(source) {
    const root = makeProject({
      'package.json': JSON.stringify({ name: 'app', dependencies: { lodash: '4.0.0' } }),
      'src/index.js': source,
    });
    return buildSymbolReachabilityIndex(root, {});
  }

  function item(overrides = {}) {
    return { name: 'lodash', severity: 'high', class: 'reachable', affectedSymbols: ['template'], reason: 'imported from production source', ...overrides };
  }

  test('workspace advisories are not_checked', () => {
    expect(vexForItem(item({ class: 'workspace' }), null).state).toBe('not_checked');
  });

  test('dev-only advisories are not_affected with the class reason as evidence', () => {
    const vex = vexForItem(item({ class: 'dev-only', reason: 'dev tooling' }), null);
    expect(vex).toEqual({ state: 'not_affected', evidence: 'dev tooling' });
  });

  test('a missing index never yields not_affected or a demotion', () => {
    const [result] = applyVex([item()], null);
    expect(result.vex.state).toBe('not_checked');
    expect(result.class).toBe('reachable');
    expect(gateSeverity(result)).toBe('error');
  });

  test('a called vulnerable symbol is affected and keeps blocking', () => {
    const index = projectIndex("const { template } = require('lodash');\ntemplate('x');\n");
    const [result] = applyVex([item()], index);
    expect(result.vex.state).toBe('affected');
    expect(result.vex.callSites.length).toBeLessThanOrEqual(5);
    expect(result.class).toBe('reachable');
  });

  test('an uncalled vulnerable symbol demotes a reachable item', () => {
    const index = projectIndex("const { map } = require('lodash');\nmap([1], (x) => x);\n");
    const [result] = applyVex([item()], index);
    expect(result.vex.state).toBe('not_affected');
    expect(result.class).toBe('not-affected');
    expect(result.importClass).toBe('reachable');
    expect(result.reason).toContain('VEX not_affected');
    expect(gateSeverity(result)).toBe('warning');
  });

  test('a never-imported installed-unused package is not_affected', () => {
    const index = projectIndex('module.exports = 1;\n');
    expect(vexForItem(item({ class: 'installed-unused' }), index).state).toBe('not_affected');
  });

  test('a not-imported package that is reachable through a root stays not_checked', () => {
    const index = projectIndex('module.exports = 1;\n');
    const [result] = applyVex([item({ name: 'qs', affectedSymbols: [] })], index);
    expect(result.vex.state).toBe('not_checked');
    expect(result.class).toBe('reachable');
  });
});

describe('collectImportedPackages', () => {
  test('collects from shipped source and single-file components only', () => {
    const root = makeProject({
      'package.json': JSON.stringify({ name: 'app' }),
      'src/index.js': "// require('commented-out')\nrequire('lodash/fp');\nrequire('@scope/pkg/sub');\n",
      'src/App.vue': "<script>\nimport x from 'vue-dep';\n</script>\n",
      'src/index.test.js': "require('test-only');\n",
      'scripts/build.js': "require('script-only');\n",
      'vitest.config.coverage.mts': "import x from 'config-only';\n",
    });
    const imported = collectImportedPackages(root);
    expect(imported.has('lodash')).toBe(true);
    expect(imported.has('@scope/pkg')).toBe(true);
    expect(imported.has('vue-dep')).toBe(true);
    expect(imported.has('commented-out')).toBe(false);
    expect(imported.has('test-only')).toBe(false);
    expect(imported.has('script-only')).toBe(false);
    expect(imported.has('config-only')).toBe(false);
  });
});

describe('analyseProject', () => {
  test('classifies, applies VEX and counts each class', () => {
    const root = makeProject({
      'package.json': JSON.stringify({
        name: 'app',
        dependencies: { lodash: '4.0.0', 'left-pad': '1.0.0' },
        devDependencies: { jest: '29.0.0' },
      }),
      'src/index.js': "const { map } = require('lodash');\nmap([1], (x) => x);\n",
    });
    const audit = {
      vulnerabilities: {
        lodash: { severity: 'high', isDirect: true },
        'left-pad': { severity: 'high', isDirect: true },
        jest: { severity: 'critical', isDirect: true },
      },
    };
    const result = analyseProject(audit, root, { affectedSymbols: { lodash: ['template'] } });
    const byName = Object.fromEntries(result.items.map((i) => [i.name, i]));

    expect(byName.lodash.class).toBe('not-affected');
    expect(byName['left-pad'].class).toBe('installed-unused');
    expect(byName.jest.class).toBe('dev-only');
    expect(result.counts).toEqual({ reachable: 0, 'installed-unused': 1, 'dev-only': 1, workspace: 0, 'not-affected': 1 });
    expect(result.manifest.prod.has('lodash')).toBe(true);
    expect(result.imported.has('lodash')).toBe(true);
  });
});
