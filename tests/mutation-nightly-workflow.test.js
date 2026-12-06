'use strict';

// =============================================================================
// .gluecron/workflows/mutation-nightly.yml — mutation testing, nightly, red by
// design when it did not measure
// =============================================================================
// From 2026-10-08 mutation ran in no gate: quick defers it, the Gluecron merge
// gate passes --skip-module mutation, and its nightly existed only as a GitHub
// Actions file. The port found the GitHub nightly had never been uncapped (it
// left timeBudgetMs at 120 s and the runner's 10-minute heavy-module timeout
// in force). Each shape rule below is a predicate run on the real file AND on
// a deliberately broken copy (Doctrine #3); the verdict script is run on
// synthetic states, including the one that matters most: exit 0 with no score.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.resolve(__dirname, '..');
const WORKFLOW = '.gluecron/workflows/mutation-nightly.yml';

function loadYaml(text) {
  let yaml;
  try {
    yaml = require(path.join(ROOT, 'node_modules', 'js-yaml'));
  } catch {
    yaml = require('js-yaml');
  }
  return yaml.load(text);
}

const raw = fs.readFileSync(path.join(ROOT, WORKFLOW), 'utf8').replace(/\r\n/g, '\n');
/** Comment lines dropped: the header names the things the rules forbid. */
const code = (text) => text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

const STEP_NAMES = [
  'Runner facts',
  'Install all workspaces',
  'Configure the nightly budget',
  'Run mutation testing',
  'Collect evidence',
  'Upload evidence',
  'Restore tracked files (shared checkout)',
  'Verdict — what was NOT checked',
];
const ALWAYS = STEP_NAMES.filter((n) => !['Runner facts', 'Install all workspaces'].includes(n));

