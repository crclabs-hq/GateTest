'use strict';
/**
 * The adversarial-mutator must actually run the gate, under the runner's
 * conditions, and must never publish an aborted run as a clean one.
 *
 * Evidence: docs/trainer/2026-10-25-adversarial-mutator.json (measured on
 * main): "mutationsTried": 0, "coverageHoles": [], errors ["baseline gate run
 * produced no parseable output — aborting"], rendered as "_No coverage holes
 * detected._". Cause, reproduced locally: the trainer called the gate with
 * `--projectRoot`, an unknown flag; with CI=true (set on the runner) that is
 * a usage error, exit 2, empty stdout.
 *
 * The end-to-end case runs the real gate (quick suite, CI=true) on a two-
 * function repo. Its mutants are chosen so the expected verdicts are known:
 *   - `for (let i = 0; i<10; i++)`: the engine turns `i++` into `i--`, and
 *     the gate's lint (ESLint `for-direction`) reports an error: CAUGHT.
 *   - `return out;` becomes `return void out;` and `return age >= 18;`
 *     becomes `return age > 18;`: nothing static can see either: HOLES.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const AM = require('../website/app/lib/trainers/adversarial-mutator.js');

const ROOT = path.join(__dirname, '..');
const SOURCE = [
  "'use strict';",
  '',
  'function firstTen(out) {',
  '  for (let i = 0; i<10; i++) {',
  '    out.push(i);',
  '  }',
  '  return out;',
  '}',
  '',
  'function isAdult(age) {',
  '  return age >= 18;',
  '}',
  '',
  'module.exports = { firstTen, isAdult };',
  '',
].join('\n');

function tinyRepo() {
  const dir = makeTempDir('gt-am-repo-');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'calc.js'), SOURCE);
  fs.writeFileSync(path.join(dir, 'eslint.config.mjs'),
    "export default [{ files: ['**/*.js'], languageOptions: { sourceType: 'commonjs' }, rules: { 'for-direction': 'error' } }];\n");
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
  // main's trainer ran <repoRoot>/bin/gatetest.js; give this repo one that
  // is the real CLI, so the case measures the arguments, not the path.
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin', 'gatetest.js'), `require(${JSON.stringify(path.join(ROOT, 'bin', 'gatetest.js'))});\n`);
  return dir;
}

test('under CI=true the mutator gets a baseline, tries mutants, catches one and reports the hole', async () => {
  const repo = tinyRepo();
  const env = { ...process.env, CI: 'true' };
  const prevCI = process.env.CI;
  process.env.CI = 'true';
  let report;
  try {
    report = await AM.run({ repoRoot: repo, maxFiles: 1, maxMutationsPerFile: 5, env });
  } finally {
    if (prevCI === undefined) delete process.env.CI; else process.env.CI = prevCI;
  }
  assert.deepStrictEqual(report.errors, []);
  assert.deepStrictEqual(report.notChecked, []);
  assert.strictEqual(report.mutationsTried, 3);
  assert.strictEqual(report.mutationsCaught, 1);
  assert.deepStrictEqual(report.caught.map((c) => [c.line, c.operator]), [[4, 'math-add']]);
  assert.ok(report.caught[0].newErrors.some((k) => k.startsWith('lint:')), JSON.stringify(report.caught));
  assert.deepStrictEqual(report.coverageHoles.map((h) => [h.line, h.operator, h.before, h.after]),
    [[7, 'remove-return', 'return out;', 'return void out;'], [11, 'boundary-gte', 'return age >= 18;', 'return age > 18;']]);
  assert.strictEqual(fs.readFileSync(path.join(repo, 'src', 'calc.js'), 'utf8'), SOURCE, 'the file is restored');
  const md = AM.renderMarkdown(report);
  assert.doesNotMatch(md, /NOT CHECKED/);
  assert.match(md, /Mutations tried: 3\. Caught: \*\*1\*\*\. Holes: \*\*2\*\*/);
});

test('a gate that gives no report is NOT CHECKED with its exit code, never "No coverage holes"', async () => {
  const repo = tinyRepo();
  const fakeGate = path.join(makeTempDir('gt-am-gate-'), 'gate.js');
  fs.writeFileSync(fakeGate, "process.stderr.write('[GateTest] Error: unknown option \"--projectRoot\" — refused.\\n'); process.exit(2);\n");
  const report = await AM.run({ repoRoot: repo, maxFiles: 1, gateBin: fakeGate });
  assert.strictEqual(report.mutationsTried, 0);
  assert.strictEqual(report.notChecked.length, 1);
  assert.match(report.notChecked[0].reason, /exited 2 with no JSON report/);
  assert.match(report.notChecked[0].reason, /unknown option/);
  const md = AM.renderMarkdown(report);
  assert.match(md, /NOT CHECKED/);
  assert.doesNotMatch(md, /No coverage holes/);
});

test('the published 2026-10-25 report renders as NOT CHECKED with its reason', () => {
  const md = AM.renderMarkdown(require('../docs/trainer/2026-10-25-adversarial-mutator.json'));
  assert.match(md, /NOT CHECKED/);
  assert.match(md, /baseline gate run produced no parseable output/);
  assert.doesNotMatch(md, /No coverage holes/);
});

test('a mutant that does not parse is invalid, not caught', () => {
  const base = { issues: [] };
  const mutated = { issues: [
    { module: 'syntax', ruleId: 'syntax', severity: 'error' },
    { module: 'lint', ruleId: 'lint:eslint', severity: 'error' },
  ] };
  assert.strictEqual(AM._classifyMutant(base, mutated).verdict, 'invalid');
  assert.strictEqual(AM._classifyMutant(base, { issues: [{ module: 'lint', ruleId: 'lint:eslint', severity: 'error' }] }).verdict, 'caught');
  assert.strictEqual(AM._classifyMutant(base, { issues: [{ module: 'x', ruleId: 'y', severity: 'warning' }] }).verdict, 'hole');
});

test('the gate is called with flags it knows: --project, --file, --json, --no-artifacts', () => {
  const args = AM._gateArgs('/g/bin/gatetest.js', '/repo', 'quick', 'src/a.js');
  assert.deepStrictEqual(args, ['/g/bin/gatetest.js', '--suite', 'quick', '--json', '--no-artifacts', '--project', '/repo', '--file', 'src/a.js']);
  assert.ok(!args.includes('--projectRoot'));
});

test('a wall budget that runs out is NOT CHECKED, naming what was not reached', async () => {
  const repo = tinyRepo();
  fs.writeFileSync(path.join(repo, 'src', 'other.js'), SOURCE);
  const slowGate = path.join(makeTempDir('gt-am-slow-'), 'gate.js');
  // Answers like the gate (an empty issues list) after 300 ms.
  fs.writeFileSync(slowGate, "setTimeout(() => { process.stdout.write(JSON.stringify({ issues: [] })); }, 300);\n");
  const report = await AM.run({ repoRoot: repo, maxFiles: 2, maxMutationsPerFile: 1, gateBin: slowGate, budgetMs: 1 });
  assert.ok(report.notChecked.some((n) => n.input === 'budget'), JSON.stringify(report.notChecked));
});
