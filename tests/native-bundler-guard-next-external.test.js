'use strict';

// nativeBundlerGuard false-blocked `sharp` in a Next.js app (Nyilo merge-gate run
// 264, 2026-11-21): Next keeps `sharp` (and the rest of its default
// serverExternalPackages list) external, so it is never inlined into a bundle.
// Source of the list: next@16.4.5 dist/lib/server-external-packages.jsonc, copied
// into the module; the first test re-reads it from the installed Next so the table
// cannot drift unnoticed. Control pairs: another bundler, or a native package off
// the list, still fires; a module with nothing to examine says so.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { TestResult } = require('../src/core/runner');
const { notCheckedVerdict, noChecksVerdict } = require('../src/core/not-checked');
const NativeBundlerGuard = require('../src/modules/native-bundler-guard');

async function run(files) {
  const dir = makeTempDir('gt-nbg-');
  for (const [rel, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), body);
  const result = new TestResult('nativeBundlerGuard');
  await new NativeBundlerGuard().run(result, { projectRoot: dir });
  return result;
}
const pkg = (o) => ({ 'package.json': JSON.stringify({ name: 't', ...o }) });
const fired = (r) => r.checks.filter((c) => c.passed === false).map((c) => c.name);

test('the module table matches the list shipped in the installed Next', () => {
  const f = path.join(__dirname, '..', 'website', 'node_modules', 'next', 'dist', 'lib', 'server-external-packages.jsonc');
  if (!fs.existsSync(f)) return; // Next not installed here: nothing to compare against
  const names = JSON.parse(fs.readFileSync(f, 'utf-8').replace(/^\s*\/\/.*$/gm, '').replace(/,\s*\]/, ']'));
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'modules', 'native-bundler-guard.js'), 'utf-8');
  const missing = names.filter((n) => !src.includes(`'${n}'`));
  assert.deepEqual(missing, [], 'update NEXT_DEFAULT_EXTERNAL_PACKAGES from the installed Next');
});

test('Next + sharp with no config: quiet', async () => {
  const r = await run(pkg({ scripts: { build: 'next build' }, dependencies: { next: '^16', sharp: '^0.34' } }));
  assert.deepEqual(fired(r), []);
});

test('Next + a native package on the default list (better-sqlite3, bcrypt): quiet', async () => {
  const r = await run(pkg({ scripts: { build: 'next build' }, dependencies: { next: '16', 'better-sqlite3': '9', bcrypt: '5' } }));
  assert.deepEqual(fired(r), []);
});

test('control: webpack / esbuild bundling sharp with no externals still fires', async () => {
  for (const build of ['webpack --mode production', 'esbuild src/i.js --bundle --outfile=dist/o.js']) {
    const r = await run(pkg({ scripts: { build }, dependencies: { sharp: '^0.34' } }));
    assert.deepEqual(fired(r), ['native-bundler-guard:sharp'], build);
  }
});

test('control: Next AND another bundler in the scripts still fires (Next only covers its own bundle)', async () => {
  const r = await run(pkg({ scripts: { build: 'next build', worker: 'esbuild w.js --bundle' }, dependencies: { next: '16', sharp: '1' } }));
  assert.deepEqual(fired(r), ['native-bundler-guard:sharp']);
});

test('control: webpack as the only bundler fires even when next is also a dependency', async () => {
  const r = await run(pkg({ scripts: { build: 'webpack' }, dependencies: { next: '16', sharp: '1' } }));
  assert.deepEqual(fired(r), ['native-bundler-guard:sharp']);
});

test('control: Next + a native package NOT on the default list and not configured external still fires', async () => {
  const r = await run(pkg({ scripts: { build: 'next build' }, dependencies: { next: '16', 'zstd-napi': '1', 'lzma-native': '1' } }));
  assert.deepEqual(fired(r).sort(), ['native-bundler-guard:lzma-native', 'native-bundler-guard:zstd-napi']);
});

test('next.config serverExternalPackages (and the older serverComponentsExternalPackages) exempts a package off the default list', async () => {
  const base = { scripts: { build: 'next build' }, dependencies: { next: '16', 'zstd-napi': '1' } };
  const a = await run({ ...pkg(base), 'next.config.mjs': "export default { serverExternalPackages: ['zstd-napi'] };" });
  assert.deepEqual(fired(a), []);
  const b = await run({ ...pkg(base), 'next.config.js': "module.exports = { experimental: { serverComponentsExternalPackages: [\"zstd-napi\"] } };" });
  assert.deepEqual(fired(b), []);
  const c = await run({ ...pkg(base), 'next.config.js': "module.exports = { serverExternalPackages: ['other'] };" });
  assert.deepEqual(fired(c), ['native-bundler-guard:zstd-napi']);
  const d = await run({ ...pkg(base), 'next.config.js': "module.exports = { // serverExternalPackages: ['zstd-napi']\n };" });
  assert.deepEqual(fired(d), ['native-bundler-guard:zstd-napi']);
});

test('Doctrine 1: no package.json / no bundler / unparsable package.json is not applicable or not checked, never a pass', async () => {
  for (const [files, kind] of [
    [{}, 'not_applicable'],
    [pkg({ scripts: { start: 'node i.js' } }), 'not_applicable'],
    [{ 'package.json': '{nope' }, 'not_checked'],
  ]) {
    const r = await run(files);
    const v = notCheckedVerdict(r.checks);
    assert.ok(v && v.kind === kind, `${kind}: ${JSON.stringify(r.checks.map((c) => c.name))}`);
  }
});

test('a run that examined the dependencies keeps one check even when every finding is scoped out of a diff', async () => {
  const r = await run(pkg({ scripts: { build: 'webpack' }, dependencies: { sharp: '1' } }));
  r.checks = r.checks.filter((c) => c.passed); // what _scopeResultToChangedFiles does to an unchanged package.json
  assert.equal(noChecksVerdict(r.checks), null);
  assert.ok(r.checks.some((c) => c.evidence === true));
});
