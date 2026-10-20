'use strict';
/**
 * Fixtures shared by tests/report-dir-everywhere.test.js and
 * tests/visual-diff-report-dir.test.js (one definition — Doctrine #4): a temp
 * project, a walk of what a function wrote into it, and an env scope for the
 * two artifact switches.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const paths = require('../../src/core/report-paths');

function fixture(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'm17', version: '1.0.0', dependencies: { lodash: '4.17.21' } }) + '\n');
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'module.exports = (a, b) => a + b;\n');
  return root;
}

/** Every file under dir, posix-relative. */
function walk(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, base, out);
    else out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}

/** Files created inside root by fn (directories created empty count too). */
async function created(root, fn) {
  const before = new Set([...walk(root), ...dirs(root)]);
  await fn();
  return [...walk(root), ...dirs(root)].filter((f) => !before.has(f)).sort();
}

function dirs(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const p = path.join(dir, e.name);
    out.push(path.relative(base, p).split(path.sep).join('/') + '/');
    dirs(p, base, out);
  }
  return out;
}

/** Run fn with exactly these artifact env vars (others removed), then restore. */
async function withArtifactEnv(vars, fn) {
  const keys = [paths.ENV_REPORT_DIR, paths.ENV_NO_ARTIFACTS];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function rm(...dirsToRemove) {
  for (const d of dirsToRemove) fs.rmSync(d, { recursive: true, force: true });
}

module.exports = { fixture, walk, dirs, created, withArtifactEnv, rm };
