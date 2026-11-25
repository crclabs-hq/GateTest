'use strict';
/**
 * The adversarial-mutator must say something to the CI log before every
 * gate run. Its stdout is redirected to a report file
 * (.gluecron/workflows/trainer-nightly.yml), so without a progress line on
 * stderr the step is silent for its whole length, and the runner's 10-minute
 * idle timeout killed it mid-run on main (issue #23194, run 5a7666d6: "The
 * step printed nothing before it went silent").
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const AM = require('../website/app/lib/trainers/adversarial-mutator.js');

const SOURCE = [
  "'use strict';",
  'function isAdult(age) {',
  '  return age >= 18;',
  '}',
  'module.exports = { isAdult };',
  '',
].join('\n');

function repoWithGate() {
  const dir = makeTempDir('gt-am-progress-');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'calc.js'), SOURCE);
  const gate = path.join(makeTempDir('gt-am-progress-gate-'), 'gate.js');
  fs.writeFileSync(gate, 'process.stdout.write(JSON.stringify({ issues: [] }));\n');
  return { dir, gate };
}

test('every gate run is announced on the progress channel before it starts', async () => {
  const { dir, gate } = repoWithGate();
  const lines = [];
  const report = await AM.run({ repoRoot: dir, maxFiles: 1, maxMutationsPerFile: 2, gateBin: gate, onProgress: (l) => lines.push(l) });
  assert.ok(report.gateRuns >= 2, JSON.stringify(report));
  assert.strictEqual(lines.length, report.gateRuns, lines.join('\n'));
  assert.match(lines[0], /^\[adversarial-mutator\] gate run 1: baseline src\/calc\.js/);
  assert.match(lines[1], /^\[adversarial-mutator\] gate run 2: mutant src\/calc\.js:\d+ \(/);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'src', 'calc.js'), 'utf8'), SOURCE);
});

test('the CLI default writes progress to stderr, never into the stdout report', () => {
  assert.strictEqual(typeof AM._defaultProgress, 'function');
  const writes = [];
  const orig = process.stderr.write;
  process.stderr.write = (s) => { writes.push(String(s)); return true; };
  try { AM._defaultProgress('[adversarial-mutator] gate run 1: baseline a.js'); } finally { process.stderr.write = orig; }
  assert.deepStrictEqual(writes, ['[adversarial-mutator] gate run 1: baseline a.js\n']);
});
