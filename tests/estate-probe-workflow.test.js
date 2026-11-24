'use strict';

// =============================================================================
// .gluecron/workflows/estate-probe.yml - three probes in one scheduled run
// =============================================================================
// GT-0.1 (2026-10-26) merged readiness-probe.yml, empire-smoke.yml and
// medic-heartbeat.yml - 144 scheduled runs a day on the shared Gluecron lane -
// into ONE run (every 30 minutes, 48 a day, until 2026-11-24; every 3 hours, 8 a day, since). The merge is only safe if no probe
// lost a side effect and no probe's failure can hide the next one, so this file
// pins both, each rule as a predicate so the control can run it on a mutated
// copy of the real file (Doctrine #3: a probe that reports silence needs its
// positive control first).
//
// It also holds the diet itself: the scheduled runs per day, computed from the
// cron expressions, must stay under a ceiling. cron-ticks.yml was deleted
// 2026-10-26 (decision D-F), so the ceiling covers every scheduled workflow.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const WF_DIR = path.join(ROOT, '.gluecron', 'workflows');
const read = (name) => fs.readFileSync(path.join(WF_DIR, name), 'utf8').replace(/\r\n/g, '\n');

/** The file with comment lines dropped: the header prose names what the rules forbid. */
const codeOf = (text) => text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

/** The steps of the one job, each as its own text block. */
function stepsOf(code) {
  const body = code.slice(code.indexOf('    steps:\n') + '    steps:\n'.length);
  return body.split(/\n(?=      - )/).filter((s) => s.trim());
}

const nameOf = (step) => (/- name: (.+)/.exec(step) || [])[1];

const EXPECTED_STEPS = [
  'Readiness - probe production',
  'Readiness - production runs main (deploy drift)',
  'Readiness - probe production (JSON report)',
  'Readiness - report deploy/fresh CRITICAL to the stalled-deploy issue',
  'Empire - probe the estate',
  'Empire - JSON report',
  'Medic - read the heartbeat from outside the box',
];

/** Rules as predicates over the workflow text; each returns the problems it finds. */
function violations(text) {
  const code = codeOf(text);
  const steps = stepsOf(code);
  const found = [];
  const names = steps.map(nameOf);
  if (JSON.stringify(names) !== JSON.stringify(EXPECTED_STEPS)) found.push(`steps are ${JSON.stringify(names)}`);
  steps.slice(1).forEach((s) => {
    if (!/\n {8}if: always\(\)\n/.test(s)) found.push(`"${nameOf(s)}" lacks if: always(), so an earlier red would hide it`);
  });
  if (/continue-on-error/.test(code)) found.push('continue-on-error would turn a red probe into a pass');

  const by = (prefix) => steps.filter((s) => (nameOf(s) || '').startsWith(prefix)).join('\n');
  // Readiness: the probe, the drift check, the JSON report and the issue reporter.
  if (!/readiness-probe\.js --base "\$BASE_URL"\n/.test((steps[0] || ''))) found.push('readiness probe not run');
  if (!/verify-deploy\.js --base "\$BASE_URL" --expect "\$expected" --grace-minutes 30/.test(by('Readiness'))) found.push('deploy drift check missing');
  if (!/readiness-probe\.js --base "\$BASE_URL" --json > readiness\.json/.test(by('Readiness'))) found.push('readiness JSON report missing');
  if (!/deploy-stalled-issue\.js[\s\S]*--readiness readiness\.json/.test(by('Readiness'))) found.push('deploy-stalled issue reporter missing');
  // Empire: the retry-once probe and its JSON report.
  if (!/empire-smoke\.js > smoke\.md[\s\S]*sleep 30[\s\S]*empire-smoke\.js > smoke\.md/.test(by('Empire'))) found.push('empire retry-once missing');
  if (!/empire-smoke\.js --json > smoke\.json/.test(by('Empire'))) found.push('empire JSON report missing');
  // Medic: the heartbeat URL, two attempts, and red on anything but 200.
  const medic = by('Medic');
  if (!/https:\/\/gatetest\.io\/api\/medic\/heartbeat/.test(medic)) found.push('medic heartbeat URL missing');
  if (!/for attempt in 1 2/.test(medic)) found.push('medic retry missing');
  if (!/\[ "\$CODE" = "200" \]/.test(medic) || !/MEDIC HEARTBEAT: NOT ALIVE[\s\S]*exit 1/.test(medic)) found.push('medic is not red on a non-200');
  // The token reaches the issue step and no other step.
  steps.forEach((s) => {
    const issue = /deploy-stalled-issue\.js/.test(s);
    if (issue && !/GITHUB_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/.test(s)) found.push('issue step has no token');
    if (!issue && /secrets\./.test(s)) found.push(`"${nameOf(s)}" receives a secret it does not need`);
  });
  return found;
}

