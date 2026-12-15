'use strict';

// =============================================================================
// Bundle H Production Wiring E2E & Control-Pair Proof Tests
//   - GT-F.327: scripts/release/npm-release.js audit -> src/core/proprietary-pkg-audit.js
//   - GT-F.328: scripts/build-wp-plugin-zip.js -> src/core/wp-connector-client.js + real HTTP loopback
//   - GT-F.223: bin/gatetest-label-ingest.js -> src/core/finding-labels-standing.js + finding-label-id.js
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const { buildPluginZip, verifyPluginConnector, pluginVersion, PLUGIN_DIR, PLUGIN_SLUG } = require('../scripts/build-wp-plugin-zip');
const { parsePackDryRunJson, runAudit } = require('../scripts/release/npm-release');
const { signLabelBatch } = require('../src/core/finding-labels-standing');
const { mintFindingIds, scanKeyOf, FINDING_ID_RE } = require('../src/core/finding-label-id');

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return fn(dir); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

async function withTempDirAsync(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return await fn(dir); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function runNode(scriptRel, args, env = {}) {
  return spawnSync(process.execPath, [path.join(ROOT, scriptRel), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 60_000,
    maxBuffer: 32 * 1024 * 1024,
  });
}

function writeCompiledFixturePkg(dir, { extraFiles = {}, depLicense = 'MIT', dropBin = false } = {}) {
  const pkg = {
    name: '@gatetest/compiled-fixture',
    version: '1.0.0',
    license: 'SEE LICENSE IN LICENSE',
    main: 'dist/index.cjs',
    bin: { 'compiled-fixture': 'bin/cli.js' },
    files: ['bin/', 'dist/', 'LICENSE', 'README.md', ...Object.keys(extraFiles)],
    dependencies: { 'permissive-dep': '^1.0.0' },
  };
  const lock = {
    name: pkg.name,
    version: pkg.version,
    lockfileVersion: 3,
    packages: {
      '': { name: pkg.name, version: pkg.version, license: pkg.license, dependencies: pkg.dependencies },
      'node_modules/permissive-dep': { version: '1.0.0', license: depLicense },
    },
  };
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(lock, null, 2));
  fs.writeFileSync(path.join(dir, 'LICENSE'), 'Copyright GateTest. All rights reserved.\n');
  fs.writeFileSync(path.join(dir, 'README.md'), '# Fixture\n');
  if (!dropBin) fs.writeFileSync(path.join(dir, 'bin', 'cli.js'), '#!/usr/bin/env node\nconsole.log("ok");\n');
  fs.writeFileSync(path.join(dir, 'dist', 'index.cjs'), 'module.exports = { ok: true };\n');
  for (const [rel, content] of Object.entries(extraFiles)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

describe('[GT-F.327] npm-release audit wiring with real npm pack --dry-run', () => {
  it('REAL REPO: strict compiled audit PASSES on dist/ cutover with 0 raw src, 0 leaks, 0 copyleft, all runtime bins present', () => {
    if (!fs.existsSync(path.join(ROOT, 'dist', 'gatetest.js'))) {
      const built = runNode('scripts/build-dist.mjs', []);
      assert.equal(built.status, 0, `build-dist failed: ${built.stdout}\n${built.stderr}`);
    }
    const strict = runNode('scripts/release/npm-release.js', ['audit', '--dir', ROOT, '--json']);
    assert.equal(strict.status, 0, `expected strict PASSED (exit 0), got ${strict.status}: ${strict.stdout}\n${strict.stderr}`);
    const strictReport = JSON.parse(strict.stdout);
    assert.equal(strictReport.status, 'PASSED');
    assert.equal(strictReport.strictCompiledStatus, 'PASSED');
    assert.equal(strictReport.manifest.status, 'PASSED');
    assert.equal(strictReport.manifest.copyleftViolations.length, 0);
    assert.equal(strictReport.manifest.unknownLicenseDeps.length, 0);
    assert.equal(strictReport.depLicenseSource, 'package-lock.json');
    assert.equal(strictReport.runtimeFiles.status, 'PASSED');
    assert.deepEqual(strictReport.runtimeFiles.missingFiles, []);
    assert.deepEqual(strictReport.leakViolations, []);
    assert.equal(strictReport.rawEngineSourceCount, 0, 'compiled dist/ cutover must ship zero raw src/ engine files');
    assert.equal(strictReport.tarballViolationsCount, 0);
    assert.ok(strictReport.compiledCount >= 10, `expected >= 10 compiled dist/ artifacts, got ${strictReport.compiledCount}`);

    const hygiene = runNode('scripts/release/npm-release.js', ['audit', '--dir', ROOT, '--allow-uncompiled', '--json']);
    assert.equal(hygiene.status, 0, `expected hygiene PASSED (exit 0), got ${hygiene.status}: ${hygiene.stdout}\n${hygiene.stderr}`);
    const hygieneReport = JSON.parse(hygiene.stdout);
    assert.equal(hygieneReport.status, 'PASSED');
    assert.equal(hygieneReport.strictCompiledStatus, 'PASSED');
    assert.deepEqual(hygieneReport.leakViolations, []);
  });

  it('CONTROL PAIR: clean compiled package passes real npm pack audit; source-map leak, copyleft dep, missing bin, and raw src are BLOCKED', () => {
    withTempDir('gt-f327-clean-', (dir) => {
      writeCompiledFixturePkg(dir);
      const res = runNode('scripts/release/npm-release.js', ['audit', '--dir', dir, '--json']);
      assert.equal(res.status, 0, `clean compiled fixture should pass: ${res.stdout}\n${res.stderr}`);
      const report = JSON.parse(res.stdout);
      assert.equal(report.status, 'PASSED');
      assert.equal(report.compiledCount, 1);
      assert.equal(report.rawEngineSourceCount, 0);
      assert.deepEqual(report.leakViolations, []);
      assert.deepEqual(report.runtimeFiles.missingFiles, []);
    });

    withTempDir('gt-f327-mapleak-', (dir) => {
      writeCompiledFixturePkg(dir, { extraFiles: { 'dist/index.cjs.map': '{"version":3}' } });
      const res = runNode('scripts/release/npm-release.js', ['audit', '--dir', dir, '--json']);
      assert.equal(res.status, 1);
      const report = JSON.parse(res.stdout);
      assert.equal(report.status, 'BLOCKED');
      assert.ok(report.leakViolations.some((v) => v.rule === 'source-map-leak'));
    });

    withTempDir('gt-f327-copyleft-', (dir) => {
      writeCompiledFixturePkg(dir, { depLicense: 'GPL-3.0-only' });
      const res = runNode('scripts/release/npm-release.js', ['audit', '--dir', dir, '--json']);
      assert.equal(res.status, 1);
      const report = JSON.parse(res.stdout);
      assert.equal(report.status, 'BLOCKED');
      assert.equal(report.manifest.copyleftViolations.length, 1);
    });

    withTempDir('gt-f327-missingbin-', (dir) => {
      writeCompiledFixturePkg(dir, { dropBin: true });
      const res = runNode('scripts/release/npm-release.js', ['audit', '--dir', dir, '--json']);
      assert.equal(res.status, 1);
      const report = JSON.parse(res.stdout);
      assert.equal(report.status, 'BLOCKED');
      assert.ok(report.runtimeFiles.missingFiles.includes('bin/cli.js'));
    });

    withTempDir('gt-f327-rawsrc-', (dir) => {
      writeCompiledFixturePkg(dir, { extraFiles: { 'src/core/engine-leak.js': 'module.exports = {};\n' } });
      const res = runNode('scripts/release/npm-release.js', ['audit', '--dir', dir, '--json']);
      assert.equal(res.status, 1);
      const report = JSON.parse(res.stdout);
      assert.equal(report.status, 'BLOCKED');
      assert.equal(report.rawEngineSourceCount, 1);
    });
  });

  it('HARDENING: parsePackDryRunJson tolerates bracketed notices/trailers; runAudit logs NOT CHECKED & preserves tarball NOT CHECKED', async () => {
    const noisy = 'npm notice [pre-pack] checking files\n[\n  {"files":[{"path":"dist/index.cjs"}]}\n]\nnpm notice done\n';
    assert.deepEqual(parsePackDryRunJson(noisy), [{ path: 'dist/index.cjs' }]);

    const logs = [];
    const missingRes = await runAudit({ dir: path.join(os.tmpdir(), 'gt-nonexistent-pkg-dir-xyz'), json: true, log: (l) => logs.push(l) });
    assert.equal(missingRes.status, 'NOT CHECKED');
    assert.equal(logs.length, 1);
    assert.equal(JSON.parse(logs[0]).status, 'NOT CHECKED');

    await withTempDirAsync('gt-f327-nc-tarball-', async (dir) => {
      writeCompiledFixturePkg(dir);
      const res = await runAudit({
        dir,
        allowUncompiled: true,
        log: () => {},
        exec: async () => ({
          code: 0,
          stderr: '',
          stdout: JSON.stringify([{ files: [{ path: 'package.json' }, { path: 'LICENSE' }, { path: 'README.md' }, { path: 'bin/cli.js' }, { path: 'dist/index.cjs' }, { bad: true }] }]),
        }),
      });
      assert.equal(res.status, 'NOT CHECKED');
    });
  });
});

describe('[GT-F.328] wp-plugin GPL boundary build gate & real local HTTP server E2E', () => {
  it('buildPluginZip enforces GPL boundary: passes real wp-plugin/ and refuses engine leak or missing GPL header', () => {
    withTempDir('gt-f328-zip-', (dir) => {
      const cleanZip = path.join(dir, 'clean.zip');
      const built = buildPluginZip({ outFile: cleanZip });
      assert.equal(built.gplBoundaryAudit.status, 'PASSED');
      assert.equal(built.gplBoundaryAudit.licenseHeaderFound, true);
      assert.deepEqual(built.gplBoundaryAudit.engineLeakViolations, []);
      assert.ok(fs.existsSync(cleanZip));

      const taintedDir = path.join(dir, 'tainted-plugin');
      fs.cpSync(PLUGIN_DIR, taintedDir, { recursive: true });
      const realEngine = fs.readFileSync(path.join(ROOT, 'src', 'modules', 'wp-version-leak.js'), 'utf8');
      fs.writeFileSync(path.join(taintedDir, 'includes', 'leaked-scanner.js'), realEngine);
      const taintedZip = path.join(dir, 'tainted.zip');
      assert.throws(() => buildPluginZip({ pluginDir: taintedDir, outFile: taintedZip }), /GPL boundary check BLOCKED/);
      assert.equal(fs.existsSync(taintedZip), false, 'fail-closed: tainted zip must never be written');

      const noGplDir = path.join(dir, 'no-gpl-plugin');
      fs.cpSync(PLUGIN_DIR, noGplDir, { recursive: true });
      const mainFile = path.join(noGplDir, `${PLUGIN_SLUG}.php`);
      fs.writeFileSync(mainFile, fs.readFileSync(mainFile, 'utf8').replace(/License:\s*GPLv2 or later/, 'License: Proprietary'));
      const noGplZip = path.join(dir, 'no-gpl.zip');
      assert.throws(() => buildPluginZip({ pluginDir: noGplDir, outFile: noGplZip }), /GPL boundary check BLOCKED/);
      assert.equal(fs.existsSync(noGplZip), false);
    });
  });

  it('real wp-plugin PHP files are structurally valid and api-client.php matches the /api/wp/scan contract', () => {
    const apiClientPhp = fs.readFileSync(path.join(PLUGIN_DIR, 'includes', 'api-client.php'), 'utf8');
    assert.match(apiClientPhp, /\/api\/wp\/scan/);
    assert.match(apiClientPhp, /'url'\s*=>\s*\$site_url/);
    assert.match(apiClientPhp, /'source'\s*=>\s*'wordpress-plugin'/);
    assert.match(apiClientPhp, /'Authorization'\]\s*=\s*'Bearer '\s*\.\s*\$api_key/);

    const walkPhp = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(d, e.name);
      return e.isDirectory() ? walkPhp(full) : (e.name.endsWith('.php') ? [full] : []);
    });
    const phpFiles = walkPhp(PLUGIN_DIR);
    assert.ok(phpFiles.length >= 5);
    for (const file of phpFiles) {
      assert.ok(fs.readFileSync(file, 'utf8').startsWith('<?php'), `${file} must start with <?php`);
    }
  });

  it('real wp-plugin PHP files pass php -l (honest NOT CHECKED when php binary is absent unless GATETEST_REQUIRE_PHP=1)', (t) => {
    const hasPhpCli = spawnSync('php', ['-v'], { encoding: 'utf8' }).status === 0;
    if (!hasPhpCli) {
      if (process.env.GATETEST_REQUIRE_PHP === '1') {
        assert.fail('GATETEST_REQUIRE_PHP=1 is set but php CLI is not installed on PATH');
      }
      t.skip('php CLI not installed on PATH — php -l NOT CHECKED');
      return;
    }
    const walkPhp = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(d, e.name);
      return e.isDirectory() ? walkPhp(full) : (e.name.endsWith('.php') ? [full] : []);
    });
    for (const file of walkPhp(PLUGIN_DIR)) {
      const lint = spawnSync('php', ['-l', file], { encoding: 'utf8' });
      assert.equal(lint.status, 0, `php -l failed on ${file}: ${lint.stderr}`);
    }
  });

  it('real local Node HTTP server E2E: verifies headers, payload shape, PASSED/BLOCKED, and fail-closed NOT CHECKED', async () => {
    let mode = 'passed';
    const seenRequests = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        seenRequests.push({ method: req.method, url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null });
        if (mode === 'timeout') return; // intentionally hang until client aborts
        if (mode === 'passed') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'PASSED', findings: [], notChecked: [] }));
        } else if (mode === 'blocked') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'BLOCKED', findings: [{ id: 'wp-xmlrpc', severity: 'error' }], notChecked: [] }));
        } else if (mode === 'http429') {
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'rate limited' }));
        } else if (mode === 'badjson') {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<html>gateway error</html>');
        } else if (mode === 'dishonest-pass') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'PASSED', findings: [], notChecked: [{ module: 'wp-xmlrpc', reason: 'probe timeout' }] }));
        }
      });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const apiBaseUrl = `http://127.0.0.1:${port}`;
    try {
      const common = {
        apiBaseUrl,
        siteUrl: 'https://shop.example.org',
        wpVersion: '6.8.1',
        phpVersion: '8.3.6',
        activePlugins: [{ slug: 'woocommerce', version: '9.0.0' }],
        apiToken: 'gt_e2e_wp_token_123',
        allowLoopbackForTest: true,
      };

      mode = 'passed';
      const passed = await verifyPluginConnector(common);
      assert.equal(passed.status, 'PASSED');
      assert.equal(passed.httpStatus, 200);
      assert.equal(seenRequests[0].method, 'POST');
      assert.equal(seenRequests[0].url, '/api/wp/scan');
      assert.equal(seenRequests[0].headers.authorization, 'Bearer gt_e2e_wp_token_123');
      assert.equal(seenRequests[0].body.url, 'https://shop.example.org/');
      assert.equal(seenRequests[0].body.siteUrl, 'https://shop.example.org/');
      assert.equal(seenRequests[0].body.source, 'wordpress-plugin');
      assert.equal(seenRequests[0].body.pluginVersion, pluginVersion());

      mode = 'blocked';
      const blocked = await verifyPluginConnector(common);
      assert.equal(blocked.status, 'BLOCKED');
      assert.equal(blocked.findings.length, 1);

      mode = 'http429';
      const rl = await verifyPluginConnector(common);
      assert.equal(rl.status, 'NOT CHECKED');
      assert.equal(rl.httpStatus, 429);

      mode = 'badjson';
      const bad = await verifyPluginConnector(common);
      assert.equal(bad.status, 'NOT CHECKED');

      mode = 'dishonest-pass';
      const dishonest = await verifyPluginConnector(common);
      assert.equal(dishonest.status, 'NOT CHECKED');

      mode = 'timeout';
      const timed = await verifyPluginConnector({ ...common, timeoutMs: 80 });
      assert.equal(timed.status, 'NOT CHECKED');
      assert.equal(timed.notChecked[0].reason, 'timeout');
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('[GT-F.223] ADR-025 finding-ID + signed batch CLI ingestion (Stages 1, 2, 3)', () => {
  const SECRET = 'gt-f223-bundle-h-hmac-secret';
  const SHA = 'b'.repeat(40);
  const fid = (seed) => `f1_${crypto.createHash('sha256').update(String(seed)).digest('hex').slice(0, 32)}`;

  it('CLI --help exits 0 and missing secret fails closed as NOT CHECKED (exit 2)', () => {
    const help = runNode('bin/gatetest-label-ingest.js', ['--help']);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /gatetest-label-ingest/);

    withTempDir('gt-f223-nosec-', (dir) => {
      const f = path.join(dir, 'batch.json');
      fs.writeFileSync(f, '{}');
      const noSec = runNode('bin/gatetest-label-ingest.js', ['--batch', f], { GATETEST_LABEL_BATCH_SECRET: '' });
      assert.equal(noSec.status, 2);
      assert.match(noSec.stderr, /NOT CHECKED/);
    });
  });

  it('Stage 1 + Stage 2: two findings on one line get distinct IDs; valid batch writes once, repeat writes none, cross-repo ID refused', async () => {
    await withTempDirAsync('gt-f223-s12-', async (dir) => {
      const scanKey = scanKeyOf({ eventId: 'evt-bundle-h-1', repository: 'acme/app', sha: SHA });
      const sameLineFindings = [
        { rule: 'quality:unused-helper', file: 'src/util.js', line: 12 },
        { rule: 'quality:unused-helper', file: 'src/util.js', line: 12 },
      ];
      const [idA, idB] = mintFindingIds(scanKey, sameLineFindings);
      assert.match(idA, FINDING_ID_RE);
      assert.match(idB, FINDING_ID_RE);
      assert.notEqual(idA, idB, 'Stage 1: two findings of one rule on one line must get distinct IDs');

      const otherKey = scanKeyOf({ eventId: 'evt-other-1', repository: 'victim/other', sha: SHA });
      const [foreignId] = mintFindingIds(otherKey, [{ rule: 'quality:unused-helper', file: 'src/x.js', line: 5 }]);

      const mintedPath = path.join(dir, 'minted.json');
      fs.writeFileSync(mintedPath, JSON.stringify([
        { eventId: 'evt-bundle-h-1', repository: 'acme/app', sha: SHA, findings: sameLineFindings },
        { eventId: 'evt-other-1', repository: 'victim/other', sha: SHA, findings: [{ rule: 'quality:unused-helper', file: 'src/x.js', line: 5 }] },
      ]));

      const validBatch = signLabelBatch({
        repo: 'acme/app',
        prNumber: 14,
        mergeSha: SHA,
        labels: [
          { findingId: idA, ruleId: 'quality:unused-helper', verdict: 'tp', evidence: 'fix-touched-line', orgId: 'acme' },
          { findingId: idB, ruleId: 'quality:unused-helper', verdict: 'fp', evidence: 'gatetestignore', orgId: 'acme' },
        ],
      }, SECRET);
      const validPath = path.join(dir, 'valid.json');
      fs.writeFileSync(validPath, JSON.stringify(validBatch));

      const outPrec1 = path.join(dir, 'prec1.json');
      const outQueue1 = path.join(dir, 'queue1.json');
      const run1 = runNode('bin/gatetest-label-ingest.js', [
        '--batch', validPath, '--minted', mintedPath,
        '--out-precision', outPrec1, '--out-queue', outQueue1, '--json',
      ], { GATETEST_LABEL_BATCH_SECRET: SECRET });
      assert.equal(run1.status, 0, run1.stderr);
      const r1 = JSON.parse(run1.stdout);
      assert.equal(r1.status, 'ok');
      assert.equal(r1.accepted, 2);
      assert.equal(r1.duplicate, 0);
      assert.equal(r1.rejected, 0);

      // Repeat ingestion: writes 0 new labels (duplicate === 2) and output JSON is deterministic.
      const outPrec2 = path.join(dir, 'prec2.json');
      const runRepeat = runNode('bin/gatetest-label-ingest.js', [
        '--batch', validPath, '--batch', validPath, '--minted', mintedPath,
        '--out-precision', outPrec2, '--json',
      ], { GATETEST_LABEL_BATCH_SECRET: SECRET });
      assert.equal(runRepeat.status, 0, runRepeat.stderr);
      const rRep = JSON.parse(runRepeat.stdout);
      assert.equal(rRep.accepted, 2);
      assert.equal(rRep.duplicate, 2);
      assert.equal(fs.readFileSync(outPrec1, 'utf8'), fs.readFileSync(outPrec2, 'utf8'));

      // Cross-repo finding ID spoofing: MUST be refused (exit 1) and must NOT write output files.
      const crossRepoBatch = signLabelBatch({
        repo: 'acme/app',
        prNumber: 15,
        mergeSha: SHA,
        labels: [
          { findingId: foreignId, ruleId: 'quality:unused-helper', verdict: 'fp', evidence: 'gatetestignore', orgId: 'acme' },
        ],
      }, SECRET);
      const crossPath = path.join(dir, 'cross.json');
      const rejectedOutPrec = path.join(dir, 'rejected-prec.json');
      const rejectedOutQueue = path.join(dir, 'rejected-queue.json');
      fs.writeFileSync(crossPath, JSON.stringify(crossRepoBatch));
      const runCross = runNode('bin/gatetest-label-ingest.js', [
        '--batch', crossPath, '--minted', mintedPath,
        '--out-precision', rejectedOutPrec, '--out-queue', rejectedOutQueue, '--json',
      ], { GATETEST_LABEL_BATCH_SECRET: SECRET });
      assert.equal(runCross.status, 1);
      const rCross = JSON.parse(runCross.stdout);
      assert.equal(rCross.status, 'rejected');
      assert.equal(rCross.accepted, 0);
      assert.equal(rCross.rejectedLabels[0].reason, 'cross_repo_finding_id');
      assert.equal(fs.existsSync(rejectedOutPrec), false, 'rejected run must not write --out-precision');
      assert.equal(fs.existsSync(rejectedOutQueue), false, 'rejected run must not write --out-queue');

      // Fail-closed minted registry: entries missing repo or missing rule MUST be rejected.
      const incompleteMintedPath = path.join(dir, 'incomplete-minted.json');
      fs.writeFileSync(incompleteMintedPath, JSON.stringify({
        [idA]: { rule: 'quality:unused-helper' },
        [idB]: { repo: 'acme/app' },
      }));
      const runIncomplete = runNode('bin/gatetest-label-ingest.js', [
        '--batch', validPath, '--minted', incompleteMintedPath, '--json',
      ], { GATETEST_LABEL_BATCH_SECRET: SECRET });
      assert.equal(runIncomplete.status, 1);
      const rInc = JSON.parse(runIncomplete.stdout);
      assert.equal(rInc.status, 'rejected');
      assert.equal(rInc.accepted, 0);
      assert.deepEqual(rInc.rejectedLabels.map((r) => r.reason), ['missing_minted_repo', 'missing_minted_rule']);
    });
  });

  it('Stage 3: 1000 FP flood from 1 repo moves rule by at most 5; 100 FP claims on secrets rule queue for human, never demote', () => {
    withTempDir('gt-f223-s3-', (dir) => {
      const batchesDir = path.join(dir, 'batches');
      fs.mkdirSync(batchesDir, { recursive: true });

      // 1 repo flooding 1000 FP labels (2 batches of 500 = 1000 distinct findingIds)
      for (let b = 0; b < 2; b += 1) {
        const labels = Array.from({ length: 500 }, (_, i) => ({
          findingId: fid(`flood-${b}-${i}`),
          ruleId: 'lint:flooded-rule',
          verdict: 'fp',
          evidence: 'gatetestignore',
          orgId: 'attacker-org',
        }));
        const signed = signLabelBatch({ repo: 'attacker/flood', prNumber: b + 1, mergeSha: SHA, labels }, SECRET);
        fs.writeFileSync(path.join(batchesDir, `01-flood-${b}.json`), JSON.stringify(signed));
      }

      // 10 distinct orgs submitting 100 FP claims on a protected secrets rule
      for (let org = 0; org < 10; org += 1) {
        const labels = Array.from({ length: 10 }, (_, i) => ({
          findingId: fid(`sec-${org}-${i}`),
          ruleId: 'secrets:hardcoded-key',
          verdict: 'fp',
          evidence: 'gatetestignore',
          orgId: `trusted-org-${org}`,
        }));
        const signed = signLabelBatch({ repo: `trusted-org-${org}/svc`, prNumber: org + 10, mergeSha: SHA, labels }, SECRET);
        fs.writeFileSync(path.join(batchesDir, `02-secrets-${String(org).padStart(2, '0')}.json`), JSON.stringify(signed));
      }

      const res = runNode('bin/gatetest-label-ingest.js', [
        '--batches-dir', batchesDir, '--max-per-repo', '5', '--json',
      ], { GATETEST_LABEL_BATCH_SECRET: SECRET });
      assert.equal(res.status, 0, res.stderr);
      const report = JSON.parse(res.stdout);
      assert.equal(report.status, 'ok');
      assert.equal(report.accepted, 1100);

      const flooded = report.precision.rules.find((r) => r.ruleId === 'lint:flooded-rule');
      assert.equal(flooded.fp, 5, 'K=5 per-repo cap: 1000 FP flood from 1 repo moves rule by at most 5');
      assert.equal(flooded.judgedN, 5);
      assert.equal(flooded.cappedLabels, 995);
      assert.equal(flooded.action, 'no_change');

      const secRule = report.precision.rules.find((r) => r.ruleId === 'secrets:hardcoded-key');
      assert.equal(secRule.protectedFamily, 'secrets');
      assert.equal(secRule.action, 'queue_human_review', 'secrets rule with 100 FP claims is queued for human, never demoted by count');
      assert.equal(secRule.recommendedStanding, null);
      const queuedSec = report.fixQueue.queue.find((q) => q.ruleId === 'secrets:hardcoded-key');
      assert.ok(queuedSec, 'secrets rule must appear in the FP control-pair fix queue');
      assert.equal(queuedSec.fpCount, 100);
      assert.equal(queuedSec.distinctRepos, 10);
    });
  });
});
