'use strict';

// .gluecron/workflows/precision.yml — nightly precision gate (Doctrine §2), red by design.
// Each predicate runs on the real file and on deliberately broken copies (Doctrine #3);
// step scripts run with bash on synthetic states.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.resolve(__dirname, '..');
const WORKFLOW = '.gluecron/workflows/precision.yml';
const loadYaml = (text) => { try { return require(path.join(ROOT, 'node_modules', 'js-yaml')).load(text); } catch { return require('js-yaml').load(text); } };

const raw = fs.readFileSync(path.join(ROOT, WORKFLOW), 'utf8').replace(/\r\n/g, '\n');
/** Comment lines dropped: the header names the things the rules forbid. */
const code = (text) => text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

const MAX_SHARDS = 4;
const SHARD_STEPS = Array.from({ length: MAX_SHARDS }, (_, i) => `Real-world shard ${i + 1}`);
const STANDING_STEP = 'Rule standing update (draft PR, ratchet-guarded)';
const STEP_NAMES = [
  'Runner facts', 'Install root dependencies', STANDING_STEP, 'Known-good corpus (strict)',
  'Known-bad corpus (strict)', 'Determinism', ...SHARD_STEPS,
  'Collect evidence', 'Upload evidence', 'Restore tracked files (shared checkout)',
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

  const perms = wf.permissions || {};
  if (perms.contents !== 'write' || perms['pull-requests'] !== 'write' || perms.actions !== 'write') {
    problems.push('permissions must grant contents:write, pull-requests:write and actions:write for the draft standing PR');
  }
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
  if (!/if ! timeout -k 30 \d+ npm ci --ignore-scripts /.test(install)) problems.push('the install is not npm ci --ignore-scripts under a timeout');
  if (/install-workspaces|cd website/.test(install)) problems.push('the install reaches beyond the root (the corpus needs the root only)');

  // The run deadline (PR 6974 review b51e6448, note 6): Runner facts records
  // it from the job budget less a reserve, and every work step caps its
  // timeout at the time left, so no hang can spend the Verdict's minutes.
  const budgetMin = Number((/^\s*BUDGET_MIN=(\d+)$/m.exec(facts) || [])[1]);
  const reserveMin = Number((/^\s*RESERVE_MIN=(\d+)$/m.exec(facts) || [])[1]);
  if (budgetMin !== job['timeout-minutes']) problems.push(`the run deadline's BUDGET_MIN (${budgetMin}) is not the job's timeout-minutes (${job['timeout-minutes']})`);
  // The reserve holds what is off the clock (the checkout before Runner
  // facts) and the steps after the work: the bounded upload plus at least
  // two minutes for Collect, Restore and the Verdict.
  const uploadMin = (steps.find((st) => st.name === 'Upload evidence') || {})['timeout-minutes'];
  if (typeof uploadMin !== 'number') problems.push('Upload evidence has no timeout-minutes (the built-in has no timeout of its own)');
  else if (!(reserveMin >= uploadMin + 2)) problems.push(`the run deadline keeps ${reserveMin} minutes, less than the upload's ${uploadMin} plus 2 for Collect, Restore and the Verdict`);
  if (!/\(BUDGET_MIN - RESERVE_MIN\) \* 60 \)\) > \.gatetest-precision\/deadline/.test(facts)) problems.push('Runner facts does not write the run deadline');
  const budgetProblems = (name, run) => {
    const out = [];
    if (!/LEFT=\$\(\( \$\(cat "\$D\/deadline"\) - \$\(date \+%s\) \)\)/.test(run)) out.push(`${name} does not read the run deadline`);
    if (!/if \[ "\$LEFT" -lt 60 \]; then\n\s*echo "[^"]*: the job's time budget was spent before this step started[^"]*" >> "\$D\/not-checked\.txt"[\s\S]*?exit 0/.test(run)) out.push(`${name} does not record NOT CHECKED when the budget is spent`);
    const cap = Number((/^\s*CAP=(\d+)$/m.exec(run) || [])[1]);
    if (!(cap > 0 && cap <= 1680)) out.push(`${name}: CAP ${cap} is not a limit under the 30-minute step cap`);
    if (!/if \[ "\$LEFT" -lt "\$CAP" \]; then CAP="\$LEFT"; fi/.test(run)) out.push(`${name} does not cap its timeout at the time left`);
    if (!/timeout -k 30 "\$CAP" /.test(run)) out.push(`${name} is not wrapped in timeout "$CAP"`);
    return out;
  };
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
    problems.push(...budgetProblems(n, run));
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
    problems.push(...budgetProblems(n, run));
    if (!/TMPDIR="\$\(mktemp -d\)"[\s\S]*rm -rf "\$TMPDIR"/.test(run)) problems.push(`${n} does not clone into a private TMPDIR it removes`);
    if (!/echo "\$RC" > "\$D\/shard-\$K\.exit"[\s\S]*exit "\$RC"/.test(run)) problems.push(`${n}: the exit code is not recorded and returned`);
  });

  const standing = byName[STANDING_STEP] || {};
  const standingRun = String(standing.run || '');
  if (stepNames.indexOf(STANDING_STEP) >= stepNames.indexOf(SHARD_STEPS[0])) problems.push(`${STANDING_STEP} must run before ${SHARD_STEPS[0]}`);
  if (!/node scripts\/ops\/precision-standing-pr\.js --apply --dispatch ci\.yml/.test(standingRun)) problems.push(`${STANDING_STEP} does not run scripts/ops/precision-standing-pr.js --apply --dispatch ci.yml`);
  if (!/echo "\$RC" > "\$D\/standing-pr\.exit"/.test(standingRun) || !/if \[ "\$RC" -eq 3 \]; then[\s\S]*>> "\$D\/not-checked\.txt"/.test(standingRun)) problems.push(`${STANDING_STEP} does not record standing-pr.exit and treat exit 3 as NOT CHECKED`);
  if ((standing.env || {}).MERJAX_TOKEN !== '${{ secrets.GITHUB_TOKEN }}') problems.push(`${STANDING_STEP} does not pass per-job secrets.GITHUB_TOKEN as MERJAX_TOKEN`);
  problems.push(...budgetProblems(STANDING_STEP, standingRun));

  const verdict = String(last.run || '');
  const nonEmpty = verdict.indexOf('if [ -s "$NC" ]; then');
  const block = nonEmpty >= 0 ? verdict.slice(nonEmpty, verdict.indexOf('\nfi', nonEmpty)) : '';
  if (!/\n\s*exit 1\s*$/.test(block)) problems.push('the verdict does not exit 1 on a non-empty not-checked file');
  if (!/NOT CHECKED tonight\. This run is red on purpose/.test(verdict)) problems.push('the verdict does not say the red is on purpose');
  if (!/for K in \$\(seq 1 "\$N"\); do/.test(verdict)) problems.push('the verdict does not walk shards 1..N');
  if (!/node scripts\/ops\/precision-verdict\.js --not-checked-file "\$NC" "\$\{FILES\[@\]\}"/.test(verdict)) problems.push('the verdict does not run precision-verdict.js over the shard JSONs with --not-checked-file');
  if (!/124\|137\) echo "\$key: stopped by its time limit/.test(verdict)) problems.push('the verdict does not name a time limit (exit 124/137) as NOT CHECKED');
  if (!/part standing-pr /.test(verdict)) problems.push('the verdict does not judge standing-pr');
  if (!/if grep -q "\^\$key:" "\$NC"; then return 0; fi/.test(verdict)) problems.push('the verdict counts a part twice when its step already recorded NOT CHECKED');
  // pipefail wherever a step pipes (note 5): a pipe stage's failure must not be swallowed by the last stage.
  for (const st of steps) {
    const run = String(st.run || '').replace(/\|\|/g, '');
    if (/\s\|\s/.test(run) && !/^\s*set -o pipefail$/m.test(String(st.run))) problems.push(`${st.name} pipes without set -o pipefail`);
  }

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

  const badSecrets = [...text.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((m) => m[1]).filter((n) => n !== 'GITHUB_TOKEN');
  if (badSecrets.length) problems.push(`references secrets.${badSecrets.join(', ')} — only per-job secrets.GITHUB_TOKEN on ${STANDING_STEP} is allowed`);
  for (const st of steps) if (st.name !== STANDING_STEP && /secrets\.|MERJAX_TOKEN|GITHUB_TOKEN/.test(JSON.stringify(st))) problems.push(`step "${st.name}" receives token/secrets — only ${STANDING_STEP} may receive the job token`);
  if (/--auto-merge|merjax_merge_pr/.test(text)) problems.push('standing PR workflow must never merge or arm auto-merge');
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
    for (const must of ['NOT on the', 'disagree and neither was', 'STEP_BUDGET_HARD_CAP_MS', 'off-github.md:51', 'NON-BLOCKING', 'Doctrine §2', 'reliability-corpus.yml', '30 minutes', 'SHARD STEPS', 'INPUT_<NAME>', 'THREE STATES', 'NOT_RULE_EVIDENCE', 'unit-tests:run', 'NEVER runs here']) {
      assert.ok(header.includes(must), `header must say: ${must}`);
    }
  });

  it('the upload step says its step timeout is not verified for a built-in', () => {
    const lines = raw.split('\n');
    const i = lines.findIndex((l) => l.trim() === '- name: Upload evidence');
    assert.match(lines.slice(i - 8, i).join('\n'), /whether it also bounds a built-in\n\s*# `uses:` step is NOT verified/);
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
      [shard2(text, 'timeout -k 30 "$CAP" node scripts/real-world', 'node scripts/real-world'), /shard 2 is not wrapped in timeout/],
      [shard2(text, 'if [ "$LEFT" -lt "$CAP" ]; then CAP="$LEFT"; fi', ''), /shard 2 does not cap its timeout at the time left/],
      [shard2(text, 'CAP=1200', 'CAP=1800'), /shard 2: CAP 1800 is not a limit under the 30-minute step cap/],
      [text.replace('timeout -k 30 "$CAP" node scripts/determinism-check.js', 'node scripts/determinism-check.js'), /Determinism is not wrapped in timeout/],
      [text.replace('BUDGET_MIN=55', 'BUDGET_MIN=60'), /BUDGET_MIN \(60\) is not the job's timeout-minutes \(55\)/],
      [text.replace('RESERVE_MIN=10', 'RESERVE_MIN=4'), /keeps 4 minutes, less than the upload's 3 plus 2/],
      [text.replace(/        timeout-minutes: 3\n(        uses: actions\/upload-artifact@)/, '$1'), /Upload evidence has no timeout-minutes/],
      [text.replace('if ! timeout -k 30 600 npm ci', 'if ! npm ci'), /npm ci --ignore-scripts under a timeout/],
      [text.replace('            if grep -q "^$key:" "$NC"; then return 0; fi\n', ''), /counts a part twice/],
      [text.replace('      - name: Collect evidence\n        if: always()\n        run: |\n          set -o pipefail\n', '      - name: Collect evidence\n        if: always()\n        run: |\n'), /Collect evidence pipes without set -o pipefail/],
      [text.replace('      - name: Runner facts\n        run: |\n          set -o pipefail\n', '      - name: Runner facts\n        run: |\n'), /Runner facts pipes without set -o pipefail/],
      [shard2(text, '          rm -rf "$TMPDIR"\n', ''), /shard 2 does not clone into a private TMPDIR/],
      [shard2(text, '--reports-dir "$D/reports"', '--reports-dir "$D/reports" --ratchet'), /--ratchet/],
      [text.replace('for K in $(seq 1 "$N"); do', 'for K in 1 2 3; do'), /walk shards 1\.\.N/],
      [text.replace('precision-verdict.js --not-checked-file "$NC" "${FILES[@]}"', 'precision-verdict.js "${FILES[@]}"'), /precision-verdict\.js over the shard JSONs/],
      [text.replace('            sed \'s/^/  - /\' "$NC"\n            exit 1', '            sed \'s/^/  - /\' "$NC"\n            exit 0'), /exit 1 on a non-empty not-checked/],
      [text.replace('124|137) echo "$key: stopped by its time limit', '137) echo "$key: stopped by its time limit'), /exit 124\/137/],
      [text.replace('path: .gatetest-precision/artifact', 'path: .gatetest-precision'), /upload path/],
      [text.replace('        continue-on-error: true\n        uses: actions/upload-artifact@v4', '        uses: actions/upload-artifact@v4').replace('      - name: Determinism\n        if: always()\n', '      - name: Determinism\n        if: always()\n        continue-on-error: true\n'), /continue-on-error on Determinism/],
      [text.replace('git checkout -- "$f"', 'echo "$f"'), /restore step/],
      [text.replace('tar -czf "$D/artifact/reports.tar.gz" -C "$D" reports', 'cp -R "$D/reports" "$D/artifact/"'), /one tarball/],
      [text.replace('for f in "$D"/shard-*.json "$D"/not-checked.txt; do', 'for f in "$D"/not-checked.txt; do'), /copy the shard JSONs/],
      [`${text}\n        env:\n          T: \${{ secrets.X }}`, /references secrets\./],
      [text.replace('precision-standing-pr.js --apply --dispatch ci.yml', 'precision-standing-pr.js --dry-run'), /precision-standing-pr\.js --apply/],
      [text.replace('precision-standing-pr.js --apply --dispatch ci.yml', 'precision-standing-pr.js --apply --auto-merge --dispatch ci.yml'), /never merge or arm auto-merge/],
      [text.replace('if [ "$RC" -eq 3 ]; then', 'if false; then'), /treat exit 3 as NOT CHECKED/],
      [text.replace('part standing-pr ', 'echo standing-pr '), /verdict does not judge standing-pr/],
      [shard2(text, '        if: always()\n', '        if: always()\n        env:\n          MERJAX_TOKEN: leaked\n'), /receives token\/secrets/],
      [(() => { const s = text.indexOf(`      - name: ${STANDING_STEP}`); const e = text.indexOf('      - name: Known-good'); const c = text.indexOf('      - name: Collect evidence'); return text.slice(0, s) + text.slice(e, c) + text.slice(s, e) + text.slice(c); })(), /must run before Real-world shard 1/],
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

function workspace({ job = 'all', shards = '2', installed = true, deadlineIn = 3000 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'precision-wf-'));
  const D = path.join(dir, '.gatetest-precision');
  fs.mkdirSync(path.join(D, 'artifact'), { recursive: true });
  fs.writeFileSync(path.join(D, 'not-checked.txt'), '');
  if (job !== null) fs.writeFileSync(path.join(D, 'job'), `${job}\n`);
  if (shards !== null) fs.writeFileSync(path.join(D, 'shards'), `${shards}\n`);
  if (installed) fs.writeFileSync(path.join(D, 'installed'), '');
  fs.writeFileSync(path.join(D, 'deadline'), `${Math.floor(Date.now() / 1000) + deadlineIn}\n`);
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
  it('a shard step that starts with the budget spent records NOT CHECKED, runs nothing, and the verdict names it once', () => {
    const dir = workspace({ shards: '2', deadlineIn: 30 });
    const s = runStep('Real-world shard 2', dir);
    assert.equal(s.code, 0, s.out);
    assert.match(s.out, /NOT CHECKED: no time left in the job budget for shard-2/);
    assert.ok(!fs.existsSync(path.join(dir, 'fake.log')), 'the scan never started');
    assert.equal(fs.readFileSync(P(dir, 'not-checked.txt'), 'utf8'), "shard-2: the job's time budget was spent before this step started, so what shard 2/2 would have measured is unknown\n");
    write(dir, 'shard-1.json', shardJson(1, 2, [r('express', 'aaaa', 0, { ceiling: 0 }), r('NodeGoat', 'cccc', 41, { floor: 40 })], ['express', 'NodeGoat']));
    for (const k of ['known-good', 'known-bad', 'determinism', 'shard-1', 'standing-pr']) write(dir, `${k}.exit`, '0\n');
    const v = runStep('Verdict — what was NOT checked', dir);
    assert.equal(v.code, 1);
    assert.match(v.out, /red on purpose[\s\S]*- shard-2: the job's time budget was spent/);
    assert.equal((v.out.match(/^\s+- shard-2:/gm) || []).length, 1, 'named once, not also as "never finished"');
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('a step with less time left than its limit gets only the time left', () => {
    const dir = workspace({ shards: '1', deadlineIn: 200 });
    fs.mkdirSync(path.join(dir, 'shim'));
    fs.writeFileSync(path.join(dir, 'shim', 'timeout'), '#!/bin/sh\necho "timeout $*" >> "$FAKE_LOG"\nshift 3\nexec "$@"\n', { mode: 0o755 });
    const s = runStep('Real-world shard 1', dir, { PATH: `${path.join(dir, 'shim')}:${process.env.PATH}` });
    assert.equal(s.code, 0, s.out);
    const cap = Number(/^timeout -k 30 (\d+) node/m.exec(fs.readFileSync(path.join(dir, 'fake.log'), 'utf8'))[1]);
    assert.ok(cap <= 200 && cap >= 190, `capped at the time left, got ${cap}`);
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
    for (const k of ['known-good', 'known-bad', 'determinism', 'shard-1', 'shard-2', 'standing-pr']) write(dir, `${k}.exit`, '0\n');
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
    assert.match(v.out, /- shard-2: stopped by its time limit \(exit 124: the step.s timeout or the run deadline\)/);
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
    const out = { ...res, job: read('job'), shards: read('shards'), deadline: Number(read('deadline')) };
    fs.rmSync(dir, { recursive: true, force: true });
    return out;
  };
  it('a schedule run (no inputs) is job=all shards=3, and prints each toolchain', () => {
    const f = facts({ INPUT_JOB: '', INPUT_SHARDS: '' });
    assert.equal(f.code, 0, f.out);
    assert.equal(f.job, 'all');
    assert.equal(f.shards, '3');
    const left = f.deadline - Math.floor(Date.now() / 1000);
    assert.ok(left > 44 * 60 && left <= 45 * 60, `deadline is the 55-minute budget less 10, got ${left} s`);
    for (const t of ['go', 'python3', 'ruby', 'java']) assert.match(f.out, new RegExp(`toolchain ${t}: `));
  });
  it('a bad job or a shard count outside 1-4 is red and writes nothing for the later steps', () => {
    for (const env of [{ INPUT_JOB: 'everything' }, { INPUT_SHARDS: '5' }, { INPUT_SHARDS: '0' }, { INPUT_SHARDS: 'two' }]) {
      const f = facts(env);
      assert.equal(f.code, 1, JSON.stringify(env));
      assert.equal(f.job, null);
      assert.equal(f.shards, null);
      assert.equal(f.deadline, 0, 'no deadline either');
    }
  });
});

// The restore step uses `mapfile` (bash 4+). The workflow runs on a Linux runner;
// macOS ships bash 3.2, where `mapfile` is absent and the step cannot do its job.
// Detect the capability, not the OS: Linux (and any bash 4+) still runs the test.
const BASH_HAS_MAPFILE = (() => {
  try { execFileSync('bash', ['-c', 'mapfile -t A < <(true)'], { stdio: 'ignore' }); return true; } catch { return false; } // error-ok — no mapfile means skip
})();
const NO_MAPFILE = !BASH_HAS_MAPFILE && 'needs bash 4+ mapfile; the workflow runs on Linux only';

describe(`${WORKFLOW}: the restore step leaves a shared checkout as found`, () => {
  it('a rewritten tracked file is named and checked out again; an untouched tree says so', { skip: NO_MAPFILE }, () => {
    const dir = makeTempDir('precision-wf-git-');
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
