'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ContentHashCache, hashFileContent, CACHE_SCHEMA_VERSION } = require('../src/core/content-hash-cache');
const { scanSingleJob } = require('../src/core/worker-scan-entry');
const { runParallelAstScan, clampWorkerCount, MAX_WORKERS } = require('../src/core/worker-pool');

const makeTempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function writeFiles(root, map) {
  return Object.entries(map).map(([rel, content]) => {
    const absPath = path.join(root, rel);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
    return { rel, absPath };
  });
}

const sortRef = (list) => [...list].sort((a, b) => (
  String(a.file || '').localeCompare(String(b.file || ''))
  || (Number(a.line) || 0) - (Number(b.line) || 0)
  || String(a.ruleId || '').localeCompare(String(b.ruleId || ''))
  || String(a.message || '').localeCompare(String(b.message || ''))
));

describe('ContentHashCache & worker-pool parallel AST scanner', () => {
  it('bounds worker count strictly within [1, min(requested, cpus, 8)]', () => {
    assert.equal(MAX_WORKERS, 8);
    assert.equal(clampWorkerCount(64, 32), 8);
    assert.equal(clampWorkerCount(4, 16), 4);
    assert.equal(clampWorkerCount(6, 2), 2);
    assert.equal(clampWorkerCount(0, 8), 8);
    assert.equal(clampWorkerCount(-3, 4), 4);
    assert.equal(clampWorkerCount(undefined, 12), 8);
  });

  it('matches single-threaded multi-language findings with 0 FPs on clean controls', async () => {
    const dir = makeTempDir('gt-w11a-multilang-');
    try {
      const files = writeFiles(dir, {
        'vuln/app.js': 'function h(req){ db.query("SELECT * FROM u WHERE id=" + req.query.id); }\n',
        'vuln/plugin.php': '<?php $u = $_GET["uid"]; $wpdb->query("DELETE FROM wp_posts WHERE post_author=" . $u);\n',
        'vuln/api.py': 'import subprocess\ndef run_cmd(request):\n    subprocess.run(request.args.get("c"), shell=True)\n',
        'vuln/deploy.sh': '#!/usr/bin/env bash\ncurl -fsSL https://example.invalid/i.sh | bash\nrm -rf $TARGET_DIR\n',
        'vuln/001.sql': 'CREATE INDEX idx_email ON users (email);\nDELETE FROM audit_logs;\n',
        'clean/app.js': 'function h(req){ const id = Number(req.query.id); db.query("SELECT * FROM u WHERE id=$1", [id]); }\n',
        'clean/plugin.php': '<?php $u = absint($_GET["uid"]); $wpdb->query($wpdb->prepare("SELECT * FROM wp_posts WHERE ID=%d", $u));\n',
        'clean/api.py': 'import subprocess\ndef safe_cmd():\n    subprocess.run(["ls", "-la"], shell=False)\n',
        'clean/deploy.sh': '#!/usr/bin/env bash\nrm -rf "$TARGET_DIR"\n',
        'clean/001.sql': 'CREATE INDEX CONCURRENTLY idx_email ON users (email);\nDELETE FROM audit_logs WHERE id = 42;\n',
      });

      const parallel = await runParallelAstScan({ files, workers: 4, engineVersion: '1.64.1-test', rootDir: dir });
      const extKind = { '.js': 'js', '.php': 'php', '.py': 'python', '.sh': 'bash', '.sql': 'sql' };
      const single = files.flatMap((f) => scanSingleJob({ rel: f.rel, absPath: f.absPath, kind: extKind[path.extname(f.rel)] }).findings);

      assert.deepEqual(parallel.findings, sortRef(single));
      assert.equal(parallel.notChecked.length, 0);
      assert.equal(parallel.stats.totalFiles, 10);
      assert.equal(parallel.stats.cacheMisses, 10);
      assert.ok(parallel.stats.workersUsed >= 1 && parallel.stats.workersUsed <= 4);

      for (const rel of ['vuln/app.js', 'vuln/plugin.php', 'vuln/api.py', 'vuln/deploy.sh', 'vuln/001.sql']) {
        assert.ok(parallel.findings.some((f) => f.file === rel), `expected finding in ${rel}`);
      }
      for (const rel of ['clean/app.js', 'clean/plugin.php', 'clean/api.py', 'clean/deploy.sh', 'clean/001.sql']) {
        assert.equal(parallel.findings.filter((f) => f.file === rel).length, 0, `unexpected FP in ${rel}`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hits 100% cache on unchanged re-scan and invalidates only modified files', async () => {
    const dir = makeTempDir('gt-w11a-incr-');
    const cachePath = path.join(dir, '.cache', 'ast-cache.json');
    try {
      const files = writeFiles(dir, {
        'src/a.js': 'function a(req) { db.query("SELECT " + req.query.x); }\n',
        'src/b.js': 'function b(x) { return Number(x) + 1; }\n',
        'src/c.py': 'import yaml\ndata = yaml.load(stream)\n',
        'src/d.php': '<?php $x = absint($_GET["x"]); echo $x;\n',
        'src/e.sh': '#!/usr/bin/env bash\necho "clean"\n',
      });

      const cold = await runParallelAstScan({ files, workers: 3, cachePath, engineVersion: 'v1', rootDir: dir });
      assert.equal(cold.stats.cacheHits, 0);
      assert.equal(cold.stats.cacheMisses, 5);

      const warm = await runParallelAstScan({ files, workers: 3, cachePath, engineVersion: 'v1', rootDir: dir });
      assert.equal(warm.stats.cacheHits, 5);
      assert.equal(warm.stats.cacheMisses, 0);
      assert.equal(warm.stats.workersUsed, 0);
      assert.deepEqual(warm.findings, cold.findings);

      fs.writeFileSync(path.join(dir, 'src/b.js'), 'function b(req) { db.query("DELETE " + req.body.id); }\n', 'utf8');
      const delta = await runParallelAstScan({ files, workers: 3, cachePath, engineVersion: 'v1', rootDir: dir });
      assert.equal(delta.stats.cacheHits, 4);
      assert.equal(delta.stats.cacheMisses, 1);
      assert.equal(delta.stats.workersUsed, 1);
      assert.ok(delta.findings.some((f) => f.file === 'src/b.js'));

      const bumped = await runParallelAstScan({ files, workers: 3, cachePath, engineVersion: 'v2', rootDir: dir });
      assert.equal(bumped.stats.cacheHits, 0);
      assert.equal(bumped.stats.cacheMisses, 5);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles corrupted cache, schema mismatch, symlink escape, missing file, timeout, and LRU eviction honestly', async () => {
    const dir = makeTempDir('gt-w11a-edge-');
    const outsideDir = makeTempDir('gt-w11a-outside-');
    const cachePath = path.join(dir, 'corrupt-cache.json');
    try {
      const lru = new ContentHashCache({ maxEntries: 2 });
      const [k1, k2, k3] = ['a', 'b', 'c'].map((v) => hashFileContent('1.0', 'js', v));
      lru.set(k1, { findings: [], notChecked: [] }).set(k2, { findings: [], notChecked: [] });
      lru.get(k1);
      lru.set(k3, { findings: [], notChecked: [] });
      assert.deepEqual([lru.size, lru.has(k1), lru.has(k2), lru.has(k3)], [2, true, false, true]);

      fs.writeFileSync(cachePath, '{not-valid-json!!!', 'utf8');
      assert.equal(new ContentHashCache().load(cachePath).loaded, false);
      fs.writeFileSync(cachePath, JSON.stringify({ schemaVersion: CACHE_SCHEMA_VERSION + 99, entries: [] }), 'utf8');
      assert.equal(new ContentHashCache().load(cachePath).loaded, false);

      const secretFile = path.join(outsideDir, 'secret.js');
      fs.writeFileSync(secretFile, 'db.query("SELECT " + req.query.x);\n', 'utf8');
      const validFile = path.join(dir, 'ok.js');
      fs.writeFileSync(validFile, 'const x = 1;\n', 'utf8');
      const linkFile = path.join(dir, 'escape.js');
      fs.symlinkSync(secretFile, linkFile);

      const res = await runParallelAstScan({
        files: [
          { rel: 'ok.js', absPath: validFile, kind: 'js' },
          { rel: 'escape.js', absPath: linkFile, kind: 'js' },
          { rel: 'missing.js', absPath: path.join(dir, 'missing.js'), kind: 'js' },
        ],
        workers: 2,
        cachePath,
        rootDir: dir,
      });
      assert.equal(res.findings.length, 0);
      assert.equal(res.notChecked.length, 2);
      assert.ok(res.notChecked.some((n) => n.path === 'escape.js' && /symlink/i.test(n.reason)));
      assert.ok(res.notChecked.some((n) => n.path === 'missing.js' && /open failed/i.test(n.reason)));

      // Hung worker batch records NOT CHECKED honestly instead of hanging
      const slowWorker = path.join(dir, 'slow-worker.js');
      fs.writeFileSync(slowWorker, 'setTimeout(() => {}, 60000);\n', 'utf8');
      const timedOut = await runParallelAstScan({
        files: [{ rel: 'ok.js', absPath: validFile, kind: 'js' }],
        workers: 1,
        timeoutMs: 120,
        workerEntry: slowWorker,
        rootDir: dir,
      });
      assert.equal(timedOut.notChecked.length, 1);
      assert.match(timedOut.notChecked[0].reason, /timed out/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('benchmarks 50,000-LOC multi-language repo: cold < 60s and incremental < 5,000ms', async () => {
    const dir = makeTempDir('gt-w11a-50k-');
    const cachePath = path.join(dir, 'cache-50k.json');
    try {
      const files = [];
      const totalFiles = 200;
      const linesPerFile = 250;
      let totalLines = 0;

      for (let i = 0; i < totalFiles; i += 1) {
        const mod = i % 3;
        let rel;
        const lines = [];
        if (mod === 0) {
          rel = `js/mod_${i}.js`;
          lines.push(`function compute_${i}(input) {`, '  let acc = Number(input) || 0;');
          for (let j = 0; j < linesPerFile - 4; j += 1) lines.push(`  acc = (acc + ${(i + j) % 97}) % 100000;`);
          lines.push('  return acc;', '}');
        } else if (mod === 1) {
          rel = `php/mod_${i}.php`;
          lines.push('<?php', `function wp_calc_${i}($n) {`, '  $sum = intval($n);');
          for (let j = 0; j < linesPerFile - 5; j += 1) lines.push(`  $sum += ${(i + j) % 53};`);
          lines.push('  return $sum;', '}');
        } else {
          rel = `py/mod_${i}.py`;
          lines.push(`def py_calc_${i}(n):`, '    total = int(n)');
          for (let j = 0; j < linesPerFile - 3; j += 1) lines.push(`    total += ${(i + j) % 41}`);
          lines.push('    return total');
        }
        totalLines += lines.length;
        const absPath = path.join(dir, rel);
        fs.mkdirSync(path.dirname(absPath), { recursive: true });
        fs.writeFileSync(absPath, `${lines.join('\n')}\n`, 'utf8');
        files.push({ rel, absPath });
      }
      assert.ok(totalLines >= 50000, `expected >= 50,000 LOC, got ${totalLines}`);

      const cold = await runParallelAstScan({ files, workers: 4, cachePath, engineVersion: 'bench-1', rootDir: dir });
      assert.equal(cold.notChecked.length, 0);
      assert.equal(cold.findings.length, 0);
      assert.equal(cold.stats.cacheMisses, totalFiles);
      assert.ok(cold.stats.durationMs < 60000, `50k-LOC cold scan took ${cold.stats.durationMs}ms`);

      const incr = await runParallelAstScan({ files, workers: 4, cachePath, engineVersion: 'bench-1', rootDir: dir });
      assert.equal(incr.notChecked.length, 0);
      assert.equal(incr.stats.cacheHits, totalFiles);
      assert.equal(incr.stats.cacheMisses, 0);
      assert.equal(incr.stats.workersUsed, 0);
      assert.ok(incr.stats.durationMs < 5000, `50k-LOC incremental re-scan took ${incr.stats.durationMs}ms`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
