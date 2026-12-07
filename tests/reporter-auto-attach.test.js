// GT-1.2: the gate runs the suite ONCE, under the Actions environment
// (GITHUB_ACTIONS=true CI=true GITHUB_REPOSITORY=...). src/index.js attaches
// GithubAnnotationsReporter + CiSummaryReporter only under that env, so this
// file pins BOTH branches of that decision itself. Every case sets or clears
// every variable the decision could read, so the outcome never depends on the
// environment the suite happens to run in (a plain laptop, the Actions
// runner, or the Gluecron runner) — which is what lets one pass stand in for
// the plain pass that used to run beside it.
//
// The control pair: the Actions case must SEE the annotation lines (a probe
// that reports silence needs a positive control, Doctrine #3) and the plain
// case must NOT.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { GateTest } = require('../src/index');

const ENV_KEYS = [
  'GITHUB_ACTIONS', 'CI', 'GITHUB_REPOSITORY', 'GITHUB_RUN_ID',
  'GITHUB_SERVER_URL', 'GITHUB_API_URL', 'GATETEST_NO_ARTIFACTS',
];

function withEnv(vars, fn) {
  const saved = {};
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  Object.assign(process.env, vars);
  const exitCode = process.exitCode;
  return Promise.resolve().then(fn).finally(() => {
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    process.exitCode = exitCode;
  });
}

async function runCapturing(options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-reporter-attach-'));
  fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = 1;\n');
  const realWrite = process.stdout.write;
  let out = '';
  process.stdout.write = (chunk, ...rest) => {
    out += String(chunk);
    const cb = rest.find((a) => typeof a === 'function');
    if (cb) cb();
    return true;
  };
  try {
    const gt = new GateTest(dir, options).init();
    await gt.runModule('syntax');
  } finally {
    process.stdout.write = realWrite;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return out;
}

const SUMMARY = /::notice title=GateTest::Suite:/;
const TIMING = /::group::GateTest Module Timing/;
const ACTIONS = { GITHUB_ACTIONS: 'true', CI: 'true', GITHUB_REPOSITORY: 'crclabs-hq/GateTest' };

test('under GITHUB_ACTIONS=true the annotation + summary reporters attach (positive control)', async () => {
  const out = await withEnv(ACTIONS, () => runCapturing({ noArtifacts: true }));
  assert.match(out, SUMMARY);
  assert.match(out, TIMING);
});

test('plain environment: no workflow-command lines are written', async () => {
  const out = await withEnv({}, () => runCapturing({ noArtifacts: true }));
  assert.doesNotMatch(out, SUMMARY);
  assert.doesNotMatch(out, TIMING);
  assert.doesNotMatch(out, /^::(notice|group|error|warning)/m);
});

test('bare CI=true and GITHUB_REPOSITORY without GITHUB_ACTIONS is not an Actions run', async () => {
  const out = await withEnv({ CI: 'true', GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '1' }, () => runCapturing({ noArtifacts: true }));
  assert.doesNotMatch(out, SUMMARY);
  assert.doesNotMatch(out, TIMING);
});

test('GITHUB_ACTIONS=false is not an Actions run', async () => {
  const out = await withEnv({ GITHUB_ACTIONS: 'false', CI: 'true' }, () => runCapturing({ noArtifacts: true }));
  assert.doesNotMatch(out, SUMMARY);
});

test('silent mode suppresses them even under GITHUB_ACTIONS=true (issue #677)', async () => {
  const out = await withEnv(ACTIONS, () => runCapturing({ noArtifacts: true, silent: true }));
  assert.doesNotMatch(out, /::(notice|group)/);
});

test('options.githubAnnotations forces them on in a plain environment', async () => {
  const out = await withEnv({}, () => runCapturing({ noArtifacts: true, githubAnnotations: true }));
  assert.match(out, SUMMARY);
});

// The other half of the bargain: the merge gate's ONE suite pass really is
// the Actions-env pass, and there is exactly one. If the export were dropped
// the gate would silently go back to testing only the plain branch.
const WORKFLOW = fs.readFileSync(path.join(__dirname, '..', '.gluecron', 'workflows', 'ci.yml'), 'utf8');

function suiteRunLines(text) {
  return text.split('\n').filter((l) => /^\s*node scripts\/run-tests\.js\b[^\n]*tests\/\*\.test\.js/.test(l));
}
function isSingleDisjointSuitePass(text) {
  const runs = suiteRunLines(text);
  if (runs.length === 0) return false;
  if (runs.length === 1) return !/--shard\b/.test(runs[0]) || /--shard\s+1\/1\b/.test(runs[0]);
  const seen = new Set();
  for (const line of runs) {
    const m = /--shard\s+(\d+)\/(\d+)\b/.exec(line);
    if (!m) return false;
    const idx = Number(m[1]);
    const count = Number(m[2]);
    if (count !== runs.length || idx < 1 || idx > count || seen.has(idx)) return false;
    seen.add(idx);
  }
  return seen.size === runs.length;
}
function actionsExportBeforeSuite(text) {
  const lines = text.split('\n');
  const suiteIdxs = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*node scripts\/run-tests\.js\b[^\n]*tests\/\*\.test\.js/.test(lines[i])) suiteIdxs.push(i);
  }
  if (suiteIdxs.length === 0) return false;
  return suiteIdxs.every((at) => {
    let start = 0;
    for (let j = at - 1; j >= 0; j -= 1) {
      if (/--lane\s+'/.test(lines[j])) { start = j; break; }
    }
    const before = lines.slice(start, at).join('\n');
    return /^\s*export GITHUB_ACTIONS=true CI=true GITHUB_REPOSITORY=crclabs-hq\/GateTest\s*$/m.test(before);
  });
}

test('merge gate: exactly one full-suite pass (unsharded or disjoint shards 1..N), and every shard exports the Actions environment first', () => {
  assert.strictEqual(isSingleDisjointSuitePass(WORKFLOW), true, 'the gate must run each file in tests/*.test.js exactly once');
  assert.ok(actionsExportBeforeSuite(WORKFLOW), 'every suite lane must export GITHUB_ACTIONS=true CI=true GITHUB_REPOSITORY=... before running');
});

test('control: a duplicate suite run, or a dropped export on any shard, is caught by the same checks', () => {
  const twice = WORKFLOW.replace(/^(\s*)(node scripts\/run-tests\.js[^\n]*tests\/\*\.test\.js[^\n]*)$/m, '$1$2\n$1$2');
  assert.strictEqual(isSingleDisjointSuitePass(twice), false);
  assert.strictEqual(suiteRunLines(twice).length, suiteRunLines(WORKFLOW).length + 1);
  const dropped = WORKFLOW.replace(/^\s*export GITHUB_ACTIONS=true[^\n]*\n/m, '');
  assert.ok(!actionsExportBeforeSuite(dropped));
});
