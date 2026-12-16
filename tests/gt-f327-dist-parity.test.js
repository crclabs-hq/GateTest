'use strict';

/**
 * GT-F.327 (ADR-035 Stages 1-3) — Compiled Proprietary npm Distribution
 * Verification & Source-vs-Dist Parity Gate.
 *
 * Control-pair guarantees pinned here:
 *   1. Static module loader map (`src/core/module-loader-map.js`) covers 100%
 *      of `BUILT_IN_MODULES`; negative control drops one module and fails.
 *   2. `npm run build:dist` compiles all CLI/MCP/LSP/Sovereign/Library/Worker
 *      bundles with zero `.map` source-map leaks and executable shebangs.
 *   3. Source vs compiled `dist/` parity:
 *        - `bin/gatetest.js --list` === `dist/gatetest.js --list` (125 modules)
 *        - Running both source CLI and `dist/gatetest.js` from an isolated tree
 *          with ZERO `src/` and ZERO `lib/*.js` on disk produces identical
 *          normalized JSON findings on a real positive + clean negative fixture.
 *   4. Compiled `dist/gatetest-mcp.mjs`, `dist/gatetest-audit.js`,
 *      `dist/gatetest-sovereign.js`, `dist/gatetest-reliability.js`,
 *      `dist/gatetest-agent-hooks.js`, and `dist/index.js` all operate cleanly
 *      from the isolated compiled-only package layout (zero `src/` on disk).
 *   5. Strict proprietary tarball audit (`auditProprietaryReleaseReadiness`):
 *        - Compiled `dist/` tarball layout -> `PASSED`, `rawEngineSourceCount === 0`,
 *          `compiledCount > 0`, `violations.length === 0`.
 *        - Negative control: injecting `src/core/leak.js` or `dist/index.js.map`
 *          fails closed (`BLOCKED`).
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const { BUILT_IN_MODULES } = require('../src/core/registry');
const loaderMap = require('../src/core/module-loader-map');
const { build: buildLoaderMapSource, validateLoaderMap } = require('../scripts/generate-module-loader-map');
const pkgAudit = require('../src/core/proprietary-pkg-audit');
const { entitledEnv } = require('./helpers/entitled-env');

const EXPECTED_MODULE_COUNT = Object.keys(BUILT_IN_MODULES).length;
const BIN_ENTRIES = [
  'dist/gatetest.js',
  'dist/gatetest-audit.js',
  'dist/gatetest-mcp.mjs',
  'dist/gatetest-lsp.js',
  'dist/gatetest-sovereign.js',
  'dist/gatetest-reliability.js',
  'dist/gatetest-agent-hooks.js',
];

function walkFiles(dir, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, rel));
    else out.push(rel);
  }
  return out;
}

function normalizeJsonReport(raw) {
  const report = JSON.parse(raw);
  const rawIssues = Array.isArray(report.issues) ? report.issues : (Array.isArray(report.findings) ? report.findings : []);
  const findings = rawIssues
    .map((f) => ({
      module: f.module || null,
      ruleId: f.ruleId || f.rule || null,
      severity: f.severity || null,
      file: f.file ? String(f.file).replace(/\\/g, '/') : null,
      line: f.line ?? null,
      message: f.message || null,
      blocking: Boolean(f.blocking),
    }))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return {
    gateStatus: report.gateStatus,
    counts: report.counts || null,
    findings,
  };
}

function runMcpStdio(binPath, requests, cwd) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [binPath], {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, GATETEST_NO_TELEMETRY: '1', GATETEST_NO_ARTIFACTS: '1' },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`dist/gatetest-mcp.mjs timed out\nstdout=${stdout}\nstderr=${stderr}`));
    }, 30_000);
    proc.stdout.on('data', (c) => { stdout += c; });
    proc.stderr.on('data', (c) => { stderr += c; });
    proc.on('error', (err) => { clearTimeout(timer); reject(err); });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      const lines = stdout.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
      resolve({ code, lines, stderr });
    });
    for (const r of requests) proc.stdin.write(`${JSON.stringify(r)}\n`);
    proc.stdin.end();
  });
}

describe('[GT-F.327] Stage 1: static module loader map', () => {
  it('committed src/core/module-loader-map.js is byte-identical to generator output and covers every BUILT_IN_MODULES entry', () => {
    const onDisk = fs.readFileSync(path.join(ROOT, 'src', 'core', 'module-loader-map.js'), 'utf8');
    assert.equal(onDisk, buildLoaderMapSource(), 'src/core/module-loader-map.js is stale — run node scripts/generate-module-loader-map.js');
    const check = validateLoaderMap(loaderMap, BUILT_IN_MODULES);
    assert.equal(check.ok, true, `missing=${check.missing.join(',')} extra=${check.extra.join(',')}`);
    assert.equal(check.expectedCount, EXPECTED_MODULE_COUNT);
    assert.ok(EXPECTED_MODULE_COUNT >= 125, `expected >= 125 built-in modules, got ${EXPECTED_MODULE_COUNT}`);
  });

  it('NEGATIVE CONTROL: dropping a module from the loader map fails validation loudly', () => {
    const incomplete = { ...loaderMap };
    delete incomplete.syntax;
    const check = validateLoaderMap(incomplete, BUILT_IN_MODULES);
    assert.equal(check.ok, false);
    assert.deepEqual(check.missing, ['syntax']);
  });
});

describe('[GT-F.327] Stages 2-3: build:dist, isolated compiled execution, parity & strict audit', () => {
  let tmp;
  let isolatedPkg;
  let fixtureDir;
  let distFiles;

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f327-dist-'));
    const builtDistDir = path.join(tmp, 'dist');
    const buildRes = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-dist.mjs'), '--out', builtDistDir], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(buildRes.status, 0, `build:dist failed:\n${buildRes.stdout}\n${buildRes.stderr}`);
    distFiles = walkFiles(builtDistDir).map((f) => `dist/${f}`);

    isolatedPkg = path.join(tmp, 'compiled-pkg');
    fs.mkdirSync(isolatedPkg, { recursive: true });

    // Copy ONLY compiled dist/ + runtime JSON data + packs (ZERO src/, ZERO bin/, ZERO lib/*.js)
    fs.cpSync(builtDistDir, path.join(isolatedPkg, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(isolatedPkg, 'lib'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'lib', 'rule-standing.json'), path.join(isolatedPkg, 'lib', 'rule-standing.json'));
    fs.mkdirSync(path.join(isolatedPkg, 'data'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'data', 'rule-demotions.json'), path.join(isolatedPkg, 'data', 'rule-demotions.json'));
    fs.copyFileSync(path.join(ROOT, 'data', 'patch-floors.json'), path.join(isolatedPkg, 'data', 'patch-floors.json'));
    fs.mkdirSync(path.join(isolatedPkg, 'packs'), { recursive: true });
    for (const packName of ['_sdk', 'tech-dd-license', 'wordpress-agency', 'wordpress-plugin-cert']) {
      fs.cpSync(path.join(ROOT, 'packs', packName), path.join(isolatedPkg, 'packs', packName), { recursive: true });
    }
    fs.copyFileSync(path.join(ROOT, 'README.md'), path.join(isolatedPkg, 'README.md'));
    fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(isolatedPkg, 'LICENSE'));

    const repoPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const compiledPkg = {
      ...repoPkg,
      main: 'dist/index.js',
      bin: {
        gatetest: 'dist/gatetest.js',
        cli: 'dist/gatetest.js',
        'gatetest-audit': 'dist/gatetest-audit.js',
        'gatetest-mcp': 'dist/gatetest-mcp.mjs',
        'gatetest-lsp': 'dist/gatetest-lsp.js',
        'gatetest-sovereign': 'dist/gatetest-sovereign.js',
        'gatetest-reliability': 'dist/gatetest-reliability.js',
        'gatetest-agent-hooks': 'dist/gatetest-agent-hooks.js',
      },
    };
    fs.writeFileSync(path.join(isolatedPkg, 'package.json'), `${JSON.stringify(compiledPkg, null, 2)}\n`);
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(isolatedPkg, 'node_modules'), 'junction');

    // Fixture with positive controls (non-doc AWS key + eval injection) and clean negative control
    fixtureDir = path.join(tmp, 'fixture-project');
    fs.mkdirSync(path.join(fixtureDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(fixtureDir, 'package.json'), JSON.stringify({ name: 'fixture-parity', version: '1.0.0', private: true }));
    const syntheticKey = ['AKIA', '9876543210ZYXWVU'].join('');
    fs.writeFileSync(
      path.join(fixtureDir, 'src', 'leaky.js'),
      `const AWS_ACCESS_KEY_ID = '${syntheticKey}';\nfunction run(req) { return eval(req.query.cmd); }\nmodule.exports = { AWS_ACCESS_KEY_ID, run };\n`,
    );
    fs.writeFileSync(
      path.join(fixtureDir, 'src', 'clean.js'),
      "'use strict';\nfunction add(a, b) { return a + b; }\nmodule.exports = { add };\n",
    );
  });

  after(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('produces all compiled entrypoints with node shebangs and zero .map files', () => {
    assert.ok(distFiles.length >= 10, `expected >= 10 dist/ files, got ${distFiles.length}`);
    assert.deepEqual(distFiles.filter((f) => /\.map$/i.test(f)), [], 'dist/ must contain zero .map source maps');
    assert.ok(distFiles.includes('dist/index.js'), 'dist/index.js missing');
    assert.ok(distFiles.includes('dist/worker-scan-entry.js'), 'dist/worker-scan-entry.js missing');
    assert.ok(distFiles.includes('dist/suite-guard.js'), 'dist/suite-guard.js missing');
    for (const rel of BIN_ENTRIES) {
      assert.ok(distFiles.includes(rel), `${rel} missing from dist/`);
      const firstLine = fs.readFileSync(path.join(isolatedPkg, rel), 'utf8').split(/\r?\n/, 1)[0];
      assert.equal(firstLine, '#!/usr/bin/env node', `${rel} must start with #!/usr/bin/env node`);
    }
  });

  it('preserves line breaks in compiled bundles (maxLineLen < 16384 to avoid AV single-line obfuscation heuristics)', () => {
    const MAX_LINE_LEN = 16384;
    for (const rel of ['dist/index.js', 'dist/gatetest.js']) {
      const content = fs.readFileSync(path.join(isolatedPkg, rel), 'utf8');
      let maxLineLen = 0;
      for (const line of content.split(/\r?\n/)) {
        if (line.length > maxLineLen) maxLineLen = line.length;
      }
      assert.ok(
        maxLineLen < MAX_LINE_LEN,
        `${rel} max line length ${maxLineLen} >= ${MAX_LINE_LEN} — keep minifyWhitespace: false in scripts/build-dist.mjs`,
      );
      assert.ok(maxLineLen > 0, `${rel} must be non-empty`);
    }
  });

  it('PARITY: bin/gatetest.js --list and isolated dist/gatetest.js --list produce byte-identical 125-module output', () => {
    assert.equal(fs.existsSync(path.join(isolatedPkg, 'src')), false, 'isolated pkg must have ZERO src/');
    const env = { ...process.env, GATETEST_NO_TELEMETRY: '1' };
    const srcOut = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'gatetest.js'), '--list'], { encoding: 'utf8', env, timeout: 30_000 });
    const distOut = spawnSync(process.execPath, [path.join(isolatedPkg, 'dist', 'gatetest.js'), '--list'], { encoding: 'utf8', env, timeout: 30_000 });
    assert.equal(srcOut.status, 0, srcOut.stderr);
    assert.equal(distOut.status, 0, distOut.stderr);
    assert.equal(distOut.stdout, srcOut.stdout, 'dist/gatetest.js --list drifted from bin/gatetest.js --list');
    const listedCount = (distOut.stdout.match(/^ {2}\w+/gm) || []).length;
    assert.equal(listedCount, EXPECTED_MODULE_COUNT);
  });

  it('PARITY: source CLI and isolated dist/gatetest.js produce identical normalized JSON findings on positive + negative control fixture', () => {
    const env = { ...process.env, GATETEST_NO_TELEMETRY: '1', GATETEST_NO_ARTIFACTS: '1' };
    const args = ['--project', fixtureDir, '--module', 'security', '--format', 'json', '--no-artifacts'];
    const srcRun = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'gatetest.js'), ...args], { encoding: 'utf8', env, timeout: 60_000 });
    const distRun = spawnSync(process.execPath, [path.join(isolatedPkg, 'dist', 'gatetest.js'), ...args], { encoding: 'utf8', env, timeout: 60_000 });
    assert.equal(distRun.status, srcRun.status, `exit mismatch: src=${srcRun.status} dist=${distRun.status}\n${distRun.stderr}`);
    const srcNorm = normalizeJsonReport(srcRun.stdout);
    const distNorm = normalizeJsonReport(distRun.stdout);
    assert.deepEqual(distNorm, srcNorm, 'normalized JSON findings must match between source CLI and compiled dist/');
    assert.ok(distNorm.findings.length >= 1, 'positive control: planted security defect in src/leaky.js must be reported');
    assert.ok(distNorm.findings.some((f) => f.file && f.file.endsWith('leaky.js')), 'positive control must point to src/leaky.js');
    assert.ok(!distNorm.findings.some((f) => f.file && f.file.endsWith('clean.js')), 'negative control: clean.js must produce zero findings');
  });

  it('isolated dist/index.js, dist/gatetest-mcp.mjs, and all compiled CLIs run with zero src/ on disk', async () => {
    const loaded = require(path.join(isolatedPkg, 'dist', 'index.js'));
    assert.equal(Object.keys(loaded.BUILT_IN_MODULES).length, EXPECTED_MODULE_COUNT);
    const reg = new loaded.ModuleRegistry().loadBuiltIn();
    assert.equal(reg.list().length, EXPECTED_MODULE_COUNT);
    assert.ok(loaded.loadInternalModule('engine-models.js')?.FIX_DEPTHS, 'loadInternalModule("engine-models.js") works in dist/index.js');
    const fakeFixMod = loaded.loadInternalModule('src/modules/fake-fix-detector.js');
    const diffBaseMod = loaded.loadInternalModule('src/core/diff-base.js');
    assert.equal(typeof fakeFixMod?.judgeDiffPatterns, 'function', 'loadInternalModule("src/modules/fake-fix-detector.js").judgeDiffPatterns works in zero-src dist/index.js');
    assert.equal(typeof diffBaseMod?.resolveDiffBase, 'function', 'loadInternalModule("src/core/diff-base.js").resolveDiffBase works in zero-src dist/index.js');

    for (const bin of ['gatetest-audit.js', 'gatetest-sovereign.js', 'gatetest-reliability.js', 'gatetest-agent-hooks.js']) {
      const r = spawnSync(process.execPath, [path.join(isolatedPkg, 'dist', bin), '--help'], {
        cwd: isolatedPkg,
        encoding: 'utf8',
        timeout: 30_000,
      });
      assert.equal(r.status, 0, `${bin} --help failed from isolated compiled pkg:\n${r.stderr}`);
    }

    // Real execution of dist/gatetest-agent-hooks.js for every supported agent from isolatedPkg (zero src/)
    const hookTarget = path.join(tmp, 'agent-hooks-target');
    fs.mkdirSync(hookTarget, { recursive: true });
    for (const agent of ['cursor', 'codex', 'gemini', 'windsurf']) {
      const r = spawnSync(process.execPath, [
        path.join(isolatedPkg, 'dist', 'gatetest-agent-hooks.js'),
        agent,
        '--dry-run',
        '--dir',
        hookTarget,
      ], { cwd: isolatedPkg, encoding: 'utf8', timeout: 30_000 });
      assert.equal(r.status, 0, `dist/gatetest-agent-hooks.js ${agent} --dry-run failed:\n${r.stdout}\n${r.stderr}`);
      assert.match(r.stdout, /\[dry run, nothing written\]/, `expected dry-run output for ${agent}`);
    }

    // Real MCP JSON-RPC initialize + tools/list from isolated compiled package (zero src/)
    const mcpRes = await runMcpStdio(
      path.join(isolatedPkg, 'dist', 'gatetest-mcp.mjs'),
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'gt-f327', version: '1' } } },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      ],
      isolatedPkg,
    );
    assert.equal(mcpRes.code, 0, `dist/gatetest-mcp.mjs failed: ${mcpRes.stderr}`);
    const initReply = mcpRes.lines.find((m) => m.id === 1);
    const listReply = mcpRes.lines.find((m) => m.id === 2);
    assert.equal(initReply?.result?.serverInfo?.name, 'gatetest');
    assert.ok(Array.isArray(listReply?.result?.tools) && listReply.result.tools.length >= 25);

    // Real wordpress-plugin-cert pack execution via compiled dist/gatetest-audit.js (zero src/ on disk):
    // 1. Without a licence key -> honest NOT CHECKED (exit 2)
    const wpFixture = path.join(tmp, 'wp-plugin-fixture');
    fs.mkdirSync(wpFixture, { recursive: true });
    fs.writeFileSync(path.join(wpFixture, 'demo-plugin.php'), '<?php\n/**\n * Plugin Name: Demo\n * License: GPL-2.0-or-later\n */\necho esc_html("ok");\n');
    const cleanEnv = { ...process.env };
    delete cleanEnv.GATETEST_API_KEY;
    delete cleanEnv.GATETEST_PACK_LICENCE;
    delete cleanEnv.GATETEST_ADMIN;
    const wpUnlicensed = spawnSync(process.execPath, [
      path.join(isolatedPkg, 'dist', 'gatetest-audit.js'),
      wpFixture,
      '--profile=wordpress-plugin-cert',
      '--format=json',
    ], { cwd: isolatedPkg, encoding: 'utf8', env: cleanEnv, timeout: 30_000 });
    assert.equal(wpUnlicensed.status, 2, `unlicensed paid pack must exit 2 NOT CHECKED:\n${wpUnlicensed.stderr}`);
    assert.match(wpUnlicensed.stderr, /NOT CHECKED/);

    // 2. Entitled run executes packs/wordpress-plugin-cert/index.js from dist/ without ../../src/core/
    const wpEntitled = spawnSync(process.execPath, [
      path.join(isolatedPkg, 'dist', 'gatetest-audit.js'),
      wpFixture,
      '--profile=wordpress-plugin-cert',
      '--format=json',
    ], { cwd: isolatedPkg, encoding: 'utf8', env: { ...cleanEnv, ...entitledEnv('wordpress-plugin-cert') }, timeout: 30_000 });
    assert.ok([0, 1].includes(wpEntitled.status), `entitled dist/gatetest-audit.js crashed (exit ${wpEntitled.status}):\n${wpEntitled.stderr}`);
    const wpReport = JSON.parse(wpEntitled.stdout);
    assert.equal(wpReport.packId, 'wordpress-plugin-cert');
  });

  it('CONTROL PAIR: strict proprietary release readiness passes on compiled dist/ layout and blocks raw src/core/leak.js', () => {
    const compiledManifest = JSON.parse(fs.readFileSync(path.join(isolatedPkg, 'package.json'), 'utf8'));
    const depInfo = pkgAudit.collectRuntimeDepLicenses(ROOT);
    assert.equal(depInfo.source, 'package-lock.json');

    const packedLayout = walkFiles(isolatedPkg).filter((f) => !f.startsWith('node_modules'));
    const cleanAudit = pkgAudit.auditProprietaryReleaseReadiness({
      pkgManifest: compiledManifest,
      depLicenses: depInfo.deps,
      tarballFiles: packedLayout,
      checkRequiredRuntimeFiles: true,
    });
    assert.equal(cleanAudit.status, pkgAudit.STATUS.PASSED, JSON.stringify(cleanAudit, null, 2));
    assert.ok(cleanAudit.tarball.compiledCount >= 10);
    assert.equal(cleanAudit.tarball.violations.length, 0);
    assert.equal(cleanAudit.runtimeFiles.missingFiles.length, 0);

    // Negative control: injecting a raw engine source file or source map MUST fail closed (BLOCKED)
    const leakyAudit = pkgAudit.auditProprietaryReleaseReadiness({
      pkgManifest: compiledManifest,
      depLicenses: depInfo.deps,
      tarballFiles: [...packedLayout, 'src/core/leak.js', 'dist/index.js.map'],
      checkRequiredRuntimeFiles: true,
    });
    assert.equal(leakyAudit.status, pkgAudit.STATUS.BLOCKED);
    const rules = new Set(leakyAudit.tarball.violations.map((v) => v.rule));
    assert.ok(rules.has('raw-engine-source'));
    assert.ok(rules.has('source-map-leak'));
  });

  it('NEGATIVE CONTROL: findUnbundledRelativeRequires catches both TemplateLiteral relative requires and minified esbuild dynamic-require wrappers', async () => {
    const { findUnbundledRelativeRequires } = await import('../scripts/build-dist.mjs');
    const stageDir = path.join(tmp, 'ast-neg-control');
    fs.mkdirSync(stageDir, { recursive: true });

    // Case 1: TemplateLiteral relative require
    fs.writeFileSync(
      path.join(stageDir, 'tpl-leak.js'),
      'const a = "cursor"; module.exports = require(`./${a}/protocol`);\n',
    );
    // Case 2: Minified esbuild bundle-map wrapper (exact shape esbuild emits for unbundled dynamic require)
    fs.writeFileSync(
      path.join(stageDir, 'minified-wrapper.js'),
      'var g=t=>e=>{var r=t[e];if(r)return r();throw new Error("Module not found in bundle: "+e)};var H=g({});module.exports=()=>H(`./${agent}/protocol`)+H("./missing/static");\n',
    );
    // Case 3: Quiet clean bundle (only bare/builtin + allowed package.json relative require)
    fs.writeFileSync(
      path.join(stageDir, 'clean.js'),
      'const fs = require("node:fs"); const pkg = require("../package.json"); module.exports = { fs, pkg };\n',
    );

    const hits = findUnbundledRelativeRequires(stageDir, [
      { path: 'tpl-leak.js' },
      { path: 'minified-wrapper.js' },
      { path: 'clean.js' },
    ]);
    assert.ok(hits.some((h) => h.includes('tpl-leak.js') && h.includes('./${...}/protocol')), `missed TemplateLiteral leak: ${JSON.stringify(hits)}`);
    assert.ok(hits.some((h) => h.includes('minified-wrapper.js') && h.includes('./${...}/protocol')), `missed minified wrapper template leak: ${JSON.stringify(hits)}`);
    assert.ok(hits.some((h) => h.includes('minified-wrapper.js') && h.includes('./missing/static')), `missed minified wrapper literal leak: ${JSON.stringify(hits)}`);
    assert.ok(!hits.some((h) => h.includes('clean.js')), `false positive on clean.js: ${JSON.stringify(hits)}`);
  });
});
