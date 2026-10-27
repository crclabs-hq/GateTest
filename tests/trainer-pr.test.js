'use strict';
/**
 * scripts/ops/trainer-pr.js and the two Gluecron ports that use it
 * (.gluecron/workflows/trainer-nightly.yml, blocking-on-craig.yml).
 *
 * Control pairs (Doctrine #3):
 *   - the rolling PR is opened once and updated after, never duplicated, and is
 *     NEVER merged (the original's `gh pr merge --auto` is deliberately gone)
 *   - a missing token / refused call is NOT CHECKED (exit 3), a host error is
 *     FAILED (exit 1), only a confirmed PR plus a dispatched gate is exit 0
 *   - the workflow's own shell: with DATABASE_URL unset the calibrator step
 *     records "NOT CHECKED" and the final step goes red; with it set both stay
 *     quiet. The shell is extracted from the YAML and actually run.
 *   - the workflows ask for the least token power, hand secrets to steps only
 *     through `env:`, and carry no `gh`, no `uses:`, and no push to main.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const tp = require(path.join(ROOT, 'scripts', 'ops', 'trainer-pr.js'));
const { createClient } = require(path.join(ROOT, 'scripts', 'ops', 'forge-rest.js'));

const ENV = { GITHUB_API_URL: 'https://gluecron.test/api/v3', GLUECRON_API_URL: 'https://gluecron.test/api/v2', GITHUB_TOKEN: 'gcwt_x', GITHUB_REPOSITORY: 'ccantynz/gatetest' };

function sink() {
  const out = { stdout: '', stderr: '' };
  return { out, io: { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: (s) => { out.stderr += s; } } } };
}

/** A pull-request-and-dispatch forge behind a fetch-shaped function. */
function pullForge(opts = {}) {
  const state = { pulls: [], dispatches: [], next: 1 };
  const calls = [];
  const reply = (status, data) => ({ status, statusText: String(status), text: async () => (data === undefined ? '' : JSON.stringify(data)) });
  async function fetchImpl(url, init) {
    const u = new URL(url);
    const p = u.pathname.replace(/^.*\/repos\/[^/]+\/[^/]+/, '');
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path: p, body });
    if (opts.status && opts.statusOn !== 'dispatch') return reply(opts.status, { message: 'forced' });
    if (init.method === 'GET' && p === '/pulls') return reply(200, state.pulls.filter((x) => x.state === 'open'));
    if (init.method === 'POST' && p === '/pulls') {
      const pr = { number: state.next++, state: 'open', title: body.title, body: body.body, head: { ref: body.head }, html_url: 'https://gluecron.test/pr' };
      state.pulls.push(pr);
      return reply(201, pr);
    }
    const m = /^\/pulls\/(\d+)$/.exec(p);
    if (init.method === 'PATCH' && m) return reply(200, Object.assign(state.pulls.find((x) => x.number === Number(m[1])), body));
    if (init.method === 'POST' && /\/dispatches$/.test(p)) {
      if (opts.statusOn === 'dispatch') return reply(opts.status, { message: 'forced' });
      state.dispatches.push(body.ref);
      return reply(204);
    }
    return reply(404, { message: `no route ${init.method} ${p}` });
  }
  return { fetchImpl, calls, state };
}

