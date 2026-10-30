// =============================================================================
// THE PRIVACY SENTENCE "THE HOSTED ENGINE DOES NOT EXECUTE YOUR CODE" (GT-3.6)
// =============================================================================
// website/app/legal/privacy/privacy-content-2.ts promises customers that the
// hosted engine does not execute their code. This test reads that sentence and
// the code that has to keep it true:
//
//   1. Every registry module whose SOURCE can run customer code (a raw
//      child_process call, or a require() of a path that is not the playwright
//      resolver) must be in HOSTED_UNSAFE_MODULES. Derived from the registry
//      and the module sources, never from a second typed list.
//   2. HOSTED_UNSAFE_MODULES names real registry modules (a typo would refuse
//      nothing) and the hosted runner passes it to runSuite and sets hosted.
//   3. Every other spawn goes through BaseModule._exec / _execFile, whose hosted
//      backstop refuses anything but allow-listed git and our own compiler.
//
// Behavioural proof (a planted workspace whose every vector writes a marker)
// lives in tests/hosted-no-workspace-exec.test.js; this file is the static
// tripwire that stops a NEW module from adding a spawn without the refusal.
// Doctrine #3: the classifier is shown a planted unlisted module and must flag it.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { BUILT_IN_MODULES } = require('../src/core/registry');
const { stripStringsAndComments } = require('../src/core/source-strip');
const { HOSTED_UNSAFE_MODULES } = require('../website/app/lib/cli-engine-runner');

const SENTENCE = 'the hosted engine does not execute your code';
const PRIVACY = path.join(ROOT, 'website/app/legal/privacy/privacy-content-2.ts');

