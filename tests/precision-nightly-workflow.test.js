'use strict';

// =============================================================================
// .gluecron/workflows/precision.yml — the false-positive gate (Doctrine §2),
// nightly on Gluecron, red by design
// =============================================================================
// .github/workflows/reliability-corpus.yml ran the known-good / known-bad
// corpus, determinism and the real-world corpus on GitHub Actions, which
// stopped on 2026-10-08; the Gluecron merge gate runs none of the three
// (docs/ops/off-github.md). This workflow runs them nightly and on demand,
// the real-world corpus as shard steps (a step is capped at 30 minutes), with
// the e2e nightly's discipline: anything selected that did not finish is NOT
// CHECKED and the last step is red on purpose. Each rule below is a predicate
// run on the real file AND on a deliberately broken copy (Doctrine #3), and
// the step scripts are run with bash on synthetic states.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const WORKFLOW = '.gluecron/workflows/precision.yml';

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

const MAX_SHARDS = 4;
const SHARD_STEPS = Array.from({ length: MAX_SHARDS }, (_, i) => `Real-world shard ${i + 1}`);
const STEP_NAMES = [
  'Runner facts',
  'Install root dependencies',
  'Known-good corpus (strict)',
  'Known-bad corpus (strict)',
  'Determinism',
  ...SHARD_STEPS,
  'Collect evidence',
  'Upload evidence',
  'Restore tracked files (shared checkout)',
  'Verdict — what was NOT checked',
];
/** Steps that must run after an earlier red, so one red does not hide another measurement. */
const ALWAYS = STEP_NAMES.filter((n) => !['Runner facts', 'Install root dependencies'].includes(n));

