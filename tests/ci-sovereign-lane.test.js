'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const requiredChecks = require('../scripts/ops/required-checks');
const MERGE_GATE_SPEC = Object.values(requiredChecks).find((v) => v && typeof v === 'object' && v.workflow);
const CI_PATH = path.join(ROOT, MERGE_GATE_SPEC.workflow);
const PKG_PATH = path.join(ROOT, 'package.json');

function loadYaml(text) {
  let yaml;
  try {
    yaml = require(path.join(ROOT, 'node_modules', 'js-yaml'));
  } catch (err) {
    if (err && err.code !== 'MODULE_NOT_FOUND') throw err;
    yaml = require('js-yaml');
  }
  return yaml.load(text);
}

function validateSovereignLane(wf) {
  const issues = [];
  if (!wf || typeof wf !== 'object' || !wf.jobs || !wf.jobs.gate || !Array.isArray(wf.jobs.gate.steps)) {
    return ['workflow missing jobs.gate.steps'];
  }
  const steps = wf.jobs.gate.steps;
  for (const step of steps) {
    if (step && Object.prototype.hasOwnProperty.call(step, 'continue-on-error')) {
      issues.push(`step "${step.name || 'unnamed'}" sets continue-on-error`);
    }
  }
  const laneStep = steps.find((s) => s && typeof s.run === 'string' && s.run.includes('scripts/ci/run-lanes.js') && s.run.includes('--lane \'sovereign-oracles='));
  if (!laneStep) {
    issues.push('missing sovereign-oracles lane in run-lanes step');
    return issues;
  }
  const match = laneStep.run.match(/--lane 'sovereign-oracles(?:@\d+)?=([^']*)'/);
  if (!match) {
    issues.push('sovereign-oracles lane command could not be parsed');
    return issues;
  }
  const cmd = match[1];
  if (!cmd.includes('scripts/adversarial-probes.mjs')) issues.push('sovereign-oracles lane missing scripts/adversarial-probes.mjs');
  if (!cmd.includes('demos/sovereign-100k/run-demo.js')) issues.push('sovereign-oracles lane missing demos/sovereign-100k/run-demo.js');
  if (!cmd.includes('scripts/build-goal-proof.mjs')) issues.push('sovereign-oracles lane missing scripts/build-goal-proof.mjs');
  if (!cmd.includes('scripts/enforce-goal-guardrails.mjs')) issues.push('sovereign-oracles lane missing scripts/enforce-goal-guardrails.mjs');
  if (/--no-proof\b/.test(cmd)) issues.push('sovereign-oracles lane contains --no-proof bypass');
  if (/\|\|\s*true\b/.test(cmd)) issues.push('sovereign-oracles lane contains fail-open || true');
  if (/\|\|\s*true\b/.test(laneStep.run)) issues.push('run-lanes step contains fail-open || true');
  return issues;
}

describe('Merjax merge-gate workflow sovereign-oracles lane', () => {
  const raw = fs.readFileSync(CI_PATH, 'utf8');
  const wf = loadYaml(raw);

  it('parses cleanly via js-yaml and wires sovereign-oracles without fail-open bypasses', () => {
    assert.deepStrictEqual(validateSovereignLane(wf), []);
    assert.equal(wf['reuse-results'], true);
  });

  it('control pair: catches missing lane, missing oracle, --no-proof, || true bypass, and continue-on-error', () => {
    const missingLane = loadYaml(raw.replace('--lane \'sovereign-oracles=', '--lane \'other-lane='));
    assert.ok(validateSovereignLane(missingLane).some((m) => m.includes('missing sovereign-oracles lane')));

    const failOpen = loadYaml(raw.replace('run-demo.js --out "$ORACLE_TMP/ci-sovereign-demo"', 'run-demo.js --out "$ORACLE_TMP/ci-sovereign-demo" || true'));
    assert.ok(validateSovereignLane(failOpen).some((m) => m.includes('fail-open || true')));

    const noProofBypass = loadYaml(raw.replace('--proof="$ORACLE_TMP/ci-goal-proof.json"', '--no-proof'));
    assert.ok(validateSovereignLane(noProofBypass).some((m) => m.includes('--no-proof bypass')));

    const missingProbe = loadYaml(raw.replace('scripts/adversarial-probes.mjs', 'scripts/noop.mjs'));
    assert.ok(validateSovereignLane(missingProbe).some((m) => m.includes('missing scripts/adversarial-probes.mjs')));

    const softFail = structuredClone(wf);
    softFail.jobs.gate.steps[0]['continue-on-error'] = true;
    assert.ok(validateSovereignLane(softFail).some((m) => m.includes('continue-on-error')));
  });
});

describe('package.json sovereign & guardrail scripts', () => {
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
  const expected = {
    'sovereign:verify': 'scripts/adversarial-verify.sh',
    'sovereign:demo': 'demos/sovereign-100k/run-demo.js',
    'guardrails:local': 'scripts/enforce-goal-guardrails.mjs',
    'guardrails:ci': 'scripts/enforce-goal-guardrails.mjs',
  };

  for (const [name, relTarget] of Object.entries(expected)) {
    it(`defines "${name}" pointing at existing file ${relTarget}`, () => {
      assert.equal(typeof pkg.scripts[name], 'string', `missing script ${name}`);
      assert.ok(pkg.scripts[name].includes(relTarget), `script ${name} must reference ${relTarget}`);
      assert.ok(fs.existsSync(path.join(ROOT, relTarget)), `target file missing on disk: ${relTarget}`);
    });
  }
});
