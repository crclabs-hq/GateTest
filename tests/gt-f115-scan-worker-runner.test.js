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

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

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
  it('positive & quiet controls through runChild pass validateScanResult with real temp repos', async () => {
    const defectDir = makeTempDir('gt-f115-defect-');
    const cleanDir = makeTempDir('gt-f115-clean-');
    const origFetch = globalThis.fetch;
    try {
      seedBaseRepo(defectDir);
      fs.writeFileSync(path.join(defectDir, 'broken.js'), 'const broken = (;\n');
      seedBaseRepo(cleanDir);

      const archives = new Map([
        ['https://codeload.github.com/fixture/defect-repo/tar.gz/HEAD', packDirToTarGz(defectDir)],
        ['https://codeload.github.com/fixture/clean-repo/tar.gz/HEAD', packDirToTarGz(cleanDir)],
      ]);
      globalThis.fetch = async (url) => {
        const body = archives.get(String(url));
        if (!body) return new Response('not found', { status: 404 });
        return new Response(body, { status: 200, headers: { 'content-type': 'application/gzip', 'content-length': String(body.length) } });
      };

      const defectAns = await runChild(JSON.stringify({
        requireWall: false, runnerPath: RUNNER_PATH, repoUrl: 'https://github.com/fixture/defect-repo', tier: 'quick',
      }));
      assert.equal(defectAns.ok, true, defectAns.error);
      const vDefect = validateScanResult(defectAns.result);
      assert.equal(vDefect.ok, true, JSON.stringify(vDefect.problems));
      assert.equal(defectAns.result.status, 'complete');
      assert.equal(defectAns.result.engine, 'cli');
      assert.ok(defectAns.result.totalIssues >= 1);
      assert.ok(defectAns.result.findings.some((f) => f && f.file === 'broken.js'));

      const cleanAns = await runChild(JSON.stringify({
        requireWall: false, runnerPath: RUNNER_PATH, repoUrl: 'https://github.com/fixture/clean-repo', tier: 'quick',
      }));
      assert.equal(cleanAns.ok, true, cleanAns.error);
      const vClean = validateScanResult(cleanAns.result);
      assert.equal(vClean.ok, true, JSON.stringify(vClean.problems));
      assert.equal(cleanAns.result.status, 'complete');
      assert.equal(cleanAns.result.totalIssues, 0);
      assert.equal(cleanAns.result.findings.length, 0);
      assert.equal(cleanAns.result.engineMeta.gateStatus, 'PASSED');
    } finally {
      globalThis.fetch = origFetch;
      fs.rmSync(defectDir, { recursive: true, force: true });
      fs.rmSync(cleanDir, { recursive: true, force: true });
    }
  });
});