function shapeProblems(text) {
  const problems = [];
  let wf;
  try {
    wf = loadYaml(text);
  } catch (err) {
    return [`did not parse: ${err.message}`];
  }
  if (!wf || typeof wf !== 'object') return ['workflow did not parse to an object'];
  if (wf.name !== 'Precision corpus — Nightly') problems.push(`name is ${JSON.stringify(wf.name)}`);

  const on = wf.on || {};
  const crons = Array.isArray(on.schedule) ? on.schedule.map((s) => s.cron) : [];
  if (crons.join(',') !== '0 5 * * *') problems.push('the schedule is not one nightly run at 05:00 UTC (after the 04:00 e2e nightly)');
  const inputs = (on.workflow_dispatch && on.workflow_dispatch.inputs) || null;
  if (!inputs) problems.push('no workflow_dispatch with inputs');
  else {
    const job = inputs.job || {};
    if (job.type !== 'choice' || !Array.isArray(job.options) || job.options.join(',') !== 'all,known,determinism,real-world' || job.default !== 'all') {
      problems.push('job input is not a choice of all | known | determinism | real-world defaulting to all');
    }
    if (!inputs.shards || String(inputs.shards.default) !== '3') problems.push('shards input does not default to "3"');
    const extraInputs = Object.keys(inputs).filter((k) => !['job', 'shards'].includes(k));
    if (extraInputs.length) problems.push(`unexpected inputs ${extraInputs.join(', ')}`);
  }
  const extra = Object.keys(on).filter((t) => !['schedule', 'workflow_dispatch'].includes(t));
  if (extra.length) problems.push(`unexpected triggers ${extra.join(', ')} — nightly + dispatch only, never a PR gate`);

  const jobs = wf.jobs || {};
  const names = Object.keys(jobs);
  if (names.length !== 1) problems.push(`expected one job, found ${names.length}`);
  const job = jobs[names[0]] || {};
  if (job['runs-on'] !== 'self') problems.push('job is not runs-on: self');
  if (typeof job['timeout-minutes'] !== 'number') problems.push('job has no timeout-minutes (each step would be capped at 10 minutes)');
  else if (job['timeout-minutes'] > 60) problems.push(`job timeout-minutes ${job['timeout-minutes']} is over the 60-minute run cap`);
  const steps = Array.isArray(job.steps) ? job.steps : [];
  const stepNames = steps.map((s) => s.name);
  if (stepNames.join('|') !== STEP_NAMES.join('|')) problems.push(`step order is ${stepNames.join(' > ')}`);
  const byName = Object.fromEntries(steps.map((s) => [s.name, s]));
  for (const n of ALWAYS) {
    if (byName[n] && byName[n].if !== 'always()') problems.push(`${n} does not run after a failure (if: always())`);
  }
  const last = steps[steps.length - 1] || {};
  if (!/^Verdict/.test(String(last.name))) problems.push('the verdict is not the last step');
  if (last.if !== 'always()') problems.push('the verdict does not run after a failure');

  // Runner facts: the toolchains are printed in both states and never asserted; the inputs are validated once.
  const facts = String((byName['Runner facts'] || {}).run || '');
  if (!/for t in go python3 ruby java; do/.test(facts)) problems.push('Runner facts does not print go, python3, ruby and java');
  if (!/toolchain \$t: NONE/.test(facts)) problems.push('Runner facts does not say when a toolchain is missing');
  if (/command -v "\$t"[^\n]*\|\|\s*exit/.test(facts)) problems.push('Runner facts asserts a toolchain (it must only print it)');
  if (!/JOB="\$\{INPUT_JOB:-all\}"/.test(facts)) problems.push('Runner facts does not default the job input to all');
  if (!/SHARDS="\$\{INPUT_SHARDS:-3\}"/.test(facts)) problems.push('Runner facts does not default the shards input to 3');
  const shardCase = (/case "\$SHARDS" in\n\s*([^)]*)\)/.exec(facts) || [])[1] || '';
  const allowed = Array.from({ length: MAX_SHARDS }, (_, i) => String(i + 1)).join('|');
  if (shardCase.trim() !== allowed) problems.push(`the shards input is not validated to ${allowed} (one per shard step), got ${JSON.stringify(shardCase.trim())}`);
  if (!/echo "\$SHARDS" > \.gatetest-precision\/shards/.test(facts) || !/echo "\$JOB" > \.gatetest-precision\/job/.test(facts)) problems.push('Runner facts does not write the validated inputs for the later steps');
  if (!/rm -rf \.gatetest-precision/.test(facts)) problems.push('Runner facts does not clear last night\'s state');

  const install = String((byName['Install root dependencies'] || {}).run || '');
  if (!/if ! npm ci --ignore-scripts /.test(install)) problems.push('the install is not npm ci --ignore-scripts');
  if (/install-workspaces|cd website/.test(install)) problems.push('the install reaches beyond the root (the corpus needs the root only)');

  const expectCmd = {
    'Known-good corpus (strict)': /node bin\/gatetest-reliability\.js --corpus reliability-corpus --category known-good --strict/,
    'Known-bad corpus (strict)': /node bin\/gatetest-reliability\.js --corpus reliability-corpus --category known-bad --strict/,
    Determinism: /node scripts\/determinism-check\.js/,
  };
  for (const [n, re] of Object.entries(expectCmd)) {
    const run = String((byName[n] || {}).run || '');
    if (!re.test(run)) problems.push(`${n} does not run its command`);
    const key = { 'Known-good corpus (strict)': 'known-good', 'Known-bad corpus (strict)': 'known-bad', Determinism: 'determinism' }[n];
    if (!new RegExp(`echo "\\$RC" > "\\$D/${key}\\.exit"[\\s\\S]*exit "\\$RC"`).test(run)) problems.push(`${n}: the exit code is not recorded and returned`);
  }

  // The shard wiring: step k runs `--shard k/N` with N read from the validated file, skips when k > N.
  SHARD_STEPS.forEach((n, i) => {
    const run = String((byName[n] || {}).run || '');
    const k = i + 1;
    if (!new RegExp(`^K=${k}$`, 'm').test(run)) problems.push(`${n} is not shard K=${k}`);
    if (!/N="\$\(cat "\$D\/shards"\)"/.test(run)) problems.push(`${n} does not read N from the validated shards file`);
    if (!/if \[ "\$K" -gt "\$N" \]; then echo "shard \$K: not used/.test(run)) problems.push(`${n} does not skip when its index is past the shard count`);
    if (!/node scripts\/real-world-precision\.js --shard "\$K\/\$N" --write-json "\$D\/shard-\$K\.json" --reports-dir "\$D\/reports"/.test(run)) problems.push(`${n} does not run --shard "$K/$N" with --write-json and --reports-dir`);
    if (/--ratchet/.test(run)) problems.push(`${n} runs --ratchet (a ratchet needs the whole corpus on the merged tree)`);
    if (!/timeout -k 30 1680 /.test(run)) problems.push(`${n} is not wrapped in timeout 1680 (under the 30-minute step cap, so a hang is exit 124 the verdict can name)`);
    if (!/TMPDIR="\$\(mktemp -d\)"[\s\S]*rm -rf "\$TMPDIR"/.test(run)) problems.push(`${n} does not clone into a private TMPDIR it removes`);
    if (!/echo "\$RC" > "\$D\/shard-\$K\.exit"[\s\S]*exit "\$RC"/.test(run)) problems.push(`${n}: the exit code is not recorded and returned`);
  });

  const verdict = String(last.run || '');
  const nonEmpty = verdict.indexOf('if [ -s "$NC" ]; then');
  const block = nonEmpty >= 0 ? verdict.slice(nonEmpty, verdict.indexOf('\nfi', nonEmpty)) : '';
  if (!/\n\s*exit 1\s*$/.test(block)) problems.push('the verdict does not exit 1 on a non-empty not-checked file');
  if (!/NOT CHECKED tonight\. This run is red on purpose/.test(verdict)) problems.push('the verdict does not say the red is on purpose');
  if (!/for K in \$\(seq 1 "\$N"\); do/.test(verdict)) problems.push('the verdict does not walk shards 1..N');
  if (!/node scripts\/ops\/precision-verdict\.js --not-checked-file "\$NC" "\$\{FILES\[@\]\}"/.test(verdict)) problems.push('the verdict does not run precision-verdict.js over the shard JSONs with --not-checked-file');
  if (!/124\|137\) echo "\$key: stopped by the step timeout/.test(verdict)) problems.push('the verdict does not name a step timeout (exit 124/137) as NOT CHECKED');

  const upload = byName['Upload evidence'] || {};
  if (!/^actions\/upload-artifact@/.test(String(upload.uses))) problems.push('Upload evidence is not actions/upload-artifact');
  if (String((upload.with || {}).path) !== '.gatetest-precision/artifact') problems.push('the upload path is not the assembled artifact dir');
  const uses = steps.map((s) => s.uses).filter(Boolean);
  const notBuiltIn = uses.filter((u) => !/^actions\/upload-artifact@/.test(u));
  if (notBuiltIn.length) problems.push(`uses: outside Gluecron's built-ins: ${notBuiltIn.join(', ')}`);
  const coe = steps.filter((s) => s['continue-on-error']).map((s) => s.name);
  if (coe.join(',') !== 'Upload evidence') problems.push(`continue-on-error on ${coe.join(', ') || 'no step'} — only the evidence upload may be advisory`);
  const collect = String((byName['Collect evidence'] || {}).run || '');
  if (!/tar -czf "\$D\/artifact\/reports\.tar\.gz" -C "\$D" reports/.test(collect)) problems.push('Collect evidence does not pack the reports into one tarball (7.8 MB raw for 7 repos, 440 KB packed)');
  if (!/cp "\$f" "\$D\/artifact\/"/.test(collect) || !/shard-\*\.json/.test(collect)) problems.push('Collect evidence does not copy the shard JSONs into the artifact');
  const restore = String((byName['Restore tracked files (shared checkout)'] || {}).run || '');
  if (!/git diff --name-only/.test(restore) || !/git checkout -- "\$f"/.test(restore)) problems.push('the restore step does not check out the tracked files the run rewrote');

  if (/secrets\./.test(text)) problems.push('references secrets. — this workflow needs none');
  if (/--ratchet/.test(text)) problems.push('--ratchet appears in the workflow (never from a shard, never from a nightly)');
  if (/\|\|\s*true\b/.test(text)) problems.push('a `|| true` masks a failure (bashSafety pipe-true blocks the gate)');
  if (/\bset \+e\b/.test(text)) problems.push('`set +e` turns failures off');
  return problems;
}

