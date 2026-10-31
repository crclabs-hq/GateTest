// typescript-strict must resolve a tsconfig's `extends` chain: a root config
// with its own compilerOptions plus `extends` is a real project when the BASE
// sets target/module/jsx, and an unresolvable base is "not checked", never
// "No real tsconfig.json found" (Doctrine 1, 6).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const SyntaxModule = require('../src/modules/syntax');

function write(root, rel, content) {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content);
}

test('relative extends: base sets target, own options only paths -> real project', () => {
  const root = makeTempDir('ts-ext-');
  write(root, 'tsconfig.base.json', '{ "compilerOptions": { "target": "ES2022", "module": "esnext" } }');
  write(root, 'tsconfig.json', '{ "extends": "./tsconfig.base.json", "compilerOptions": { "paths": { "~/*": ["./src/*"] } } }');
  const found = new SyntaxModule()._discoverTsconfigs(root);
  assert.deepEqual(found.dirs, [root]);
  assert.deepEqual(found.unresolved, []);
});

test('package extends from node_modules (with subpath and array form) is resolved', () => {
  const root = makeTempDir('ts-ext-');
  write(root, 'node_modules/@tsconfig/node20/tsconfig.json', '{ "compilerOptions": { "module": "node16" } }');
  write(root, 'node_modules/@acme/cfg/package.json', '{ "tsconfig": "base.json" }');
  write(root, 'node_modules/@acme/cfg/base.json', '{ "compilerOptions": { "strict": true } }');
  write(root, 'tsconfig.json', '{ "extends": ["@acme/cfg", "@tsconfig/node20/tsconfig.json"], "compilerOptions": { "strict": true } }');
  assert.deepEqual(new SyntaxModule()._discoverTsconfigs(root).dirs, [root]);
});

test('control: unresolvable base is NOT CHECKED with the reason, not "not applicable"', () => {
  const root = makeTempDir('ts-ext-');
  write(root, 'tsconfig.json', '{ "extends": "@missing/pkg/tsconfig.json", "compilerOptions": { "strict": true } }');
  const found = new SyntaxModule()._discoverTsconfigs(root);
  assert.deepEqual(found.dirs, []);
  assert.equal(found.unresolved.length, 1);
  assert.match(found.unresolved[0].reason, /@missing\/pkg/);
  const checks = [];
  new SyntaxModule()._checkTypeScript(root, { addCheck: (n, p, d = {}) => checks.push({ n, p, ...d }) }, { getModuleConfig: () => ({}) });
  const nc = checks.find((c) => c.n === 'typescript-strict:extends-not-checked');
  assert.ok(nc && nc.notChecked, 'not-checked check emitted');
  const final = checks.find((c) => c.n === 'typescript-strict');
  assert.ok(!/No real tsconfig/.test(final.message), 'must not claim not applicable');
});

test('control: a genuine stub (no own compilerOptions, or no real option anywhere) stays skipped and silent', () => {
  const root = makeTempDir('ts-ext-');
  write(root, 'tsconfig.base.json', '{ "compilerOptions": { "target": "ES2022" } }');
  write(root, 'tsconfig.json', '{ "extends": "./tsconfig.base.json" }');
  write(root, 'pkg/tsconfig.json', '{ "compilerOptions": { "strict": true } }');
  const found = new SyntaxModule()._discoverTsconfigs(root);
  assert.deepEqual(found.dirs, []);
  assert.deepEqual(found.unresolved, []);
});

test('extends cycle does not hang', () => {
  const root = makeTempDir('ts-ext-');
  write(root, 'a.json', '{ "extends": "./tsconfig.json", "compilerOptions": {} }');
  write(root, 'tsconfig.json', '{ "extends": "./a.json", "compilerOptions": { "strict": true } }');
  assert.deepEqual(new SyntaxModule()._discoverTsconfigs(root).dirs, []);
});