/** Every way the file can be wrong; an empty list means the shape holds. */
function shapeProblems(text) {
  const problems = [];
  let wf;
  try {
    wf = loadYaml(text);
  } catch (err) {
    return [`did not parse: ${err.message}`];
  }
  if (!wf || typeof wf !== 'object') return ['workflow did not parse to an object'];

  const on = wf.on || {};
  const crons = Array.isArray(on.schedule) ? on.schedule.map((s) => s.cron) : [];
  if (crons.length !== 1) problems.push(`expected one schedule, found ${crons.length}`);
  else {
    const [min, hour, ...rest] = crons[0].split(/\s+/);
    if (!/^[1-3]$/.test(min)) problems.push(`cron minute ${min} is not 1-3 minutes off the hour`);
    if (rest.join(' ') !== '* * *') problems.push('cron is not daily');
    if (hour === '5') problems.push('cron hour 5 collides with the 05:00 precision nightly');
  }
  const inputs = (on.workflow_dispatch && on.workflow_dispatch.inputs) || null;
  if (!inputs) problems.push('no workflow_dispatch with inputs');
  else {
    for (const k of ['max_mutants', 'budget_minutes']) {
      if (!inputs[k]) problems.push(`no ${k} input (INPUT_${k.toUpperCase()} in the step environment)`);
    }
  }
  const extra = Object.keys(on).filter((t) => !['schedule', 'workflow_dispatch'].includes(t));
  if (extra.length) problems.push(`unexpected triggers ${extra.join(', ')} — nightly + dispatch only, never a PR gate`);

  const jobs = wf.jobs || {};
  const names = Object.keys(jobs);
  if (names.length !== 1) problems.push(`expected one job, found ${names.length}`);
  const job = jobs[names[0]] || {};
  if (job['runs-on'] !== 'self') problems.push('job is not runs-on: self');
  if (typeof job['timeout-minutes'] !== 'number') problems.push('job has no timeout-minutes (each step would be capped at 10 minutes)');
  else if (job['timeout-minutes'] > 480) problems.push(`job timeout-minutes ${job['timeout-minutes']} is over the 480-minute run cap`);

  const steps = Array.isArray(job.steps) ? job.steps : [];
  const stepNames = steps.map((s) => s.name);
  if (stepNames.join('|') !== STEP_NAMES.join('|')) problems.push(`step order is ${stepNames.join(' > ')}`);
  const byName = Object.fromEntries(steps.map((s) => [s.name, s]));
  for (const n of ALWAYS) {
    if (byName[n] && byName[n].if !== 'always()') problems.push(`${n} does not run after a failure (if: always())`);
  }
  const last = steps[steps.length - 1] || {};
  if (!/^Verdict/.test(String(last.name))) problems.push('the verdict is not the last step');

  const run = String((byName['Run mutation testing'] || {}).run || '');
  if (!/node bin\/gatetest\.js --module mutation --format json/.test(run)) problems.push('the run does not invoke the mutation module with --format json');
  if (!/export GATETEST_HEAVY_MODULE_TIMEOUT_MS=/.test(run)) problems.push('the runner\'s 10-minute heavy-module timeout is not raised');
  if (!/timeout -k \d+ "\$CAP"/.test(run)) problems.push('the run is not wrapped in a timeout');
  if (/\|\|\s*true\s*$/m.test(run.split('\n').filter((l) => /gatetest\.js --module mutation|--report-dir/.test(l)).join('\n'))) {
    problems.push('the mutation command\'s exit is swallowed');
  }
  // Runs 34 and 35 lost the checkout and the records in it; $D is inside it.
  const facts = String((byName['Runner facts'] || {}).run || '');
  if (!/BASE="\$\{MUTATION_EVIDENCE_DIR:-\/var\/tmp\}"/.test(facts)) problems.push('the evidence directory is not outside the checkout');
  if (!/E="\$\(mktemp -d "\$BASE\/[^"]*\.X{6}"\)"\n\s*echo "\$E" > "\$D\/evidence-dir"/.test(facts)) problems.push('the evidence directory is not per run');
  for (const step of ['Run mutation testing', 'Collect evidence']) {
    if (!/E="\$\(cat "\$D\/evidence-dir"\)"/.test(String((byName[step] || {}).run || ''))) problems.push(`${step} does not read this run's evidence directory`);
  }
  for (const [what, re] of [['run.log', /2> "\$E\/run\.log"/], ['the exit file', /echo "\$RC" > "\$E\/mutation\.exit"/], ['the mutant journal', /export GATETEST_MUTATION_JOURNAL="\$E\/journal\.jsonl"/]]) {
    if (!re.test(run)) problems.push(`${what} is not written outside the checkout`);
  }
  if (!/if \[ ! -f "\$CHECKOUT\/bin\/gatetest\.js" \]/.test(run)) problems.push('a lost checkout is not reported by the run step (no later step can)');
  const cfg = String((byName['Configure the nightly budget'] || {}).run || '');
  if (!/timeBudgetMs/.test(cfg)) problems.push('timeBudgetMs is not written (the module stops at 120 s without it)');
  if (!/maxMutants/.test(cfg)) problems.push('maxMutants is not written');
  // The old rule here said "baselineTimeoutMs is written but nothing reads
  // it". src/modules/mutation.js reads it (and mutantTimeoutCapMs), and the
  // suite outgrew their 600 s defaults (run 30, 2026-11-24: "the suite did
  // not finish within 600s"), so writing them is the fix, not a dead claim.
  // What stays forbidden is a value that does nothing: one at or under the
  // 600 s default the module already applies.
  for (const key of ['baselineTimeoutMs', 'mutantTimeoutCapMs']) {
    const m = new RegExp(`${key}:\\s*([^,\\n]+)`).exec(code(text));
    if (m && !(/^\d+$/.test(m[1].trim()) && Number(m[1]) > 600000)) {
      problems.push(`${key} is written as ${m[1].trim()}, which does not raise the module's 600 s default`);
    }
  }
  const restore = String((byName['Restore tracked files (shared checkout)'] || {}).run || '');
  if (!/cp "\$D\/gatetest\.json\.orig" \.gatetest\.json/.test(restore)) problems.push('the tracked .gatetest.json is not put back');

  const verdict = String((byName['Verdict — what was NOT checked'] || {}).run || '');
  for (const needle of ['mutation:score', 'NOT CHECKED', 'SAMPLE', 'process.exit(1)']) {
    if (!verdict.includes(needle)) problems.push(`the verdict does not mention ${needle}`);
  }
  for (const s of steps) {
    if (s['continue-on-error'] && s.name !== 'Upload evidence') problems.push(`${s.name} is continue-on-error (only the upload may be)`);
  }
  if (/(^|\s)gh (issue|pr|api)\b/.test(code(text))) problems.push('a gh call (gh is not on the runner)');
  if (/\bsecrets\./.test(code(text))) problems.push('references a secret');
  return problems;
}

describe('mutation nightly workflow shape', () => {
  it('the real file has no shape problem', () => {
    assert.deepEqual(shapeProblems(raw), []);
  });

  // Control pair: every rule must fire on a copy broken in exactly that way.
  const breaks = [
    ['no timeBudgetMs', (t) => t.replace('timeBudgetMs: Number(process.env.BUDGET) * 60000,', ''), /timeBudgetMs is not written/],
    ['no heavy-module timeout', (t) => t.replace('export GATETEST_HEAVY_MODULE_TIMEOUT_MS=', 'export NOPE='), /heavy-module timeout/],
    ['baselineTimeoutMs that raises nothing', (t) => t.replace('maxMutants: Number(process.env.MAX),', 'maxMutants: Number(process.env.MAX), baselineTimeoutMs: 600000,'), /baselineTimeoutMs is written as 600000/],
    ['mutantTimeoutCapMs that raises nothing', (t) => t.replace('maxMutants: Number(process.env.MAX),', 'maxMutants: Number(process.env.MAX), mutantTimeoutCapMs: 1000,'), /mutantTimeoutCapMs is written as 1000/],
    ['text output, not json', (t) => t.replace('--module mutation --format json', '--module mutation'), /--format json/],
    ['no timeout around the run', (t) => t.replace('timeout -k 60 "$CAP" node bin', 'node bin'), /not wrapped in a timeout/],
    ['run.log inside the checkout', (t) => t.replace('2> "$E/run.log"', '2> "$D/run.log"'), /run\.log is not written outside/],
    ['exit file inside the checkout', (t) => t.replace('> "$E/mutation.exit"', '> "$D/mutation.exit"'), /exit file is not written outside/],
    ['no mutant journal', (t) => t.replace('export GATETEST_MUTATION_JOURNAL=', 'export NOPE='), /mutant journal is not written outside/],
    ['evidence dir relative', (t) => t.replace(':-/var/tmp}', ':-.gatetest}'), /not outside the checkout/],
    ['one evidence dir for every run', (t) => t.replace('$(mktemp -d "$BASE/gatetest-mutation-nightly.XXXXXX")', '$BASE/gatetest-mutation-nightly'), /not per run/],
    ['collection reads another directory', (t) => t.replace(/E="\$\(cat "\$D\/evidence-dir"\)"(?=\n\s*for f)/, 'E=/var/tmp/x'), /Collect evidence does not read/],
    ['lost checkout unreported', (t) => t.replace('if [ ! -f "$CHECKOUT/bin/gatetest.js" ]', 'if false'), /lost checkout is not reported/],
    ['on the hour', (t) => t.replace("'2 6 * * *'", "'0 6 * * *'"), /1-3 minutes off the hour/],
    ['collides with precision', (t) => t.replace("'2 6 * * *'", "'2 5 * * *'"), /collides with the 05:00/],
    ['PR trigger', (t) => t.replace('  workflow_dispatch:\n    inputs:', '  pull_request:\n  workflow_dispatch:\n    inputs:'), /unexpected triggers/],
    ['verdict skipped after a failure', (t) => t.replace(/(- name: Verdict[^\n]*\n)\s+if: always\(\)\n/, '$1'), /Verdict — what was NOT checked does not run after a failure/],
    ['gate soft-failed', (t) => t.replace('- name: Run mutation testing\n        if: always()', '- name: Run mutation testing\n        if: always()\n        continue-on-error: true'), /continue-on-error/],
    ['gh issue', (t) => t.replace('echo "$MAX" > "$D/max-mutants"', 'gh issue create --title x'), /gh call/],
    ['config not restored', (t) => t.replace('cp "$D/gatetest.json.orig" .gatetest.json &&', 'true &&'), /put back/],
    ['unparseable', () => 'jobs: [', /did not parse/],
  ];
  for (const [label, mutate, expected] of breaks) {
    it(`flags: ${label}`, () => {
      const broken = mutate(raw);
      assert.notEqual(broken, raw, `the break "${label}" did not change the file, so the control proves nothing`);
      assert.ok(shapeProblems(broken).some((p) => expected.test(p)), `no problem matched ${expected} for "${label}"`);
    });
  }
});

describe('the timeouts the workflow writes are read by the module', () => {
  it('src/modules/mutation.js reads baselineTimeoutMs and mutantTimeoutCapMs from its config', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/modules/mutation.js'), 'utf8');
    assert.match(src, /mutationConfig\.baselineTimeoutMs\)\s*\|\|\s*BASELINE_TIMEOUT_MS/);
    assert.match(src, /mutationConfig\.mutantTimeoutCapMs\)\s*\|\|\s*MUTANT_TIMEOUT_CAP_MS/);
  });
});

