'use strict';

/** GT-F.131 control-pair tests: export-level npm reachability & Doctrine R9 (`not_reachable`). */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { extractProjectImports, classifyDependencyReachability, analyzeNpmReachability } = require('../src/core/dependency-reachability');

const REPO_ROOT = path.resolve(__dirname, '..');
const LODASH_VULN = Object.freeze({ packageName: 'lodash', advisoryId: 'GHSA-35jh-r3h4-6jhm', severity: 'high', affectedExports: ['template'] });
const PKG_JSON = JSON.stringify({ dependencies: { lodash: '4.17.15' } });

function makeRepo(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f131-reach-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

describe('GT-F.131 Control 1 — positive: repo importing affected export is reachable', () => {
  it('ESM named/aliased, CJS destructured/member, subpath, side-effect, dynamic, and default imports report reachable', (t) => {
    const cases = [
      ['src/a.mjs', "import { template as compile } from 'lodash'; export const r = (s) => compile(s)({});\n"],
      ['src/b.cjs', "const { template } = require('lodash'); module.exports = template;\n"],
      ['src/c.js', "const fn = require('lodash').template; module.exports = fn;\n"],
      ['src/d.js', "const tpl = require('lodash/template'); module.exports = tpl;\n"],
      ['src/e.mjs', "import tpl from 'lodash/template'; export default tpl;\n"],
      ['src/f.mjs', "import 'lodash';\n"],
      ['src/g.mjs', "export const load = () => import('lodash');\n"],
      ['src/h.mjs', "import _ from 'lodash'; export const f = (x) => _(x);\n"],
      ['src/i.cjs', "const _ = require('lodash'); module.exports = _;\n"],
    ];
    for (const [file, code] of cases) {
      const out = analyzeNpmReachability(makeRepo(t, { 'package.json': PKG_JSON, [file]: code }), [LODASH_VULN]);
      assert.deepEqual(out.counts, { reachable: 1, not_reachable: 0, not_checked: 0 });
      const [f] = out.findings;
      assert.equal(f.state, 'reachable', `expected reachable for ${file}`);
      assert.equal(f.passed, false);
      assert.equal(f.listed, true);
      assert.equal(f.blocking, true);
      assert.ok(f.locations.length >= 1);
    }
  });
});

describe('GT-F.131 Control 2 — quiet/not_reachable (Doctrine R9 fourth state)', () => {
  it('depends on lodash in package.json only or imports only safe export debounce -> not_reachable, passed=false, listed=true', (t) => {
    const cases = [
      ['src/none.js', 'export const add = (a, b) => a + b;\n', { 'tests/t.js': "require('lodash').template('x');\n" }],
      ['src/a.mjs', "import { debounce } from 'lodash'; export const d = debounce(() => {}, 10);\n"],
      ['src/b.cjs', "const { debounce } = require('lodash'); module.exports = debounce;\n"],
      ['src/c.js', "const d = require('lodash').debounce; module.exports = d;\n"],
      ['src/d.js', "const d = require('lodash/debounce'); d(() => {}, 10);\n"],
      ['src/e.ts', "import type { TemplateExecutor } from 'lodash';\nimport { debounce } from 'lodash';\nexport const d = debounce(() => 1, 10);\n"],
      ['src/f.js', "/* import { template } from 'lodash'; */\nconst s = \"require('lodash').template\";\nexport const ok = s.length;\n"],
    ];
    for (const [file, code, extra] of cases) {
      const out = analyzeNpmReachability(makeRepo(t, { 'package.json': PKG_JSON, [file]: code, ...(extra || {}) }), [LODASH_VULN]);
      assert.equal(out.unparsedFiles.length, 0, `unexpected unparsed in ${file}`);
      assert.deepEqual(out.counts, { reachable: 0, not_reachable: 1, not_checked: 0 });
      const [f] = out.findings;
      assert.equal(f.state, 'not_reachable', `expected not_reachable for ${file}`);
      assert.equal(f.passed, false, 'R9: not_reachable MUST NEVER wear a pass tick');
      assert.equal(f.listed, true, 'R9: not_reachable MUST stay listed');
      assert.equal(f.blocking, false);
      assert.ok(f.reason.length > 0);
    }
  });
});

describe('GT-F.131 Control 3 — namespace & variable member calls', () => {
  it('ESM namespace and CJS variable member calls distinguish affected template vs safe debounce', (t) => {
    const pairs = [
      [{ 'src/h.mjs': "import * as _ from 'lodash'; export const r = (x) => _.template(x);\n" }, { 'src/s.mjs': "import * as _ from 'lodash'; export const d = (fn) => _.debounce(fn, 50);\n" }],
      [{ 'src/h.cjs': "const p = require('lodash'); module.exports = (x) => p.template(x);\n" }, { 'src/s.cjs': "const p = require('lodash'); module.exports = (fn) => p.debounce(fn, 50);\n" }],
    ];
    for (const [hitFiles, safeFiles] of pairs) {
      const hit = analyzeNpmReachability(makeRepo(t, { 'package.json': PKG_JSON, ...hitFiles }), [LODASH_VULN]).findings[0];
      const safe = analyzeNpmReachability(makeRepo(t, { 'package.json': PKG_JSON, ...safeFiles }), [LODASH_VULN]).findings[0];
      assert.equal(hit.state, 'reachable');
      assert.equal(hit.passed, false);
      assert.equal(safe.state, 'not_reachable');
      assert.equal(safe.passed, false);
      assert.equal(safe.listed, true);
      assert.equal(safe.blocking, false);
    }
  });
});

describe('GT-F.131 Control 4 — three-state honesty (NOT CHECKED)', () => {
  it('non-npm ecosystem, missing/empty root, and unparsed files fail closed to not_checked', (t) => {
    const index = extractProjectImports(makeRepo(t, { 'src/index.js': 'export const ok = 1;\n' }));
    const pypi = classifyDependencyReachability({ packageName: 'urllib3', ecosystem: 'pypi', advisoryId: 'CVE-2023-45803' }, index);
    assert.equal(pypi.state, 'not_checked');
    assert.equal(pypi.passed, false);
    assert.equal(pypi.listed, true);
    assert.match(pypi.reason, /pypi/i);

    assert.equal(analyzeNpmReachability(path.join(os.tmpdir(), 'gt-f131-missing-xyz'), [LODASH_VULN]).findings[0].state, 'not_checked');
    assert.equal(analyzeNpmReachability(makeRepo(t, { 'package.json': PKG_JSON }), [LODASH_VULN]).findings[0].state, 'not_checked');

    const brokenRepo = makeRepo(t, {
      'package.json': JSON.stringify({ dependencies: { lodash: '4.17.15', minimatch: '3.0.4' } }),
      'src/good.js': "import { template } from 'lodash'; export const t = template;\n",
      'src/broken.js': 'function broken( { return ;;;\n',
    });
    const out = analyzeNpmReachability(brokenRepo, [LODASH_VULN, { packageName: 'minimatch', advisoryId: 'GHSA-f8q6-p94x-37v3', affectedExports: ['braceExpand'] }]);
    assert.equal(out.scannedFiles, 1);
    assert.equal(out.unparsedFiles.length, 1);
    assert.equal(out.unparsedFiles[0].file, 'src/broken.js');
    assert.equal(out.findings[0].state, 'reachable');
    assert.equal(out.findings[1].state, 'not_checked');
    assert.equal(out.findings[1].passed, false);
    assert.equal(out.findings[1].listed, true);
  });
});

describe('GT-F.131 Real-repo verification against GateTest repository', () => {
  it('analyzes GateTest src/ (0 unparsed) and REPO_ROOT honestly', () => {
    const advisories = [
      { packageName: 'acorn', advisoryId: 'TEST-ACORN', affectedExports: ['parse'] },
      { packageName: 'lodash', advisoryId: 'GHSA-35jh-r3h4-6jhm', affectedExports: ['template'] },
      { packageName: 'minimatch', advisoryId: 'GHSA-f8q6-p94x-37v3', affectedExports: ['braceExpand'] },
      { packageName: 'cross-spawn', advisoryId: 'CVE-2024-21538', affectedExports: ['sync'] },
    ];
    const srcOut = analyzeNpmReachability(path.join(REPO_ROOT, 'src'), advisories);
    assert.ok(srcOut.scannedFiles > 200);
    assert.equal(srcOut.unparsedFiles.length, 0);
    assert.deepEqual(srcOut.counts, { reachable: 1, not_reachable: 3, not_checked: 0 });
    const srcByPkg = Object.fromEntries(srcOut.findings.map((f) => [f.packageName, f]));
    assert.equal(srcByPkg.acorn.state, 'reachable');
    for (const pkg of ['lodash', 'minimatch', 'cross-spawn']) {
      assert.equal(srcByPkg[pkg].state, 'not_reachable');
      assert.equal(srcByPkg[pkg].passed, false);
      assert.equal(srcByPkg[pkg].listed, true);
    }
    const rootOut = analyzeNpmReachability(REPO_ROOT, advisories);
    assert.ok(rootOut.scannedFiles > 500);
    const rootByPkg = Object.fromEntries(rootOut.findings.map((f) => [f.packageName, f]));
    assert.equal(rootByPkg.acorn.state, 'reachable');
    const expectedUnused = rootOut.unparsedFiles.length > 0 ? 'not_checked' : 'not_reachable';
    for (const pkg of ['lodash', 'minimatch', 'cross-spawn']) {
      assert.equal(rootByPkg[pkg].state, expectedUnused);
      assert.equal(rootByPkg[pkg].passed, false);
      assert.equal(rootByPkg[pkg].listed, true);
    }
  });
});