describe('.gluecron/workflows/estate-probe.yml keeps every probe and every side effect', () => {
  const real = read('estate-probe.yml');

  it('has no violation', () => {
    assert.deepEqual(violations(real), []);
  });

  it('the three workflows it replaced are gone, so nothing schedules a probe twice', () => {
    for (const old of ['readiness-probe.yml', 'empire-smoke.yml', 'medic-heartbeat.yml']) {
      assert.equal(fs.existsSync(path.join(WF_DIR, old)), false, `${old} must stay deleted`);
    }
  });

  it('control: each predicate fires on the real wrong line', () => {
    // a step that loses its always() guard
    assert.ok(violations(real.replace(/(Empire - JSON report\n)( {8}if: always\(\)\n)/, '$1')).some((v) => /Empire - JSON report" lacks if: always/.test(v)));
    // a swallowed failure
    assert.ok(violations(real.replace('    runs-on: self\n', '    runs-on: self\n    continue-on-error: true\n')).some((v) => /continue-on-error/.test(v)));
    // the issue reporter dropped
    assert.ok(violations(real.replace(/--readiness readiness\.json/, '--state resolved')).some((v) => /issue reporter missing/.test(v)));
    // empire's retry dropped
    assert.ok(violations(real.replace('sleep 30', 'true')).some((v) => /empire retry-once missing/.test(v)));
    // medic no longer red on a non-200
    assert.ok(violations(real.replace('NOT ALIVE', 'ALIVE')).some((v) => /medic is not red/.test(v)));
    // the token leaking into a step that does not need it
    assert.ok(violations(real.replace('node integrations/smoke/empire-smoke.js --json > smoke.json || rc=$?', 'echo "${{ secrets.X }}"; node integrations/smoke/empire-smoke.js --json > smoke.json || rc=$?'))
      .some((v) => /receives a secret/.test(v)));
    // a probe removed from the run
    assert.ok(violations(real.replace('Medic - read the heartbeat', 'Medic - renamed')).some((v) => /steps are/.test(v)));
  });
});

// --- the diet: scheduled runs per day, from the cron expressions --------------

/** Count the values a cron field names inside [lo, hi]. Supports *, n, a-b, a,b and * /step. */
function fieldCount(field, lo, hi) {
  const values = new Set();
  for (const part of field.split(',')) {
    const [range, stepText] = part.split('/');
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`bad cron step in "${field}"`);
    let from = lo;
    let to = hi;
    if (range !== '*') {
      const [a, b] = range.split('-');
      from = Number(a);
      to = b === undefined ? (stepText === undefined ? from : hi) : Number(b);
    }
    if (![from, to].every(Number.isInteger) || from < lo || to > hi) throw new Error(`bad cron field "${field}"`);
    for (let v = from; v <= to; v += step) values.add(v);
  }
  return values.size;
}

/** Runs per day for a five-field cron expression (day-of-week lists count as a share of 7). */
function runsPerDay(expr) {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) throw new Error(`not a five-field cron: "${expr}"`);
  if (f[2] !== '*' || f[3] !== '*') throw new Error(`day-of-month / month schedules are not modelled: "${expr}"`);
  const perDay = fieldCount(f[0], 0, 59) * fieldCount(f[1], 0, 23);
  return f[4] === '*' ? perDay : (perDay * fieldCount(f[4], 0, 7)) / 7;
}

/** Every `cron:` line in each .gluecron workflow's code, by file. */
function schedulesByFile() {
  const out = {};
  for (const f of fs.readdirSync(WF_DIR).filter((n) => /\.ya?ml$/.test(n)).sort()) {
    const crons = [...codeOf(read(f)).matchAll(/^\s*-?\s*cron:\s*(['"])(.+?)\1/gm)].map((m) => m[2]);
    if (crons.length) out[f] = crons;
  }
  return out;
}

describe('the scheduled-run diet (GT-0.1)', () => {
  it('control: the counter agrees with hand-counted expressions', () => {
    assert.equal(runsPerDay('*/5 * * * *'), 288);
    assert.equal(runsPerDay('*/30 * * * *'), 48);
    assert.equal(runsPerDay('13,43 * * * *'), 48);
    assert.equal(runsPerDay('11,41 * * * *'), 48);
    assert.equal(runsPerDay('11 */3 * * *'), 8);
    assert.equal(runsPerDay('0 * * * *'), 24);
    assert.equal(runsPerDay('20 2 * * *'), 1);
    assert.equal(runsPerDay('0 8 * * 1'), 1 / 7);
    assert.equal(runsPerDay('0 9-17/2 * * 1-5'), (5 * 5) / 7);
    assert.throws(() => runsPerDay('0 0 1 * *'), /not modelled/);
    assert.throws(() => runsPerDay('* * * *'), /five-field/);
  });

  it('flywheel-train is daily, estate-probe is every 3 hours, docker-build is not scheduled', () => {
    const s = schedulesByFile();
    assert.deepEqual(s['flywheel-train.yml'].map(runsPerDay), [1]);
    assert.deepEqual(s['estate-probe.yml'].map(runsPerDay), [8]);
    assert.equal(s['docker-build.yml'], undefined);
  });

  it('control: the ceiling would fire on the pre-diet schedule', () => {
    const before = runsPerDay('0 * * * *') + 3 * runsPerDay('*/30 * * * *');
    assert.equal(before, 168, 'flywheel hourly + readiness + empire + medic twice an hour');
    assert.ok(before > 60);
  });

  it('scheduled runs a day, every workflow counted (cron-ticks deleted, decision D-F), stay under 60', () => {
    const s = schedulesByFile();
    assert.equal(s['cron-ticks.yml'], undefined, 'cron-ticks.yml is deleted (D-F)');
    let total = 0;
    for (const crons of Object.values(s)) {
      for (const c of crons) total += runsPerDay(c);
    }
    assert.ok(total < 60, `${total.toFixed(1)} scheduled runs a day; the ceiling is 60`);
  });
});