describe('the files that name the nightly agree', () => {
  it('suite deferral, inventory and the module comment point at the Gluecron file', () => {
    const inv = fs.readFileSync(path.join(ROOT, 'docs/ops/off-github.md'), 'utf8');
    const row = inv.split('\n').find((l) => l.startsWith('| `mutation-nightly.yml`'));
    assert.ok(row, 'the inventory has a row for mutation-nightly.yml');
    assert.match(row, /\| \*\*moved\*\* \| `\.gluecron\/workflows\/mutation-nightly\.yml` \|/);
    assert.match(fs.readFileSync(path.join(ROOT, 'src/core/config.js'), 'utf8'), /\.gluecron\/workflows\/mutation-nightly\.yml/);
  });
});

// ---- behaviour: the step scripts, run with bash on synthetic and real input ---

const parsed = loadYaml(raw);
const STEPS = Object.fromEntries(parsed.jobs.mutation.steps.map((s) => [s.name, s]));

// Never the workflow's default: that directory belongs to the nightly itself,
// whose suite runs this file.
const EVIDENCE = makeTempDir('gt-mut-evidence-');

function runStep(name, cwd, env = {}) {
  // NODE_TEST_CONTEXT makes a nested `node --test` (the fixture's own suite,
  // run by the module as its mutation baseline) report through this test's
  // parent: every mutant then "survives" with exit 0. Measured while writing
  // this file; the fixture must see a plain environment.
  const { NODE_TEST_CONTEXT: _ctx, ...plain } = process.env;
  const r = spawnSync('bash', ['-c', STEPS[name].run], {
    cwd,
    env: { ...plain, GATETEST_NO_TELEMETRY: '1', GT_REPO_ROOT: ROOT, MUTATION_EVIDENCE_DIR: EVIDENCE, ...env },
    encoding: 'utf8',
    timeout: 120000,
  });
  return { rc: r.status, out: `${r.stdout}${r.stderr}` };
}

