'use strict';

// =============================================================================
// .gluecron/workflows/e2e.yml — the website Playwright matrix, nightly, red by
// design — and scripts/ops/e2e-summary.js, its counts
// =============================================================================
// The matrix was never run by any CI (ledger `watch-e2e-not-gated`): a merge
// GREEN on the gate carried e2e pins that could not pass. This workflow runs
// it nightly and on demand, non-blocking, with the trainer-nightly
// discipline: anything that did not run is NOT CHECKED and the last step is
// red on purpose. Each rule below is a predicate run on the real file AND on
// a deliberately broken copy (Doctrine #3: a probe that reports silence needs
// its positive control).
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const WORKFLOW = '.gluecron/workflows/e2e.yml';
const { summarize, render, main, errorFirstLine, notCheckedLines, MAX_TEST_LINES } = require('../scripts/ops/e2e-summary');
const { COLOUR_EMOJI_NOT_CHECKED, HOST_GAPS } = require('../scripts/ops/e2e-not-checked');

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
  'Chromium cache key',
  'Chromium cache',
  'Chromium install',
  'Chromium launch probe',
  'Build the website with the e2e env',
  'Run Playwright',
  'Summarise',
  'Upload evidence',
  'Restore files the build rewrote (shared checkout)',
  'Verdict — what was NOT checked',
];

/**
 * Every way the nightly can stop meaning what it says. Returns the problems;
 * empty means the shape holds. `text` is the comment-stripped YAML.
 */
