// =============================================================================
// duplicate-code — two-pass index keeps memory bounded and output unchanged
// =============================================================================
// The module used to keep a location object plus a snippet string for EVERY
// window of EVERY file (273 MB live on a 3,830-file repository, which ran the
// 512 MB hosted engine child out of memory). It now keeps two typed numbers
// per window and builds locations only for hashes seen in a second file.
//   (a) control pair: fixed fixtures report exactly the pinned checks;
//   (b) bound: ~2,000 files x 600 unique lines stay under a heap ceiling;
//   (c) a window whose FNV hash is a negative int32 is still found.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const DuplicateCode = require('../src/modules/duplicate-code');

function codeBlock(tag, n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(`  const ${tag}${i} = compute${tag}${i}(input, ${tag}${i}Options);`);
  return out;
}

async function run(root) {
  const checks = [];
  const result = {
    checks,
    addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); },
    addInfo() {},
  };
  await new DuplicateCode().run(result, { projectRoot: root });
  return checks.map((c) => ({ name: c.name, passed: c.passed, message: c.message, line: c.line }));
}

function tree(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-dupmem-'));
  for (const [rel, lines] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, lines.join('\n') + '\n');
  }
  return root;
}

// Same FNV-1a as the module, kept here only to FIND a negative-int32 block.
function rawHash(lines) {
  let hash = 0x811c9dc5;
  for (const line of lines) {
    for (let i = 0; i < line.length; i++) { hash ^= line.charCodeAt(i); hash = (hash * 0x01000193) >>> 0; }
    hash ^= 0x0a;
  }
  return hash | 0;
}

describe('duplicate-code memory — control pair (output unchanged)', () => {
  it('reports the pinned checks for a fixed multi-file tree', async () => {
    const shared = codeBlock('shared', 9);
    const three = codeBlock('three', 7);
    const root = tree({
      'src/a.js': ['// a', ...shared, 'module.exports = 1;', ...three],
      'src/b.js': ['// b', 'const x = 1;', ...shared, ...three],
      'src/c.js': [...three, 'const y = 2;'],
      'src/solo.js': codeBlock('solo', 10),
      'src/tests/ignored.js': shared,
    });
    try {
      assert.deepStrictEqual(await run(root), [
        { name: 'duplicate-code:src/a.js:2', passed: false,
          message: '6+ line block duplicated in 2 files: src/a.js:2, src/b.js:3', line: 2 },
        { name: 'duplicate-code:src/a.js:12', passed: false,
          message: '6+ line block duplicated in 3 files: src/a.js:12, src/b.js:12, src/c.js:1', line: 12 },
        { name: 'duplicate-code:src/a.js:14', passed: false,
          message: '6+ line block duplicated in 2 files: src/a.js:14, src/b.js:14', line: 14 },
      ]);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('stays quiet on unique code (idiom beside the duplicate)', async () => {
    const root = tree({ 'src/a.js': codeBlock('p', 12), 'src/b.js': codeBlock('q', 12) });
    try {
      const r = await run(root);
      assert.strictEqual(r.length, 1);
      assert.strictEqual(r[0].name, 'duplicate-code:clean');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('duplicate-code memory — negative int32 hash', () => {
  it('finds a duplicate whose window hash is negative as int32', async () => {
    let block = null;
    for (let n = 0; n < 400 && !block; n++) {
      const cand = codeBlock(`neg${n}x`, 6);
      const norm = cand.map((l) => l.trim().replace(/\b\d+(\.\d+)?\b/g, '__NUM__'));
      if (rawHash(norm) < 0) block = cand;
    }
    assert.ok(block, 'test setup: need a block whose int32 hash is negative');
    const root = tree({ 'src/a.js': block, 'src/b.js': ['const z = 1;', ...block] });
    try {
      const r = await run(root);
      assert.ok(r.some((c) => !c.passed && c.name.startsWith('duplicate-code:')), JSON.stringify(r));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('duplicate-code memory — bound on a large tree', () => {
  // A hard V8 heap cap is the bound: the old per-window objects (~1.2M of them,
  // ~842 B each plus snippets) cannot fit in 160 MB and die with an OOM abort;
  // the two-pass index (two typed numbers per window) completes. The tree is
  // written by the child under the SAME cap, so only the module can be blamed.
  function runUnderCap(modulePath, capMb) {
    const child = `
      const fs = require('fs'), os = require('os'), path = require('path');
      const DuplicateCode = require(${JSON.stringify(modulePath)});
      const root = process.env.DUPMEM_ROOT;
      for (let f = 0; f < 2000; f++) {
        const lines = [];
        for (let i = 0; i < 600; i++) lines.push('  const v' + f + 'x' + i + ' = fn' + f + 'x' + i + '(arg' + i + ', opt' + f + ');');
        fs.mkdirSync(path.join(root, 'd' + (f % 40)), { recursive: true });
        fs.writeFileSync(path.join(root, 'd' + (f % 40), 'f' + f + '.js'), lines.join('\\n'));
      }
      global.gc();
      const before = process.memoryUsage().heapUsed;
      let n = 0;
      new DuplicateCode().run({ addCheck() { n++; }, addInfo() {} }, { projectRoot: root }).then(() => {
        console.log(JSON.stringify({ done: true, checks: n, heapMb: Math.round((process.memoryUsage().heapUsed - before) / 1048576) }));
      });
    `;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-dupmem-big-'));
    try {
      return spawnSync(process.execPath, ['--expose-gc', `--max-old-space-size=${capMb}`, '-e', child],
        { encoding: 'utf8', timeout: 100000, env: { ...process.env, DUPMEM_ROOT: root } });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }

  it('completes 2,000 files x 600 unique lines inside a 160 MB heap', () => {
    const r = runUnderCap(require.resolve('../src/modules/duplicate-code'), 160);
    assert.strictEqual(r.status, 0, `module ran out of memory: ${(r.stderr || '').slice(0, 300)}`);
    const out = JSON.parse(r.stdout.trim().split('\n').pop());
    // (32-bit hashes collide at ~1.2M windows, so findings may appear; that is
    // pre-existing behaviour and not what this test pins.)
    assert.strictEqual(out.done, true);
  });

  it('positive control: the same tree runs a per-window-object index out of the same heap', () => {
    const oldPath = path.join(os.tmpdir(), `gt-dupmem-old-${process.pid}.js`);
    // Reconstruction of the old shape: a location object and snippet per window.
    fs.writeFileSync(oldPath, `
      module.exports = class Old {
        async run(_r, cfg) {
          const fs = require('fs'), path = require('path');
          const map = new Map();
          for (const d of fs.readdirSync(cfg.projectRoot)) for (const f of fs.readdirSync(path.join(cfg.projectRoot, d))) {
            const file = path.join(cfg.projectRoot, d, f);
            const raw = fs.readFileSync(file, 'utf-8').split('\\n');
            for (let i = 0; i <= raw.length - 6; i++) {
              const h = (i * 2654435761 + file.length * 40503 + map.size) >>> 0;
              map.set(h + ':' + map.size, [{ file, relFile: file, startLine: i + 1, endLine: i + 6, snippet: raw.slice(i, i + 6).join('\\n') }]);
            }
          }
        }
      };`);
    try {
      const r = runUnderCap(oldPath, 160);
      assert.notStrictEqual(r.status, 0, 'control: the per-window shape must not fit in 160 MB, else the cap proves nothing');
    } finally { fs.rmSync(oldPath, { force: true }); }
  });
});