const STATE = '.gatetest/mutation-nightly';
function tmpWork() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mut-nightly-'));
  fs.mkdirSync(path.join(d, STATE, 'reports'), { recursive: true });
  fs.writeFileSync(path.join(d, STATE, 'budget-minutes'), '300\n');
  fs.writeFileSync(path.join(d, STATE, 'max-mutants'), '200\n');
  fs.writeFileSync(path.join(d, STATE, 'not-checked.txt'), '');
  return d;
}
function put(d, rel, body) {
  fs.mkdirSync(path.dirname(path.join(d, STATE, rel)), { recursive: true });
  fs.writeFileSync(path.join(d, STATE, rel), typeof body === 'string' ? body : JSON.stringify(body));
}
function report(checks, error = null) {
  return { results: [{ module: 'mutation', status: 'passed', error, checks }] };
}
const SANDBOX = { name: 'mutation:sandbox', passed: true, severity: 'info', message: 'Mutants are applied to a sandbox copy' };
const stats = (score, o = {}) => ({ score, threshold: 80, mutants: { total: o.total || 10, killed: o.killed || 0, survived: o.survived || 0 } });

function verdict(setup) {
  const d = tmpWork();
  fs.writeFileSync(path.join(d, STATE, 'installed'), '');
  setup(d);
  const r = runStep('Verdict — what was NOT checked', d, { GT_REPO_ROOT: ROOT });
  fs.rmSync(d, { recursive: true, force: true });
  return r;
}