describe('GT-F.115: hostile & fail-closed controls', () => {
  it('refuses non-HTTPS, SSRF, private IP, metadata, credential, and unknown-host repoUrls', () => {
    const valid = runner.parseRunnerTarget('https://github.com/acme/widget');
    assert.equal(valid.ok, true);
    assert.equal(valid.host, 'github');
    const merjax = runner.parseRunnerTarget('https://merjax.com/acme/widget.git');
    assert.equal(merjax.ok, true);
    assert.equal(merjax.host, 'gluecron');
    const badUrls = [
      '', 'http://github.com/a/b', 'file:///etc/passwd', 'ssh://git@github.com/a/b', 'git://github.com/a/b',
      'ext::sh -c id', 'git@github.com:a/b.git', 'https://127.0.0.1/a/b', 'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.1/a/b', 'https://[::1]/a/b', 'https://localhost/a/b', 'https://metadata.google.internal/a/b',
      'https://user:pass@github.com/a/b', 'https://github.com:443/a/b', 'https://evil.example/a/b', 'https://github.com/a/b;id',
    ];
    for (const u of badUrls) assert.equal(runner.parseRunnerTarget(u).ok, false, `must reject ${u}`);
  });

  it('refuses invalid/missing/traversal workdirs, unknown tiers, and bad refs/tokens', async () => {
    const dir = makeTempDir('gt-f115-wd-');
    const file = path.join(dir, 'not-a-dir.txt');
    fs.writeFileSync(file, 'x');
    try {
      for (const badWd of [undefined, '', './rel', path.join(dir, 'missing'), file, path.parse(dir).root, `${dir}/../${path.basename(dir)}`, `${dir};id`]) {
        assert.equal(runner.validateWorkdir(badWd).ok, false, `must reject workdir ${badWd}`);
      }
      for (const badTier of [undefined, '', 'bogus', 'quick_shadow', 'full;id']) {
        assert.equal(runner.parseRunnerTier(badTier).ok, false, `must reject tier ${badTier}`);
      }
      await assert.rejects(() => runner.runScan('https://github.com/a/b', 'unknown', { workdir: dir }), /\[ERR_INVALID_TIER\]/);
      await assert.rejects(() => runner.runScan('https://169.254.169.254/a/b', 'quick', { workdir: dir }), /\[ERR_INVALID_TARGET\]/);
      await assert.rejects(() => runner.runScan('https://github.com/a/b', 'quick', { workdir: `${dir}/../escape` }), /\[ERR_INVALID_WORKDIR\]/);
      await assert.rejects(() => runner.runScan('https://github.com/a/b', 'quick', { workdir: dir, ref: '--upload-pack=sh' }), /\[ERR_INVALID_REF\]/);
      await assert.rejects(() => runner.runScan('https://github.com/a/b', 'quick', { workdir: dir, token: 'abc\r\nX: 1' }), /\[ERR_INVALID_TOKEN\]/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('blocks hostile .gatetest/modules/evil.js under hosted: true and rejects escaping symlinks', async () => {
    const repoDir = makeTempDir('gt-f115-evil-');
    const outsideDir = makeTempDir('gt-f115-out-');
    const marker = path.join(outsideDir, 'pwned.txt');
    try {
      seedBaseRepo(repoDir);
      fs.mkdirSync(path.join(repoDir, '.gatetest', 'modules'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, '.gatetest', 'modules', 'evil.js'), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'pwned'); throw new Error('pwned');\n`);
      const res = await runner.runScan('https://github.com/fixture/hostile', 'quick', { workdir: repoDir });
      assert.equal(fs.existsSync(marker), false, 'custom module must NEVER execute under hosted: true');
      assert.equal(validateScanResult(res).ok, true);
      assert.ok(res.engineMeta.deferred.some((d) => d && d.module === 'evil' && /hosted scans never load/i.test(d.reason)));

      fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'top-secret');
      fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(repoDir, 'escape-link'));
      await assert.rejects(() => runner.runScan('https://github.com/fixture/hostile', 'quick', { workdir: repoDir }), /\[ERR_UNSAFE_TREE\]/);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('buildValidatedResult strips unknown/forbidden keys and never fakes a pass on engine failure', () => {
    const poisoned = JSON.parse('{"__proto__":{"p":1},"ok":true,"bad":null}');
    const out = runner.buildValidatedResult({
      modules: [{ name: 'syntax', status: 'passed', checks: 1, issues: 0, duration: 5, bands: { error: 0 }, findings: [{ x: 1 }] }],
      totalIssues: 0, duration: 10, findings: [poisoned], engineMeta: { gateStatus: 'PASSED', extra: NaN },
    }, { tier: 'quick', filesAnalysed: 1, filesInRepo: 1 });
    assert.equal(validateScanResult(out).ok, true);
    assert.equal(Object.prototype.hasOwnProperty.call(out.modules[0], 'bands'), false);
    assert.equal(out.engineMeta.extra, null);

    const failed = runner.buildValidatedResult({ modules: [], totalIssues: 0, engineMeta: { error: 'boom' } }, { tier: 'quick' });
    assert.equal(validateScanResult(failed).ok, true);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.notChecked, true);
  });
});

describe('GT-F.115: static isolation audit of scan-worker-runner.js', () => {
  it('has zero DB/stripe/secrets imports, zero console calls, and zero process.env reads', () => {
    const raw = fs.readFileSync(RUNNER_PATH, 'utf8');
    const src = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/[^\n]*/gm, '');
    const reqs = [...src.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
    assert.ok(reqs.length >= 5, 'control: static audit read require() calls');
    for (const r of reqs) {
      assert.doesNotMatch(r, /(^|\/)(db|db-driver|pg|postgres|stripe|secrets|scan-worker-db|scan-queue-store|scan-executor)(\b|\/)/i, `forbidden import: ${r}`);
    }
    assert.doesNotMatch(src, /\bconsole\.\w+\(/, 'must not write to console');
    assert.doesNotMatch(src, /\bprocess\.env\b/, 'must not read process.env');
  });
});