describe(`${WORKFLOW}: shape`, () => {
  const text = code(raw);

  it('holds every rule', () => {
    assert.deepEqual(shapeProblems(text), []);
  });

  it('every step has a comment above it saying what it proves', () => {
    const lines = raw.split('\n');
    for (const name of STEP_NAMES) {
      const i = lines.findIndex((l) => l.trim() === `- name: ${name}`);
      assert.ok(i > 0, `step "${name}" found`);
      let j = i - 1;
      while (j >= 0 && lines[j].trim() === '') j -= 1;
      assert.match(lines[j], /^\s*#/, `step "${name}" has a comment above it`);
      let block = '';
      while (j >= 0 && /^\s*#/.test(lines[j])) { block = `${lines[j]}\n${block}`; j -= 1; }
      assert.match(block, /Proves/, `step "${name}" says what it proves`);
    }
  });

  it('the header states the rules a reader needs', () => {
    const header = raw.split('\n').filter((l) => l.startsWith('#')).join('\n');
    for (const must of ['NON-BLOCKING', 'Doctrine §2', 'reliability-corpus.yml', '30 minutes', 'SHARD STEPS', 'INPUT_<NAME>', 'THREE STATES', 'NOT_RULE_EVIDENCE', 'unit-tests:run', 'NEVER runs here']) {
      assert.ok(header.includes(must), `header must say: ${must}`);
    }
  });

  it('control: each predicate fires on a deliberately broken copy', () => {
    const shard2 = (t, from, to) => {
      const at = t.indexOf('- name: Real-world shard 2');
      const end = t.indexOf('- name: Real-world shard 3');
      return t.slice(0, at) + t.slice(at, end).replace(from, to) + t.slice(end);
    };
    const broken = [
      [text.replace('name: Precision corpus — Nightly', 'name: Precision corpus - Nightly'), /name is/],
      [text.replace("- cron: '0 5 * * *'", "- cron: '0 4 * * *'"), /05:00 UTC/],
      [text.replace('          - determinism\n', ''), /job input/],
      [text.replace("default: '3'", "default: '2'"), /shards input does not default/],
      [text.replace('  workflow_dispatch:', '  pull_request:\n    branches: [main]\n  workflow_dispatch:'), /unexpected triggers pull_request/],
      [text.replace('runs-on: self', 'runs-on: ubuntu-latest'), /runs-on: self/],
      [text.replace('    timeout-minutes: 55\n', ''), /timeout-minutes/],
      [text.replace('    timeout-minutes: 55\n', '    timeout-minutes: 90\n'), /over the 60-minute run cap/],
      [text.replace('- name: Determinism', '- name: Determinism check'), /step order/],
      [text.replace('      - name: Real-world shard 3\n        if: always()', '      - name: Real-world shard 3'), /Real-world shard 3 does not run after a failure/],
      [text.replace('      - name: Verdict — what was NOT checked\n        if: always()', '      - name: Verdict — what was NOT checked'), /verdict does not run after a failure/],
      [text.replace('for t in go python3 ruby java; do', 'for t in go python3; do'), /go, python3, ruby and java/],
      [text.replace('toolchain $t: NONE', 'toolchain $t: missing'), /toolchain is missing/],
      [text.replace('if command -v "$t" >/dev/null 2>&1; then', 'command -v "$t" >/dev/null 2>&1 || exit 1\n            if true; then'), /asserts a toolchain/],
      [text.replace('SHARDS="${INPUT_SHARDS:-3}"', 'SHARDS="${INPUT_SHARDS:-2}"'), /default the shards input to 3/],
      [text.replace('            1|2|3|4) ;;', '            1|2|3|4|5) ;;'), /validated to 1\|2\|3\|4/],
      [text.replace('npm ci --ignore-scripts --no-audit', 'npm ci --no-audit'), /npm ci --ignore-scripts/],
      [text.replace('--category known-bad --strict', '--category known-bad'), /Known-bad corpus \(strict\) does not run its command/],
      [text.replace('echo "$RC" > "$D/determinism.exit"', 'true'), /Determinism: the exit code/],
      [shard2(text, 'K=2', 'K=1'), /Real-world shard 2 is not shard K=2/],
      [shard2(text, 'if [ "$K" -gt "$N" ]; then echo "shard $K: not used', 'if false; then echo "shard $K: not used'), /shard 2 does not skip/],
      [shard2(text, '--shard "$K/$N"', '--shard "1/1"'), /shard 2 does not run --shard/],
      [shard2(text, 'timeout -k 30 1680 node scripts/real-world', 'node scripts/real-world'), /shard 2 is not wrapped in timeout/],
      [shard2(text, '          rm -rf "$TMPDIR"\n', ''), /shard 2 does not clone into a private TMPDIR/],
      [shard2(text, '--reports-dir "$D/reports"', '--reports-dir "$D/reports" --ratchet'), /--ratchet/],
      [text.replace('for K in $(seq 1 "$N"); do', 'for K in 1 2 3; do'), /walk shards 1\.\.N/],
      [text.replace('precision-verdict.js --not-checked-file "$NC" "${FILES[@]}"', 'precision-verdict.js "${FILES[@]}"'), /precision-verdict\.js over the shard JSONs/],
      [text.replace('            sed \'s/^/  - /\' "$NC"\n            exit 1', '            sed \'s/^/  - /\' "$NC"\n            exit 0'), /exit 1 on a non-empty not-checked/],
      [text.replace('124|137) echo "$key: stopped by the step timeout', '137) echo "$key: stopped by the step timeout'), /exit 124\/137/],
      [text.replace('path: .gatetest-precision/artifact', 'path: .gatetest-precision'), /upload path/],
      [text.replace('        continue-on-error: true\n        uses: actions/upload-artifact@v4', '        uses: actions/upload-artifact@v4').replace('      - name: Determinism\n        if: always()\n', '      - name: Determinism\n        if: always()\n        continue-on-error: true\n'), /continue-on-error on Determinism/],
      [text.replace('git checkout -- "$f"', 'echo "$f"'), /restore step/],
      [text.replace('tar -czf "$D/artifact/reports.tar.gz" -C "$D" reports', 'cp -R "$D/reports" "$D/artifact/"'), /one tarball/],
      [text.replace('for f in "$D"/shard-*.json "$D"/not-checked.txt; do', 'for f in "$D"/not-checked.txt; do'), /copy the shard JSONs/],
      [`${text}\n        env:\n          T: \${{ secrets.X }}`, /references secrets\./],
      [text.replace('git status --short --untracked-files=no', 'git status --short --untracked-files=no || true'), /\|\| true/],
    ];
    for (const [mutant, expect] of broken) {
      assert.notEqual(mutant, text, `mutation applied: ${expect}`);
      const problems = shapeProblems(mutant);
      assert.ok(problems.some((p) => expect.test(p)), `must flag ${expect}; got: ${problems.join(' | ') || '(none)'}`);
    }
  });
});

// --- the step scripts, run with bash in a scratch workspace ------------------
// The shard, verdict and restore scripts are plain bash; running them on a
// synthetic .gatetest-precision/ state is the only way to prove the verdict
// they give, short of a runner. `node` is real; the scripts under scripts/ are
// stubs that record their arguments (for the shard step) or the real
// precision-verdict.js with a fixture manifest (for the verdict).

const STEP_RUN = (() => {
  const wf = loadYaml(raw);
  return Object.fromEntries(wf.jobs.precision.steps.filter((s) => s.run).map((s) => [s.name, s.run]));
})();

const MANIFEST = { repos: [
  { name: 'express', sha: 'aaaa', maxBlocking: 0 },
  { name: 'gin', sha: 'bbbb', maxBlocking: 0 },
  { name: 'NodeGoat', sha: 'cccc', minBlocking: 40 },
] };

function workspace({ job = 'all', shards = '2', installed = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'precision-wf-'));
  const D = path.join(dir, '.gatetest-precision');
  fs.mkdirSync(path.join(D, 'artifact'), { recursive: true });
  fs.writeFileSync(path.join(D, 'not-checked.txt'), '');
  if (job !== null) fs.writeFileSync(path.join(D, 'job'), `${job}\n`);
  if (shards !== null) fs.writeFileSync(path.join(D, 'shards'), `${shards}\n`);
  if (installed) fs.writeFileSync(path.join(D, 'installed'), '');
  // The real verdict script, reading a fixture manifest through the default path.
  fs.mkdirSync(path.join(dir, 'scripts', 'ops'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'reliability-corpus'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'reliability-corpus', 'real-world.json'), JSON.stringify(MANIFEST));
  fs.copyFileSync(path.join(ROOT, 'scripts', 'ops', 'precision-verdict.js'), path.join(dir, 'scripts', 'ops', 'precision-verdict.js'));
  // real-world-precision.js stub: exports MANIFEST for the verdict; as a CLI it records argv and TMPDIR, exits $FAKE_RC.
  fs.writeFileSync(path.join(dir, 'scripts', 'real-world-precision.js'), [
    "'use strict';",
    "const path = require('path');",
    "module.exports = { MANIFEST: path.join(__dirname, '..', 'reliability-corpus', 'real-world.json') };",
    'if (require.main === module) {',
    "  require('fs').appendFileSync(process.env.FAKE_LOG, `${process.argv.slice(2).join(' ')} tmp=${require('os').tmpdir()}\\n`);",
    "  process.exitCode = Number(process.env.FAKE_RC || 0);",
    '}',
  ].join('\n'));
  return dir;
}

function runStep(name, dir, env = {}) {
  assert.ok(STEP_RUN[name], `step "${name}" has a run: script`);
  const opts = { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, FAKE_LOG: path.join(dir, 'fake.log'), ...env } };
  try {
    return { code: 0, out: execFileSync('bash', ['-c', STEP_RUN[name]], opts) };
  } catch (err) {
    return { code: err.status, out: `${err.stdout || ''}${err.stderr || ''}` };
  }
}