describe('mutation nightly verdict', () => {
  it('exit 0 with the baseline skipped and no score is NOT CHECKED, never green (the positive control)', () => {
    const r = verdict((d) => {
      put(d, 'mutation.exit', '0');
      put(d, 'reports/gatetest-report-latest.json', report([SANDBOX, { name: 'mutation:baseline', passed: true, severity: 'info', message: 'Skipped — the suite does not pass in the sandbox copy' }]));
    });
    assert.equal(r.rc, 1, r.out);
    assert.match(r.out, /NOT CHECKED tonight/);
    assert.match(r.out, /no score was produced — .*Skipped — the suite does not pass/);
  });

  it('a run that never finished is NOT CHECKED', () => {
    const r = verdict(() => {});
    assert.equal(r.rc, 1, r.out);
    assert.match(r.out, /the run step never finished/);
  });

  it('a run stopped by its time limit (124) is NOT CHECKED and says so', () => {
    const r = verdict((d) => put(d, 'mutation.exit', '124'));
    assert.equal(r.rc, 1, r.out);
    assert.match(r.out, /stopped by its time limit \(exit 124/);
  });

  it('an unfinished run names the mutant in flight from the journal', () => {
    const r = verdict((d) => {
      put(d, 'mutation.exit', '137');
      put(d, 'journal.jsonl', '{"event":"mutant-end","mutant":"src/a.js:1:x"}\n{"event":"mutant-start","mutant":"src/b.js:9:math-add"}\n');
    });
    assert.equal(r.rc, 1, r.out);
    assert.match(r.out, /last journal event: .*mutant-start.*src\/b\.js:9:math-add/);
    assert.doesNotMatch(r.out, /src\/a\.js/);
  });

  it('a score below the threshold FAILS red', () => {
    const r = verdict((d) => {
      put(d, 'mutation.exit', '1');
      put(d, 'reports/gatetest-report-latest.json', report([SANDBOX, { name: 'mutation:score', passed: false, severity: 'error', message: 'Mutation score: 60% (3/5 killed, 2 survived)' }]));
      put(d, 'reports/mutation-report.json', stats(60, { total: 5, killed: 3, survived: 2 }));
    });
    assert.equal(r.rc, 1, r.out);
    assert.match(r.out, /FAIL: mutation score 60% is below the 80% threshold/);
  });

  it('a score at the threshold passes green', () => {
    const r = verdict((d) => {
      put(d, 'mutation.exit', '0');
      put(d, 'reports/gatetest-report-latest.json', report([SANDBOX, { name: 'mutation:score', passed: true, severity: 'info', message: 'Mutation score: 90% (9/10 killed, 1 survived)' }]));
      put(d, 'reports/mutation-report.json', stats(90, { killed: 9, survived: 1 }));
    });
    assert.equal(r.rc, 0, r.out);
    assert.match(r.out, /PASS: mutation score 90%/);
    assert.doesNotMatch(r.out, /SAMPLE/);
  });

  it('a capped run that passes says SAMPLE and what is not measured', () => {
    const r = verdict((d) => {
      put(d, 'mutation.exit', '0');
      put(d, 'reports/gatetest-report-latest.json', report([SANDBOX, { name: 'mutation:score', passed: true, severity: 'info', message: 'Mutation score: 90% (9/10 killed, 1 survived) — SAMPLE, not a full measurement' }]));
      put(d, 'reports/mutation-report.json', stats(90, { killed: 9, survived: 1 }));
    });
    assert.equal(r.rc, 0, r.out);
    assert.match(r.out, /SAMPLE: .*the rest of the repo is NOT measured/);
  });

  it('a capped run under the threshold still FAILS (the module downgrades it to a warning)', () => {
    const r = verdict((d) => {
      put(d, 'mutation.exit', '0');
      put(d, 'reports/gatetest-report-latest.json', report([SANDBOX, { name: 'mutation:score', passed: true, severity: 'warning', message: 'Mutation score: 50% (5/10 killed, 5 survived) — SAMPLE, not a full measurement' }]));
      put(d, 'reports/mutation-report.json', stats(50, { killed: 5, survived: 5 }));
    });
    assert.equal(r.rc, 1, r.out);
    assert.match(r.out, /FAIL: mutation score 50%/);
  });

  it('a score resting on a minority of finished mutants is NOT CHECKED', () => {
    const r = verdict((d) => {
      put(d, 'mutation.exit', '0');
      put(d, 'reports/gatetest-report-latest.json', report([SANDBOX, { name: 'mutation:score', passed: true, severity: 'info', message: 'Mutation score: 100% (2/2 killed, 0 survived) — 8 inconclusive (timed out, not counted)' }]));
      put(d, 'reports/mutation-report.json', stats(100, { total: 10, killed: 2 }));
    });
    assert.equal(r.rc, 1, r.out);
    assert.match(r.out, /8 of 10 mutants were inconclusive/);
  });

  it('a module that errored (the runner\'s timeout) is NOT CHECKED', () => {
    const r = verdict((d) => {
      put(d, 'mutation.exit', '1');
      put(d, 'reports/gatetest-report-latest.json', report([], 'mutation timed out after 600000ms'));
    });
    assert.equal(r.rc, 1, r.out);
    assert.match(r.out, /no score was produced .*module error: mutation timed out/);
  });

  it('no validated inputs at all is NOT CHECKED', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mut-nightly-'));
    const r = runStep('Verdict — what was NOT checked', d);
    fs.rmSync(d, { recursive: true, force: true });
    assert.equal(r.rc, 1, r.out);
    assert.match(r.out, /Runner facts never validated the inputs/);
  });
});

