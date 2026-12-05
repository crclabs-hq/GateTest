#!/usr/bin/env node
'use strict';

// Keeps the nightly's evidence under the platform's upload limit. Run 39
// (2026-11-30) assembled 332 MB, the upload was refused (HTTP 413) and nothing
// was kept. Only test-results/ is trimmed, largest file first; the results,
// the summary, the log and every error-context.md always go up. What was left
// out is printed, so a missing screenshot is never read as one never taken.
//
// Usage: e2e-artifact-bound.js <artifact dir> <max MB>
// Exit: 0 within the limit; 1 the files that must go up alone are over it;
// 2 usage or an unreadable directory.

const fs = require('node:fs');
const path = require('node:path');

function listFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return listFiles(p);
    return e.isFile() ? [{ path: p, size: fs.statSync(p).size }] : [];
  });
}

/**
 * @param {string} dir the assembled artifact
 * @param {number} maxBytes
 * @returns {{total: number, removed: number, removedBytes: number}}
 */
function bound(dir, maxBytes) {
  const files = listFiles(dir);
  const results = path.join(dir, 'test-results') + path.sep;
  let total = files.reduce((n, f) => n + f.size, 0);
  const trimmable = files
    .filter((f) => f.path.startsWith(results) && !f.path.endsWith('.md'))
    .sort((a, b) => b.size - a.size || (a.path < b.path ? -1 : 1));
  let removed = 0;
  let removedBytes = 0;
  for (const f of trimmable) {
    if (total <= maxBytes) break;
    fs.rmSync(f.path);
    total -= f.size;
    removed += 1;
    removedBytes += f.size;
  }
  return { total, removed, removedBytes };
}

const mb = (n) => `${(n / (1024 * 1024)).toFixed(1)} MB`;

function main(argv, io = process) {
  const [dir, max] = argv;
  if (!dir || !(Number(max) > 0)) {
    io.stderr.write('usage: e2e-artifact-bound.js <artifact dir> <max MB>\n');
    return 2;
  }
  let r;
  try {
    r = bound(dir, Number(max) * 1024 * 1024);
  } catch (err) {
    io.stderr.write(`artifact: not bounded (${err.message})\n`);
    return 2;
  }
  io.stdout.write(`artifact bound: ${mb(r.total)} kept, ${r.removed} test-results file(s) (${mb(r.removedBytes)}) left out to stay under ${max} MB\n`);
  if (r.total <= Number(max) * 1024 * 1024) return 0;
  io.stderr.write(`artifact: still over ${max} MB with nothing left to leave out; the upload may be refused\n`);
  return 1;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { bound, main };