describe('trainer-pr — the rolling PR text', () => {
  it('names the date, says it does not merge itself, and has no NOT CHECKED section when nothing is unchecked', () => {
    const { title, body } = tp.renderTrainerPr({ date: '2026-10-18' });
    assert.equal(title, 'Flywheel trainer report — 2026-10-18');
    assert.match(body, /through 2026-10-18/);
    assert.match(body, /does not merge itself/);
    assert.match(body, /ROLLING PR/);
    assert.doesNotMatch(body, /NOT CHECKED/);
  });

  it('lists every NOT CHECKED reason in the body', () => {
    const { body } = tp.renderTrainerPr({ date: '2026-10-18', notChecked: ['calibrator: DATABASE_URL unset', 'history shallow'] });
    assert.match(body, /### NOT CHECKED tonight/);
    assert.match(body, /- calibrator: DATABASE_URL unset/);
    assert.match(body, /- history shallow/);
  });

  it('never opens with an unqualified "All 8 trainers ran." when a report is NOT CHECKED', () => {
    const quiet = tp.renderTrainerPr({ date: '2026-10-18' }).body;
    assert.match(quiet, /All 8 trainers ran\. Review/);
    const { body } = tp.renderTrainerPr({ date: '2026-10-18', notChecked: ['a', 'b'] });
    assert.doesNotMatch(body, /All 8 trainers ran\. Review/);
    assert.match(body, /2 report\(s\) are NOT CHECKED tonight/);
  });

  it('is vendor-neutral (no model or vendor names in customer-readable text)', () => {
    const { body } = tp.renderTrainerPr({ date: '2026-10-18', notChecked: ['x'] });
    assert.doesNotMatch(body, /claude|anthropic|opus|sonnet|fable/i);
  });
});

describe('trainer-pr — arguments and the not-checked file', () => {
  let dir;
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-trainer-pr-')); });
  after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('readNotChecked: a missing file is none, blank lines are dropped, other read errors are not swallowed', () => {
    assert.deepEqual(tp.readNotChecked(path.join(dir, 'absent.txt')), []);
    assert.deepEqual(tp.readNotChecked(null), []);
    const f = path.join(dir, 'nc.txt');
    fs.writeFileSync(f, 'one\r\n\n  two  \n');
    assert.deepEqual(tp.readNotChecked(f), ['one', 'two']);
    assert.throws(() => tp.readNotChecked(dir), /EISDIR/);
  });

  it('parseArgs: defaults, and a typo or bad date is an error rather than ignored', () => {
    assert.deepEqual(tp.parseArgs([]), { branch: 'flywheel/trainer-report', base: 'main', date: null, notChecked: null, dispatch: null });
    assert.throws(() => tp.parseArgs(['--brnch', 'x']), /unknown or incomplete/);
    assert.throws(() => tp.parseArgs(['--date']), /unknown or incomplete/);
    assert.throws(() => tp.parseArgs(['--date', 'today']), /YYYY-MM-DD/);
  });
});

describe('trainer-pr — exit codes and idempotency', () => {
  const argv = ['--branch', 'flywheel/trainer-report', '--base', 'main', '--date', '2026-10-18', '--dispatch', 'ci.yml'];
  async function run(forge, args = argv, env = ENV) {
    const s = sink();
    const client = createClient({ env, fetchImpl: forge.fetchImpl });
    const code = await tp.main(args, s.io, { client });
    return { code, ...s.out };
  }

  it('POSITIVE: opens the PR, dispatches ci.yml on the branch, exits 0, and never merges', async () => {
    const f = pullForge();
    const r = await run(f);
    assert.equal(r.code, 0, r.stdout);
    assert.match(r.stdout, /created PR #1/);
    assert.match(r.stdout, /not auto-merging/);
    assert.match(r.stdout, /dispatched ci\.yml on flywheel\/trainer-report/);
    assert.deepEqual(f.state.dispatches, ['flywheel/trainer-report']);
    assert.equal(f.calls.some((c) => /merge/i.test(c.path) || c.method === 'PUT'), false);
  });

  it('CONTROL: the second night updates the same PR; still one PR', async () => {
    const f = pullForge();
    await run(f);
    const r = await run(f);
    assert.match(r.stdout, /updated PR #1/);
    assert.equal(f.state.pulls.length, 1);
  });

  it('NOT CHECKED: no token exits 3 and requests no gate run', async () => {
    const f = pullForge();
    const r = await run(f, argv, { ...ENV, GITHUB_TOKEN: '' });
    assert.equal(r.code, 3);
    assert.match(r.stdout, /NOT CHECKED — no token/);
    assert.match(r.stdout, /no gate run was requested/);
    assert.equal(f.calls.length, 0);
  });

  it('NOT CHECKED: a refused token (403) on the PR exits 3, with no dispatch attempted', async () => {
    const f = pullForge({ status: 403 });
    const r = await run(f);
    assert.equal(r.code, 3);
    assert.equal(f.calls.some((c) => /dispatches/.test(c.path)), false);
  });

  it('a PR without --dispatch is NOT CHECKED (exit 3): the head has no gate run', async () => {
    const f = pullForge();
    const r = await run(f, argv.slice(0, -2));
    assert.equal(r.code, 3);
    assert.match(r.stdout, /NOT CHECKED — no merge-gate run was requested/);
  });

  it('a dispatch the host refuses leaves the PR but is reported, red, and says what is missing', async () => {
    const f = pullForge({ status: 404, statusOn: 'dispatch' });
    const r = await run(f);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /created PR #1/);
    assert.match(r.stdout, /PR #1 has NO gate run on its head/);
  });

  it('CONTROL: a host error on the PR is FAILED (exit 1), not NOT CHECKED', async () => {
    const r = await run(pullForge({ status: 500 }));
    assert.equal(r.code, 1);
    assert.match(r.stdout, /FAILED/);
    assert.doesNotMatch(r.stdout, /NOT CHECKED/);
  });

  it('bad arguments exit 2', async () => {
    const r = await run(pullForge(), ['--nope']);
    assert.equal(r.code, 2);
  });
});

// ---------------------------------------------------------------------------
// The workflows themselves
// ---------------------------------------------------------------------------

const TRAINER_YML = path.join(ROOT, '.gluecron', 'workflows', 'trainer-nightly.yml');
const BLOCKING_YML = path.join(ROOT, '.gluecron', 'workflows', 'blocking-on-craig.yml');
const trainerText = fs.readFileSync(TRAINER_YML, 'utf8');
const blockingText = fs.readFileSync(BLOCKING_YML, 'utf8');
const code = (text) => text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

/** The `run: |` script of the step named `name`, found by indentation. */
function stepScript(text, name) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.includes(`- name: ${name}`));
  assert.ok(start >= 0, `no step "${name}"`);
  const run = lines.findIndex((l, i) => i > start && /^\s+run: \|\s*$/.test(l));
  assert.ok(run > start, `step "${name}" has no run block`);
  const indent = lines[run + 1].match(/^\s*/)[0].length;
  const out = [];
  for (let i = run + 1; i < lines.length; i++) {
    if (lines[i].trim() !== '' && lines[i].match(/^\s*/)[0].length < indent) break;
    out.push(lines[i].slice(indent));
  }
  return out.join('\n');
}

describe('Gluecron ports — workflow shape', () => {
  it('both run on the Gluecron runner with a declared timeout, and have the schedule they had on GitHub', () => {
    for (const text of [trainerText, blockingText]) {
      assert.match(text, /runs-on: self/);
      assert.match(text, /timeout-minutes: \d+/);
      assert.match(text, /workflow_dispatch/);
    }
    assert.match(trainerText, /cron: '0 3 \* \* \*'/);
    assert.match(blockingText, /cron: '0 7 \* \* \*'/);
  });

  it('least privilege: the trainer asks for contents, pull-requests and actions; blocking-on-craig for issues, and contents read-only (its docs audit deepens the checkout)', () => {
    const block = (text) => (text.match(/^permissions:\n((?:  .+\n)+)/m) || [])[1].trim().split('\n').map((l) => l.trim()).sort();
    assert.deepEqual(block(trainerText), ['actions: write', 'contents: write', 'pull-requests: write']);
    assert.deepEqual(block(blockingText), ['contents: read', 'issues: write']);
  });

  it('no `gh`, no `uses:` step, in executable lines', () => {
    for (const text of [trainerText, blockingText]) {
      assert.doesNotMatch(code(text), /\bgh\s+(pr|issue|label|workflow|api|auth)\b/);
      assert.doesNotMatch(code(text), /^\s*-?\s*uses:/m);
    }
  });

  it('NO AUTO-MERGE and no merge of any kind in the trainer', () => {
    assert.doesNotMatch(code(trainerText), /merge\s+--auto|pr merge|pr ready|auto-merge|\/merge\b/);
  });

  it('blocking-on-craig never writes to main: no commit, no push, no contents write permission', () => {
    const c = code(blockingText);
    assert.doesNotMatch(c, /git (commit|push|add)|BLOCKING-ON-CRAIG\.md/);
    assert.doesNotMatch(c, /contents:\s*write/);
  });

  it('secrets reach steps only as `NAME: ${{ secrets.NAME }}` env entries', () => {
    for (const text of [trainerText, blockingText]) {
      for (const line of code(text).split('\n').filter((l) => /secrets\./.test(l))) {
        assert.match(line, /^\s+(GITHUB_TOKEN|DATABASE_URL): \$\{\{ secrets\.(GITHUB_TOKEN|DATABASE_URL) \}\}$/, line);
      }
    }
  });

  it('the push credential goes to git through the environment, never a command line', () => {
    const c = code(trainerText);
    assert.match(c, /GIT_CONFIG_VALUE_0="Authorization: Bearer \$\{GITHUB_TOKEN\}"/);
    assert.doesNotMatch(c, /-c\s+"?http\.extraHeader/);
    assert.doesNotMatch(c, /x-access-token|https:\/\/[^\s"']*:[^\s"']*@/);
  });

  it('the trainer force-pushes only its own rolling branch, with a lease, and never main', () => {
    const push = code(trainerText).split('\n').filter((l) => /git push/.test(l));
    assert.ok(push.length >= 1);
    for (const l of push) assert.match(l, /"\$BRANCH"/);
    assert.ok(push.some((l) => /--force-with-lease/.test(l)));
    assert.doesNotMatch(code(trainerText), /git push[^\n]*\bmain\b/);
    assert.doesNotMatch(code(trainerText), /--force(?!-with-lease)/);
  });

  it('every trainer the GitHub original ran is still run here', () => {
    const original = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'trainer-nightly.yml'), 'utf8');
    const trainers = [...new Set(original.match(/trainers\/[a-z-]+\.js/g))];
    assert.ok(trainers.length >= 8, trainers.join(','));
    for (const t of trainers) assert.ok(trainerText.includes(t), `${t} missing from the Gluecron port`);
  });
});

describe('trainer-nightly.yml — the shell that makes a gap visible (extracted and run)', () => {
  let dir;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-trainer-sh-'));
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.mkdirSync(path.join(dir, 'work', '.gatetest-train'), { recursive: true });
    // A stand-in `node` that reports whether DATABASE_URL reached the trainer.
    fs.writeFileSync(path.join(dir, 'bin', 'node'), '#!/bin/sh\necho "db=${DATABASE_URL:-<unset>}"\n', { mode: 0o755 });
  });
  after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  function bash(script, env) {
    fs.writeFileSync(path.join(dir, 'work', '.gatetest-train', 'not-checked.txt'), '');
    return spawnSync('bash', ['-e', '-c', script], {
      cwd: path.join(dir, 'work'),
      encoding: 'utf8',
      env: { PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, HOME: dir, ...env },
    });
  }
  const notChecked = () => fs.readFileSync(path.join(dir, 'work', '.gatetest-train', 'not-checked.txt'), 'utf8');
  const calibrator = stepScript(trainerText, 'Run confidence-calibrator trainer');
  const verdict = stepScript(trainerText, 'Verdict — what was NOT checked');

  it('POSITIVE: DATABASE_URL empty -> NOT CHECKED printed, recorded, and the trainer runs without the variable', () => {
    const r = bash(calibrator, { DATABASE_URL: '' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /NOT CHECKED: DATABASE_URL is not set/);
    assert.match(notChecked(), /confidence-calibrator: DATABASE_URL is not set/);
    assert.match(fs.readFileSync(path.join(dir, 'work', '.gatetest-train', 'confidence-calibrator.md'), 'utf8'), /db=<unset>/);
  });

  it('POSITIVE: the unfilled secret placeholder is treated as unset', () => {
    const r = bash(calibrator, { DATABASE_URL: '${{ secrets.DATABASE_URL }}' });
    assert.match(r.stdout, /NOT CHECKED/);
    assert.match(notChecked(), /DATABASE_URL is not set/);
    assert.match(fs.readFileSync(path.join(dir, 'work', '.gatetest-train', 'confidence-calibrator.md'), 'utf8'), /db=<unset>/);
  });

  it('CONTROL: DATABASE_URL set -> nothing recorded, and it reaches the trainer', () => {
    const r = bash(calibrator, { DATABASE_URL: 'postgres://user@host/db' });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /NOT CHECKED/);
    assert.equal(notChecked(), '');
    assert.match(fs.readFileSync(path.join(dir, 'work', '.gatetest-train', 'confidence-calibrator.md'), 'utf8'), /db=postgres:\/\/user@host\/db/);
  });

  it('the final step is RED when anything was recorded, GREEN when nothing was, RED when setup never ran', () => {
    fs.writeFileSync(path.join(dir, 'work', '.gatetest-train', 'not-checked.txt'), 'calibrator: DATABASE_URL is not set\n');
    const red = spawnSync('bash', ['-e', '-c', verdict], { cwd: path.join(dir, 'work'), encoding: 'utf8' });
    assert.equal(red.status, 1);
    assert.match(red.stdout, /NOT CHECKED tonight[\s\S]*- calibrator: DATABASE_URL is not set/);

    fs.writeFileSync(path.join(dir, 'work', '.gatetest-train', 'not-checked.txt'), '');
    const green = spawnSync('bash', ['-e', '-c', verdict], { cwd: path.join(dir, 'work'), encoding: 'utf8' });
    assert.equal(green.status, 0);
    assert.doesNotMatch(green.stdout, /NOT CHECKED/);

    fs.rmSync(path.join(dir, 'work', '.gatetest-train', 'not-checked.txt'));
    const never = spawnSync('bash', ['-e', '-c', verdict], { cwd: path.join(dir, 'work'), encoding: 'utf8' });
    assert.equal(never.status, 1);
    assert.match(never.stdout, /setup step never ran/);
  });
});
