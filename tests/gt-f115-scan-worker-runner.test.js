'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..');
const RUNNER_PATH = path.join(ROOT, 'website', 'app', 'lib', 'scan-worker-runner.js');
const runner = require(RUNNER_PATH);
const { runChild } = require('../website/app/lib/scan-worker-child.js');
const { validateScanResult } = require('../website/app/lib/scan-result-schema.js');
const { hostedVerdictOf } = require('../website/app/lib/gate-verdict.js');
const { DEFAULT_MAX_FILE_BYTES } = require('../website/app/lib/snapshot-limits.js');

const makeTempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function packDirToTarGz(dir, topName = 'repo-head') {
  const blocks = [];
  const walk = (cur) => {
    for (const name of fs.readdirSync(cur).sort()) {
      const full = path.join(cur, name);
      const st = fs.lstatSync(full);
      if (st.isDirectory()) { walk(full); continue; }
      if (!st.isFile()) continue;
      const rel = `${topName}/${path.relative(dir, full).split(path.sep).join('/')}`;
      const data = fs.readFileSync(full);
      const hdr = Buffer.alloc(512);
      hdr.write(rel, 0, 100, 'utf8');
      hdr.write('0000644\0', 100, 8, 'ascii');
      hdr.write('0000000\0', 108, 8, 'ascii');
      hdr.write('0000000\0', 116, 8, 'ascii');
      hdr.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
      hdr.write('00000000000\0', 136, 12, 'ascii');
      hdr.fill(0x20, 148, 156);
      hdr[156] = 0x30;
      hdr.write('ustar\0', 257, 6, 'ascii');
      hdr.write('00', 263, 2, 'ascii');
      let sum = 0;
      for (let i = 0; i < 512; i += 1) sum += hdr[i];
      hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
      blocks.push(hdr, data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) blocks.push(Buffer.alloc(pad));
    }
  };
  walk(dir);
  blocks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(blocks));
}

function seedBaseRepo(dir) {
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n.env\n*.pem\n*.key\n');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture-repo', version: '1.0.0' }));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ name: 'fixture-repo', version: '1.0.0', lockfileVersion: 3, packages: {} }));
  fs.writeFileSync(path.join(dir, 'index.js'), 'function add(a, b) { return a + b; }\nmodule.exports = { add };\n');
}

describe('GT-F.115: scan-worker-runner end-to-end via runChild', () => {
  it('positive, quiet, and GitLab authSource controls pass validateScanResult', async () => {
    const defectDir = makeTempDir('gt-f115-defect-'), cleanDir = makeTempDir('gt-f115-clean-');
    const origFetch = globalThis.fetch;
    try {
      seedBaseRepo(defectDir);
      fs.writeFileSync(path.join(defectDir, 'broken.js'), 'const broken = (;\n');
      seedBaseRepo(cleanDir);
      const cleanTar = packDirToTarGz(cleanDir);
      const archives = new Map([
        ['https://codeload.github.com/fixture/defect-repo/tar.gz/HEAD', packDirToTarGz(defectDir)],
        ['https://codeload.github.com/fixture/clean-repo/tar.gz/HEAD', cleanTar],
        ['https://gitlab.com/api/v4/projects/fixture%2Fclean-gl/repository/archive.tar.gz?sha=main', cleanTar],
      ]);
      globalThis.fetch = async (url) => {
        const body = archives.get(String(url));
        return body ? new Response(body, { status: 200, headers: { 'content-type': 'application/gzip', 'content-length': String(body.length) } }) : new Response('not found', { status: 404 });
      };
      const defectAns = await runChild(JSON.stringify({ requireWall: false, runnerPath: RUNNER_PATH, repoUrl: 'https://github.com/fixture/defect-repo', tier: 'quick' }));
      assert.equal(defectAns.ok, true, defectAns.error);
      assert.equal(validateScanResult(defectAns.result).ok, true);
      assert.ok(defectAns.result.totalIssues >= 1 && defectAns.result.findings.some((f) => f && f.file === 'broken.js'));

      const cleanAns = await runChild(JSON.stringify({ requireWall: false, runnerPath: RUNNER_PATH, repoUrl: 'https://github.com/fixture/clean-repo', tier: 'quick' }));
      assert.equal(cleanAns.ok, true, cleanAns.error);
      assert.equal(validateScanResult(cleanAns.result).ok, true);
      assert.equal(cleanAns.result.totalIssues, 0);
      assert.equal(hostedVerdictOf(cleanAns.result).tone, 'green');

      const glAns = await runChild(JSON.stringify({ requireWall: false, runnerPath: RUNNER_PATH, repoUrl: 'https://gitlab.com/fixture/clean-gl', tier: 'quick', token: 'unused-token' }));
      assert.equal(glAns.ok, true, glAns.error);
      assert.equal(glAns.result.authSource, 'anonymous');
    } finally {
      globalThis.fetch = origFetch;
      fs.rmSync(defectDir, { recursive: true, force: true });
      fs.rmSync(cleanDir, { recursive: true, force: true });
    }
  });
});