// Spawns that bypass BaseModule's guarded helpers.
const RAW_SPAWN = /\b(?:execSync|execFileSync|spawnSync|spawn|fork)\s*\(/;
const RAW_CP_IMPORT = /require\(\s*['"]child_process['"]\s*\)|from\s+['"]child_process['"]/;
// A require()/import() whose argument is not a string literal.
const DYNAMIC_LOAD = /\b(?:require|import)\s*\(\s*(?!['"`)])/g;
// The one dynamic load allowed: GateTest's OWN playwright, resolved from the
// engine checkout (`require.resolve('playwright', { paths })`), never from the project.
const OWN_PLAYWRIGHT = /require\.resolve\(\s*['"]playwright['"]\s*,\s*\{\s*paths:/;

/**
 * Why `source` can run customer code on a hosted scan, or [] when it cannot.
 * Pure: takes a string, so the test can plant a violation without a file.
 */
function executionVectors(source) {
  const masked = stripStringsAndComments(source);
  const vectors = [];
  if (RAW_SPAWN.test(masked)) vectors.push('raw spawn (bypasses _exec/_execFile)');
  const code = source.split(/\r?\n/).filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  if (RAW_CP_IMPORT.test(code)) vectors.push('requires child_process directly');
  const dynamic = masked.match(DYNAMIC_LOAD) || [];
  if (dynamic.length && !OWN_PLAYWRIGHT.test(source)) vectors.push('loads a non-literal path');
  return vectors;
}

/** Registry module keys whose source has a vector and are not in `unsafe`. */
function unlistedExecutors(sources, unsafe) {
  return Object.keys(sources).filter((key) => executionVectors(sources[key]).length > 0 && !unsafe.includes(key));
}

function registrySources() {
  const out = {};
  for (const [key, rel] of Object.entries(BUILT_IN_MODULES)) {
    out[key] = fs.readFileSync(path.join(ROOT, 'src/core', rel), 'utf8');
  }
  return out;
}

describe('privacy: "the hosted engine does not execute your code"', () => {
  it('the sentence is still in the privacy content (else this test guards nothing)', () => {
    const text = fs.readFileSync(PRIVACY, 'utf8');
    assert.ok(text.includes(SENTENCE), `privacy-content-2.ts no longer contains "${SENTENCE}": update this test with the new wording`);
  });

  it('HOSTED_UNSAFE_MODULES names real registry modules only', () => {
    assert.ok(HOSTED_UNSAFE_MODULES.length > 0);
    for (const m of HOSTED_UNSAFE_MODULES) assert.ok(BUILT_IN_MODULES[m], `${m} is not a registry module, so skipping it refuses nothing`);
  });

  it('every registry module that can run customer code is in HOSTED_UNSAFE_MODULES', () => {
    const sources = registrySources();
    assert.ok(Object.keys(sources).length > 100, 'the registry was read');
    const missing = unlistedExecutors(sources, HOSTED_UNSAFE_MODULES);
    assert.deepEqual(missing, [], `these modules can execute project code but are not refused when hosted: ${missing.map((k) => `${k} (${executionVectors(sources[k]).join(', ')})`).join('; ')}`);
  });

  it('positive control: the listed executors really are detected (the detector is not blind)', () => {
    const sources = registrySources();
    const detected = Object.keys(sources).filter((k) => executionVectors(sources[k]).length > 0);
    assert.ok(detected.includes('unitTests'), `unitTests uses a raw spawn; detected: ${detected}`);
    for (const k of detected) assert.ok(HOSTED_UNSAFE_MODULES.includes(k), `${k} detected but not listed`);
  });

  it('planted control: an unlisted module that spawns a project script is flagged; a listed one and a clean idiom are not', () => {
    const evil = "const { execFileSync } = require('child_process');\nclass M { run() { execFileSync('sh', ['./scripts/check.sh']); } }\n";
    const evil2 = "class M { run(p) { const t = require(path.join(p, 'plugin.js')); t(); } }\n";
    const clean = "class M { run() { this._execFile('git', ['status', '--porcelain']); } }\n// execFileSync('x') in a comment\nconst s = \"spawn('x')\";\n";
    assert.ok(executionVectors(evil).length > 0);
    assert.ok(executionVectors(evil2).length > 0);
    assert.deepEqual(executionVectors(clean), []);
    assert.deepEqual(unlistedExecutors({ fakeSpawner: evil, fakeLoader: evil2, tidy: clean }, HOSTED_UNSAFE_MODULES), ['fakeSpawner', 'fakeLoader']);
    assert.deepEqual(unlistedExecutors({ fakeSpawner: evil }, ['fakeSpawner']), []);
  });

  it('the hosted runner runs the engine hosted and cannot drop the refusal list', () => {
    const runner = fs.readFileSync(path.join(ROOT, 'website/app/lib/cli-engine-runner.js'), 'utf8');
    assert.match(runner, /hosted:\s*true/, 'runFullEngine must construct the engine with hosted: true');
    assert.match(runner, /skipModules:\s*\[\.\.\.new Set\(\[\.\.\.HOSTED_UNSAFE_MODULES/, 'runSuite must always receive HOSTED_UNSAFE_MODULES');
  });

  it('the backstop: a hosted module refuses to run anything that is not allow-listed git, node --check or our compiler', () => {
    const BaseModule = require('../src/modules/base-module');
    const mod = new BaseModule('probe', 'probe');
    mod.hosted = true;
    for (const cmd of ['npm test', 'npx eslint .', 'node ./evil.js', 'sh ./x.sh', 'pytest']) {
      assert.throws(() => mod._exec(cmd), /hosted/i, `_exec(${cmd}) must be refused`);
    }
    assert.throws(() => mod._execFile('node', ['./evil.js']), /hosted/i);
    assert.throws(() => mod._execFile('./node_modules/.bin/jest', []), /hosted/i);
    // Control: the same module not hosted is not refused by the guard (the program is simply run).
    const plain = new BaseModule('probe', 'probe');
    const r = plain._execFile(process.execPath, ['-e', '0']);
    assert.equal(r.exitCode, 0);
  });
});
