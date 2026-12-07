'use strict';

// scripts/ops/required-checks.js
//
// ONE DEFINITION (Doctrine #4) of the job `name:` values that GitHub branch
// protection on main requires from .github/workflows/ci.yml: "Test + Build",
// "Pre-Merge Sweep", "GateTest Quality Gate", "GateTest Full Scan". Any
// session that renames one of those jobs must update this list in the same
// commit — tests/bot-pr-required-ci.test.js asserts every name below still
// appears as a job `name:` in ci.yml, so a silent rename fails the suite
// instead of leaving every bot-authored PR BLOCKED with no visible cause.

const REQUIRED_CHECKS = [
  'Test + Build',
  'Pre-Merge Sweep',
  'GateTest Quality Gate',
  'GateTest Full Scan',
];

// The Gluecron merge gate (2026-10-15). Gluecron's required check counts
// any GREEN run on the PR's head sha of the workflow whose top-level `name:`
// is EXACTLY this string — a rename silently drops the gate, so the name is
// load-bearing. tests/gluecron-merge-gate.test.js asserts the workflow still
// carries it and that docs/handoff/LEDGER.json `mergeContract` names it.
const { workflowDir } = require('./workflow-dir');

const GLUECRON_MERGE_GATE = Object.freeze({
  workflow: `${workflowDir()}/ci.yml`,
  name: 'CI — merge gate',
});

module.exports = { REQUIRED_CHECKS, GLUECRON_MERGE_GATE };
