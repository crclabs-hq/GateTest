'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { entitledEnv } = require('./helpers/entitled-env');

const ROOT = path.resolve(__dirname, '..');
const PACKAGER_SCRIPT = path.join(ROOT, 'scripts', 'package-sovereign-appliance.mjs');

function runPackager(args, cwd = ROOT) {
  return spawnSync(process.execPath, [PACKAGER_SCRIPT, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 45000,
  });
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Sovereign appliance bundle vendors the parsers the engine needs at runtime', () => {
  const { builtinModules } = require('node:module');
  const REQUIRE_RE = /require\(\s*(['"])([^'"\n]+)\1\s*\)/g;

  function buildBundle(tmp) {
    const out = path.join(tmp, 'bundle');
    const res = runPackager(['--out-dir', out, '--source-dir', ROOT, '--json']);
    assert.strictEqual(res.status, 0, `package failed:\n${res.stderr}\n${res.stdout}`);
    return { out, result: JSON.parse(res.stdout), manifest: JSON.parse(fs.readFileSync(path.join(out, 'release-manifest.json'), 'utf8')) };
  }

  // Static walk of literal require() calls from every bundled CLI; returns what cannot resolve inside the bundle.
  function unresolvedFromClis(bundle, manifest) {
    const unresolved = [];
    const seen = new Set();
    const bundled = new Set(manifest.files.map((f) => f.path));
    const walk = (rel) => {
      if (seen.has(rel) || !/\.(js|cjs)$/.test(rel)) return;
      seen.add(rel);
      const src = fs.readFileSync(path.join(bundle, ...rel.split('/')), 'utf8');
      for (const m of src.matchAll(REQUIRE_RE)) {
        const spec = m[2];
        if (spec.startsWith('node:') || builtinModules.includes(spec.split('/')[0])) continue;
        if (spec.startsWith('.')) {
          const base = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
          const hit = [base, `${base}.js`, `${base}.json`, `${base}/index.js`].find((c) => bundled.has(c));
          if (hit) walk(hit); else unresolved.push(`${rel} -> ${spec}`);
        } else {
          const pkg = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
          if (bundled.has(`node_modules/${pkg}/package.json`)) continue;
          // typescript is an allowed unresolved optional peer ONLY while the manifest records it as not bundled
          const rec = (manifest.vendoredPackages || []).find((p) => p.name === pkg);
          if (pkg === 'typescript' && rec && rec.vendored === false) continue;
          unresolved.push(`${rel} -> ${spec}`);
        }
      }
    };
    for (const bin of manifest.applianceCapabilities.includedBinaries) walk(bin);
    return { unresolved, visited: seen.size };
  }

  it('bundles acorn with its LICENSE and records every vendored parser in the manifest', () => {
    const tmp = makeTempDir('gt-vendor-parsers-');
    try {
      const { out, manifest } = buildBundle(tmp);
      const acorn = manifest.vendoredPackages.find((p) => p.name === 'acorn');
      assert.ok(acorn && acorn.vendored === true && /^\d+\.\d+\.\d+/.test(acorn.version) && acorn.license, 'acorn recorded as vendored');
      for (const f of ['node_modules/acorn/LICENSE', 'node_modules/acorn/dist/acorn.js', 'node_modules/acorn/package.json']) {
        assert.ok(manifest.files.some((e) => e.path === f), `${f} listed in the manifest`);
        assert.ok(fs.existsSync(path.join(out, f)), `${f} present in the bundle`);
      }
      const ts = manifest.vendoredPackages.find((p) => p.name === 'typescript');
      assert.ok(ts, 'typescript is always recorded');
      assert.strictEqual(ts.vendored, false, 'typescript is never bundled');
      assert.match(ts.reason, /not bundled/, 'an unbundled typescript states why');
      assert.ok(!fs.existsSync(path.join(out, 'node_modules', 'typescript')), 'no typescript in the bundle');
      assert.strictEqual(spawnSync(process.execPath, [PACKAGER_SCRIPT, '--verify', out, '--json'], { encoding: 'utf8', timeout: 45000 }).status, 0, 'vendored bundle still verifies');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('every bundled CLI require graph resolves inside the bundle, not only --help', () => {
    const tmp = makeTempDir('gt-vendor-graph-');
    try {
      const { manifest, out } = buildBundle(tmp);
      const { unresolved, visited } = unresolvedFromClis(out, manifest);
      assert.ok(visited > 50, `walk reached ${visited} files`);
      assert.deepStrictEqual(unresolved, []);
      // probe control: with acorn removed from the manifest the same walk must report it missing
      const stripped = { ...manifest, files: manifest.files.filter((f) => !f.path.startsWith('node_modules/acorn/')) };
      assert.ok(unresolvedFromClis(out, stripped).unresolved.some((u) => u.endsWith('-> acorn')), 'the probe sees a missing parser');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('the bundled gatetest-audit parses JS with the network blocked; without the vendored parser it reports parser_unavailable', () => {
    const tmp = makeTempDir('gt-vendor-run-');
    try {
      const { out } = buildBundle(tmp);
      const target = path.join(tmp, 'repo');
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, 'index.js'), "'use strict';\nconst a = 1;\nmodule.exports = { a };\n");
      const env = { ...process.env, HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', GATETEST_NO_TELEMETRY: '1', ...entitledEnv('tech-dd-license') };
      const audit = () => {
        const dir = path.join(tmp, `report-${Math.random().toString(36).slice(2)}`);
        spawnSync(process.execPath, [path.join(out, 'bin', 'gatetest-audit.js'), target, '--profile=tech-dd-license', '--format=json', `--out-dir=${dir}`], { env, encoding: 'utf8', timeout: 60000 });
        return JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8'));
      };
      const ok = audit();
      assert.ok(ok.summary.filesScanned > 0);
      assert.ok(!JSON.stringify(ok.notChecked).includes('parser_unavailable'), 'no parser_unavailable with the vendored parsers');
      fs.rmSync(path.join(out, 'node_modules', 'acorn'), { recursive: true });
      const broken = audit();
      assert.ok(JSON.stringify(broken.notChecked).includes('parser_unavailable'), 'control: removing acorn reproduces the defect');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('without typescript in the bundle a .ts/.tsx file is NOT CHECKED with a parser reason, never PASSED or a crash', () => {
    const tmp = makeTempDir('gt-vendor-ts-');
    try {
      const { out, manifest } = buildBundle(tmp);
      assert.ok(!fs.existsSync(path.join(out, 'node_modules', 'typescript')));
      const target = path.join(tmp, 'repo');
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, 'a.ts'), 'export const a: number = 1;\n');
      fs.writeFileSync(path.join(target, 'b.tsx'), 'export const B = () => <div />;\n');
      const env = { ...process.env, GATETEST_NO_TELEMETRY: '1', ...entitledEnv('tech-dd-license') };
      const dir = path.join(tmp, 'report-ts');
      const r = spawnSync(process.execPath, [path.join(out, 'bin', 'gatetest-audit.js'), target, '--profile=tech-dd-license', '--format=json', `--out-dir=${dir}`], { env, encoding: 'utf8', timeout: 60000 });
      assert.ok(!/TypeError|ReferenceError|Cannot find module|at .*\.js:\d+/.test(r.stderr), `no crash: ${r.stderr}`);
      const report = JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8'));
      const nc = JSON.stringify(report.notChecked);
      assert.ok(/a\.ts/.test(nc) && /b\.tsx/.test(nc), `both TS files are NOT CHECKED: ${nc}`);
      assert.ok(/parser_unavailable|typescript/.test(nc), 'with a parser reason');
      assert.strictEqual(report.verdict, 'NOT_CHECKED');
      // quiet control: the same bundle still parses plain JS
      fs.writeFileSync(path.join(target, 'ok.js'), "'use strict';\nmodule.exports = 1;\n");
      const ok = path.join(tmp, 'report-js');
      spawnSync(process.execPath, [path.join(out, 'bin', 'gatetest-audit.js'), path.join(tmp, 'repo'), '--profile=tech-dd-license', '--format=json', `--out-dir=${ok}`], { env, encoding: 'utf8', timeout: 60000 });
      assert.ok(!/ok\.js/.test(JSON.stringify(JSON.parse(fs.readFileSync(path.join(ok, 'report.json'), 'utf8')).notChecked)), 'ok.js is parsed');
      assert.ok(manifest.vendoredPackages.some((p) => p.name === 'typescript' && p.vendored === false));
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('NOT CHECKED (exit 2) when the engine is bundled but acorn is not installed in the source tree', () => {
    const tmp = makeTempDir('gt-vendor-missing-');
    try {
      const repo = path.join(tmp, 'repo');
      for (const dir of ['bin', 'benchmarks', 'src/core']) fs.mkdirSync(path.join(repo, ...dir.split('/')), { recursive: true });
      fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'gatetest', version: '3.0.0' }));
      fs.writeFileSync(path.join(repo, 'benchmarks', 'sovereign-suite-benchmark.mjs'), 'export default {};\n');
      fs.writeFileSync(path.join(repo, 'bin', 'gatetest-sovereign.js'), '#!/usr/bin/env node\n', { mode: 0o755 });
      fs.writeFileSync(path.join(repo, 'src', 'core', 'parse-index.js'), "module.exports = require('acorn');\n");
      const res = runPackager(['--out-dir', path.join(tmp, 'bundle'), '--source-dir', repo, '--json']);
      assert.strictEqual(res.status, 2, res.stdout + res.stderr);
      assert.match(JSON.parse(res.stderr).reason, /Required parser package "acorn" is not installed/);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});
