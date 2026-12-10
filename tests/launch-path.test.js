'use strict';

// The launch path (docs/plans/launch-path.json) is the ORDER in which the one build plan is worked.
// It may only name items and decisions that exist in docs/plans/build-plan.json, never twice.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { launchView } = require('../scripts/ops/build-plan-status');

const ROOT = path.resolve(__dirname, '..');
const LAUNCH = 'docs/plans/launch-path.json';

const read = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

/** Returns the problems a launch path has against a plan. */
function launchProblems(lp, plan) {
  const problems = [];
  const items = new Set(plan.items.map((i) => i.id));
  const decisions = new Set(plan.decisions.map((d) => d.id));
  const seen = new Map();
  for (const w of lp.waves) {
    for (const id of w.items) {
      if (!items.has(id)) problems.push(`${w.id}: item ${id} is not in the build plan`);
      if (seen.has(id)) problems.push(`item ${id} is in both ${seen.get(id)} and ${w.id}`);
      seen.set(id, w.id);
    }
    for (const d of w.decisions || []) if (!decisions.has(d)) problems.push(`${w.id}: decision ${d} is not in the build plan`);
  }
  return problems;
}

describe('the real launch path', () => {
  const lp = read(LAUNCH);
  const plan = read('docs/plans/build-plan.json');

  it('names only items and decisions that exist in the build plan, each item once', () => {
    assert.deepEqual(launchProblems(lp, plan), []);
  });

  it('points at the one plan and a prose file that exists, with no ref to an unmerged branch', () => {
    assert.equal(lp.plan, 'docs/plans/build-plan.json');
    assert.ok(fs.existsSync(path.join(ROOT, lp.goalFile)), `${lp.goalFile} must exist`);
    assert.equal(lp.fallbackRefs, undefined);
  });

  it('keeps the pending owner decisions in the launch gate wave', () => {
    const w5 = lp.waves.find((w) => w.id === 'W5');
    for (const d of ['D-C2', 'D-C3']) assert.ok(w5.decisions.includes(d), d);
    assert.equal(plan.decisions.find((x) => x.id === 'D-C4').status, 'decided');
  });

  it('the status view counts every wave item exactly once', () => {
    const view = launchView(ROOT, plan);
    assert.equal(view.length, lp.waves.length);
    for (const w of view) {
      assert.equal(w.missing, 0, `${w.id} has an item missing from the plan`);
      assert.equal(w.done + w.in_progress + w.open + w.blocked, w.items.length, w.id);
    }
  });
});

describe('control: the checker is seen to fail', () => {
  const plan = { items: [{ id: 'GT-0.1' }, { id: 'GT-0.2' }], decisions: [{ id: 'D-A' }] };
  const lp = (waves) => ({ waves });

  it('a sound launch path is quiet', () => {
    assert.deepEqual(launchProblems(lp([{ id: 'W1', items: ['GT-0.1'] }, { id: 'W2', items: ['GT-0.2'], decisions: ['D-A'] }]), plan), []);
  });

  it('an unknown item, a duplicated item and an unknown decision are each named', () => {
    assert.deepEqual(launchProblems(lp([{ id: 'W1', items: ['GT-9.9'] }]), plan), ['W1: item GT-9.9 is not in the build plan']);
    assert.deepEqual(launchProblems(lp([{ id: 'W1', items: ['GT-0.1'] }, { id: 'W2', items: ['GT-0.1'] }]), plan), ['item GT-0.1 is in both W1 and W2']);
    assert.deepEqual(launchProblems(lp([{ id: 'W1', items: [], decisions: ['D-Z'] }]), plan), ['W1: decision D-Z is not in the build plan']);
  });
});
