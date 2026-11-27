'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');

const {
  extractImportedSymbols,
  evaluateAdvisoryReachability,
  buildCycloneDxVexBom,
  analyzeDirectoryReachability,
} = require('../src/core/vex-reachability');

describe('Core Symbol-Level SCA Reachability & CycloneDX 1.6 VEX Exporter', () => {
  it('positive control 1 (JS/TS): detects reachable ESM, CJS, namespace, and TS symbol calls with exact file:line', () => {
    const files = [
      {
        path: 'src/config.js',
        content: "import { merge as deepMerge } from 'demo-util';\nexport function combine(a, b) {\n  return deepMerge(a, b);\n}\n",
      },
      {
        path: 'src/render.ts',
        content: "import * as tpl from 'tpl-engine';\nexport function render(src: string): string {\n  return tpl.template(src);\n}\n",
      },
      {
        path: 'src/cjs-worker.cjs',
        content: "const { evaluate } = require('expr-eval');\nconst htmlPkg = require('tag-lib');\nconst Client = require('net-client');\nmodule.exports = (x) => [evaluate(x), htmlPkg.html`<p>${x}</p>`, new Client(x)];\n",
      },
    ];
    const advisories = [
      { id: 'CVE-2026-1001', packageName: 'demo-util', version: '1.2.0', ecosystem: 'npm', affectedSymbols: ['merge'], severity: 'high', description: 'Prototype pollution in merge()' },
      { id: 'CVE-2026-1002', packageName: 'tpl-engine', version: '2.0.1', ecosystem: 'npm', affectedSymbols: ['template'], severity: 'critical', description: 'Code injection in template()' },
      { id: 'CVE-2026-1003', packageName: 'expr-eval', version: '0.9.4', ecosystem: 'npm', affectedSymbols: ['evaluate'], severity: 'high' },
      { id: 'CVE-2026-1004', packageName: 'tag-lib', version: '1.0.0', ecosystem: 'npm', affectedSymbols: ['html'], severity: 'medium' },
      { id: 'CVE-2026-1005', packageName: 'net-client', version: '1.0.0', ecosystem: 'npm', affectedSymbols: ['default'], severity: 'high' },
    ];

    const res = evaluateAdvisoryReachability(files, advisories);
    assert.strictEqual(res.status, 'checked');
    assert.strictEqual(res.verdict, 'BLOCKED');
    assert.strictEqual(res.summary.exploitable, 5);

    const f1 = res.findings.find((f) => f.id === 'CVE-2026-1001');
    assert.strictEqual(f1.vexState, 'exploitable');
    assert.strictEqual(f1.verdict, 'BLOCKED');
    assert.deepStrictEqual(f1.callSites, [{ file: 'src/config.js', line: 3, symbol: 'merge' }]);

    const f2 = res.findings.find((f) => f.id === 'CVE-2026-1002');
    assert.strictEqual(f2.vexState, 'exploitable');
    assert.deepStrictEqual(f2.callSites, [{ file: 'src/render.ts', line: 3, symbol: 'template' }]);

    const f3 = res.findings.find((f) => f.id === 'CVE-2026-1003');
    assert.strictEqual(f3.vexState, 'exploitable');
    assert.deepStrictEqual(f3.callSites, [{ file: 'src/cjs-worker.cjs', line: 4, symbol: 'evaluate' }]);

    const f4 = res.findings.find((f) => f.id === 'CVE-2026-1004');
    assert.deepStrictEqual(f4.callSites, [{ file: 'src/cjs-worker.cjs', line: 4, symbol: 'html' }]);

    const f5 = res.findings.find((f) => f.id === 'CVE-2026-1005');
    assert.deepStrictEqual(f5.callSites, [{ file: 'src/cjs-worker.cjs', line: 4, symbol: 'default' }]);
  });

  it('positive control 2 (Python & PHP): detects reachable Python from-import/module calls and PHP static/ctor calls', () => {
    const files = [
      {
        path: 'app/loader.py',
        content: 'from yaml import load\nimport lxml\ndef parse_cfg(raw):\n    doc = load(raw)\n    return lxml.etree(doc)\n',
      },
      {
        path: 'app/MailerController.php',
        content: '<?php\nuse Acme\\Mail\\Transport;\n$t = new Transport();\nTransport::sendRaw($payload);\n',
      },
    ];
    const advisories = [
      { id: 'CVE-2026-2001', packageName: 'PyYAML', version: '5.3.1', ecosystem: 'pypi', affectedSymbols: ['load'], severity: 'critical', description: 'Arbitrary code execution via yaml.load()' },
      { id: 'CVE-2026-2002', packageName: 'acme/mail', version: '3.1.0', ecosystem: 'packagist', affectedSymbols: ['sendRaw'], severity: 'high', description: 'Header injection in Transport::sendRaw()' },
    ];

    const res = evaluateAdvisoryReachability(files, advisories);
    assert.strictEqual(res.verdict, 'BLOCKED');

    const py = res.findings.find((f) => f.id === 'CVE-2026-2001');
    assert.strictEqual(py.vexState, 'exploitable');
    assert.strictEqual(py.verdict, 'BLOCKED');
    assert.deepStrictEqual(py.callSites, [{ file: 'app/loader.py', line: 4, symbol: 'load' }]);

    const php = res.findings.find((f) => f.id === 'CVE-2026-2002');
    assert.strictEqual(php.vexState, 'exploitable');
    assert.strictEqual(php.verdict, 'BLOCKED');
    assert.deepStrictEqual(php.callSites, [{ file: 'app/MailerController.php', line: 4, symbol: 'sendRaw' }]);
  });

  it('negative control 1 (imported package, unreachable symbol): emits not_affected / code_not_reachable (PASSED)', () => {
    const files = [{ path: 'src/pick-only.js', content: "import { pick } from 'demo-util';\nexport const safe = (obj) => pick(obj, ['x']);\n" }];
    const advisories = [{ id: 'CVE-2026-3001', packageName: 'demo-util', version: '1.2.0', ecosystem: 'npm', affectedSymbols: ['merge', 'template'], severity: 'high' }];

    const res = evaluateAdvisoryReachability(files, advisories);
    assert.strictEqual(res.verdict, 'PASSED');
    assert.strictEqual(res.summary.notAffected, 1);
    assert.strictEqual(res.findings[0].vexState, 'not_affected');
    assert.strictEqual(res.findings[0].justification, 'code_not_reachable');
    assert.strictEqual(res.findings[0].verdict, 'PASSED');
    assert.deepStrictEqual(res.findings[0].callSites, []);
  });

  it('negative control 2 (unused transitive/dev-only package): test-only or unimported packages are not_affected', () => {
    const files = [
      { path: 'src/app.js', content: 'export function health() { return { ok: true }; }\n' },
      { path: 'tests/helper.test.js', content: "import { merge } from 'dev-only-util';\nmerge({}, {});\n" },
    ];
    const advisories = [
      { id: 'CVE-2026-3002', packageName: 'dev-only-util', version: '0.4.0', ecosystem: 'npm', affectedSymbols: ['merge'], severity: 'high' },
      { id: 'CVE-2026-3003', packageName: 'transitive-unused', version: '2.1.0', ecosystem: 'npm', affectedSymbols: ['parse'], severity: 'medium' },
    ];

    const res = evaluateAdvisoryReachability(files, advisories);
    assert.strictEqual(res.verdict, 'PASSED');
    assert.strictEqual(res.skippedTestFiles, 1);
    for (const f of res.findings) {
      assert.strictEqual(f.vexState, 'not_affected');
      assert.strictEqual(f.justification, 'code_not_reachable');
      assert.strictEqual(f.verdict, 'PASSED');
    }
  });

  it('negative control 3 (comments & strings): comment/string mentions of merge() never trigger reachability', () => {
    const files = [
      {
        path: 'src/comments.js',
        content: "// import { merge } from 'demo-util';\n// merge(a, b);\n/* const { merge } = require('demo-util'); merge(x, y); */\nexport const doc = \"import { merge } from 'demo-util'; merge(a, b)\";\n",
      },
      { path: 'app/comments.py', content: '# from yaml import load\n# load(untrusted)\nNOTE = "from yaml import load; load(data)"\n' },
      { path: 'app/comments.php', content: '<?php\n// use Acme\\Mail\\Transport;\n// Transport::sendRaw($x);\n$s = "Transport::sendRaw($x)";\n' },
    ];
    const advisories = [
      { id: 'CVE-2026-4001', packageName: 'demo-util', ecosystem: 'npm', affectedSymbols: ['merge'], severity: 'high' },
      { id: 'CVE-2026-4002', packageName: 'yaml', ecosystem: 'pypi', affectedSymbols: ['load'], severity: 'critical' },
      { id: 'CVE-2026-4003', packageName: 'acme/mail', ecosystem: 'packagist', affectedSymbols: ['sendRaw'], severity: 'high' },
    ];

    const res = evaluateAdvisoryReachability(files, advisories);
    assert.strictEqual(res.verdict, 'PASSED');
    assert.strictEqual(res.summary.exploitable, 0);
    assert.strictEqual(res.summary.notAffected, 3);
    for (const f of res.findings) {
      assert.strictEqual(f.vexState, 'not_affected');
      assert.strictEqual(f.justification, 'code_not_reachable');
    }
  });

  it('honesty controls: emits ADVISORY (in_triage) when affectedSymbols is empty and NOT CHECKED when files are empty', () => {
    const triageRes = evaluateAdvisoryReachability(
      [{ path: 'src/index.js', content: "import pkg from 'opaque-lib';\nexport const x = pkg;\n" }],
      [{ id: 'CVE-2026-5001', packageName: 'opaque-lib', ecosystem: 'npm', affectedSymbols: [], severity: 'moderate' }],
    );
    assert.strictEqual(triageRes.verdict, 'ADVISORY');
    assert.strictEqual(triageRes.findings[0].vexState, 'in_triage');
    assert.strictEqual(triageRes.findings[0].verdict, 'ADVISORY');

    const emptyRes = evaluateAdvisoryReachability([], [
      { id: 'CVE-2026-5002', packageName: 'demo-util', ecosystem: 'npm', affectedSymbols: ['merge'], severity: 'high' },
    ]);
    assert.strictEqual(emptyRes.status, 'not_checked');
    assert.strictEqual(emptyRes.verdict, 'NOT CHECKED');
    assert.strictEqual(emptyRes.findings[0].verdict, 'NOT CHECKED');
    assert.strictEqual(extractImportedSymbols([]).status, 'not_checked');
  });

  describe('Directory scan & External Zero-Mock CycloneDX 1.6 VEX Validation', () => {
    it('generates a strict CycloneDX 1.6 VEX BOM and passes official cyclonedx validate v1_6', (t) => {
      const tmpDir = makeTempDir('gt-vex-cdx-');
      try {
        fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
        fs.mkdirSync(path.join(tmpDir, 'node_modules', 'demo-util'), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, 'src', 'app.js'), [
          "import { merge } from 'demo-util';",
          "import { pick } from 'safe-lib';",
          'export const out = merge(pick({ a: 1 }, ["a"]), { b: 2 });',
        ].join('\n'));
        fs.writeFileSync(path.join(tmpDir, 'node_modules', 'demo-util', 'index.js'), 'export function untouched() {}\n');

        const advisories = [
          { id: 'CVE-2026-9001', packageName: 'demo-util', version: '1.2.0', ecosystem: 'npm', affectedSymbols: ['merge'], severity: 'critical', description: 'Prototype pollution in merge()' },
          { id: 'CVE-2026-9002', packageName: 'safe-lib', version: '3.0.0', ecosystem: 'npm', affectedSymbols: ['execUnsafe'], severity: 'high', description: 'Command injection in execUnsafe()' },
          { id: 'CVE-2026-9003', packageName: 'unused-pkg', version: '0.1.0', ecosystem: 'npm', affectedSymbols: ['parse'], severity: 'medium' },
        ];

        const result = analyzeDirectoryReachability(tmpDir, advisories, {
          projectName: 'vex-fixture-app',
          timestamp: '2026-11-27T10:00:00Z',
        });
        assert.strictEqual(result.verdict, 'BLOCKED');
        assert.strictEqual(result.parsedFiles, 1);

        const bom = result.bom;
        assert.strictEqual(bom.bomFormat, 'CycloneDX');
        assert.strictEqual(bom.specVersion, '1.6');
        assert.match(bom.serialNumber, /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        assert.strictEqual(bom.version, 1);
        assert.strictEqual(bom.components.length, 3);
        assert.strictEqual(bom.vulnerabilities.length, 3);

        const vExploitable = bom.vulnerabilities.find((v) => v.id === 'CVE-2026-9001');
        assert.strictEqual(vExploitable.analysis.state, 'exploitable');
        assert.strictEqual('justification' in vExploitable.analysis, false);
        assert.match(vExploitable.analysis.detail, /src\/app\.js:3 \(merge\)/);

        const vNotAffected = bom.vulnerabilities.find((v) => v.id === 'CVE-2026-9002');
        assert.strictEqual(vNotAffected.analysis.state, 'not_affected');
        assert.strictEqual(vNotAffected.analysis.justification, 'code_not_reachable');

        const directBom = buildCycloneDxVexBom(result, { projectName: 'vex-fixture-app', timestamp: '2026-11-27T10:00:00Z' });
        assert.deepStrictEqual(directBom, bom);

        const vexFile = path.join(tmpDir, 'vex-bom.cdx.json');
        fs.writeFileSync(vexFile, JSON.stringify(bom, null, 2));

        let validated = false;
        const cdxEnv = { ...process.env, TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir };
        for (const bin of ['/opt/homebrew/bin/cyclonedx', 'cyclonedx']) {
          try {
            execFileSync(bin, ['validate', '--input-version', 'v1_6', '--fail-on-errors', '--input-file', vexFile], {
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'pipe'],
              env: cdxEnv,
            });
            validated = true;
            break;
          } catch (err) {
            if (err && err.code === 'ENOENT') continue;
            assert.fail(`cyclonedx v1_6 schema validation failed: ${err.stderr || err.stdout || err.message}`);
          }
        }
        if (!validated) t.skip('cyclonedx CLI binary not installed');
      } finally {
        removeTempDir(tmpDir);
      }
    });
  });
});
