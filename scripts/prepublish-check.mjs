#!/usr/bin/env node
// Prepublish gate (ADR-035 / GT-F.327). Cross-platform, fail-closed:
//   1. `lib/` mirrors `website/app/lib/` (`scripts/sync-lib.js --check`).
//   2. Static module loader map is in sync (`scripts/generate-module-loader-map.js --check`).
//   3. Compiled `dist/gatetest.js --list` loads all built-in modules cleanly.
//   4. Compiled `dist/` contains zero `.map` files and passes proprietary audit
//      when package.json ships `dist/` (or `--strict-audit` is passed).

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

if (existsSync(join(root, 'dist', 'gatetest.js'))) {
  step('dist module load', ['dist/gatetest.js', '--list'], { silent: true });
  const distFiles = readdirSync(join(root, 'dist'), { recursive: true }).map(String);
  const maps = distFiles.filter((f) => /\.map$/i.test(f));
  if (maps.length > 0) {
    process.stderr.write(`prepublish-check: source map leak in dist/: ${maps.join(', ')}\n`);
    process.exit(1);
  }
}

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const shipsDist = Array.isArray(pkg.files) && pkg.files.some((f) => f === 'dist/' || f === 'dist');
if (shipsDist || process.argv.includes('--strict-audit')) {
  step('proprietary compiled audit', ['scripts/release/npm-release.js', 'audit']);
}