function shapeProblems(text) {
  const problems = [];
  let wf;
  try {
    wf = loadYaml(text);
  } catch (err) {
    return [`did not parse: ${err.message}`];
  }
  if (!wf || typeof wf !== 'object') return ['workflow did not parse to an object'];
  if (wf.name !== 'Website E2E — Nightly') problems.push(`name is ${JSON.stringify(wf.name)}`);

  const on = wf.on || {};
  const crons = Array.isArray(on.schedule) ? on.schedule.map((s) => s.cron) : [];
  if (!crons.includes('0 4 * * *')) problems.push('no nightly schedule at 04:00 UTC (after the 03:00 trainer)');
  const inputs = (on.workflow_dispatch && on.workflow_dispatch.inputs) || null;
  if (!inputs) problems.push('no workflow_dispatch with inputs');
  else {
    const subset = inputs.subset || {};
    if (subset.type !== 'choice' || !Array.isArray(subset.options) || subset.options.join(',') !== 'full,matrix,system' || subset.default !== 'full') {
      problems.push('subset input is not a choice of full | matrix | system defaulting to full');
    }
    if (!inputs.workers || String(inputs.workers.default) !== '2') problems.push('workers input does not default to "2"');
    if (!inputs.probe_only || inputs.probe_only.type !== 'boolean' || inputs.probe_only.default !== false) problems.push('probe_only input is not a boolean defaulting to false');
  }
  const extra = Object.keys(on).filter((t) => !['schedule', 'workflow_dispatch'].includes(t));
  if (extra.length) problems.push(`unexpected triggers ${extra.join(', ')} — nightly + dispatch only, never a PR gate`);

  const jobs = wf.jobs || {};
  const names = Object.keys(jobs);
  if (names.length !== 1) problems.push(`expected one job, found ${names.length}`);
  const job = jobs[names[0]] || {};
  if (job['runs-on'] !== 'self') problems.push('job is not runs-on: self');
  if (job['timeout-minutes'] !== 45) problems.push('job timeout-minutes is not 45');
  const steps = Array.isArray(job.steps) ? job.steps : [];
  const stepNames = steps.map((s) => s.name);
  if (stepNames.join('|') !== STEP_NAMES.join('|')) problems.push(`step order is ${stepNames.join(' > ')}`);
  const last = steps[steps.length - 1] || {};
  if (!/^Verdict/.test(String(last.name))) problems.push('the verdict is not the last step');
  if (last.if !== 'always()') problems.push('the verdict does not run after a failure');
  const verdict = String(last.run || '');
  // The `if [ -s "$NC" ]` block itself must end in exit 1 — not some later exit.
  const nonEmpty = verdict.indexOf('if [ -s "$NC" ]; then');
  const block = nonEmpty >= 0 ? verdict.slice(nonEmpty, verdict.indexOf('\nfi', nonEmpty)) : '';
  if (!/\n\s*exit 1\s*$/.test(block)) problems.push('the verdict does not exit 1 on a non-empty not-checked file');
  if (!/NOT CHECKED tonight\. This run is red on purpose/.test(verdict)) problems.push('the verdict does not say the red is on purpose');
  if (!/playwright-exit[\s\S]*-ne 0[\s\S]*FAILED=1/.test(verdict)) problems.push('the verdict does not go red on a failed Playwright exit');

  const byName = Object.fromEntries(steps.map((s) => [s.name, s]));
  const pw = String((byName['Run Playwright'] || {}).run || '');
  if (!/--reporter=line(,json)?\b/.test(pw)) problems.push('the Playwright step does not pass --reporter=line');
  if (!/PLAYWRIGHT_JSON_OUTPUT_NAME=/.test(pw)) problems.push('the Playwright step writes no JSON results');
  if (!/E2E_WORKERS="\$\{INPUT_WORKERS:-2\}"/.test(pw)) problems.push('the Playwright step does not read the workers input with default 2');
  if (!/export CI=1/.test(pw)) problems.push('the Playwright step does not set CI=1');
  if (!/--project system/.test(pw)) problems.push('the system subset is not --project system');
  if (!/MATRIX_SPECS/.test(pw) || !/playwright\.config\.ts/.test(pw)) problems.push('the matrix subset is not read from playwright.config.ts');
  if (!/gatetest-e2e-fake-db-/.test(pw)) problems.push('the fake-DB tmp file is not deleted before the run');
  if (!/echo "\$RC" > \.gatetest-e2e\/playwright-exit[\s\S]*exit "\$RC"/.test(pw)) problems.push('the Playwright exit code is not recorded and returned');

  for (const name of ['Chromium install', 'Chromium launch probe', 'Run Playwright']) {
    const run = String((byName[name] || {}).run || '');
    if (!/PLAYWRIGHT_BROWSERS_PATH="\$PWD\/website\/\.pw"/.test(run)) problems.push(`${name}: PLAYWRIGHT_BROWSERS_PATH is not the workspace-relative website/.pw`);
  }
  // One definition of the browser install, shared with the merge gate and
  // the npm publish (scripts/ops/playwright-chromium.sh) — never a private copy.
  for (const [name, sub] of [['Chromium cache key', 'key'], ['Chromium install', 'install'], ['Chromium launch probe', 'probe']]) {
    const run = String((byName[name] || {}).run || '');
    if (!new RegExp(`bash scripts/ops/playwright-chromium\\.sh ${sub}\\b`).test(run)) problems.push(`${name} does not use the shared scripts/ops/playwright-chromium.sh ${sub}`);
  }
  const cache = byName['Chromium cache'] || {};
  if (!/^actions\/cache@/.test(String(cache.uses))) problems.push('Chromium cache is not actions/cache');
  if (!cache.with || cache.with.path !== 'website/.pw') problems.push('the cache path is not website/.pw');
  // Exact key only (review of PR 7006, e7152c09): a prefix restore grows the
  // saved website/.pw by a stale browser revision per Playwright upgrade.
  if (cache.with && ('restore-keys' in cache.with || 'restoreKeys' in cache.with)) problems.push('the Chromium cache has restore-keys; use the exact key only');
  const upload = byName['Upload evidence'] || {};
  if (!/^actions\/upload-artifact@/.test(String(upload.uses))) problems.push('Upload evidence is not actions/upload-artifact');
  // trace.zip records request bodies (a retried admin sign-in carries the
  // admin password): it is deleted from the artifact copy and the uploaded
  // path never names it. The JSON report goes up without webServer.env.
  const uploadPath = String((upload.with || {}).path || '');
  if (uploadPath !== '.gatetest-e2e/artifact') problems.push(`the upload path is ${JSON.stringify(uploadPath)}, not the assembled artifact dir`);
  if (/trace\.zip/.test(uploadPath)) problems.push('the upload path names trace.zip');
  const summarise = String((byName.Summarise || {}).run || '');
  if (!/find "\$D\/artifact\/test-results" -name 'trace\.zip' -delete/.test(summarise)) problems.push('Summarise does not exclude trace.zip from the artifact');
  if (!/delete r\.config\.webServer\.env/.test(summarise)) problems.push('the artifact copy of results.json keeps webServer.env');
  const restore = byName['Restore files the build rewrote (shared checkout)'] || {};
  if (restore.if !== 'always()') problems.push('the restore step does not run after a failure');
  const restoreRun = String(restore.run || '');
  // The loop header is what gets checked out; the status line after it is a report only.
  const forLine = (/^\s*for f in (.*); do$/m.exec(restoreRun) || [])[1] || '';
  for (const f of ['website/AGENTS.md', 'website/app/data/build-info.json', 'website/app/data/changelog.json']) {
    if (!forLine.split(/\s+/).includes(f)) problems.push(`the restore step does not check out ${f}`);
  }
  if (!/git checkout -- "\$f"/.test(restoreRun)) problems.push('the restore step does not git checkout the rewritten files');
  const uses = steps.map((s) => s.uses).filter(Boolean);
  const notBuiltIn = uses.filter((u) => !/^actions\/(cache|upload-artifact)@/.test(u));
  if (notBuiltIn.length) problems.push(`uses: outside Gluecron's built-ins: ${notBuiltIn.join(', ')}`);
  const coe = steps.filter((s) => s['continue-on-error']).map((s) => s.name);
  if (coe.join(',') !== 'Upload evidence') problems.push(`continue-on-error on ${coe.join(', ') || 'no step'} — only the evidence upload may be advisory`);

  const sum = String((byName.Summarise || {}).run || '');
  if (!/^\s*set -o pipefail/m.test(sum)) problems.push('Summarise has no pipefail, so the summariser exit is swallowed by tee');
  if (!/e2e-summary\.js[^\n]*\|\| echo "results: results\.json is not a Playwright JSON report[^\n]*>> "\$NC"/.test(sum)) problems.push('a non-report results.json does not become NOT CHECKED');
  // A spec's own host-gap failure (no colour emoji font, nightly run 2) reaches
  // not-checked.txt through the summariser, on the same call that prints the counts.
  if (!/e2e-summary\.js "\$D\/results\.json" --not-checked-file "\$NC"/.test(sum)) problems.push('the summariser is not asked to append host gaps to not-checked.txt (--not-checked-file "$NC")');
  // Runner facts names the colour emoji fonts in three states: listed, NONE, or no fc-list.
  const facts = String((byName['Runner facts'] || {}).run || '');
  if (!/if command -v fc-list >\/dev\/null 2>&1; then/.test(facts) || !/fc-list : family \| grep -i emoji/.test(facts)) problems.push('Runner facts does not list the emoji fonts with fc-list');
  if (!/fc-list: not installed/.test(facts)) problems.push('Runner facts does not say when fc-list is missing');
  if (!/emoji font: NONE/.test(facts)) problems.push('Runner facts does not say when no emoji font is installed');
  const build = String((byName['Build the website with the e2e env'] || {}).run || '');
  if (!/webServer\.command/.test(build) || !/grep -Eq '\\bdev\\b'/.test(build) || !/touch \.gatetest-e2e\/dev-config/.test(build)) problems.push('the build step does not refuse a config whose CI server is next dev');
  if (!/dev-config/.test(pw)) problems.push('the Playwright step does not skip on the dev-config marker');

  if (/secrets\./.test(text)) problems.push('references secrets. — this workflow needs none');
  if (/--with-deps/.test(text)) problems.push('--with-deps runs apt as root and fails on the runner image');
  // The command, not the words: the N3 guard's own NOT CHECKED line names "next dev".
  if (/\bnpm run dev\b/.test(text)) problems.push('next dev is ruled out (OOM-killed at 12.7 GB; cold compile misses the webServer timeout)');
  if (!/npm run build/.test(text)) problems.push('the production build step is missing');
  // Our own bashSafety rule (pipe-true) blocks a `|| true` in the full scan — gate run 376 measured it.
  if (/\|\|\s*true\b/.test(text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n'))) problems.push('a `|| true` masks a failure (bashSafety pipe-true blocks the gate)');
  return problems;
}

describe(`${WORKFLOW}: shape`, () => {
  const text = code(raw);

  it('holds every rule', () => {
    assert.deepEqual(shapeProblems(text), []);
  });

  it('every step has a one-line comment saying what it proves', () => {
    const lines = raw.split('\n');
    for (const name of STEP_NAMES) {
      const i = lines.findIndex((l) => l.trim() === `- name: ${name}`);
      assert.ok(i > 0, `step "${name}" found`);
      // walk up over blank lines to the comment block
      let j = i - 1;
      while (j >= 0 && lines[j].trim() === '') j -= 1;
      assert.match(lines[j], /^\s*#/, `step "${name}" has a comment above it`);
      let block = '';
      while (j >= 0 && /^\s*#/.test(lines[j])) { block = `${lines[j]}\n${block}`; j -= 1; }
      assert.match(block, /Proves/, `step "${name}" says what it proves`);
    }
  });

  it('the header states the three-state rule, the probe, and where the facts come from', () => {
    const header = raw.split('\n').filter((l) => l.startsWith('#')).join('\n');
    for (const must of ['NON-BLOCKING', 'red by design', 'probe_only', 'docs/RUNNER.md', 'SAVED ONLY AFTER A FULLY GREEN JOB', 'watch-e2e-not-gated', 'cdn.playwright.dev', 'INPUT_<NAME>']) {
      assert.ok(header.includes(must), `header must say: ${must}`);
    }
  });

  it('control: each predicate fires on a deliberately broken copy', () => {
    const broken = [
      [text.replace('name: Website E2E — Nightly', 'name: Website E2E - Nightly'), /name is/],
      [text.replace("- cron: '0 4 * * *'", "- cron: '0 3 * * *'"), /no nightly schedule/],
      [text.replace('          - system\n', ''), /subset input/],
      [text.replace("default: '2'", "default: '1'"), /workers input/],
      [text.replace('default: false', 'default: true'), /probe_only input/],
      [text.replace('  workflow_dispatch:', '  pull_request:\n    branches: [main]\n  workflow_dispatch:'), /unexpected triggers pull_request/],
      [text.replace('runs-on: self', 'runs-on: ubuntu-latest'), /runs-on: self/],
      [text.replace('timeout-minutes: 45', 'timeout-minutes: 60'), /timeout-minutes/],
      [text.replace('- name: Summarise', '- name: Summary'), /step order/],
      [text.replace('--reporter=line,json', '--reporter=html'), /--reporter=line/],
      [text.replace('E2E_WORKERS="${INPUT_WORKERS:-2}"', 'E2E_WORKERS=1'), /workers input with default 2/],
      [text.replace('export PLAYWRIGHT_BROWSERS_PATH="$PWD/website/.pw"\n          if ! bash scripts/ops/playwright-chromium.sh probe', 'export PLAYWRIGHT_BROWSERS_PATH="$HOME/.cache/ms-playwright"\n          if ! bash scripts/ops/playwright-chromium.sh probe'), /PLAYWRIGHT_BROWSERS_PATH is not the workspace-relative/],
      [text.replace('if ! bash scripts/ops/playwright-chromium.sh install; then', 'if ! (cd website && npx playwright install chromium); then'), /Chromium install does not use the shared/],
      [text.replace('run: bash scripts/ops/playwright-chromium.sh key', 'run: echo "PW_CACHE_KEY=pw-chromium-x" >> "$GITHUB_ENV"'), /Chromium cache key does not use the shared/],
      [text.replace('path: website/.pw', 'path: ~/.cache/ms-playwright'), /cache path/],
      [text.replace('          key: ${{ env.PW_CACHE_KEY }}\n', '          key: ${{ env.PW_CACHE_KEY }}\n          restore-keys: |\n            pw-chromium-\n'), /restore-keys/],
      [`${text}\n        env:\n          T: \${{ secrets.X }}`, /references secrets\./],
      [text.replace('bash scripts/ops/playwright-chromium.sh install', 'bash scripts/ops/playwright-chromium.sh install --with-deps'), /--with-deps/],
      [text.replace('npm run build', 'npm run dev'), /next dev is ruled out|production build step is missing/],
      [text.replace('echo "$RC" > .gatetest-e2e/playwright-exit', 'true'), /exit code is not recorded/],
      [text.replace('            sed \'s/^/  - /\' "$NC"\n            exit 1', '            sed \'s/^/  - /\' "$NC"\n            exit 0'), /exit 1 on a non-empty not-checked/],
      [text.replace('      - name: Verdict — what was NOT checked\n        if: always()', '      - name: Verdict — what was NOT checked'), /run after a failure/],
      [text.replace('        continue-on-error: true\n        uses: actions/upload-artifact@v4', '        uses: actions/upload-artifact@v4').replace('      - name: Run Playwright\n', '      - name: Run Playwright\n        continue-on-error: true\n'), /continue-on-error on Run Playwright/],
      [text.replace(/uses: actions\/cache@\S+/, 'uses: some-org/cache@v4'), /outside Gluecron's built-ins|not actions\/cache/],
      [text.replace('git status --short -- website/AGENTS.md website/app/data/\n', 'git status --short -- website/AGENTS.md website/app/data/ || true\n'), /\|\| true/],
      [text.replace('          set -o pipefail\n          D=.gatetest-e2e', '          D=.gatetest-e2e'), /no pipefail/],
      [text.replace(' || echo "results: results.json is not a Playwright JSON report, so the pass/fail/skip counts are unknown" >> "$NC"', ''), /non-report results\.json/],
      [text.replace("grep -Eq '\\bdev\\b'", "grep -Eq 'never-matches'"), /refuse a config whose CI server is next dev/],
      [text.replace('if [ -f .gatetest-e2e/dev-config ]; then echo "skipped', 'if false; then echo "skipped'), /skip on the dev-config marker/],
      [text.replace("            find \"$D/artifact/test-results\" -name 'trace.zip' -delete\n", ''), /exclude trace\.zip/],
      [text.replace('          path: .gatetest-e2e/artifact', '          path: |\n            .gatetest-e2e/artifact\n            website/test-results/**/trace.zip'), /upload path/],
      [text.replace('if (r.config && r.config.webServer) delete r.config.webServer.env;', ''), /keeps webServer\.env/],
      [text.replace('      - name: Restore files the build rewrote (shared checkout)\n        if: always()', '      - name: Restore files the build rewrote (shared checkout)'), /restore step does not run after a failure/],
      [text.replace('for f in website/AGENTS.md website/app/data/build-info.json', 'for f in website/app/data/build-info.json'), /does not check out website\/AGENTS\.md/],
      [text.replace(' --not-checked-file "$NC" | tee', ' | tee'), /--not-checked-file/],
      [text.replace('fc-list : family | grep -i emoji', 'fc-list : family | grep -i serif'), /list the emoji fonts/],
      [text.replace('echo "fc-list: not installed', 'echo "fontconfig missing'), /fc-list is missing/],
      [text.replace('echo "emoji font: NONE on this runner', 'echo "emoji font: none found'), /no emoji font is installed/],
      [text.replace("sed 's/^/emoji font: /' | grep . || echo", "sed 's/^/emoji font: /' | grep . || true; echo"), /\|\| true/],
    ];
    for (const [mutant, expect] of broken) {
      assert.notEqual(mutant, text, `mutation applied: ${expect}`);
      const problems = shapeProblems(mutant);
      assert.ok(problems.some((p) => expect.test(p)), `must flag ${expect}; got: ${problems.join(' | ') || '(none)'}`);
    }
  });
});

// --- the step scripts, run with bash in a scratch workspace ------------------
// The Summarise, Verdict and Build scripts are plain bash; running them on a
// synthetic .gatetest-e2e/ state is the only way to prove the verdict they
// give, short of a runner. `npx` and `npm` are shimmed on PATH so the build
// step reads a canned `--list` JSON and records, instead of running, `npm run
// build`; node is real.

const { execFileSync } = require('node:child_process');
const os = require('node:os');

const STEP_RUN = (() => {
  const wf = loadYaml(raw);
  return Object.fromEntries(wf.jobs.e2e.steps.filter((s) => s.run).map((s) => [s.name, s.run]));
})();

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-wf-'));
  fs.mkdirSync(path.join(dir, '.gatetest-e2e'));
  fs.writeFileSync(path.join(dir, '.gatetest-e2e', 'not-checked.txt'), '');
  fs.mkdirSync(path.join(dir, 'scripts', 'ops'), { recursive: true });
  for (const f of ['e2e-summary.js', 'e2e-not-checked.js', 'e2e-artifact-bound.js']) {
    fs.copyFileSync(path.join(ROOT, 'scripts', 'ops', f), path.join(dir, 'scripts', 'ops', f));
  }
  fs.mkdirSync(path.join(dir, 'website'));
  fs.mkdirSync(path.join(dir, 'bin'));
  // npx: the `--list --reporter=json` output is the canned config at $FAKE_CONFIG.
  fs.writeFileSync(path.join(dir, 'bin', 'npx'), '#!/bin/sh\ncat "$FAKE_CONFIG"\n', { mode: 0o755 });
  // npm: records the call instead of building.
  fs.writeFileSync(path.join(dir, 'bin', 'npm'), '#!/bin/sh\necho "npm $*" >> "$FAKE_NPM_LOG"\n', { mode: 0o755 });
  return dir;
}

function runStep(name, dir, env = {}) {
  assert.ok(STEP_RUN[name], `step "${name}" has a run: script`);
  const opts = { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, FAKE_NPM_LOG: path.join(dir, 'npm.log'), ...env } };
  try {
    return { code: 0, out: execFileSync('bash', ['-c', STEP_RUN[name]], opts) };
  } catch (err) {
    return { code: err.status, out: `${err.stdout || ''}${err.stderr || ''}` };
  }
}

const marks = (dir, names) => { for (const n of names) fs.writeFileSync(path.join(dir, '.gatetest-e2e', n), ''); };
const notChecked = (dir) => fs.readFileSync(path.join(dir, '.gatetest-e2e', 'not-checked.txt'), 'utf8');

describe(`${WORKFLOW}: the Summarise and Verdict scripts on synthetic states`, () => {
  it('control: Playwright exit 0 with a real report is green with the counts', () => {
    const dir = workspace();
    marks(dir, ['chromium-installed', 'chromium-launched', 'build-ok']);
    fs.writeFileSync(path.join(dir, '.gatetest-e2e', 'playwright-exit'), '0\n');
    fs.writeFileSync(path.join(dir, '.gatetest-e2e', 'results.json'), JSON.stringify(report()));
    assert.equal(runStep('Summarise', dir).code, 0);
    assert.equal(notChecked(dir), '');
    assert.match(fs.readFileSync(path.join(dir, '.gatetest-e2e', 'summary.txt'), 'utf8'), /passed=5/);
    const v = runStep('Verdict — what was NOT checked', dir);
    assert.equal(v.code, 0, v.out);
    assert.match(v.out, /passed=5[\s\S]*no input gaps/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a failure whose first line is the colour-emoji probe message becomes a `fonts:` NOT CHECKED line and the verdict names the runner gap', () => {
    const dir = workspace();
    marks(dir, ['chromium-installed', 'chromium-launched', 'build-ok']);
    fs.writeFileSync(path.join(dir, '.gatetest-e2e', 'playwright-exit'), '1\n');
    fs.writeFileSync(path.join(dir, '.gatetest-e2e', 'results.json'), JSON.stringify(report({ failures: ['glyphs:341'] })));
    const s = runStep('Summarise', dir);
    assert.equal(s.code, 0, s.out);
    assert.match(s.out, /NOT CHECKED \(1\): failures that say this runner could not measure/);
    const nc = notChecked(dir);
    assert.match(nc, /^fonts: no colour emoji font on this host: glyph pixel checks cannot see colour — cannot tell is not a pass \(1 test\(s\) in admin-tokens\.spec\.ts failed with this message, so what they measure is unknown on this runner; install a colour emoji font on the runner image \(fonts-noto-color-emoji\) and re-run\)$/m);
    assert.equal(nc.split('\n').filter(Boolean).length, 1, 'one line, nothing else not checked');
    const v = runStep('Verdict — what was NOT checked', dir);
    assert.equal(v.code, 1);
    assert.match(v.out, /Playwright exited 1[\s\S]*red on purpose[\s\S]*- fonts: no colour emoji font on this host/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('control: an ordinary failure writes no `fonts:` line (the failure stays the code\'s)', () => {
    const dir = workspace();
    marks(dir, ['chromium-installed', 'chromium-launched', 'build-ok']);
    fs.writeFileSync(path.join(dir, '.gatetest-e2e', 'playwright-exit'), '1\n');
    fs.writeFileSync(path.join(dir, '.gatetest-e2e', 'results.json'), JSON.stringify(report({ failures: ['admin:169'] })));
    assert.equal(runStep('Summarise', dir).code, 0);
    assert.equal(notChecked(dir), '');
    const v = runStep('Verdict — what was NOT checked', dir);
    assert.equal(v.code, 1);
    assert.doesNotMatch(v.out, /NOT CHECKED tonight|fonts:/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('Playwright exit 0 with a results.json that is not a report is NOT CHECKED, red (reviewer note N1)', () => {
    const dir = workspace();
    marks(dir, ['chromium-installed', 'chromium-launched', 'build-ok']);
    fs.writeFileSync(path.join(dir, '.gatetest-e2e', 'playwright-exit'), '0\n');
    fs.writeFileSync(path.join(dir, '.gatetest-e2e', 'results.json'), '{}');
    assert.equal(runStep('Summarise', dir).code, 0);
    assert.match(notChecked(dir), /^results: results\.json is not a Playwright JSON report, so the pass\/fail\/skip counts are unknown$/m);
    const v = runStep('Verdict — what was NOT checked', dir);
    assert.equal(v.code, 1);
    assert.match(v.out, /red on purpose[\s\S]*not a Playwright JSON report/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe(`${WORKFLOW}: the artifact never carries the admin password (PR 6969 review, N1)`, () => {
  it('trace.zip is left out of the artifact copy, screenshots and error context stay, results.json loses webServer.env', () => {
    const dir = workspace();
    marks(dir, ['chromium-installed', 'chromium-launched', 'build-ok']);
    fs.writeFileSync(path.join(dir, '.gatetest-e2e', 'playwright-exit'), '1\n');
    const r = report({ failures: ['admin:169'] });
    r.config = { webServer: { command: 'npm run start -- --port 3999', env: { GATETEST_ADMIN_PASSWORD: 'throwaway-probe-value-7f3a', NEXT_PUBLIC_BASE_URL: 'http://localhost:3999' } } };
    fs.writeFileSync(path.join(dir, '.gatetest-e2e', 'results.json'), JSON.stringify(r));
    const tr = path.join(dir, 'website', 'test-results', 'admin-health-not-ready-system-retry1');
    fs.mkdirSync(tr, { recursive: true });
    fs.writeFileSync(path.join(tr, 'trace.zip'), 'PK\u0003\u0004 {"password":"throwaway-probe-value-7f3a"}');
    fs.writeFileSync(path.join(tr, 'test-failed-1.png'), 'png');
    fs.writeFileSync(path.join(tr, 'error-context.md'), '# snapshot');
    const s = runStep('Summarise', dir);
    assert.equal(s.code, 0, s.out);
    assert.match(s.out, /1 trace\.zip left out of the artifact/);
    const art = path.join(dir, '.gatetest-e2e', 'artifact');
    assert.ok(!fs.existsSync(path.join(art, 'test-results', 'admin-health-not-ready-system-retry1', 'trace.zip')), 'no trace.zip in the artifact');
    assert.ok(fs.existsSync(path.join(art, 'test-results', 'admin-health-not-ready-system-retry1', 'test-failed-1.png')), 'screenshot kept');
    assert.ok(fs.existsSync(path.join(art, 'test-results', 'admin-health-not-ready-system-retry1', 'error-context.md')), 'error context kept');
    const copied = JSON.parse(fs.readFileSync(path.join(art, 'results.json'), 'utf8'));
    assert.equal(copied.config.webServer.env, undefined, 'webServer.env dropped');
    assert.equal(copied.config.webServer.command, 'npm run start -- --port 3999', 'the rest of the config stays');
    assert.equal(copied.stats.unexpected, 1);
    // Nothing under the artifact dir holds the value, whatever the file.
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
    for (const f of walk(art)) assert.doesNotMatch(fs.readFileSync(f, 'latin1'), /throwaway-probe-value-7f3a/, `${path.relative(art, f)} carries the password`);
    // The original on the runner still has it: this is an artifact rule, not a scrub of the run.
    assert.match(fs.readFileSync(path.join(tr, 'trace.zip'), 'latin1'), /throwaway-probe-value-7f3a/);
    assert.match(fs.readFileSync(path.join(art, 'summary.txt'), 'utf8'), /admin-health\.spec\.ts: 1/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe(`${WORKFLOW}: the restore step leaves a shared checkout as found (PR 6969 review, N4)`, () => {
  it('a rewritten AGENTS.md, build-info.json and changelog.json are checked out again; an untracked path does not fail the step', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-wf-git-'));
    const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    git('init', '-q');
    git('config', 'user.email', 't@example.invalid');
    git('config', 'user.name', 't');
    fs.mkdirSync(path.join(dir, 'website', 'app', 'data'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'website', 'AGENTS.md'), 'committed\n');
    fs.writeFileSync(path.join(dir, 'website', 'app', 'data', 'build-info.json'), '{"commit":"committed"}\n');
    // changelog.json deliberately NOT committed: the step must say so and go on.
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    fs.writeFileSync(path.join(dir, 'website', 'AGENTS.md'), 'rewritten by next build\n');
    fs.writeFileSync(path.join(dir, 'website', 'app', 'data', 'build-info.json'), '{"commit":"rewritten by prebuild"}\n');
    assert.match(git('status', '--short'), /AGENTS\.md[\s\S]*build-info\.json/);
    const r = runStep('Restore files the build rewrote (shared checkout)', dir);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /checked out website\/AGENTS\.md[\s\S]*checked out website\/app\/data\/build-info\.json[\s\S]*could not check out website\/app\/data\/changelog\.json/);
    assert.equal(fs.readFileSync(path.join(dir, 'website', 'AGENTS.md'), 'utf8'), 'committed\n');
    assert.equal(fs.readFileSync(path.join(dir, 'website', 'app', 'data', 'build-info.json'), 'utf8'), '{"commit":"committed"}\n');
    assert.equal(git('status', '--short'), '');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe(`${WORKFLOW}: the build step refuses a config whose CI server is next dev (reviewer note N3)`, () => {
  const config = (command) => JSON.stringify({ config: { webServer: { command, url: 'http://localhost:3999', env: { NEXT_PUBLIC_BASE_URL: 'http://localhost:3999', GIT_COMMIT: 'e2e0b1d5'.padEnd(40, '0'), APP_VERSION: '0.0.0-e2e', NODE_OPTIONS: '--require x' } } } });

  it('a `next dev` command writes the NOT CHECKED line, skips the build, and the Playwright step then skips too', () => {
    const dir = workspace();
    fs.writeFileSync(path.join(dir, 'config.json'), config('npm run dev -- --port 3999'));
    const b = runStep('Build the website with the e2e env', dir, { FAKE_CONFIG: path.join(dir, 'config.json') });
    assert.equal(b.code, 0, b.out);
    assert.match(notChecked(dir), /^server: the Playwright config serves next dev under CI \(npm run dev -- --port 3999\); this run cannot prove the production build, so the build and the tests were skipped$/m);
    assert.ok(fs.existsSync(path.join(dir, '.gatetest-e2e', 'dev-config')), 'dev-config marker written');
    assert.ok(!fs.existsSync(path.join(dir, '.gatetest-e2e', 'build-ok')), 'no build-ok marker');
    assert.ok(!fs.existsSync(path.join(dir, 'npm.log')), 'npm run build was never called');
    const p = runStep('Run Playwright', dir);
    assert.equal(p.code, 0);
    assert.match(p.out, /skipped: the config serves next dev/);
    assert.equal(runStep('Summarise', dir).code, 0);
    const v = runStep('Verdict — what was NOT checked', dir);
    assert.equal(v.code, 1);
    assert.match(v.out, /serves next dev under CI/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('control: a `next start` command writes no line and runs the build with the config env', () => {
    const dir = workspace();
    fs.writeFileSync(path.join(dir, 'config.json'), config('npm run start -- --port 3999'));
    const b = runStep('Build the website with the e2e env', dir, { FAKE_CONFIG: path.join(dir, 'config.json') });
    assert.equal(b.code, 0, b.out);
    assert.equal(notChecked(dir), '');
    assert.ok(!fs.existsSync(path.join(dir, '.gatetest-e2e', 'dev-config')), 'no dev-config marker');
    assert.ok(fs.existsSync(path.join(dir, '.gatetest-e2e', 'build-ok')), 'build-ok marker written');
    assert.match(fs.readFileSync(path.join(dir, 'npm.log'), 'utf8'), /^npm run build$/m);
    assert.match(b.out, /NEXT_PUBLIC_BASE_URL=http:\/\/localhost:3999 GIT_COMMIT=e2e0b1d5/);
    const env = fs.readFileSync(path.join(dir, '.gatetest-e2e', 'build-env.sh'), 'utf8');
    assert.doesNotMatch(env, /NODE_OPTIONS/, 'the preload is for the server, not the build');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// --- the summariser -----------------------------------------------------------

/**
 * The JSON reporter's error.message as written (Playwright 1.60, measured
 * 2026-10-24 on admin-tokens.spec.ts under a no-emoji fontconfig): a plain
 * `Error: ` prefix, the custom message as the first line, a blank line, then
 * the colour-coded expect lines.
 */
const ansiError = (firstLine) => `Error: ${firstLine}\n\n\u001b[2mexpect(\u001b[22m\u001b[31mreceived\u001b[39m\u001b[2m).\u001b[22mtoBe\u001b[2m(\u001b[22m\u001b[32mexpected\u001b[39m\u001b[2m) // Object.is equality\u001b[22m\n\nExpected: \u001b[32mtrue\u001b[39m\nReceived: \u001b[31mfalse\u001b[39m`;

/**
 * A minimal report in the real shape (`--reporter=json`, Playwright 1.60).
 * `failures`: 'landing:92' (two projects), 'admin:169' (an ordinary failure
 * with an error), 'glyphs:341' (the admin-tokens glyph pair failing with the
 * colour-emoji probe's message as its first line, retried twice as CI does).
 */
function report({ failures = [] } = {}) {
  const test = (project, status, results = []) => ({ projectName: project, status, expectedStatus: 'passed', results });
  const attempt = (message) => ({ status: 'failed', error: { message, stack: message }, errors: [{ message }] });
  const specs = [
    { title: 'og:url names the site', file: 'landing.spec.ts', line: 92, column: 3, ok: !failures.includes('landing:92'), tests: ['white-1440', 'black-1440'].map((p) => test(p, failures.includes('landing:92') ? 'unexpected' : 'expected')) },
    { title: 'tap targets', file: 'tap-targets.spec.ts', line: 10, column: 3, ok: true, tests: [test('white-390', 'expected')] },
  ];
  const adminFails = failures.includes('admin:169');
  const adminSpec = { title: 'not ready names the missing variable', file: 'admin-health.spec.ts', line: 169, column: 3, ok: !adminFails, tests: [test('system', adminFails ? 'unexpected' : 'expected', adminFails ? [attempt(ansiError('expect(locator).toBeVisible() failed'))] : [])] };
  const glyphFails = failures.includes('glyphs:341');
  const glyphSpec = { title: 'GLYPH CONTROL PAIR: colour emoji in ink text are caught by their pixels; the design-law marks are not', file: 'admin-tokens.spec.ts', line: 341, column: 3, ok: !glyphFails, tests: [test('system', glyphFails ? 'unexpected' : 'expected', glyphFails ? [1, 2, 3].map(() => attempt(ansiError(COLOUR_EMOJI_NOT_CHECKED))) : [])] };
  const unexpected = failures.reduce((n, f) => n + (f === 'landing:92' ? 2 : 1), 0);
  return {
    config: {},
    suites: [
      { title: 'landing.spec.ts', file: 'landing.spec.ts', specs: [], suites: [{ title: 'landing', file: 'landing.spec.ts', specs: [specs[0]], suites: [] }] },
      { title: 'tap-targets.spec.ts', file: 'tap-targets.spec.ts', specs: [specs[1]], suites: [] },
      { title: 'admin-health.spec.ts', file: 'admin-health.spec.ts', specs: [adminSpec], suites: [] },
      { title: 'admin-tokens.spec.ts', file: 'admin-tokens.spec.ts', specs: [glyphSpec], suites: [] },
    ],
    errors: [],
    stats: { startTime: '2026-10-24T04:00:00.000Z', duration: 765_900, expected: 5 - unexpected, skipped: 1, unexpected, flaky: 0 },
  };
}

/** One failed attempt carrying this message, in the reporter's shape. */
const attemptWith = (message) => ({ status: 'failed', error: { message: `\u001b[31mError: \u001b[39m${message}` }, errors: [{ message }] });

describe('scripts/ops/e2e-summary.js', () => {
  it('control: a clean report has the counts and no failing file', () => {
    const s = summarize(report());
    assert.deepEqual(s.counts, { expected: 5, unexpected: 0, flaky: 0, skipped: 1, total: 6 });
    assert.deepEqual(s.failingFiles, []);
    assert.deepEqual(s.notChecked, []);
    assert.match(render(s), /^e2e: passed=5 failed=0 flaky=0 skipped=1 total=6 duration=766s\nfailing files: none$/);
  });

  it('names each failing file with its count and projects, worst first, and every failing test', () => {
    const s = summarize(report({ failures: ['landing:92', 'admin:169'] }));
    assert.deepEqual(s.counts, { expected: 2, unexpected: 3, flaky: 0, skipped: 1, total: 6 });
    assert.deepEqual(s.failingFiles, [
      { file: 'landing.spec.ts', unexpected: 2, projects: ['black-1440', 'white-1440'] },
      { file: 'admin-health.spec.ts', unexpected: 1, projects: ['system'] },
    ]);
    const text = render(s);
    assert.match(text, /failing files \(2\):\n  - landing\.spec\.ts: 2 \[black-1440, white-1440\]\n  - admin-health\.spec\.ts: 1 \[system\]/);
    assert.match(text, /landing\.spec\.ts:92 \[white-1440\] og:url names the site/);
    assert.match(text, /admin-health\.spec\.ts:169 \[system\] not ready names the missing variable/);
    assert.doesNotMatch(text, /NOT CHECKED/, 'ordinary failures are the code\'s');
    assert.deepEqual(s.notChecked, []);
    assert.deepEqual(notCheckedLines(s), []);
    assert.equal(s.failingTests.find((t) => t.file === 'admin-health.spec.ts').error, 'expect(locator).toBeVisible() failed');
    assert.equal(s.failingTests.find((t) => t.file === 'landing.spec.ts').error, '', 'no recorded error is an empty line, never a guessed one');
  });

  it('errorFirstLine: last attempt with an error, colour codes and the Error: prefix stripped, blank lines skipped', () => {
    assert.equal(errorFirstLine({ results: [] }), '');
    assert.equal(errorFirstLine({ results: [{ status: 'failed' }] }), '');
    assert.equal(errorFirstLine({ results: [{ error: { message: ansiError('first attempt') } }, { error: { message: ansiError('last attempt') } }] }), 'last attempt');
    assert.equal(errorFirstLine({ results: [{ error: { message: '\n\n  TimeoutError: locator.click: Timeout 15000ms exceeded.\nCall log:' } }] }), 'locator.click: Timeout 15000ms exceeded.');
    assert.equal(errorFirstLine({ results: [{ errors: [{ message: 'from errors[] only' }] }] }), 'from errors[] only');
  });

  it('host gap (control pair): the probe message as the FIRST line is NOT CHECKED with the fix; the same text later in a line is a code failure', () => {
    const s = summarize(report({ failures: ['glyphs:341', 'admin:169'] }));
    assert.equal(s.notChecked.length, 1);
    const gap = s.notChecked[0];
    assert.equal(gap.key, 'fonts');
    assert.equal(gap.message, COLOUR_EMOJI_NOT_CHECKED);
    assert.equal(gap.fix, HOST_GAPS[0].fix);
    assert.deepEqual(gap.tests.map((t) => `${t.file}:${t.line} [${t.project}]`), ['admin-tokens.spec.ts:341 [system]']);
    const text = render(s);
    assert.match(text, /failing files \(2\):/);
    assert.match(text, /\nNOT CHECKED \(1\): failures that say this runner could not measure, not that the code is wrong\n  - fonts: no colour emoji font on this host: glyph pixel checks cannot see colour — cannot tell is not a pass \(1 test\(s\) in admin-tokens\.spec\.ts failed with this message, so what they measure is unknown on this runner; install a colour emoji font on the runner image \(fonts-noto-color-emoji\) and re-run\)$/);
    assert.equal(notCheckedLines(s).length, 1);
    // The generic walk assertion quotes the message inside its array diff — that is still a failure of the walk, not a host gap.
    const quoted = report({ failures: ['glyphs:341'] });
    quoted.suites[3].specs[0].tests[0].results = [attemptWith(`colours or glyphs the walk could not read (cannot tell is not a pass)\n\nExpected: []\nReceived: ["${COLOUR_EMOJI_NOT_CHECKED}"]`)];
    const q = summarize(quoted);
    assert.deepEqual(q.notChecked, []);
    assert.equal(q.failingTests[0].error, 'colours or glyphs the walk could not read (cannot tell is not a pass)');
    assert.doesNotMatch(render(q), /NOT CHECKED/);
  });

  it('CLI: --not-checked-file appends one line per host gap and nothing when there is none', () => {
    const io = { stdout: () => {}, stderr: () => {} };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-summary-nc-'));
    const file = path.join(tmp, 'results.json');
    const nc = path.join(tmp, 'not-checked.txt');
    fs.writeFileSync(nc, 'chromium: earlier line\n');
    fs.writeFileSync(file, JSON.stringify(report({ failures: ['admin:169'] })));
    assert.equal(main([file, '--not-checked-file', nc], io), 0);
    assert.equal(fs.readFileSync(nc, 'utf8'), 'chromium: earlier line\n', 'an ordinary failure appends nothing');
    fs.writeFileSync(file, JSON.stringify(report({ failures: ['glyphs:341'] })));
    assert.equal(main(['--not-checked-file', nc, file], io), 0, 'the option may come first');
    assert.match(fs.readFileSync(nc, 'utf8'), /^chromium: earlier line\nfonts: no colour emoji font on this host[^\n]*\n$/);
    const err = [];
    assert.equal(main([file, '--not-checked-file'], { stdout: () => {}, stderr: (s) => err.push(s) }), 2);
    assert.match(err.pop(), /usage/);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('caps the per-test lines but never the failing-file list (control pair at the boundary)', () => {
    const many = (n) => {
      const r = report();
      r.suites = Array.from({ length: n }, (_, i) => ({
        title: `f${i}.spec.ts`, file: `f${i}.spec.ts`, suites: [],
        specs: [{ title: `t${i}`, file: `f${i}.spec.ts`, line: 1, column: 1, ok: false, tests: [{ projectName: 'system', status: 'unexpected', results: [] }] }],
      }));
      r.stats = { duration: 0, expected: 0, skipped: 0, unexpected: n, flaky: 0 };
      return render(summarize(r));
    };
    const at = many(MAX_TEST_LINES);
    assert.doesNotMatch(at, /and \d+ more/);
    assert.equal((at.match(/^  - f\d+\.spec\.ts/gm) || []).length, MAX_TEST_LINES);
    const over = many(MAX_TEST_LINES + 1);
    assert.match(over, /and 1 more failing test/);
    assert.equal((over.match(/^  - f\d+\.spec\.ts/gm) || []).length, MAX_TEST_LINES + 1, 'every failing file still listed');
  });

  it('a spec file is taken from the nearest suite when the spec carries none', () => {
    const r = report({ failures: ['admin:169'] });
    delete r.suites[2].specs[0].file;
    assert.equal(summarize(r).failingFiles[0].file, 'admin-health.spec.ts');
  });

  it('refuses a non-report instead of counting zero (Doctrine #1)', () => {
    assert.throws(() => summarize({ suites: [] }), /not a Playwright JSON report/);
    assert.throws(() => summarize(null), /not a Playwright JSON report/);
  });

  it('CLI: exit 2 with a reason for a missing or non-JSON file, 0 with the summary for a real one', () => {
    const out = [];
    const err = [];
    const io = { stdout: (s) => out.push(s), stderr: (s) => err.push(s) };
    assert.equal(main([], io), 2);
    assert.match(err.pop(), /usage/);
    assert.equal(main([path.join(__dirname, 'no-such-results.json')], io), 2);
    assert.match(err.pop(), /cannot read/);
    const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'e2e-summary-'));
    const file = path.join(tmp, 'results.json');
    fs.writeFileSync(file, JSON.stringify(report({ failures: ['landing:92'] })));
    assert.equal(main([file], io), 0);
    assert.match(out.pop(), /failed=2[\s\S]*landing\.spec\.ts: 2/);
    fs.writeFileSync(file, '{"stats":{}}');
    assert.equal(main([file], io), 2);
    assert.match(err.pop(), /not a Playwright JSON report/);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
