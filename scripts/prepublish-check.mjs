#!/usr/bin/env node
// Prepublish gate (ADR-035 / GT-F.327). Cross-platform, fast (<15s), fail-closed:
//   1. `lib/` mirrors `website/app/lib/` (`scripts/sync-lib.js --check`).
//   2. Static module loader map is in sync (`scripts/generate-module-loader-map.js --check`).
//   3. Source and compiled `dist/` CLI list all built-in modules cleanly.
//   4. Compiled `dist/` contains zero `.map` files and passes proprietary audit
//      (fails closed when `package.json` ships `dist/` or `--strict-audit` is
//      passed and `dist/gatetest.js` is absent).
//   5. Optional `--with-tests` runs the full suite via `scripts/run-tests.js`
//      (omitted by default inside `prepublishOnly` because publish workflows
//      run the sharded test suite beforehand and `npm-release.js` enforces a
//      300s `NPM_TIMEOUT_MS` budget around `npm publish`).

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function step(name, args, opts = {}) {
  const r = spawnSync(process.execPath, args, {
    cwd: root,
    stdio: opts.silent ? 'ignore' : 'inherit',
    shell: false,
    env: { ...process.env, GATETEST_NO_TELEMETRY: '1' },
  });
  if (r.status !== 0) {
    process.stderr.write(`prepublish-check: ${name} failed (exit ${r.status}).\n`);
    process.exit(r.status ?? 1);
  }
}

step('sync-lib', ['scripts/sync-lib.js', '--check']);
step('module-loader-map', ['scripts/generate-module-loader-map.js', '--check']);
step('source module load', ['bin/gatetest.js', '--list'], { silent: true });

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const shipsDist = Array.isArray(pkg.files) && pkg.files.some((f) => f === 'dist/' || f === 'dist');
const strictAudit = shipsDist || process.argv.includes('--strict-audit');
const hasDistCli = existsSync(join(root, 'dist', 'gatetest.js'));

if (strictAudit && !hasDistCli) {
  process.stderr.write('prepublish-check: dist/gatetest.js is missing — run `npm run build:dist` first.\n');
  process.exit(1);
}

if (hasDistCli) {
  step('dist module load', ['dist/gatetest.js', '--list'], { silent: true });
  const distFiles = readdirSync(join(root, 'dist'), { recursive: true }).map(String);
  const maps = distFiles.filter((f) => /\.map$/i.test(f));
  if (maps.length > 0) {
    process.stderr.write(`prepublish-check: source map leak in dist/: ${maps.join(', ')}\n`);
    process.exit(1);
  }
}

if (strictAudit) {
  step('proprietary compiled audit', ['scripts/release/npm-release.js', 'audit']);
}

if (process.argv.includes('--with-tests')) {
  const testFiles = readdirSync(join(root, 'tests'))
    .filter((f) => f.endsWith('.test.js'))
    .map((f) => join('tests', f));
  step('test suite', ['scripts/run-tests.js', '--timeout', '60000', ...testFiles]);
}
