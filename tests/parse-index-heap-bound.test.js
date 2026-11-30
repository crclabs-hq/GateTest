'use strict';
/**
 * The parse index's cache is bounded in HEAP bytes, not in source characters (hosted OOM, 2026-11-29: the weight was
 * text.length * 4 while an acorn tree costs ~45 B/char, so the "64 MB" cache held ~720 MB and the 512 MB engine child
 * died in `secrets` and `ssrf`). Control pair: a large synthetic repo parsed under a constrained heap completes, and the
 * cache stays under its budget; the old 4 B/char weight is shown to overrun the same heap.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

// Parses `files` distinct synthetic modules of ~`kb` KB each through a default ParseIndex, one at a time (as a module
// run does), then prints the cache weight and entry count.
const CHILD = `
const { ParseIndex } = require(${JSON.stringify(path.join(ROOT, 'src/core/parse-index.js'))});
const [files, kb, bpc] = process.argv.slice(1).map(Number);
const pi = new ParseIndex(process.cwd(), bpc ? { maxWeight: 64 * 1024 * 1024 } : {});
if (bpc) { // reproduce the old under-estimate
  const orig = pi._cache.weigh; pi._cache.weigh = (e) => (e && e.size > 256 ? e.size / 12 : orig(e));
}
for (let i = 0; i < files; i++) {
  let src = '';
  for (let j = 0; src.length < kb * 1024; j++) src += 'function f' + i + '_' + j + '(a, b) { const x = { k: [a, b, ' + j + '], s: "v' + i + '" }; return x.k.length + a * b; }\\n';
  const r = pi.parse('/virtual/f' + i + '.js', src);
  if (!r.ok) { console.log('PARSE_FAIL'); process.exit(3); }
}
console.log(JSON.stringify({ weight: pi._cache.weight, entries: pi._cache.size }));
`;

function run(files, kb, oldWeight) {
  return spawnSync(process.execPath, ['--max-old-space-size=160', '-e', CHILD, String(files), String(kb), oldWeight ? '1' : '0'], {
    encoding: 'utf8', timeout: 100000, cwd: ROOT,
  });
}

test('a large synthetic repo completes under a 160 MB heap and the cache stays within its budget', () => {
  const r = run(400, 40, false); // 16 MB of source, ~770 MB if every tree were kept
  assert.strictEqual(r.status, 0, `child failed: ${String(r.stderr).slice(0, 300)}`);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.ok(out.weight <= 64 * 1024 * 1024, `cache weight ${out.weight} over its budget`);
  assert.ok(out.entries > 0 && out.entries < 400, `cache kept ${out.entries} entries (evicts when full)`);
});

test('control: the old 4 B/char estimate keeps too many trees and overruns the same heap', () => {
  const r = run(400, 40, true);
  assert.notStrictEqual(r.status, 0, 'the under-estimate must exhaust a 160 MB heap, or the positive test proves nothing');
});