const P = (dir, f) => path.join(dir, '.gatetest-precision', f);
const write = (dir, f, v) => fs.writeFileSync(P(dir, f), typeof v === 'string' ? v : JSON.stringify(v));
const shardJson = (index, of, rows, expected) => ({ shard: { index, of }, expected, repos: rows, failures: [], complete: true });
const r = (name, sha, blocking, bound) => ({ name, sha, blocking, ok: true, liveAdvisories: 0, environmentFindings: name === 'gin' ? 1 : 0, ...bound });

describe(`${WORKFLOW}: the shard steps`, () => {
  it('shard k of N runs --shard k/N into a private TMPDIR that is gone afterwards, and records the exit', () => {
    const dir = workspace({ shards: '2' });
    const s = runStep('Real-world shard 2', dir, { FAKE_RC: '1' });
    assert.equal(s.code, 1, s.out);
    const log = fs.readFileSync(path.join(dir, 'fake.log'), 'utf8');
    assert.match(log, /^--shard 2\/2 --write-json \.gatetest-precision\/shard-2\.json --reports-dir \.gatetest-precision\/reports tmp=(\S+)$/m);
    const tmp = /tmp=(\S+)/.exec(log)[1];
    assert.ok(!fs.existsSync(tmp), 'the private TMPDIR was removed');
    assert.equal(fs.readFileSync(P(dir, 'shard-2.exit'), 'utf8').trim(), '1');
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('a shard step past the shard count does nothing and is green', () => {
    const dir = workspace({ shards: '2' });
    const s = runStep('Real-world shard 3', dir);
    assert.equal(s.code, 0);
    assert.match(s.out, /shard 3: not used \(shards=2\)/);
    assert.ok(!fs.existsSync(path.join(dir, 'fake.log')));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('a job that does not select the real-world corpus skips every shard step', () => {
    const dir = workspace({ job: 'known' });
    assert.match(runStep('Real-world shard 1', dir).out, /not selected \(job=known\)/);
    assert.ok(!fs.existsSync(path.join(dir, 'fake.log')));
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe(`${WORKFLOW}: the verdict on synthetic states`, () => {
  const VERDICT = 'Verdict — what was NOT checked';
  const greenShards = (dir) => {
    write(dir, 'shard-1.json', shardJson(1, 2, [r('express', 'aaaa', 0, { ceiling: 0 }), r('NodeGoat', 'cccc', 41, { floor: 40 })], ['express', 'NodeGoat']));
    write(dir, 'shard-2.json', shardJson(2, 2, [r('gin', 'bbbb', 0, { ceiling: 0 })], ['gin']));
    for (const k of ['known-good', 'known-bad', 'determinism', 'shard-1', 'shard-2']) write(dir, `${k}.exit`, '0\n');
  };

  it('control: every part passed and every repo measured is GREEN, with the gin environment finding printed', () => {
    const dir = workspace();
    greenShards(dir);
    const v = runStep(VERDICT, dir);
    assert.equal(v.code, 0, v.out);
    assert.match(v.out, /known-good: passed[\s\S]*determinism: passed[\s\S]*gin\s+0\s+ceiling 0\s+ok\s+1\s+0[\s\S]*PRECISION VERDICT: GREEN[\s\S]*every selected part ran to the end and passed/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a missing shard JSON is NOT CHECKED by name, red on purpose', () => {
    const dir = workspace();
    greenShards(dir);
    fs.rmSync(P(dir, 'shard-2.json'));
    const v = runStep(VERDICT, dir);
    assert.equal(v.code, 1);
    assert.match(v.out, /red on purpose[\s\S]*- shard: shard-2\.json could not be read[\s\S]*- repo: gin was not measured by any shard/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a shard stopped by the timeout (exit 124) is NOT CHECKED, not FAILED', () => {
    const dir = workspace();
    greenShards(dir);
    write(dir, 'shard-2.exit', '124\n');
    const v = runStep(VERDICT, dir);
    assert.equal(v.code, 1);
    assert.match(v.out, /- shard-2: stopped by the step timeout \(exit 124\)/);
    assert.doesNotMatch(v.out, /shard-2: FAILED/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a ceiling breach is FAILED with the table, and no NOT CHECKED line', () => {
    const dir = workspace();
    greenShards(dir);
    write(dir, 'shard-2.json', shardJson(2, 2, [{ ...r('gin', 'bbbb', 1, { ceiling: 0 }), ok: false }], ['gin']));
    write(dir, 'shard-2.exit', '1\n');
    const v = runStep(VERDICT, dir);
    assert.equal(v.code, 1);
    assert.match(v.out, /shard-2: FAILED \(exit 1\)[\s\S]*gin\s+1\s+ceiling 0\s+FAIL[\s\S]*PRECISION VERDICT: RED — 1 FAIL, 0 NOT CHECKED[\s\S]*FAILED: a selected part failed/);
    assert.doesNotMatch(v.out, /red on purpose/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a strict corpus that failed is FAILED; one that never finished is NOT CHECKED', () => {
    const dir = workspace({ job: 'known' });
    write(dir, 'known-good.exit', '1\n');
    const v = runStep(VERDICT, dir);
    assert.equal(v.code, 1);
    assert.match(v.out, /known-good: FAILED \(exit 1\)[\s\S]*- known-bad: the step never finished/);
    assert.match(v.out, /job=known: the other parts were not selected/);
    assert.doesNotMatch(v.out, /real-world corpus/, 'job=known does not judge the shards');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('an install that never finished is NOT CHECKED even when nothing else wrote a line', () => {
    const dir = workspace({ job: 'determinism', installed: false });
    const v = runStep(VERDICT, dir);
    assert.equal(v.code, 1);
    assert.match(v.out, /- install: the install step never finished[\s\S]*- determinism: the step never finished/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('no validated inputs: red, nothing is known', () => {
    const dir = workspace({ job: null, shards: null });
    const v = runStep(VERDICT, dir);
    assert.equal(v.code, 1);
    assert.match(v.out, /NOT CHECKED: Runner facts never validated the inputs/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe(`${WORKFLOW}: Runner facts validates the inputs once`, () => {
  const facts = (env) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'precision-facts-'));
    const res = runStep('Runner facts', dir, env);
    const read = (f) => (fs.existsSync(path.join(dir, '.gatetest-precision', f)) ? fs.readFileSync(path.join(dir, '.gatetest-precision', f), 'utf8').trim() : null);
    const out = { ...res, job: read('job'), shards: read('shards') };
    fs.rmSync(dir, { recursive: true, force: true });
    return out;
  };
  it('a schedule run (no inputs) is job=all shards=3, and prints each toolchain', () => {
    const f = facts({ INPUT_JOB: '', INPUT_SHARDS: '' });
    assert.equal(f.code, 0, f.out);
    assert.equal(f.job, 'all');
    assert.equal(f.shards, '3');
    for (const t of ['go', 'python3', 'ruby', 'java']) assert.match(f.out, new RegExp(`toolchain ${t}: `));
  });
  it('a bad job or a shard count outside 1-4 is red and writes nothing for the later steps', () => {
    for (const env of [{ INPUT_JOB: 'everything' }, { INPUT_SHARDS: '5' }, { INPUT_SHARDS: '0' }, { INPUT_SHARDS: 'two' }]) {
      const f = facts(env);
      assert.equal(f.code, 1, JSON.stringify(env));
      assert.equal(f.job, null);
      assert.equal(f.shards, null);
    }
  });
});

describe(`${WORKFLOW}: the restore step leaves a shared checkout as found`, () => {
  it('a rewritten tracked file is named and checked out again; an untouched tree says so', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'precision-wf-git-'));
    const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    git('init', '-q');
    git('config', 'user.email', 't@example.invalid');
    git('config', 'user.name', 't');
    fs.mkdirSync(path.join(dir, 'reliability-corpus'));
    fs.writeFileSync(path.join(dir, 'reliability-corpus', 'real-world.json'), '{"repos":[]}\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    const clean = runStep('Restore tracked files (shared checkout)', dir);
    assert.equal(clean.code, 0, clean.out);
    assert.match(clean.out, /no tracked file changed/);
    fs.writeFileSync(path.join(dir, 'reliability-corpus', 'real-world.json'), '{"repos":["rewritten"]}\n');
    const r2 = runStep('Restore tracked files (shared checkout)', dir);
    assert.equal(r2.code, 0, r2.out);
    assert.match(r2.out, /- reliability-corpus\/real-world\.json/);
    assert.equal(fs.readFileSync(path.join(dir, 'reliability-corpus', 'real-world.json'), 'utf8'), '{"repos":[]}\n');
    assert.equal(git('status', '--short'), '');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
