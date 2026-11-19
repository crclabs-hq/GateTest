'use strict';
/**
 * The adversarial-mutator's "no verdict" on 2026-11-17: operator boundary-gt
 * (/>\s/) also matched the `>` of `=> `, turning `(r) => x` into `(r) =>= x`,
 * a SyntaxError (src/reporters/ci-summary-reporter.js:32-34). The gate then
 * crashed on load, the run was counted `errored`, and the mutants showed as
 * NOT CHECKED when they were really invalid. Two fixes, one control pair each:
 * the operators mutate only real operator tokens; an unparseable mutant is
 * `invalid` with a reason, a gate crash on a parseable one stays `errored`.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const ME = require('../src/core/mutation-engine.js');
const AM = require('../website/app/lib/trainers/adversarial-mutator.js');
const { parseCheck } = require('../website/app/lib/trainers/mutator-gate.js');

const mutants = (line) => ME.generateMutations(`function f() {\n${line}\n}\n`).map((c) => c.mutated.trim());

test('control pair: `>` and `<` as operators mutate exactly once; arrows, shifts, generics do not', () => {
  assert.deepStrictEqual(mutants('  if (a > b) go();'), ['if (a >= b) go();']);
  assert.deepStrictEqual(mutants('  if (a < b) go();'), ['if (a <= b) go();']);
  for (const quiet of ['  const f = (r) => x;', '  go(a >> 1);', '  go(a >>> 1);', '  go(a << 1);',
    '  const m = new Map<string, number> ();', '  let a: Array<T> = [];', '  const el = <div className="x"> hi</div>;']) {
    assert.deepStrictEqual(mutants(quiet), [], quiet);
  }
  assert.deepStrictEqual(mutants('  if (a >= b) go();'), ['if (a > b) go();']);
  assert.deepStrictEqual(mutants('  if (a <= b) go();'), ['if (a < b) go();']);
  assert.deepStrictEqual(mutants('  a >>= 1;'), [], '>>= is not >=');
  assert.deepStrictEqual(mutants('  a <<= 1;'), [], '<<= is not <=');
});

test('sibling operators: ++ and -- are swapped as a unit, never half-mutated; escaped quotes stay whole', () => {
  assert.deepStrictEqual(mutants('  i++;'), ['i--;']);
  assert.deepStrictEqual(mutants('  i--;'), ['i++;']);
  assert.deepStrictEqual(mutants('  x = a + b;'), ['x = a - b;']);
  assert.deepStrictEqual(mutants('  x = a - b;'), ['x = a + b;']);
  const emptyString = ME.MUTATIONS.find((m) => m.name === 'empty-string');
  assert.strictEqual(ME.applyMutation("  return 'it\\'s';", emptyString), '  return "";', 'an escaped quote is part of the string');
  assert.deepStrictEqual(mutants('  return 1.5;').filter((m) => /return 0\.5/.test(m)), []);
});

test('real file: ci-summary-reporter.js yields no mutant at lines 32-34, and every candidate parses', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'reporters', 'ci-summary-reporter.js'), 'utf8');
  const cands = ME.generateMutations(src, { maxPerFile: 10000 });
  assert.ok(cands.length > 0, 'positive control: the file yields mutants elsewhere');
  assert.deepStrictEqual(cands.filter((c) => c.lineNumber >= 32 && c.lineNumber <= 34), []);
  const bad = cands.filter((c) => parseCheck(ME.applyCandidate(src, c), 'x.js').state !== 'ok').map((c) => `${c.lineNumber}:${c.mutation.name}`);
  assert.deepStrictEqual(bad, []);
});

function repoWith(source, name) {
  const dir = makeTempDir('gt-am-arrow-');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', name), source);
  return dir;
}

// A fake gate: an empty report, or, when the file holds the marker, no JSON.
function fakeGate(crashMarker) {
  const gate = path.join(makeTempDir('gt-am-gate-'), 'gate.js');
  fs.writeFileSync(gate, [
    "const fs = require('fs'); const a = process.argv;",
    "const f = require('path').join(a[a.indexOf('--project') + 1], a[a.indexOf('--file') + 1]);",
    `if (fs.readFileSync(f, 'utf8').includes(${JSON.stringify(crashMarker)})) { process.stderr.write('boom\\n'); process.exit(2); }`,
    'process.stdout.write(JSON.stringify({ issues: [] }));',
  ].join('\n'));
  return gate;
}

const SRC = 'function f(a, b) {\n  return a > b;\n}\nmodule.exports = { f };\n';

test('an unparseable mutant is invalid with a reason, never errored; no gate run is spent on it', async () => {
  const repo = repoWith(SRC, 'a.js');
  const orig = ME.generateMutations;
  ME.generateMutations = (s) => orig(s).map((c) => ({ ...c, mutated: c.original.replace('>', '=>=') }));
  let report;
  try { report = await AM.run({ repoRoot: repo, maxFiles: 1, gateBin: fakeGate('NEVER') }); } finally { ME.generateMutations = orig; }
  assert.strictEqual(report.invalidMutants, 1);
  assert.strictEqual(report.mutationsErrored, 0);
  assert.strictEqual(report.gateRuns, 1, 'only the baseline run: none spent on the unparseable mutant');
  assert.match(report.invalidReasons[0], /does not parse/);
  assert.deepStrictEqual(report.notChecked, []);
});

test('a parseable mutant whose gate crashes stays errored', async () => {
  const repo = repoWith(SRC, 'b.js');
  const report = await AM.run({ repoRoot: repo, maxFiles: 1, gateBin: fakeGate('a >= b') });
  assert.strictEqual(report.mutationsErrored, 1);
  assert.strictEqual(report.invalidMutants, 0);
  assert.match(report.errors.join('\n'), /gate run on the mutant failed/);
});
