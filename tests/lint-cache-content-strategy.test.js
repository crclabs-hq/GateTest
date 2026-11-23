'use strict';
// The ESLint cache must compare file CONTENT. The default strategy compares
// mtime and size, so a same-size edit inside one timestamp tick reused the
// cached clean verdict (red merge-gate runs 2997/2998: the adversarial
// mutator rewrites `i++` to `i--`, same size, and the lint catch vanished).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const LintModule = require('../src/modules/lint');

const ROOT = path.join(__dirname, '..');
const CLEAN = "'use strict';\nfor (let i = 0; i<10; i++) { void i; }\n";
const MUTANT = CLEAN.replace('i++', 'i--');

function repoWithEslint() {
  const dir = makeTempDir('gt-lint-cache-');
  fs.writeFileSync(path.join(dir, 'a.js'), CLEAN);
  fs.writeFileSync(path.join(dir, 'eslint.config.mjs'),
    "export default [{ files: ['**/*.js'], languageOptions: { sourceType: 'commonjs' }, rules: { 'for-direction': 'error' } }];\n");
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
  return dir;
}

function collector() {
  const checks = [];
  return { checks, addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } };
}

async function lint(dir, mod = new LintModule()) {
  const result = collector();
  await mod.run(result, { projectRoot: dir });
  return result.checks.find((c) => c.name === 'lint:eslint');
}

test('a same-size edit with the mtime forced back is still linted (cache compares content)', async () => {
  assert.strictEqual(MUTANT.length, CLEAN.length, 'control: the mutant is the same size');
  const dir = repoWithEslint();
  const file = path.join(dir, 'a.js');
  const warm = await lint(dir);
  assert.ok(warm && warm.passed, `control: the clean file passes: ${JSON.stringify(warm)}`);
  const { atime, mtime } = fs.statSync(file);
  fs.writeFileSync(file, MUTANT);
  fs.utimesSync(file, atime, mtime);
  const after = await lint(dir);
  assert.ok(after && after.passed === false, `the violating same-size edit must be reported: ${JSON.stringify(after)}`);
});

test('the cache flags carry the content strategy as separate argv elements', () => {
  const flags = new LintModule()._eslintCacheFlags(repoWithEslint());
  const i = flags.indexOf('--cache-strategy');
  assert.ok(i > 0 && flags[i + 1] === 'content', JSON.stringify(flags));
});

test('an ESLint too old to know --cache-strategy is retried without it, never reported as a crash', async () => {
  const dir = repoWithEslint();
  const mod = new LintModule();
  const calls = [];
  const real = mod._execFile.bind(mod);
  mod._execFile = (file, args, opts) => {
    calls.push(args.slice());
    if (args.includes('--cache-strategy')) {
      return { exitCode: 2, stdout: '', stderr: "Invalid option '--cache-strategy' - perhaps you meant '--cache'?", timedOut: false };
    }
    return real(file, args, opts);
  };
  const c = await lint(dir, mod);
  assert.strictEqual(calls.length, 2, 'one refused run, one retry');
  assert.ok(!calls[1].includes('--cache-strategy'), 'the retry drops the flag');
  assert.ok(calls[1].includes('--cache'), 'the retry keeps the cache');
  assert.ok(c && c.passed, `no crash finding: ${JSON.stringify(c)}`);
});

// Bundled ESLint: a repo with no node_modules is still linted, offline.
test('a repo with no node_modules is linted by the bundled ESLint with an empty npx cache, offline', async () => {
  const dir = makeTempDir('gt-lint-bundled-');
  fs.writeFileSync(path.join(dir, 'a.js'), MUTANT);
  fs.writeFileSync(path.join(dir, 'eslint.config.mjs'),
    "export default [{ files: ['**/*.js'], languageOptions: { sourceType: 'commonjs' }, rules: { 'for-direction': 'error' } }];\n");
  const keep = { c: process.env.npm_config_cache, o: process.env.npm_config_offline };
  process.env.npm_config_cache = makeTempDir('gt-empty-npx-');
  process.env.npm_config_offline = 'true';
  try {
    const check = await lint(dir);
    assert.ok(check && check.passed === false, 'control: the for-direction error is reported');
    assert.match(JSON.stringify(check), /for-direction/);
  } finally {
    for (const [k, v] of [['npm_config_cache', keep.c], ['npm_config_offline', keep.o]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

test("the repo's own node_modules/eslint wins over the bundled one", () => {
  const dir = makeTempDir('gt-lint-own-');
  const bin = path.join(dir, 'node_modules', '.bin', process.platform === 'win32' ? 'eslint.cmd' : 'eslint');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '#!/bin/sh\necho OWN-ESLINT-MARKER\n');
  const own = new LintModule()._resolveEslintBin(dir);
  assert.ok(String(own.file).includes(path.join(dir, 'node_modules')), 'repo-local bin chosen');
  const bare = new LintModule()._resolveEslintBin(makeTempDir('gt-lint-bare-'));
  assert.strictEqual(bare.file, process.execPath, 'bundled ESLint (run by node) when the repo has none');
});