describe('GT-F.115: hostile & fail-closed controls', () => {
  it('refuses non-HTTPS, SSRF, private IP, raw query/fragment/traversal, and bad refs', () => {
    assert.equal(runner.parseRunnerTarget('https://github.com/acme/widget').ok, true);
    assert.equal(runner.parseRunnerTarget('https://merjax.com/acme/widget.git').ok, true);
    for (const u of [
      '', 'http://github.com/a/b', 'file:///etc/passwd', 'ssh://git@github.com/a/b', 'git://github.com/a/b', 'ext::sh -c id',
      'https://127.0.0.1/a/b', 'https://169.254.169.254/latest/meta-data', 'https://10.0.0.1/a/b', 'https://[::1]/a/b', 'https://localhost/a/b',
      'https://metadata.google.internal/a/b', 'https://user:pass@github.com/a/b', 'https://github.com:443/a/b', 'https://evil.example/a/b',
      'https://github.com/a/b?', 'https://github.com/a/b#', 'https://github.com/a/b/../../../etc/passwd', 'https://github.com/a/%2e%2e/b', 'https://github.com/a\\b',
    ]) assert.equal(runner.parseRunnerTarget(u).ok, false, `must reject ${u}`);
    for (const r of ['--upload-pack=sh', '/etc/passwd', '.', 'main/', 'a//b', 'a..b', 'HEAD@{1}', 'HEAD~1', 'HEAD^']) assert.equal(runner.validateRef(r, 'ref').ok, false, r);
    assert.equal(runner.validateRef('refs/heads/feat/gt-f115', 'ref').ok, true);
  });

  it('refuses missing/traversal/symlink workdirs, unknown tiers, and bad tokens', async () => {
    const dir = makeTempDir('gt-f115-wd-'), file = path.join(dir, 'not-a-dir.txt');
    const linkDir = path.join(os.tmpdir(), `gt-f115-link-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    fs.writeFileSync(file, 'x');
    fs.symlinkSync(dir, linkDir);
    try {
      for (const badWd of [undefined, '', './rel', path.join(dir, 'missing'), file, linkDir, `${linkDir}/`, path.parse(dir).root, `${dir}/../${path.basename(dir)}`, `${dir};id`]) {
        assert.equal(runner.validateWorkdir(badWd).ok, false, `must reject ${badWd}`);
      }
      for (const badTier of [undefined, '', 'bogus', 'quick_shadow', 'full;id']) assert.equal(runner.parseRunnerTier(badTier).ok, false);
      await assert.rejects(() => runner.runScan('https://github.com/a/b', 'unknown', { workdir: dir }), /\[ERR_INVALID_TIER\]/);
      await assert.rejects(() => runner.runScan('https://169.254.169.254/a/b', 'quick', { workdir: dir }), /\[ERR_INVALID_TARGET\]/);
      await assert.rejects(() => runner.runScan('https://github.com/a/b', 'quick', { workdir: `${linkDir}/` }), /\[ERR_INVALID_WORKDIR\]/);
      await assert.rejects(() => runner.runScan('https://github.com/a/b', 'quick', { workdir: dir, ref: '/etc/passwd' }), /\[ERR_INVALID_REF\]/);
      await assert.rejects(() => runner.runScan('https://github.com/a/b', 'quick', { workdir: dir, token: 'abc\r\nX: 1' }), /\[ERR_INVALID_TOKEN\]/);
    } finally { fs.rmSync(linkDir, { force: true }); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('blocks hostile .gatetest/modules/evil.js, marks oversize files non-green, and rejects escaping symlinks', async () => {
    const repoDir = makeTempDir('gt-f115-evil-'), outsideDir = makeTempDir('gt-f115-out-');
    const marker = path.join(outsideDir, 'pwned.txt');
    try {
      seedBaseRepo(repoDir);
      fs.mkdirSync(path.join(repoDir, '.gatetest', 'modules'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, '.gatetest', 'modules', 'evil.js'), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'pwned'); throw new Error('pwned');\n`);
      const res = await runner.runScan('https://github.com/fixture/hostile', 'quick', { workdir: repoDir });
      assert.equal(fs.existsSync(marker), false, 'custom module must NEVER execute under hosted: true');
      assert.equal(validateScanResult(res).ok, true);
      assert.ok(res.engineMeta.deferred.some((d) => d && d.module === 'evil' && /hosted scans never load/i.test(d.reason)));
      fs.writeFileSync(path.join(repoDir, 'huge.txt'), 'a'.repeat(DEFAULT_MAX_FILE_BYTES + 16));
      const overRes = await runner.runScan('https://github.com/fixture/oversize', 'quick', { workdir: repoDir });
      assert.equal(validateScanResult(overRes).ok, true);
      assert.equal(overRes.coverageTruncated, true);
      assert.match(overRes.coverageReason, /oversize_file/);
      assert.notEqual(hostedVerdictOf(overRes).tone, 'green');
      fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'top-secret');
      fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(repoDir, 'escape-link'));
      await assert.rejects(() => runner.runScan('https://github.com/fixture/hostile', 'quick', { workdir: repoDir }), /\[ERR_UNSAFE_TREE\]/);
    } finally { fs.rmSync(repoDir, { recursive: true, force: true }); fs.rmSync(outsideDir, { recursive: true, force: true }); }
  });

  it('three-state honesty: hostedVerdictOf is non-green for not-checked, skipped, error, all-crashed, filesSkipped, and >64 meta keys', () => {
    const bigMeta = { tier: 'evil', notCheckedModules: [], ...Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`k${i}`, i])) };
    const poisoned = JSON.parse('{"__proto__":{"p":1},"ok":true}');
    const cases = [
      { modules: [{ name: 'syntax', status: 'passed', checks: 1, issues: 0, notChecked: 'parser unavailable', bands: {} }], findings: [poisoned], engineMeta: bigMeta },
      { modules: [{ name: 'secrets', status: 'skipped', checks: 0, issues: 0 }], engineMeta: {} },
      { modules: [{ name: 'codeQuality', status: 'error', checks: 0, issues: 0, error: 'boom' }], engineMeta: {} },
      { modules: [{ name: 'syntax', status: 'passed', checks: 1, issues: 0 }], engineMeta: { filesSkipped: 2 } },
      { modules: [{ name: 'syntax', status: 'passed', checks: 1, issues: 0 }], engineMeta: { workspaceTruncated: true } },
    ];
    for (const c of cases) {
      const out = runner.buildValidatedResult({ ...c, totalIssues: 0, duration: 5 }, { tier: 'quick', filesAnalysed: 1, filesInRepo: 1 });
      assert.equal(validateScanResult(out).ok, true);
      assert.equal(out.notChecked, true);
      assert.notEqual(hostedVerdictOf(out).tone, 'green');
    }
    const ncBig = runner.buildValidatedResult({ ...cases[0], totalIssues: 0 }, { tier: 'quick', filesAnalysed: 1, filesInRepo: 1 });
    assert.equal(ncBig.engineMeta.tier, 'quick');
    assert.equal(ncBig.engineMeta.notCheckedModules[0].name, 'syntax');
    assert.equal(Object.prototype.hasOwnProperty.call(ncBig.modules[0], 'bands'), false);
    const allCrashed = runner.buildValidatedResult({ modules: [{ name: 'syntax', status: 'error', error: 'crash' }], totalIssues: 0, engineMeta: {} }, { tier: 'quick' });
    assert.equal(allCrashed.status, 'failed');
    assert.equal(allCrashed.notChecked, true);
    assert.notEqual(hostedVerdictOf(allCrashed).tone, 'green');
  });
});

describe('GT-F.115: static isolation audit of scan-worker-runner.js', () => {
  it('has zero DB/stripe/secrets imports, zero console calls, and zero process.env reads', () => {
    const src = fs.readFileSync(RUNNER_PATH, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/[^\n]*/gm, '');
    const reqs = [...src.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
    assert.ok(reqs.length >= 5);
    for (const r of reqs) assert.doesNotMatch(r, /(^|\/)(db|db-driver|pg|postgres|stripe|secrets|scan-worker-db|scan-queue-store|scan-executor)(\b|\/)/i, r);
    assert.doesNotMatch(src, /\bconsole\.\w+\(/);
    assert.doesNotMatch(src, /\bprocess\.env\b/);
  });
});