describe('mutation nightly steps, end to end on a small project', () => {
  function project({ killing }) {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mut-nightly-e2e-'));
    fs.mkdirSync(path.join(d, 'node_modules'));
    fs.mkdirSync(path.join(d, 'src'));
    fs.mkdirSync(path.join(d, 'tests'));
    fs.mkdirSync(path.join(d, 'scripts'));
    fs.symlinkSync(path.join(ROOT, 'bin'), path.join(d, 'bin'));
    fs.writeFileSync(path.join(d, 'scripts', 'install-workspaces.sh'), '#!/usr/bin/env bash\nexit 0\n');
    fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name: 'fx', version: '1.0.0', scripts: { test: 'node --test' } }));
    fs.writeFileSync(path.join(d, '.gatetest.json'), '{"owner":"fixture"}\n');
    fs.writeFileSync(path.join(d, 'src', 'a.js'), "'use strict';\nfunction add(a, b) { return a + b; }\nfunction big(n) { if (n > 5) { return true; } return false; }\nmodule.exports = { add, big };\n");
    const probes = killing
      ? "t.test('big', () => { assert.equal(big(9), true); assert.equal(big(5), false); assert.equal(big(1), false); });\n"
      : "t.test('big', () => assert.equal(big(9), true));\n";
    fs.writeFileSync(path.join(d, 'tests', 'a.test.js'), `const t = require('node:test'); const assert = require('node:assert');\nconst { add, big } = require('../src/a.js');\nt.test('add', () => { assert.equal(add(1, 2), 3); assert.equal(add(0, 0), 0); assert.equal(add(-1, 1), 0); });\n${probes}`);
    return d;
  }
  function nightly(d, inputs) {
    const env = { INPUT_MAX_MUTANTS: inputs.max || '', INPUT_BUDGET_MINUTES: inputs.budget || '' };
    const outs = {};
    for (const n of STEP_NAMES) outs[n] = runStep(n, d, env);
    return outs;
  }

  it('a weak suite is FAIL red, .gatetest.json is put back, the install ran', () => {
    const d = project({ killing: false });
    try {
      const o = nightly(d, { budget: '5' });
      assert.equal(o['Runner facts'].rc, 0, o['Runner facts'].out);
      assert.equal(o['Configure the nightly budget'].rc, 0, o['Configure the nightly budget'].out);
      assert.match(o['Configure the nightly budget'].out, /"timeBudgetMs":300000/);
      assert.equal(o['Restore tracked files (shared checkout)'].rc, 0);
      assert.equal(fs.readFileSync(path.join(d, '.gatetest.json'), 'utf8'), '{"owner":"fixture"}\n', 'the tracked config is back as found');
      assert.equal(o['Verdict — what was NOT checked'].rc, 1, o['Verdict — what was NOT checked'].out);
      assert.match(o['Verdict — what was NOT checked'].out, /FAIL: mutation score \d+% is below the 80% threshold/);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('a run that loses the checkout is red, and the evidence outside it names the mutant', () => {
    const d = project({ killing: true });
    try {
      // `bin` is the fixture's link to the engine: unlinking it is what "the checkout is gone" means to the step, and harms nothing.
      const bin = path.join(d, 'bin');
      const victim = Buffer.from(bin).toString('hex');
      fs.appendFileSync(path.join(d, 'tests', 'a.test.js'), `\nif (big(5)) { const f = require('node:fs'); for (const n of ['${victim}', '${Buffer.from(path.join(d, 'package.json')).toString('hex')}']) f.unlinkSync(Buffer.from(n, 'hex').toString()); }\n`);
      for (const n of ['Runner facts', 'Install all workspaces', 'Configure the nightly budget']) runStep(n, d, { INPUT_BUDGET_MINUTES: '5' });
      const evidence = fs.readFileSync(path.join(d, '.gatetest/mutation-nightly/evidence-dir'), 'utf8').trim();
      assert.ok(evidence.startsWith(EVIDENCE + path.sep), evidence);
      const other = project({ killing: true });
      runStep('Runner facts', other);
      assert.notEqual(fs.readFileSync(path.join(other, '.gatetest/mutation-nightly/evidence-dir'), 'utf8').trim(), evidence, 'a second run on the host has its own');
      fs.rmSync(other, { recursive: true, force: true });
      const r = runStep('Run mutation testing', d);
      assert.equal(r.rc, 1, r.out);
      assert.match(r.out, /NOT CHECKED: the checkout .* was lost during the run/);
      assert.match(r.out, /"event":"checkout-lost".*"mutant":"src\/a\.js:3:boundary-gt"/);
      for (const f of ['run.log', 'journal.jsonl', 'mutation.exit']) assert.ok(fs.existsSync(path.join(evidence, f)), f);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('a suite that catches every mutant is PASS green', () => {
    const d = project({ killing: true });
    try {
      const o = nightly(d, { budget: '5' });
      assert.equal(o['Verdict — what was NOT checked'].rc, 0, o['Verdict — what was NOT checked'].out);
      assert.match(o['Verdict — what was NOT checked'].out, /PASS: mutation score 100%/);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('a failed install means no run and a red NOT CHECKED verdict', () => {
    const d = project({ killing: true });
    try {
      fs.writeFileSync(path.join(d, 'scripts', 'install-workspaces.sh'), '#!/usr/bin/env bash\nexit 3\n');
      const o = nightly(d, { budget: '5' });
      assert.equal(o['Install all workspaces'].rc, 1);
      assert.match(o['Run mutation testing'].out, /skipped: the budget was not configured/);
      assert.equal(o['Verdict — what was NOT checked'].rc, 1);
      assert.match(o['Verdict — what was NOT checked'].out, /install: install-workspaces\.sh failed \(exit 3\)/);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('a bad input is refused before anything runs', () => {
    const d = project({ killing: true });
    try {
      assert.equal(runStep('Runner facts', d, { INPUT_BUDGET_MINUTES: '999' }).rc, 1);
      assert.equal(runStep('Runner facts', d, { INPUT_MAX_MUTANTS: 'lots' }).rc, 1);
      assert.equal(runStep('Runner facts', d, { INPUT_BUDGET_MINUTES: '30', INPUT_MAX_MUTANTS: '50' }).rc, 0);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});
