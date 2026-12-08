'use strict';

/**
 * Control-pair regression tests for GT-F.145 Wave C:
 * Wiring canonical `src/core/ts-strip-sourcemap.js` into
 * `src/core/sca-reachability.js` and `src/core/vex-reachability.js`.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { ParseIndex } = require('../src/core/parse-index');
const { buildSymbolReachabilityIndex, classifySymbolReachability } = require('../src/core/sca-reachability');
const { extractImportedSymbols, evaluateAdvisoryReachability, analyzeDirectoryReachability } = require('../src/core/vex-reachability');

const TS_PRELUDE = [
  'enum DeployMode { Strict = "strict", Relaxed = "relaxed" }',
  'namespace RuntimeCfg { export const tag = "prod"; }',
  'class ServiceBox {',
  '  constructor(private readonly cfg: string, public mode: DeployMode) {}',
  '}',
];

function writeProject(files) {
  const dir = makeTempDir('gt-f145-reach-');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

describe('[GT-F.145 Wave C] sca-reachability — TS enum/namespace/param-props + SourceMap remapping', () => {
  it('POSITIVE CONTROL: parses TS enum/namespace/param-props + .cts CJS and remaps import & call lines with delta=0', () => {
    const tsLines = [
      ...TS_PRELUDE,
      "import type { OnlyType } from 'type-only-pkg';",
      "import { template } from 'lodash';",
      'export function render(input: string, _t?: OnlyType): string {',
      '  const box = new ServiceBox(RuntimeCfg.tag, DeployMode.Strict);',
      '  return template(input)({ box });',
      '}',
    ];
    const ctsLines = [
      ...TS_PRELUDE,
      "const { merge } = require('demo-util');",
      'export function combine(a: Record<string, unknown>, b: Record<string, unknown>) {',
      '  const box = new ServiceBox(RuntimeCfg.tag, DeployMode.Relaxed);',
      '  return merge(a, b, box);',
      '}',
    ];
    const expectedImportLine = tsLines.findIndex((l) => l.includes("from 'lodash'")) + 1;
    const expectedCallLine = tsLines.findIndex((l) => l.includes('template(input)')) + 1;
    const expectedCtsImportLine = ctsLines.findIndex((l) => l.includes("require('demo-util')")) + 1;
    const expectedCtsCallLine = ctsLines.findIndex((l) => l.includes('merge(a, b')) + 1;

    const dir = writeProject({ 'src/render.ts': tsLines.join('\n'), 'src/combine.cts': ctsLines.join('\n') });
    try {
      for (const opts of [{}, { parseIndex: new ParseIndex(dir) }]) {
        const idx = buildSymbolReachabilityIndex(dir, opts);
        assert.strictEqual(idx.status, 'checked');
        assert.strictEqual(idx.parsedFiles, 2);
        assert.strictEqual(idx.notCheckedFiles.length, 0);

        const lodashPkg = idx.packages.get('lodash');
        assert.ok(lodashPkg);
        assert.strictEqual(lodashPkg.imports[0].line, expectedImportLine);

        const tplReach = classifySymbolReachability('lodash', ['template'], idx);
        assert.strictEqual(tplReach.status, 'symbol_reachable');
        assert.strictEqual(tplReach.callSites[0].file, 'src/render.ts');
        assert.strictEqual(tplReach.callSites[0].line, expectedCallLine);

        const utilPkg = idx.packages.get('demo-util');
        assert.ok(utilPkg);
        assert.strictEqual(utilPkg.imports[0].line, expectedCtsImportLine);

        const mergeReach = classifySymbolReachability('demo-util', ['merge'], idx);
        assert.strictEqual(mergeReach.status, 'symbol_reachable');
        assert.strictEqual(mergeReach.callSites[0].file, 'src/combine.cts');
        assert.strictEqual(mergeReach.callSites[0].line, expectedCtsCallLine);

        assert.strictEqual(classifySymbolReachability('type-only-pkg', ['OnlyType'], idx).status, 'not_imported');
      }
    } finally {
      removeTempDir(dir);
    }
  });

  it('NEGATIVE CONTROL: clean TS with enum/param-props without vulnerable package/symbol stays unparsed=0 and unreachable', () => {
    const cleanTs = [
      ...TS_PRELUDE,
      "import { debounce } from 'lodash';",
      'export const run = (label: string) => {',
      '  const box = new ServiceBox(label, DeployMode.Strict);',
      '  return debounce(() => box.mode, 50);',
      '};',
    ].join('\n');
    const dir = writeProject({ 'src/clean.ts': cleanTs });
    try {
      const idx = buildSymbolReachabilityIndex(dir);
      assert.strictEqual(idx.status, 'checked');
      assert.strictEqual(idx.parsedFiles, 1);
      assert.strictEqual(idx.notCheckedFiles.length, 0);
      assert.strictEqual(classifySymbolReachability('lodash', ['template'], idx).status, 'imported_symbol_unused');
      assert.strictEqual(classifySymbolReachability('unused-vuln-pkg', ['exec'], idx).status, 'not_imported');
    } finally {
      removeTempDir(dir);
    }
  });

  it('FAIL-CLOSED HONESTY CONTROL: broken syntax fails closed as not_checked (never claims not_imported over unparsed files)', () => {
    const soloDir = writeProject({ 'src/broken.ts': 'function ( {\n' });
    const mixedDir = writeProject({
      'src/clean.ts': [...TS_PRELUDE, "import { template } from 'lodash';", 'export const out = template("hi");'].join('\n'),
      'src/broken.ts': 'function ( {\n',
    });
    try {
      const soloIdx = buildSymbolReachabilityIndex(soloDir);
      assert.strictEqual(soloIdx.status, 'not_checked');
      assert.strictEqual(soloIdx.parsedFiles, 0);
      assert.strictEqual(soloIdx.notCheckedFiles.length, 1);
      assert.strictEqual(classifySymbolReachability('lodash', ['template'], soloIdx).status, 'not_checked');

      const mixedIdx = buildSymbolReachabilityIndex(mixedDir);
      assert.strictEqual(mixedIdx.parsedFiles, 1);
      assert.strictEqual(mixedIdx.notCheckedFiles.length, 1);
      assert.strictEqual(classifySymbolReachability('lodash', ['template'], mixedIdx).status, 'symbol_reachable');
      assert.strictEqual(classifySymbolReachability('unseen-pkg', ['boom'], mixedIdx).status, 'not_checked');
      assert.strictEqual(classifySymbolReachability('lodash', ['merge'], mixedIdx).status, 'not_checked');

      const tsStubIdx = buildSymbolReachabilityIndex(soloDir, {
        parseIndex: { parse: () => ({ ok: true, dialect: 'typescript', ast: {} }) },
      });
      assert.strictEqual(tsStubIdx.status, 'not_checked');
      assert.strictEqual(tsStubIdx.parsedFiles, 0);
      assert.strictEqual(tsStubIdx.notCheckedFiles[0].reason, 'parser_unavailable');
      assert.strictEqual(classifySymbolReachability('lodash', ['template'], tsStubIdx).status, 'not_checked');

      const unknownDialectIdx = buildSymbolReachabilityIndex(soloDir, {
        parseIndex: { parse: () => ({ ok: true, dialect: 'unknown', ast: {} }) },
      });
      assert.strictEqual(unknownDialectIdx.status, 'not_checked');
      assert.strictEqual(unknownDialectIdx.parsedFiles, 0);
      assert.strictEqual(unknownDialectIdx.notCheckedFiles[0].reason, 'unsupported_dialect');
    } finally {
      removeTempDir(soloDir);
      removeTempDir(mixedDir);
    }
  });

  it('PURE JS FAST PATH: .js/.cjs/.mjs parse cleanly with exact line numbers', () => {
    const dir = writeProject({
      'src/app.js': "import { template } from 'lodash';\nexport const fn = (x) => template(x);\n",
      'src/worker.cjs': "const { merge } = require('demo-util');\nmodule.exports = (a, b) => merge(a, b);\n",
    });
    try {
      const idx = buildSymbolReachabilityIndex(dir);
      assert.strictEqual(idx.status, 'checked');
      assert.strictEqual(idx.parsedFiles, 2);
      assert.strictEqual(idx.notCheckedFiles.length, 0);
      assert.strictEqual(classifySymbolReachability('lodash', ['template'], idx).callSites[0].line, 2);
      assert.strictEqual(classifySymbolReachability('demo-util', ['merge'], idx).callSites[0].line, 2);
    } finally {
      removeTempDir(dir);
    }
  });
});

describe('[GT-F.145 Wave C] vex-reachability — TS enum/namespace/param-props + SourceMap remapping', () => {
  const VULN_TPL = { id: 'CVE-2026-8101', packageName: 'tpl-engine', version: '2.0.0', ecosystem: 'npm', affectedSymbols: ['template'], severity: 'critical' };
  const VULN_UTIL = { id: 'CVE-2026-8102', packageName: 'demo-util', version: '1.0.0', ecosystem: 'npm', affectedSymbols: ['merge'], severity: 'high' };

  it('POSITIVE CONTROL: parses TS enum/namespace/param-props (+ BOM & uppercase .TS) and reports exact delta=0 original line', () => {
    const tsLines = [
      '\uFEFF' + TS_PRELUDE[0],
      ...TS_PRELUDE.slice(1),
      "import * as tpl from 'tpl-engine';",
      'export function render(src: string): string {',
      '  const box = new ServiceBox(RuntimeCfg.tag, DeployMode.Strict);',
      '  return tpl.template(src + box.mode);',
      '}',
    ];
    const expectedImportLine = tsLines.findIndex((l) => l.includes("from 'tpl-engine'")) + 1;
    const expectedCallLine = tsLines.findIndex((l) => l.includes('tpl.template(')) + 1;

    const files = [{ path: 'src/render.TS', content: tsLines.join('\n') }];
    const extracted = extractImportedSymbols(files);
    assert.strictEqual(extracted.status, 'checked');
    assert.strictEqual(extracted.parsedFiles, 1);
    assert.strictEqual(extracted.notChecked.length, 0);
    assert.strictEqual(extracted.packages.get('tpl-engine').imports[0].line, expectedImportLine);

    const res = evaluateAdvisoryReachability(files, [VULN_TPL]);
    assert.strictEqual(res.status, 'checked');
    assert.strictEqual(res.verdict, 'BLOCKED');
    assert.strictEqual(res.notChecked.length, 0);
    assert.strictEqual(res.summary.exploitable, 1);
    assert.strictEqual(res.findings[0].vexState, 'exploitable');
    assert.strictEqual(res.findings[0].verdict, 'BLOCKED');
    assert.deepStrictEqual(res.findings[0].callSites, [{ file: 'src/render.TS', line: expectedCallLine, symbol: 'template' }]);
    assert.ok(res.findings[0].detail.includes(`src/render.TS:${expectedCallLine} (template)`));

    const dir = writeProject({ 'src/render.ts': tsLines.join('\n') });
    try {
      const dirRes = analyzeDirectoryReachability(dir, [VULN_TPL], { projectName: 'ts-vex-app', timestamp: '2026-12-08T00:00:00Z' });
      assert.strictEqual(dirRes.verdict, 'BLOCKED');
      assert.strictEqual(dirRes.notChecked.length, 0);
      assert.strictEqual(dirRes.bom.vulnerabilities[0].analysis.state, 'exploitable');
      assert.ok(dirRes.bom.vulnerabilities[0].analysis.detail.includes(`src/render.ts:${expectedCallLine} (template)`));
    } finally {
      removeTempDir(dir);
    }
  });

  it('NEGATIVE CONTROL: clean TS with enum/param-props without vulnerable import/call -> unparsed=0 and not_affected', () => {
    const cleanTs = [
      ...TS_PRELUDE,
      "import { pick } from 'demo-util';",
      'export function safe(obj: Record<string, unknown>) {',
      '  const box = new ServiceBox(RuntimeCfg.tag, DeployMode.Relaxed);',
      '  return pick(obj, [box.mode]);',
      '}',
    ].join('\n');
    const res = evaluateAdvisoryReachability([{ path: 'src/clean.ts', content: cleanTs }], [VULN_TPL, VULN_UTIL]);
    assert.strictEqual(res.status, 'checked');
    assert.strictEqual(res.verdict, 'PASSED');
    assert.strictEqual(res.parsedFiles, 1);
    assert.strictEqual(res.notChecked.length, 0);
    assert.strictEqual(res.summary.notAffected, 2);
    for (const f of res.findings) {
      assert.strictEqual(f.vexState, 'not_affected');
      assert.strictEqual(f.justification, 'code_not_reachable');
      assert.strictEqual(f.verdict, 'PASSED');
    }
  });

  it('FAIL-CLOSED HONESTY CONTROL: broken TS/JS syntax fails closed as NOT CHECKED and never emits false not_affected', () => {
    for (const brokenFile of [{ path: 'src/broken.ts', content: 'function ( {\n' }, { path: 'src/broken.js', content: 'function ( {\n' }]) {
      const solo = evaluateAdvisoryReachability([brokenFile], [VULN_TPL]);
      assert.strictEqual(solo.status, 'not_checked');
      assert.strictEqual(solo.verdict, 'NOT CHECKED');
      assert.strictEqual(solo.parsedFiles, 0);
      assert.strictEqual(solo.notChecked.length, 1);
      assert.strictEqual(solo.findings[0].verdict, 'NOT CHECKED');
      assert.strictEqual(solo.findings[0].vexState, 'in_triage');
    }

    const cleanWithTpl = [...TS_PRELUDE, "import * as tpl from 'tpl-engine';", 'export const x = tpl.template("ok");'].join('\n');
    const mixed = evaluateAdvisoryReachability(
      [{ path: 'src/good.ts', content: cleanWithTpl }, { path: 'src/broken.ts', content: 'function ( {\n' }],
      [VULN_TPL, VULN_UTIL],
    );
    assert.strictEqual(mixed.parsedFiles, 1);
    assert.strictEqual(mixed.notChecked.length, 1);
    assert.strictEqual(mixed.verdict, 'BLOCKED');
    const fTpl = mixed.findings.find((f) => f.id === VULN_TPL.id);
    const fUtil = mixed.findings.find((f) => f.id === VULN_UTIL.id);
    assert.strictEqual(fTpl.vexState, 'exploitable');
    assert.strictEqual(fTpl.verdict, 'BLOCKED');
    assert.strictEqual(fUtil.verdict, 'NOT CHECKED');
    assert.strictEqual(fUtil.vexState, 'in_triage');
    assert.strictEqual(mixed.summary.notAffected, 0);
    assert.strictEqual(mixed.summary.notChecked, 1);

    const mixedNoHit = evaluateAdvisoryReachability(
      [{ path: 'src/good.ts', content: [...TS_PRELUDE, 'export const ok = 1;'].join('\n') }, { path: 'src/broken.ts', content: 'function ( {\n' }],
      [VULN_UTIL],
    );
    assert.strictEqual(mixedNoHit.verdict, 'NOT CHECKED');
    assert.strictEqual(mixedNoHit.findings[0].verdict, 'NOT CHECKED');
    assert.strictEqual(mixedNoHit.findings[0].vexState, 'in_triage');

    const emptyAdvWithUnparsed = evaluateAdvisoryReachability(
      [{ path: 'src/good.ts', content: [...TS_PRELUDE, 'export const ok = 1;'].join('\n') }, { path: 'src/broken.ts', content: 'function ( {\n' }],
      [],
    );
    assert.strictEqual(emptyAdvWithUnparsed.verdict, 'NOT CHECKED');
    assert.strictEqual(emptyAdvWithUnparsed.notChecked.length, 1);

    const dir = writeProject({
      'src/good.ts': [...TS_PRELUDE, 'export const ok = 1;'].join('\n'),
      'src/broken.ts': 'function ( {\n',
    });
    try {
      const dirRes = analyzeDirectoryReachability(dir, [], { projectName: 'partial-unparsed', timestamp: '2026-12-08T00:00:00Z' });
      assert.strictEqual(dirRes.verdict, 'NOT CHECKED');
      const verdictProp = dirRes.bom.metadata.properties.find((p) => p.name === 'gatetest:vex:verdict');
      assert.strictEqual(verdictProp && verdictProp.value, 'NOT CHECKED');
    } finally {
      removeTempDir(dir);
    }
  });
});
